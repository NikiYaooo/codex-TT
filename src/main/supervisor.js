'use strict';

const { quotaGate, errorInfo } = require('../shared/rate-limits');
const { isActiveWriterError } = require('../shared/codex-errors');
const { dedupeThreadsById } = require('../shared/thread-state');

function shortText(value, max = 120) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

class Supervisor {
  constructor({ adapter, store, logger, notify, onChange }) {
    this.adapter = adapter;
    this.store = store;
    this.logger = logger;
    this.notify = typeof notify === 'function' ? notify : () => {};
    this.onChange = typeof onChange === 'function' ? onChange : () => {};
    this.scan = null;
    this.scanError = null;
    this.refreshing = null;
    this.pendingRefresh = false;
    this.active = new Map();
    this.starting = new Set();
    this.cancelledStarts = new Set();
    this.timer = null;
    this.startTimer = null;
    this.lastStartAt = 0;
    this.stopped = false;
    this.started = false;
  }

  get settings() {
    return this.store.settings;
  }

  async start() {
    this.stopped = false;
    this.started = true;
    this._recoverArms();
    await this.refresh('startup');
  }

  _recoverArms() {
    let changed = false;
    for (const arm of Object.values(this.store.arms())) {
      if (arm.status === 'running' || arm.status === 'resuming') {
        arm.status = 'waiting';
        arm.lastError = '上次运行被中断，等待重新检查';
        arm.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) this.store.save();
  }

  get gate() {
    return quotaGate(this.scan && this.scan.quota, {
      allowCredits: this.settings.allowCredits,
      now: Date.now(),
    });
  }

  async refresh(reason = 'manual') {
    if (this.stopped) return;
    if (this.refreshing) {
      this.pendingRefresh = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      try {
        const arms = this.store.arms();
        const scan = await this.adapter.scanThreads({
          extraThreadIds: Object.keys(arms),
          queueThreadIds: Object.values(arms)
            .filter((arm) => arm.nativeQueue)
            .map((arm) => arm.threadId),
        });
        this.scan = scan;
        this.scanError = null;
        this.logger && this.logger.debug(`扫描完成（${reason}）`, {
          threads: scan.threads.length,
          quotaError: scan.quotaError || null,
        });
      } catch (error) {
        this.scanError = error.message || String(error);
        this.logger && this.logger.error('扫描失败', this.scanError);
      }
      await this._evaluate();
      this.onChange();
      this._scheduleNext();
    })().finally(() => {
      this.refreshing = null;
      if (this.pendingRefresh && !this.stopped) {
        this.pendingRefresh = false;
        setImmediate(() => this.refresh('queued'));
      }
    });
    return this.refreshing;
  }

  async settingsChanged() {
    if (this.stopped) return;
    if (!this.settings.autoResume) {
      await this._withdrawNativeQueues();
    }
    await this._evaluate();
    this.onChange();
    this._scheduleNext();
  }

  async _withdrawNativeQueues() {
    let changed = false;
    for (const arm of Object.values(this.store.arms())) {
      if (!arm.nativeQueue) continue;
      try {
        const deleted = await this.adapter.deleteQueued(arm.threadId, arm.nativeQueue.id);
        if (deleted) {
          this._applyPatch(arm, {
            status: 'paused',
            nativeQueue: null,
            nativeTurnId: null,
            lastError: '自动续跑已关闭，已撤回 Codex 队列项',
            nextCheckAt: null,
          });
          changed = true;
          this.logger && this.logger.info('已撤回 Codex 队列项', {
            threadId: arm.threadId,
            reason: 'auto-resume-off',
          });
        } else {
          this.logger && this.logger.warn('关闭自动续跑时未能撤回 Codex 队列项', { threadId: arm.threadId });
        }
      } catch (error) {
        this.logger && this.logger.warn('关闭自动续跑时撤回 Codex 队列项失败', {
          threadId: arm.threadId,
          error: shortText(error.message || String(error), 160),
        });
      }
    }
    if (changed) this.store.save();
  }

