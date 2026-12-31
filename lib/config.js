import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeError } from './errors.js';

export const VERSION = '0.4.0';
export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 8787;
export const DEFAULT_AUTO_RUN = Object.freeze({
  enabled: false,
  pollMs: 3000,
  maxConcurrent: 1,
  timeoutMs: 900000,
  preset: '',
  workdir: '',
});

const SHARE_README = [
  'DSH LAN Bridge — shared folder',
  '',
  'Put files you want to share in outbox/ (or directly in this folder).',
  'Files downloaded from paired peers are saved under inbox/<peer>/ by the bridge.',
  '',
  'Only files you explicitly publish with the bridge are visible to peers.',
  'Publishing files inside inbox/ is blocked.',
  'The bridge never exposes the rest of this computer\'s filesystem.',
  '',
  '在 outbox/（也可以直接放在本目录）放入要共享的文件。',
  '桥接器下载的对方文件会保存到 inbox/<对等端名称>/。',
  '只有明确“发布”的文件才会被对等端看到；inbox/ 中的文件不能再被发布。',
  '',
].join('\r\n');

export function defaultConfigPath() {
  return process.env.DSH_LAN_BRIDGE_CONFIG
    ? path.resolve(process.env.DSH_LAN_BRIDGE_CONFIG)
    : path.join(os.homedir(), '.dsh-lan-bridge', 'config.json');
}

/** Separate identity for a Codex node running on the same computer as DSH. */
export function defaultColocatedConfigPath() {
  return path.join(os.homedir(), '.dsh-lan-bridge', 'co-located', 'config.json');
}

function normalizeAutoRun(value) {
  if (value === undefined) return { ...DEFAULT_AUTO_RUN };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BridgeError(500, 'CONFIG_INVALID', 'autoRun must be an object');
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    throw new BridgeError(500, 'CONFIG_INVALID', 'autoRun.enabled must be true or false');
  }
  const pollMs = asPositiveInt(value.pollMs, 'autoRun.pollMs', DEFAULT_AUTO_RUN.pollMs, 60000);
  if (pollMs < 1000) throw new BridgeError(500, 'CONFIG_INVALID', 'autoRun.pollMs must be from 1000 to 60000');
  const maxConcurrent = asPositiveInt(value.maxConcurrent, 'autoRun.maxConcurrent', DEFAULT_AUTO_RUN.maxConcurrent, 4);
  const timeoutMs = asPositiveInt(value.timeoutMs, 'autoRun.timeoutMs', DEFAULT_AUTO_RUN.timeoutMs, 3600000);
  if (timeoutMs < 60000) throw new BridgeError(500, 'CONFIG_INVALID', 'autoRun.timeoutMs must be from 60000 to 3600000');
  const preset = value.preset === undefined ? '' : String(value.preset).trim();
  if (preset.length > 100) throw new BridgeError(500, 'CONFIG_INVALID', 'autoRun.preset must be at most 100 characters');
  const workdir = value.workdir === undefined ? '' : String(value.workdir).trim();
  if (workdir.length > 1024) throw new BridgeError(500, 'CONFIG_INVALID', 'autoRun.workdir must be at most 1024 characters');
  return {
    enabled: value.enabled ?? false,
    pollMs,
    maxConcurrent,
    timeoutMs,
    preset,
    workdir,
  };
}

function asPort(value, label, { allowZero = false } = {}) {
  const port = Number(value);
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(port) || port < min || port > 65535) {
    throw new BridgeError(500, 'CONFIG_INVALID', `${label} must be an integer from ${min} to 65535`);
  }
  return port;
}

function asPositiveInt(value, label, fallback, max) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) {
    throw new BridgeError(500, 'CONFIG_INVALID', `${label} must be an integer from 1 to ${max}`);
  }
  return number;
}

function asText(value, label, fallback, maxLength) {
  const text = value === undefined ? fallback : String(value).trim();
  if (text.length === 0) throw new BridgeError(500, 'CONFIG_INVALID', `${label} must not be empty`);
  if (text.length > maxLength) {
    throw new BridgeError(500, 'CONFIG_INVALID', `${label} must be at most ${maxLength} characters`);
  }
  return text;
}

