import fs from 'node:fs';
import {
  VERSION,
  defaultConfigPath,
  ensureStarterConfig,
  loadConfig,
  setConfigAutoRunEnabled,
  setConfigEnabled,
} from './lib/config.js';
import { AutoRun } from './lib/autorun.js';
import { LocalBridgeClient } from './lib/client.js';
import { createControlApi, SETTINGS_API } from './lib/control-api.js';
import { createDshWorker } from './lib/dsh-worker.js';
import { BridgeError } from './lib/errors.js';
import { BridgeService } from './lib/service.js';
import { TOOL_DEFINITIONS, executeLanTool } from './lib/tool-defs.js';

export const name = 'lan-bridge';
export const inject = ['tools'];

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    text: { type: 'string' },
    data: { type: 'object', additionalProperties: true },
  },
  additionalProperties: true,
};

function outputText(value) {
  if (value && typeof value === 'object' && typeof value.text === 'string') return value.text;
  return JSON.stringify(value, null, 2);
}

async function waitForExternalDaemon(client, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await client.get('/status', { timeoutMs: 1000 });
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  return false;
}

/**
 * DSH Host plugin.
 *
 * The embedded LAN bridge can be switched off and back on from Settings → Codex
 * LAN bridge (or the plugin's Plugins page tab). Turning it off stops the
 * listener/discovery, unregisters the four lan_bridge_* tools, and persists
 * `enabled: false` in the bridge config; the DSH plugin itself and its Settings
 * page stay loaded so the switch can turn it back on. Fully disabling or
 * uninstalling the plugin still belongs to DSH's Plugins page.
 */