  _scheduleNext() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped) return;

    const settings = this.settings;
    let delay = Object.keys(this.store.arms()).length > 0 || this.active.size > 0 || this.starting.size > 0
      ? settings.pollMs
      : settings.idlePollMs;

    const gate = this.gate;
    if (!gate.ready && Number.isFinite(gate.nextCheckAt)) {
      const gateDelay = Math.max(1_000, gate.nextCheckAt - Date.now() + 500);
      delay = Math.min(delay, gateDelay);
    }
    if (this.scanError) delay = Math.min(delay, 30_000);

    const armChecks = Object.values(this.store.arms())
      .map((arm) => arm.nextCheckAt)
      .filter(Number.isFinite);
    if (armChecks.length > 0) {
      delay = Math.min(delay, Math.max(1_000, Math.min(...armChecks) - Date.now() + 500));
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh('timer');
    }, Math.max(1_000, delay));
  }

  _kickStartTimer(delay) {
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      this._evaluate();
      this.onChange();
      this._scheduleNext();
    }, Math.max(250, delay));
  }

  _applyPatch(arm, patch) {
    let changed = false;
    for (const [key, value] of Object.entries(patch)) {
      if (arm[key] !== value) {
        arm[key] = value;
        changed = true;
      }
    }
    if (changed) arm.updatedAt = Date.now();
    return changed;
  }

  _notifyOnce(arm, key, title, body) {
    if (arm[key]) return;
    arm[key] = true;
    this.notify(title, body);
  }

  _armRejectReason(view) {
    if (!view) return '对话不存在';
    if (view.isActive) return '对话正在运行';
    if (view.state === 'completed') return '对话已完成';
    if (view.state === 'empty') return '对话还没有任务';
    if (view.goal && view.goal.status && view.goal.status !== 'usageLimited') {
      return `Goal 状态为 ${view.goal.status}，请在 Codex 中处理`;
    }
    return null;
  }

  _planNativeArm(arm, view, now) {
    const latest = view.latestTurn || null;
    const queued = Array.isArray(view.queued) ? view.queued : null;

    if (arm.nativeTurnId) {
      if (!latest) {
        return {
          patch: {
            status: 'native-running',
            lastError: '等待 Codex 回合状态',
            nextCheckAt: now + 5_000,
          },
        };
      }
      if (latest.id !== arm.nativeTurnId) {
        return {
          remove: true,
          notifyCustom: {
            title: '自动续跑跟踪结束',
            body: `“${arm.title || arm.threadId}” 已进入新的回合，停止跟踪。`,
          },
        };
      }
      if (view.isActive || (latest && latest.status === 'inProgress')) {
        return {
          patch: {
            status: 'native-running',
            lastError: 'Codex 客户端正在执行续跑',
            nextCheckAt: null,
          },
        };
      }
      if (view.state === 'completed') {
        return { remove: true, notifyCompleted: true };
      }
      if (view.state === 'failed_quota' || view.state === 'goallimit') {
        return {
          patch: {
            status: 'waiting',
            nativeTurnId: null,
            lastError: '额度恢复后自动重试',
            nextCheckAt: null,
          },
        };
      }
      if (view.state === 'failed') {
        return {
          patch: {
            status: 'error',
            nativeTurnId: null,
            lastError: shortText((view.error && view.error.message) || 'Codex 接手续跑失败', 180),
            nextCheckAt: null,
          },
          notifyError: true,
          notifyTitle: 'Codex 接手续跑失败',
        };
      }
      if (view.state === 'interrupted') {
        return {
          patch: {
            status: 'error',
            nativeTurnId: null,
            lastError: 'Codex 接手续跑后回合被中断（可能已在 Codex 中停止）',
            nextCheckAt: null,
          },
          notifyError: true,
          notifyTitle: 'Codex 续跑被中断',
        };
      }
      return {
        patch: {
          status: 'native-running',
          lastError: 'Codex 客户端正在执行续跑',
          nextCheckAt: null,
        },
      };
    }

    if (arm.nativeQueue) {
      const queuedSubmission = arm.nativeQueue;
      const stillQueued = queued
        ? queued.some((item) => item.id === queuedSubmission.id)
        : null;

      if (latest && latest.id !== queuedSubmission.previousTurnId) {
        if (stillQueued === true) {
          return {
            remove: true,
            queueDeleteId: queuedSubmission.id,
            notifyCustom: {
              title: '检测到新回合',
              body: `“${arm.title || arm.threadId}” 已开始新回合，已撤销重复的自动续跑队列项。`,
            },
          };
        }
        if (view.isActive || latest.status === 'inProgress') {
          return {
            patch: {
              nativeQueue: null,
              nativeTurnId: latest.id,
              status: 'native-running',
              lastError: 'Codex 客户端正在执行续跑',
              nextCheckAt: null,
            },
          };
        }
        if (view.state === 'completed') {
          return { remove: true, notifyCompleted: true };
        }
        if (view.state === 'failed_quota' || view.state === 'goallimit') {
          return {
            patch: {
              nativeQueue: null,
              nativeTurnId: null,
              status: 'waiting',
              lastError: '额度恢复后自动重试',
              nextCheckAt: null,
            },
          };
        }
        if (view.state === 'failed') {
          return {
            patch: {
              nativeQueue: null,
              nativeTurnId: null,
              status: 'error',
              lastError: shortText((view.error && view.error.message) || 'Codex 接手续跑失败', 180),
              nextCheckAt: null,
            },
            notifyError: true,
            notifyTitle: 'Codex 接手续跑失败',
          };
        }
        if (view.state === 'interrupted') {
          return {
            patch: {
              nativeQueue: null,
              nativeTurnId: null,
              status: 'error',
              lastError: 'Codex 接手续跑后回合被中断（可能已在 Codex 中停止）',
              nextCheckAt: null,
            },
            notifyError: true,
            notifyTitle: 'Codex 续跑被中断',
          };
        }
        return {
          patch: {
            nativeQueue: null,
            nativeTurnId: latest.id,
            status: 'native-running',
            lastError: 'Codex 客户端正在执行续跑',
            nextCheckAt: null,
          },
        };
      }

      const age = Math.max(0, now - (queuedSubmission.queuedAt || now));
      if (stillQueued === false) {
        if (age > 120_000) {
          return {
            patch: {
              nativeQueue: null,
              status: 'error',
              lastError: 'Codex 已取走队列项，但没有开始续跑回合',
              nextCheckAt: null,
            },
            notifyError: true,
            notifyTitle: 'Codex 未开始续跑回合',
          };
        }
        return {
          patch: {
            status: 'native-queued',
            lastError: 'Codex 已接管队列，等待新回合出现',
            nextCheckAt: now + (age < 30_000 ? 5_000 : 15_000),
          },
        };
      }
      return {
        patch: {
          status: 'native-queued',
          lastError: '已加入 Codex 原生队列，等待 Codex 执行',
          nextCheckAt: now + (age < 30_000 ? 5_000 : age < 120_000 ? 15_000 : 60_000),
        },
      };
    }

    return null;
  }

  _planArm(arm, view, gate, now) {
    const settings = this.settings;
    const patch = {
      canStart: false,
      nextCheckAt: null,
    };

    if (!view) {
      patch.status = 'not-found';
      patch.lastError = '当前账号下找不到该对话';
      return { patch };
    }
    patch.title = view.title;
    patch.project = view.project;
    patch.cwd = view.cwd;
    patch.goalStatus = view.goal ? view.goal.status : null;
    if (view.latestTurn && view.latestTurn.id) patch.targetTurnId = view.latestTurn.id;

    const nativePlan = this._planNativeArm(arm, view, now);
    if (nativePlan) {
      if (nativePlan.patch) nativePlan.patch = { ...patch, ...nativePlan.patch };
      return nativePlan;
    }

    if (view.goal && view.goal.status && view.goal.status !== 'usageLimited') {
      if (view.goal.status === 'active') {
        patch.status = 'busy';
        patch.lastError = 'Codex Goal 正在运行，暂不重复续跑';
        return { patch };
      }
      patch.status = 'error';
      patch.lastError = `Goal 状态为 ${view.goal.status}，需在 Codex 中处理`;
      return { patch, notifyError: true };
    }

    if (view.isActive) {
      patch.status = 'busy';
      patch.lastError = 'Codex 正在运行该对话';
      return { patch };
    }

    if (view.state === 'completed' || view.state === 'empty') {
      return {
        remove: true,
        notifyCompleted: view.state === 'completed',
      };
    }

    if (arm.status === 'occupied') {
      if (!settings.autoResume) {
        patch.status = 'paused';
        patch.lastError = '自动续跑总开关已关闭';
        return { patch };
      }
      if (arm.nextCheckAt && arm.nextCheckAt > now) {
        patch.status = 'occupied';
        patch.lastError = arm.lastError || 'Codex 客户端正在使用此对话，稍后自动重试';
        patch.nextCheckAt = arm.nextCheckAt;
        return { patch };
      }
    }

    if (arm.status === 'error') {
      return { patch: {} };
    }

    if (!settings.autoResume) {
      patch.status = 'paused';
      patch.lastError = '自动续跑总开关已关闭';
      return { patch };
    }

    if (arm.attempts >= settings.maxAttempts) {
      patch.status = 'error';
      patch.lastError = `已达到最大尝试次数（${settings.maxAttempts}）`;
      return { patch, notifyError: true };
    }

    if (!["failed_quota", "goallimit", "failed", "interrupted"].includes(view.state)) {
      patch.status = 'waiting';
      patch.lastError = '等待对话进入可续跑状态';
      return { patch };
    }

    if (!gate.ready) {
      if (gate.status === 'blocked') {
        patch.status = 'error';
        patch.lastError = gate.message;
        return { patch, notifyError: true };
      }
      patch.status = 'waiting';
      patch.lastError = gate.message;
      patch.nextCheckAt = gate.nextCheckAt;
      return { patch };
    }

    patch.status = 'queued';
    patch.lastError = '';
    patch.nextCheckAt = now;
    return { patch, start: true };
  }

  async _evaluate() {
    if (this.stopped) return;
    const now = Date.now();
    const gate = this.gate;
    const views = new Map();
    if (this.scan) {
      for (const view of this.scan.threads) views.set(view.id, view);
    }

    const arms = Object.values(this.store.arms());
    const starts = [];
    let mutated = false;

    for (const arm of arms) {
      if (this.active.has(arm.threadId) || this.starting.has(arm.threadId)) {
        if (arm.status !== 'running' && arm.status !== 'resuming') {
          arm.status = this.starting.has(arm.threadId) ? 'resuming' : 'running';
          arm.updatedAt = now;
          mutated = true;
        }
        continue;
      }
      if (arm.status === 'running' || arm.status === 'resuming') {
        // A start/finish transition is in flight. Do not treat it as stale.
        continue;
      }

      const view = views.get(arm.threadId) || null;
      const plan = this._planArm(arm, view, gate, now);

      if (plan.remove) {
        if (plan.queueDeleteId) {
          let deleted = false;
          let deleteError = '';
          try {
            deleted = await this.adapter.deleteQueued(arm.threadId, plan.queueDeleteId);
          } catch (error) {
            deleteError = error.message || String(error);
          }
          if (!deleted) {
            const reason = deleteError
              ? `撤回重复的 Codex 队列项失败：${shortText(deleteError, 160)}`
              : '撤回重复的 Codex 队列项失败，Codex 可能已经取走该消息';
            this._applyPatch(arm, {
              status: 'native-queued',
              lastError: reason,
              nextCheckAt: Date.now() + 15_000,
            });
            this.store.save();
            mutated = true;
            continue;
          }
        }
        this.store.removeArm(arm.threadId);
        mutated = true;
        if (plan.notifyCustom) {
          this.notify(plan.notifyCustom.title, plan.notifyCustom.body);
        } else if (plan.notifyCompleted && arm.attempts > 0) {
          this.notify('对话已完成', `“${arm.title || arm.threadId}” 已完成。`);
        }
        continue;
      }

      if (plan.patch) {
        if (this._applyPatch(arm, plan.patch)) mutated = true;
      }
      if (plan.notifyError) {
        const before = arm.errorNotified;
        this._notifyOnce(
          arm,
          'errorNotified',
          plan.notifyTitle || '自动续跑停止',
          arm.lastError || '需要人工处理',
        );
        if (arm.errorNotified !== before) mutated = true;
      } else if (arm.errorNotified) {
        arm.errorNotified = false;
        mutated = true;
      }
      if (plan.start) starts.push(arm);
    }

    if (mutated) this.store.save();
    await this._startEligible(starts);
    this.onChange();
  }

  async _startEligible(starts) {
    if (this.stopped || !starts.length) return;
    if (!this.settings.autoResume) return;
    starts.sort((a, b) => (a.armedAt || 0) - (b.armedAt || 0));

    for (const arm of starts) {
      if (this.stopped) return;
      if (this.active.has(arm.threadId) || this.starting.has(arm.threadId)) continue;
      const nativeBusy = Object.values(this.store.arms())
        .filter((item) => item.status === 'native-queued' || item.status === 'native-running')
        .length;
      if (this.active.size + this.starting.size + nativeBusy >= this.settings.maxConcurrent) break;
      const staggerWait = this.settings.staggerMs - (Date.now() - this.lastStartAt);
      if (this.lastStartAt > 0 && staggerWait > 0) {
        this._kickStartTimer(staggerWait);
        break;
      }
      const gate = this.gate;
      if (!gate.ready) break;
      await this._startOne(arm);
    }
  }

  async _startOne(arm) {
    if (this.starting.has(arm.threadId)) return;
    this.starting.add(arm.threadId);
    this.lastStartAt = Date.now();
    arm.status = 'resuming';
    arm.attempts = (arm.attempts || 0) + 1;
    arm.lastAttemptAt = Date.now();
    arm.nextCheckAt = null;
    arm.errorNotified = false;
    arm.lastError = '';
    arm.updatedAt = Date.now();
    this.store.save();
    this.onChange();
    this.logger && this.logger.info('开始续跑', { threadId: arm.threadId, attempt: arm.attempts });

    const prompt = this.settings.prompt;
    let run;
    try {
      run = await this.adapter.startResume({
        threadId: arm.threadId,
        prompt,
        forceApprovalNever: this.settings.forceApprovalNever,
        reactivateGoal: true,
        onEvent: (event) => this._onResumeEvent(arm.threadId, event),
      });
    } catch (error) {
      this.starting.delete(arm.threadId);
      if (this.cancelledStarts.has(arm.threadId) || this.stopped) {
        this.cancelledStarts.delete(arm.threadId);
        this.store.removeArm(arm.threadId);
        this.onChange();
        return;
      }
      if (error.activeWriter || isActiveWriterError(error)) {
        if (!this.settings.autoResume) {
          this._applyPatch(arm, {
            status: 'paused',
            lastError: '自动续跑总开关已关闭',
            nextCheckAt: null,
          });
        } else {
          await this._queueNativeFallback(arm, prompt);
        }
        return;
      }
      const message = shortText(error.message || String(error), 200);
      if (error.usageLimit) {
        this._applyPatch(arm, {
          status: 'waiting',
          lastError: '额度仍然不可用',
          nextCheckAt: this.gate.nextCheckAt,
        });
      } else if (/in use|locked|already running|running/i.test(message)) {
        this._applyPatch(arm, {
          status: 'busy',
          lastError: '对话正被 Codex 使用，稍后再试',
          attempts: Math.max(0, arm.attempts - 1),
        });
      } else {
        this._applyPatch(arm, { status: 'error', lastError: message });
        this._notifyOnce(arm, 'errorNotified', '续跑启动失败', `${arm.title || arm.threadId}：${message}`);
      }
      this.store.save();
      this.logger && this.logger.error('续跑启动失败', arm.threadId, message);
      this.onChange();
      return;
    }

    this.starting.delete(arm.threadId);
    if (this.cancelledStarts.has(arm.threadId) || this.stopped) {
      this.cancelledStarts.delete(arm.threadId);
      try { await run.stop(); } catch {}
      this.store.removeArm(arm.threadId);
      this.onChange();
      return;
    }

    this.active.set(arm.threadId, { run, startedAt: Date.now() });
    this._applyPatch(arm, {
      status: 'running',
      lastError: '',
      nextCheckAt: null,
      occupiedNotified: false,
    });
    this.store.save();
    this.logger && this.logger.info('续跑已启动', { threadId: arm.threadId, turnId: run.turnId });
    this.onChange();

    run.done
      .then((result) => this._handleResumeDone(arm.threadId, result))
      .catch((error) => this._handleResumeFailed(arm.threadId, error));
  }

  async _queueNativeFallback(arm, prompt) {
    const now = Date.now();
    if (!this.settings.nativeQueueFallback) {
      this._applyPatch(arm, {
        status: 'occupied',
        lastError: 'Codex 客户端正在使用此对话，稍后自动重试',
        nextCheckAt: now + 30_000,
      });
      this._notifyOnce(
        arm,
        'occupiedNotified',
        'Codex 正在占用该对话',
        `“${arm.title || arm.threadId}” 稍后会自动重试。可在设置中开启原生队列回退。`,
      );
      this.store.save();
      this.logger && this.logger.info('Codex 占用对话，等待后重试', { threadId: arm.threadId });
      this.onChange();
      return;
    }

    try {
      const result = await this.adapter.queueNative({ threadId: arm.threadId, prompt });
      const queuedAt = Date.now();
      this._applyPatch(arm, {
        status: 'native-queued',
        nativeQueue: {
          id: result.queuedSubmissionId,
          prompt,
          queuedAt,
          previousTurnId: arm.targetTurnId || null,
        },
        nativeTurnId: null,
        lastError: '已交给 Codex 原生队列，等待 Codex 执行',
        nextCheckAt: queuedAt + 5_000,
        errorNotified: false,
        occupiedNotified: false,
      });
      this.store.save();
      this.logger && this.logger.info('已交给 Codex 原生队列', {
        threadId: arm.threadId,
        queuedSubmissionId: result.queuedSubmissionId,
      });
      this.notify(
        '已交给 Codex 续跑',
        `“${arm.title || arm.threadId}” 正在由 Codex 客户端接管。`,
      );
      this.onChange();
    } catch (error) {
      const message = shortText(error.message || String(error), 180);
      this._applyPatch(arm, {
        status: 'occupied',
        lastError: `Codex 客户端占用此对话，自动排队失败：${message}`,
        nextCheckAt: Date.now() + 30_000,
      });
      this._notifyOnce(
        arm,
        'occupiedNotified',
        'Codex 正在占用该对话',
        `“${arm.title || arm.threadId}” 自动排队失败，稍后会重试。`,
      );
      this.store.save();
      this.logger && this.logger.warn('Codex 原生队列回退失败', {
        threadId: arm.threadId,
        error: message,
      });
      this.onChange();
    }
  }

  _onResumeEvent(threadId, event) {
    if (this.stopped) return;
    const arm = this.store.arms()[threadId];
    if (!arm) return;
    if (event.type === 'turn-started' && event.turn && event.turn.id) {
      if (arm.targetTurnId !== event.turn.id) {
        arm.targetTurnId = event.turn.id;
        arm.updatedAt = Date.now();
        this.store.save();
      }
    }
    if (event.type === 'server-request') {
      this.logger && this.logger.warn('续跑需要人工处理的请求', event.method);
    }
    this.onChange();
  }

  _describeTurnError(turn) {
    if (!turn || !turn.error) return '';
    const info = errorInfo(turn.error);
    return shortText(turn.error.message || info || '续跑失败', 180);
  }

  async _handleResumeDone(threadId, result) {
    const activeEntry = this.active.get(threadId);
    this.active.delete(threadId);
    if (activeEntry && activeEntry.run) {
      try { await activeEntry.run.close(); } catch {}
    }
    if (this.stopped) return;

    const arm = this.store.arms()[threadId];
    if (!arm) {
      this.onChange();
      return;
    }
    let remove = false;
    let title = '续跑状态';
    let body = '';
    const outcome = result ? result.outcome : 'closed';
    if (outcome === 'completed') {
      remove = true;
      title = '续跑完成';
      body = `“${arm.title || threadId}” 已完成。`;
    } else if (outcome === 'budget') {
      remove = true;
      title = 'Goal 预算耗尽';
      body = `“${arm.title || threadId}” 的 Goal 已停止。`;
    } else if (outcome === 'goal-stopped') {
      remove = true;
      title = 'Goal 已停止';
      body = `“${arm.title || threadId}” 的 Goal 处于停止状态。`;
    } else if (outcome === 'quota') {
      this._applyPatch(arm, {
        status: 'waiting',
        targetTurnId: result.turn && result.turn.id ? result.turn.id : arm.targetTurnId,
        goalStatus: result.goal ? result.goal.status : arm.goalStatus,
        lastError: '额度恢复检查通过后再次遇到额度上限',
        nextCheckAt: this.gate.nextCheckAt,
      });
      title = '再次遇到额度上限';
      body = `“${arm.title || threadId}” 已重新进入等待队列。`;
    } else if (outcome === 'stopped') {
      remove = true;
      title = '已停止续跑';
      body = `“${arm.title || threadId}” 已停止。`;
    } else if (outcome === 'interrupted') {
      this._applyPatch(arm, {
        status: 'error',
        lastError: '续跑被中断',
      });
      title = '续跑被中断';
      body = `“${arm.title || threadId}” 的运行被中断。`;
    } else if (outcome === 'closed') {
      this._applyPatch(arm, { status: 'error', lastError: '续跑会话被关闭' });
      title = '续跑会话被关闭';
    } else {
      this._applyPatch(arm, {
        status: 'error',
        lastError: this._describeTurnError(result && result.turn) || '续跑失败',
      });
      title = '续跑失败';
      body = `“${arm.title || threadId}”：${arm.lastError}`;
    }

    if (remove) {
      this.store.removeArm(threadId);
    } else {
      this.store.save();
    }
    if (body) this.notify(title, body);
    this.logger && this.logger.info('续跑结束', { threadId, outcome });
    this.onChange();
    setImmediate(() => {
      if (this.stopped) return;
      this.refresh('resume-done');
    });
  }

  async _handleResumeFailed(threadId, error) {
    const activeEntry = this.active.get(threadId);
    this.active.delete(threadId);
    if (activeEntry && activeEntry.run) {
      try { await activeEntry.run.close(); } catch {}
    }
    if (this.stopped) return;
    const arm = this.store.arms()[threadId];
    if (arm) {
      this._applyPatch(arm, {
        status: 'error',
        lastError: shortText(error.message || String(error), 200),
      });
      this.store.save();
      this.notify('续跑中断', `“${arm.title || threadId}”：${arm.lastError}`);
    }
    this.onChange();
    setImmediate(() => {
      if (this.stopped) return;
      this.refresh('resume-failed');
    });
  }

  async armThread(threadId, armed) {
    if (armed) {
      if (this.store.arms()[threadId]) return { ok: true };
      let view = this.scan && this.scan.threads.find((item) => item.id === threadId);
      if (!view) {
        try { view = await this.adapter.getThreadDetail(threadId); } catch {}
      }
      const reason = this._armRejectReason(view);
      if (reason) return { ok: false, error: reason };
      const now = Date.now();
      this.store.setArm(threadId, {
        threadId,
        title: view.title,
        project: view.project,
        cwd: view.cwd,
        armedAt: now,
        updatedAt: now,
        targetTurnId: view.latestTurn ? view.latestTurn.id : null,
        goalStatus: view.goal ? view.goal.status : null,
        attempts: 0,
        status: 'queued',
        lastError: '',
        lastAttemptAt: null,
        nextCheckAt: null,
        errorNotified: false,
        occupiedNotified: false,
        nativeQueue: null,
        nativeTurnId: null,
      });
      this.logger && this.logger.info('已加入续跑队列', { threadId, title: view.title });
      await this._evaluate();
      this.onChange();
      this._scheduleNext();
      return { ok: true };
    }

    return this.stopThread(threadId);
  }

  async stopThread(threadId) {
    if (this.starting.has(threadId)) {
      this.cancelledStarts.add(threadId);
      this._scheduleNext();
      return { ok: true };
    }
    const entry = this.active.get(threadId);
    if (entry && entry.run) {
      try { await entry.run.stop(); } catch (error) {
        this.logger && this.logger.warn('停止续跑失败', threadId, error.message);
      }
      this.onChange();
      return { ok: true };
    }

    const arm = this.store.arms()[threadId];
    if (arm && arm.nativeQueue) {
      let deleted = false;
      let deleteError = '';
      try {
        deleted = await this.adapter.deleteQueued(threadId, arm.nativeQueue.id);
      } catch (error) {
        deleteError = error.message || String(error);
      }
      if (!deleted) {
        const message = deleteError
          ? `撤回 Codex 队列项失败：${shortText(deleteError, 160)}`
          : '未能撤回 Codex 队列项，Codex 可能已经取走这条消息';
        this._applyPatch(arm, {
          status: 'native-queued',
          lastError: message,
          nextCheckAt: Date.now() + 5_000,
        });
        this.store.save();
        this.logger && this.logger.warn('撤回 Codex 队列项失败', { threadId, error: message });
        this.onChange();
        this._scheduleNext();
        return { ok: false, error: message };
      }
      this.store.removeArm(threadId);
      this.logger && this.logger.info('已撤回 Codex 队列项', {
        threadId,
        queuedSubmissionId: arm.nativeQueue.id,
      });
      this.onChange();
      this._scheduleNext();
      return { ok: true };
    }

    if (arm && arm.status === 'native-running') {
      const error = '该回合由 Codex 客户端执行，请在 Codex 中停止';
      this.onChange();
      return { ok: false, error };
    }

    this.store.removeArm(threadId);
    this.logger && this.logger.info('已移出续跑队列', { threadId });
    this.onChange();
    this._scheduleNext();
    return { ok: true };
  }

  async resumeNow(threadId) {
    const arm = this.store.arms()[threadId];
    if (!arm) {
      return this.armThread(threadId, true);
    }
    if (this.starting.has(threadId)) {
      return { ok: false, error: '正在启动续跑，请稍候' };
    }
    if (this.active.has(threadId)) {
      return { ok: false, error: '续跑正在进行' };
    }
    if (arm.status === 'native-running') {
      return { ok: false, error: '该回合由 Codex 客户端执行，请在 Codex 中停止' };
    }
    if (arm.nativeQueue) {
      return { ok: false, error: '已交给 Codex 原生队列，等待执行', queued: true };
    }
    if (!this.settings.autoResume) {
      return { ok: false, error: '自动续跑已暂停，请先在设置中开启', paused: true };
    }
    const gate = this.gate;
    if (!gate.ready) {
      arm.status = 'waiting';
      arm.lastError = gate.message;
      arm.nextCheckAt = gate.nextCheckAt;
      arm.updatedAt = Date.now();
      this.store.save();
      this.onChange();
      return { ok: false, error: gate.message, queued: true };
    }
    arm.status = 'queued';
    arm.errorNotified = false;
    arm.occupiedNotified = false;
    arm.lastError = '';
    arm.updatedAt = Date.now();
    this.store.save();
    await this._evaluate();
    this.onChange();
    this._scheduleNext();
    return { ok: true };
  }

  _projectThread(view) {
    return {
      id: view.id,
      title: view.title,
      project: view.project,
      cwd: view.cwd,
      updatedAt: view.updatedAt,
      createdAt: view.createdAt,
      model: view.model,
      state: view.state,
      quotaLimited: view.quotaLimited,
      resumable: view.resumable,
      isActive: view.isActive,
      activeFlags: view.activeFlags,
      goal: view.goal ? {
        status: view.goal.status,
        objective: shortText(view.goal.objective, 200),
      } : null,
      error: view.error ? {
        message: shortText(view.error.message, 240),
        codexErrorInfo: view.error.codexErrorInfo,
      } : null,
      latestTurn: view.latestTurn ? {
        id: view.latestTurn.id,
        status: view.latestTurn.status,
        completedAt: view.latestTurn.completedAt,
      } : null,
    };
  }

  getViewState() {
    const arms = this.store.arms();
    const gate = this.gate;
    const threads = [];
    const seen = new Set();
    for (const view of dedupeThreadsById((this.scan && this.scan.threads) || [])) {
      seen.add(view.id);
      const projected = this._projectThread(view);
      const arm = arms[view.id];
      const rejectReason = arm ? null : this._armRejectReason(view);
      threads.push({
        ...projected,
        armed: Boolean(arm),
        arm: arm ? { ...arm } : null,
        canArm: !arm && !rejectReason,
        armReason: rejectReason || null,
      });
    }
    for (const arm of Object.values(arms)) {
      if (seen.has(arm.threadId)) continue;
      threads.push({
        id: arm.threadId,
        title: arm.title || '(对话信息不可用)',
        project: arm.project || '',
        cwd: arm.cwd || '',
        updatedAt: arm.updatedAt || null,
        createdAt: null,
        model: null,
        state: 'missing',
        quotaLimited: false,
        resumable: false,
        isActive: false,
        activeFlags: [],
        goal: null,
        error: null,
        latestTurn: null,
        missing: true,
        armed: true,
        arm: { ...arm },
        canArm: false,
        armReason: '当前账号下找不到该对话',
      });
    }
    threads.sort((a, b) => {
      if (a.missing !== b.missing) return a.missing ? 1 : -1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
    return {
      now: Date.now(),
      settings: { ...this.settings },
      quota: this.scan && this.scan.quota ? {
        ...this.scan.quota,
        gate,
      } : null,
      quotaError: this.scan ? this.scan.quotaError : null,
      threads,
      arms: arms,
      runtime: {
        scanError: this.scanError,
        scannedAt: this.scan ? this.scan.scannedAt : null,
        binary: this.scan ? this.scan.binary : null,
        capabilities: this.scan ? this.scan.capabilities : null,
        activeResumeIds: [...this.active.keys()],
        startingIds: [...this.starting],
        activeCount: this.active.size + this.starting.size
          + Object.values(arms).filter((arm) => arm.status === 'native-running').length,
      },
    };
  }

  async shutdown() {
    this.stopped = true;
    for (const threadId of this.starting) this.cancelledStarts.add(threadId);
    if (this.timer) clearTimeout(this.timer);
    if (this.startTimer) clearTimeout(this.startTimer);
    this.timer = null;
    this.startTimer = null;
    const entries = [...this.active.values()];
    for (const entry of entries) {
      try { await entry.run.stop(); } catch {}
    }
  }
}

module.exports = { Supervisor };
