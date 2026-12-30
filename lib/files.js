import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BridgeError } from './errors.js';
import { readResponseTextLimited } from './json-response.js';
import { peerBaseUrl } from './net.js';
import { randomId } from './security.js';

const MIME_TYPES = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const MAX_PUBLISH_FILES = 500;

export function mimeForFile(name) {
  return MIME_TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
}

export function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function toPosixRelative(root, candidate) {
  return path.relative(root, candidate).split(path.sep).join('/');
}

function rejectedPath(message = 'The path is outside the bridge shared folder') {
  return new BridgeError(403, 'PATH_OUTSIDE_SHARE', message);
}

/** Resolve a publish or download target and prove its real path is inside the shared folder. */
export function resolveSharedPath(config, input, { allowRoot = false, forPublish = false } = {}) {
  if (typeof input !== 'string' || input.trim().length === 0 || input.includes('\0')) {
    throw new BridgeError(400, 'INVALID_PATH', 'path must be a non-empty relative or absolute path');
  }
  const relativeInput = input.trim().split(/[\\/]+/).join(path.sep);
  const logicalRoot = path.resolve(config.sharedDir);
  const lexical = path.isAbsolute(input) ? path.resolve(input) : path.resolve(logicalRoot, relativeInput);
  if (!isInside(logicalRoot, lexical)) throw rejectedPath();
  let realRoot;
  try {
    realRoot = fs.realpathSync(logicalRoot);
  } catch {
    throw new BridgeError(500, 'SHARE_UNAVAILABLE', `Shared folder is unavailable: ${logicalRoot}`);
  }
  let realTarget;
  try {
    realTarget = fs.realpathSync(lexical);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new BridgeError(404, 'FILE_NOT_FOUND', `Path not found in the shared folder: ${input}`);
    throw error;
  }
  if (!isInside(realRoot, realTarget)) throw rejectedPath();
  if (realTarget === realRoot && !allowRoot) throw new BridgeError(400, 'INVALID_PATH', 'Choose a file or subfolder, not the shared folder root');
  const relative = toPosixRelative(realRoot, realTarget);
  if (forPublish && relative.split('/')[0].toLowerCase() === 'inbox') {
    throw new BridgeError(403, 'INBOX_NOT_PUBLISHABLE', 'Files inside inbox/ were received from peers and cannot be published');
  }
  if (forPublish && relative.split('/').some((part) => part.startsWith('.lan-bridge-'))) {
    throw new BridgeError(400, 'INVALID_PATH', 'Temporary bridge files cannot be published');
  }
  return { realRoot, realTarget, relative, logical: lexical };
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

async function collectRegularFiles(startDir, { skipDir, maxFiles = MAX_PUBLISH_FILES } = {}) {
  const files = [];
  async function visit(directory, depth) {
    if (depth > 20) return;
    let entries;
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name === '.lan-bridge-part' || entry.name.startsWith('.lan-bridge-part-')) continue;
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (skipDir && path.resolve(full) === skipDir) continue;
        await visit(full, depth + 1);
      } else if (entry.isFile()) {
        files.push(full);
        if (files.length > maxFiles) {
          throw new BridgeError(413, 'TOO_MANY_FILES', `A single publish is limited to ${maxFiles} files`);
        }
      }
    }
  }
  await visit(startDir, 0);
  return files;
}

