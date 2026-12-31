'use strict';

/**
 * Quota/rate-limit helpers shared by the main process and tests.
 *
 * The Codex app-server uses camelCase, while rollout JSONL uses snake_case.
 * Keep both spellings working so a protocol refactor does not break detection.
 */

const USAGE_LIMIT_CODES = new Set(['usageLimitExceeded', 'usage_limit_exceeded']);

const ERROR_CODE_ALIASES = {
  usage_limit_exceeded: 'usageLimitExceeded',
  rate_limit_exceeded: 'rateLimitExceeded',
  server_overloaded: 'serverOverloaded',
  context_window_exceeded: 'contextWindowExceeded',
};

function normalizeErrorCode(code) {
  if (typeof code !== 'string' || !code) return null;
  return ERROR_CODE_ALIASES[code] || code;
}

function errorInfo(error) {
  if (!error) return null;
  if (typeof error === 'string') {
    if (isUsageLimitMessage(error)) return 'usageLimitExceeded';
    return normalizeErrorCode(error);
  }
  if (typeof error !== 'object') return null;

  let info = error.codexErrorInfo ?? error.codex_error_info ?? error.codexErrorInfoType ?? null;
  if (info && typeof info === 'object') {
    info = info.type || info.kind || Object.keys(info)[0] || null;
  }
  if (info) return normalizeErrorCode(info);

  const message = error.message || error.error || error.detail || '';
  if (typeof message === 'string' && isUsageLimitMessage(message)) return 'usageLimitExceeded';
  return null;
}

function isUsageLimitMessage(message) {
  if (typeof message !== 'string') return false;
  return /usage\s*limit/i.test(message) && /(hit|reached|exceeded|limit)/i.test(message);
}

function isUsageLimitError(error) {
  return USAGE_LIMIT_CODES.has(errorInfo(error));
}

function normalizeWindow(window) {
  if (!window || typeof window !== 'object') return null;
  const used = Number(window.usedPercent ?? window.used_percent);
  const minutes = window.windowDurationMins ?? window.window_minutes ?? window.windowMinutes ?? null;
  const resets = window.resetsAt ?? window.resets_at ?? window.resetAt ?? null;
  return {
    usedPercent: Number.isFinite(used) ? used : null,
    windowMinutes: typeof minutes === 'number' ? minutes : null,
    resetsAt: typeof resets === 'number' ? resets : null,
  };
}

function normalizeCredits(credits) {
  if (!credits || typeof credits !== 'object') return null;
  return {
    hasCredits: credits.hasCredits === true || credits.has_credits === true,
    unlimited: credits.unlimited === true,
    balance: credits.balance == null ? null : String(credits.balance),
  };
}

function normalizeQuota(raw, now = Date.now()) {
  const source = raw && typeof raw === 'object' && raw.result && typeof raw.result === 'object'
    ? raw.result
    : raw;
  if (!source || typeof source !== 'object') return null;

  const byId = source.rateLimitsByLimitId || source.rate_limits_by_limit_id || null;
  let snapshot = source.rateLimits || source.rate_limits || null;
  if (!snapshot && byId && typeof byId === 'object') {
    snapshot = byId.codex || Object.values(byId)[0] || null;
  }
  if (!snapshot) return null;

  const resetCredits = source.rateLimitResetCredits || source.rate_limit_reset_credits || null;
  return {
    fetchedAt: now,
    source: 'app-server',
    accountId: source.accountId ?? source.account_id ?? null,
    ordinaryUsageAllowed: typeof source.ordinaryUsageAllowed === 'boolean'
      ? source.ordinaryUsageAllowed
      : null,
    rateLimitReachedType: snapshot.rateLimitReachedType || snapshot.rate_limit_reached_type || null,
    spendControlReached: typeof snapshot.spendControlReached === 'boolean'
      ? snapshot.spendControlReached
      : null,
    planType: snapshot.planType || snapshot.plan_type || null,
    limitId: snapshot.limitId || snapshot.limit_id || null,
    primary: normalizeWindow(snapshot.primary),
    secondary: normalizeWindow(snapshot.secondary),
    credits: normalizeCredits(snapshot.credits),
    resetCredits: resetCredits && typeof resetCredits.availableCount === 'number'
      ? { availableCount: resetCredits.availableCount }
      : null,
  };
}

