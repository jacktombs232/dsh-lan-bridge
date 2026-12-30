import dgram from 'node:dgram';
import os from 'node:os';
import { VERSION } from './config.js';
import { normalizeRemoteAddress, randomToken, signDiscovery, verifyDiscovery } from './security.js';

const DISCOVERY_MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;
const MAX_DISCOVERY_PACKET_BYTES = 2048;
const MAX_DISCOVERED_CANDIDATES = 256;
const CANDIDATE_RATE_LIMIT = 30;
const CANDIDATE_RATE_WINDOW_MS = 10000;
const MAX_RATE_ENTRIES = 512;

function ipv4ToNumber(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined;
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function numberToIpv4(value) {
  return [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.');
}

/** Broadcast addresses for each non-internal IPv4 interface, plus limited broadcast. */
export function broadcastTargets() {
  const targets = new Set(['255.255.255.255']);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const info of addresses ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const address = ipv4ToNumber(info.address);
      const mask = ipv4ToNumber(info.netmask);
      if (address === undefined || mask === undefined) continue;
      targets.add(numberToIpv4(((address & mask) | (~mask >>> 0)) >>> 0));
    }
  }
  return [...targets];
}

function validateDiscoveryPacket(packet) {
  if (!packet || typeof packet !== 'object') return false;
  if (packet.t !== 'dsh-lan-bridge-discovery' || packet.v !== 1) return false;
  if (!packet.node || typeof packet.node !== 'object') return false;
  if (typeof packet.node.id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(packet.node.id)) return false;
  if (typeof packet.node.name !== 'string' || packet.node.name.length > 120) return false;
  if (!Number.isInteger(packet.node.port) || packet.node.port < 1 || packet.node.port > 65535) return false;
  if (!Number.isFinite(packet.ts) || typeof packet.nonce !== 'string' || typeof packet.sig !== 'string') return false;
  return true;
}

/**
 * UDP broadcast presence. Unknown nodes are shown as unpaired candidates.
 * Discovery is deliberately NOT allowed to change a paired peer's stored host
 * or port: a replayed (validly signed) beacon must never be able to redirect
 * bearer-token-bearing requests to another machine. Changing endpoints requires
 * a fresh pairing, or a future authenticated endpoint-update flow.
 */
export class Discovery {
  constructor({ config, servicePort, store }) {
    this.config = config;
    this.servicePort = servicePort;
    this.store = store;
    this.socket = undefined;
    this.timer = undefined;
    this.listening = false;
    this.error = null;
    this.lastBroadcastAt = null;
    this.discovered = new Map();
    this.seenNonces = new Map();
    this.candidateRates = new Map();
    this.targets = broadcastTargets();
  }