function publicFile(record) {
  return {
    id: record.id,
    name: record.name,
    relPath: record.relPath,
    size: record.size,
    sha256: record.sha256,
    mime: record.mime,
    description: record.description ?? '',
    publishedAt: record.publishedAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Publish a file or directory that lives inside the dedicated shared folder.
 * Existing publications for the same relative paths are refreshed in place.
 */
export async function publishPath(config, store, inputPath, description) {
  const resolved = resolveSharedPath(config, inputPath, { allowRoot: true, forPublish: true });
  const stat = await fsp.stat(resolved.realTarget);
  let files;
  if (stat.isDirectory()) {
    files = await collectRegularFiles(resolved.realTarget, { skipDir: path.resolve(config.inboxDir) });
  } else if (stat.isFile()) {
    files = [resolved.realTarget];
  } else {
    throw new BridgeError(400, 'INVALID_PATH', 'Only regular files and directories can be published');
  }
  if (files.length === 0) {
    throw new BridgeError(400, 'NO_FILES', 'No regular files were found to publish');
  }
  if (description !== undefined && (typeof description !== 'string' || description.length > 1000)) {
    throw new BridgeError(400, 'INVALID_DESCRIPTION', 'description must be a string of at most 1000 characters');
  }
  const now = new Date().toISOString();
  // Validate and hash the whole batch before making any record visible. A
  // partial failure (large file, file removed mid-listing, unreadable bytes)
  // must not publish an arbitrary subset of a directory.
  const planned = [];
  for (const file of files) {
    const realFile = await fsp.realpath(file);
    if (!isInside(resolved.realRoot, realFile)) throw rejectedPath();
    const relPath = toPosixRelative(resolved.realRoot, realFile);
    if (relPath.toLowerCase().split('/')[0] === 'inbox') {
      throw new BridgeError(403, 'INBOX_NOT_PUBLISHABLE', 'Files inside inbox/ cannot be published');
    }
    const info = await fsp.stat(realFile);
    if (!info.isFile()) continue;
    if (info.size > config.maxFileBytes) {
      throw new BridgeError(413, 'FILE_TOO_LARGE', `${relPath} is larger than the configured maxFileBytes (${config.maxFileBytes})`);
    }
    planned.push({
      relPath,
      name: path.basename(realFile),
      size: info.size,
      sha256: await sha256File(realFile),
    });
  }
  const previousFiles = store.state.files;
  const nextFiles = previousFiles.map((record) => ({
    ...record,
    ...(record.description === undefined ? { description: '' } : {}),
  }));
  for (const item of planned) {
    const existingIndex = nextFiles.findIndex((candidate) => candidate.relPath === item.relPath);
    const existing = existingIndex === -1 ? undefined : nextFiles[existingIndex];
    const record = {
      ...(existing ?? {
        id: randomId('file'),
        relPath: item.relPath,
        publishedAt: now,
      }),
      name: item.name,
      size: item.size,
      sha256: item.sha256,
      mime: mimeForFile(item.name),
      description: description === undefined ? (existing?.description ?? '') : description,
      updatedAt: now,
    };
    if (existingIndex === -1) nextFiles.push(record);
    else nextFiles[existingIndex] = record;
  }
  store.state.files = nextFiles;
  try {
    await store.save();
  } catch (error) {
    store.state.files = previousFiles;
    throw error;
  }
  return planned.map((item) => publicFile(nextFiles.find((candidate) => candidate.relPath === item.relPath)));
}

export function listPublished(config, store) {
  return store.state.files
    .map((record) => {
      const recordFile = path.join(config.sharedDir, ...record.relPath.split('/'));
      return { ...publicFile(record), available: fs.existsSync(recordFile) };
    })
    .sort((left, right) => left.relPath.localeCompare(right.relPath));
}

export function publicFileRecord(config, store, id) {
  const record = store.state.files.find((candidate) => candidate.id === id);
  if (!record) throw new BridgeError(404, 'FILE_NOT_FOUND', `Published file not found: ${id}`);
  const filePath = resolveSharedPath(config, record.relPath, { forPublish: false });
  // Check the real resolved target too, so replacing a published path with a
  // symlink into inbox/ (inside the share) cannot turn it into a download source.
  const resolvedTop = filePath.relative.toLowerCase().split('/')[0];
  const recordedTop = record.relPath.toLowerCase().split('/')[0];
  if (resolvedTop === 'inbox' || recordedTop === 'inbox') {
    throw new BridgeError(403, 'INBOX_NOT_PUBLISHABLE', 'Files inside inbox/ cannot be served');
  }
  return { record, filePath: filePath.realTarget, publicRecord: publicFile(record) };
}

export async function unpublish(store, id) {
  const index = store.state.files.findIndex((candidate) => candidate.id === id);
  if (index === -1) throw new BridgeError(404, 'FILE_NOT_FOUND', `Published file not found: ${id}`);
  const [removed] = store.state.files.splice(index, 1);
  await store.save();
  return publicFile(removed);
}

/** List regular files available for publishing. inbox/ and bridge temp files are excluded. */
export async function listAvailable(config, { limit = 200 } = {}) {
  const files = await collectRegularFiles(path.resolve(config.sharedDir), {
    skipDir: path.resolve(config.inboxDir),
    maxFiles: 2000,
  });
  const out = [];
  for (const file of files.slice(0, limit)) {
    try {
      const info = await fsp.stat(file);
      out.push({
        relPath: toPosixRelative(config.sharedDir, file),
        size: info.size,
        modifiedAt: info.mtime.toISOString(),
      });
    } catch {
      // A file may disappear between directory listing and stat.
    }
  }
  return { files: out, total: files.length, truncated: files.length > limit };
}

function sanitizeFileName(name, fallback) {
  let value = String(name ?? '').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').trim();
  value = value.replace(/[. ]+$/g, '');
  if (!value || value === '.' || value === '..') value = fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(value)) value = `_${value}`;
  if (value.length > 180) {
    const extension = path.extname(value).slice(0, 20);
    value = `${value.slice(0, Math.max(1, 180 - extension.length))}${extension}`;
  }
  return value;
}

function sanitizeFolderName(name) {
  const cleaned = String(name ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '');
  return cleaned.slice(0, 64) || 'peer';
}

async function reserveUniqueDestination(directory, fileName) {
  await fsp.mkdir(directory, { recursive: true });
  const extension = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - extension.length);
  for (let index = 0; index < 10000; index += 1) {
    const candidateName = index === 0 ? fileName : `${stem} (${index})${extension}`;
    const candidate = path.join(directory, candidateName);
    try {
      const handle = await fsp.open(candidate, 'wx');
      await handle.close();
      return candidate;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  throw new BridgeError(409, 'NAME_COLLISION', 'Could not choose a unique destination filename');
}

/**
 * Download one published file into shared/inbox/<peer>/ and verify its size and SHA-256.
 * Redirects are rejected so the peer bearer token is never forwarded to another origin.
 */
export async function downloadPublishedFile({
  config,
  peer,
  file,
  outgoingToken,
  timeoutMs,
  signal,
}) {
  if (!Number.isInteger(file?.size) || file.size < 0 || typeof file.sha256 !== 'string' || typeof file.id !== 'string') {
    throw new BridgeError(502, 'BAD_PEER_RESPONSE', 'The peer returned invalid file metadata');
  }
  if (file.size > config.maxFileBytes) {
    throw new BridgeError(413, 'FILE_TOO_LARGE', `The file is ${file.size} bytes, above the local maxFileBytes (${config.maxFileBytes})`);
  }
  const folder = path.join(
    path.resolve(config.inboxDir),
    `${sanitizeFolderName(peer.alias || peer.name || peer.id)}-${sanitizeFolderName(peer.id).slice(-8)}`,
  );
  const safeName = sanitizeFileName(file.name, `file-${sanitizeFolderName(file.id)}`);
  const destination = await reserveUniqueDestination(folder, safeName);
  if (!isInside(path.resolve(config.inboxDir), destination)) {
    throw rejectedPath('Download destination is outside the inbox folder');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('file download timed out')), timeoutMs);
  timer.unref?.();
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const temporary = path.join(folder, `.lan-bridge-part-${process.pid}-${randomId('tmp')}`);
  let renamed = false;
  try {
    let response;
    try {
      response = await fetch(`${peerBaseUrl(peer)}/api/v1/peer/files/${encodeURIComponent(file.id)}/content`, {
        headers: { Authorization: `Bearer ${outgoingToken}` },
        redirect: 'error',
        signal: combinedSignal,
      });
    } catch (error) {
      throw new BridgeError(502, 'PEER_UNREACHABLE', `Could not download ${file.name} from ${peer.host}:${peer.port}: ${error.message}`);
    }
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const text = await readResponseTextLimited(response, 64 * 1024);
        const body = JSON.parse(text);
        if (body?.error?.message) detail = body.error.message;
      } catch {
        // Ignore a non-JSON, oversized, or malformed error body.
      }
      throw new BridgeError(response.status >= 500 ? 502 : response.status, 'FILE_FETCH_FAILED', `The peer refused the download: ${detail}`);
    }
    if (!response.body) throw new BridgeError(502, 'BAD_PEER_RESPONSE', 'The peer returned an empty download');
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > config.maxFileBytes) {
      throw new BridgeError(413, 'FILE_TOO_LARGE', 'The peer announced a file larger than the local maxFileBytes');
    }
    const hash = crypto.createHash('sha256');
    let received = 0;
    const body = Readable.fromWeb(response.body);
    const write = fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 });
    await pipeline(
      body,
      async function* (source) {
        for await (const chunk of source) {
          received += chunk.length;
          if (received > config.maxFileBytes) {
            throw new BridgeError(413, 'FILE_TOO_LARGE', 'The downloaded file exceeded the local maxFileBytes');
          }
          hash.update(chunk);
          yield chunk;
        }
      },
      write,
      { signal: combinedSignal },
    );
    const digest = hash.digest('hex');
    if (received !== file.size) {
      throw new BridgeError(409, 'FILE_CHANGED', `Downloaded size (${received}) does not match the published size (${file.size}); ask the sender to publish the file again`);
    }
    if (digest !== file.sha256) {
      throw new BridgeError(409, 'FILE_CHANGED', 'Downloaded SHA-256 does not match the published checksum; ask the sender to publish the file again');
    }
    try {
      await fsp.rename(temporary, destination);
      renamed = true;
    } catch (error) {
      // Some Windows filesystems refuse replace-rename; the reserved destination is a zero-byte placeholder owned by us.
      await fsp.unlink(destination).catch(() => {});
      await fsp.rename(temporary, destination).catch(() => {
        throw error;
      });
      renamed = true;
    }
    return {
      peerId: peer.id,
      peerName: peer.alias || peer.name || peer.id,
      fileId: file.id,
      name: path.basename(destination),
      originalName: file.name,
      size: received,
      sha256: digest,
      localPath: destination,
      sourceUrl: `${peerBaseUrl(peer)}/api/v1/peer/files/${encodeURIComponent(file.id)}/content`,
    };
  } catch (error) {
    await fsp.unlink(temporary).catch(() => {});
    if (!renamed) await fsp.unlink(destination).catch(() => {});
    if (error?.name === 'AbortError') {
      if (signal?.aborted) throw new BridgeError(499, 'ABORTED', 'File download aborted');
      throw new BridgeError(504, 'DOWNLOAD_TIMEOUT', `File download from ${peer.host}:${peer.port} timed out`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
