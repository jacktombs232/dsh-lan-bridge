import { BridgeError } from './errors.js';

/**
 * Read a JSON response body with a hard byte cap. Used for every peer-facing
 * request so a paired but malicious peer cannot make the bridge buffer an
 * unbounded chunked response. The caller keeps its AbortController timer alive
 * until this function resolves so a body that stalls also times out.
 */
export async function readResponseTextLimited(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new BridgeError(
      502,
      'PEER_RESPONSE_TOO_LARGE',
      `The peer response is larger than the ${maxBytes}-byte safety limit`,
    );
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new BridgeError(
          502,
          'PEER_RESPONSE_TOO_LARGE',
          `The peer response exceeded the ${maxBytes}-byte safety limit`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}
