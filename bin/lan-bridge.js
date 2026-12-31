#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PORT,
  VERSION,
  defaultColocatedConfigPath,
  defaultConfigPath,
  ensureStarterConfig,
  initializeConfig,
  loadConfig,
} from '../lib/config.js';
import { LocalBridgeClient } from '../lib/client.js';
import { BridgeError } from '../lib/errors.js';
import { runMcpServer } from '../lib/mcp.js';
import { findAvailablePort } from '../lib/net.js';
import { BridgeService } from '../lib/service.js';
import { executeLanTool } from '../lib/tool-defs.js';

const BIN_PATH = fileURLToPath(import.meta.url);
const BOOLEAN_FLAGS = new Set(['json', 'co-located', 'force', 'unread']);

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
    '      --co-located      Create the separate Codex-side node for this computer',
    '      --discovery-port <port>  UDP port shared with the DSH node (with --co-located)',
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
    '  autorun [status|on|off]',
    '                        Enable/disable DSH AI automatic inbox handling (embedded DSH bridge only)',
    '',
    'Global options:',
    '  --config <path>       Use this bridge config (default: $DSH_LAN_BRIDGE_CONFIG or ~/.dsh-lan-bridge/config.json)',
    '  --co-located          Use the separate Codex-side config at ~/.dsh-lan-bridge/co-located/config.json',
    '                        on the same computer as DSH. Cannot be combined with --config.',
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
        if (!BOOLEAN_FLAGS.has(key) && index + 1 < tokens.length && !tokens[index + 1].startsWith('--')) {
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

function resolveConfigTarget(options) {
  const colocated = options['co-located'] === true;
  const explicit = option(options, 'config', undefined);
  if (colocated && explicit !== undefined) {
    throw new Error('--co-located cannot be combined with --config; they select different node identities.');
  }
  return {
    colocated,
    configPath: colocated
      ? defaultColocatedConfigPath()
      : path.resolve(explicit ?? defaultConfigPath()),
  };
}

function requireColocatedConfig(target) {
  if (target.colocated && !fs.existsSync(target.configPath)) {
    throw new Error(
      `No co-located Codex config exists at ${target.configPath}. Run "node ${cliQuote(BIN_PATH)} init --co-located" first; do not point it at the DSH config.`,
    );
  }
}

/**
 * Best-effort discovery of this computer's DSH bridge endpoint. The co-located
 * node must use a different TCP port but the same UDP discovery port so the
 * two nodes can see each other on the loopback network.
 */
function detectDshEndpoint() {
  const configPath = defaultConfigPath();
  let file = {};
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) file = parsed;
    }
  } catch {
    // Fall back to defaults when the DSH config is missing or malformed.
  }
  const configuredPort = Number(file.port ?? DEFAULT_PORT);
  const port = Number.isInteger(configuredPort) && configuredPort >= 1 && configuredPort <= 65535
    ? configuredPort
    : DEFAULT_PORT;
  const configuredDiscovery = Number(file.discoveryPort ?? port);
  const discoveryPort = Number.isInteger(configuredDiscovery)
    && configuredDiscovery >= 1
    && configuredDiscovery <= 65535
    ? configuredDiscovery
    : port;
  return { configPath, port, discoveryPort };
}

function makeClient(options) {
  return new LocalBridgeClient({
    configPath: resolveConfigTarget(options).configPath,
    timeoutMs: 600000,
  });
}

