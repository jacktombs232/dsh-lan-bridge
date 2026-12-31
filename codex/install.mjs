#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalogName = 'dsh-lan-bridge-local';
const entries = ['.gitattributes', '.gitignore', 'LICENSE', 'README.md', 'README-CODEX.md', 'bin',
  'client.js', 'cordis.patch.yml', 'docs', 'examples', 'icon.svg', 'index.js', 'lib', 'locale',
  'package.json', 'test', 'plugin.json', 'mcp.json', '.codex-plugin', '.mcp.json', 'codex', 'skills', 'assets'];
try {
  let marketplace = path.join(os.homedir(), '.codex', 'plugin-sources', catalogName);
  let prepareOnly = false;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--prepare-only') prepareOnly = true;
    else if (args[i] === '--marketplace-dir' && args[i + 1] && !args[i + 1].startsWith('--')) marketplace = path.resolve(args[++i]);
    else throw new Error('用法：node codex/install.mjs [--prepare-only] [--marketplace-dir 绝对目录]');
  }
  const destination = path.join(marketplace, 'plugins', 'dsh-lan-bridge');
  if (marketplace === root || marketplace.startsWith(root + path.sep) || root.startsWith(destination + path.sep)) throw new Error('marketplace 目录不能与插件源目录嵌套');
  const catalogPath = path.join(marketplace, '.agents', 'plugins', 'marketplace.json');
  if (fs.existsSync(catalogPath) && JSON.parse(fs.readFileSync(catalogPath, 'utf8')).name !== catalogName) throw new Error('目标目录属于其他 marketplace，已停止');
  const staging = `${destination}.stage-${process.pid}`;
  if (fs.existsSync(staging)) throw new Error('安装临时目录已存在，请检查后重试');
  fs.mkdirSync(staging, { recursive: true });
  const rejectLinks = target => {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) throw new Error(`不打包符号链接：${target}`);
    if (stat.isDirectory()) for (const name of fs.readdirSync(target)) rejectLinks(path.join(target, name));
  };
  try {
    for (const name of entries) {
      const source = path.join(root, name);
      if (!fs.existsSync(source)) continue;
      rejectLinks(source);
      fs.cpSync(source, path.join(staging, name), { recursive: true });
    }
    const previous = `${destination}.previous`;
    if (fs.existsSync(previous)) throw new Error('存在上次备份目录，请检查后重试：' + previous);
    if (fs.existsSync(destination)) fs.renameSync(destination, previous);
    try { fs.renameSync(staging, destination); }
    catch (error) { if (fs.existsSync(previous)) fs.renameSync(previous, destination); throw error; }
    if (fs.existsSync(previous)) fs.rmSync(previous, { recursive: true });
  } finally { if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true }); }
  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  fs.writeFileSync(catalogPath, JSON.stringify({
    name: catalogName,
    interface: { displayName: 'DSH ↔ Codex 本地插件' },
    plugins: [{ name: 'dsh-lan-bridge', source: { source: 'local', path: './plugins/dsh-lan-bridge' },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Developer Tools' }],
  }, null, 2) + '\n');
  console.log(`本地插件源已准备：${marketplace}`);
  if (!prepareOnly) {
    for (const argv of [['plugin', 'marketplace', 'add', marketplace], ['plugin', 'add', `dsh-lan-bridge@${catalogName}`]]) {
      const result = spawnSync('codex', argv, { shell: false, stdio: 'inherit' });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error('Codex 注册未完成；源代码已保留，可在插件目录中重试安装。');
    }
    console.log('已完成本地插件安装。重新打开 Codex 会话后检查 lan_bridge_status。');
    console.log('若旧版独立 lan_bridge MCP 仍启用，请确认新插件可用后再移除旧注册，避免重复工具。');
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
