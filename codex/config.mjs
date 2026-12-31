import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib/config.js';

export function codexConfigPath(env = process.env, home = os.homedir()) {
  return path.resolve(env.CODEX_LAN_BRIDGE_CONFIG || path.join(home, '.dsh-lan-bridge', 'co-located', 'config.json'));
}

export function workerOptions(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('codexWorker 必须是对象');
  const options = {
    enabled: value.enabled ?? false,
    allowedPeers: value.allowedPeers ?? [],
    workdir: value.workdir ?? '',
    sandbox: value.sandbox ?? 'read-only',
    pollMs: value.pollMs ?? 3000,
    timeoutMs: value.timeoutMs ?? 900000,
    command: value.command ?? 'codex',
    model: value.model ?? '',
    scope: value.scope ?? '',
  };
  if (typeof options.enabled !== 'boolean') throw new Error('codexWorker.enabled 必须为 boolean');
  if (!Array.isArray(options.allowedPeers) || options.allowedPeers.some(p => typeof p !== 'string' || !/^node_[a-zA-Z0-9_-]+$/.test(p))) throw new Error('allowedPeers 必须使用准确的已配对 node ID');
  if (!['read-only', 'workspace-write'].includes(options.sandbox)) throw new Error('sandbox 只能是 read-only 或 workspace-write');
  for (const [key, min, max] of [['pollMs', 1000, 60000], ['timeoutMs', 1000, 3600000]]) {
    if (!Number.isInteger(options[key]) || options[key] < min || options[key] > max) throw new Error(`codexWorker.${key} 超出范围`);
  }
  if (typeof options.command !== 'string' || !options.command.trim()) throw new Error('command 必须是可执行文件名或路径');
  if (typeof options.model !== 'string' || options.model.length > 120) throw new Error('model 必须是字符串');
  if (typeof options.workdir !== 'string' || typeof options.scope !== 'string') throw new Error('workdir 和 scope 必须是字符串');
  if (options.enabled) {
    if (!options.allowedPeers.length) throw new Error('开启自动接单前必须配置 allowedPeers');
    if (!path.isAbsolute(options.workdir) || !fs.statSync(options.workdir).isDirectory()) throw new Error('开启自动接单前必须指定存在的绝对 workdir');
    if (!options.scope.trim()) throw new Error('开启自动接单前必须填写本机授权范围 scope');
  }
  return options;
}

export function ensureCodexConfig(configPath = codexConfigPath()) {
  const resolved = path.resolve(configPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  if (!fs.existsSync(resolved)) {
    // Exclusive create keeps concurrent MCP startups from overwriting each other.
    const starter = {
      name: `${os.hostname().slice(0, 65)}-codex`, port: 8788,
      discovery: true, discoveryPort: 8787, enabled: true,
      autoRun: { enabled: false },
      codexWorker: workerOptions(),
    };
    try { fs.writeFileSync(resolved, JSON.stringify(starter, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''));
  return { config: loadConfig({ configPath: resolved }), worker: workerOptions(raw.codexWorker) };
}
