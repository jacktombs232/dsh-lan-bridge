#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PORT,
  VERSION,
  defaultConfigPath,
  ensureStarterConfig,
  initializeConfig,
  loadConfig,
} from '../lib/config.js';
import { LocalBridgeClient } from '../lib/client.js';
import { runMcpServer } from '../lib/mcp.js';
import { BridgeService } from '../lib/service.js';
import { executeLanTool } from '../lib/tool-defs.js';

const BIN_PATH = fileURLToPath(import.meta.url);

function helpText() {
  return [
    `dsh-lan-bridge ${VERSION} — LAN bridge between DeepSeek Harness and Codex`,
    '',
    'Usage: node bin/lan-bridge.js <command> [options]',
    '       (dsh-lan-bridge <command> works only after adding this package bin to PATH)',
    '',
    'Commands:',
    '  init                  Create a config and the dedicated shared folder',
    '      --name <name> --port <port> --shared-dir <path> --data-dir <path> --force',
    '  serve                 Run the LAN bridge daemon in this terminal',
    '  mcp                   Run the MCP stdio server for Codex (hosts the bridge if none is running)',
    '  status [--json]       Show bridge status, LAN addresses, peers, and inbox counts',
    '  code                  Create a one-time pairing code on this computer',
    '  pair <host:port> --code <code> [--alias <name>]',
    '                        Pair this computer with the computer that owns the code',
    '  peers                 List paired peers and unpaired LAN nodes',
    '  unpair <peer>         Remove a peer (and notify it when reachable)',
    '  send <peer> --body <text> [--title <text>] [--kind task|message]',
    '                        Send a task (default) or chat message; also --context, --reply-to, --file-id <id>',
    '  inbox                 List received items; options: --peer, --unread, --status, --limit',
    '  outbox                List sent items and sync statuses from reachable peers',
    '  get <id>              Show a task or message with full content and events',
    '  files [peer]          List local shared-folder files or files published by a peer',
    '  publish <path> [--description <text>]',
    '                        Publish a file or folder located inside the shared folder',
    '  fetch <peer> <fileId> Download and verify a peer-published file into the local inbox',
    '  codex-snippet         Print a Codex config.toml MCP snippet for this installation',
    '  stop                  Ask the local bridge daemon to stop',
    '',
    'Global option: --config <path>  (default: $DSH_LAN_BRIDGE_CONFIG or ~/.dsh-lan-bridge/config.json)',
    '',
  ].join('\n');
}

function parseArgs(tokens) {
  const options = {};
  const positionals = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--') {
      positionals.push(...tokens.slice(index + 1));
      break;
    }
    if (token.startsWith('--')) {
      const equals = token.indexOf('=');
      let key;
      let value;
      if (equals !== -1) {
        key = token.slice(2, equals);
        value = token.slice(equals + 1);
      } else {
        key = token.slice(2);
        if (index + 1 < tokens.length && !tokens[index + 1].startsWith('--')) {
          value = tokens[index + 1];
          index += 1;
        } else {
          value = true;
        }
      }
      if (Object.hasOwn(options, key)) {
        options[key] = Array.isArray(options[key]) ? [...options[key], value] : [options[key], value];
      } else {
        options[key] = value;
      }
    } else {
      positionals.push(token);
    }
  }
  return { options, positionals };
}

function option(options, key, fallback) {
  const value = options[key];
  if (value === undefined) return fallback;
  return Array.isArray(value) ? value.at(-1) : value;
}

function requireValue(value, message) {
  if (value === undefined || value === true || String(value).trim().length === 0) {
    throw new Error(message);
  }
  return String(value);
}

function makeClient(options) {
  return new LocalBridgeClient({
    configPath: option(options, 'config', undefined),
    timeoutMs: 600000,
  });
}

function printToolResult(result, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result.data, null, 2)}\n`);
  } else {
    process.stdout.write(`${result.text}\n`);
  }
}

function tomlString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`;
}

