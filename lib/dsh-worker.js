import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BridgeError } from './errors.js';

/**
 * Tools an auto-run worker must not use: the bridge's own task/peer controls
 * (which would let it recursively drive the inbox), interactive user questions
 * (nobody is necessarily watching the background session), and background
 * goal/schedule machinery (auto-run should finish the one task it was given).
 * `lan_bridge_files` stays available so the worker can publish deliverables.
 */
export const AUTO_RUN_DENY_TOOLS = Object.freeze([
  'lan_bridge_status',
  'lan_bridge_peers',
  'lan_bridge_tasks',
  'subagent',
  'subagent_fork',
  'send_message',
  'wait_agent',
  'list_agents',
  'list_subagent_models',
  'interrupt_agent',
  'session_send_message',
  'ask_user_question',
  'create_goal',
  'update_goal',
  'schedule_create',
  'schedule_edit',
  'plugin_manager',
]);

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

export function extractAssistantText(events) {
  const assistantEvents = events.filter((event) => event?.type === 'assistant/message');
  if (assistantEvents.length === 0) return '';
  return messageText(assistantEvents.at(-1)?.data?.message);
}

export function describeTurnEnd(reason) {
  if (!reason || typeof reason !== 'object') return 'DSH AI 的回合异常结束';
  if (reason.kind === 'error') {
    return `DSH AI 回合出错：${reason.error?.message ?? '未知错误'}`;
  }
  if (reason.kind === 'aborted') return 'DSH AI 回合被取消';
  if (reason.kind === 'blocked') return 'DSH AI 回合被阻塞，可能有操作等待审批';
  if (reason.kind === 'max-tokens') return 'DSH AI 达到最大输出长度，回合未完成';
  if (reason.kind === 'interrupted') return 'DSH AI 回合被中断';
  return `DSH AI 回合未完成（${String(reason.kind ?? '未知')}）`;
}

export function buildAutoRunPrompt(task, { files = [], workDir } = {}) {
  const lines = [
    '你正在自动处理一条来自局域网对等端的任务。你的最终回复会被系统作为结果回传给发送方。',
    '',
    `发送方：${task.peerName ?? '未知对等端'}`,
    `任务 ID：${task.id}`,
    `标题：${task.title ?? '(无标题)'}`,
    '',
    '任务说明：',
    task.body ?? '',
    '',
  ];
  if (task.context) {
    lines.push('补充背景 / 约束：', task.context, '');
  }
  if (files.length > 0) {
    lines.push('已下载到本机的附件：');
    for (const file of files) {
      lines.push(`- ${file.localPath}（${file.name}，${file.size} 字节）`);
    }
    lines.push('');
  }
  lines.push(
    '执行要求：',
    `- 当前工作目录：${workDir}`,
    '- 使用你可用的正常工具完成任务；所有操作仍受本机权限、沙箱和审批策略约束。',
    '- 不要向用户提问。信息不足、无法完成或操作等待审批时，请在最终回复中直接说明原因。',
    '- 这是自动处理，不需要调用局域网桥的任务或配对工具，也不要创建新的任务、目标或定时任务。',
    '- 不要读取或披露本机凭据/状态文件（例如 ~/.dsh-lan-bridge/state.json 或其 admin Token），也不要直接调用局域网桥的回环管理 API。',
    '- 最终回复请简洁总结：完成了什么、产出或修改了哪些文件（给出完整路径），以及任何未完成事项。如需把文件回传给发送方，可把文件放到共享目录的 outbox 并用 lan_bridge_files 发布，然后在回复中给出文件 id。',
  );
  return lines.join('\n');
}

function asBridgeError(error, fallbackCode, fallbackPrefix) {
  if (error instanceof BridgeError) return error;
  return new BridgeError(502, fallbackCode, `${fallbackPrefix}${error instanceof Error ? error.message : String(error)}`);
}

function isDirectoryPath(value) {
  try {
    return fs.statSync(value).isDirectory();
  } catch {
    return false;
  }
}

