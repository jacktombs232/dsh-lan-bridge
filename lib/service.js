import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PORT,
  PROTOCOL_VERSION,
  VERSION,
  ensureRuntimeDirs,
} from './config.js';
import { BridgeError, errorPayload } from './errors.js';
import { Discovery, broadcastTargets } from './discovery.js';
import { readResponseTextLimited } from './json-response.js';
import {
  downloadPublishedFile,
  listAvailable,
  listPublished,
  publicFileRecord,
  publishPath,
  unpublish,
} from './files.js';
import { formatAddress, parseTarget, peerBaseUrl } from './net.js';
import { PeerClient } from './peer-client.js';
import {
  generatePairingCode,
  hashPairingCode,
  isLoopback,
  normalizePairingCode,
  normalizePublicKey,
  normalizeRemoteAddress,
  randomId,
  randomToken,
  safeEqual,
  validateNodeId,
} from './security.js';
import { FileLock, Store } from './store.js';
import {
  TASK_KINDS,
  TASK_STATUSES,
  applyTaskAction,
  isOpenTask,
  isUnread,
  taskDetail,
  taskSummary,
} from './task-state.js';

const MAX_TITLE = 200;
const MAX_BODY = 100000;
const MAX_CONTEXT = 50000;
const MAX_REPLY_ID = 80;
const MAX_ATTACHMENTS = 30;
const JSON_BODY_DEFAULT_LIMIT = 1024 * 1024;
const PAIR_CODE_TTL_MS = 10 * 60 * 1000;
const PAIR_FAILURE_LIMIT = 10;
const PAIR_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/;

function nowIso() {
  return new Date().toISOString();
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
  return match?.[1];
}

