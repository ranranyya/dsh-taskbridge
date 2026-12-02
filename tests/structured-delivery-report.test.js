import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DELIVERY_REPORT_TOOL_NAME,
  buildDeliveryReportTool,
  extractFailureExcerpt,
  parseWorkerHandoff,
  validateDeliveryReportArgs,
} from '../src/jobs/delivery-report.js';
import { TaskMonitor } from '../src/jobs/activity.js';
import { driveAgent, RUN_OUTCOMES } from '../src/runtime/agent-runner.js';
import { createMcpServer } from '../src/mcp/server.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('validateDeliveryReportArgs enforces strict schema, redacts secrets, and rejects empty/malformed payloads', () => {
  const valid = validateDeliveryReportArgs({
    completed: ['Implemented patmatch and new_document', '  '],
    checks: ['pytest tests/test_util -q: 134 passed'],
    problems: ['C/C++ domain ASTDeclaration._stringify missing; blocks test_html_download'],
    needsHostDecision: ['Authorize expanding scope to sphinx/domains/c/_ast.py?'],
  });
  assert.equal(valid.source, 'tool');
  assert.deepEqual(valid.completed, ['Implemented patmatch and new_document']);
  assert.deepEqual(valid.checks, ['pytest tests/test_util -q: 134 passed']);
  assert.deepEqual(valid.problems, ['C/C++ domain ASTDeclaration._stringify missing; blocks test_html_download']);
  assert.deepEqual(valid.needsHostDecision, ['Authorize expanding scope to sphinx/domains/c/_ast.py?']);

  // Secret redaction
  const redacted = validateDeliveryReportArgs({
    completed: ['Checked Authorization: Bearer sk-secret-1234567890abcdef'],
    checks: [],
    problems: ['None'],
    needsHostDecision: ['无'],
  });
  assert.doesNotMatch(redacted.completed[0], /sk-secret-1234567890abcdef/u);
  assert.deepEqual(redacted.problems, []);
  assert.deepEqual(redacted.needsHostDecision, []);

  // Strict rejections
  assert.throws(() => validateDeliveryReportArgs(null), /requires an object/u);
  assert.throws(() => validateDeliveryReportArgs({ completed: ['x'], checks: [], problems: [] }), /requires "needsHostDecision"/u);
  assert.throws(() => validateDeliveryReportArgs({ completed: ['x'], checks: [], problems: [], needsHostDecision: [], extra: 1 }), /unknown field/u);
  assert.throws(() => validateDeliveryReportArgs({ completed: 'not-array', checks: [], problems: [], needsHostDecision: [] }), /must be an array/u);
  assert.throws(() => validateDeliveryReportArgs({ completed: [123], checks: [], problems: [], needsHostDecision: [] }), /must be a string/u);
  assert.throws(() => validateDeliveryReportArgs({ completed: [], checks: ['ok'], problems: [], needsHostDecision: [] }), /at least one item in "completed" or "problems"/u);
});

test('extractFailureExcerpt and TaskMonitor.observedFailures capture unresolved failures and clear them on pass', () => {
  const pyOut = [
    '============================= short test summary info =============================',
    'FAILED tests/test_builders/test_build_html.py::test_html_download - AttributeError: ASTDeclaration._stringify',
    'FAILED tests/test_builders/test_build_html.py::test_toctree_multiple_parents - AssertionError: mismatch',
    '2 failed, 134 passed in 9.12s',
  ].join('\n');
  const parsed = extractFailureExcerpt(pyOut);
  assert.equal(parsed.failedCases.length, 2);
  assert.match(parsed.excerpt, /test_html_download/u);
  assert.match(parsed.excerpt, /2 failed, 134 passed/u);

  const monitor = new TaskMonitor({ taskId: 't-obs', state: 'running', startedAt: 1000 }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
  // Failing pytest run recorded
  monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c1', arguments: { command: 'pytest -q tests/test_builders/test_build_html.py' } } });
  monitor.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 1, toolCall: { callId: 'c1' } } });
  monitor.onEvent({ type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', content: [{ type: 'text', text: pyOut }] } } });

  const afterFail = monitor.observedFailures();
  assert.equal(afterFail.length, 1);
  assert.equal(afterFail[0].exitCode, 1);
  assert.equal(afterFail[0].failedCases.length, 2);
  assert.match(afterFail[0].excerpt, /ASTDeclaration\._stringify/u);

  // Re-running the same command with exit 0 clears the failure automatically
  monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c2', arguments: { command: 'pytest -q tests/test_builders/test_build_html.py' } } });
  monitor.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 0, toolCall: { callId: 'c2' } } });
  monitor.onEvent({ type: 'tool/result', data: { callId: 'c2', message: { toolCallId: 'c2', content: [{ type: 'text', text: '136 passed in 8.0s' }] } } });
  assert.deepEqual(monitor.observedFailures(), []);
  monitor.dispose();
});

