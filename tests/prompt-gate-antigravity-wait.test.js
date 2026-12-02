import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildWorkerPrompt } from '../src/runtime/worker-prompt.js';
import {
  MAX_VERIFICATION_GATE_RETRIES,
  TaskMonitor,
  isVerificationTestCommand,
} from '../src/jobs/activity.js';
import { driveAgent, RUN_OUTCOMES } from '../src/runtime/agent-runner.js';
import {
  DEFAULT_WAIT_SECONDS_ENV_VAR,
  createMcpServer,
} from '../src/mcp/server.js';
import {
  ANTIGRAVITY_DEFAULT_WAIT_SECONDS,
  ANTIGRAVITY_MCP_SERVER_NAME,
  ANTIGRAVITY_PLUGIN_NAME,
  readAntigravityStatus,
  runAntigravityAction,
} from '../src/antigravity/installer.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'taskbridge-196-enh-'));
  const agyHome = join(root, '.gemini', 'config');
  const dshHome = join(root, '.dsh');
  mkdirSync(agyHome, { recursive: true });
  return {
    root,
    agyHome,
    dshHome,
    env: {
      ANTIGRAVITY_CONFIG_DIR: agyHome,
      DSH_HOME: dshHome,
      DSH_DELEGATE_DISCOVERY_FILE: '',
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// 1. First-turn vs continuation worker prompt
// ---------------------------------------------------------------------------

test('buildWorkerPrompt keeps full Working rules and Completion on continuation while omitting verbose Checks section', () => {
  const first = buildWorkerPrompt({
    taskId: 'task-1',
    prompt: 'Implement feature X',
    workspacePath: 'C:\\work\\repo',
    isolation: 'worktree',
    baseline: { dirtyBaseline: false },
  });
  const cont = buildWorkerPrompt({
    taskId: 'task-2',
    prompt: 'Fix edge case in feature X',
    workspacePath: 'C:\\work\\repo',
    isolation: 'worktree',
    baseline: { dirtyBaseline: true },
    continuation: true,
    continueFromTaskId: 'task-1',
  });

  assert.match(first, /^You are a delegated worker\./u);
  assert.match(first, /## Task\nImplement feature X/u);
  assert.match(first, /## Working rules/u);
  assert.match(first, /## Checks and extra permissions/u);
  assert.match(first, /## Completion/u);
  assert.match(first, /## Starting state: the workspace was clean/u);

  assert.match(cont, /^Continue as the delegated worker in this session\./u);
  assert.match(cont, /Continuing from: task-1/u);
  assert.match(cont, /## Follow-up task\nFix edge case in feature X/u);
  assert.match(cont, /## Working rules/u);
  assert.match(cont, /Do not commit, push, tag, or rewrite git history/u);
  assert.match(cont, /Do not read or print credentials, tokens, or \.env contents/u);
  assert.match(cont, /Do not install packages or make external network requests/u);
  assert.match(cont, /never mark required tests as skipped\/ignored/u);
  assert.match(cont, /## Completion/u);
  assert.match(cont, /confirm your fixes did not break previously passing interfaces/u);
  assert.match(cont, /You cannot approve your own work; the host decides acceptance\./u);

  assert.doesNotMatch(cont, /## Checks and extra permissions/u);
  assert.doesNotMatch(cont, /## Starting state:/u);
  assert.doesNotMatch(cont, /Preserve existing uncommitted changes/u, 'worktree continuation must not warn about round-1 edits');

  // Wrapper savings should exceed 65%
  const firstWrapper = first.length - 'Implement feature X'.length;
  const contWrapper = cont.length - 'Fix edge case in feature X'.length;
  assert.ok(contWrapper < firstWrapper * 0.35, `expected >65% wrapper reduction, got ${contWrapper} vs ${firstWrapper}`);

  // Shared isolation continuation STILL preserves unrelated uncommitted changes rule
  const sharedCont = buildWorkerPrompt({
    taskId: 'task-3',
    prompt: 'Fix edge case',
    workspacePath: 'C:\\work\\repo',
    isolation: 'shared',
    continuation: true,
    continueFromTaskId: 'task-1',
  });
  assert.match(sharedCont, /Preserve existing uncommitted changes and unrelated files/u);
});

// ---------------------------------------------------------------------------
// 2. L3 pre-delivery verification gate
// ---------------------------------------------------------------------------

test('isVerificationTestCommand distinguishes real test runners from ordinary commands', () => {
  assert.equal(isVerificationTestCommand('pytest -q --tb=short tests/test_a.py'), true);
  assert.equal(isVerificationTestCommand('Set-Location "C:\\repo"; $env:PYTHONPATH="."; & "E:\\venv\\Scripts\\python.exe" -m pytest -q'), true);
  assert.equal(isVerificationTestCommand('node --test tests/a.test.js'), true);
  assert.equal(isVerificationTestCommand('npm.cmd test'), true);
  assert.equal(isVerificationTestCommand('npm run test:unit'), true);
  assert.equal(isVerificationTestCommand('cargo test --workspace'), true);
  assert.equal(isVerificationTestCommand('go test ./...'), true);
  assert.equal(isVerificationTestCommand('npx vitest run'), true);

  assert.equal(isVerificationTestCommand('git status --short'), false);
  assert.equal(isVerificationTestCommand('git diff --check'), false);
  assert.equal(isVerificationTestCommand('ls -la'), false);
  assert.equal(isVerificationTestCommand('echo pytest'), false);
  assert.equal(isVerificationTestCommand(''), false);
});

test('TaskMonitor verification gate tracks edits, test exit codes, staleness, and retry caps', () => {
  const task = { taskId: 't-gate', state: 'running', startedAt: 1000 };
  const monitor = new TaskMonitor(task, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });

  // Read-only run (no edits): not-applicable -> allowed immediately
  assert.deepEqual(monitor.verificationSummary(), {
    status: 'not-applicable',
    editsObserved: 0,
    testRuns: 0,
    lastTestExitCode: null,
    gateRetries: 0,
  });
  assert.equal(monitor.evaluateVerificationGate().allow, true);

  // Worker edits a file without running tests -> untested -> gate nudges
  monitor.onEvent({ type: 'tool/call', data: { name: 'edit_file', callId: 'e1', arguments: { path: 'a.js' } } });
  assert.equal(monitor.verificationSummary().status, 'untested');
  const firstNudge = monitor.evaluateVerificationGate();
  assert.equal(firstNudge.allow, false);
  assert.match(firstNudge.followupPrompt, /no test command was observed/u);
  assert.equal(monitor.verificationSummary().gateRetries, 1);

  // Worker runs failing test (exit code 1) -> failed -> second nudge
  monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c1', arguments: { command: 'node --test tests/a.test.js' } } });
  monitor.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 1, toolCall: { callId: 'c1' } } });
  monitor.onEvent({ type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', content: [{ type: 'text', text: '1 failed' }] } } });
  assert.equal(monitor.verificationSummary().status, 'failed');
  assert.equal(monitor.verificationSummary().lastTestExitCode, 1);
  const secondNudge = monitor.evaluateVerificationGate();
  assert.equal(secondNudge.allow, false);
  assert.match(secondNudge.followupPrompt, /exit code 1/u);
  assert.match(secondNudge.followupPrompt, /Do NOT edit out-of-scope files/u);
  assert.equal(monitor.verificationSummary().gateRetries, MAX_VERIFICATION_GATE_RETRIES);

  // Max retries reached -> allows delivery instead of infinite looping
  const capped = monitor.evaluateVerificationGate();
  assert.equal(capped.allow, true);
  assert.equal(capped.reason, 'max-retries-reached');

  // If worker then fixes and passes tests -> status becomes passed
  monitor.onEvent({ type: 'tool/call', data: { name: 'edit_file', callId: 'e2', arguments: { path: 'a.js' } } });
  monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c2', arguments: { command: 'node --test tests/a.test.js' } } });
  monitor.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 0, toolCall: { callId: 'c2' } } });
  monitor.onEvent({ type: 'tool/result', data: { callId: 'c2', message: { toolCallId: 'c2', content: [{ type: 'text', text: 'all pass' }] } } });
  assert.equal(monitor.verificationSummary().status, 'passed');
  assert.equal(monitor.verificationSummary().lastTestExitCode, 0);

  // Editing again after passing marks tests stale
  monitor.onEvent({ type: 'tool/call', data: { name: 'write_file', callId: 'e3', arguments: { path: 'a.js' } } });
  assert.equal(monitor.verificationSummary().status, 'stale');
  const staleCheck = monitor.evaluateVerificationGate({ maxRetries: 5 });
  assert.equal(staleCheck.allow, false);
  assert.match(staleCheck.followupPrompt, /edited files after your last test run/u);

  monitor.dispose();
});

test('driveAgent runs automatic in-session verificationGate follow-up and stops cleanly once tests pass or cap is reached', async () => {
  function makeDriveHarness(turnBehavior) {
    const followups = [];
    let listeners = [];
    const agent = {
      id: 'session-gate',
      ctx: {
        on(eventName, fn) {
          listeners.push({ eventName, fn });
          return () => { listeners = listeners.filter((l) => l.fn !== fn); };
        },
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
        turnBehavior(turnIndex, emit);
      },
      abort() {},
    };
    const deps = {
      agents: { create: () => agent },
      agentPresets: { mount: () => {} },
    };
    return { deps, agent, followups };
  }

  // Case A: worker edits without testing on turn 0 -> gate nudges -> worker runs passing test on turn 1
  const monitorA = new TaskMonitor({ taskId: 't-a', state: 'running', startedAt: 1000 }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
  const hA = makeDriveHarness((turn, emit) => {
    if (turn === 0) {
      emit({ type: 'tool/call', data: { name: 'edit_file', callId: 'e1', arguments: {} } });
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Edited without testing.' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    } else {
      emit({ type: 'tool/call', data: { name: 'pwsh', callId: 't1', arguments: { command: 'node --test' } } });
      emit({ type: 'job/settled', data: { status: 'completed', exitCode: 0, toolCall: { callId: 't1' } } });
      emit({ type: 'tool/result', data: { callId: 't1', message: { toolCallId: 't1', content: [{ type: 'text', text: 'ok' }] } } });
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Tests passed.' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    }
  });
  const resA = await driveAgent(hA.deps, {
    prompt: 'Make change',
    cwd: ROOT,
    selection: { providerRoute: 'deepseek', model: 'deepseek-chat' },
    placement: { kind: 'new', reused: false, agent: hA.agent, sessionId: 'session-gate', workspaceId: 'ws-1' },
    onEvent: (ev) => monitorA.onEvent(ev),
    verificationGate: () => monitorA.evaluateVerificationGate(),
  });
  assert.equal(resA.outcome, RUN_OUTCOMES.completed);
  assert.equal(hA.followups.length, 2, 'gate triggered exactly 1 follow-up');
  assert.match(hA.followups[1], /Verification gate:/u);
  assert.deepEqual(monitorA.verificationSummary(), {
    status: 'passed',
    editsObserved: 1,
    testRuns: 1,
    lastTestExitCode: 0,
    gateRetries: 1,
  });
  monitorA.dispose();

  // Case B: worker keeps failing tests -> stops cleanly after MAX_VERIFICATION_GATE_RETRIES
  const monitorB = new TaskMonitor({ taskId: 't-b', state: 'running', startedAt: 1000 }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
  const hB = makeDriveHarness((turn, emit) => {
    if (turn === 0) emit({ type: 'tool/call', data: { name: 'edit_file', callId: 'e1', arguments: {} } });
    const cid = `c-${turn}`;
    emit({ type: 'tool/call', data: { name: 'pwsh', callId: cid, arguments: { command: 'pytest -q' } } });
    emit({ type: 'job/settled', data: { status: 'completed', exitCode: 1, toolCall: { callId: cid } } });
    emit({ type: 'tool/result', data: { callId: cid, message: { toolCallId: cid, content: [{ type: 'text', text: 'failed' }] } } });
    emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `Attempt ${turn} failed.` }] } } });
    emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
  });
  const resB = await driveAgent(hB.deps, {
    prompt: 'Make change',
    cwd: ROOT,
    selection: { providerRoute: 'deepseek', model: 'deepseek-chat' },
    placement: { kind: 'new', reused: false, agent: hB.agent, sessionId: 'session-gate', workspaceId: 'ws-1' },
    onEvent: (ev) => monitorB.onEvent(ev),
    verificationGate: () => monitorB.evaluateVerificationGate(),
  });
  assert.equal(resB.outcome, RUN_OUTCOMES.completed);
  assert.equal(hB.followups.length, 1 + MAX_VERIFICATION_GATE_RETRIES);
  assert.equal(monitorB.verificationSummary().status, 'failed');
  assert.equal(monitorB.verificationSummary().gateRetries, MAX_VERIFICATION_GATE_RETRIES);
  monitorB.dispose();
});

// ---------------------------------------------------------------------------
// 3. Antigravity 150s soft wait-limit & submit-first rules (Codex unaffected)
// ---------------------------------------------------------------------------

test('createMcpServer honours defaultWaitSeconds across delegate_wait, waitAfterDecision, and waitAfterAnswer', async () => {
  let clock = 1_000_000;
  const server = createMcpServer({
    defaultWaitSeconds: 150,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    callExecution: async (route, payload) => {
      if (route === 'observe') {
        clock += payload.waitMs ?? 25_000;
        return { ok: true, reason: 'heartbeat', task: { taskId: payload.taskId, state: 'running' } };
      }
      if (route === 'permission') {
        return {
          ok: true,
          task: { taskId: payload.taskId, state: 'running' },
          permission: {
            taskId: payload.taskId,
            requestId: payload.requestId,
            fingerprint: payload.fingerprint,
            state: 'decided',
            decision: null,
            outcome: payload.decision === 'allow-once' ? 'allowed-once' : 'rejected',
            verified: {
              fingerprintQuoted: true,
              argumentsComplete: true,
              callReread: true,
              turnOpen: true,
              boundsApplied: [],
            },
            grant: { kind: 'allowed-once', appliesTo: 'this-call-only', callId: 'c-1', reusable: false },
          },
        };
      }
      if (route === 'question') {
        return {
          ok: true,
          answer: {
            taskId: payload.taskId,
            requestId: payload.requestId,
            state: 'answered',
            answers: payload.answers,
          },
        };
      }
      return { ok: true };
    },
  });

  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

  // 1) Plain delegate_wait without waitSeconds soft-returns at 150s
  const start1 = clock;
  const resWait = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_wait', arguments: { taskId: 'task-1' } },
  });
  const bodyWait = JSON.parse(resWait.result.content[0].text);
  assert.equal(bodyWait.ok, true);
  assert.equal(bodyWait.reason, 'wait-limit');
  assert.equal(bodyWait.actionable, false);
  assert.equal(clock - start1, 150_000);

  // 2) delegate_permission_decide with waitAfterDecision: true also soft-returns at 150s
  const start2 = clock;
  const resPerm = await server.handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'delegate_permission_decide',
      arguments: {
        taskId: 'task-1',
        requestId: 'req-1',
        decision: 'allow-once',
        fingerprint: 'fp-1',
        waitAfterDecision: true,
      },
    },
  });
  const bodyPerm = JSON.parse(resPerm.result.content[0].text);
  assert.equal(bodyPerm.ok, true);
  assert.equal(bodyPerm.reason, 'wait-limit');
  assert.equal(bodyPerm.decisionReceipt?.applied, true);
  assert.equal(clock - start2, 150_000);

  // 3) delegate_question_answer with waitAfterAnswer: true also soft-returns at 150s
  const start3 = clock;
  const resQ = await server.handle({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'delegate_question_answer',
      arguments: {
        taskId: 'task-1',
        requestId: 'q-1',
        answers: [{ id: 'a1', selected: ['Yes'] }],
        waitAfterAnswer: true,
      },
    },
  });
  const bodyQ = JSON.parse(resQ.result.content[0].text);
  assert.equal(bodyQ.ok, true);
  assert.equal(bodyQ.reason, 'wait-limit');
  assert.equal(bodyQ.answerReceipt?.applied, true);
  assert.equal(clock - start3, 150_000);
});