function creditsAvailable(quota) {
  if (!quota || !quota.credits) return false;
  if (quota.credits.unlimited) return true;
  if (quota.credits.hasCredits) return true;
  const balance = Number(quota.credits.balance);
  return Number.isFinite(balance) && balance > 0;
}

function exhaustedWindows(quota) {
  if (!quota) return [];
  const windows = [
    quota.primary ? { name: 'primary', ...quota.primary } : null,
    quota.secondary ? { name: 'secondary', ...quota.secondary } : null,
  ].filter(Boolean);
  const exhausted = windows.filter((window) => window.usedPercent != null && window.usedPercent >= 100);
  if (exhausted.length > 0) return exhausted;
  // Some backends report "reached" without a 100% usedPercent. Treat that
  // as a hint to re-check, never as permission to resume.
  if (quota.rateLimitReachedType && quota.rateLimitReachedType !== 'rate_limit_reached') {
    return windows;
  }
  return [];
}

/**
 * Decide whether to resume now. `ordinaryUsageAllowed` is the only backend
 * permission gate; percentages and reset timestamps are scheduling hints only.
 */
function quotaGate(quota, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const retryMs = Number.isFinite(options.retryMs) ? options.retryMs : 60_000;
  const marginMs = Number.isFinite(options.marginMs) ? options.marginMs : 3_000;

  if (!quota || !quota.fetchedAt) {
    return {
      status: 'unknown',
      ready: false,
      reason: 'no-quota',
      nextCheckAt: now + retryMs,
      estimatedRecoveryAt: null,
      message: '尚未读取到额度信息',
    };
  }

  if (quota.ordinaryUsageAllowed === true) {
    return {
      status: 'ready',
      ready: true,
      reason: 'ordinary-usage-allowed',
      nextCheckAt: now,
      estimatedRecoveryAt: now,
      message: '额度可用',
    };
  }

  const creditsDepleted = typeof quota.rateLimitReachedType === 'string'
    && quota.rateLimitReachedType.includes('credits_depleted');

  if (options.allowCredits && creditsAvailable(quota) && quota.spendControlReached !== true && !creditsDepleted) {
    return {
      status: 'ready',
      ready: true,
      reason: 'credits-allowed',
      nextCheckAt: now,
      estimatedRecoveryAt: now,
      message: '允许使用 credits',
    };
  }

  if (quota.spendControlReached === true) {
    return {
      status: 'blocked',
      ready: false,
      reason: 'spend-control',
      nextCheckAt: null,
      estimatedRecoveryAt: null,
      message: '已达到消费上限，无法自动继续',
    };
  }

  if (creditsDepleted) {
    return {
      status: 'blocked',
      ready: false,
      reason: 'credits-depleted',
      nextCheckAt: null,
      estimatedRecoveryAt: null,
      message: '额度已用尽，无法自动恢复',
    };
  }

  const exhausted = exhaustedWindows(quota);
  const futureResets = exhausted
    .map((window) => window.resetsAt)
    .filter((value) => typeof value === 'number' && value > 0)
    .map((value) => value * 1000)
    .filter((value) => value > now)
    .sort((a, b) => a - b);

  const estimatedRecoveryAt = futureResets.length > 0 ? futureResets[futureResets.length - 1] : null;
  let nextCheckAt;
  if (quota.ordinaryUsageAllowed === false) {
    nextCheckAt = futureResets.length > 0
      ? Math.max(futureResets[0] + marginMs, now + 10_000)
      : now + retryMs;
  } else {
    // null means the backend did not provide a definite answer.
    nextCheckAt = now + retryMs;
  }

  return {
    status: quota.ordinaryUsageAllowed === false ? 'waiting' : 'unknown',
    ready: false,
    reason: quota.ordinaryUsageAllowed === false ? 'usage-blocked' : 'unknown',
    nextCheckAt,
    estimatedRecoveryAt,
    message: quota.ordinaryUsageAllowed === false
      ? '等待额度恢复'
      : '额度状态暂不可用',
  };
}

module.exports = {
  USAGE_LIMIT_CODES,
  creditsAvailable,
  errorInfo,
  exhaustedWindows,
  isUsageLimitError,
  normalizeErrorCode,
  normalizeQuota,
  normalizeWindow,
  quotaGate,
};