test('driveAgent mounts per-agent submit_delivery_report, enforces delivery gate once, unregisters on exit, and falls back cleanly', async () => {
  function makeToolHarness({ withTools, turnBehavior }) {
    const followups = [];
    let listeners = [];
    let registeredTool = null;
    let unregistered = false;
    const events = [];
    const session = {
      id: 'session-delivery',
      append(type, data) {
        events.push({ type, data });
      },
    };
    const agent = {
      id: 'session-delivery',
      session,
      ctx: {
        on(eventName, fn) {
          listeners.push({ eventName, fn });
          return () => { listeners = listeners.filter((l) => l.fn !== fn); };
        },
        ...(withTools ? {
          tools: {
            register(def) {
              registeredTool = def;
              return () => { unregistered = true; };
            },
          },
        } : {}),
      },
      model: {
        current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
        select: () => {},
      },
      followup(msg) {
        followups.push(msg.content[0].text);
      },
      async whenIdle() {
        const turnIndex = followups.length - 1;
        if (turnIndex < 0) return;
        const emit = (ev) => {
          for (const l of listeners) {
            if (l.eventName === 'session/event') l.fn(ev);
          }
        };
        await turnBehavior(turnIndex, emit, () => registeredTool);
      },
      abort() {},
    };
    const deps = {
      agents: { create: () => agent },
      agentPresets: { mount: () => {} },
      policyServices: () => ({
        sandboxPolicy: {
          resolve: () => ({ mode: 'workspace-write', workspaceRoot: ROOT }),
        },
        approval: {
          effectivePolicy: () => 'never',
          request: async () => ({ outcome: 'rejected' }),
        },
        agentTeams: null,
      }),
    };
    return { deps, agent, followups, isUnregistered: () => unregistered, getTool: () => registeredTool };
  }

  // Case A: Worker omits tool on turn 0 -> delivery gate nudges once -> worker submits tool-only report on turn 1
  const hA = makeToolHarness({
    withTools: true,
    turnBehavior: async (turn, emit, getTool) => {
      if (turn === 0) {
        emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Finished editing files.' }] } } });
        emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      } else {
        const tool = getTool();
        assert.equal(tool.name, DELIVERY_REPORT_TOOL_NAME);
        const reply = await tool.execute({
          completed: ['Updated sphinx/util/matching.py'],
          checks: ['134/134 regression passed'],
          problems: ['C/C++ domain AST missing'],
          needsHostDecision: ['Expand scope to sphinx/domains/c/_ast.py?'],
        });
        assert.match(reply, /Delivery report recorded/u);
        // Even with NO extra assistant text on turn 1, deliveryReport counts as completed output
        emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      }
    },
  });
  const resA = await driveAgent(hA.deps, {
    prompt: 'Do task',
    cwd: ROOT,
    delegated: true,
    selection: { providerRoute: 'deepseek', model: 'deepseek-chat' },
    placement: { kind: 'new', reused: false, agent: hA.agent, sessionId: 'session-delivery', workspaceId: 'ws-1' },
  });
  assert.equal(resA.outcome, RUN_OUTCOMES.completed);
  assert.equal(hA.followups.length, 2, 'delivery gate triggered exactly 1 follow-up');
  assert.match(hA.followups[1], /Delivery gate:.*submit_delivery_report/u);
  assert.equal(hA.isUnregistered(), true, 'per-agent delivery tool must be unregistered in finally');
  assert.equal(resA.handoff?.source, 'tool');
  assert.deepEqual(resA.handoff?.problems, ['C/C++ domain AST missing']);
  assert.deepEqual(resA.handoff?.needsHostDecision, ['Expand scope to sphinx/domains/c/_ast.py?']);

  // Case B: Runtime lacks agent.ctx.tools -> falls back cleanly to structured markdown parsing
  const hB = makeToolHarness({
    withTools: false,
    turnBehavior: async (_turn, emit) => {
      emit({
        type: 'assistant/message',
        data: {
          message: {
            content: [{
              type: 'text',
              text: [
                '## Completed',
                '- Fixed matching.py',
                '## Checks',
                '- pytest 134 passed',
                '## Problems',
                '- C AST missing',
                '## Needs Host Decision',
                '- Allow editing sphinx/domains/c/_ast.py',
              ].join('\n'),
            }],
          },
        },
      });
      emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
  });
  const resB = await driveAgent(hB.deps, {
    prompt: 'Do task',
    cwd: ROOT,
    delegated: true,
    selection: { providerRoute: 'deepseek', model: 'deepseek-chat' },
    placement: { kind: 'new', reused: false, agent: hB.agent, sessionId: 'session-delivery', workspaceId: 'ws-1' },
  });
  assert.equal(resB.outcome, RUN_OUTCOMES.completed);
  assert.equal(hB.followups.length, 1);
  assert.equal(resB.handoff?.source, 'markdown');
  assert.deepEqual(resB.handoff?.completed, ['Fixed matching.py']);
  assert.deepEqual(resB.handoff?.problems, ['C AST missing']);
  assert.deepEqual(resB.handoff?.needsHostDecision, ['Allow editing sphinx/domains/c/_ast.py']);
});

test('delegate_result({ compact: true }) surfaces unified task.delivery with objective failures and structured handoff', async () => {
  const server = createMcpServer({
    callExecution: async () => ({
      ok: true,
      task: {
        taskId: 'task-deliv-1',
        state: 'awaiting-host-review',
        phase: 'review',
        diff: { files: ['a.py'], fileCount: 1, patchText: '+'.repeat(4000) },
        execution: {
          outcome: 'completed',
          text: 'long narration '.repeat(400),
          finalText: 'Done with blockers.',
          verification: { status: 'failed', editsObserved: 3, testRuns: 2, lastTestExitCode: 1, gateRetries: 1 },
          observedFailures: [{ command: 'pytest -q', exitCode: 1, failedCases: ['test_html_download'], excerpt: 'AttributeError: ASTDeclaration._stringify' }],
          handoff: {
            source: 'tool',
            completed: ['Implemented core interfaces'],
            checks: ['134/134 regression passed'],
            problems: ['C AST missing'],
            needsHostDecision: ['Expand scope to C domain?'],
          },
        },
        permission: {
          bridged: true,
          summary: { policyAllowed: 5, policyRejected: 1, commanderDecided: 0 },
          evidence: [{ requestId: 'p1', toolName: 'pwsh', decidedBy: 'policy-reject', outcome: 'rejected', decisionReason: 'Blocked preamble' }],
        },
      },
    }),
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const res = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-deliv-1', compact: true, includeDiff: false } },
  });
  const body = JSON.parse(res.result.content[0].text);
  assert.equal(body.ok, true);
  assert.equal(body.task.execution.textMode, 'structured-handoff');
  assert.equal(body.task.delivery.changedFileCount, 1);
  assert.equal(body.task.delivery.verification.status, 'failed');
  assert.equal(body.task.delivery.observedFailures[0].failedCases[0], 'test_html_download');
  assert.equal(body.task.delivery.permissionBlocks[0].decidedBy, 'policy-reject');
  assert.equal(body.task.delivery.handoff.source, 'tool');
  assert.deepEqual(body.task.delivery.handoff.needsHostDecision, ['Expand scope to C domain?']);
  assert.ok(res.result.content[0].text.length < 3000);
});

test('parseWorkerHandoff ignores ordinary single-heading prose and parses Chinese section headers cleanly', () => {
  assert.equal(parseWorkerHandoff('# Just a title\nSome text without structured sections.'), null);
  const zh = parseWorkerHandoff([
    '## 完成结果',
    '- 恢复了 12 个核心接口',
    '## 出现的问题',
    '- C/C++ AST 被大面积遮蔽，阻断 test_html_download',
    '## 需宿主裁决',
    '- 是否授权扩圈补齐 sphinx/domains/c/_ast.py',
  ].join('\n'));
  assert.equal(zh?.source, 'markdown');
  assert.deepEqual(zh?.completed, ['恢复了 12 个核心接口']);
  assert.deepEqual(zh?.problems, ['C/C++ AST 被大面积遮蔽，阻断 test_html_download']);
  assert.deepEqual(zh?.needsHostDecision, ['是否授权扩圈补齐 sphinx/domains/c/_ast.py']);
});