test('Antigravity installer writes 150s default wait env to mcp_config.json and upgrades older configs cleanly', async () => {
  const fx = makeTempEnv();
  try {
    const installed = await runAntigravityAction('install', { antigravityHome: fx.agyHome, env: fx.env, version: '1.9.6' });
    assert.equal(installed.status.ready, true);
    const mcpPath = join(fx.agyHome, 'plugins', ANTIGRAVITY_PLUGIN_NAME, 'mcp_config.json');
    const mcpDoc = JSON.parse(readFileSync(mcpPath, 'utf8'));
    assert.equal(
      mcpDoc.mcpServers[ANTIGRAVITY_MCP_SERVER_NAME].env[DEFAULT_WAIT_SECONDS_ENV_VAR],
      String(ANTIGRAVITY_DEFAULT_WAIT_SECONDS),
    );

    // Simulate an older Antigravity installation whose mcp_config.json lacked the wait env
    delete mcpDoc.mcpServers[ANTIGRAVITY_MCP_SERVER_NAME].env;
    writeFileSync(mcpPath, `${JSON.stringify(mcpDoc, null, 2)}\n`);
    const beforeRepair = await readAntigravityStatus({ antigravityHome: fx.agyHome, env: fx.env, version: '1.9.6' });
    assert.equal(beforeRepair.mcp.state, 'outdated', 'older mcp_config without wait env must be outdated, never conflict');
    assert.equal(beforeRepair.mcp.managed, true);

    const repaired = await runAntigravityAction('repair', { antigravityHome: fx.agyHome, env: fx.env, version: '1.9.6' });
    assert.equal(repaired.status.mcp.state, 'configured');
    const repairedDoc = JSON.parse(readFileSync(mcpPath, 'utf8'));
    assert.equal(repairedDoc.mcpServers[ANTIGRAVITY_MCP_SERVER_NAME].env[DEFAULT_WAIT_SECONDS_ENV_VAR], '150');
  } finally {
    fx.cleanup();
  }
});

test('Antigravity generated templates prohibit wait:true on delegate_submit while Codex keeps autoPreflight+wait:true', () => {
  const agySkill = readFileSync(join(ROOT, 'integrations', 'targets', 'antigravity', 'skills', 'dsh-taskbridge', 'SKILL.md'), 'utf8');
  const agyAgent = readFileSync(join(ROOT, 'integrations', 'targets', 'antigravity', 'agents', 'dsh-taskbridge.md'), 'utf8');
  const codexSkill = readFileSync(join(ROOT, 'integrations', 'targets', 'codex', 'skills', 'dsh-taskbridge', 'SKILL.md'), 'utf8');

  assert.match(agySkill, /切勿传 `wait: true`/u);
  assert.match(agySkill, /150 秒软超时返回 `wait-limit`/u);
  assert.match(agyAgent, /切勿传 `wait: true`/u);
  assert.match(agyAgent, /150s 软超时返回 `wait-limit`/u);
  assert.match(agyAgent, /零废话直接静默续调/u);
  assert.match(codexSkill, /autoPreflight: true, wait: true/u, 'Codex retains single-call submit+wait');
});
