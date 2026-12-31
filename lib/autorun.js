import { BridgeError } from './errors.js';

const RESULT_MESSAGE_LIMIT = 19000;
const DEFAULT_STOP_WAIT_MS = 15000;

function nowIso() {
  return new Date().toISOString();
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function cancellationError(entry) {
  return new BridgeError(
    499,
    'AUTO_RUN_CANCELED',
    entry.cancelReason ? `自动处理已取消：${entry.cancelReason}` : '自动处理已取消',
  );
}

function resultMessage(text, sessionId) {
  const answer = String(text ?? '').trim();
  const suffix = sessionId
    ? `\n\n[完整回答见 DSH 会话 ${sessionId}]`
    : '';
  const limit = RESULT_MESSAGE_LIMIT - suffix.length - 80;
  if (answer.length <= limit) return `${answer}${suffix}`;
  return `${answer.slice(0, Math.max(0, limit))}…\n[结果过长，已截断]${suffix}`;
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Pull-based inbox worker attached to one local bridge node. It only launches
 * DSH AI work through the injected `runTask` callback; all network state
 * transitions still go through the bridge's loopback admin API, so the bridge
 * remains the single source of truth for task state and history.
 */
export class AutoRun {
  constructor({ client, runTask, log = (message) => console.error(message) }) {
    if (!client) throw new Error('AutoRun requires a local bridge client');
    if (typeof runTask !== 'function') throw new Error('AutoRun requires a runTask callback');
    this.client = client;
    this.runTask = runTask;
    this.log = log;
    this.running = false;
    this.options = undefined;
    this.timer = undefined;
    this.generation = 0;
    this.active = new Map();
    this.processed = 0;
    this.lastPollAt = null;
    this.lastError = null;
    this.lastErrorAt = null;
    this.recoveryPending = false;
    this.startedAt = null;
    this.stoppedAt = null;
  }

  start(options) {
    if (this.running) return;
    this.options = {
      pollMs: options.pollMs,
      maxConcurrent: options.maxConcurrent,
      timeoutMs: options.timeoutMs,
      preset: options.preset ?? '',
      workdir: options.workdir ?? '',
    };
    this.running = true;
    this.recoveryPending = true;
    this.startedAt = nowIso();
    this.stoppedAt = null;
    const generation = ++this.generation;
    this.lastError = null;
    this.lastErrorAt = null;
    this.timer = setTimeout(() => {
      void this.tick(generation);
    }, 50);
    this.timer.unref?.();
  }

  isCurrentGeneration(generation) {
    return this.running && generation === this.generation;
  }

  async stop({ reason = '自动处理已停止', waitMs = DEFAULT_STOP_WAIT_MS } = {}) {
    if (!this.running && this.active.size === 0) return;
    this.running = false;
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const entries = [...this.active.values()];
    for (const entry of entries) {
      if (!entry.cancelReason) entry.cancelReason = reason;
      entry.controller.abort(new Error(reason));
    }
    const promises = entries.map((entry) => entry.promise).filter(Boolean);
    if (promises.length > 0) {
      await Promise.race([
        Promise.allSettled(promises),
        delay(Math.max(100, waitMs)),
      ]);
    }
    // A worker that ignored its abort (or simply took longer than waitMs)
    // must not leave an auto-accepted task open after its bridge/local API
    // disappears. Fail any still-open task directly while the caller can keep
    // the local API alive, then stop tracking the entry: the aborted worker
    // checks its signal before accepting/completing and can no longer mark the
    // failed task as completed.
    const leftovers = [...this.active.values()];
    for (const entry of leftovers) {
      entry.stage = 'canceling';
      await this.failOpenTask(
        entry.taskId,
        `自动处理已取消：${entry.cancelReason ?? reason}`,
        { attempts: 2, timeoutMs: 2500 },
      );
    }
    for (const entry of leftovers) {
      if (this.active.get(entry.taskId) === entry) this.active.delete(entry.taskId);
    }
    this.stoppedAt = nowIso();
  }

  async tick(generation) {
    if (!this.isCurrentGeneration(generation)) return;
    try {
      if (this.recoveryPending) {
        await this.recoverOrphanedAutoTasks(generation);
        if (!this.isCurrentGeneration(generation)) return;
        this.recoveryPending = false;
      }
      if (!this.isCurrentGeneration(generation)) return;
      await this.reconcileActive(generation);
      if (!this.isCurrentGeneration(generation)) return;
      await this.pollPending(generation);
    } catch (error) {
      if (this.isCurrentGeneration(generation)) this.recordError(error);
    } finally {
      if (this.isCurrentGeneration(generation)) {
        this.timer = setTimeout(() => {
          void this.tick(generation);
        }, this.options.pollMs);
        this.timer.unref?.();
      }
    }
  }

  /**
   * A sender can cancel (or another local actor can close) an open task while
   * its DSH Agent is still working. Polling only pending tasks would never see
   * that, so every active entry is re-read here and its agent is cancelled as
   * soon as the authoritative task is no longer open.
   */
  async reconcileActive(generation = this.generation) {
    if (!this.isCurrentGeneration(generation) || this.active.size === 0) return;
    const entries = [...this.active.values()];
    await Promise.all(entries.map(async (entry) => {
      if (entry.controller.signal.aborted) return;
      try {
        const detail = (await this.client.get(`/tasks/${encodeURIComponent(entry.taskId)}`, {
          timeoutMs: 10000,
        })).task;
        if (!this.isCurrentGeneration(generation)) return;
        if (!detail || !['completed', 'failed', 'declined', 'canceled'].includes(detail.status)) return;
        let reason;
        if (detail.status === 'canceled') {
          reason = detail.reason ? `发送方已取消任务：${detail.reason}` : '发送方已取消任务';
        } else {
          reason = `任务已结束（${detail.status}）`;
        }
        if (!entry.cancelReason) entry.cancelReason = reason;
        entry.stage = 'canceling';
        entry.controller.abort(new Error(entry.cancelReason));
        this.log(`[dsh-lan-bridge] auto-run stopping ${entry.taskId}: ${entry.cancelReason}`);
      } catch {
        // A transient local read failure must not abort a valid task. The
        // next poll retries status reconciliation.
      }
    }));
  }

  /**
   * Fail one task only if it is still open. Used both for a worker's own
   * failure and for the final bridge/auto-run shutdown sweep. The local API is
   * the authority for the task state, so a task already completed/canceled by
   * someone else is never overwritten.
   */
  async failOpenTask(taskId, message, { attempts = 2, timeoutMs = 10000 } = {}) {
    const taskPath = `/tasks/${encodeURIComponent(taskId)}`;
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const current = (await this.client.get(taskPath, { timeoutMs })).task;
        if (!current || !['accepted', 'in_progress'].includes(current.status)) return false;
        await this.client.post(`${taskPath}/action`, {
          action: 'fail',
          message: message.slice(0, RESULT_MESSAGE_LIMIT),
        }, { timeoutMs });
        return true;
      } catch (error) {
        lastError = error;
        if (attempt + 1 < attempts) await delay(150 * (attempt + 1));
      }
    }
    if (lastError) this.recordError(lastError);
    return false;
  }

  /**
   * The embedded bridge cannot outlive its DSH process, so an accepted or
   * in-progress task carrying our exact accept marker cannot have a live
   * AutoRun worker after a fresh start. It is either a crash leftover or a
   * worker that outlived a previous bridge stop. Fail it instead of polling
   * only pending tasks and leaving it open forever. Tasks accepted by a human
   * (without the auto-run marker) are untouched.
   */
  async recoverOrphanedAutoTasks(generation = this.generation) {
    if (!this.isCurrentGeneration(generation)) return;
    const handled = new Set();
    for (const status of ['accepted', 'in_progress']) {
      const payload = await this.client.get(`/tasks?box=inbox&status=${status}&limit=200`, {
        timeoutMs: 10000,
      });
      if (!this.isCurrentGeneration(generation)) return;
      for (const summary of Array.isArray(payload.tasks) ? payload.tasks : []) {
        if (!this.isCurrentGeneration(generation)) return;
        if (!summary || summary.kind !== 'task' || handled.has(summary.id)) continue;
        handled.add(summary.id);
        try {
          const detail = (await this.client.get(`/tasks/${encodeURIComponent(summary.id)}`, {
            timeoutMs: 10000,
          })).task;
          if (!this.isCurrentGeneration(generation)) return;
          if (!detail || !['accepted', 'in_progress'].includes(detail.status)) continue;
          const autoAccepted = (detail.events ?? []).some(
            (event) => event?.action === 'accept' && event?.message === '自动处理：已接单',
          );
          if (!autoAccepted) continue;
          const marked = await this.failOpenTask(
            detail.id,
            '自动处理中断：DSH 上次运行在任务完成前结束',
            { attempts: 2, timeoutMs: 2500 },
          );
          if (marked) this.log(`[dsh-lan-bridge] auto-run marked orphaned task ${detail.id} as failed`);
          if (!this.isCurrentGeneration(generation)) return;
        } catch (error) {
          if (!this.isCurrentGeneration(generation)) return;
          this.recordError(error);
        }
      }
    }
  }

  /** Query pending inbox tasks and launch workers up to the concurrency limit. */
  async pollPending(generation = this.generation) {
    if (!this.isCurrentGeneration(generation) || !this.options) return;
    this.lastPollAt = nowIso();
    if (this.active.size >= this.options.maxConcurrent) return;
    const payload = await this.client.get('/tasks?box=inbox&status=pending&limit=20', {
      timeoutMs: 10000,
    });
    if (!this.isCurrentGeneration(generation)) return;
    const tasks = Array.isArray(payload.tasks) ? payload.tasks : [];
    const candidates = tasks
      .filter((task) => task && task.kind === 'task' && !this.active.has(task.id))
      .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)));
    for (const task of candidates) {
      if (!this.isCurrentGeneration(generation) || this.active.size >= this.options.maxConcurrent) break;
      this.launch(task);
    }
  }

  launch(task) {
    const entry = {
      taskId: task.id,
      title: task.title,
      peerName: task.peerName,
      startedAt: nowIso(),
      sessionId: null,
      stage: 'starting',
      cancelReason: undefined,
      controller: new AbortController(),
      promise: null,
    };
    this.active.set(task.id, entry);
    entry.promise = this.runOne(entry)
      .catch((error) => this.recordError(error))
      .finally(() => {
        if (this.active.get(entry.taskId) === entry) this.active.delete(entry.taskId);
      });
  }

  async runOne(entry) {
    let accepted = false;
    const taskId = entry.taskId;
    const taskPath = `/tasks/${encodeURIComponent(taskId)}`;
    try {
      const detail = (await this.client.get(taskPath, { timeoutMs: 10000 })).task;
      if (!detail || detail.kind !== 'task' || detail.status !== 'pending' || detail.box !== 'inbox') {
        return;
      }
      if (entry.controller.signal.aborted) throw cancellationError(entry);

      await this.client.post(`${taskPath}/action`, {
        action: 'accept',
        message: '自动处理：已接单',
      }, { timeoutMs: 10000 });
      accepted = true;
      entry.stage = 'accepted';

      const files = [];
      for (const attachment of detail.attachments ?? []) {
        if (entry.controller.signal.aborted) throw cancellationError(entry);
        try {
          const fetched = await this.client.post('/files/fetch', {
            peer: detail.peerId,
            fileId: attachment.id,
          }, {
            timeoutMs: Math.max(this.options.timeoutMs, 600000),
            signal: entry.controller.signal,
          });
          files.push(fetched.file);
        } catch (error) {
          if (entry.controller.signal.aborted) throw cancellationError(entry);
          throw new BridgeError(
            502,
            'AUTO_RUN_ATTACHMENT_FAILED',
            `自动处理无法下载附件「${attachment.name}」：${errorText(error)}`,
          );
        }
      }
      if (entry.controller.signal.aborted) throw cancellationError(entry);
      entry.stage = 'running';

      const result = await this.runTask(detail, {
        signal: entry.controller.signal,
        files,
        timeoutMs: this.options.timeoutMs,
        options: this.options,
        onProgress: async (sessionId) => {
          entry.sessionId = sessionId;
          try {
            await this.client.post(`${taskPath}/action`, {
              action: 'progress',
              message: `AI 自动处理中（会话 ${sessionId}）`,
            }, { timeoutMs: 10000 });
          } catch (error) {
            this.log(`[dsh-lan-bridge] could not record auto-run progress for ${taskId}: ${errorText(error)}`);
          }
        },
      });
      if (entry.controller.signal.aborted) throw cancellationError(entry);
      if (!result || typeof result.text !== 'string' || result.text.trim().length === 0) {
        throw new BridgeError(502, 'AUTO_RUN_EMPTY_RESULT', 'DSH AI 没有返回文本结果');
      }
      entry.sessionId = result.sessionId ?? entry.sessionId;
      entry.stage = 'completing';
      await this.client.post(`${taskPath}/action`, {
        action: 'complete',
        message: resultMessage(result.text, entry.sessionId),
      }, { timeoutMs: 15000 });
      entry.stage = 'completed';
      this.processed += 1;
      this.lastError = null;
      this.lastErrorAt = null;
    } catch (error) {
      if (!accepted) {
        this.recordError(error);
        return;
      }
      const canceled = entry.controller.signal.aborted || error?.code === 'AUTO_RUN_CANCELED';
      const reason = canceled
        ? (entry.cancelReason
            ? `自动处理已取消：${entry.cancelReason}`
            : errorText(error))
        : `自动处理失败：${errorText(error)}`;
      entry.stage = canceled ? 'canceled' : 'failed';
      await this.failOpenTask(taskId, reason, { attempts: 2, timeoutMs: 5000 });
      if (!canceled) this.recordError(error);
      else this.log(`[dsh-lan-bridge] auto-run ${taskId} stopped: ${reason}`);
    }
  }

  recordError(error) {
    this.lastError = errorText(error);
    this.lastErrorAt = nowIso();
    this.log(`[dsh-lan-bridge] auto-run: ${this.lastError}`);
  }

  status() {
    return {
      running: this.running,
      activeCount: this.active.size,
      active: [...this.active.values()].map((entry) => ({
        taskId: entry.taskId,
        title: entry.title,
        peerName: entry.peerName,
        stage: entry.stage,
        sessionId: entry.sessionId,
        startedAt: entry.startedAt,
      })),
      processed: this.processed,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt,
      startedAt: this.startedAt,
      stoppedAt: this.stoppedAt,
      pollMs: this.options?.pollMs ?? null,
      maxConcurrent: this.options?.maxConcurrent ?? null,
      timeoutMs: this.options?.timeoutMs ?? null,
      preset: this.options?.preset ?? '',
      workdir: this.options?.workdir ?? '',
    };
  }
}
