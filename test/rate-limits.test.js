'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  creditsAvailable,
  errorInfo,
  isUsageLimitError,
  normalizeQuota,
  quotaGate,
} = require('../src/shared/rate-limits');

const NOW = 1_800_000_000_000;

function snapshot(overrides = {}) {
  return {
    accountId: 'acct-1',
    ordinaryUsageAllowed: true,
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      rateLimitReachedType: null,
      spendControlReached: false,
      primary: { usedPercent: 10, windowMinutes: 300, resetsAt: Math.floor(NOW / 1000) + 3600 },
      secondary: { usedPercent: 20, windowMinutes: 10080, resetsAt: Math.floor(NOW / 1000) + 86400 },
      credits: { hasCredits: false, unlimited: false, balance: '0' },
    },
    rateLimitResetCredits: { availableCount: 0, credits: [] },
    ...overrides,
  };
}

test('recognizes usage-limit errors in both app-server and rollout shapes', () => {
  assert.equal(isUsageLimitError({ codexErrorInfo: 'usageLimitExceeded' }), true);
  assert.equal(isUsageLimitError({ codex_error_info: 'usage_limit_exceeded' }), true);
  assert.equal(isUsageLimitError({ codexErrorInfo: { type: 'usageLimitExceeded' } }), true);
  assert.equal(isUsageLimitError({ message: "You've hit your usage limit. Try again later." }), true);
  assert.equal(isUsageLimitError({ codexErrorInfo: 'cyberPolicy', message: 'flagged' }), false);
  assert.equal(isUsageLimitError({ codexErrorInfo: 'serverOverloaded' }), false);
  assert.equal(errorInfo({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }), 'httpConnectionFailed');
});

test('normalizes the app-server snapshot and stops trusting percentages', () => {
  const quota = normalizeQuota(snapshot(), NOW);
  assert.equal(quota.ordinaryUsageAllowed, true);
  assert.equal(quota.primary.usedPercent, 10);
  assert.equal(quota.primary.windowMinutes, 300);
  assert.equal(quota.secondary.windowMinutes, 10080);
  assert.equal(quota.planType, 'plus');
  assert.equal(quota.source, 'app-server');

  const blocked = quotaGate(normalizeQuota(snapshot({ ordinaryUsageAllowed: false }), NOW), { now: NOW });
  assert.equal(blocked.ready, false);
  assert.equal(blocked.status, 'waiting');
});

test('quotaGate only resumes on backend permission or explicitly allowed credits', () => {
  const allowed = quotaGate(normalizeQuota(snapshot(), NOW), { now: NOW });
  assert.equal(allowed.ready, true);
  assert.equal(allowed.reason, 'ordinary-usage-allowed');

  const credits = normalizeQuota(snapshot({
    ordinaryUsageAllowed: false,
    rateLimits: {
      ...snapshot().rateLimits,
      credits: { hasCredits: true, unlimited: false, balance: '1' },
    },
  }), NOW);
  assert.equal(creditsAvailable(credits), true);
  assert.equal(quotaGate(credits, { now: NOW, allowCredits: false }).ready, false);
  assert.equal(quotaGate(credits, { now: NOW, allowCredits: true }).ready, true);

  const unknown = normalizeQuota(snapshot({ ordinaryUsageAllowed: null }), NOW);
  const gate = quotaGate(unknown, { now: NOW });
  assert.equal(gate.ready, false);
  assert.equal(gate.status, 'unknown');
  assert.ok(gate.nextCheckAt > NOW);
});

test('exhausted windows provide a scheduling estimate but never grant permission', () => {
  const primaryReset = Math.floor(NOW / 1000) + 600;
  const secondaryReset = Math.floor(NOW / 1000) + 86400;
  const quota = normalizeQuota(snapshot({
    ordinaryUsageAllowed: false,
    rateLimits: {
      ...snapshot().rateLimits,
      primary: { usedPercent: 100, windowMinutes: 300, resetsAt: primaryReset },
      secondary: { usedPercent: 100, windowMinutes: 10080, resetsAt: secondaryReset },
    },
  }), NOW);

  const gate = quotaGate(quota, { now: NOW });
  assert.equal(gate.ready, false);
  assert.equal(gate.estimatedRecoveryAt, secondaryReset * 1000);
  assert.equal(gate.nextCheckAt, primaryReset * 1000 + 3_000);

  // Even after both timestamps have passed, a fresh backend read is required.
  const late = quotaGate(quota, { now: secondaryReset * 1000 + 10_000 });
  assert.equal(late.ready, false);
});

test('spend controls and depleted credits stop automatic resume', () => {
  const spendBlocked = normalizeQuota(snapshot({
    ordinaryUsageAllowed: false,
    rateLimits: { ...snapshot().rateLimits, spendControlReached: true },
  }), NOW);
  assert.equal(quotaGate(spendBlocked, { now: NOW, allowCredits: true }).status, 'blocked');

  const depleted = normalizeQuota(snapshot({
    ordinaryUsageAllowed: false,
    rateLimits: {
      ...snapshot().rateLimits,
      rateLimitReachedType: 'workspace_owner_credits_depleted',
    },
  }), NOW);
  assert.equal(quotaGate(depleted, { now: NOW, allowCredits: true }).status, 'blocked');
});
