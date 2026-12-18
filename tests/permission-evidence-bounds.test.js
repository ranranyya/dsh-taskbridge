// Bounds and redaction checks for read-only historical permission evidence,
// 2.0 nativeReview evidence, and MCP boundedJson output budgets.

import test from 'node:test';
import assert from 'node:assert/strict';

import { HistoryStore } from '../src/jobs/history.js';
import { createMcpServer, MAX_TOOL_TEXT_CHARS, LATEST_PROTOCOL_VERSION } from '../src/mcp/server.js';
import { cleanup, makeTempDir } from './helpers/fakes.js';

test('HistoryStore bounds legacy permission evidence, persists 2.0 nativeReview counters, and redacts secrets', async (t) => {
  const dir = await makeTempDir();
  t.after(() => cleanup(dir));
  const store = new HistoryStore(dir);
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';
  try {
    const legacyEvidence = Array.from({ length: 20 }, (_, i) => ({
      requestId: `permission-legacy-${i}`,
      toolName: 'bash',
      callId: `call-${i}`,
      outcome: 'rejected',
      decidedBy: 'host',
      rejectionFeedback: { delivered: true, reason: 'delivered', text: `bad token ${secret} #${i}` },
    }));
    await store.save({
      taskId: 'task-bounds-1',
      state: 'awaiting-host-review',
      phase: 'complete',
      execution: {
        outcome: 'completed',
        nativeReview: {
          mode: 'danger-full-access',
          preset: 'auto',
          approvalPolicy: 'never',
          autoReview: true,
          autoReviewDenied: 12,
          autoReviewFailed: 0,
          ptcBlockedCount: 1,
          drifted: false,
          reusable: true,
        },
      },
      permission: {
        bridged: false,
        waiting: false,
        pending: null,
        evidence: legacyEvidence,
        pausedExecutionMs: 0,
      },
    });
    const [row] = await store.load();
    assert.ok(row);
    const serialized = JSON.stringify(row);
    assert.equal(serialized.includes(secret), false, 'secrets must be redacted in durable history');
    assert.ok(row.permission.evidence.length <= 8,
      `legacy permission evidence must stay bounded (got ${row.permission.evidence.length})`);
    assert.equal(row.execution.nativeReview.preset, 'auto');
    assert.equal(row.execution.nativeReview.autoReviewDenied, 12);
    assert.equal(row.execution.nativeReview.ptcBlockedCount, 1);
  } finally {
    await store.dispose();
  }
});

test('MCP delegate_result keeps oversized nativeReview and decision payloads strictly within MAX_TOOL_TEXT_CHARS', async () => {
  const server = createMcpServer({
    async callExecution(route) {
      if (route !== 'result') return { ok: true };
      return {
        ok: true,
        task: {
          taskId: 'task-mcp-bounds',
          state: 'awaiting-host-review',
          execution: {
            outcome: 'completed',
            text: 'Summary '.repeat(5000),
            nativeReview: {
              mode: 'danger-full-access',
              preset: 'auto',
              approvalPolicy: 'never',
              autoReview: true,
              autoReviewDenied: 5,
              autoReviewFailed: 0,
              ptcBlockedCount: 0,
              drifted: false,
              reusable: true,
            },
          },
          decisions: {
            blocked: true,
            corrupted: false,
            openCount: 1,
            unknownCount: 0,
            totalCount: 1,
          },
          scopeEvaluation: {
            mode: 'declared',
            checked: true,
            passed: false,
            blocking: true,
            status: 'violation',
            revision: 1,
            violations: [{ path: 'outside/file.js', reason: 'outside-write-roots' }],
          },
        },
      };
    },
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION } });
  const res = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-mcp-bounds', compact: true } },
  });
  assert.notEqual(res.result.isError, true);
  const text = res.result.content[0].text;
  assert.ok(text.length <= MAX_TOOL_TEXT_CHARS, `got ${text.length} chars`);
  const body = JSON.parse(text);
  assert.equal(body.ok, true);
  assert.equal(body.task.decisions.openCount, 1);
  assert.equal(body.task.scopeEvaluation.blocking, true);
});
