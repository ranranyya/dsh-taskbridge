// TB151-01: an oversized wait answer must never drop an already-applied failure
// acknowledgement or answer receipt.
//
// The audit reproduced this when `boundedJson` entered its last-resort rescue path
// and failed to re-attach `failureAck`. These tests drive the REAL production
// `tools/call` handler and `boundedJson` rescue paths (`rescueQuestion` and
// `rescueReceipt`) to verify both applied and refused ack verdicts survive verbatim.

import test from 'node:test';
import assert from 'node:assert/strict';

import { QuestionBridge } from '../src/runtime/questions.js';
import { TaskMonitor } from '../src/jobs/activity.js';
import {
  MAX_TOOL_TEXT_CHARS,
  boundedJson,
  createMcpServer,
} from '../src/mcp/server.js';

/** One confirmed repeated-failure reminder plus its acknowledgement. */
function deliveredFailure() {
  const now = 1_763_200_000_000;
  const task = {
    taskId: 'task-budget',
    state: 'running',
    phase: 'execute',
    createdAt: now,
    startedAt: now,
    endedAt: null,
    permission: { pending: null },
    question: { pending: null },
  };
  const monitor = new TaskMonitor(task, { repeatFailureThreshold: 3 });
  for (let index = 0; index < 3; index += 1) {
    monitor.onEvent({
      type: 'tool/call',
      data: { callId: `failure-${index}`, name: 'pwsh', arguments: '{"command":"npm test"}' },
    });
    monitor.onEvent({
      type: 'tool/result',
      data: {
        message: { role: 'tool', toolCallId: `failure-${index}`, isError: true, content: [] },
        error: { code: 'EACCES', message: 'same fixture failure' },
      },
    });
  }
  return { now, task, monitor };
}

/**
 * One LEGAL pending question set, produced by the production QuestionBridge.
 *
 * The questions carry EVERY field of the real question contract (`id`, `question`,
 * `header`, `detail`, `options`, `multiSelect`, `intent`) and the answer is the
 * bridge's own `publicView`, so the identity (`requestId`, `taskId`, `callId`,
 * `state`) is the production one.
 *
 * `intent` matters: a fixture that omitted it produced `undefined` in the raw
 * object, and `createMcpServer` refuses a value it cannot serialize
 * (`MCP_RESULT_UNSERIALIZABLE`) — the real HTTP wire never carries `undefined`
 * (JSON drops it), so such a fixture tested the in-process shape, not the transport.
 * The `callExecution` double below therefore also normalizes its answer through
 * `JSON.parse(JSON.stringify(...))` to model the real HTTP line format exactly.
 * @param {string} detail - one ordinary detail string (its size drives the rescue).
 * @returns {{ bridge: object, pending: object, close: () => void }} the published view.
 */
function legalQuestionSet(detail) {
  const bridge = new QuestionBridge({
    taskId: 'task-budget',
    timeoutMs: 60_000,
    logger: { warn() {} },
  });
  const asked = [
    {
      id: 'q-0',
      question: 'Which branch should the worker take?',
      header: 'Branch',
      detail,
      options: [
        { label: 'alpha', description: 'take the first branch' },
        { label: 'beta', description: 'take the second branch' },
      ],
      multiSelect: false,
      // Required by the native question contract; omitting it leaves `undefined` in
      // the raw object and is refused as un-serializable before any compression.
      intent: null,
    },
  ];
  const pending = bridge.publicView(bridge.createPending(asked, { callId: 'pending-call', turn: 1, step: 1, seq: 1 }));
  return { bridge, pending, close: () => bridge.dispose?.() };
}

/**
 * A LEGAL, oversized question set for the rescue rung.
 *
 * `QUESTION_BOUNDS` allows at most 24 questions and 8,000 detail characters each, so the
 * largest legal set is 24 questions × 8,000 chars ≈ 196K characters — well past the
 * 20,000-char tool-text bound while every question stays inside the production contract.
 * Each question is a separate, valid entry (not one long string repeated).
 * @returns {{ pending: object, close: () => void }} the published block plus cleanup.
 */
