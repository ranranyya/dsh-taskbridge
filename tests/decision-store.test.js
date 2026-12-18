import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DecisionStore,
  DecisionStoreError,
  DECISION_CODES,
  DECISION_STATUSES,
} from '../src/jobs/decision-store.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'tb-decision-store-'));
}

test('Q06: live decision persists atomically before publication and fails closed on write failure', async () => {
  const dir = makeTempDir();
  try {
    const store = new DecisionStore(dir);
    const saved = await store.registerLiveDecision({
      taskId: 'task-1',
      connectionId: 'codex',
      requestId: 'req-1',
      callId: 'call-1',
      questions: [{ id: 'q1', question: 'Expand scope to shared token module?', options: [{ label: 'Keep scope' }, { label: 'Expand scope' }] }],
      liveDeadlineAt: Date.now() + 600_000,
    });
    assert.equal(saved.status, DECISION_STATUSES.pendingLive);
    assert.equal(saved.revision, 1);
    assert.equal(saved.answerable, true);
    assert.equal(saved.category, 'scope_change');

    // Disk failure must reject with DECISION_PERSIST_FAILED and never publish to memory.
    const failingStore = new DecisionStore(dir, {
      fs: {
        mkdir: async () => {},
        open: async (p, mode) => {
          if (String(p).endsWith('.tmp')) {
            const err = new Error('ENOSPC');
            err.code = 'ENOSPC';
            throw err;
          }
          return {
            writeFile: async () => {},
            close: async () => {},
          };
        },
        unlink: async () => {},
        stat: async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
        readFile: async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
      },
    });
    await assert.rejects(
      () => failingStore.registerLiveDecision({
        taskId: 'task-fail',
        connectionId: 'codex',
        requestId: 'req-fail',
        questions: [{ id: 'q1', question: 'Need choice' }],
      }),
      (err) => err instanceof DecisionStoreError && err.code === DECISION_CODES.persistFailed,
    );
    assert.equal(failingStore.getForTask('codex', 'task-fail'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Q05: conditional update (decisionId + revision) prevents concurrent double answers and supports idempotent retry', async () => {
  const dir = makeTempDir();
  try {
    const store = new DecisionStore(dir);
    const saved = await store.registerLiveDecision({
      taskId: 'task-2',
      connectionId: 'codex',
      requestId: 'req-2',
      questions: [{ id: 'q1', question: 'Keep old data format?' }],
    });

    const answersA = [{ id: 'q1', selected: ['Yes'] }];
    const answersB = [{ id: 'q1', selected: ['No'] }];

    const [r1, r2] = await Promise.allSettled([
      store.beginLiveAnswer({
        taskId: 'task-2',
        connectionId: 'codex',
        decisionId: saved.decisionId,
        requestId: 'req-2',
        expectedRevision: 1,
        idempotencyKey: 'idem-A',
        answers: answersA,
        answerSummary: 'Yes',
      }),
      store.beginLiveAnswer({
        taskId: 'task-2',
        connectionId: 'codex',
        decisionId: saved.decisionId,
        requestId: 'req-2',
        expectedRevision: 1,
        idempotencyKey: 'idem-B',
        answers: answersB,
        answerSummary: 'No',
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, DECISION_CODES.conflict);

    const winner = fulfilled[0].value.record;
    assert.equal(winner.status, DECISION_STATUSES.applying);
    const committed = await store.commitLiveAnswer({
      taskId: 'task-2',
      decisionId: saved.decisionId,
      outcome: 'applied',
      callId: 'call-2',
    });
    assert.equal(committed.status, DECISION_STATUSES.applied);
    assert.equal(committed.receipt.nativeEvidence.applied, true);

    // Same idempotencyKey + same answers returns original receipt idempotently.
    const winningKey = winner.receipt.idempotencyKey;
    const winningAnswers = winningKey === 'idem-A' ? answersA : answersB;
    const replay = await store.beginLiveAnswer({
      taskId: 'task-2',
      connectionId: 'codex',
      decisionId: saved.decisionId,
      requestId: 'req-2',
      idempotencyKey: winningKey,
      answers: winningAnswers,
    });
    assert.equal(replay.idempotent, true);
    assert.equal(replay.record.status, DECISION_STATUSES.applied);

    // Different answer with same idempotencyKey is refused.
    await assert.rejects(
      () => store.beginLiveAnswer({
        taskId: 'task-2',
        connectionId: 'codex',
        decisionId: saved.decisionId,
        requestId: 'req-2',
        idempotencyKey: winningKey,
        answers: [{ id: 'q1', selected: ['Different'] }],
      }),
      (err) => err.code === DECISION_CODES.conflict,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Q04/Q06/G02: startup recovery turns pending_live -> pending_offline, applying -> unknown, and preserves corrupted files as blocking', async () => {
  const dir = makeTempDir();
  try {
    const store1 = new DecisionStore(dir);
    const live = await store1.registerLiveDecision({
      taskId: 'task-live',
      connectionId: 'antigravity',
      requestId: 'req-live',
      questions: [{ id: 'q1', question: 'Confirm migration path' }],
    });
    const crashing = await store1.registerLiveDecision({
      taskId: 'task-crash',
      connectionId: 'antigravity',
      requestId: 'req-crash',
      questions: [{ id: 'q1', question: 'Confirm API change' }],
    });
    await store1.beginLiveAnswer({
      taskId: 'task-crash',
      connectionId: 'antigravity',
      decisionId: crashing.decisionId,
      requestId: 'req-crash',
      expectedRevision: 1,
      idempotencyKey: 'k-crash',
      answers: [{ id: 'q1', custom: 'ok' }],
    });
    // Simulate corrupted decision file for a third task.
    const corruptPath = join(dir, 'decisions', 'task-corrupt.json');
    writeFileSync(corruptPath, '{bad json', 'utf8');

    // Restart into a new store instance.
    const store2 = new DecisionStore(dir);
    const report = await store2.loadOnStartup();
    assert.equal(report.offlineCount, 1);
    assert.equal(report.unknownCount, 1);
    assert.equal(report.corruptedCount, 1);
    assert.ok(report.blockingTaskIds.includes('task-live'));
    assert.ok(report.blockingTaskIds.includes('task-crash'));
    assert.ok(report.blockingTaskIds.includes('task-corrupt'));

    // Corrupted file preserved untouched.
    assert.equal(readFileSync(corruptPath, 'utf8'), '{bad json');
    assert.equal(store2.blockingStatusForTask('task-corrupt').blocked, true);
    assert.equal(store2.blockingStatusForTask('task-corrupt').corrupted, true);

    // Offline item cannot be answered as live, must be resolved offline.
    await assert.rejects(
      () => store2.beginLiveAnswer({
        taskId: 'task-live',
        connectionId: 'antigravity',
        decisionId: live.decisionId,
        requestId: 'req-live',
        answers: [{ id: 'q1', custom: 'late' }],
      }),
      (err) => err.code === DECISION_CODES.offlineOnly,
    );

    // Unknown state blocks live replay AND blocks acceptance.
    assert.equal(store2.blockingStatusForTask('task-crash').blocked, true);
    assert.equal(store2.blockingStatusForTask('task-crash').unknownDecisions.length, 1);
    await assert.rejects(
      () => store2.beginLiveAnswer({
        taskId: 'task-crash',
        connectionId: 'antigravity',
        decisionId: crashing.decisionId,
        requestId: 'req-crash',
        answers: [{ id: 'q1', custom: 'retry' }],
      }),
      (err) => err.code === DECISION_CODES.stateUnknown,
    );

    // Cross-host isolation: codex cannot see antigravity's decisions.
    assert.equal(store2.listForConnection('codex').length, 0);
    assert.equal(store2.getForTask('codex', 'task-live'), null);
    assert.equal(store2.countOpenForConnection('antigravity'), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Q07: open decisions survive closed-decision pruning and resolve requires non-blocking reason', async () => {
  const dir = makeTempDir();
  try {
    let clock = 1_000_000;
    const store = new DecisionStore(dir, { now: () => clock });
    const openItem = await store.registerOfflineDecision({
      taskId: 'task-open',
      connectionId: 'claude-code',
      source: 'delivery-handoff',
      summary: 'Need user preference on fallback behavior',
      repoId: 'repo-a',
    });
    assert.equal(openItem.created, true);
    // Deduplication prevents duplicate delivery handoff entries.
    const dup = await store.registerOfflineDecision({
      taskId: 'task-open',
      connectionId: 'claude-code',
      source: 'delivery-handoff',
      summary: 'Need user preference on fallback behavior',
      repoId: 'repo-a',
    });
    assert.equal(dup.created, false);

    // mark_non_blocking requires a reason.
    await assert.rejects(
      () => store.resolveDecision({
        taskId: 'task-open',
        connectionId: 'claude-code',
        decisionId: openItem.record.decisionId,
        action: 'mark_non_blocking',
        note: '',
      }),
      (err) => err.code === DECISION_CODES.invalid,
    );

    const closedItem = await store.registerOfflineDecision({
      taskId: 'task-closed',
      connectionId: 'claude-code',
      source: 'delivery-handoff',
      summary: 'Old resolved item',
      repoId: 'repo-a',
    });
    await store.resolveDecision({
      taskId: 'task-closed',
      connectionId: 'claude-code',
      decisionId: closedItem.record.decisionId,
      expectedRevision: 1,
      action: 'record_decision',
      note: 'Handled in follow-up task',
    });

    clock += 90 * 24 * 60 * 60 * 1000;
    const pruned = await store.pruneClosedOlderThan(30 * 24 * 60 * 60 * 1000);
    assert.equal(pruned.removed, 1);
    assert.equal(store.countOpenForRepo('repo-a'), 1);
    assert.equal(store.blockingStatusForTask('task-open').blocked, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
