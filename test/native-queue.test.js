'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Store } = require('../src/main/store');
const { Supervisor } = require('../src/main/supervisor');

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function quota() {
  const now = Date.now();
  return {
    fetchedAt: now,
    source: 'test',
    ordinaryUsageAllowed: true,
    rateLimitReachedType: null,
    spendControlReached: false,
    planType: 'plus',
    primary: { usedPercent: 10, windowMinutes: 300, resetsAt: Math.floor(now / 1000) + 3600 },
    secondary: { usedPercent: 20, windowMinutes: 10080, resetsAt: Math.floor(now / 1000) + 86400 },
    credits: null,
    resetCredits: null,
  };
}

function view(overrides = {}) {
  return {
    id: 'thread-1',
    title: '被 Codex 占用的任务',
    project: 'demo',
    cwd: 'C:\\demo',
    updatedAt: Math.floor(Date.now() / 1000),
    createdAt: Math.floor(Date.now() / 1000) - 100,
    model: 'test-model',
    state: 'failed_quota',
    quotaLimited: true,
    resumable: true,
    isActive: false,
    activeFlags: [],
    goal: null,
    error: { message: 'usage limit', codexErrorInfo: 'usageLimitExceeded' },
    latestTurn: { id: 'turn-1', status: 'failed' },
    queued: [],
    ...overrides,
  };
}

function makeHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tt-native-queue-test-'));
  const store = new Store(path.join(dir, 'state.json'), quietLogger);
  store.settings.autoResume = true;
  store.settings.staggerMs = 0;
  store.settings.pollMs = 60_000;
  store.settings.idlePollMs = 180_000;
  store.settings.maxConcurrent = 2;
  store.settings.maxAttempts = 5;
  store.settings.nativeQueueFallback = true;

  const scan = {
    quota: quota(),
    quotaError: null,
    threads: [view()],
    scannedAt: Date.now(),
    binary: { path: 'C:\\fake\\codex.exe', version: '0.0.0', source: 'test' },
    capabilities: null,
  };

  const notifications = [];
  const adapter = {
    scan,
    scanCalls: [],
    startCalls: [],
    queueCalls: [],
    deleteCalls: [],
    nextQueueId: 1,
    queueError: null,
    deleteResult: true,
    deleteError: null,
    async scanThreads(options) {
      this.scanCalls.push(options || {});
      return this.scan;
    },
    async getThreadDetail(id) {
      return this.scan.threads.find((item) => item.id === id) || null;
    },
    async startResume(options) {
      this.startCalls.push(options);
      throw new Error(`thread ${options.threadId} already has an active writer`);
    },
    async queueNative(options) {
      this.queueCalls.push(options);
      if (this.queueError) throw this.queueError;
      return { queuedSubmissionId: `queue-${this.nextQueueId++}`, output: 'queued' };
    },
    async deleteQueued(threadId, queuedSubmissionId) {
      this.deleteCalls.push({ threadId, queuedSubmissionId });
      if (this.deleteError) throw this.deleteError;
      return this.deleteResult;
    },
  };

  const supervisor = new Supervisor({
    adapter,
    store,
    logger: quietLogger,
    notify: (title, body) => notifications.push({ title, body }),
    onChange: () => {},
  });
  return { dir, store, adapter, supervisor, scan, notifications };
}

async function armToNativeQueue(harness) {
  await harness.supervisor.start();
  const result = await harness.supervisor.armThread('thread-1', true);
  assert.equal(result.ok, true);
  assert.equal(harness.store.arms()['thread-1'].status, 'native-queued');
}

