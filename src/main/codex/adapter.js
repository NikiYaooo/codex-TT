'use strict';

const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { CodexRpcSession } = require('./rpc-client');
const { normalizeQuota, isUsageLimitError, errorInfo } = require('../../shared/rate-limits');
const { isActiveWriterError } = require('../../shared/codex-errors');
const { runCommand } = require('../process-utils');
const {
  dedupeThreadsById,
  deriveThreadState,
  isSubagentThread,
  latestTurnFromThread,
  threadTitle,
} = require('../../shared/thread-state');

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const current = index++;
      if (current >= items.length) return;
      try {
        results[current] = await worker(items[current], current);
      } catch (error) {
        results[current] = { __error: error };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

function projectName(cwd) {
  if (typeof cwd !== 'string' || !cwd) return '';
  const cleaned = cwd.replace(/^\\\\\?\\/, '');
  return path.win32.basename(cleaned) || cleaned;
}

function errorMessage(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return error.message || String(error);
}

class CodexAdapter {
  constructor({ locator, logger, appVersion = '1.0.4', getSettings }) {
    this.locator = locator;
    this.logger = logger;
    this.appVersion = appVersion;
    this.getSettings = typeof getSettings === 'function' ? getSettings : () => ({});
    this.detectedNetwork = null;
  }

  async getBinary(force = false) {
    const settings = this.getSettings() || {};
    const info = await this.locator.resolve({
      force,
      overridePath: typeof settings.codexBinaryPath === 'string' ? settings.codexBinaryPath : '',
    });
    if (!info.path) throw new Error(info.error || '未找到可用的 codex.exe');
    return info;
  }

  _networkMode() {
    const configured = this.getSettings().networkMode || 'auto';
    if (configured === 'system' || configured === 'direct') return configured;
    return this.detectedNetwork || 'system';
  }

  _quotaModes() {
    const configured = this.getSettings().networkMode || 'auto';
    if (configured === 'system' || configured === 'direct') return [configured];
    const first = this.detectedNetwork || 'system';
    return first === 'system' ? ['system', 'direct'] : ['direct', 'system'];
  }

  _sessionEnv(mode) {
    return mode === 'direct' ? { NO_PROXY: '*', no_proxy: '*' } : {};
  }

  _newSession(binary, mode = this._networkMode()) {
    return new CodexRpcSession({
      binaryPath: binary.path,
      cwd: os.homedir(),
      env: this._sessionEnv(mode),
      logger: this.logger,
      appVersion: this.appVersion,
      clientName: 'codex-tt',
    });
  }

  async _withSession(work, options = {}) {
    const binary = await this.getBinary(Boolean(options.forceBinary));
    const session = this._newSession(binary);
    try {
      await session.connect(options.connectTimeoutMs || 15_000);
      return await work(session, binary);
    } finally {
      await session.close();
    }
  }

  async readQuota() {
    const binary = await this.getBinary();
    const quota = await this._readQuotaAuto(binary);
    return { quota, binary };
  }

  /**
   * Ask the Codex CLI to put the follow-up turn into the shared native queue.
   * We deliberately do not pass --resume: a loaded thread is owned by the
   * desktop app-server, and the desktop is the process that should drain it.
   */
  async queueNative({ threadId, prompt }) {
    const binary = await this.getBinary();
    const result = await runCommand(
      binary.path,
      ['queue', '--thread', threadId, '--message', prompt],
      { timeoutMs: 60_000 },
    );
    const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    if (result.code !== 0) {
      throw new Error(
        `codex queue 失败：${(result.error || result.stderr || result.stdout || '未知错误').trim().slice(0, 400)}`,
      );
    }
    const match = /Queued message\s+([0-9a-f-]+)\s+for thread/i.exec(output);
    if (!match) {
      throw new Error(`codex queue 未返回队列项 ID：${output.slice(0, 300)}`);
    }
    return { queuedSubmissionId: match[1], output };
  }

  async deleteQueued(threadId, queuedSubmissionId) {
    return this._withSession(async (session) => {
      const result = await session.request('thread/queue/delete', {
        threadId,
        queuedSubmissionId,
      }, { timeoutMs: 20_000 });
      return Boolean(result && result.deleted);
    });
  }

  async _quotaFromSession(session) {
    const raw = await session.request('account/rateLimits/read', {}, { timeoutMs: 20_000 });
    const quota = normalizeQuota(raw);
    if (!quota) throw new Error('额度响应为空');
    return quota;
  }

  async _readQuotaOnce(binary, mode) {
    const session = this._newSession(binary, mode);
    try {
      await session.connect();
      return await this._quotaFromSession(session);
    } finally {
      await session.close();
    }
  }

  async _readQuotaAuto(binary) {
    let lastError = null;
    for (const mode of this._quotaModes()) {
      try {
        const quota = await this._readQuotaOnce(binary, mode);
        if (this.detectedNetwork !== mode) {
          this.detectedNetwork = mode;
          this.logger && this.logger.info('额度接口使用网络模式', mode);
        }
        return quota;
      } catch (error) {
        lastError = error;
        this.logger && this.logger.warn(`额度接口网络模式 ${mode} 失败`, error.message);
      }
    }
    throw lastError || new Error('无法读取额度');
  }

  async _listThreads(session, limit) {
    const attempts = [
      { limit, currentAccountOnly: true, sortKey: 'updated_at', archived: false },
      { limit, currentAccountOnly: true, archived: false },
      { limit },
    ];
    let lastError;
    for (const params of attempts) {
      try {
        const result = await session.request('thread/list', params, { timeoutMs: 30_000 });
        if (result && Array.isArray(result.data)) return result;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error('thread/list 调用失败');
  }

  async _readThread(session, threadId, includeTurns = false) {
    try {
      const result = await session.request('thread/read', {
        threadId,
        includeTurns: Boolean(includeTurns),
      }, { timeoutMs: 20_000 });
      return result && result.thread ? result.thread : null;
    } catch (error) {
      this.logger && this.logger.debug('thread/read 失败', threadId, error.message);
      return null;
    }
  }

  async _latestTurn(session, threadId) {
    const attempts = [
      { threadId, limit: 2, itemsView: 'notLoaded' },
      { threadId, limit: 2, itemsView: 'summary' },
      { threadId, limit: 2 },
    ];
    let lastError;
    for (const params of attempts) {
      try {
        const result = await session.request('thread/turns/list', params, { timeoutMs: 20_000 });
        const turns = result && Array.isArray(result.data) ? result.data : [];
        return turns.length > 0 ? turns[0] : null;
      } catch (error) {
        lastError = error;
      }
    }
    this.logger && this.logger.debug('thread/turns/list 失败，尝试 thread/read', threadId, lastError && lastError.message);
    const thread = await this._readThread(session, threadId, true);
    return latestTurnFromThread(thread);
  }

  async _goal(session, threadId) {
    try {
      const result = await session.request('thread/goal/get', { threadId }, { timeoutMs: 15_000 });
      return result && result.goal ? result.goal : null;
    } catch (error) {
      this.logger && this.logger.debug('thread/goal/get 失败', threadId, error.message);
      return null;
    }
  }

  _view(thread, latestTurn, goal) {
    const info = deriveThreadState(thread, latestTurn, goal);
    return {
      id: thread.id,
      title: threadTitle(thread),
      name: thread.name || null,
      preview: thread.preview || '',
      cwd: thread.cwd || '',
      project: projectName(thread.cwd),
      updatedAt: thread.updatedAt ?? null,
      createdAt: thread.createdAt ?? null,
      model: thread.model || null,
      source: typeof thread.source === 'string' ? thread.source : null,
      parentThreadId: thread.parentThreadId || null,
      threadStatus: thread.status || null,
      latestTurn: info.latestTurn,
      goal: info.goal,
      state: info.state,
      quotaLimited: info.quotaLimited,
      resumable: info.resumable,
      isActive: info.isActive,
      activeFlags: info.activeFlags,
      error: info.error,
    };
  }

  async scanThreads(options = {}) {
    const limit = Number.isFinite(options.limit) ? options.limit : 40;
    const extraThreadIds = Array.from(new Set((options.extraThreadIds || []).filter(Boolean)));
    const queueThreadIds = Array.from(new Set((options.queueThreadIds || []).filter(Boolean)));
    return this._withSession(async (session, binary) => {
      const scannedAt = Date.now();
      let quota = null;
      let quotaError = null;
      try {
        quota = await this._quotaFromSession(session);
      } catch (error) {
        try {
          quota = await this._readQuotaAuto(binary);
        } catch (fallbackError) {
          quotaError = fallbackError.message || error.message;
        }
      }

      const list = await this._listThreads(session, limit);
      const allThreads = Array.isArray(list.data) ? list.data : [];
      const mainThreads = dedupeThreadsById(
        allThreads.filter((thread) => !isSubagentThread(thread)),
      );
      const byId = new Map(mainThreads.map((thread) => [thread.id, thread]));

      for (const threadId of extraThreadIds) {
        if (byId.has(threadId)) continue;
        const thread = await this._readThread(session, threadId);
        if (!thread || isSubagentThread(thread)) continue;
        byId.set(threadId, thread);
        mainThreads.push(thread);
      }

      const views = await mapLimit(mainThreads, 4, async (thread) => {
        const latestTurn = await this._latestTurn(session, thread.id);
        const goal = await this._goal(session, thread.id);
        return this._view(thread, latestTurn, goal);
      });

      const threads = dedupeThreadsById(
        views.filter((view) => view && !view.__error),
      )
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

      if (queueThreadIds.length > 0) {
        const byThread = new Map(threads.map((thread) => [thread.id, thread]));
        for (const threadId of queueThreadIds) {
          const thread = byThread.get(threadId);
          if (!thread) continue;
          try {
            const result = await session.request('thread/queue/list', { threadId }, { timeoutMs: 15_000 });
            const items = Array.isArray(result && result.data) ? result.data : [];
            thread.queued = items
              .map((item) => ({
                id: item.id || item.queuedSubmissionId || item.submissionId || null,
                clientUserMessageId: item.clientUserMessageId || item.client_user_message_id || null,
              }))
              .filter((item) => item.id);
          } catch (error) {
            thread.queued = null;
            this.logger && this.logger.debug('thread/queue/list 失败', threadId, error.message);
          }
        }
      }

      return {
        quota,
        quotaError,
        threads,
        scannedAt,
        binary: {
          path: binary.path,
          version: binary.version,
          source: binary.source,
        },
        capabilities: this.locator.capabilities || null,
      };
    });
  }

  async getThreadDetail(threadId) {
    return this._withSession(async (session) => {
      const thread = await this._readThread(session, threadId);
      if (!thread) return null;
      const latestTurn = await this._latestTurn(session, threadId);
      const goal = await this._goal(session, threadId);
      return this._view(thread, latestTurn, goal);
    });
  }

  async _setGoalActive(session, threadId) {
    const attempts = [
      { threadId, status: 'active', origin: 'automatic' },
      { threadId, status: 'active' },
    ];
    let lastError;
    for (const params of attempts) {
      try {
        const result = await session.request('thread/goal/set', params, { timeoutMs: 20_000 });
        return result && result.goal ? result.goal : null;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error('thread/goal/set 调用失败');
  }

  async startResume(options) {
    const {
      threadId,
      prompt,
      forceApprovalNever = false,
      reactivateGoal = true,
      onEvent = () => {},
      onServerRequest = null,
    } = options;
    const binary = await this.getBinary();
    const session = this._newSession(binary, this._networkMode());
    await session.connect();

    let settled = false;
    let targetTurnId = null;
    let lastTurn = null;
    let goal = null;
    let goalActive = false;
    let goalWasReactivated = false;
    let approvalPolicy = null;
    let goalTimer = null;
    let resolveDone;
    let rejectDone;
    const done = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    done.catch(() => {});

    const clearGoalTimer = () => {
      if (goalTimer) {
        clearTimeout(goalTimer);
        goalTimer = null;
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearGoalTimer();
      session.removeListener('notification', onNotification);
      resolveDone(result);
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearGoalTimer();
      session.removeListener('notification', onNotification);
      rejectDone(error);
    };

    const scheduleGoalCheck = (delayMs) => {
      clearGoalTimer();
      goalTimer = setTimeout(async () => {
        goalTimer = null;
        if (settled) return;
        try {
          const result = await session.request('thread/goal/get', { threadId }, { timeoutMs: 20_000 });
          goal = result && result.goal ? result.goal : null;
          goalActive = Boolean(goal && goal.status === 'active');
          onEvent({ type: 'goal', goal });
          if (goal && goal.status === 'usageLimited') {
            finish({
              outcome: 'quota',
              turn: lastTurn,
              goal,
              goalWasReactivated,
              reason: 'goal-usage-limited',
            });
          } else if (goalActive) {
            scheduleGoalCheck(15_000);
          } else {
            const outcome = goal && goal.status === 'budgetLimited'
              ? 'budget'
              : goal && (goal.status === 'paused' || goal.status === 'blocked')
                ? 'goal-stopped'
                : 'completed';
            finish({ outcome, turn: lastTurn, goal, goalWasReactivated });
          }
        } catch {
          if (!settled) scheduleGoalCheck(30_000);
        }
      }, delayMs);
    };

    const handleTurnCompleted = (turn) => {
      const info = errorInfo(turn.error);
      if (isUsageLimitError(turn.error) || info === 'usageLimitExceeded') {
        finish({ outcome: 'quota', turn, goal, goalWasReactivated });
        return;
      }
      if (turn.status === 'failed' || turn.error) {
        finish({ outcome: 'failed', turn, goal, goalWasReactivated });
        return;
      }
      if (turn.status === 'interrupted') {
        finish({ outcome: 'interrupted', turn, goal, goalWasReactivated });
        return;
      }
      if (turn.status === 'completed') {
        if (goal) {
          scheduleGoalCheck(0);
        } else {
          finish({ outcome: 'completed', turn, goal, goalWasReactivated });
        }
      }
    };

    function onNotification(method, params) {
      if (!params || params.threadId !== threadId) return;
      if (method === 'turn/started') {
        if (params.turn && params.turn.id) targetTurnId = params.turn.id;
        onEvent({ type: 'turn-started', turn: params.turn });
      } else if (method === 'turn/completed') {
        const turn = params.turn;
        if (!turn) return;
        targetTurnId = turn.id || targetTurnId;
        lastTurn = turn;
        onEvent({ type: 'turn-completed', turn });
        handleTurnCompleted(turn);
      } else if (method === 'thread/goal/updated') {
        goal = params.goal || goal;
        goalActive = Boolean(goal && goal.status === 'active');
        onEvent({ type: 'goal', goal });
      } else if (method === 'error') {
        onEvent({ type: 'turn-error', error: params.error, willRetry: params.willRetry });
      }
    }

    session.on('notification', onNotification);
    session.once('closed', () => {
      if (!settled) {
        fail(new Error('app-server 意外退出，续跑会话中断'));
      }
    });

    session.onServerRequest = async (message) => {
      this.logger && this.logger.warn('续跑会话收到服务端请求', message.method);
      onEvent({ type: 'server-request', method: message.method, params: message.params });
      if (typeof onServerRequest === 'function') {
        return onServerRequest(message);
      }
      return {
        error: {
          code: -32601,
          message: `codex-tt 不支持 ${message.method}`,
        },
      };
    };

    try {
      const resumeResult = await session.request('thread/resume', {
        threadId,
        excludeTurns: true,
        ...(forceApprovalNever ? { approvalPolicy: 'never' } : {}),
      }, { timeoutMs: 45_000 });
      approvalPolicy = resumeResult ? resumeResult.approvalPolicy ?? null : null;

      if (reactivateGoal) {
        try {
          const goalResult = await session.request('thread/goal/get', { threadId }, { timeoutMs: 15_000 });
          goal = goalResult && goalResult.goal ? goalResult.goal : null;
          goalActive = Boolean(goal && goal.status === 'active');
        } catch (error) {
          this.logger && this.logger.debug('读取 Goal 失败', threadId, error.message);
        }
      }

      const turnResult = await session.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: prompt }],
        clientUserMessageId: crypto.randomUUID(),
        ...(forceApprovalNever ? { approvalPolicy: 'never' } : {}),
      }, { timeoutMs: 45_000 });
      if (turnResult && turnResult.turn && turnResult.turn.id) {
        targetTurnId = turnResult.turn.id;
      }

      // Activate a usage-limited goal only after the turn has actually started.
      // If turn/start itself fails, the goal remains usage-limited and the
      // supervisor can safely retry after the next quota reset.
      if (reactivateGoal && goal && goal.status === 'usageLimited') {
        try {
          const updated = await this._setGoalActive(session, threadId);
          if (updated) goal = updated;
          goalWasReactivated = true;
        } catch (error) {
          this.logger && this.logger.warn('Goal 重新激活失败', threadId, error.message);
        }
        goalActive = Boolean(goal && goal.status === 'active');
      }

      onEvent({
        type: 'resume-started',
        approvalPolicy,
        goal,
        goalWasReactivated,
      });
    } catch (error) {
      if (isUsageLimitError(error) || /usage\s*limit/i.test(error.message || '')) {
        error.usageLimit = true;
      }
      if (isActiveWriterError(error)) {
        error.activeWriter = true;
      }
      fail(error);
      await session.close();
      // Re-throw here so callers can surface setup failures immediately.
      throw error;
    }

    return {
      threadId,
      session,
      approvalPolicy,
      get turnId() { return targetTurnId; },
      done,
      stop: async () => {
        if (!settled) {
          if (targetTurnId) {
            try {
              await session.request('turn/interrupt', { threadId, turnId: targetTurnId }, { timeoutMs: 10_000 });
            } catch (error) {
              this.logger && this.logger.warn('turn/interrupt 失败', threadId, error.message);
            }
          }
          finish({ outcome: 'stopped', turn: lastTurn, goal, goalWasReactivated });
        }
        await session.close();
      },
      close: async () => {
        finish({ outcome: 'closed', turn: lastTurn, goal, goalWasReactivated });
        await session.close();
      },
    };
  }
}

module.exports = { CodexAdapter, mapLimit, projectName };
