import crypto from 'node:crypto';
import { BridgeError } from './errors.js';

const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const NODE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function randomId(prefix, bytes = 12) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;
}

export function newNodeId() {
  return `node_${crypto.randomBytes(16).toString('hex')}`;
}

export function newIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    id: newNodeId(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

export function validateNodeId(value) {
  if (typeof value !== 'string' || !NODE_ID_PATTERN.test(value)) {
    throw new BridgeError(400, 'INVALID_NODE_ID', 'node id must be 8–64 characters using letters, digits, "_" or "-"');
  }
  return value;
}

/** Validate and canonicalize a peer's Ed25519 public key in SPKI PEM form. */
export function normalizePublicKey(pem) {
  if (typeof pem !== 'string' || pem.length > 4096) {
    throw new BridgeError(400, 'INVALID_PUBLIC_KEY', 'publicKey must be an Ed25519 PEM string');
  }
  try {
    const key = crypto.createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new Error('not an Ed25519 key');
    }
    return key.export({ type: 'spki', format: 'pem' }).toString();
  } catch {
    throw new BridgeError(400, 'INVALID_PUBLIC_KEY', 'publicKey must be a valid Ed25519 public key');
  }
}

export function generatePairingCode() {
  const bytes = crypto.randomBytes(8);
  let compact = '';
  for (let index = 0; index < 8; index += 1) {
    compact += PAIRING_ALPHABET[bytes[index] % PAIRING_ALPHABET.length];
  }
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

export function normalizePairingCode(code) {
  return String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashPairingCode(code) {
  return crypto.createHash('sha256').update(normalizePairingCode(code)).digest('hex');
}

export function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function discoveryMessage({ nodeId, port, ts, nonce }) {
  return `dsh-lan-bridge-discovery-v1|${nodeId}|${port}|${ts}|${nonce}`;
}

export function signDiscovery({ nodeId, port, ts, nonce, privateKeyPem }) {
  return crypto.sign(null, Buffer.from(discoveryMessage({ nodeId, port, ts, nonce })), privateKeyPem).toString('base64url');
}

export function verifyDiscovery({ nodeId, port, ts, nonce, publicKeyPem, signature }) {
  try {
    return crypto.verify(
      null,
      Buffer.from(discoveryMessage({ nodeId, port, ts, nonce })),
      publicKeyPem,
      Buffer.from(signature, 'base64url'),
    );
  } catch {
    return false;
  }
}

export function isLoopback(address) {
  if (typeof address !== 'string') return false;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export function normalizeRemoteAddress(address) {
  if (typeof address !== 'string') return '';
  return address.startsWith('::ffff:') ? address.slice(7) : address;
}
