import fs from 'node:fs';
import { BridgeError } from './errors.js';
import { loadConfig } from './config.js';

function connectionMessage(port, error) {
  const code = error?.cause?.code;
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') {
    return `The local LAN bridge daemon is not reachable at 127.0.0.1:${port}. Start it with "dsh-lan-bridge serve" (Codex MCP and the DSH plugin start it automatically).`;
  }
  return `Could not contact the local LAN bridge at 127.0.0.1:${port}: ${error?.cause?.message ?? error?.message ?? error}`;
}

/**
 * Client for the loopback-only /local/v1 API. The admin token is read from the
 * state file owned by this node and never leaves the machine.
 */
export class LocalBridgeClient {
  constructor({ configPath, overrides = {}, port, adminToken, timeoutMs = 60000 } = {}) {
    this.configPath = configPath;
    this.overrides = { ...overrides };
    this.portOverride = port;
    this.adminTokenOverride = adminToken;
    this.timeoutMs = timeoutMs;
  }

  updateRuntime({ port, adminToken } = {}) {
    if (port !== undefined) this.portOverride = port;
    if (adminToken !== undefined) this.adminTokenOverride = adminToken;
  }

  runtime() {
    const config = loadConfig({ configPath: this.configPath, overrides: this.overrides });
    let adminToken = this.adminTokenOverride;
    if (!adminToken) {
      try {
        const state = JSON.parse(fs.readFileSync(config.statePath, 'utf8').replace(/^\uFEFF/, ''));
        adminToken = state?.node?.adminToken;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
    return { config, port: this.portOverride ?? config.port, adminToken };
  }

  async request(method, pathname, { body, signal, timeoutMs } = {}) {
    const { config, port, adminToken } = this.runtime();
    if (!adminToken) {
      throw new BridgeError(503, 'DAEMON_NOT_READY', 'The local LAN bridge has not finished initializing. Try again in a moment.');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('local request timed out')), timeoutMs ?? this.timeoutMs);
    timer.unref?.();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${port}/local/v1${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${adminToken}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) throw new BridgeError(499, 'ABORTED', 'The operation was aborted');
      if (controller.signal.aborted) throw new BridgeError(504, 'LOCAL_TIMEOUT', 'The local LAN bridge took too long to respond');
      throw new BridgeError(503, 'DAEMON_UNAVAILABLE', connectionMessage(port, error));
    } finally {
      clearTimeout(timer);
    }
    let text;
    try {
      text = await response.text();
    } catch (error) {
      throw new BridgeError(502, 'LOCAL_BAD_RESPONSE', `Could not read the local bridge response: ${error.message}`);
    }
    let payload;
    try {
      payload = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      throw new BridgeError(502, 'LOCAL_BAD_RESPONSE', 'The local LAN bridge returned a non-JSON response');
    }
    if (!response.ok || payload.ok === false) {
      const error = payload?.error;
      throw new BridgeError(
        response.status >= 500 ? 502 : response.status,
        error?.code ?? 'LOCAL_REQUEST_FAILED',
        error?.message ?? `The local LAN bridge request failed with HTTP ${response.status}`,
      );
    }
    return payload;
  }

  get(pathname, options) {
    return this.request('GET', pathname, options);
  }

  post(pathname, body, options) {
    return this.request('POST', pathname, { ...options, body: body ?? {} });
  }

  delete(pathname, options) {
    return this.request('DELETE', pathname, options);
  }
}