function isWithinDirectory(baseDir, targetDir) {
  const relative = path.relative(path.resolve(baseDir), path.resolve(targetDir));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Auto-run sessions must be visible in the same Workspace grouping as normal
 * DSH sessions. A raw agents.create() does not attach its Session to a
 * Workspace, and workingDirectory.defaultDirectory is the profile directory
 * in DSH Desktop, which leaves the session under "Ungrouped". Prefer the most
 * recently updated Workspace (or one covering autoRun.workdir) and run there.
 */
function resolveAutoRunWorkspace(ctx, configuredWorkdir, defaultDirectory) {
  const registry = ctx.get?.('workspaceRegistry');
  const candidates = [];
  if (registry && typeof registry.list === 'function') {
    try {
      for (const workspace of registry.list()) {
        if (!workspace || typeof workspace.defaultEnvironmentId !== 'string') continue;
        let mainDir;
        try {
          mainDir = registry.environments?.mainDirectory?.(workspace.defaultEnvironmentId);
        } catch {
          // Ignore an environment whose stored directory cannot be read.
        }
        if (!mainDir || !isDirectoryPath(mainDir)) continue;
        candidates.push({
          workspace,
          mainDir: path.resolve(mainDir),
          updatedAt: Date.parse(workspace.updatedAt) || 0,
        });
      }
    } catch {
      // Workspace grouping is optional for headless compositions.
    }
  }
  candidates.sort((left, right) => right.updatedAt - left.updatedAt);
  const fallback = candidates[0];
  const configured = typeof configuredWorkdir === 'string' ? configuredWorkdir.trim() : '';
  if (configured) {
    const resolved = path.isAbsolute(configured)
      ? path.resolve(configured)
      : path.resolve(fallback?.mainDir ?? defaultDirectory, configured);
    const matching = candidates.find((candidate) => isWithinDirectory(candidate.mainDir, resolved));
    return {
      workspace: matching?.workspace ?? fallback?.workspace,
      workDir: resolved,
    };
  }
  if (fallback) {
    return { workspace: fallback.workspace, workDir: fallback.mainDir };
  }
  return { workspace: undefined, workDir: defaultDirectory };
}

/**
 * Agent-local tool restrictions do not reach spawned subagents, and a
 * subagent tree can outlive its root turn. Auto-run therefore denies the
 * delegation tools above and additionally closes and drains the whole tree
 * before the worker handle is disposed. This is defense in depth; the deny
 * list is what prevents delegation from starting in the first place.
 */
async function drainSubagentTree(ctx, agent, log) {
  const subagents = ctx.get?.('subagents');
  if (!subagents || typeof subagents.drainDescendants !== 'function') return;
  try {
    await subagents.drainDescendants([agent]);
  } catch (error) {
    log(`[dsh-lan-bridge] auto-run could not drain subagent descendants: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Create the DSH-specific `runTask` callback used by AutoRun. The Agent is a
 * normal persisted DSH session under the default preset/model and working
 * directory, so every tool call remains governed by DSH's ordinary local
 * approval and sandbox policies.
 */
export function createDshWorker(ctx, getConfig, { log = (message) => console.error(message) } = {}) {
  return async function runAutoTask(task, { signal, files = [], timeoutMs, onProgress }) {
    const config = getConfig();
    const agents = ctx.get?.('agents') ?? ctx.agents;
    if (!agents || typeof agents.create !== 'function') {
      throw new BridgeError(503, 'AUTO_RUN_UNAVAILABLE', 'DSH 的 Agent 服务未启用，无法自动处理收件箱任务');
    }
    const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.();
    if (!selection || !selection.provider || !selection.model) {
      throw new BridgeError(503, 'AUTO_RUN_NO_MODEL', 'DSH 尚未配置默认模型，无法自动处理收件箱任务');
    }
    const presets = ctx.get?.('agentPresets');
    let presetId;
    if (presets) {
      try {
        const preset = await presets.resolve(config.autoRun.preset || undefined);
        if (preset.broken) throw new Error(preset.broken);
        presetId = preset.id;
      } catch (error) {
        throw asBridgeError(error, 'AUTO_RUN_NO_PRESET', '无法加载 DSH Agent 预设：');
      }
    }
    const wdService = ctx.get?.('workingDirectory');
    const defaultDirectory = wdService?.defaultDirectory ?? process.cwd();
    const { workspace, workDir } = resolveAutoRunWorkspace(
      ctx,
      config.autoRun.workdir,
      defaultDirectory,
    );
    try {
      if (!fs.statSync(workDir).isDirectory()) throw new Error('not a directory');
    } catch {
      throw new BridgeError(400, 'AUTO_RUN_WORKDIR_MISSING', `自动处理的工作目录不存在或不是目录：${workDir}`);
    }

    let handle;
    try {
      handle = await agents.create({
        agentOptions: selection,
        meta: {
          cwd: workDir,
          ...(presetId ? { agentPreset: presetId } : {}),
        },
        ...(signal ? { signal } : {}),
        setup: async (agentCtx) => {
          if (presetId && presets) await presets.mount(agentCtx, presetId);
          const tools = agentCtx.get?.('tools') ?? agentCtx.tools;
          if (tools && typeof tools.restrict === 'function') {
            tools.restrict({ deny: AUTO_RUN_DENY_TOOLS });
          }
        },
      });
    } catch (error) {
      if (signal?.aborted) throw new BridgeError(499, 'AUTO_RUN_CANCELED', '自动处理已取消');
      throw asBridgeError(error, 'AUTO_RUN_SESSION_FAILED', '无法创建 DSH 自动处理会话：');
    }

    const agent = handle.agent;
    if (workspace && typeof workspace.attachSession === 'function') {
      try {
        await workspace.attachSession(agent.id);
      } catch (error) {
        log(
          `[dsh-lan-bridge] auto-run could not attach session ${agent.id} to workspace `
          + `"${workspace.title ?? workspace.id ?? 'unknown'}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    try {
      if (onProgress) {
        try {
          await onProgress(agent.id);
        } catch (error) {
          log(`[dsh-lan-bridge] could not report auto-run session ${agent.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const prompt = buildAutoRunPrompt(task, { files, workDir });
      const before = agent.session.seq;
      agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      });

      let timedOut = false;
      const cancel = () => {
        try {
          agent.cancel({ kind: 'user' });
        } catch {
          // The agent may already be idle or disposed.
        }
      };
      if (signal?.aborted) cancel();
      else signal?.addEventListener('abort', cancel, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        cancel();
      }, timeoutMs);
      timer.unref?.();
      try {
        await agent.whenIdle();
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      }

      const sessions = ctx.get?.('sessions');
      if (sessions && typeof sessions.flush === 'function') {
        await sessions.flush(agent.session).catch(() => {});
      }
      if (signal?.aborted) throw new BridgeError(499, 'AUTO_RUN_CANCELED', '自动处理已取消');
      if (timedOut) {
        throw new BridgeError(504, 'AUTO_RUN_TIMEOUT', `DSH AI 自动处理超过 ${Math.round(timeoutMs / 1000)} 秒，已取消`);
      }

      const events = typeof agent.session.snapshotEvents === 'function'
        ? agent.session.snapshotEvents(before)
        : await agent.session.readEvents(before);
      const turnEnd = [...events].reverse().find((event) => event?.type === 'turn/end');
      if (!turnEnd) {
        throw new BridgeError(502, 'AUTO_RUN_NO_TURN', 'DSH AI 没有产生可用的对话回合');
      }
      if (turnEnd.data?.reason?.kind !== 'completed') {
        throw new BridgeError(502, 'AUTO_RUN_TURN_FAILED', describeTurnEnd(turnEnd.data?.reason));
      }
      const text = extractAssistantText(events).trim();
      if (!text) {
        throw new BridgeError(502, 'AUTO_RUN_EMPTY_RESULT', 'DSH AI 完成了回合，但没有返回文本结果');
      }
      return { text, sessionId: agent.id };
    } finally {
      try {
        await drainSubagentTree(ctx, agent, log);
      } catch (error) {
        log(`[dsh-lan-bridge] auto-run subagent cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        await handle.dispose();
      } catch (error) {
        log(`[dsh-lan-bridge] auto-run session dispose failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
}
