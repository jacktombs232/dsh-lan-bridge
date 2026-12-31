import { BridgeError, errorPayload } from './errors.js';

const SETTINGS_API = '/api/lan-bridge';
const MAX_BODY_BYTES = 8192;

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new BridgeError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
    }
    chunks.push(chunk);
  }
  if (total === 0) return {};
  let payload;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BridgeError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new BridgeError(400, 'INVALID_JSON', 'Request body must be a JSON object');
  }
  return payload;
}

/**
 * Same-origin settings API for the DSH Web client. The route is registered on
 * DSH's webServer with its default `auth: 'required'` admission, so a live
 * authenticated Peer is already required; the handler also refuses requests
 * without that Peer. This is the user-only control plane (not agent tools).
 */
export function createControlApi({ status, setEnabled, setAutoRun, unpairPeer }) {
  return async function controlApi(req, res, peer) {
    const send = (httpStatus, payload) => {
      if (res.writableEnded || res.destroyed) return;
      const body = Buffer.from(JSON.stringify(payload));
      res.statusCode = httpStatus;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Length', String(body.length));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(body);
    };
    if (peer === undefined || peer === null) {
      send(403, {
        ok: false,
        error: { code: 'UNAUTHORIZED', message: 'An authenticated DSH browser session is required' },
      });
      return;
    }
    const method = String(req.method ?? 'GET').toUpperCase();
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname.replace(/\/+$/, '');
    try {
      if (method === 'GET' && pathname === `${SETTINGS_API}/status`) {
        send(200, { ok: true, status: await status() });
        return;
      }
      if (method === 'POST' && pathname === `${SETTINGS_API}/enabled`) {
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          throw new BridgeError(400, 'INVALID_ARGUMENT', 'enabled must be true or false');
        }
        send(200, { ok: true, status: await setEnabled(body.enabled) });
        return;
      }
      if (method === 'POST' && pathname === `${SETTINGS_API}/autorun`) {
        if (typeof setAutoRun !== 'function') {
          throw new BridgeError(
            503,
            'AUTO_RUN_UNAVAILABLE',
            'Automatic inbox handling is not available in this bridge process',
          );
        }
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          throw new BridgeError(400, 'INVALID_ARGUMENT', 'enabled must be true or false');
        }
        send(200, { ok: true, status: await setAutoRun(body.enabled) });
        return;
      }
      if (method === 'POST' && pathname === `${SETTINGS_API}/peers/unpair`) {
        if (typeof unpairPeer !== 'function') {
          throw new BridgeError(
            503,
            'PEER_CONTROL_UNAVAILABLE',
            'Removing paired nodes is not available in this bridge process',
          );
        }
        const body = await readJsonBody(req);
        if (typeof body.peerId !== 'string' || body.peerId.trim().length === 0) {
          throw new BridgeError(400, 'INVALID_ARGUMENT', 'peerId must be a non-empty string');
        }
        send(200, { ok: true, ...(await unpairPeer(body.peerId.trim())) });
        return;
      }
      send(404, {
        ok: false,
        error: { code: 'NOT_FOUND', message: `No LAN bridge settings route for ${method} ${pathname}` },
      });
    } catch (error) {
      const payload = errorPayload(error);
      const httpStatus = error instanceof BridgeError ? error.status : 500;
      if (!(error instanceof BridgeError)) {
        console.error(`[dsh-lan-bridge] settings API ${method} ${pathname}:`, error);
      }
      send(httpStatus, payload);
    }
  };
}

export { SETTINGS_API };