function cliQuote(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

async function startServe(options) {
  const requestedPath = option(options, 'config', undefined) ?? defaultConfigPath();
  ensureStarterConfig(requestedPath);
  const config = loadConfig({ configPath: requestedPath });
  const service = new BridgeService(config);
  await service.start();
  const status = await service.status();
  process.stdout.write(`LAN Bridge ${VERSION} — ${status.node.name}\n`);
  process.stdout.write(`Config: ${status.configPath}\n`);
  process.stdout.write(`Shared folder: ${status.share.localPath}\n`);
  process.stdout.write(`TCP/UDP discovery port: ${status.node.port} / ${status.discovery.port}\n`);
  for (const address of status.addresses) process.stdout.write(`LAN URL: ${address.url} (${address.interface})\n`);
  process.stdout.write(`UDP discovery: ${status.discovery.enabled ? (status.discovery.listening ? 'on' : `unavailable (${status.discovery.error ?? 'unknown error'})`) : 'off'}\n`);
  process.stdout.write('Ready. Press Ctrl+C to stop.\n');
  await new Promise((resolve) => {
    const finish = async () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await service.stop().catch(() => {});
      resolve();
    };
    const onSignal = () => {
      void finish();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] ?? 'help';
  if (command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(helpText());
    return;
  }
  const { options, positionals } = parseArgs(argv.slice(1));
  const json = Boolean(options.json);

  if (command === 'init') {
    const configPath = option(options, 'config', undefined) ?? defaultConfigPath();
    const config = initializeConfig(configPath, {
      name: option(options, 'name', undefined),
      port: option(options, 'port', undefined),
      sharedDir: option(options, 'shared-dir', undefined),
      dataDir: option(options, 'data-dir', undefined),
      force: Boolean(options.force),
    });
    process.stdout.write(`Initialized LAN bridge config.\nConfig: ${config.configPath}\nData: ${config.dataDir}\nShared folder: ${config.sharedDir}\n`);
    process.stdout.write([
      'Next:',
      `  node ${cliQuote(BIN_PATH)} codex-snippet --config ${cliQuote(config.configPath)}`,
      `  node ${cliQuote(BIN_PATH)} serve --config ${cliQuote(config.configPath)}`,
      '',
    ].join('\n'));
    return;
  }

  if (command === 'serve') {
    await startServe(options);
    return;
  }

  if (command === 'mcp') {
    await runMcpServer({ configPath: option(options, 'config', undefined) });
    return;
  }

  if (command === 'codex-snippet') {
    const configPath = path.resolve(option(options, 'config', undefined) ?? defaultConfigPath());
    const nodePath = process.execPath;
    const snippet = [
      '# Add this to Codex config.toml (Windows: %USERPROFILE%\\.codex\\config.toml; macOS: ~/.codex/config.toml)',
      '# and restart Codex. The MCP process starts the LAN bridge automatically while Codex is open.',
      '[mcp_servers.lan_bridge]',
      `command = ${tomlString(nodePath)}`,
      `args = [${tomlString(BIN_PATH)}, "mcp", "--config", ${tomlString(configPath)}]`,
      '',
    ].join('\n');
    process.stdout.write(snippet);
    return;
  }

  if (command === 'status') {
    const result = await executeLanTool(makeClient(options), 'lan_bridge_status', {});
    printToolResult(result, json);
    return;
  }

  if (command === 'code' || command === 'pairing-code') {
    const result = await executeLanTool(makeClient(options), 'lan_bridge_peers', { action: 'pairing_code' });
    if (json) printToolResult(result, true);
    else process.stdout.write(`Pairing code: ${result.data.code}\nExpires: ${result.data.expiresAt}\n`);
    return;
  }

  if (command === 'pair') {
    const target = requireValue(positionals[0], 'pair needs a target, for example: dsh-lan-bridge pair 192.168.1.20:8787 --code ABCD-EFGH');
    const code = requireValue(option(options, 'code', undefined), '--code <code from the other computer> is required');
    const result = await executeLanTool(makeClient(options), 'lan_bridge_peers', {
      action: 'pair',
      target,
      code,
      ...(option(options, 'alias', undefined) ? { alias: option(options, 'alias') } : {}),
    });
    printToolResult(result, json);
    return;
  }

  if (command === 'peers') {
    const result = await executeLanTool(makeClient(options), 'lan_bridge_peers', { action: 'list' });
    printToolResult(result, json);
    return;
  }

  if (command === 'unpair') {
    const peer = requireValue(positionals[0], 'unpair needs a peer id or display name');
    const result = await executeLanTool(makeClient(options), 'lan_bridge_peers', { action: 'unpair', peer });
    printToolResult(result, json);
    return;
  }

  if (command === 'send') {
    const peer = requireValue(positionals[0], 'send needs a paired peer id or display name');
    const body = requireValue(option(options, 'body', undefined), '--body <text> is required');
    const fileIds = options['file-id'] === undefined
      ? undefined
      : (Array.isArray(options['file-id']) ? options['file-id'] : [options['file-id']]);
    const result = await executeLanTool(makeClient(options), 'lan_bridge_tasks', {
      action: 'send',
      peer,
      body,
      ...(option(options, 'title', undefined) ? { title: option(options, 'title') } : {}),
      ...(option(options, 'kind', undefined) ? { kind: option(options, 'kind') } : {}),
      ...(option(options, 'context', undefined) ? { context: option(options, 'context') } : {}),
      ...(option(options, 'reply-to', undefined) ? { replyTo: option(options, 'reply-to') } : {}),
      ...(fileIds ? { fileIds } : {}),
    });
    printToolResult(result, json);
    return;
  }

  if (command === 'inbox' || command === 'outbox') {
    const result = await executeLanTool(makeClient(options), 'lan_bridge_tasks', {
      action: command,
      ...(option(options, 'peer', undefined) ? { peer: option(options, 'peer') } : {}),
      ...(option(options, 'status', undefined) ? { status: option(options, 'status') } : {}),
      ...(options.unread ? { unread: true } : {}),
      ...(option(options, 'limit', undefined) ? { limit: Number(option(options, 'limit')) } : {}),
    });
    printToolResult(result, json);
    return;
  }

  if (command === 'get') {
    const id = requireValue(positionals[0], 'get needs a task or message id');
    const result = await executeLanTool(makeClient(options), 'lan_bridge_tasks', { action: 'get', id });
    printToolResult(result, json);
    return;
  }

  if (command === 'files') {
    const peer = positionals[0] ?? option(options, 'peer', undefined);
    const result = await executeLanTool(makeClient(options), 'lan_bridge_files', {
      action: 'list',
      ...(peer ? { peer } : {}),
    });
    printToolResult(result, json);
    return;
  }

  if (command === 'publish') {
    const target = requireValue(positionals[0], 'publish needs a file or folder inside the shared folder');
    const result = await executeLanTool(makeClient(options), 'lan_bridge_files', {
      action: 'publish',
      path: target,
      ...(option(options, 'description', undefined) ? { description: option(options, 'description') } : {}),
    });
    printToolResult(result, json);
    return;
  }

  if (command === 'fetch') {
    const peer = requireValue(positionals[0], 'fetch needs a peer id/name');
    const id = requireValue(positionals[1], 'fetch needs a published file id');
    const result = await executeLanTool(makeClient(options), 'lan_bridge_files', { action: 'fetch', peer, id });
    printToolResult(result, json);
    return;
  }

  if (command === 'stop') {
    const result = await makeClient(options).post('/shutdown', {});
    if (json) printToolResult(result, true);
    else process.stdout.write('Local LAN bridge daemon is stopping.\n');
    return;
  }

  throw new Error(`Unknown command "${command}". Run "dsh-lan-bridge help" for usage.`);
}

main().catch((error) => {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
