import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DELIVERY_REPORT_TOOL_NAME,
  MAX_HANDOFF_SUMMARY_CHARS,
  buildDeliveryReportTool,
  extractFailureExcerpt,
  normalizeHandoffRecord,
  parseWorkerHandoff,
  validateDeliveryReportArgs,
} from '../src/jobs/delivery-report.js';
import { TaskMonitor } from '../src/jobs/activity.js';
import { driveAgent, RUN_OUTCOMES } from '../src/runtime/agent-runner.js';
import { createMcpServer } from '../src/mcp/server.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('validateDeliveryReportArgs enforces concise Option-A schema (600-char summary), redacts secrets, and keeps legacy history compatible', () => {
  const valid = validateDeliveryReportArgs({
    summary: 'Implemented patmatch and new_document; pytest tests/test_util -q passed 134/134.',
    problems: ['C/C++ domain ASTDeclaration._stringify missing; blocks test_html_download'],
    needsHostDecision: ['Authorize expanding scope to sphinx/domains/c/_ast.py?'],
  });
  assert.equal(valid.source, 'tool');
  assert.equal(valid.summary, 'Implemented patmatch and new_document; pytest tests/test_util -q passed 134/134.');
  assert.deepEqual(valid.problems, ['C/C++ domain ASTDeclaration._stringify missing; blocks test_html_download']);
  assert.deepEqual(valid.needsHostDecision, ['Authorize expanding scope to sphinx/domains/c/_ast.py?']);

  // Tool schema explicitly instructs leading summary with verification commands and pass/fail counts
  const toolDef = buildDeliveryReportTool({ onReport: () => {} });
  assert.match(toolDef.description, /pass\/fail counts FIRST/u);
  assert.match(toolDef.parameters.properties.summary.description, /start with actual check command\(s\) and pass\/fail counts/u);

  // 600-char summary cap
  const overlong = validateDeliveryReportArgs({
    summary: '中'.repeat(680),
    problems: [],
    needsHostDecision: [],
  });
  assert.equal(overlong.summary.length, MAX_HANDOFF_SUMMARY_CHARS);
  assert.equal(MAX_HANDOFF_SUMMARY_CHARS, 600);
  assert.ok(overlong.summary.endsWith('…'));

  // Secret redaction & placeholder filtering
  const redacted = validateDeliveryReportArgs({
    summary: 'Checked Authorization: Bearer sk-secret-1234567890abcdef and ran unit tests.',
    problems: ['None'],
    needsHostDecision: ['无'],
  });
  assert.doesNotMatch(redacted.summary, /sk-secret-1234567890abcdef/u);
  assert.deepEqual(redacted.problems, []);
  assert.deepEqual(redacted.needsHostDecision, []);

  // Strict rejections
  assert.throws(() => validateDeliveryReportArgs(null), /requires an object/u);
  assert.throws(() => validateDeliveryReportArgs({ summary: 'x', problems: [] }), /requires "needsHostDecision"/u);
  assert.throws(() => validateDeliveryReportArgs({ summary: 'x', problems: [], needsHostDecision: [], extra: 1 }), /unknown field/u);
  assert.throws(() => validateDeliveryReportArgs({ summary: ['not-string'], problems: [], needsHostDecision: [] }), /must be a string/u);
  assert.throws(() => validateDeliveryReportArgs({ summary: '   ', problems: [], needsHostDecision: [] }), /non-empty "summary"/u);
  assert.throws(() => validateDeliveryReportArgs({ summary: '无', problems: [], needsHostDecision: [] }), /non-empty "summary"/u);
  assert.throws(() => validateDeliveryReportArgs({ summary: 'ok', problems: 'not-array', needsHostDecision: [] }), /must be an array/u);
  assert.throws(() => validateDeliveryReportArgs({ summary: 'ok', problems: [123], needsHostDecision: [] }), /must be a string/u);

  // Legacy history.json records remain readable via normalizeHandoffRecord
  const legacy = normalizeHandoffRecord({
    source: 'tool',
    completed: ['Implemented phase 1'],
    checks: ['npm test 75/75 pass'],
    problems: [],
    needsHostDecision: [],
  });
  assert.equal(legacy?.source, 'tool');
  assert.deepEqual(legacy?.completed, ['Implemented phase 1']);
  assert.deepEqual(legacy?.checks, ['npm test 75/75 pass']);
  assert.equal(legacy?.summary, 'Implemented phase 1; npm test 75/75 pass');
  const oldReport = {
    source: 'tool', completed: Array.from({ length: 10 }, (_, i) => `Completed ${i}`),
    checks: Array.from({ length: 8 }, (_, i) => `Check ${i}`),
    problems: Array.from({ length: 10 }, (_, i) => `Problem ${i}: ${'x'.repeat(250)}`),
    needsHostDecision: Array.from({ length: 6 }, (_, i) => `Decision ${i}`),
  };
  const restored = normalizeHandoffRecord(oldReport);
  for (const key of ['completed', 'checks', 'problems', 'needsHostDecision']) assert.deepEqual(restored[key], oldReport[key]);
  assert.deepEqual(normalizeHandoffRecord(restored), restored);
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

  const monitor = new TaskMonitor({ taskId: 't-obs', state: 'running', startedAt: 1000, executionPath: ROOT }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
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
          summary: 'Updated sphinx/util/matching.py; 134/134 regression passed.',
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
  assert.equal(resA.handoff?.summary, 'Updated sphinx/util/matching.py; 134/134 regression passed.');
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

  // A report submitted before a verification follow-up must be refreshed before final delivery.
  const hC = makeToolHarness({
    withTools: true,
    turnBehavior: async (turn, emit, getTool) => {
      if (turn !== 1) await getTool().execute({
        summary: turn === 0 ? 'Implemented interfaces; check failed.' : 'Implemented interfaces and fixed checks; 12/12 passed.',
        problems: turn === 0 ? ['Check failed'] : [], needsHostDecision: [],
      });
      else emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Fixed check; 12 passed.' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
  });
  let gateCalls = 0;
  const resC = await driveAgent(hC.deps, {
    prompt: 'Do task', cwd: ROOT, delegated: true,
    selection: { providerRoute: 'deepseek', model: 'deepseek-chat' },
    placement: { kind: 'new', reused: false, agent: hC.agent, sessionId: 'session-delivery', workspaceId: 'ws-1' },
    verificationGate: () => ++gateCalls === 1 ? { allow: false, followupPrompt: 'Fix and rerun checks.' } : { allow: true },
  });
  assert.equal(hC.followups.length, 3);
  assert.match(hC.followups[1], /submit_delivery_report.*full task outcome/u);
  assert.match(hC.followups[2], /Delivery gate:/u);
  assert.equal(resC.handoff.summary, 'Implemented interfaces and fixed checks; 12/12 passed.');
  assert.deepEqual(resC.handoff.problems, []);

  const hD = makeToolHarness({
    withTools: true,
    turnBehavior: async (turn, emit, getTool) => {
      if (turn !== 1) await getTool().execute({
        summary: turn === 0 ? 'Implemented interfaces.' : 'Implemented interfaces and repaired registered check.',
        problems: [], needsHostDecision: [],
      });
      else emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Registered check repaired.' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
  });
  const attempts = [];
  const resD = await driveAgent(hD.deps, {
    prompt: 'Do task', cwd: ROOT, delegated: true,
    selection: { providerRoute: 'deepseek', model: 'deepseek-chat' },
    placement: { kind: 'new', reused: false, agent: hD.agent, sessionId: 'session-delivery', workspaceId: 'ws-1' },
    verifyDelivery: ({ attempt }) => {
      attempts.push(attempt);
      return attempt === 0 ? { status: 'failed', repairable: true, checks: [{ status: 'failed', command: 'npm test' }] }
        : { status: 'passed', checks: [] };
    },
  });
  assert.deepEqual(attempts, [0, 1]);
  assert.equal(hD.followups.length, 3);
  assert.match(hD.followups[1], /submit_delivery_report.*summary, problems, needsHostDecision/u);
  assert.match(hD.followups[2], /Delivery gate:/u);
  assert.equal(resD.handoff.summary, 'Implemented interfaces and repaired registered check.');
});

test('delegate_result({ compact: true }) surfaces single deduplicated delivery.handoff without chat prose and preserves key fields in >6000B fallback', async () => {
  const server = createMcpServer({
    callExecution: async () => ({
      ok: true,
      task: {
        taskId: 'task-deliv-1',
        state: 'awaiting-host-review',
        phase: 'review',
        conversation: { workspaceId: 'ws-kanban', sessionId: 'sess-kanban-1' },
        diff: { files: ['a.py'], fileCount: 1, patchText: '+'.repeat(4000) },
        execution: {
          outcome: 'completed',
          text: 'long narration '.repeat(400),
          finalText: 'Done with blockers and long markdown tables for the chat window.',
          verification: { status: 'failed', editsObserved: 3, testRuns: 2, lastTestExitCode: 1, gateRetries: 1 },
          observedFailures: [{ command: 'pytest -q', exitCode: 1, failedCases: ['test_html_download'], excerpt: 'AttributeError: ASTDeclaration._stringify' }],
          handoff: {
            source: 'tool',
            summary: 'Implemented core interfaces; 134/134 regression passed.',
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
  assert.equal(body.task.execution.text, '', 'chat-box prose must be omitted when structured delivery.handoff is present');
  assert.equal(body.task.execution.handoff, undefined, 'handoff must not be duplicated under execution');
  assert.equal(body.task.delivery.changedFileCount, 1);
  assert.equal(body.task.execution.verification.status, 'failed');
  assert.equal(body.task.execution.observedFailures[0].failedCases[0], 'test_html_download');
  assert.equal(body.task.permission.nonAutoDecisions[0].decidedBy, 'policy-reject');
  assert.equal(body.task.delivery.handoff.source, 'tool');
  assert.equal(body.task.delivery.handoff.summary, 'Implemented core interfaces; 134/134 regression passed.');
  assert.deepEqual(body.task.delivery.handoff.needsHostDecision, ['Expand scope to C domain?']);
  assert.ok(res.result.content[0].text.length < 3000);

  // Even when a huge task exceeds 6000B and enters buildFallback, handoff, diff.files, permission.summary, and sessionId survive
  let verbose = false;
  const longNote = (i, length) => `${i} ${'中文测试结果已复核'.repeat(length)}`.slice(0, length);
  const hugeServer = createMcpServer({
    callExecution: async () => ({
      ok: true,
      task: {
        taskId: 'task-deliv-huge',
        state: 'awaiting-host-review',
        phase: 'review',
        sourcePath: 'E:\\TaskBridge\\fixture\\tsumiki-kanban',
        executionWorkspacePath: 'E:\\TaskBridge\\fixture\\tsumiki-kanban',
        isolation: 'shared',
        conversation: { workspaceId: 'ws-kanban', sessionId: 'sess-kanban-huge' },
        diff: {
          files: Array.from({ length: 20 }, (_, i) => `src/very-long-module-name-${i}/implementation-detail-${i}.mjs`),
          fileCount: 20,
          candidate: { digest: 'b'.repeat(64) },
          incremental: { status: 'captured', fileCount: 20, files: Array.from({ length: 20 }, (_, i) => `src/very-long-module-name-${i}/implementation-detail-${i}.mjs`) },
          cumulative: { status: 'captured', fileCount: 20, files: Array.from({ length: 20 }, (_, i) => `src/very-long-module-name-${i}/implementation-detail-${i}.mjs`) },
          patchText: '+'.repeat(12000),
        },
        execution: {
          outcome: 'completed',
          text: 'verbose chat markdown '.repeat(200),
          finalText: 'verbose chat markdown '.repeat(80),
          verification: { status: 'passed', editsObserved: 80, testRuns: 15, lastTestExitCode: 0, gateRetries: 0 },
          observedFailures: Array.from({ length: 4 }, (_, i) => ({
            command: `node --test tests/suite-${i}.test.mjs`,
            exitCode: 1,
            excerpt: verbose ? longNote(i, 500) : 'AssertionError: '.padEnd(400, 'x'),
          })),
          handoff: {
            source: 'tool',
            summary: verbose ? longNote(0, 350) : '已完成 Tsumiki 第二阶段全部实现与测试，npm test 127/127 全通过。',
            problems: verbose ? Array.from({ length: 4 }, (_, i) => longNote(i, 180)) : [],
            needsHostDecision: verbose ? Array.from({ length: 3 }, (_, i) => longNote(i, 180)) : ['undo/redo 归档范围按默认视图处理，请确认。'],
          },
        },
        permission: {
          bridged: true,
          standingSandboxMode: 'danger-full-access',
          summary: { policyAllowed: 0, policyRejected: 0, commanderDecided: 0 },
          evidence: verbose ? Array.from({ length: 3 }, (_, i) => ({ requestId: `p${i}`, toolName: 'shell', decidedBy: 'policy-reject', outcome: 'rejected', decisionReason: longNote(i, 200) })) : [],
        },
      },
    }),
  });
  await hugeServer.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const hugeRes = await hugeServer.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-deliv-huge', compact: true, includeDiff: false } },
  });
  const hugeBody = JSON.parse(hugeRes.result.content[0].text);
  assert.equal(hugeBody.ok, true);
  assert.equal(hugeBody.task.detailsOmitted, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(hugeBody.task)) <= 6000);
  assert.equal(hugeBody.task.execution.sessionId, 'sess-kanban-huge');
  assert.equal(hugeBody.task.conversation?.sessionId, 'sess-kanban-huge');
  assert.equal(hugeBody.task.delivery?.handoff?.summary, '已完成 Tsumiki 第二阶段全部实现与测试，npm test 127/127 全通过。');
  assert.deepEqual(hugeBody.task.delivery?.handoff?.needsHostDecision, ['undo/redo 归档范围按默认视图处理，请确认。']);
  assert.ok(Array.isArray(hugeBody.task.diff?.files) && hugeBody.task.diff.files.length > 0);
  assert.equal(hugeBody.task.permission?.standingSandboxMode, 'danger-full-access');
  verbose = true;
  const verboseRes = await hugeServer.handle({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-deliv-huge', compact: true, includeDiff: false } },
  });
  const verboseTask = JSON.parse(verboseRes.result.content[0].text).task;
  assert.ok(Buffer.byteLength(JSON.stringify(verboseTask)) <= 6000);
  assert.equal(verboseTask.delivery.handoff.problems.length, 4);
  assert.equal(verboseTask.delivery.handoff.needsHostDecision.length, 3);
  assert.equal(verboseTask.execution.observedFailures.length, 4);
  assert.ok(verboseTask.diff.files.length > 0);
  assert.deepEqual(verboseTask.permission.summary, hugeBody.task.permission.summary);
});

test('parseWorkerHandoff ignores ordinary single-heading prose and parses Summary and legacy Chinese section headers cleanly', () => {
  assert.equal(parseWorkerHandoff('# Just a title\nSome text without structured sections.'), null);
  const summaryStyle = parseWorkerHandoff([
    '## 总结',
    '已完成第二阶段全部后端与前端实现，npm test 127/127 通过。',
    '## 困难',
    '- 无',
    '## 需宿主裁决',
    '- 是否允许 priority 忽略大小写',
  ].join('\n'));
  assert.equal(summaryStyle?.source, 'markdown');
  assert.equal(summaryStyle?.summary, '已完成第二阶段全部后端与前端实现，npm test 127/127 通过。');
  assert.deepEqual(summaryStyle?.problems, []);
  assert.deepEqual(summaryStyle?.needsHostDecision, ['是否允许 priority 忽略大小写']);

  const zh = parseWorkerHandoff([
    '## 完成结果',
    '- 恢复了 12 个核心接口',
    '## 出现的问题',
    '- C/C++ AST 被大面积遮蔽，阻断 test_html_download',
    '## 需宿主裁决',
    '- 是否授权扩圈补齐 sphinx/domains/c/_ast.py',
  ].join('\n'));
  assert.equal(zh?.source, 'markdown');
  assert.equal(zh?.summary, '恢复了 12 个核心接口');
  assert.deepEqual(zh?.completed, ['恢复了 12 个核心接口']);
  assert.deepEqual(zh?.problems, ['C/C++ AST 被大面积遮蔽，阻断 test_html_download']);
  assert.deepEqual(zh?.needsHostDecision, ['是否授权扩圈补齐 sphinx/domains/c/_ast.py']);
  const blockersOnly = parseWorkerHandoff('## Problems\nMissing dependency\n## Needs Host Decision\nAuthorize dependency upgrade');
  assert.equal(blockersOnly?.summary, 'Missing dependency; Authorize dependency upgrade');
  assert.deepEqual(normalizeHandoffRecord(blockersOnly), blockersOnly);
});

test('compact result keeps decision and scope gates when multibyte evidence overflows', async () => {
  const active = { decisionId: 'dec-1', revision: 3, status: 'pending_offline' };
  const task = { taskId: 'task-result-1', state: 'awaiting-host-review',
    decisions: { blocked: true, corrupted: false, openCount: 1, active },
    question: { waiting: true, pending: { requestId: 'q-1' } },
    scopeEvaluation: { checked: true, blocking: true, violations: ['x'] },
    execution: { outcome: 'completed', verification: { status: 'failed' },
      observedFailures: [{ excerpt: '错'.repeat(3000), command: 'pytest' }] } };
  const server = createMcpServer({ callExecution: async () => ({ ok: true, task }) });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  async function read() {
    const res = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'delegate_result', arguments: { taskId: task.taskId, compact: true } } });
    const body = JSON.parse(res.result.content[0].text);
    assert.ok(body.ok, JSON.stringify(body.error));
    return body.task;
  }
  const result = await read();
  assert.equal(result.detailsOmitted, true);
  assert.deepEqual(result.decisions.active, active);
  assert.equal(result.decisions.blocked, true);
  assert.equal(result.scopeEvaluation.blocking, true);
  assert.equal(result.question.pending.requestId, 'q-1');
  task.execution.observedFailures[0].excerpt = 'x';
  const budget = 6000 - Buffer.byteLength(JSON.stringify(await read())) + 1;
  for (const delta of [-1, 0, 1]) {
    task.execution.observedFailures[0].excerpt = 'x'.repeat(budget + delta);
    const view = await read();
    assert.equal(!!view.detailsOmitted, delta > 0);
    assert.equal(view.delivery?.verification, undefined);
    assert.deepEqual(view.decisions.active, active);
  }
});