/**
 * Resolve the effective configuration from an optional JSON file plus overrides.
 * Relative dataDir/sharedDir values are resolved against the config file directory.
 */
export function loadConfig({ configPath, overrides = {} } = {}) {
  const resolvedConfigPath = path.resolve(
    overrides.configPath ?? configPath ?? defaultConfigPath(),
  );
  let fileConfig = {};
  if (fs.existsSync(resolvedConfigPath)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new BridgeError(500, 'CONFIG_INVALID', `Cannot parse config file ${resolvedConfigPath}: ${error.message}`);
    }
    if (!fileConfig || typeof fileConfig !== 'object' || Array.isArray(fileConfig)) {
      throw new BridgeError(500, 'CONFIG_INVALID', 'The config file must contain a JSON object');
    }
  }

  const merged = { ...fileConfig, ...overrides };
  delete merged.configPath;
  const baseDir = path.dirname(resolvedConfigPath);
  const dataDir = path.resolve(baseDir, merged.dataDir ?? '.');
  const sharedDir = path.resolve(dataDir, merged.sharedDir ?? 'shared');
  // Port 0 asks the OS for an ephemeral port; it is useful for tests and for
  // advanced setups where the actual port is read from lan_bridge_status.
  const port = asPort(merged.port ?? DEFAULT_PORT, 'port', { allowZero: true });
  const discovery = merged.discovery ?? true;
  if (typeof discovery !== 'boolean') {
    throw new BridgeError(500, 'CONFIG_INVALID', 'discovery must be true or false');
  }
  const enabled = merged.enabled ?? true;
  if (typeof enabled !== 'boolean') {
    throw new BridgeError(500, 'CONFIG_INVALID', 'enabled must be true or false');
  }

  const broadcastIntervalMs = asPositiveInt(merged.broadcastIntervalMs, 'broadcastIntervalMs', 3000, 60000);
  if (broadcastIntervalMs < 1000) {
    throw new BridgeError(500, 'CONFIG_INVALID', 'broadcastIntervalMs must be from 1000 to 60000');
  }

  return {
    configPath: resolvedConfigPath,
    dataDir,
    sharedDir,
    inboxDir: path.join(sharedDir, 'inbox'),
    outboxDir: path.join(sharedDir, 'outbox'),
    statePath: path.join(dataDir, 'state.json'),
    lockPath: path.join(dataDir, 'bridge.lock'),
    port,
    enabled,
    bind: asText(merged.bind, 'bind', '0.0.0.0', 128),
    name: asText(merged.name, 'name', os.hostname() || 'DSH Bridge', 80),
    discovery,
    discoveryPort: asPort(
      merged.discoveryPort ?? (port === 0 ? DEFAULT_PORT : port),
      'discoveryPort',
    ),
    broadcastIntervalMs,
    peerTimeoutMs: asPositiveInt(merged.peerTimeoutMs, 'peerTimeoutMs', 15000, 600000),
    // Tool calls currently expose a 10-minute fetch budget, so a larger
    // server-side timeout would not be honored end to end.
    fetchTimeoutMs: asPositiveInt(merged.fetchTimeoutMs, 'fetchTimeoutMs', 600000, 600000),
    maxFileBytes: asPositiveInt(merged.maxFileBytes, 'maxFileBytes', 100 * 1024 * 1024, 4 * 1024 * 1024 * 1024),
    maxTaskBytes: asPositiveInt(merged.maxTaskBytes, 'maxTaskBytes', 512 * 1024, 8 * 1024 * 1024),
    autoRun: normalizeAutoRun(merged.autoRun),
  };
}

/** Create runtime directories and a human-readable guide inside the shared folder. */
export function ensureRuntimeDirs(config) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.inboxDir, { recursive: true });
  fs.mkdirSync(config.outboxDir, { recursive: true });
  const guide = path.join(config.sharedDir, 'README.txt');
  if (!fs.existsSync(guide)) fs.writeFileSync(guide, SHARE_README, 'utf8');
}

