#!/usr/bin/env node
import fs from 'node:fs';
import { codexConfigPath, ensureCodexConfig, workerOptions } from './config.mjs';

try {
  const argv = process.argv.slice(2);
  const updates = {};
  let configPath = codexConfigPath();
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--enable') updates.enabled = true;
    else if (key === '--disable') updates.enabled = false;
    else if (['--peer', '--workdir', '--scope', '--sandbox', '--command', '--model', '--config'].includes(key) && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      const value = argv[++i];
      if (key === '--config') configPath = value;
      else if (key === '--peer') (updates.allowedPeers ??= []).push(value);
      else updates[key.slice(2)] = value;
    } else throw new Error('用法：node codex/configure-worker.mjs [--enable|--disable] [--peer node_ID] [--workdir 绝对目录] [--scope 授权范围] [--sandbox read-only|workspace-write] [--command Codex可执行文件] [--model 模型名] [--config 配置路径]');
  }
  const { config } = ensureCodexConfig(configPath);
  const raw = JSON.parse(fs.readFileSync(config.configPath, 'utf8').replace(/^\uFEFF/, ''));
  raw.codexWorker = workerOptions({ ...raw.codexWorker, ...updates });
  const temp = `${config.configPath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(temp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, config.configPath);
  } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  console.log(JSON.stringify({ configPath: config.configPath, codexWorker: raw.codexWorker }, null, 2));
  console.log('配置已保存。重启 Codex 桥接 MCP/serve 进程后生效。');
} catch (error) { console.error(error.message); process.exitCode = 1; }