function oversizedQuestionSet() {
  const bridge = new QuestionBridge({ taskId: 'task-budget', timeoutMs: 60_000, logger: { warn() {} } });
  const asked = [];
  for (let index = 0; index < 24; index += 1) {
    asked.push({
      id: `q-${index}`,
      question: `Which branch should the worker take for module ${index}?`,
      header: `Module ${index}`,
      detail: `Detail for module ${index}: `.padEnd(8_000, 'x'),
      options: [
        { label: 'alpha', description: 'take the first branch' },
        { label: 'beta', description: 'take the second branch' },
      ],
      multiSelect: false,
      intent: null,
    });
  }
  const pending = bridge.publicView(bridge.createPending(asked, { callId: 'pending-call', turn: 1, step: 1, seq: 1 }));
  return { pending, close: () => bridge.dispose?.() };
}

/**
 * Run one real `delegate_wait` through the production handler.
 *
 * The `callExecution` double answers in the REAL transport shape: the observation is
 * round-tripped through `JSON.parse(JSON.stringify(...))` before it is returned, which
 * is exactly what the loopback HTTP hop does to a body. That matters for fixtures
 * whose raw object could carry `undefined`: JSON drops such members, and the server
 * refuses an un-serializable value with `MCP_RESULT_UNSERIALIZABLE`, which is an
 * artefact of the in-process fixture, not of the wire.
 * @param {object} options - `task`, `monitor`, `permission`, `question`, `ackFailureEventId`, `now`.
 * @returns {Promise<{ body: object, text: string, monitorAck: object }>} the answer.
 */
async function runWait(options) {
  let monitorAck = null;
  const server = createMcpServer({
    async callExecution(_route, payload) {
      monitorAck = options.monitor.ackFailureReport(payload.ackFailureEventId);
      const observation = {
        ok: true,
        reason: options.reason ?? 'question',
        task: options.task,
        permission: null,
        question: options.question ?? null,
        failure: null,
        activity: {},
        selfCheck: null,
        failureAck: monitorAck,
        wait: { waitedMs: 0 },
      };
      // Model the wire: the HTTP hop serializes the body, so `undefined` members are
      // gone before the server reads it (and nothing is invented).
      return JSON.parse(JSON.stringify(observation));
    },
    now: () => options.now,
    sleep: async () => {},
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const response = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'delegate_wait',
      arguments: { taskId: options.task.taskId, waitSeconds: 1, ackFailureEventId: options.ackFailureEventId },
    },
  });
  const text = response.result.content[0].text;
  return { body: JSON.parse(text), text, monitorAck };
}

test('TB151-01: a REFUSED ack is kept verbatim through the oversized question rescue, never rewritten as success', async () => {
  const { now, task, monitor } = deliveredFailure();
  const questionSet = oversizedQuestionSet();
  try {
    const delivered = await monitor.observe({ waitMs: 1 });
    const long = await runWait({ task, monitor, question: questionSet.pending, ackFailureEventId: 'deadbeefdeadbeef', now });
    assert.equal(long.monitorAck.acknowledged, false);
    assert.ok(long.text.length <= MAX_TOOL_TEXT_CHARS, `the answer fits the bound (${long.text.length})`);
    assert.equal(long.body.truncation?.truncated, true, 'the answer is genuinely a long rescue');
    assert.deepEqual(
      long.body.failureAck,
      { acknowledged: false, eventId: 'deadbeefdeadbeef', reason: 'unknown-event' },
      'the refusal fact survives compression exactly: same id, acknowledged false, same reason',
    );
    const stillPending = monitor.claimFailureReport();
    assert.ok(stillPending !== null, 'a refused ack never cleared the reminder');
    assert.equal(stillPending.eventId, delivered.failure.eventId);
  } finally {
    questionSet.close();
    monitor.dispose();
  }
});

