import { BridgeError } from './errors.js';

export const TASK_KINDS = Object.freeze(['task', 'message']);
export const TASK_STATUSES = Object.freeze([
  'pending',
  'accepted',
  'in_progress',
  'completed',
  'failed',
  'declined',
  'canceled',
  'delivered',
  'read',
]);

const CLOSED_TASK_STATUSES = new Set(['completed', 'failed', 'declined', 'canceled']);
const EVENT_LIMIT = 200;
const EVENT_TEXT_BUDGET = 200000;
const MAX_ACTION_MESSAGE = 20000;

export function isOpenTask(task) {
  return task.kind === 'task' && !CLOSED_TASK_STATUSES.has(task.status);
}

export function isUnread(task, localNodeId) {
  if (task.to !== localNodeId) return false;
  return task.kind === 'message' ? task.status === 'delivered' : task.status === 'pending';
}

function requireMessage(message, action) {
  if (typeof message !== 'string' || message.trim().length === 0) {
    throw new BridgeError(400, 'MESSAGE_REQUIRED', `"message" is required for ${action}`);
  }
  if (message.length > MAX_ACTION_MESSAGE) {
    throw new BridgeError(400, 'MESSAGE_TOO_LONG', `message must be at most ${MAX_ACTION_MESSAGE} characters`);
  }
  return message;
}

function optionalMessage(message, action) {
  if (message === undefined || message === null) return undefined;
  if (typeof message !== 'string') {
    throw new BridgeError(400, 'INVALID_MESSAGE', `"message" for ${action} must be a string`);
  }
  if (message.length > MAX_ACTION_MESSAGE) {
    throw new BridgeError(400, 'MESSAGE_TOO_LONG', `message must be at most ${MAX_ACTION_MESSAGE} characters`);
  }
  return message.trim().length > 0 ? message : undefined;
}

function addEvent(task, event) {
  task.events = Array.isArray(task.events) ? task.events : [];
  task.events.push(event);
  if (task.events.length > EVENT_LIMIT) task.events.splice(0, task.events.length - EVENT_LIMIT);
  let messageChars = 0;
  for (const item of task.events) messageChars += typeof item.message === 'string' ? item.message.length : 0;
  while (messageChars > EVENT_TEXT_BUDGET && task.events.length > 1) {
    const removed = task.events.shift();
    messageChars -= typeof removed?.message === 'string' ? removed.message.length : 0;
  }
}

function conflict(task, action) {
  return new BridgeError(
    409,
    'INVALID_TASK_TRANSITION',
    `Cannot ${action} a ${task.kind} in status "${task.status}"`,
  );
}

/**
 * Apply a task/message action to the authoritative local copy.
 * Authorization (sender vs recipient) is enforced by the caller before this point.
 */