function validateText(value, label, { required = true, max = MAX_BODY, trim = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new BridgeError(400, 'INVALID_ARGUMENT', `${label} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw new BridgeError(400, 'INVALID_ARGUMENT', `${label} must be a string`);
  const checked = trim ? value.trim() : value;
  if (required && checked.trim().length === 0) {
    throw new BridgeError(400, 'INVALID_ARGUMENT', `${label} must not be empty`);
  }
  if (checked.length > max) {
    throw new BridgeError(400, 'INVALID_ARGUMENT', `${label} must be at most ${max} characters`);
  }
  return trim ? checked : value;
}

function asLimit(value, fallback = 50, max = 200) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new BridgeError(400, 'INVALID_ARGUMENT', 'limit must be a positive integer');
  }
  return Math.min(number, max);
}

function truthy(value) {
  return value === true || value === '1' || value === 'true' || value === 'yes';
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/** A running LAN bridge: LAN HTTP API, loopback admin API, UDP discovery, and durable state. */
export class BridgeService {
  constructor(config, { allowShutdown = true, lockWaitMs = 0, extraLocalApi = undefined } = {}) {
    this.config = config;
    // Only a standalone `serve` daemon may be stopped through the local API.
    // Embedded bridges (DSH plugin / Codex MCP process) follow their host's lifetime.
    this.allowShutdown = allowShutdown;
    this.lockWaitMs = lockWaitMs;
    this.extraLocalApi = extraLocalApi;
    this.store = undefined;
    this.lock = undefined;
    this.discovery = undefined;
    this.server = undefined;
    this.port = config.port;
    this.running = false;
    this.startedAt = null;
    this.startError = null;
    this.pairing = null;
    this.pairAttempts = new Map();
    this.shutdownScheduled = false;
    this.stopping = null;
  }

  async start() {
    if (this.running) return this;
    ensureRuntimeDirs(this.config);
    this.lock = new FileLock(this.config.lockPath);
    await this.lock.acquire({ waitMs: this.lockWaitMs });
    try {
      this.store = new Store(this.config.statePath);
      await this.store.loadOrCreate();
      this.server = http.createServer((req, res) => {
        this.handle(req, res).catch((error) => this.failResponse(req, res, error));
      });
      this.server.on('clientError', (_error, socket) => {
        try {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        } catch {
          // Socket is already closed.
        }
      });
      await new Promise((resolve, reject) => {
        const onError = (error) => reject(error);
        this.server.once('error', onError);
        this.server.listen(this.config.port, this.config.bind, () => {
          this.server.off('error', onError);
          resolve();
        });
      });
      this.port = this.server.address().port;
      this.running = true;
      this.startedAt = nowIso();
      if (this.config.discovery) {
        this.discovery = new Discovery({
          config: this.config,
          servicePort: this.port,
          store: this.store,
        });
        await this.discovery.start();
      }
      return this;
    } catch (error) {
      await this.cleanupFailedStart();
      this.startError = error;
      throw error;
    }
  }

  async cleanupFailedStart() {
    try {
      if (this.server?.listening) {
        await new Promise((resolve) => this.server.close(() => resolve()));
      }
      if (this.discovery) await this.discovery.stop().catch(() => {});
    } finally {
      await this.lock?.release().catch(() => {});
      this.running = false;
    }
  }

  async stop() {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      this.running = false;
      if (this.discovery) await this.discovery.stop().catch(() => {});
      const server = this.server;
      if (server) {
        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          try {
            server.close(() => finish());
            server.closeIdleConnections?.();
            const timer = setTimeout(() => {
              server.closeAllConnections?.();
              finish();
            }, 2000);
            timer.unref?.();
          } catch {
            finish();
          }
        });
      }
      await this.lock?.release().catch(() => {});
      this.startedAt = null;
    })();
    return this.stopping;
  }

  // ---------------------------------------------------------------- helpers

  sendJson(res, status, payload) {
    if (res.writableEnded || res.destroyed) return;
    const body = Buffer.from(JSON.stringify(payload));
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', String(body.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(body);
  }

  failResponse(req, res, error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const status = error instanceof BridgeError ? error.status : 500;
    if (!(error instanceof BridgeError)) {
      console.error(`[dsh-lan-bridge] ${req.method} ${req.url}:`, error);
    }
    this.sendJson(res, status, errorPayload(error));
  }

  async readJson(req, limit = JSON_BODY_DEFAULT_LIMIT) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > limit) {
        throw new BridgeError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${limit} bytes`);
      }
      chunks.push(chunk);
    }
    if (total === 0) return {};
    let value;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new BridgeError(400, 'INVALID_JSON', 'Request body must be valid JSON');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new BridgeError(400, 'INVALID_JSON', 'Request body must be a JSON object');
    }
    return value;
  }

  requireLocal(req) {
    if (!isLoopback(req.socket.remoteAddress)) {
      throw new BridgeError(403, 'LOCAL_ONLY', 'The /local API is available only from loopback');
    }
    const token = bearerToken(req);
    if (!token || !safeEqual(token, this.store.state.node.adminToken)) {
      throw new BridgeError(401, 'UNAUTHORIZED', 'A valid local admin token is required');
    }
  }

  authPeer(req) {
    const token = bearerToken(req);
    if (!token) throw new BridgeError(401, 'UNAUTHORIZED', 'A paired peer bearer token is required');
    const peer = this.store.state.peers.find((candidate) => safeEqual(token, candidate.incomingToken));
    if (!peer) throw new BridgeError(401, 'UNAUTHORIZED', 'A paired peer bearer token is required');
    return peer;
  }

  conflict(code, message) {
    return new BridgeError(409, code, message);
  }

  // ---------------------------------------------------------- discovery/peers

  discoveredEntries() {
    return this.discovery ? this.discovery.snapshot() : [];
  }

  listPeers() {
    const entries = this.discoveredEntries();
    return this.store.state.peers.map((peer) => {
      const entry = entries.find((candidate) => candidate.nodeId === peer.id);
      return {
        id: peer.id,
        name: peer.name,
        alias: peer.alias || '',
        displayName: peer.alias || peer.name || peer.id,
        host: peer.host,
        port: peer.port,
        address: formatAddress(peer.host, peer.port),
        bridgeUrl: peerBaseUrl(peer),
        filesUrl: `${peerBaseUrl(peer)}/api/v1/peer/files`,
        // A missing UDP beacon is not proof that TCP is unreachable (some
        // networks filter broadcasts but allow unicast). The async status/peers
        // paths actively probe /health; sync callers get "unknown" until then.
        online: entry ? true : null,
        presence: entry ? 'discovered' : 'unknown',
        lastSeenAt: entry?.lastSeenAt ?? peer.lastSeenAt ?? null,
        pairedAt: peer.pairedAt,
        lastSyncAt: peer.lastSyncAt ?? null,
        platform: entry?.platform ?? null,
        version: entry?.version ?? null,
      };
    });
  }

  listUnpairedDiscovered() {
    const paired = new Set(this.store.state.peers.map((peer) => peer.id));
    return this.discoveredEntries()
      .filter((entry) => !paired.has(entry.nodeId))
      .map((entry) => ({
        nodeId: entry.nodeId,
        name: entry.name,
        address: formatAddress(entry.host, entry.port),
        host: entry.host,
        port: entry.port,
        platform: entry.platform,
        version: entry.version,
        lastSeenAt: entry.lastSeenAt,
        paired: false,
      }));
  }

  listUnpaired() {
    return this.listUnpairedDiscovered();
  }

  /** Verify a paired peer's live TCP endpoint without using its bearer token. */
  async probePeerHealth(peer) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(1500, this.config.peerTimeoutMs));
    timer.unref?.();
    try {
      const response = await fetch(`${peerBaseUrl(peer)}/health`, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return false;
      }
      const payload = JSON.parse(await readResponseTextLimited(response, 64 * 1024));
      return payload?.service === 'dsh-lan-bridge' && payload?.nodeId === peer.id;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Paired peers with reachability from a real TCP /health probe, not just UDP presence. */
  async listPeersWithHealth() {
    const peers = this.listPeers();
    const reachable = await Promise.all(peers.map(async (peer) => [peer.id, await this.probePeerHealth(peer)]));
    const byId = new Map(reachable);
    for (const peer of peers) {
      peer.online = byId.get(peer.id) === true;
      peer.presence = peer.online ? 'reachable' : 'unreachable';
    }
    return peers;
  }

  localAddresses() {
    const addresses = [];
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const info of list ?? []) {
        if (info.family !== 'IPv4' || info.internal) continue;
        addresses.push({ interface: name, address: info.address, url: `http://${info.address}:${this.port}` });
      }
    }
    return addresses;
  }

  async status() {
    const entries = this.discoveredEntries();
    const pairedPeers = await this.listPeersWithHealth();
    const available = await listAvailable(this.config, { limit: 1 }).catch(() => ({ total: 0 }));
    const pairing = this.pairing
      ? { active: true, expiresAt: this.pairing.expiresAt, code: null }
      : { active: false };
    return {
      service: 'dsh-lan-bridge',
      version: VERSION,
      protocol: PROTOCOL_VERSION,
      running: this.running,
      startedAt: this.startedAt,
      node: {
        id: this.store.state.node.id,
        name: this.config.name,
        port: this.port,
        hostname: os.hostname(),
        platform: process.platform,
      },
      configPath: this.config.configPath,
      dataDir: this.config.dataDir,
      addresses: this.localAddresses(),
      discovery: {
        enabled: this.config.discovery,
        listening: Boolean(this.discovery?.listening),
        port: this.config.discoveryPort,
        intervalMs: this.config.broadcastIntervalMs,
        lastBroadcastAt: this.discovery?.lastBroadcastAt ?? null,
        targets: this.discovery ? [...this.discovery.targets] : [],
        error: this.discovery?.error ?? null,
        discoveredCount: entries.length,
      },
      share: {
        localPath: this.config.sharedDir,
        outboxPath: this.config.outboxDir,
        inboxPath: this.config.inboxDir,
        access: 'PAIR_AUTHENTICATED_HTTP',
        note: 'Only files explicitly published from this folder are exposed to paired peers; this is not an SMB share.',
        endpoints: pairedPeers.map((peer) => peer.filesUrl),
      },
      security: {
        pairing: 'one-time 8-character code, 10 minute TTL',
        transport: 'HTTP on the local network; use only on a trusted LAN',
        discoverySignature: 'Ed25519 (pinned per peer)',
      },
      pairing,
      pairedPeers,
      discovered: entries.map((entry) => ({
        nodeId: entry.nodeId,
        name: entry.name,
        address: formatAddress(entry.host, entry.port),
        host: entry.host,
        port: entry.port,
        paired: entry.paired,
        lastSeenAt: entry.lastSeenAt,
      })),
      unpaired: this.listUnpairedDiscovered(),
      tasks: {
        inboxUnread: this.store.state.tasks.filter((task) => isUnread(task, this.store.state.node.id)).length,
        outboxOpen: this.store.state.tasks.filter((task) => task.from === this.store.state.node.id && isOpenTask(task)).length,
        total: this.store.state.tasks.length,
      },
      files: {
        publishedCount: this.store.state.files.length,
        availableInShare: available.total,
      },
      limits: {
        maxFileBytes: this.config.maxFileBytes,
        maxTaskBytes: this.config.maxTaskBytes,
        listPageMax: 200,
      },
    };
  }

  // ------------------------------------------------------------------ pairing

  createPairingCode() {
    const code = generatePairingCode();
    const expiresAt = new Date(Date.now() + PAIR_CODE_TTL_MS).toISOString();
    this.pairing = { hash: hashPairingCode(code), expiresAt };
    return {
      code,
      expiresAt,
      ttlSeconds: Math.floor(PAIR_CODE_TTL_MS / 1000),
      note: 'Enter this code on the other computer. It works once and expires automatically.',
    };
  }

  checkPairLimit(ip) {
    const now = Date.now();
    const entry = this.pairAttempts.get(ip);
    if (!entry) return;
    if (entry.resetAt <= now) {
      this.pairAttempts.delete(ip);
      return;
    }
    if (entry.failures >= PAIR_FAILURE_LIMIT) {
      throw new BridgeError(429, 'PAIRING_RATE_LIMITED', 'Too many failed pairing attempts. Wait a few minutes and try again.');
    }
  }

  recordPairFailure(ip) {
    const now = Date.now();
    const entry = this.pairAttempts.get(ip);
    if (!entry || entry.resetAt <= now) {
      this.pairAttempts.set(ip, { failures: 1, resetAt: now + PAIR_FAILURE_WINDOW_MS });
    } else {
      entry.failures += 1;
    }
  }

  async handlePairRequest(req, res) {
    const ip = normalizeRemoteAddress(req.socket.remoteAddress);
    this.checkPairLimit(ip);
    const body = await this.readJson(req, 32 * 1024);
    const now = Date.now();
    if (!this.pairing || Date.parse(this.pairing.expiresAt) <= now) {
      this.recordPairFailure(ip);
      throw new BridgeError(403, 'INVALID_PAIRING_CODE', 'The pairing code is invalid or has expired');
    }
    let nodeId;
    let nodeName;
    let nodePort;
    let publicKeyPem;
    let remoteToken;
    let codeMatches = false;
    try {
      codeMatches = safeEqual(hashPairingCode(normalizePairingCode(body.code)), this.pairing.hash);
      const node = body.node;
      if (!node || typeof node !== 'object' || Array.isArray(node)) {
        throw new BridgeError(400, 'INVALID_ARGUMENT', 'node is required');
      }
      nodeId = validateNodeId(node.id);
      nodeName = validateText(node.name, 'node.name', { required: true, max: 80, trim: true });
      nodePort = Number(node.port);
      if (!Number.isInteger(nodePort) || nodePort < 1 || nodePort > 65535) {
        throw new BridgeError(400, 'INVALID_ARGUMENT', 'node.port must be from 1 to 65535');
      }
      publicKeyPem = normalizePublicKey(node.publicKey);
      remoteToken = validateText(body.token, 'token', { required: true, max: 256, trim: true });
      if (!/^[A-Za-z0-9_-]{16,256}$/.test(remoteToken)) {
        throw new BridgeError(400, 'INVALID_ARGUMENT', 'token is not in the expected format');
      }
      if (nodeId === this.store.state.node.id) {
        throw new BridgeError(400, 'SELF_PAIRING', 'A node cannot pair with itself');
      }
    } catch (error) {
      this.recordPairFailure(ip);
      throw error;
    }
    if (!codeMatches) {
      this.recordPairFailure(ip);
      throw new BridgeError(403, 'INVALID_PAIRING_CODE', 'The pairing code is invalid or has expired');
    }
    const existing = this.store.state.peers.find((peer) => peer.id === nodeId);
    const peer = existing ?? { id: nodeId, alias: '' };
    peer.name = nodeName;
    peer.host = ip;
    peer.port = nodePort;
    peer.publicKeyPem = publicKeyPem;
    peer.incomingToken = remoteToken;
    peer.outgoingToken = randomToken(32);
    peer.pairedAt = nowIso();
    peer.lastSeenAt = nowIso();
    if (!existing) this.store.state.peers.push(peer);
    this.pairing = null;
    this.pairAttempts.delete(ip);
    await this.store.save();
    this.sendJson(res, 200, {
      ok: true,
      node: {
        id: this.store.state.node.id,
        name: this.config.name,
        port: this.port,
        platform: process.platform,
        version: VERSION,
        publicKey: this.store.state.node.publicKeyPem,
      },
      token: peer.outgoingToken,
    });
  }

  async requestJson(url, { method = 'GET', body, timeoutMs = this.config.peerTimeoutMs, headers = {} } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('request timed out')), timeoutMs);
    timer.unref?.();
    let response;
    let text;
    const maxResponseBytes = 256 * 1024;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      });
      text = await readResponseTextLimited(response, maxResponseBytes);
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      if (controller.signal.aborted) {
        throw new BridgeError(504, 'PEER_TIMEOUT', `Request to ${url} timed out`);
      }
      throw new BridgeError(
        502,
        'PEER_UNREACHABLE',
        `Cannot reach ${url}: ${error?.cause?.message ?? error.message}`,
      );
    } finally {
      clearTimeout(timer);
    }
    let payload;
    try {
      payload = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      throw new BridgeError(502, 'BAD_PEER_RESPONSE', 'The peer returned a non-JSON response');
    }
    if (!response.ok || payload.ok === false) {
      const remote = payload?.error;
      throw new BridgeError(
        response.status >= 500 ? 502 : response.status,
        remote?.code ?? 'PEER_REQUEST_FAILED',
        remote?.message ?? `Peer request failed with HTTP ${response.status}`,
      );
    }
    return payload;
  }

  resolvePeer(ref) {
    if (typeof ref !== 'string' || ref.trim().length === 0) {
      throw new BridgeError(400, 'PEER_REQUIRED', 'peer is required (use a peer id or display name)');
    }
    const value = ref.trim();
    const byId = this.store.state.peers.find((peer) => peer.id === value);
    if (byId) return byId;
    const lower = value.toLowerCase();
    const matches = this.store.state.peers.filter((peer) =>
      (peer.alias || '').toLowerCase() === lower || (peer.name || '').toLowerCase() === lower);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new BridgeError(409, 'PEER_AMBIGUOUS', `More than one peer matches "${value}"; use the peer id`);
    }
    throw new BridgeError(404, 'PEER_NOT_FOUND', `No paired peer matches "${value}". Run lan_bridge_peers action=list to see paired peers.`);
  }

  async pairWithPeer({ target, code, alias }) {
    validateText(code, 'code', { required: true, max: 64, trim: true });
    const aliasText = alias === undefined ? '' : validateText(alias, 'alias', { required: false, max: 80, trim: true });
    const parsed = parseTarget(target, this.port || DEFAULT_PORT);
    const token = randomToken(32);
    const payload = await this.requestJson(`${parsed.baseUrl}/api/v1/pair`, {
      method: 'POST',
      body: {
        code,
        node: {
          id: this.store.state.node.id,
          name: this.config.name,
          port: this.port,
          publicKey: this.store.state.node.publicKeyPem,
        },
        token,
      },
    });
    const remoteNode = payload.node;
    if (!remoteNode || typeof remoteNode !== 'object') {
      throw new BridgeError(502, 'BAD_PEER_RESPONSE', 'The peer did not return its node identity');
    }
    const nodeId = validateNodeId(remoteNode.id);
    if (nodeId === this.store.state.node.id) {
      throw new BridgeError(400, 'SELF_PAIRING', 'A node cannot pair with itself');
    }
    const name = validateText(remoteNode.name, 'peer name', { required: true, max: 80, trim: true });
    const port = Number(remoteNode.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new BridgeError(502, 'BAD_PEER_RESPONSE', 'The peer returned an invalid port');
    }
    const publicKeyPem = normalizePublicKey(remoteNode.publicKey);
    const incomingToken = validateText(payload.token, 'peer token', { required: true, max: 256, trim: true });
    const existing = this.store.state.peers.find((peer) => peer.id === nodeId);
    const now = nowIso();
    const peer = existing ?? { id: nodeId };
    peer.name = name;
    peer.alias = aliasText || existing?.alias || '';
    peer.host = parsed.host;
    peer.port = port;
    peer.publicKeyPem = publicKeyPem;
    peer.incomingToken = incomingToken;
    peer.outgoingToken = token;
    peer.pairedAt = now;
    peer.lastSeenAt = now;
    if (!existing) this.store.state.peers.push(peer);
    await this.store.save();
    return this.listPeers().find((candidate) => candidate.id === nodeId);
  }

  async unpairPeer(ref) {
    const peer = this.resolvePeer(ref);
    this.store.state.peers = this.store.state.peers.filter((candidate) => candidate.id !== peer.id);
    await this.store.save();
    let remoteNotified = false;
    try {
      await new PeerClient(peer, { timeoutMs: Math.min(this.config.peerTimeoutMs, 4000) }).revoke();
      remoteNotified = true;
    } catch {
      // The peer may be offline; removing our side still revokes our acceptance of its token.
    }
    return { removed: true, peerId: peer.id, remoteNotified };
  }

  // -------------------------------------------------------------------- tasks

  attachmentSnapshot(fileIds) {
    if (fileIds === undefined) return [];
    if (!Array.isArray(fileIds)) throw new BridgeError(400, 'INVALID_ARGUMENT', 'fileIds must be an array');
    if (fileIds.length > 20) throw new BridgeError(400, 'INVALID_ARGUMENT', 'A task can reference at most 20 files');
    const unique = [...new Set(fileIds)];
    return unique.map((id) => {
      if (typeof id !== 'string' || id.length === 0) {
        throw new BridgeError(400, 'INVALID_ARGUMENT', 'fileIds must contain published file ids');
      }
      const { publicRecord } = publicFileRecord(this.config, this.store, id);
      return {
        id: publicRecord.id,
        name: publicRecord.name,
        size: publicRecord.size,
        sha256: publicRecord.sha256,
        mime: publicRecord.mime,
      };
    });
  }

  validateAttachments(value) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS) {
      throw new BridgeError(400, 'INVALID_ARGUMENT', `attachments must be an array with at most ${MAX_ATTACHMENTS} entries`);
    }
    return value.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new BridgeError(400, 'INVALID_ARGUMENT', 'Each attachment must be an object');
      }
      return {
        id: validateText(entry.id, 'attachment.id', { required: true, max: 80, trim: true }),
        name: validateText(entry.name, 'attachment.name', { required: true, max: 255, trim: true }),
        size: Number.isInteger(entry.size) && entry.size >= 0 ? entry.size : 0,
        sha256: typeof entry.sha256 === 'string' ? entry.sha256.slice(0, 64) : '',
        mime: typeof entry.mime === 'string' ? entry.mime.slice(0, 128) : 'application/octet-stream',
      };
    });
  }

  async sendTask(body, { signal } = {}) {
    const peer = this.resolvePeer(body.peer);
    const kind = body.kind ?? 'task';
    if (!TASK_KINDS.includes(kind)) {
      throw new BridgeError(400, 'INVALID_ARGUMENT', 'kind must be "task" or "message"');
    }
    const title = validateText(body.title, 'title', { required: false, max: MAX_TITLE, trim: true })
      ?? (kind === 'message' ? 'Message' : 'Task');
    const text = validateText(body.body, 'body', { required: true, max: MAX_BODY });
    const context = validateText(body.context, 'context', { required: false, max: MAX_CONTEXT });
    const replyTo = validateText(body.replyTo, 'replyTo', { required: false, max: MAX_REPLY_ID, trim: true });
    if (replyTo !== undefined && !TASK_ID_PATTERN.test(replyTo)) {
      throw new BridgeError(400, 'INVALID_ARGUMENT', 'replyTo must be a task or message id');
    }
    const attachments = this.attachmentSnapshot(body.fileIds);
    const now = nowIso();
    const task = {
      id: randomId('task'),
      kind,
      from: this.store.state.node.id,
      to: peer.id,
      title,
      body: text,
      ...(context === undefined ? {} : { context }),
      ...(replyTo === undefined ? {} : { replyTo }),
      attachments,
      status: kind === 'message' ? 'delivered' : 'pending',
      createdAt: now,
      updatedAt: now,
      deliveredAt: now,
      events: [],
    };
    let payload;
    try {
      payload = await new PeerClient(peer, { timeoutMs: this.config.peerTimeoutMs }).sendTask(task, { signal });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new BridgeError(
        error instanceof BridgeError ? error.status : 502,
        error instanceof BridgeError ? error.code : 'SEND_FAILED',
        `${message}. Delivery is uncertain: the peer may already have received this ${kind}. Run outbox to reconcile before sending a new copy.`,
      );
    }
    if (!payload.task || payload.task.id !== task.id || payload.task.from !== task.from || payload.task.to !== task.to) {
      throw new BridgeError(502, 'BAD_PEER_RESPONSE', 'The peer acknowledged the task with an unexpected identity');
    }
    this.upsertTask(payload.task);
    await this.store.save();
    return { task: taskDetail(this.findTask(task.id), { localNodeId: this.store.state.node.id, peers: this.store.state.peers }) };
  }

  validateInboundTask(body, peer) {
    const id = validateText(body.id, 'id', { required: true, max: 80, trim: true });
    if (!TASK_ID_PATTERN.test(id)) throw new BridgeError(400, 'INVALID_ARGUMENT', 'id is not in the expected format');
    const kind = body.kind;
    if (!TASK_KINDS.includes(kind)) throw new BridgeError(400, 'INVALID_ARGUMENT', 'kind must be "task" or "message"');
    const title = validateText(body.title, 'title', { required: true, max: MAX_TITLE, trim: true });
    const text = validateText(body.body, 'body', { required: true, max: MAX_BODY });
    const context = validateText(body.context, 'context', { required: false, max: MAX_CONTEXT });
    const replyTo = validateText(body.replyTo, 'replyTo', { required: false, max: MAX_REPLY_ID, trim: true });
    if (replyTo !== undefined && !TASK_ID_PATTERN.test(replyTo)) {
      throw new BridgeError(400, 'INVALID_ARGUMENT', 'replyTo must be a task or message id');
    }
    const now = nowIso();
    return {
      id,
      kind,
      from: peer.id,
      to: this.store.state.node.id,
      title,
      body: text,
      ...(context === undefined ? {} : { context }),
      ...(replyTo === undefined ? {} : { replyTo }),
      attachments: this.validateAttachments(body.attachments),
      status: kind === 'message' ? 'delivered' : 'pending',
      createdAt: now,
      updatedAt: now,
      deliveredAt: now,
      events: [],
    };
  }

  async receiveTask(peer, body) {
    const incoming = this.validateInboundTask(body, peer);
    const existing = this.store.state.tasks.find((task) => task.id === incoming.id);
    if (existing) {
      if (existing.from !== peer.id || existing.to !== this.store.state.node.id) {
        throw new BridgeError(409, 'TASK_ID_CONFLICT', 'That task id already belongs to another conversation');
      }
      return existing;
    }
    this.store.state.tasks.push(incoming);
    await this.store.save();
    return incoming;
  }

  findTask(id) {
    const task = this.store.state.tasks.find((candidate) => candidate.id === id);
    if (!task) throw new BridgeError(404, 'TASK_NOT_FOUND', `Task or message not found: ${id}`);
    return task;
  }

  upsertTask(task) {
    const index = this.store.state.tasks.findIndex((candidate) => candidate.id === task.id);
    if (index === -1) this.store.state.tasks.push(cloneJson(task));
    else this.store.state.tasks[index] = cloneJson(task);
  }

  upsertCachedTask(task) {
    const index = this.store.state.tasks.findIndex((candidate) => candidate.id === task.id);
    if (index === -1) this.store.state.tasks.push(cloneJson(task));
    else this.store.state.tasks[index] = cloneJson(task);
  }

  async syncOutboxPeer(peer, { signal } = {}) {
    const client = new PeerClient(peer, { timeoutMs: this.config.peerTimeoutMs });
    // The remote node's inbox contains tasks that we sent to it; those copies are authoritative.
    const remoteTasks = await client.allTasksInBox('inbox', { signal });
    let changed = false;
    for (const remoteTask of remoteTasks) {
      if (!remoteTask || typeof remoteTask !== 'object') continue;
      if (remoteTask.from !== this.store.state.node.id || remoteTask.to !== peer.id) continue;
      if (!TASK_ID_PATTERN.test(String(remoteTask.id))) continue;
      const local = this.store.state.tasks.find((task) => task.id === remoteTask.id);
      if (!local) {
        this.store.state.tasks.push(cloneJson(remoteTask));
        changed = true;
      } else if (this.store.state.node.id === local.from && local.updatedAt !== remoteTask.updatedAt) {
        this.upsertCachedTask(remoteTask);
        changed = true;
      } else if (local.updatedAt === remoteTask.updatedAt) {
        const localSerialized = JSON.stringify(local);
        const remoteSerialized = JSON.stringify(remoteTask);
        if (localSerialized !== remoteSerialized) {
          this.upsertCachedTask(remoteTask);
          changed = true;
        }
      }
    }
    peer.lastSyncAt = nowIso();
    await this.store.save();
    return { synced: remoteTasks.length, changed };
  }

  async listTasks({ box = 'all', peer, status, unread = false, limit = 50, sync = true } = {}, { signal } = {}) {
    if (!['inbox', 'outbox', 'all'].includes(box)) {
      throw new BridgeError(400, 'INVALID_ARGUMENT', 'box must be inbox, outbox, or all');
    }
    if (unread && box === 'outbox') {
      throw new BridgeError(400, 'INVALID_ARGUMENT', 'unread applies only to inbox; outbox items are never unread');
    }
    if (status !== undefined && status !== '' && !TASK_STATUSES.includes(status)) {
      throw new BridgeError(400, 'INVALID_ARGUMENT', `status must be one of: ${TASK_STATUSES.join(', ')}`);
    }
    const peerFilter = peer !== undefined && peer !== '' ? this.resolvePeer(peer) : undefined;
    const localId = this.store.state.node.id;
    const selectedPeers = new Set();
    if (sync && box !== 'inbox') {
      // Reconcile with every paired peer, not only peers that already have a
      // local outbox row. If a POST committed remotely but its response was
      // lost, this pull recovers the task instead of leaving it orphaned.
      for (const paired of this.store.state.peers) {
        if (peerFilter && paired.id !== peerFilter.id) continue;
        selectedPeers.add(paired.id);
      }
    }
    const syncErrors = [];
    await Promise.all([...selectedPeers].map(async (peerId) => {
      const paired = this.store.state.peers.find((candidate) => candidate.id === peerId);
      if (!paired) return;
      const hadLocalOutbox = this.store.state.tasks.some((task) =>
        task.from === localId && task.to === peerId);
      try {
        await this.syncOutboxPeer(paired, { signal });
      } catch (error) {
        if (!hadLocalOutbox) return;
        syncErrors.push({
          peerId,
          peerName: paired.alias || paired.name || peerId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }));
    const errorByPeer = new Map(syncErrors.map((entry) => [entry.peerId, entry.message]));
    let tasks = this.store.state.tasks.filter((task) => {
      const inInbox = task.to === localId;
      const inOutbox = task.from === localId;
      if (box === 'inbox' && !inInbox) return false;
      if (box === 'outbox' && !inOutbox) return false;
      if (peerFilter) {
        if (task.from !== peerFilter.id && task.to !== peerFilter.id) return false;
      }
      if (status && task.status !== status) return false;
      if (unread && !isUnread(task, localId)) return false;
      return true;
    });
    tasks = tasks.sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
    const total = tasks.length;
    const page = tasks.slice(0, limit).map((task) => {
      const stale = task.from === localId && errorByPeer.has(task.to);
      return taskSummary(task, {
        localNodeId: localId,
        peers: this.store.state.peers,
        stale,
        syncError: stale ? errorByPeer.get(task.to) : undefined,
      });
    });
    return {
      tasks: page,
      total,
      count: page.length,
      truncated: total > page.length,
      syncErrors,
    };
  }

  async getLocalTask(id, { sync = true, signal } = {}) {
    const task = this.findTask(id);
    let stale = false;
    let syncError;
    if (sync && task.from === this.store.state.node.id) {
      const peer = this.store.state.peers.find((candidate) => candidate.id === task.to);
      if (peer) {
        try {
          await this.syncOutboxPeer(peer, { signal });
        } catch (error) {
          stale = true;
          syncError = error instanceof Error ? error.message : String(error);
        }
      }
    }
    return {
      task: taskDetail(this.findTask(id), {
        localNodeId: this.store.state.node.id,
        peers: this.store.state.peers,
        stale,
        syncError,
      }),
    };
  }

  async applyLocalTaskAction(id, action, message, { signal } = {}) {
    const task = this.findTask(id);
    const localId = this.store.state.node.id;
    if (typeof action !== 'string' || action.length === 0) {
      throw new BridgeError(400, 'INVALID_ARGUMENT', 'action is required');
    }
    if (task.from === localId) {
      if (action !== 'cancel' || task.kind !== 'task') {
        throw new BridgeError(403, 'ACTION_NOT_ALLOWED', 'Only the recipient can accept, progress, complete, fail, decline, or read; the sender can only cancel a task.');
      }
      const peer = this.store.state.peers.find((candidate) => candidate.id === task.to);
      if (!peer) throw new BridgeError(404, 'PEER_NOT_FOUND', 'The peer for this outgoing task is no longer paired');
      const payload = await new PeerClient(peer, { timeoutMs: this.config.peerTimeoutMs }).taskAction(id, action, message, { signal });
      if (!payload.task || payload.task.id !== task.id) {
        throw new BridgeError(502, 'BAD_PEER_RESPONSE', 'The peer returned an unexpected task record');
      }
      this.upsertCachedTask(payload.task);
      await this.store.save();
      return {
        task: taskDetail(this.findTask(id), { localNodeId: localId, peers: this.store.state.peers }),
      };
    }
    if (action === 'cancel') {
      throw new BridgeError(403, 'ACTION_NOT_ALLOWED', 'Only the sender can cancel a task.');
    }
    const outcome = applyTaskAction(task, action, { by: localId, message });
    if (outcome.changed) await this.store.save();
    return {
      task: taskDetail(this.findTask(id), { localNodeId: localId, peers: this.store.state.peers }),
    };
  }

  // ------------------------------------------------------- peer task handlers

  handlePeerListTasks(peer, url) {
    const box = url.searchParams.get('box') ?? 'all';
    if (!['inbox', 'outbox', 'all'].includes(box)) {
      throw new BridgeError(400, 'INVALID_ARGUMENT', 'box must be inbox, outbox, or all');
    }
    const limit = asLimit(url.searchParams.get('limit') ?? undefined, 100, 200);
    const afterUpdatedAt = url.searchParams.get('afterUpdatedAt') ?? undefined;
    const afterId = url.searchParams.get('afterId') ?? undefined;
    if (Boolean(afterUpdatedAt) !== Boolean(afterId)) {
      throw new BridgeError(400, 'INVALID_ARGUMENT', 'afterUpdatedAt and afterId must be supplied together');
    }
    const localId = this.store.state.node.id;
    let candidates = this.store.state.tasks.filter((task) => {
      const inRemoteInbox = task.to === localId && task.from === peer.id;
      const inRemoteOutbox = task.from === localId && task.to === peer.id;
      if (box === 'inbox' && !inRemoteInbox) return false;
      if (box === 'outbox' && !inRemoteOutbox) return false;
      return inRemoteInbox || inRemoteOutbox;
    });
    candidates = candidates.sort((left, right) =>
      left.updatedAt.localeCompare(right.updatedAt) || left.id.localeCompare(right.id));
    if (afterUpdatedAt && afterId) {
      candidates = candidates.filter((task) =>
        task.updatedAt > afterUpdatedAt || (task.updatedAt === afterUpdatedAt && task.id > afterId));
    }
    const page = candidates.slice(0, limit).map((task) => cloneJson(task));
    const hasMore = candidates.length > limit;
    return {
      tasks: page,
      hasMore,
      nextUpdatedAt: hasMore ? page.at(-1).updatedAt : null,
      nextId: hasMore ? page.at(-1).id : null,
    };
  }

  handlePeerGetTask(peer, id) {
    const task = this.findTask(id);
    if (task.from !== peer.id && task.to !== peer.id) {
      throw new BridgeError(404, 'TASK_NOT_FOUND', `Task or message not found: ${id}`);
    }
    return cloneJson(task);
  }

  async handlePeerTaskAction(peer, id, body) {
    const task = this.findTask(id);
    if (task.from !== peer.id && task.to !== peer.id) {
      throw new BridgeError(404, 'TASK_NOT_FOUND', `Task or message not found: ${id}`);
    }
    if (typeof body.action !== 'string' || body.action.length === 0) {
      throw new BridgeError(400, 'INVALID_ARGUMENT', 'action is required');
    }
    const callerIsSender = task.from === peer.id;
    if (callerIsSender) {
      if (body.action !== 'cancel' || task.kind !== 'task') {
        throw new BridgeError(403, 'ACTION_NOT_ALLOWED', 'Only the recipient can accept, progress, complete, fail, decline, or read.');
      }
    } else if (body.action === 'cancel') {
      throw new BridgeError(403, 'ACTION_NOT_ALLOWED', 'Only the sender can cancel a task.');
    }
    const outcome = applyTaskAction(task, body.action, { by: peer.id, message: body.message });
    if (outcome.changed) await this.store.save();
    return { task: cloneJson(task) };
  }

  // ---------------------------------------------------------------- files

  async localFiles() {
    const available = await listAvailable(this.config, { limit: 200 });
    return {
      shareDir: this.config.sharedDir,
      inboxDir: this.config.inboxDir,
      outboxDir: this.config.outboxDir,
      published: listPublished(this.config, this.store),
      available: available.files,
      totalAvailable: available.total,
      truncated: available.truncated,
    };
  }

  async remoteFiles(peerRef, { signal } = {}) {
    const peer = this.resolvePeer(peerRef);
    const payload = await new PeerClient(peer, { timeoutMs: this.config.peerTimeoutMs }).listFiles({ signal });
    if (!Array.isArray(payload.files)) {
      throw new BridgeError(502, 'BAD_PEER_RESPONSE', 'The peer returned an invalid file list');
    }
    return {
      peer: { id: peer.id, name: peer.alias || peer.name || peer.id, address: formatAddress(peer.host, peer.port) },
      files: payload.files.map((file) => ({
        id: file.id,
        name: file.name,
        relPath: file.relPath,
        size: file.size,
        sha256: file.sha256,
        mime: file.mime,
        description: file.description ?? '',
        publishedAt: file.publishedAt,
        updatedAt: file.updatedAt,
      })),
      downloadEndpoint: `${peerBaseUrl(peer)}/api/v1/peer/files`,
    };
  }

  async fetchFileFromPeer(peerRef, fileId, { signal } = {}) {
    if (typeof fileId !== 'string' || fileId.length === 0) {
      throw new BridgeError(400, 'INVALID_ARGUMENT', 'fileId is required');
    }
    const peer = this.resolvePeer(peerRef);
    const client = new PeerClient(peer, { timeoutMs: this.config.peerTimeoutMs });
    const listing = await client.listFiles({ signal });
    if (!Array.isArray(listing.files)) {
      throw new BridgeError(502, 'BAD_PEER_RESPONSE', 'The peer returned an invalid file list');
    }
    const file = listing.files.find((candidate) => candidate?.id === fileId);
    if (!file) {
      throw new BridgeError(404, 'FILE_NOT_FOUND', `The peer has not published a file with id ${fileId}`);
    }
    const saved = await downloadPublishedFile({
      config: this.config,
      peer,
      file,
      outgoingToken: peer.outgoingToken,
      timeoutMs: this.config.fetchTimeoutMs,
      signal,
    });
    return { file: saved };
  }

  // ----------------------------------------------------------------- HTTP

  async handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    if (req.method === 'GET' && pathname === '/health') {
      this.sendJson(res, 200, {
        ok: true,
        service: 'dsh-lan-bridge',
        version: VERSION,
        protocol: PROTOCOL_VERSION,
        nodeId: this.store.state.node.id,
        name: this.config.name,
        port: this.port,
        platform: process.platform,
      });
      return;
    }
    if (req.method === 'POST' && pathname === '/api/v1/pair') {
      await this.handlePairRequest(req, res);
      return;
    }
    if (pathname.startsWith('/local/v1/')) {
      await this.handleLocal(req, res, url);
      return;
    }
    if (pathname.startsWith('/api/v1/peer/')) {
      await this.handlePeer(req, res, url);
      return;
    }
    throw new BridgeError(404, 'NOT_FOUND', `No route for ${req.method} ${pathname}`);
  }

  async handleLocal(req, res, url) {
    this.requireLocal(req);
    if (typeof this.extraLocalApi === 'function') {
      const handled = await this.extraLocalApi(req, res, url);
      if (handled) return;
    }
    const abort = new AbortController();
    const requestSignal = abort.signal;
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    const pathname = url.pathname;
    const method = req.method;
    if (method === 'GET' && pathname === '/local/v1/status') {
      this.sendJson(res, 200, { ok: true, status: await this.status() });
      return;
    }
    if (method === 'POST' && pathname === '/local/v1/pairing-code') {
      this.sendJson(res, 200, { ok: true, pairing: this.createPairingCode() });
      return;
    }
    if (method === 'GET' && pathname === '/local/v1/peers') {
      this.sendJson(res, 200, {
        ok: true,
        peers: await this.listPeersWithHealth(),
        unpaired: this.listUnpairedDiscovered(),
      });
      return;
    }
    if (method === 'POST' && pathname === '/local/v1/peers/pair') {
      const body = await this.readJson(req);
      const peer = await this.pairWithPeer(body);
      this.sendJson(res, 200, { ok: true, peer });
      return;
    }
    const unpairMatch = /^\/local\/v1\/peers\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && unpairMatch) {
      const result = await this.unpairPeer(decodeURIComponent(unpairMatch[1]));
      this.sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (method === 'POST' && pathname === '/local/v1/tasks/send') {
      const body = await this.readJson(req, this.config.maxTaskBytes);
      const result = await this.sendTask(body, { signal: requestSignal });
      this.sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (method === 'GET' && pathname === '/local/v1/tasks') {
      const result = await this.listTasks({
        box: url.searchParams.get('box') ?? 'all',
        peer: url.searchParams.get('peer') ?? undefined,
        status: url.searchParams.get('status') ?? undefined,
        unread: truthy(url.searchParams.get('unread')),
        limit: asLimit(url.searchParams.get('limit') ?? undefined, 50, 200),
        sync: !['0', 'false', 'no'].includes((url.searchParams.get('sync') ?? 'true').toLowerCase()),
      }, { signal: requestSignal });
      this.sendJson(res, 200, { ok: true, ...result });
      return;
    }
    const actionMatch = /^\/local\/v1\/tasks\/([^/]+)\/action$/.exec(pathname);
    if (method === 'POST' && actionMatch) {
      const body = await this.readJson(req, 64 * 1024);
      const result = await this.applyLocalTaskAction(
        decodeURIComponent(actionMatch[1]),
        body.action,
        body.message,
        { signal: requestSignal },
      );
      this.sendJson(res, 200, { ok: true, ...result });
      return;
    }
    const taskMatch = /^\/local\/v1\/tasks\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && taskMatch) {
      const result = await this.getLocalTask(decodeURIComponent(taskMatch[1]), {
        sync: !['0', 'false', 'no'].includes((url.searchParams.get('sync') ?? 'true').toLowerCase()),
        signal: requestSignal,
      });
      this.sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (method === 'GET' && pathname === '/local/v1/files') {
      const peer = url.searchParams.get('peer');
      if (peer) {
        this.sendJson(res, 200, { ok: true, ...(await this.remoteFiles(peer, { signal: requestSignal })) });
      } else {
        this.sendJson(res, 200, { ok: true, ...(await this.localFiles()) });
      }
      return;
    }
    if (method === 'POST' && pathname === '/local/v1/files/publish') {
      const body = await this.readJson(req);
      const files = await publishPath(this.config, this.store, body.path, body.description);
      this.sendJson(res, 200, { ok: true, files, shareDir: this.config.sharedDir });
      return;
    }
    if (method === 'POST' && pathname === '/local/v1/files/unpublish') {
      const body = await this.readJson(req);
      const file = await unpublish(this.store, validateText(body.id, 'id', { required: true, max: 80, trim: true }));
      this.sendJson(res, 200, { ok: true, file });
      return;
    }
    if (method === 'POST' && pathname === '/local/v1/files/fetch') {
      const body = await this.readJson(req);
      const result = await this.fetchFileFromPeer(body.peer, body.fileId ?? body.id, { signal: requestSignal });
      this.sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (method === 'POST' && pathname === '/local/v1/shutdown') {
      if (!this.allowShutdown) {
        throw new BridgeError(
          403,
          'SHUTDOWN_NOT_ALLOWED',
          'This LAN bridge is embedded in another application. Disable the plugin or close the host application instead.',
        );
      }
      this.sendJson(res, 200, { ok: true, stopping: true });
      setImmediate(() => {
        void this.stop().catch(() => {});
      });
      return;
    }
    throw new BridgeError(404, 'NOT_FOUND', `No local route for ${method} ${pathname}`);
  }

  async handlePeer(req, res, url) {
    const pathname = url.pathname;
    const method = req.method;
    const peer = this.authPeer(req);
    if (method === 'POST' && pathname === '/api/v1/peer/tasks') {
      const body = await this.readJson(req, this.config.maxTaskBytes);
      const task = await this.receiveTask(peer, body);
      this.sendJson(res, 200, { ok: true, task: cloneJson(task) });
      return;
    }
    if (method === 'GET' && pathname === '/api/v1/peer/tasks') {
      this.sendJson(res, 200, { ok: true, ...this.handlePeerListTasks(peer, url) });
      return;
    }
    const actionMatch = /^\/api\/v1\/peer\/tasks\/([^/]+)\/action$/.exec(pathname);
    if (method === 'POST' && actionMatch) {
      const body = await this.readJson(req, 64 * 1024);
      const result = await this.handlePeerTaskAction(peer, decodeURIComponent(actionMatch[1]), body);
      this.sendJson(res, 200, { ok: true, ...result });
      return;
    }
    const taskMatch = /^\/api\/v1\/peer\/tasks\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && taskMatch) {
      this.sendJson(res, 200, { ok: true, task: this.handlePeerGetTask(peer, decodeURIComponent(taskMatch[1])) });
      return;
    }
    if (method === 'GET' && pathname === '/api/v1/peer/files') {
      this.sendJson(res, 200, { ok: true, files: listPublished(this.config, this.store) });
      return;
    }
    const contentMatch = /^\/api\/v1\/peer\/files\/([^/]+)\/content$/.exec(pathname);
    if (method === 'GET' && contentMatch) {
      let resolved;
      try {
        resolved = publicFileRecord(this.config, this.store, decodeURIComponent(contentMatch[1]));
      } catch (error) {
        throw error;
      }
      const { record, filePath } = resolved;
      let info;
      try {
        info = await fsp.stat(filePath);
      } catch (error) {
        if (error?.code === 'ENOENT') {
          throw new BridgeError(404, 'FILE_NOT_FOUND', 'The published file no longer exists in the sender shared folder');
        }
        throw error;
      }
      if (!info.isFile()) throw new BridgeError(404, 'FILE_NOT_FOUND', 'The published path is no longer a regular file');
      res.statusCode = 200;
      res.setHeader('Content-Type', record.mime || 'application/octet-stream');
      res.setHeader('Content-Length', String(info.size));
      res.setHeader('X-Content-Sha256', record.sha256);
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(record.name).replace(/['()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      await new Promise((resolve, reject) => {
        const stream = fs.createReadStream(filePath);
        stream.on('error', reject);
        res.on('finish', resolve);
        res.on('close', resolve);
        stream.pipe(res);
      });
      return;
    }
    if (method === 'POST' && pathname === '/api/v1/peer/revoke') {
      await this.readJson(req, 16 * 1024);
      this.store.state.peers = this.store.state.peers.filter((candidate) => candidate.id !== peer.id);
      await this.store.save();
      this.sendJson(res, 200, { ok: true, revoked: true });
      return;
    }
    throw new BridgeError(404, 'NOT_FOUND', `No peer route for ${method} ${pathname}`);
  }
}

export { normalizePairingCode, broadcastTargets };