export function apply(ctx, pluginConfig = {}) {
  let configPath;
  let config;
  let client;
  let configError;
  let disposed = false;
  let toolDisposers = [];
  let queue = Promise.resolve();
  let autoRun;
  const active = {
    phase: configError ? 'failed' : 'off',
    service: undefined,
    ready: Promise.resolve(),
    startupError: undefined,
    external: false,
    generation: 0,
  };
  try {
    const overrides = { ...(pluginConfig ?? {}) };
    configPath = overrides.configPath
      ?? process.env.DSH_LAN_BRIDGE_CONFIG
      ?? defaultConfigPath();
    ensureStarterConfig(configPath);
    config = loadConfig({ configPath, overrides });
    client = new LocalBridgeClient({ configPath: config.configPath, overrides });
    autoRun = new AutoRun({
      client,
      runTask: createDshWorker(ctx, () => config),
      log: (message) => console.error(message),
    });
  } catch (error) {
    configError = error instanceof Error ? error : new Error(String(error));
    active.phase = 'failed';
    console.error(`[dsh-lan-bridge] configuration error: ${configError.message}`);
  }

  function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  /** Settings-page/tool-friendly summary of inbox automation, with no task payloads. */
  function autoRunStatus() {
    const configured = config?.autoRun;
    const runtime = autoRun?.status();
    return {
      enabled: configured?.enabled === true,
      available: Boolean(autoRun),
      running: runtime?.running === true,
      activeCount: runtime?.activeCount ?? 0,
      active: runtime?.active ?? [],
      processed: runtime?.processed ?? 0,
      lastPollAt: runtime?.lastPollAt ?? null,
      lastError: runtime?.lastError ?? null,
      lastErrorAt: runtime?.lastErrorAt ?? null,
      startedAt: runtime?.startedAt ?? null,
      stoppedAt: runtime?.stoppedAt ?? null,
      pollMs: runtime?.pollMs ?? configured?.pollMs ?? null,
      maxConcurrent: runtime?.maxConcurrent ?? configured?.maxConcurrent ?? null,
      timeoutMs: runtime?.timeoutMs ?? configured?.timeoutMs ?? null,
      preset: runtime?.preset || configured?.preset || '',
      workdir: runtime?.workdir || configured?.workdir || '',
    };
  }

  /** Start inbox automation only while the embedded bridge is actually serving. */
  function startAutoRunIfNeeded() {
    if (disposed || !autoRun || !config?.autoRun?.enabled) return false;
    if (active.phase !== 'running' || active.external) return false;
    if (autoRun.status().running) return true;
    autoRun.start(config.autoRun);
    console.error(
      `[dsh-lan-bridge] automatic inbox handling is watching (poll ${config.autoRun.pollMs} ms, concurrency ${config.autoRun.maxConcurrent})`,
    );
    return true;
  }

  /** Ask DSH workers to stop and let them report failure while the local API is still alive. */
  async function stopAutoRun(reason, waitMs = 5000) {
    if (!autoRun) return;
    await autoRun.stop({ reason, waitMs });
  }

  /**
   * The DSH plugin's own loopback-only control route. It exists only on the
   * embedded bridge, so the standalone Codex daemon cannot claim to support
   * DSH AI automation. BridgeService has already checked loopback + admin token.
   */
  async function handleAutoRunLocalApi(service, req, res, url) {
    const pathname = url.pathname.replace(/\/+$/, '');
    if (pathname !== '/local/v1/autorun') return false;
    const method = String(req.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      service.sendJson(res, 200, { ok: true, autoRun: autoRunStatus() });
      return true;
    }
    if (method === 'POST') {
      const body = await service.readJson(req, 8192);
      if (typeof body.enabled !== 'boolean') {
        throw new BridgeError(400, 'INVALID_ARGUMENT', 'enabled must be true or false');
      }
      const status = await setAutoRunEnabled(body.enabled);
      service.sendJson(res, 200, { ok: true, autoRun: status.autoRun });
      return true;
    }
    return false;
  }

  function registerTools() {
    if (disposed || !config || toolDisposers.length > 0) return;
    toolDisposers = TOOL_DEFINITIONS.map((definition) => ctx.tools.register({
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters,
      host: 'independent',
      timeoutMs: definition.timeoutMs,
      isConcurrencySafe: () => true,
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: outputText(value) }],
      },
      async execute(args, exec) {
        await active.ready;
        if (!client) {
          throw new BridgeError(
            503,
            'BRIDGE_NOT_CONFIGURED',
            `The LAN bridge is not configured correctly: ${configError?.message ?? 'unknown configuration error'}`,
          );
        }
        if (!config?.enabled) {
          throw new BridgeError(
            503,
            'BRIDGE_DISABLED',
            'The LAN bridge is turned off. Turn it on in DSH Settings → Codex LAN bridge.',
          );
        }
        if (active.startupError) {
          throw new BridgeError(
            503,
            'BRIDGE_START_FAILED',
            `The LAN bridge could not start: ${active.startupError.message}`,
          );
        }
        if (active.phase !== 'running') {
          throw new BridgeError(503, 'BRIDGE_NOT_RUNNING', `The LAN bridge is not running (${active.phase}).`);
        }
        const result = await executeLanTool(client, definition.name, args, { signal: exec.signal });
        return {
          ok: true,
          summary: result.summary,
          text: result.text,
          data: result.data,
        };
      },
    }));
  }

  function disposeTools() {
    const disposers = toolDisposers;
    toolDisposers = [];
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // The registration may already have been removed during plugin disposition.
      }
    }
  }

  /** Start a new embedded service generation; the caller serializes lifecycle changes. */
  function beginStart() {
    if (!client || !config) return Promise.resolve();
    const generation = ++active.generation;
    const service = new BridgeService(config, {
      allowShutdown: false,
      // A hot reload can start the replacement fiber before the previous
      // fiber's async disposer has released the same-process state lock.
      lockWaitMs: 10000,
      extraLocalApi: (req, res, url) => handleAutoRunLocalApi(service, req, res, url),
    });
    active.service = service;
    active.phase = 'starting';
    active.startupError = undefined;
    active.external = false;
    active.ready = (async () => {
      try {
        await service.start();
        if (disposed || active.generation !== generation) {
          await service.stop().catch(() => {});
          return;
        }
        client.updateRuntime({
          port: service.port,
          adminToken: service.store.state.node.adminToken,
        });
        active.phase = 'running';
        startAutoRunIfNeeded();
        console.error(
          `[dsh-lan-bridge] bridge "${config.name}" listening on TCP ${service.port}; shared folder: ${config.sharedDir}`,
        );
      } catch (error) {
        if (active.generation !== generation) return;
        if (disposed) {
          active.phase = 'off';
          return;
        }
        if (await waitForExternalDaemon(client, 3000)) {
          if (active.generation !== generation) return;
          active.service = undefined;
          active.external = true;
          active.phase = 'running';
          console.error(`[dsh-lan-bridge] using the already-running LAN bridge daemon on port ${config.port}`);
          return;
        }
        if (active.generation !== generation) return;
        active.startupError = error instanceof Error ? error : new Error(String(error));
        active.phase = 'failed';
        console.error(`[dsh-lan-bridge] could not start the LAN bridge: ${active.startupError.message}`);
      }
    })();
    return active.ready;
  }

  function startBridge() {
    const ready = beginStart();
    registerTools();
    return ready;
  }

  async function stopBridge() {
    // Invalidate an in-flight start before any await. Otherwise service.start()
    // could finish while we are waiting for auto-run cancellation, see the old
    // generation, set phase=running, and start AutoRun after we already began
    // stopping the bridge.
    active.generation += 1;
    // Stop accepting new inbox work and let active DSH turns report failure
    // while the local task API is still reachable.
    await stopAutoRun('局域网桥已关闭');
    disposeTools();
    const service = active.service;
    const previousReady = active.ready;
    active.phase = 'off';
    active.service = undefined;
    active.external = false;
    active.startupError = undefined;
    active.ready = Promise.resolve();
    await previousReady.catch(() => {});
    if (service) await service.stop().catch(() => {});
  }

  function baseSettingsStatus() {
    const phase = active.phase;
    const effectiveEnabled = phase === 'running' || phase === 'starting';
    return {
      enabled: effectiveEnabled,
      preferenceEnabled: config?.enabled === true,
      external: active.external,
      phase,
      error: active.startupError?.message ?? configError?.message ?? null,
      errorCode: active.startupError?.code ?? configError?.code ?? null,
      name: config?.name ?? 'LAN bridge',
      version: VERSION,
      platform: process.platform,
      nodeId: null,
      port: config?.port ?? null,
      addresses: [],
      share: config
        ? { localPath: config.sharedDir, outboxPath: config.outboxDir, inboxPath: config.inboxDir }
        : null,
      pairedPeers: [],
      pairedCount: 0,
      tasks: { inboxUnread: 0, outboxOpen: 0 },
      discovery: {
        enabled: Boolean(config?.discovery),
        listening: false,
        port: config?.discoveryPort ?? null,
        error: null,
      },
      autoRun: autoRunStatus(),
    };
  }

  /**
   * Confirm that an externally hosted daemon is still alive. If it has gone
   * away, release the external flag and expose a retryable failure so the
   * switch can either start the embedded service or persist "off" again.
   */
  async function probeExternalStatus() {
    if (!active.external || !client) return { reachable: false, payload: null };
    try {
      const payload = await client.get('/status', { timeoutMs: 4000 });
      return { reachable: true, payload: payload.status };
    } catch {
      if (active.external) {
        active.external = false;
        active.service = undefined;
        active.ready = Promise.resolve();
        active.phase = 'failed';
        active.startupError = new BridgeError(
          503,
          'EXTERNAL_GONE',
          'The external LAN bridge process is no longer reachable. Retry to start the embedded bridge or switch it off.',
        );
      }
      return { reachable: false, payload: null };
    }
  }

  /** Safe, settings-page-shaped status for the same-origin UI API. */
  async function getSettingsStatus() {
    let externalProbe = { reachable: false, payload: null };
    if (active.external) externalProbe = await probeExternalStatus();
    const status = baseSettingsStatus();
    let full;
    if (active.phase === 'running') {
      try {
        if (active.external) {
          full = externalProbe.reachable ? externalProbe.payload : null;
        } else if (active.service) {
          full = await active.service.status();
        }
      } catch (error) {
        status.warning = error instanceof Error ? error.message : String(error);
      }
    }
    if (full) {
      status.nodeId = full.node?.id ?? null;
      status.name = full.node?.name ?? status.name;
      status.port = full.node?.port ?? status.port;
      status.addresses = full.addresses ?? [];
      status.share = full.share
        ? {
            localPath: full.share.localPath,
            outboxPath: full.share.outboxPath,
            inboxPath: full.share.inboxPath,
          }
        : status.share;
      status.pairedPeers = (full.pairedPeers ?? []).map((peer) => ({
        id: peer.id,
        displayName: peer.displayName,
        address: peer.address,
        online: peer.online,
      }));
      status.pairedCount = status.pairedPeers.length;
      status.tasks = {
        inboxUnread: full.tasks?.inboxUnread ?? 0,
        outboxOpen: full.tasks?.outboxOpen ?? 0,
      };
      status.discovery = {
        enabled: Boolean(full.discovery?.enabled),
        listening: Boolean(full.discovery?.listening),
        port: full.discovery?.port ?? status.discovery.port,
        error: full.discovery?.error ?? null,
      };
    } else if (config && active.phase !== 'starting') {
      // When the bridge is off or failed, show the last known local identity
      // and peer count without exposing tokens or task contents.
      try {
        const saved = JSON.parse(fs.readFileSync(config.statePath, 'utf8').replace(/^\uFEFF/, ''));
        status.nodeId = saved?.node?.id ?? null;
        status.pairedCount = Array.isArray(saved?.peers) ? saved.peers.length : 0;
      } catch {
        // No saved state yet.
      }
    }
    return status;
  }

  /** Persist and apply a Settings-page switch. Serialized with other lifecycle work. */
  async function setEnabled(enabled) {
    return enqueue(async () => {
      if (disposed) throw new BridgeError(503, 'SHUTTING_DOWN', 'The LAN bridge plugin is shutting down');
      if (!client || !config) {
        throw new BridgeError(
          503,
          'BRIDGE_NOT_CONFIGURED',
          `The LAN bridge is not configured correctly: ${configError?.message ?? 'unknown configuration error'}`,
        );
      }
      // An external daemon can disappear at any time. Always re-check before
      // deciding that the switch is locked or that "on" is already running.
      if (active.external) await probeExternalStatus();
      if (enabled) {
        if (active.external) {
          if (!config.enabled) {
            setConfigEnabled(config.configPath, true);
            config.enabled = true;
          }
          return getSettingsStatus();
        }
        if (active.phase === 'running') {
          if (!config.enabled) {
            setConfigEnabled(config.configPath, true);
            config.enabled = true;
          }
          startAutoRunIfNeeded();
          return getSettingsStatus();
        }
        if (active.phase === 'starting') {
          // An initial start may still be in flight outside this queue.
          await active.ready;
          startAutoRunIfNeeded();
          return getSettingsStatus();
        }
        if (!config.enabled) {
          setConfigEnabled(config.configPath, true);
          config.enabled = true;
        }
        await startBridge();
        // A failed start is a normal operational outcome for the switch: return
        // the current status (phase=failed + error) so the UI can show it and
        // let the user retry or switch off without a second round trip.
        return getSettingsStatus();
      }

      // Turning the service off. An externally hosted daemon is outside this
      // plugin's lifetime: do not claim to have stopped it or persist a false
      // "off" state that the plugin cannot enforce.
      if (active.external) {
        throw new BridgeError(
          409,
          'BRIDGE_EXTERNAL',
          'The LAN bridge is currently hosted by a separate serve/MCP process. Stop that process to turn it off.',
        );
      }
      if (config.enabled) {
        setConfigEnabled(config.configPath, false);
        config.enabled = false;
      }
      if (active.phase !== 'off') await stopBridge();
      else disposeTools();
      return getSettingsStatus();
    });
  }

  /**
   * Persist the inbox automation switch and apply it to the embedded bridge.
   * The switch is deliberately independent from the bridge switch: turning
   * automation off must never stop the LAN listener, and keeping it on while
   * the bridge is off means it will start with the next embedded bridge start.
   */
  async function setAutoRunEnabled(enabled) {
    return enqueue(async () => {
      if (disposed) throw new BridgeError(503, 'SHUTTING_DOWN', 'The LAN bridge plugin is shutting down');
      if (!client || !config) {
        throw new BridgeError(
          503,
          'BRIDGE_NOT_CONFIGURED',
          `The LAN bridge is not configured correctly: ${configError?.message ?? 'unknown configuration error'}`,
        );
      }
      if (typeof enabled !== 'boolean') {
        throw new BridgeError(400, 'INVALID_ARGUMENT', 'enabled must be true or false');
      }
      if (active.external) await probeExternalStatus();
      if (active.external) {
        throw new BridgeError(
          409,
          'BRIDGE_EXTERNAL',
          'Automatic inbox handling requires the embedded DSH bridge. Stop the external serve/MCP process first.',
        );
      }
      setConfigAutoRunEnabled(config.configPath, enabled);
      config.autoRun = { ...config.autoRun, enabled };
      if (enabled) startAutoRunIfNeeded();
      else await stopAutoRun('自动处理已关闭');
      return getSettingsStatus();
    });
  }

  /**
   * Remove one pairing through the bridge's loopback admin API. Using the
   * client keeps this correct for both the embedded service and an external
   * serve/MCP process; the bridge itself remains authoritative for peer state
   * and partially notifies the remote side when it is reachable.
   */
  async function unpairPeer(peerId) {
    return enqueue(async () => {
      if (disposed) throw new BridgeError(503, 'SHUTTING_DOWN', 'The LAN bridge plugin is shutting down');
      if (!client || !config) {
        throw new BridgeError(
          503,
          'BRIDGE_NOT_CONFIGURED',
          `The LAN bridge is not configured correctly: ${configError?.message ?? 'unknown configuration error'}`,
        );
      }
      if (typeof peerId !== 'string' || !/^node_[A-Za-z0-9_-]{8,80}$/.test(peerId)) {
        throw new BridgeError(400, 'INVALID_ARGUMENT', 'peerId must be a valid paired node id');
      }
      if (active.external) await probeExternalStatus();
      if (active.phase !== 'running') {
        throw new BridgeError(503, 'BRIDGE_NOT_RUNNING', `The LAN bridge is not running (${active.phase}).`);
      }
      const result = await client.delete(`/peers/${encodeURIComponent(peerId)}`, { timeoutMs: 15000 });
      return {
        removed: result.removed === true,
        peerId: result.peerId ?? peerId,
        remoteNotified: result.remoteNotified === true,
        status: await getSettingsStatus(),
      };
    });
  }

  // Lifecycle: start only when the persisted switch allows it. The DSH plugin
  // itself stays mounted, so the Settings page can always switch it back on.
  ctx.effect(() => {
    if (config?.enabled && client) {
      try {
        void startBridge();
      } catch (error) {
        active.startupError = error instanceof Error ? error : new Error(String(error));
        active.phase = 'failed';
      }
    }
    return async () => {
      disposed = true;
      await queue.catch(() => {});
      active.generation += 1;
      await stopAutoRun('DSH 正在关闭');
      disposeTools();
      await active.ready.catch(() => {});
      const service = active.service;
      active.service = undefined;
      active.phase = 'off';
      if (service) await service.stop().catch(() => {});
    };
  });

  // Same-origin settings API. Optional so headless/CLI compositions without a
  // Web server still load the tools; in DSH Web/Desktop it is present.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scoped) => {
      const handler = createControlApi({
        status: getSettingsStatus,
        setEnabled,
        setAutoRun: setAutoRunEnabled,
        unpairPeer,
      });
      scoped.effect(
        () => scoped.webServer.register({
          kind: 'prefix',
          path: SETTINGS_API,
          handler,
        }),
        'lan-bridge: settings API',
      );
    });
  }
}