export function applyTaskAction(task, action, { by, message, now = new Date().toISOString() } = {}) {
  if (typeof by !== 'string' || by.length === 0) {
    throw new BridgeError(500, 'INVALID_ACTOR', 'Task action requires an actor');
  }

  const finish = (changed, event) => {
    if (!changed) return { task, changed: false };
    task.updatedAt = now;
    addEvent(task, {
      at: now,
      action,
      by,
      ...(event?.message === undefined ? {} : { message: event.message }),
    });
    return { task, changed: true };
  };

  if (task.kind === 'message') {
    if (action !== 'read') throw conflict(task, action);
    if (task.status === 'read') return { task, changed: false };
    if (task.status !== 'delivered') throw conflict(task, action);
    task.status = 'read';
    task.readAt = now;
    return finish(true);
  }

  if (task.kind !== 'task') throw conflict(task, action);

  switch (action) {
    case 'cancel': {
      if (task.status === 'canceled') return { task, changed: false };
      if (!isOpenTask(task)) throw conflict(task, action);
      const text = optionalMessage(message, action) ?? 'Canceled by sender';
      task.status = 'canceled';
      task.reason = text;
      task.closedAt = now;
      return finish(true, { message: text });
    }
    case 'accept': {
      if (task.status === 'accepted') return { task, changed: false };
      if (task.status !== 'pending') throw conflict(task, action);
      const text = optionalMessage(message, action);
      task.status = 'accepted';
      task.acceptedAt = now;
      return finish(true, text === undefined ? undefined : { message: text });
    }
    case 'progress': {
      if (!isOpenTask(task)) {
        if (task.status === 'in_progress') return { task, changed: false };
        throw conflict(task, action);
      }
      const text = optionalMessage(message, action);
      if (task.status === 'in_progress' && text === undefined) return { task, changed: false };
      task.acceptedAt ??= now;
      task.startedAt ??= now;
      task.status = 'in_progress';
      return finish(true, text === undefined ? undefined : { message: text });
    }
    case 'complete': {
      if (task.status === 'completed') return { task, changed: false };
      if (!isOpenTask(task)) throw conflict(task, action);
      const text = requireMessage(message, action);
      task.acceptedAt ??= now;
      task.startedAt ??= now;
      task.status = 'completed';
      task.result = text;
      task.completedAt = now;
      task.closedAt = now;
      return finish(true, { message: text });
    }
    case 'fail': {
      if (task.status === 'failed') return { task, changed: false };
      if (!isOpenTask(task)) throw conflict(task, action);
      const text = requireMessage(message, action);
      task.acceptedAt ??= now;
      task.startedAt ??= now;
      task.status = 'failed';
      task.error = text;
      task.closedAt = now;
      return finish(true, { message: text });
    }
    case 'decline': {
      if (task.status === 'declined') return { task, changed: false };
      if (task.status !== 'pending') throw conflict(task, action);
      const text = requireMessage(message, action);
      task.status = 'declined';
      task.reason = text;
      task.closedAt = now;
      return finish(true, { message: text });
    }
    case 'read':
      throw conflict(task, action);
    default:
      throw new BridgeError(400, 'UNKNOWN_ACTION', `Unknown task action: ${String(action)}`);
  }
}

function preview(text, limit = 260) {
  if (typeof text !== 'string') return '';
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length <= limit ? compact : `${compact.slice(0, limit - 1)}…`;
}

export function taskRelation(task, localNodeId, peers = []) {
  const isSender = task.from === localNodeId;
  const peerId = isSender ? task.to : task.from;
  const peer = peers.find((candidate) => candidate.id === peerId);
  return {
    box: isSender ? 'outbox' : 'inbox',
    peerId,
    peerName: peer?.alias || peer?.name || peerId,
  };
}

/** Compact representation for lists: enough to choose a task, with details fetched separately. */
export function taskSummary(task, { localNodeId, peers = [], stale = false, syncError } = {}) {
  const relation = taskRelation(task, localNodeId, peers);
  return {
    id: task.id,
    kind: task.kind,
    title: task.title,
    status: task.status,
    ...relation,
    unread: isUnread(task, localNodeId),
    preview: preview(task.body),
    replyTo: task.replyTo ?? null,
    attachments: (task.attachments ?? []).map(({ id, name, size }) => ({ id, name, size })),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    acceptedAt: task.acceptedAt ?? null,
    startedAt: task.startedAt ?? null,
    closedAt: task.closedAt ?? null,
    resultPreview: preview(task.result ?? task.error ?? task.reason ?? '', 200),
    eventCount: task.events?.length ?? 0,
    ...(stale ? { stale: true } : {}),
    ...(syncError ? { syncError } : {}),
  };
}

/** Detailed representation for get: includes full body, context, outcome, and recent events. */
export function taskDetail(task, { localNodeId, peers = [], stale = false, syncError } = {}) {
  const relation = taskRelation(task, localNodeId, peers);
  return {
    id: task.id,
    kind: task.kind,
    title: task.title,
    status: task.status,
    ...relation,
    unread: isUnread(task, localNodeId),
    body: task.body,
    context: task.context ?? null,
    replyTo: task.replyTo ?? null,
    attachments: task.attachments ?? [],
    result: task.result ?? null,
    error: task.error ?? null,
    reason: task.reason ?? null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    deliveredAt: task.deliveredAt ?? null,
    acceptedAt: task.acceptedAt ?? null,
    startedAt: task.startedAt ?? null,
    completedAt: task.completedAt ?? null,
    closedAt: task.closedAt ?? null,
    readAt: task.readAt ?? null,
    events: task.events ?? [],
    ...(stale ? { stale: true } : {}),
    ...(syncError ? { syncError } : {}),
  };
}
