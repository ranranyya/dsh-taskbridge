import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { getFreePort } from '../fixtures-upstream/tsumiki-kanban-m1/tests/acceptance/helpers.mjs';
import { collectDshWorkerUsage } from './dsh-worker-usage.mjs';

test('M1 retries when Fetch rejects an allocated loopback port', async (t) => {
  const fetch = globalThis.fetch;
  const probe = t.mock.method(globalThis, 'fetch', async (...args) => {
    if (probe.mock.callCount() === 0) {
      throw new TypeError('fetch failed', { cause: new Error('bad port') });
    }
    return fetch(...args);
  });
  assert.ok((await getFreePort()) > 0);
  assert.equal(probe.mock.callCount(), 2);
});

test('Codex Worker usage counts linked native frames once and marks missing roots', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tb-worker-usage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'fixture');
  const workerId = 'session-00000000-0000-0000-0000-000000000001';
  const childId = '00000000-0000-0000-0000-000000000002';
  const missingId = 'session-00000000-0000-0000-0000-000000000003';
  const unrelatedId = 'session-00000000-0000-0000-0000-000000000004';
  const serialize = (row) => zstdCompressSync(Buffer.from(JSON.stringify(row) + '\n'));
  function writeSession(id, parentSession) {
    const directory = join(root, 'project', id);
    mkdirSync(directory, { recursive: true });
    const message = {
      type: 'assistant/message',
      data: {
        turn: 1,
        message: { id: 'message-1', source: { model: 'cn:example-model', kind: 'model' } },
        usage: { inputTokens: 10, cacheReadTokens: 20, outputTokens: 3, totalTokens: 33 },
      },
    };
    const header = { type: 'session', id, cwd: workspace, parentSession, createdAt: 1 };
    writeFileSync(join(directory, 'session.v4.jsonl.zstd'), Buffer.concat([
      serialize(header), serialize(message), serialize(message),
    ]));
  }
  writeSession(workerId);
  writeSession(childId, workerId);
  writeSession(unrelatedId);
  const task = { sourcePath: workspace, executionWorkspacePath: workspace, workerSessionId: workerId };
  const trace = { mode: 'plugin', source: workspace, tasks: [task, { ...task }] };
  const result = collectDshWorkerUsage(trace, root);
  assert.equal(result.coverage.complete, true);
  assert.deepEqual(result.coverage.countedSessionIds, [workerId, childId]);
  assert.equal(result.subagents.reduce((sum, agent) => sum + agent.tokens.total, 0), 66);
  trace.tasks.push({ ...task, workerSessionId: missingId });
  const incomplete = collectDshWorkerUsage(trace, root);
  assert.equal(incomplete.coverage.complete, false);
  assert.deepEqual(incomplete.coverage.missingSessionIds, [missingId]);
});
