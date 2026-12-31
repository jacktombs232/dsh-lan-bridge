import net from 'node:net';
import { BridgeError } from './errors.js';

export function formatAddress(host, port) {
  const value = String(host);
  const safeHost = value.includes(':') && !value.startsWith('[') ? `[${value}]` : value;
  return `${safeHost}:${port}`;
}

export function peerBaseUrl(peer) {
  return `http://${formatAddress(peer.host, peer.port)}`;
}

/** Parse "host:port", "host", or an http:// URL and return its origin and components. */
export function parseTarget(target, defaultPort = 8787) {
  let text = String(target ?? '').trim();
  if (!text) throw new BridgeError(400, 'INVALID_TARGET', 'target must be a host name or host:port');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new BridgeError(400, 'INVALID_TARGET', `Invalid target: ${target}`);
  }
  if (url.protocol !== 'http:') {
    throw new BridgeError(400, 'INVALID_TARGET', 'Only http:// LAN targets are supported');
  }
  if (url.username || url.password) {
    throw new BridgeError(400, 'INVALID_TARGET', 'Credentials are not allowed in a target');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new BridgeError(400, 'INVALID_TARGET', 'target must not contain a path');
  }
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;
  if (host.includes(':')) {
    throw new BridgeError(400, 'INVALID_TARGET', 'IPv6 targets are not supported by this version; use an IPv4 address or host name');
  }
  const port = url.port ? Number(url.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BridgeError(400, 'INVALID_TARGET', 'target port must be from 1 to 65535');
  }
  return { host, port, baseUrl: `http://${formatAddress(host, port)}` };
}

/**
 * Find the first TCP port at or above start that is free on the bridge's
 * wildcard bind address. Used to give a same-host Codex node a distinct port
 * without ever silently sharing the DSH node's port.
 */
export async function findAvailablePort(start = 8788, { attempts = 100, host = '0.0.0.0' } = {}) {
  for (let offset = 0; offset < attempts; offset += 1) {
    const port = start + offset;
    if (port > 65535) break;
    const available = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(port, host, () => {
        probe.close(() => resolve(true));
      });
    });
    if (available) return port;
  }
  throw new BridgeError(500, 'NO_FREE_PORT', `No free TCP port found from ${start} to ${start + attempts - 1}`);
}