test('TB151-01: rescueReceipt retains answerReceipt and failureAck when a non-question payload exceeds every stage', () => {
  const bloated = {
    ok: true,
    taskId: 'task-budget',
    state: 'running',
    phase: 'execute',
    reason: 'attention',
    actionable: true,
    answerReceipt: {
      receiptId: 'answer-1',
      taskId: 'task-budget',
      requestId: 'question-1',
      answers: [{ id: 'q-0', selected: ['alpha'] }],
      applied: true,
      confirmation: 'confirmed',
      grantsAccess: false,
    },
    failureAck: { acknowledged: true, eventId: 'evt-42', reason: null },
  };
  for (let i = 0; i < 400; i += 1) {
    bloated[`extraField_${i}`] = 'x'.repeat(120);
  }
  const bounded = boundedJson(bloated);
  assert.equal(bounded.isError, false);
  assert.ok(bounded.text.length <= MAX_TOOL_TEXT_CHARS, `rescued receipt fits bound (${bounded.text.length})`);
  const parsed = JSON.parse(bounded.text);
  assert.equal(parsed.truncation?.truncated, true);
  assert.equal(parsed.truncation?.fullResultIncluded, false);
  assert.deepEqual(parsed.failureAck, { acknowledged: true, eventId: 'evt-42', reason: null });
  assert.equal(parsed.answerReceipt?.receiptId, 'answer-1');
  assert.equal(parsed.answerReceipt?.applied, true);
  assert.equal(parsed.answerReceipt?.confirmation, 'confirmed');
  assert.equal(parsed.answerReceipt?.answersOmitted, true);
  assert.equal(parsed.answerReceipt?.answerCount, 1);
  assert.equal(parsed.answerReceipt?.grantsAccess, false);
});

test('TB151-01: a long question answer produced by the LEGAL QuestionBridge keeps the acknowledgement', async () => {
  // The question set is one ordinary question whose DETAIL is long: a legal
  // projection from the production bridge (every contract field present, including
  // `intent`), delivered in the real transport shape (serialized, so no `undefined`
  // member survives to trip `MCP_RESULT_UNSERIALIZABLE`). This case does NOT claim to
  // have driven `rescueQuestion()` specifically — the question block is bounded to
  // 16,000 chars before the rescue, so the whole-set path is not what a single long
  // detail exercises. What it pins is the observable contract: the ack verdict is not
  // lost when a question answer is compressed.
  const { now, task, monitor } = deliveredFailure();
  const questionSet = legalQuestionSet('The worker needs a decision about this long detail. '.repeat(60));
  try {
    const delivered = await monitor.observe({ waitMs: 1 });
    const answer = await runWait({
      task, monitor, question: questionSet.pending, ackFailureEventId: delivered.failure.eventId, now,
    });
    assert.equal(answer.body.ok, true, `the question answer is delivered (got ${answer.body.error?.code ?? 'ok'})`);
    assert.ok(answer.body.error === undefined, 'a serializable question answer is never refused as un-serializable');
    assert.ok(answer.text.length <= MAX_TOOL_TEXT_CHARS, `the answer fits the bound (${answer.text.length})`);
    // An ordinary single-question answer may well fit whole; when it was compressed the
    // truncation record is present, and either way the ack verdict must survive.
    if (answer.body.truncation?.truncated === true) {
      assert.equal(answer.body.truncation.fullResultIncluded, false);
    }
    // `grantsAccess: false` is published where the answer is a question answer; the
    // field is asserted only when it is present, never invented.
    if (answer.body.grantsAccess !== undefined) assert.equal(answer.body.grantsAccess, false);
    assert.ok(answer.monitorAck?.acknowledged === true, 'the engine really applied the acknowledgement');
    assert.deepEqual(
      answer.body.failureAck,
      { acknowledged: true, eventId: delivered.failure.eventId, reason: null },
      'the question answer keeps the applied acknowledgement verbatim',
    );
  } finally {
    questionSet.close();
    monitor.dispose();
  }
});

