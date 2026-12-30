import { BridgeError } from './errors.js';
import { readResponseTextLimited } from './json-response.js';
import { peerBaseUrl } from './net.js';

const MAX_PEER_JSON_BYTES = 16 * 1024 * 1024;
const MAX_TASK_PAGE_BYTES = 24 * 1024 * 1024;
const TASK_PAGE_LIMIT = 8;
const MAX_TASKS_PER_SYNC = 2000;
const MAX_SYNC_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_SYNC_PAGES = 250;

function describeFetchError(error) {
  const cause = error?.cause;
  if (cause?.code === 'ECONNREFUSED') return 'connection refused';
  if (cause?.code === 'EHOSTUNREACH') return 'host unreachable';
  if (cause?.code === 'ENETUNREACH') return 'network unreachable';
  if (cause?.code === 'ENOTFOUND') return 'host not found';
  return error?.message ?? String(error);
}

/** HTTP client authenticated with the local node's outgoing bearer token for one peer. */
export class PeerClient {
  constructor(peer, { timeoutMs = 15000 } = {}) {
    this.peer = peer;
    this.timeoutMs = timeoutMs;
  }

  async request(method, pathname, {
    body,
    signal,
    timeoutMs,
    maxResponseBytes = MAX_PEER_JSON_BYTES,
    withMeta = false,
  } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('peer request timed out')), timeoutMs ?? this.timeoutMs);
    timer.unref?.();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const url = `${peerBaseUrl(this.peer)}${pathname}`;
    let response;
    let text;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.peer.outgoingToken}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: combined,
      });
      // Keep the timer active through body consumption, not just response headers.
      text = await readResponseTextLimited(response, maxResponseBytes);
    } catch (error) {
      if (signal?.aborted) throw new BridgeError(499, 'ABORTED', 'The peer request was aborted');
      if (controller.signal.aborted) {
        throw new BridgeError(504, 'PEER_TIMEOUT', `Peer ${this.peer.name || this.peer.id} at ${this.peer.host}:${this.peer.port} timed out`);
      }
      if (error instanceof BridgeError) throw error;
      throw new BridgeError(
        502,
        'PEER_UNREACHABLE',
        `Cannot reach peer ${this.peer.alias || this.peer.name || this.peer.host} at ${this.peer.host}:${this.peer.port}: ${describeFetchError(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
    let payload;
    try {
      payload = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      throw new BridgeError(502, 'BAD_PEER_RESPONSE', `Peer at ${this.peer.host}:${this.peer.port} returned a non-JSON response`);
    }
    if (!response.ok || payload.ok === false) {
      const remoteError = payload?.error;
      const status = response.status >= 500 ? 502 : response.status;
      throw new BridgeError(
        status,
        remoteError?.code ?? 'PEER_REQUEST_FAILED',
        remoteError?.message ?? `Peer request failed with HTTP ${response.status}`,
      );
    }
    if (withMeta) return { payload, bytes: Buffer.byteLength(text, 'utf8') };
    return payload;
  }

  async sendTask(task, { signal } = {}) {
    return this.request('POST', '/api/v1/peer/tasks', { body: task, signal });
  }

  async getTask(id, { signal } = {}) {
    return this.request('GET', `/api/v1/peer/tasks/${encodeURIComponent(id)}`, { signal });
  }

  async taskAction(id, action, message, { signal } = {}) {
    return this.request('POST', `/api/v1/peer/tasks/${encodeURIComponent(id)}/action`, {
      body: { action, ...(message === undefined ? {} : { message }) },
      signal,
    });
  }

  async listFiles({ signal } = {}) {
    return this.request('GET', '/api/v1/peer/files', { signal });
  }

  async listTaskBoxPage(box, { limit = TASK_PAGE_LIMIT, afterUpdatedAt, afterId, signal } = {}) {
    const query = new URLSearchParams({ box, limit: String(limit) });
    if (afterUpdatedAt) query.set('afterUpdatedAt', afterUpdatedAt);
    if (afterId) query.set('afterId', afterId);
    const { payload, bytes } = await this.request('GET', `/api/v1/peer/tasks?${query.toString()}`, {
      signal,
      maxResponseBytes: MAX_TASK_PAGE_BYTES,
      withMeta: true,
    });
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.tasks)) {
      throw new BridgeError(502, 'BAD_PEER_RESPONSE', 'The peer returned an invalid task list');
    }
    return { ...payload, responseBytes: bytes };
  }

  async allTasksInBox(box, { signal } = {}) {
    const all = [];
    let totalBytes = 0;
    let afterUpdatedAt;
    let afterId;
    for (let page = 0; page < MAX_SYNC_PAGES; page += 1) {
      const payload = await this.listTaskBoxPage(box, {
        limit: TASK_PAGE_LIMIT,
        afterUpdatedAt,
        afterId,
        signal,
      });
      totalBytes += payload.responseBytes;
      all.push(...payload.tasks);
      if (totalBytes > MAX_SYNC_TOTAL_BYTES || all.length > MAX_TASKS_PER_SYNC) {
        throw new BridgeError(
          502,
          'PEER_SYNC_TOO_LARGE',
          `Outbox reconciliation exceeds the sync budget (${MAX_TASKS_PER_SYNC} tasks or ${MAX_SYNC_TOTAL_BYTES} bytes). The remote task history is too large to sync at once.`,
        );
      }
      if (!payload.hasMore) return all;
      if (!payload.nextUpdatedAt || !payload.nextId) {
        throw new BridgeError(502, 'BAD_PEER_RESPONSE', 'The peer returned an incomplete task pagination cursor');
      }
      afterUpdatedAt = payload.nextUpdatedAt;
      afterId = payload.nextId;
    }
    throw new BridgeError(
      502,
      'PEER_SYNC_TOO_LARGE',
      `Outbox reconciliation exceeded the ${MAX_SYNC_PAGES}-page sync limit. The remote task history is too large to sync at once.`,
    );
  }

  async revoke({ signal } = {}) {
    return this.request('POST', '/api/v1/peer/revoke', { body: {}, signal });
  }
}
