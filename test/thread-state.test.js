'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  dedupeThreadsById,
  deriveThreadState,
  isSubagentThread,
  threadTitle,
} = require('../src/shared/thread-state');

function thread(overrides = {}) {
  return {
    id: 'thread-1',
    name: '一个主对话',
    preview: 'hello',
    source: 'vscode',
    parentThreadId: null,
    status: { type: 'notLoaded' },
    ...overrides,
  };
}

test('usage-limit failures are resumable candidates', () => {
  const state = deriveThreadState(
    thread(),
    { id: 'turn-1', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded', message: 'limit' } },
    null,
  );
  assert.equal(state.state, 'failed_quota');
  assert.equal(state.quotaLimited, true);
  assert.equal(state.resumable, true);
});

test('active and completed conversations are not auto-resumed', () => {
  const active = deriveThreadState(thread({ status: { type: 'active', activeFlags: [] } }), null, null);
  assert.equal(active.isActive, true);
  assert.equal(active.resumable, false);

  const completed = deriveThreadState(thread(), { id: 'turn-1', status: 'completed' }, null);
  assert.equal(completed.state, 'completed');
  assert.equal(completed.resumable, false);
});

test('usage-limited goals are candidates even if the last turn completed', () => {
  const state = deriveThreadState(
    thread(),
    { id: 'turn-1', status: 'completed' },
    { status: 'usageLimited', objective: 'finish the job' },
  );
  assert.equal(state.state, 'goallimit');
  assert.equal(state.quotaLimited, true);
  assert.equal(state.resumable, true);
});

test('subagent threads and non-quota failures are classified', () => {
  assert.equal(isSubagentThread(thread({ parentThreadId: 'parent' })), true);
  assert.equal(isSubagentThread(thread({ threadSource: 'subagent' })), true);
  assert.equal(isSubagentThread(thread({ source: { subagent: { thread_spawn: {} } } })), true);
  assert.equal(isSubagentThread(thread()), false);

  const failed = deriveThreadState(
    thread(),
    { id: 'turn-1', status: 'failed', error: { codexErrorInfo: 'cyberPolicy', message: 'flagged' } },
    null,
  );
  assert.equal(failed.state, 'failed');
  assert.equal(failed.quotaLimited, false);
  assert.equal(failed.resumable, true);
});

test('thread titles fall back to the preview first line', () => {
  assert.equal(threadTitle({ name: '  title  ', preview: 'x' }), 'title');
  assert.equal(threadTitle({ name: null, preview: 'first line\nsecond line' }), 'first line');
  assert.equal(threadTitle({}), '(未命名对话)');
});

test('duplicate thread snapshots are reduced to the newest record per ID', () => {
  const rows = [
    thread({ id: 'thread-1', name: '旧快照', updatedAt: 100 }),
    thread({ id: 'thread-1', name: '最新快照', updatedAt: 200 }),
    thread({ id: 'thread-2', name: '另一个对话', updatedAt: 150 }),
    thread({ id: 'thread-1', name: '更旧的快照', updatedAt: 50 }),
  ];
  const unique = dedupeThreadsById(rows);
  assert.deepEqual(unique.map((item) => item.id), ['thread-1', 'thread-2']);
  assert.equal(unique.find((item) => item.id === 'thread-1').name, '最新快照');
});

test('duplicate thread snapshots prefer the active record on a timestamp tie', () => {
  const rows = [
    thread({ id: 'thread-1', name: '未加载', updatedAt: 200, status: { type: 'notLoaded' } }),
    thread({ id: 'thread-1', name: '运行中', updatedAt: 200, status: { type: 'active', activeFlags: [] } }),
  ];
  const unique = dedupeThreadsById(rows);
  assert.equal(unique.length, 1);
  assert.equal(unique[0].status.type, 'active');
});
