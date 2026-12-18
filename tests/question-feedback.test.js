// TaskBridge 2.0 durable question & decision feedback contract:
// - Ordinary task questions persist through `onBeforePending` before becoming live.
// - Persistence failure blocks publication cleanly (`QUESTION_PERSIST_FAILED`).
// - Approval-intent questions are refused with `QUESTION_APPROVAL_INTENT` without
//   redirecting to the retired per-call permission channel.
// - Answers apply once, deliver to the waiting worker, and never grant access.
// - Deadlines clamp to the earliest of native wait deadline and bridge timeout.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  QuestionBridge,
  QUESTION_CODES,
} from '../src/runtime/questions.js';
import { DecisionStore } from '../src/jobs/decision-store.js';
import { cleanup, makeTempDir } from './helpers/fakes.js';

function sessionWithQuestionCall(callId = 'call-q1') {
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'tool/call', data: { callId, name: 'ask_user_question', arguments: '{}', turn: 1, step: 1 } },
  ];
  return {
    id: 'session-qfb',
    header: { cwd: 'C:\\work' },
    seq: events.length,
    eventAt: (index) => events[index],
  };
}

test('live question persists via DecisionStore BEFORE publishing, and answers deliver once with grantsAccess=false', async (t) => {
  const dir = await makeTempDir();
  t.after(() => cleanup(dir));
  const store = new DecisionStore(dir);
  await store.loadOnStartup();
  const order = [];
  const bridge = new QuestionBridge({
    taskId: 'task-qfb-1',
    timeoutMs: 60_000,
    onBeforePending: async (pending) => {
      order.push('persist');
      const record = await store.registerLiveDecision({
        taskId: 'task-qfb-1',
        connectionId: 'local-mcp',
        requestId: pending.requestId,
        callId: pending.callId,
        category: 'user_choice',
        summary: pending.questions[0].question,
        questions: pending.questions,
        liveDeadlineAt: pending.liveDeadlineAt,
      });
      return { decisionId: record.decisionId, revision: record.revision, category: record.category };
    },
    onPending: (view) => {
      order.push(`publish:${view.decisionId}`);
    },
  });
  const agent = { id: 'session-qfb', session: sessionWithQuestionCall('call-q1') };
  bridge.arm(agent);
  try {
    const waiting = bridge.answer({
      agent,
      callId: 'call-q1',
      questions: [{
        id: 'fmt',
        question: 'Which output format should be used?',
        detail: 'JSON is machine-readable; table is human-friendly.',
        options: [
          { label: 'JSON', description: 'Structured output' },
          { label: 'Table', description: 'Aligned columns' },
        ],
        multiSelect: false,
      }],
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const pending = bridge.pendingView();
    assert.ok(pending !== null);
    assert.equal(pending.grantsAccess, false);
    assert.ok(typeof pending.decisionId === 'string');
    assert.equal(pending.decisionRevision, 1);
    assert.deepEqual(order, ['persist', `publish:${pending.decisionId}`]);

    const receipt = bridge.decide({
      requestId: pending.requestId,
      answers: [{ id: 'fmt', selected: ['JSON'], custom: 'pretty-printed' }],
    });
    assert.ok(receipt !== null && typeof receipt === 'object');
    assert.equal(pending.grantsAccess, false);
    const workerReply = await waiting;
    assert.deepEqual(workerReply.answers[0].selected, ['JSON']);
    assert.equal(workerReply.answers[0].custom, 'pretty-printed');

    assert.throws(
      () => bridge.decide({ requestId: pending.requestId, answers: [{ id: 'fmt', selected: ['Table'] }] }),
      { code: QUESTION_CODES.alreadyAnswered },
    );
  } finally {
    bridge.dispose();
    store.dispose();
  }
});

test('persistence failure blocks question publication cleanly (fail-closed, no silent drop)', async () => {
  let published = false;
  const bridge = new QuestionBridge({
    taskId: 'task-qfb-fail',
    timeoutMs: 60_000,
    onBeforePending: async () => {
      throw new Error('disk full');
    },
    onPending: () => {
      published = true;
    },
  });
  const agent = { id: 'session-qfb', session: sessionWithQuestionCall('call-q2') };
  bridge.arm(agent);
  try {
    await assert.rejects(
      bridge.answer({
        agent,
        callId: 'call-q2',
        questions: [{
          id: 'q1',
          question: 'Continue with migration?',
          options: [{ label: 'Yes' }, { label: 'No' }],
          multiSelect: false,
        }],
      }),
      { code: QUESTION_CODES.persistFailed },
    );
    assert.equal(published, false, 'unpersisted question must never be published');
    assert.equal(bridge.pendingView(), null);
  } finally {
    bridge.dispose();
  }
});

test('approval-intent question is refused promptly without directing to retired permission channel', async () => {
  const bridge = new QuestionBridge({ taskId: 'task-qfb-approval', timeoutMs: 60_000 });
  const agent = { id: 'session-qfb', session: sessionWithQuestionCall('call-q3') };
  bridge.arm(agent);
  try {
    await assert.rejects(
      bridge.answer({
        agent,
        callId: 'call-q3',
        questions: [{
          id: 'perm',
          question: 'Please approve running rm -rf outside workspace',
          intent: { kind: 'approval' },
          options: [{ label: 'Approve' }, { label: 'Deny' }],
          multiSelect: false,
        }],
      }),
      (err) => {
        assert.equal(err.code, QUESTION_CODES.approvalIntent);
        assert.doesNotMatch(err.details?.hint ?? '', /delegate_permission_decide|permission channel/iu);
        assert.match(err.details?.hint ?? '', /native DSH review/iu);
        return true;
      },
    );
    assert.equal(bridge.pendingView(), null);
  } finally {
    bridge.dispose();
  }
});

test('question deadline clamps to the earliest of native wait deadline and bridge timeout', async () => {
  const now = Date.now();
  const nativeDeadlineAt = now + 80;
  const bridge = new QuestionBridge({ taskId: 'task-qfb-deadline', timeoutMs: 30_000 });
  const agent = { id: 'session-qfb', session: sessionWithQuestionCall('call-q4') };
  bridge.arm(agent);
  try {
    const waiting = bridge.answer({
      agent,
      callId: 'call-q4',
      wait: { deadlineAt: nativeDeadlineAt },
      questions: [{
        id: 'choice',
        question: 'Proceed?',
        options: [{ label: 'Yes' }, { label: 'No' }],
        multiSelect: false,
      }],
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const pending = bridge.pendingView();
    assert.ok(pending !== null);
    assert.ok(pending.liveDeadlineAt <= nativeDeadlineAt, 'clamped to native deadline');
    await assert.rejects(waiting, { code: 'ASK_TIMED_OUT' });
  } finally {
    bridge.dispose();
  }
});