test('active writer falls back to the native queue and follows the Codex turn to completion', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter, scan, notifications } = harness;
  try {
    await supervisor.start();
    await supervisor.armThread('thread-1', true);

    let arm = store.arms()['thread-1'];
    assert.equal(adapter.startCalls.length, 1);
    assert.equal(adapter.queueCalls.length, 1);
    assert.equal(adapter.queueCalls[0].threadId, 'thread-1');
    assert.match(adapter.queueCalls[0].prompt, /上一轮/);
    assert.equal(arm.status, 'native-queued');
    assert.equal(arm.nativeQueue.id, 'queue-1');
    assert.equal(arm.nativeQueue.previousTurnId, 'turn-1');
    assert.equal(arm.attempts, 1);
    assert.ok(notifications.some((item) => item.title === '已交给 Codex 续跑'));

    await supervisor.refresh('test');
    assert.deepEqual(adapter.scanCalls.at(-1).queueThreadIds, ['thread-1']);

    scan.threads = [view({
      isActive: true,
      state: 'active',
      latestTurn: { id: 'turn-2', status: 'inProgress' },
      queued: [],
    })];
    await supervisor.refresh('test');
    arm = store.arms()['thread-1'];
    assert.equal(arm.status, 'native-running');
    assert.equal(arm.nativeTurnId, 'turn-2');
    assert.equal(arm.nativeQueue, null);
    assert.equal(adapter.deleteCalls.length, 0);
    assert.equal(supervisor.getViewState().runtime.activeCount, 1);

    scan.threads = [view({
      state: 'completed',
      quotaLimited: false,
      resumable: false,
      latestTurn: { id: 'turn-2', status: 'completed' },
      error: null,
      queued: [],
    })];
    await supervisor.refresh('test');
    assert.equal(store.arms()['thread-1'], undefined);
    assert.ok(notifications.some((item) => item.title === '对话已完成'));
    assert.equal(adapter.startCalls.length, 1);
  } finally {
    await supervisor.shutdown();
  }
});

test('a new turn while our queue item still exists is deduplicated', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter, scan, notifications } = harness;
  try {
    await armToNativeQueue(harness);
    assert.equal(adapter.deleteCalls.length, 0);

    scan.threads = [view({
      isActive: true,
      state: 'active',
      latestTurn: { id: 'turn-2', status: 'inProgress' },
      queued: [{ id: 'queue-1', clientUserMessageId: null }],
    })];
    await supervisor.refresh('test');

    assert.deepEqual(adapter.deleteCalls, [{ threadId: 'thread-1', queuedSubmissionId: 'queue-1' }]);
    assert.equal(store.arms()['thread-1'], undefined);
    assert.ok(notifications.some((item) => item.title === '检测到新回合'));
    assert.equal(adapter.queueCalls.length, 1);
  } finally {
    await supervisor.shutdown();
  }
});

test('a failed duplicate deletion keeps the arm and retries instead of reporting success', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter, scan } = harness;
  try {
    await armToNativeQueue(harness);
    adapter.deleteResult = false;
    scan.threads = [view({
      isActive: true,
      state: 'active',
      latestTurn: { id: 'turn-2', status: 'inProgress' },
      queued: [{ id: 'queue-1' }],
    })];
    await supervisor.refresh('test');

    const arm = store.arms()['thread-1'];
    assert.ok(arm);
    assert.equal(arm.status, 'native-queued');
    assert.match(arm.lastError, /撤回重复的 Codex 队列项失败/);
    assert.ok(arm.nextCheckAt > Date.now());
  } finally {
    await supervisor.shutdown();
  }
});

test('native-queued cancellation withdraws the queue item', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter } = harness;
  try {
    await armToNativeQueue(harness);
    const result = await supervisor.armThread('thread-1', false);
    assert.equal(result.ok, true);
    assert.deepEqual(adapter.deleteCalls, [{ threadId: 'thread-1', queuedSubmissionId: 'queue-1' }]);
    assert.equal(store.arms()['thread-1'], undefined);
  } finally {
    await supervisor.shutdown();
  }
});

test('native-queued cancellation keeps the arm when Codex cannot withdraw it', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter } = harness;
  try {
    await armToNativeQueue(harness);
    adapter.deleteResult = false;
    const result = await supervisor.armThread('thread-1', false);
    assert.equal(result.ok, false);
    assert.match(result.error, /未能撤回 Codex 队列项/);
    assert.ok(store.arms()['thread-1']);
    assert.equal(store.arms()['thread-1'].status, 'native-queued');
  } finally {
    await supervisor.shutdown();
  }
});

