import { ensureCodexConfig } from './config.mjs';
import { LocalBridgeClient } from '../lib/client.js';
import { BridgeService } from '../lib/service.js';
import { CodexWorker } from './worker.mjs';

export async function openCodexNode({ configPath } = {}) {
  const { config, worker: options } = ensureCodexConfig(configPath);
  if (!config.enabled) throw new Error('Codex 桥接服务已在配置中关闭');
  const client = new LocalBridgeClient({ configPath: config.configPath, timeoutMs: 15000 });
  let service;
  let worker;
  let closing;
  const close = () => closing ??= (async () => {
    try { await worker?.stop(); }
    finally { await service?.stop(); }
  })();
  try {
    let reachable = false;
    try { await client.get('/status', { timeoutMs: 1000 }); reachable = true; } catch {}
    if (!reachable) {
      service = new BridgeService(config, { allowShutdown: false });
      try { await service.start(); }
      catch (error) {
        await service.stop().catch(() => {});
        service = undefined;
        for (let i = 0; i < 20 && !reachable; i++) {
          try { await client.get('/status', { timeoutMs: 500 }); reachable = true; }
          catch { await new Promise(r => setTimeout(r, 100)); }
        }
        if (!reachable) throw error;
      }
      if (service) client.updateRuntime({ port: service.port, adminToken: service.store.state.node.adminToken });
    }
    if (options.enabled && process.env.CODEX_LAN_BRIDGE_WORKER_CHILD !== '1') {
      worker = new CodexWorker({ client, options, dataDir: config.dataDir });
      await worker.start();
    }
    return { config, client, service, worker, close };
  } catch (error) { await close(); throw error; }
}