/** Write a starter config file. Refuses to overwrite unless force is set. */
export function initializeConfig(configPath, {
  name,
  port,
  sharedDir,
  dataDir,
  discovery = true,
  discoveryPort,
  autoRun,
  force = false,
} = {}) {
  const resolved = path.resolve(configPath ?? defaultConfigPath());
  if (fs.existsSync(resolved) && !force) {
    throw new BridgeError(409, 'CONFIG_EXISTS', `Config already exists: ${resolved}. Use --force to overwrite it.`);
  }
  const file = {
    name: name ?? os.hostname() ?? 'DSH Bridge',
    port: asPort(port ?? DEFAULT_PORT, 'port'),
    discovery,
    enabled: true,
    autoRun: normalizeAutoRun(autoRun),
  };
  if (typeof discovery !== 'boolean') throw new BridgeError(500, 'CONFIG_INVALID', 'discovery must be true or false');
  if (discoveryPort !== undefined) file.discoveryPort = asPort(discoveryPort, 'discoveryPort');
  if (sharedDir !== undefined) file.sharedDir = sharedDir;
  if (dataDir !== undefined) file.dataDir = dataDir;
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  const config = loadConfig({ configPath: resolved });
  ensureRuntimeDirs(config);
  return config;
}

/** Persist a starter config only when none exists yet; used by plugin startup. */
export function ensureStarterConfig(configPath, { name } = {}) {
  const resolved = path.resolve(configPath ?? defaultConfigPath());
  if (fs.existsSync(resolved)) return false;
  const file = {
    name: name ?? os.hostname() ?? 'DSH Bridge',
    port: DEFAULT_PORT,
    discovery: true,
    enabled: true,
    autoRun: { ...DEFAULT_AUTO_RUN },
  };
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return true;
}

/**
 * Persist the Settings page's on/off switch without disturbing the other
 * bridge settings. The write is atomic so a crash cannot leave a half-written
 * config.json. DSH's settings UI is the main caller of this function.
 */
export function setConfigEnabled(configPath, enabled) {
  if (typeof enabled !== 'boolean') {
    throw new BridgeError(400, 'CONFIG_INVALID', 'enabled must be true or false');
  }
  const resolved = path.resolve(configPath);
  let file = {};
  if (fs.existsSync(resolved)) {
    try {
      file = JSON.parse(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new BridgeError(500, 'CONFIG_INVALID', `Cannot parse config file ${resolved}: ${error.message}`);
    }
    if (!file || typeof file !== 'object' || Array.isArray(file)) {
      throw new BridgeError(500, 'CONFIG_INVALID', 'The config file must contain a JSON object');
    }
  }
  file.enabled = enabled;
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const temp = `${resolved}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, resolved);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // Ignore cleanup failures.
    }
    throw error;
  }
  return file;
}

/** Persist the Settings page's auto-run switch alongside the other autoRun fields. */
export function setConfigAutoRunEnabled(configPath, enabled) {
  if (typeof enabled !== 'boolean') {
    throw new BridgeError(400, 'CONFIG_INVALID', 'autoRun.enabled must be true or false');
  }
  const resolved = path.resolve(configPath);
  let file = {};
  if (fs.existsSync(resolved)) {
    try {
      file = JSON.parse(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new BridgeError(500, 'CONFIG_INVALID', `Cannot parse config file ${resolved}: ${error.message}`);
    }
    if (!file || typeof file !== 'object' || Array.isArray(file)) {
      throw new BridgeError(500, 'CONFIG_INVALID', 'The config file must contain a JSON object');
    }
  }
  const current = file.autoRun && typeof file.autoRun === 'object' && !Array.isArray(file.autoRun)
    ? file.autoRun
    : {};
  file.autoRun = { ...normalizeAutoRun(current), enabled };
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const temp = `${resolved}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, resolved);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // Ignore cleanup failures.
    }
    throw error;
  }
  return file;
}
