import path from 'node:path';
import { FileLock } from '../lib/store.js';
import { runCodexTask } from './runner.mjs';
import { workerOptions } from './config.mjs';

const MARKER = 'Codex 自动处理：已接单';
const OPEN = ['accepted', 'in_progress'];
const resultText = text => text.length > 18000 ? text.slice(0, 18000) + '\n[结果已截断]' : text;

/** One worker process owns one persistent node; the lease prevents duplicate execution across MCP sessions. */
export class CodexWorker {
  constructor({ client, options, dataDir, runTask = runCodexTask, log = console.error }) {
    this.client = client;
    this.options = workerOptions(options);
    this.dataDir = dataDir;
    this.runTask = runTask;
    this.log = log;
    this.running = false;
    this.active = null;
    this.timer = null;
    this.tickPromise = null;
    this.lock = new FileLock(path.join(dataDir, 'codex-worker.lock'));
    this.ownsLease = false;
  }

  async acquireLease() {
    try { await this.lock.acquire(); }
    catch (error) { if (error.code === 'BRIDGE_LOCKED') return false; throw error; }
    this.ownsLease = true;
    return true;
  }

  async start() {
    if (this.running || !this.options.enabled) return false;
    if (!(await this.acquireLease())) { this.log('[codex-lan-bridge] another Codex worker is already running'); return false; }
    this.running = true;
    try { await this.recover(); }
    catch (error) { await this.stop(); throw error; }
    this.schedule(0);
    return true;
  }

  schedule(ms = this.options.pollMs) {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.tickPromise = this.tick().catch(error => this.log(`[codex-lan-bridge] ${error.message}`))
        .finally(() => { this.tickPromise = null; this.schedule(); });
    }, ms);
    this.timer.unref?.();
  }

  allowed(task) { return this.options.allowedPeers.includes(task.peerId); }

  async recover() {
    for (const status of OPEN) {
      const box = await this.client.get(`/tasks?box=inbox&status=${status}&limit=200`);
      for (const summary of box.tasks ?? []) {
        const { task } = await this.client.get(`/tasks/${encodeURIComponent(summary.id)}`);
        if (task?.kind === 'task' && this.allowed(task) && task.events?.some(e => e.action === 'accept' && e.message === MARKER)) {
          await this.failIfOpen(task.id, 'Codex worker 上次运行中断；请检查已有文件修改后重新派任务。');
        }
      }
    }
  }

  async failIfOpen(id, message) {
    const endpoint = `/tasks/${encodeURIComponent(id)}`;
    const { task } = await this.client.get(endpoint);
    if (OPEN.includes(task?.status)) await this.client.post(`${endpoint}/action`, { action: 'fail', message: resultText(message) });
  }

  async tick() {
    if (!this.running || this.active) return;
    const box = await this.client.get('/tasks?box=inbox&status=pending&limit=200');
    const candidate = (box.tasks ?? []).find(t => t.kind === 'task' && this.allowed(t));
    if (!candidate || !this.running) return;
    const endpoint = `/tasks/${encodeURIComponent(candidate.id)}`;
    const { task } = await this.client.get(endpoint);
    if (!this.running || task?.kind !== 'task' || task.status !== 'pending' || task.box !== 'inbox' || !this.allowed(task)) return;
    const controller = new AbortController();
    this.active = { id: task.id, controller };
    let timeout;
    let monitor;
    let monitorBusy = false;
    try {
      await this.client.post(`${endpoint}/action`, { action: 'accept', message: MARKER });
      if (!this.running) controller.abort(new Error('worker 已停止'));
      controller.signal.throwIfAborted();
      await this.client.post(`${endpoint}/action`, { action: 'progress', message: `Codex 开始执行，sandbox=${this.options.sandbox}` });
      timeout = setTimeout(() => controller.abort(new Error('Codex 任务超时')), this.options.timeoutMs);
      monitor = setInterval(async () => {
        if (monitorBusy) return;
        monitorBusy = true;
        try {
          const current = (await this.client.get(endpoint)).task;
          if (current && !OPEN.includes(current.status)) controller.abort(new Error(`远端任务状态：${current.status}`));
        } catch (error) { this.log(`[codex-lan-bridge] status check: ${error.message}`); }
        finally { monitorBusy = false; }
      }, this.options.pollMs);
      const text = await this.runTask(task, { options: this.options, signal: controller.signal });
      controller.signal.throwIfAborted();
      if (typeof text !== 'string' || !text.trim()) throw new Error('Codex 未输出任务结果');
      const current = (await this.client.get(endpoint)).task;
      if (OPEN.includes(current?.status)) await this.client.post(`${endpoint}/action`, { action: 'complete', message: resultText(text) });
    } catch (error) {
      await this.failIfOpen(task.id, `Codex 自动处理失败：${controller.signal.reason?.message ?? error.message}`);
      this.log(`[codex-lan-bridge] task ${task.id}: ${error.message}`);
    } finally {
      clearTimeout(timeout); clearInterval(monitor); this.active = null;
    }
  }

  async stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.active?.controller.abort(new Error('Codex worker 已停止'));
    if (this.tickPromise) await this.tickPromise;
    if (this.ownsLease) {
      await this.lock.release();
      this.ownsLease = false;
    }
  }
}
