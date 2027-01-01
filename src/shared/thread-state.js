'use strict';

const { errorInfo, isUsageLimitError } = require('./rate-limits');

function isSubagentThread(thread) {
  if (!thread || typeof thread !== 'object') return false;
  if (thread.parentThreadId) return true;
  const source = thread.source;
  if (source && typeof source === 'object' && source.subagent) return true;
  if (typeof thread.threadSource === 'string' && /subagent/i.test(thread.threadSource)) return true;
  return false;
}

/**
 * The Codex app-server can return the same thread ID more than once with
 * different snapshots (observed with thread/list). Keep one record per ID,
 * preferring the newest snapshot and then the active status on a timestamp tie.
 */
function dedupeThreadsById(threads) {
  const byId = new Map();
  for (const thread of threads || []) {
    if (!thread || !thread.id) continue;
    const current = byId.get(thread.id);
    if (!current) {
      byId.set(thread.id, thread);
      continue;
    }
    const threadUpdatedAt = Number(thread.updatedAt) || 0;
    const currentUpdatedAt = Number(current.updatedAt) || 0;
    if (threadUpdatedAt > currentUpdatedAt) {
      byId.set(thread.id, thread);
    } else if (threadUpdatedAt === currentUpdatedAt) {
      const threadActive = Boolean(thread.status && thread.status.type === 'active');
      const currentActive = Boolean(current.status && current.status.type === 'active');
      if (threadActive && !currentActive) byId.set(thread.id, thread);
    }
  }
  return [...byId.values()];
}

function activeFlags(thread) {
  const status = thread && thread.status;
  if (!status || typeof status !== 'object') return [];
  if (status.type !== 'active') return [];
  return Array.isArray(status.activeFlags) ? status.activeFlags : [];
}

function normalizeTurn(turn) {
  if (!turn || typeof turn !== 'object') return null;
  return {
    id: turn.id || null,
    status: turn.status || null,
    startedAt: turn.startedAt ?? null,
    completedAt: turn.completedAt ?? null,
    rootTurnId: turn.rootTurnId ?? null,
    error: turn.error
      ? {
          message: turn.error.message || '',
          codexErrorInfo: errorInfo(turn.error),
        }
      : null,
  };
}

/**
 * Derives a small, stable view of a conversation from the app-server's Thread,
 * its latest Turn, and its thread goal.
 */
function deriveThreadState(thread, latestTurn, goal) {
  const turn = normalizeTurn(latestTurn);
  const goalStatus = goal && goal.status ? goal.status : null;
  const flags = activeFlags(thread);
  const isActive = Boolean(
    (thread && thread.status && thread.status.type === 'active')
    || (turn && turn.status === 'inProgress'),
  );

  let state = 'unknown';
  if (isActive) {
    state = 'active';
  } else if (goalStatus === 'usageLimited') {
    state = 'goallimit';
  } else if (turn && turn.status === 'completed') {
    state = 'completed';
  } else if (turn && turn.status === 'interrupted') {
    state = 'interrupted';
  } else if (turn && turn.status === 'failed') {
    state = turn.error && isUsageLimitError(turn.error) ? 'failed_quota' : 'failed';
  } else if (!turn) {
    state = 'empty';
  }

  const quotaLimited = !isActive && (state === 'failed_quota' || state === 'goallimit');
  const resumable = !isActive && state !== 'completed' && state !== 'empty'
    && flags.length === 0;

  return {
    state,
    quotaLimited,
    resumable,
    isActive,
    activeFlags: flags,
    latestTurn: turn,
    goal: goal
      ? {
          status: goalStatus,
          objective: goal.objective || '',
          tokensUsed: goal.tokensUsed ?? null,
          tokenBudget: goal.tokenBudget ?? null,
        }
      : null,
    error: turn && turn.error ? turn.error : null,
  };
}

function threadTitle(thread) {
  if (!thread) return '(未知对话)';
  const name = typeof thread.name === 'string' ? thread.name.trim() : '';
  if (name) return name;
  const preview = typeof thread.preview === 'string' ? thread.preview.trim() : '';
  if (preview) {
    const firstLine = preview.split(/\r?\n/)[0].trim();
    return firstLine.length > 68 ? `${firstLine.slice(0, 68)}…` : firstLine;
  }
  return '(未命名对话)';
}

function latestTurnFromThread(thread) {
  if (!thread || !Array.isArray(thread.turns) || thread.turns.length === 0) return null;
  return thread.turns[thread.turns.length - 1] || null;
}

module.exports = {
  activeFlags,
  dedupeThreadsById,
  deriveThreadState,
  isSubagentThread,
  latestTurnFromThread,
  normalizeTurn,
  threadTitle,
};