test('a turn owned by Codex cannot be stopped from this tool', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter, scan } = harness;
  try {
    await armToNativeQueue(harness);
    scan.threads = [view({
      isActive: true,
      state: 'active',
      latestTurn: { id: 'turn-2', status: 'inProgress' },
      queued: [],
    })];
    await supervisor.refresh('test');
    assert.equal(store.arms()['thread-1'].status, 'native-running');

    const result = await supervisor.armThread('thread-1', false);
    assert.equal(result.ok, false);
    assert.match(result.error, /请在 Codex 中停止/);
    assert.ok(store.arms()['thread-1']);
    assert.equal(adapter.deleteCalls.length, 0);

    const manual = await supervisor.resumeNow('thread-1');
    assert.equal(manual.ok, false);
    assert.match(manual.error, /请在 Codex 中停止/);
    assert.equal(adapter.startCalls.length, 1);
  } finally {
    await supervisor.shutdown();
  }
});

test('without native fallback an occupied thread retries instead of becoming a permanent error', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter } = harness;
  store.settings.nativeQueueFallback = false;
  try {
    await supervisor.start();
    await supervisor.armThread('thread-1', true);

    let arm = store.arms()['thread-1'];
    assert.equal(arm.status, 'occupied');
    assert.equal(arm.attempts, 1);
    assert.equal(adapter.queueCalls.length, 0);
    assert.ok(arm.nextCheckAt > Date.now());
    assert.match(arm.lastError, /稍后自动重试/);

    await supervisor.refresh('test');
    assert.equal(adapter.startCalls.length, 1, 'must wait for nextCheckAt');

    arm.nextCheckAt = Date.now() - 1;
    await supervisor.refresh('test');
    arm = store.arms()['thread-1'];
    assert.equal(arm.status, 'occupied');
    assert.equal(arm.attempts, 2);
    assert.equal(adapter.startCalls.length, 2);
    assert.equal(adapter.queueCalls.length, 0);
  } finally {
    await supervisor.shutdown();
  }
});

test('a failed queue fallback stays occupied and retries later', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter, notifications } = harness;
  adapter.queueError = new Error('queue service unavailable');
  try {
    await supervisor.start();
    await supervisor.armThread('thread-1', true);

    let arm = store.arms()['thread-1'];
    assert.equal(arm.status, 'occupied');
    assert.equal(arm.nativeQueue, null);
    assert.match(arm.lastError, /自动排队失败/);
    assert.equal(adapter.queueCalls.length, 1);
    assert.ok(arm.nextCheckAt > Date.now());
    assert.ok(notifications.some((item) => item.title === 'Codex 正在占用该对话'));

    const notified = notifications.length;
    await supervisor.refresh('test');
    assert.equal(adapter.startCalls.length, 1, 'notification and start are throttled until nextCheckAt');
    assert.equal(notifications.length, notified);

    adapter.queueError = null;
    arm.nextCheckAt = Date.now() - 1;
    await supervisor.refresh('test');
    arm = store.arms()['thread-1'];
    assert.equal(arm.status, 'native-queued');
    assert.equal(arm.attempts, 2);
    assert.equal(adapter.queueCalls.length, 2);
    assert.ok(notifications.some((item) => item.title === '已交给 Codex 续跑'));
  } finally {
    await supervisor.shutdown();
  }
});

test('turning auto-resume off withdraws a pending native queue item', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter } = harness;
  try {
    await armToNativeQueue(harness);
    store.settings.autoResume = false;
    await supervisor.settingsChanged();

    assert.deepEqual(adapter.deleteCalls, [{ threadId: 'thread-1', queuedSubmissionId: 'queue-1' }]);
    const arm = store.arms()['thread-1'];
    assert.ok(arm);
    assert.equal(arm.nativeQueue, null);
    assert.equal(arm.status, 'paused');
    assert.equal(adapter.startCalls.length, 1);
  } finally {
    await supervisor.shutdown();
  }
});

test('a taken queue item without any new turn becomes an error after the timeout', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter, scan, notifications } = harness;
  try {
    await armToNativeQueue(harness);
    const arm = store.arms()['thread-1'];
    arm.nativeQueue.queuedAt = Date.now() - 121_000;
    scan.threads = [view({ queued: [] })];
    store.save();

    await supervisor.refresh('test');
    const after = store.arms()['thread-1'];
    assert.equal(after.status, 'error');
    assert.equal(after.nativeQueue, null);
    assert.match(after.lastError, /没有开始续跑回合/);
    assert.ok(notifications.some((item) => item.title === 'Codex 未开始续跑回合'));
    assert.equal(adapter.startCalls.length, 1);
  } finally {
    await supervisor.shutdown();
  }
});