// ---------------------------------------------------------------------------
// The FINAL `MCP_RESULT_OVER_BUDGET` refusal: NOT REPRODUCED here.
//
// No assertion is written for it, and no claim is made that it is unreachable. What
// this file can honestly state:
//   * the audit's independent reproduction only covered the permission-rescue case
//     (a 7,015-char command / 14,072-char projected operation), which is repaired;
//   * reaching the final refusal needs an answer whose CRITICAL fields alone exceed
//     the tool-text bound, and the argument bounds alone do NOT prove that cannot
//     happen: JSON escaping of the published strings, the number of pending requests
//     in one answer, and the identity fields all change the measured size. A
//     "first rescue rung always fits" argument was tried and is not sound for that
//     reason, so it is not used.
//   * the fix nevertheless carries the verdict on that path (`minimalFailureAck` in
//     the `MCP_RESULT_OVER_BUDGET` identity block) as defence in depth; that code is
//     NOT claimed to be covered by a test.
// The two constants below are recorded as the bounds this reasoning depends on, so a
// future change to them re-opens the question.
test('TB151-01: the production bounds this refusal analysis refers to are recorded', () => {
  assert.equal(MAX_TOOL_TEXT_CHARS, 20_000, 'the tool-text bound the analysis refers to');
});

// ---------------------------------------------------------------------------
// The QUESTION rescue rung, driven directly.
//
// The long-question case above asked ONE question, whose block fits the 16,000-character
// wire budget, so an ordinary stage already fitted and the rescue never ran. This case
// uses the LARGEST set the production QuestionBridge accepts (24 questions × 8,000 detail
// characters, each question a valid separate entry) so the serialized block alone is far
// past the 20,000-character tool-text bound: no stage fits, and `rescueQuestion` runs.
// No internal is stubbed and no bound is redefined.
test('TB151-01: an answer too large for every stage is rescued by the QUESTION rung, keeping the ack verdict', async () => {
  const { now, task, monitor } = deliveredFailure();
  const questionSet = oversizedQuestionSet();
  try {
    const delivered = await monitor.observe({ waitMs: 1 });
    const answer = await runWait({
      task, monitor, question: questionSet.pending, ackFailureEventId: delivered.failure.eventId, now,
    });
    assert.equal(answer.body.ok, true, `the answer was delivered (got ${answer.body.error?.code ?? 'ok'})`);
    assert.ok(answer.text.length <= MAX_TOOL_TEXT_CHARS, `the answer fits the bound (${answer.text.length})`);
    // Reaching this rung is observable: the answer states it is a truncation.
    assert.equal(answer.body.truncation?.truncated, true, 'the answer was compressed to reach this rung');
    assert.equal(answer.body.truncation.fullResultIncluded, false);
    const question = answer.body.question;
    assert.ok(question !== null && typeof question === 'object', 'the question block survived the rescue');
    // Both rungs are legal: the block fit 16,000 whole, or it was replaced by an explicit
    // omission. A SILENT cut is the thing that must never happen.
    if (question.questionsOmitted === true) {
      assert.deepEqual(question.questions, [], 'an omission carries no question text at all');
      assert.equal(question.questionAnswerable, false);
      assert.equal(question.reason, 'question-too-large');
      assert.equal(question.questionCount, 24, 'and still states how many were asked');
    } else {
      assert.ok(Array.isArray(question.questions) && question.questions.length > 0);
      assert.equal(answer.body.questionAnswerable, true);
    }
    assert.equal(answer.body.grantsAccess, false, 'a question answer never grants access');
    // The point of the fix: the applied acknowledgement must arrive verbatim on this rung.
    assert.ok(answer.monitorAck?.acknowledged === true, 'the engine really applied the acknowledgement');
    assert.deepEqual(
      answer.body.failureAck,
      { acknowledged: true, eventId: delivered.failure.eventId, reason: null },
      'the RESCUED question answer keeps the applied acknowledgement verbatim',
    );
  } finally {
    questionSet.close();
    monitor.dispose();
  }
});