function printAutoRunStatus(autoRun, asJson) {
  if (!autoRun) throw new Error('The local bridge returned no automatic inbox status.');
  if (asJson) {
    process.stdout.write(`${JSON.stringify(autoRun, null, 2)}\n`);
    return;
  }
  process.stdout.write(`Automatic inbox handling: ${autoRun.enabled ? 'on' : 'off'} (${autoRun.running ? 'watching' : 'not running'})\n`);
  process.stdout.write(`Active jobs: ${autoRun.activeCount ?? 0}/${autoRun.maxConcurrent ?? '?'}; completed this run: ${autoRun.processed ?? 0}\n`);
  process.stdout.write(`Poll: ${autoRun.pollMs ?? '?'} ms; timeout: ${Math.round((autoRun.timeoutMs ?? 0) / 1000)} s; max concurrent: ${autoRun.maxConcurrent ?? '?'}\n`);
  process.stdout.write(`Model: DSH default model; preset: ${autoRun.preset || '(default)'}; workdir: ${autoRun.workdir || '(DSH default)'}\n`);
  process.stdout.write(`Available: ${autoRun.available ? 'yes' : 'no'}\n`);
  if (autoRun.lastError) process.stdout.write(`Last error: ${autoRun.lastError}\n`);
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

async function startServe({ configPath, colocated }) {
  if (!colocated) ensureStarterConfig(configPath);
  const config = loadConfig({ configPath });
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
  const target = resolveConfigTarget(options);
  const { configPath, colocated } = target;
  if (colocated && command !== 'init') requireColocatedConfig(target);

  if (command === 'init') {
    const dshEndpoint = colocated ? detectDshEndpoint() : undefined;
    let port = option(options, 'port', undefined);
    if (colocated && port === undefined) port = await findAvailablePort(8788);
    if (colocated && Number(port) === dshEndpoint.port) {
      throw new Error(
        `The co-located Codex TCP port must differ from the DSH node port ${dshEndpoint.port}. Choose another --port (default starts at 8788).`,
      );
    }
    const config = initializeConfig(configPath, {
      name: option(options, 'name', undefined)
        ?? (colocated ? `${os.hostname() || 'computer'}-codex-local` : undefined),
      port,
      sharedDir: option(options, 'shared-dir', undefined),
      dataDir: option(options, 'data-dir', undefined),
      ...(option(options, 'discovery-port', undefined) !== undefined
        ? { discoveryPort: option(options, 'discovery-port', undefined) }
        : (dshEndpoint ? { discoveryPort: dshEndpoint.discoveryPort } : {})),
      force: Boolean(options.force),
    });
    process.stdout.write(`${colocated ? 'Initialized Codex-side co-located LAN bridge config.' : 'Initialized LAN bridge config.'}\n`);
    process.stdout.write(`Config: ${config.configPath}\nData: ${config.dataDir}\nShared folder: ${config.sharedDir}\n`);
    if (colocated) {
      process.stdout.write('Role: separate Codex node on the same computer; DSH keeps its own config and node identity.\n');
      process.stdout.write(`UDP discovery port shared with DSH: ${config.discoveryPort}\n`);
      process.stdout.write(`Detected DSH config: ${dshEndpoint.configPath}\n`);
      process.stdout.write(`Codex → DSH pairing target: 127.0.0.1:${dshEndpoint.port}\n`);
    }
    const next = ['Next:'];
    if (colocated) {
      next.push(`  node ${cliQuote(BIN_PATH)} codex-snippet --co-located`);
      next.push(`  node ${cliQuote(BIN_PATH)} serve --co-located`);
      next.push('');
      next.push('After adding the snippet and restarting Codex, pair the two local nodes once:');
      next.push('  - In DSH, ask for a lan_bridge_peers pairing_code.');
      next.push(`  - Then in Codex, call lan_bridge_peers pair with target=127.0.0.1:${dshEndpoint.port} and that code.`);
      next.push(`    (Or, while the Codex MCP is running: node ${cliQuote(BIN_PATH)} pair 127.0.0.1:${dshEndpoint.port} --code <code> --co-located)`);
      next.push('  - If DSH uses a different TCP port later, re-run init --co-located --force or edit the co-located config.');
    } else {
      next.push(`  node ${cliQuote(BIN_PATH)} codex-snippet --config ${cliQuote(config.configPath)}`);
      next.push(`  node ${cliQuote(BIN_PATH)} serve --config ${cliQuote(config.configPath)}`);
    }
    next.push('');
    process.stdout.write(next.join('\n'));
    return;
  }

  if (command === 'serve') {
    await startServe(target);
    return;
  }

  if (command === 'mcp') {
    await runMcpServer({ configPath });
    return;
  }

  if (command === 'codex-snippet') {
    const nodePath = process.execPath;
    const snippet = [
      '# Add this to Codex config.toml (Windows: %USERPROFILE%\\.codex\\config.toml; macOS: ~/.codex/config.toml)',
      '# and restart Codex. The MCP process starts the LAN bridge automatically while Codex is open.',
      ...(colocated
        ? [`# Co-located Codex node on this computer; separate config: ${configPath}`]
        : []),
      '[mcp_servers.lan_bridge]',
      `command = ${tomlString(nodePath)}`,
      colocated
        ? `args = [${tomlString(BIN_PATH)}, "mcp", "--co-located"]`
        : `args = [${tomlString(BIN_PATH)}, "mcp", "--config", ${tomlString(configPath)}]`,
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

  if (command === 'autorun') {
    const action = positionals[0] ?? 'status';
    if (!['status', 'on', 'off'].includes(action)) {
      throw new Error(`Unknown autorun action "${action}". Use "autorun [status|on|off]".`);
    }
    const client = makeClient(options);
    try {
      const payload = action === 'status'
        ? await client.get('/autorun')
        : await client.post('/autorun', { enabled: action === 'on' });
      printAutoRunStatus(payload.autoRun, json);
    } catch (error) {
      if (error instanceof BridgeError && (error.status === 404 || error.code === 'NOT_FOUND')) {
        throw new Error(
          'This local bridge does not expose automatic inbox handling. It is available only while the LAN bridge runs inside the DSH plugin (the embedded DSH bridge), not in a standalone serve/MCP process.',
        );
      }
      throw error;
    }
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
