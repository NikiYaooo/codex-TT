'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Store } = require('../src/main/store');
const { Supervisor } = require('../src/main/supervisor');

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function quota(allowed) {
  const now = Date.now();
  return {
    fetchedAt: now,
    source: 'test',
    ordinaryUsageAllowed: allowed,
    rateLimitReachedType: null,
    spendControlReached: false,
    planType: 'plus',
    primary: {
      usedPercent: allowed ? 10 : 100,
      windowMinutes: 300,
      resetsAt: Math.floor(now / 1000) + 3600,
    },
    secondary: {
      usedPercent: 20,
      windowMinutes: 10080,
      resetsAt: Math.floor(now / 1000) + 86400,
    },
    credits: null,
    resetCredits: null,
  };
}

function view(overrides = {}) {
  return {
    id: 'thread-1',
    title: '中断的任务',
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
    latestTurn: { id: 'turn-1', status: 'failed', completedAt: Math.floor(Date.now() / 1000) },
    ...overrides,
  };
}

function makeAdapter(scan) {
  const startCalls = [];
  const runs = [];
  return {
    startCalls,
    runs,
    scan,
    async scanThreads() {
      return this.scan;
    },
    async getThreadDetail(id) {
      return this.scan.threads.find((item) => item.id === id) || null;
    },
    async startResume(options) {
      const deferred = {};
      const done = new Promise((resolve, reject) => {
        deferred.resolve = resolve;
        deferred.reject = reject;
      });
      const run = {
        threadId: options.threadId,
        done,
        deferred,
        stop: async () => deferred.resolve({ outcome: 'stopped' }),
        close: async () => {},
      };
      startCalls.push(options);
      runs.push(run);
      return run;
    },
  };
}

function makeHarness({ allowed = true, state = view() } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tt-test-'));
  const store = new Store(path.join(dir, 'state.json'), quietLogger);
  store.settings.autoResume = true;
  store.settings.staggerMs = 0;
  store.settings.pollMs = 60_000;
  store.settings.idlePollMs = 180_000;
  store.settings.maxConcurrent = 2;
  store.settings.maxAttempts = 5;
  const scan = {
    quota: quota(allowed),
    quotaError: null,
    threads: [state],
    scannedAt: Date.now(),
    binary: { path: 'C:\\fake\\codex.exe', version: '0.0.0', source: 'test' },
    capabilities: null,
  };
  const adapter = makeAdapter(scan);
  const supervisor = new Supervisor({
    adapter,
    store,
    logger: quietLogger,
    notify: () => {},
    onChange: () => {},
  });
  return { dir, store, adapter, supervisor, scan };
}

test('armed quota-limited thread starts, then is removed after completion', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter, scan } = harness;
  await supervisor.start();
  const result = await supervisor.armThread('thread-1', true);
  assert.equal(result.ok, true);
  assert.equal(adapter.startCalls.length, 1);
  assert.equal(store.arms()['thread-1'].status, 'running');
  assert.equal(store.arms()['thread-1'].attempts, 1);

  scan.threads = [view({ state: 'completed', quotaLimited: false, resumable: false, latestTurn: { id: 'turn-2', status: 'completed' }, error: null })];
  adapter.runs[0].deferred.resolve({ outcome: 'completed', turn: { id: 'turn-2', status: 'completed' } });
  await sleep(60);
  assert.equal(store.arms()['thread-1'], undefined);
  await supervisor.shutdown();
});

test('no start occurs while the backend reports ordinary usage unavailable', async () => {
  const harness = makeHarness({ allowed: false });
  const { supervisor, store, adapter } = harness;
  await supervisor.start();
  const result = await supervisor.armThread('thread-1', true);
  assert.equal(result.ok, true);
  assert.equal(adapter.startCalls.length, 0);
  assert.equal(store.arms()['thread-1'].status, 'waiting');
  await supervisor.shutdown();
});

test('the global auto-resume switch pauses queued threads and resumeNow respects it', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter } = harness;
  store.settings.autoResume = false;
  await supervisor.start();
  const armed = await supervisor.armThread('thread-1', true);
  assert.equal(armed.ok, true);
  assert.equal(adapter.startCalls.length, 0);
  assert.equal(store.arms()['thread-1'].status, 'paused');

  const manual = await supervisor.resumeNow('thread-1');
  assert.equal(manual.ok, false);
  assert.equal(manual.paused, true);
  assert.equal(adapter.startCalls.length, 0);
  await supervisor.shutdown();
});

test('a resumed turn that hits the limit again stays armed for the next reset', async () => {
  const harness = makeHarness();
  const { supervisor, store, adapter } = harness;
  await supervisor.start();
  await supervisor.armThread('thread-1', true);
  assert.equal(adapter.startCalls.length, 1);

  adapter.scan.quota = quota(false);
  adapter.scan.threads = [view({ latestTurn: { id: 'turn-2', status: 'failed' } })];
  adapter.runs[0].deferred.resolve({
    outcome: 'quota',
    turn: { id: 'turn-2', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } },
    goal: null,
  });
  await sleep(80);
  const arm = store.arms()['thread-1'];
  assert.ok(arm);
  assert.equal(arm.status, 'waiting');
  assert.equal(arm.attempts, 1);
  assert.equal(arm.targetTurnId, 'turn-2');
  assert.equal(adapter.startCalls.length, 1);
  await supervisor.shutdown();
});

test('completed threads cannot be armed', async () => {
  const harness = makeHarness({
    state: view({
      state: 'completed',
      quotaLimited: false,
      resumable: false,
      latestTurn: { id: 'turn-1', status: 'completed' },
      error: null,
    }),
  });
  const { supervisor } = harness;
  await supervisor.start();
  const result = await supervisor.armThread('thread-1', true);
  assert.equal(result.ok, false);
  assert.match(result.error, /已完成/);
  await supervisor.shutdown();
});

test('duplicate thread rows are shown only once in the panel state', async () => {
  const harness = makeHarness();
  const { supervisor, scan } = harness;
  scan.threads = [view({ title: '较旧标题', updatedAt: 100 }), view({ title: '最新标题', updatedAt: 200 })];
  try {
    await supervisor.start();
    const state = supervisor.getViewState();
    const rows = state.threads.filter((item) => item.id === 'thread-1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, '最新标题');
  } finally {
    await supervisor.shutdown();
  }
});
