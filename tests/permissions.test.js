// TaskBridge 2.0 retired per-call permission channel contract (M02):
// - `engine.decidePermission()` is retired and always throws `PERMISSION_CHANNEL_RETIRED`.
// - `POST /dsh-delegate/x/tasks/permission` returns HTTP 410 `PERMISSION_CHANNEL_RETIRED`,
//   never grants access, and never redirects into the question channel.
// - Legacy historical `permission.evidence` remains read-only readable in HistoryStore
//   and task views without reviving the active approval bridge.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { HistoryStore } from '../src/jobs/history.js';
import { createExecutionHandler, EXECUTION_PREFIX } from '../src/http/execution-plane.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { cleanup, makeTempDir } from './helpers/fakes.js';

test('M02: engine.decidePermission and POST /tasks/permission return 410 PERMISSION_CHANNEL_RETIRED without granting access', async (t) => {
  const h = await createRealEngineHarness({
    files: { 'src/a.js': 'export const a = 1;\n' },
    onFollowup: async () => 'done',
  });
  t.after(() => h.close());

  assert.throws(
    () => h.engine.decidePermission({
      taskId: 'task-any',
      connectionId: 'local-mcp',
      requestId: 'permission-legacy-1',
      decision: 'allow-once',
    }),
    (err) => err?.code === 'PERMISSION_CHANNEL_RETIRED' && /retired/iu.test(err.message),
  );

  const server = createServer(createExecutionHandler({ engine: h.engine }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const res = await fetch(`http://127.0.0.1:${server.address().port}${EXECUTION_PREFIX}/tasks/permission`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      taskId: 'task-any',
      requestId: 'permission-legacy-1',
      decision: 'allow-once',
    }),
  });
  assert.equal(res.status, 410);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'PERMISSION_CHANNEL_RETIRED');
  assert.doesNotMatch(body.error.message, /ask_user_question|delegate_question_answer/iu,
    'retired permission refusal must never redirect into the question channel');
});

test('historical read-only permission evidence survives HistoryStore reload without reviving active permission waiting', async (t) => {
  const dir = await makeTempDir();
  t.after(() => cleanup(dir));
  const store = new HistoryStore(dir);
  try {
    await store.save({
      taskId: 'task-legacy-198',
      state: 'awaiting-host-review',
      phase: 'complete',
      permission: {
        bridged: false,
        waiting: false,
        pending: null,
        standingSandboxMode: 'workspace-write',
        evidence: [
          {
            requestId: 'permission-task-legacy-198-1',
            toolName: 'pwsh',
            callId: 'call-legacy-1',
            outcome: 'allowed-once',
            decidedBy: 'host',
          },
          {
            requestId: 'permission-task-legacy-198-2',
            toolName: 'bash',
            callId: 'call-legacy-2',
            outcome: 'rejected',
            decidedBy: 'host',
            rejectionFeedback: { delivered: true, reason: 'delivered', text: 'out of bounds' },
          },
        ],
        pausedExecutionMs: 1200,
      },
    });
    const rows = await store.load();
    const row = rows.find((r) => r.taskId === 'task-legacy-198');
    assert.ok(row, 'legacy task row reloads');
    assert.equal(row.permission.waiting, false);
    assert.equal(row.permission.pending, null);
    assert.equal(row.permission.evidence.length, 2);
    assert.equal(row.permission.evidence[0].outcome, 'allowed-once');
    assert.equal(row.permission.evidence[1].outcome, 'rejected');
    assert.equal(row.permission.evidence[1].rejectionFeedback.delivered, true);
  } finally {
    await store.dispose();
  }
});