  async start() {
    if (!this.config.discovery) return false;
    this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket.on('message', (message, rinfo) => {
      try {
        this.handleMessage(message, rinfo);
      } catch {
        // Malformed discovery traffic must never stop the bridge.
      }
    });
    this.socket.on('error', (error) => {
      this.error = error.message;
      this.listening = false;
    });
    const bound = await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      this.socket.once('error', (error) => {
        this.error = error.message;
        finish(false);
      });
      this.socket.bind(this.config.discoveryPort, '0.0.0.0', () => {
        try {
          this.socket.setBroadcast(true);
          this.listening = true;
          this.error = null;
          finish(true);
        } catch (error) {
          this.error = error.message;
          finish(false);
        }
      });
    });
    if (!bound) {
      await this.stopSocket();
      this.socket = undefined;
      return false;
    }
    this.broadcast();
    this.timer = setInterval(() => this.broadcast(), this.config.broadcastIntervalMs);
    this.timer.unref?.();
    return true;
  }

  broadcast() {
    if (!this.socket || !this.listening || !this.store.state) return;
    const node = this.store.state.node;
    const ts = Date.now();
    const nonce = randomToken(9);
    const packet = {
      t: 'dsh-lan-bridge-discovery',
      v: 1,
      node: {
        id: node.id,
        name: this.config.name.slice(0, 80),
        port: this.servicePort,
        platform: process.platform,
        version: VERSION,
      },
      ts,
      nonce,
      sig: signDiscovery({
        nodeId: node.id,
        port: this.servicePort,
        ts,
        nonce,
        privateKeyPem: node.privateKeyPem,
      }),
    };
    const payload = Buffer.from(JSON.stringify(packet));
    this.lastBroadcastAt = new Date().toISOString();
    for (const target of this.targets) {
      try {
        this.socket.send(payload, 0, payload.length, this.config.discoveryPort, target, () => {});
      } catch {
        // One unavailable interface must not stop broadcasts on the others.
      }
    }
  }

  handleMessage(message, rinfo) {
    const raw = Buffer.isBuffer(message) ? message : Buffer.from(String(message));
    if (raw.length > MAX_DISCOVERY_PACKET_BYTES) return;
    let packet;
    try {
      packet = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    if (!validateDiscoveryPacket(packet)) return;
    if (!this.store.state || packet.node.id === this.store.state.node.id) return;
    if (Math.abs(Date.now() - packet.ts) > DISCOVERY_MAX_CLOCK_SKEW_MS) return;

    const host = normalizeRemoteAddress(rinfo.address);
    const peer = this.store.state.peers.find((candidate) => candidate.id === packet.node.id);
    if (peer) {
      if (!verifyDiscovery({
        nodeId: packet.node.id,
        port: packet.node.port,
        ts: packet.ts,
        nonce: packet.nonce,
        publicKeyPem: peer.publicKeyPem,
        signature: packet.sig,
      })) return;
      const seen = this.seenNonces.get(peer.id) ?? new Map();
      if (seen.has(packet.nonce)) return;
      seen.set(packet.nonce, packet.ts);
      for (const [nonce, ts] of seen) {
        if (ts < packet.ts - DISCOVERY_MAX_CLOCK_SKEW_MS) seen.delete(nonce);
      }
      this.seenNonces.set(peer.id, seen);
      // Keep the endpoint pinned at pairing time. The verified beacon proves
      // presence only; it does not authorize a host/port change.
      this.discovered.set(peer.id, {
        nodeId: peer.id,
        name: packet.node.name,
        host: peer.host,
        port: peer.port,
        platform: typeof packet.node.platform === 'string' ? packet.node.platform : null,
        version: typeof packet.node.version === 'string' ? packet.node.version : null,
        paired: true,
        verified: true,
        lastSeenAt: new Date().toISOString(),
      });
      return;
    }

    if (!this.allowCandidatePacket(host)) return;
    this.trimCandidates();
    this.discovered.set(packet.node.id, {
      nodeId: packet.node.id,
      name: packet.node.name,
      host,
      port: packet.node.port,
      platform: typeof packet.node.platform === 'string' ? packet.node.platform : null,
      version: typeof packet.node.version === 'string' ? packet.node.version : null,
      paired: false,
      verified: false,
      lastSeenAt: new Date().toISOString(),
    });
  }

  /** Bound unauthenticated candidate creation rate per source address. */
  allowCandidatePacket(host) {
    const now = Date.now();
    if (this.candidateRates.size >= MAX_RATE_ENTRIES) this.candidateRates.clear();
    const entry = this.candidateRates.get(host);
    if (!entry || entry.resetAt <= now) {
      this.candidateRates.set(host, { count: 1, resetAt: now + CANDIDATE_RATE_WINDOW_MS });
      return true;
    }
    if (entry.count >= CANDIDATE_RATE_LIMIT) return false;
    entry.count += 1;
    return true;
  }

  /** Evict the least-recently-seen candidate when the table is full. */
  trimCandidates() {
    let unpairedCount = 0;
    for (const entry of this.discovered.values()) {
      if (!entry.paired) unpairedCount += 1;
    }
    if (unpairedCount < MAX_DISCOVERED_CANDIDATES) return;
    let oldestId;
    let oldestTime = Infinity;
    for (const [id, entry] of this.discovered) {
      if (entry.paired) continue;
      const seen = Date.parse(entry.lastSeenAt);
      if (seen < oldestTime) {
        oldestTime = seen;
        oldestId = id;
      }
    }
    if (oldestId !== undefined) this.discovered.delete(oldestId);
  }

  /** Currently visible nodes, with stale entries aged out. */
  snapshot() {
    const ttl = Math.max(8000, this.config.broadcastIntervalMs * 3 + 2000);
    const now = Date.now();
    for (const [id, entry] of this.discovered) {
      if (now - Date.parse(entry.lastSeenAt) > ttl) this.discovered.delete(id);
    }
    return [...this.discovered.values()].map((entry) => ({ ...entry }));
  }

  async stopSocket() {
    const socket = this.socket;
    if (!socket) return;
    await new Promise((resolve) => {
      try {
        socket.close(() => resolve());
      } catch {
        resolve();
      }
    });
    this.listening = false;
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.stopSocket();
    this.socket = undefined;
  }
}
