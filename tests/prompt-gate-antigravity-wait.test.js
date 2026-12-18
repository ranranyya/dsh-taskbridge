import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { antigravityRuleText } from './helpers/antigravity-rule-files.js';
import { buildWorkerPrompt } from '../src/runtime/worker-prompt.js';
import {
  MAX_VERIFICATION_GATE_RETRIES,
  TaskMonitor,
  isOnlyNodeTestHookSpawnEperm,
  isVerificationTestCommand,
} from '../src/jobs/activity.js';
import {
  isNodeDirectoryInvocationError,
  isTemporaryTestHarness,
} from '../src/jobs/verification-observation.js';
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

test('buildWorkerPrompt uses the current sandbox mode in initial and continuation prompts', () => {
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
  assert.match(first, /## Checks/u);
  assert.match(first, /## Completion/u);
  assert.match(first, /## Starting state: the workspace was clean/u);

  assert.match(cont, /^Continue as the delegated worker in this session\./u);
  assert.match(cont, /Continuing from: task-1/u);
  assert.match(cont, /## Follow-up task\nFix edge case in feature X/u);
  assert.match(cont, /## Working rules/u);
  assert.match(cont, /Do not commit, push, tag, or rewrite git history/u);
  assert.match(cont, /Do not read or print credentials, tokens, or \.env contents/u);
  assert.match(cont, /Do not install packages or make external network requests/u);
  assert.match(cont, /Never skip required tests/u);
  assert.match(cont, /## Completion/u);
  assert.match(cont, /confirm your fixes did not break previously passing interfaces/u);
  assert.match(cont, /You cannot approve your own work; the host decides acceptance\./u);

  assert.match(first, /Keep code reading and search inside the assigned workspace.*external repos, sibling checkouts, or parent\/cache dirs unless explicitly instructed/u);
  assert.match(first, /Run final verification as one standalone shell call \(no `\|`, `;`, `&&`, `Select-Object`, `Write-Output`, or trailing `git status`\)/u);
  assert.match(first, /starting with actual check commands and pass\/fail counts/u);
  assert.match(cont, /Keep code reading and search inside the assigned workspace/u);
  assert.match(cont, /## Checks/u);
  assert.doesNotMatch(cont, /## Starting state:/u);
  assert.doesNotMatch(cont, /Preserve existing uncommitted changes/u, 'worktree continuation must not warn about round-1 edits');

  const firstWrapper = Buffer.byteLength(first) - Buffer.byteLength('Implement feature X');
  const contWrapper = Buffer.byteLength(cont) - Buffer.byteLength('Fix edge case in feature X');
  assert.ok(firstWrapper < 4500, `first-turn wrapper is ${firstWrapper} bytes`);
  assert.ok(contWrapper < 3200, `continuation wrapper is ${contWrapper} bytes`);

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
  assert.doesNotMatch(first, /--basetemp=\.pytest_tmp/u, 'Windows-ineffective pytest --basetemp advice must be removed');
  assert.match(first, /Stay in the workspace-write sandbox \(`never` stance; escalations reject\)/u);
  assert.match(first, /Never ask for command approval or circumvent a native tool refusal/u);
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

function verificationWorkspace(t) {
  const path = mkdtempSync(join(tmpdir(), 'taskbridge-verify-events-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function recordEdit(emit, workspace, callId, path = 'worker-change.txt') {
  emit({ type: 'tool/call', data: { name: 'edit_file', callId, arguments: { path } } });
  const target = join(workspace, path);
  mkdirSync(dirname(target), { recursive: true });
  appendFileSync(target, 'edit\n');
  emit({ type: 'tool/result', data: { message: { toolCallId: callId, isError: false, content: [] } } });
}

test('TaskMonitor verification gate tracks edits, test exit codes, staleness, and retry caps', (t) => {
  const workspace = verificationWorkspace(t);
  const task = { taskId: 't-gate', executionPath: workspace, state: 'running', startedAt: 1000 };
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
  recordEdit((event) => monitor.onEvent(event), workspace, 'e1', 'a.js');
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
  recordEdit((event) => monitor.onEvent(event), workspace, 'e2', 'a.js');
  monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c2', arguments: { command: 'node --test tests/a.test.js' } } });
  monitor.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 0, toolCall: { callId: 'c2' } } });
  monitor.onEvent({ type: 'tool/result', data: { callId: 'c2', message: { toolCallId: 'c2', content: [{ type: 'text', text: 'all pass' }] } } });
  assert.equal(monitor.verificationSummary().status, 'passed');
  assert.equal(monitor.verificationSummary().lastTestExitCode, 0);

  // Editing again after passing marks tests stale
  recordEdit((event) => monitor.onEvent(event), workspace, 'e3', 'a.js');
  assert.equal(monitor.verificationSummary().status, 'stale');
  const staleCheck = monitor.evaluateVerificationGate({ maxRetries: 5 });
  assert.equal(staleCheck.allow, false);
  assert.match(staleCheck.followupPrompt, /edited files after your last test run/u);
  assert.match(staleCheck.followupPrompt, /one standalone command \(without pipes or chained commands\)/u);

  // Piped/chained test without a passing exit-code report explains why the run was not counted
  const mComp = new TaskMonitor({ taskId: 't-comp', executionPath: workspace, state: 'running', startedAt: 1000 }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
  recordEdit((event) => mComp.onEvent(event), workspace, 'e1', 'b.js');
  mComp.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c-pipe', arguments: { command: 'pytest -q tests/test_a.py | Select-Object -Last 10' } } });
  mComp.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 0, toolCall: { callId: 'c-pipe' } } });
  mComp.onEvent({ type: 'tool/result', data: { callId: 'c-pipe', message: { toolCallId: 'c-pipe', content: [{ type: 'text', text: '10 passed in 1.2s' }] } } });
  const compNudge = mComp.evaluateVerificationGate();
  assert.equal(compNudge.allow, false);
  assert.match(compNudge.followupPrompt, /piped or chained shell calls are not counted/u);
  assert.match(compNudge.followupPrompt, /one standalone command \(without pipes or chained commands\)/u);
  mComp.dispose();

  // Multiline PowerShell preamble (Set-Location / $env:...) before a single clean test command still counts as standalone
  const mPre = new TaskMonitor({ taskId: 't-pre', executionPath: workspace, state: 'running', startedAt: 1000 }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
  recordEdit((event) => mPre.onEvent(event), workspace, 'e1', 'c.py');
  mPre.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c-ml', arguments: { command: `$env:PYTHONUTF8 = "1"\npytest -q tests/test_a.py` } } });
  mPre.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 0, toolCall: { callId: 'c-ml' } } });
  mPre.onEvent({ type: 'tool/result', data: { callId: 'c-ml', message: { toolCallId: 'c-ml', content: [{ type: 'text', text: '10 passed in 1.2s' }] } } });
  assert.equal(mPre.verificationSummary().status, 'passed');
  assert.equal(mPre.evaluateVerificationGate().allow, true);
  mPre.dispose();

  monitor.dispose();
});

test('verification gate uses the latest confirmed result and reports tool errors accurately', (t) => {
  const workspace = verificationWorkspace(t);
  const monitor = new TaskMonitor({ taskId: 'task-gate-different-cmd', executionPath: workspace, now: () => 1000 });
  recordEdit((event) => monitor.onEvent(event), workspace, 'e1', 'a.py');

  // First test command fails (e.g. pytest with --basetemp=.pt5 hitting WinError 5)
  monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c1', arguments: { command: 'pytest --basetemp=.pt5 tests/test_a.py' } } });
  monitor.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 1, toolCall: { callId: 'c1' } } });
  monitor.onEvent({ type: 'tool/result', data: { callId: 'c1', message: { toolCallId: 'c1', content: [{ type: 'text', text: 'WinError 5' }] } } });
  assert.equal(monitor.verificationSummary().status, 'failed');
  assert.equal(monitor.observedFailures().length, 1);

  monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'other', arguments: { command: 'pytest tests/test_b.py' } } });
  monitor.onEvent({ type: 'tool/result', data: { callId: 'other', exitCode: 0 } });
  assert.equal(monitor.verificationSummary().lastTestExitCode, 0);
  assert.equal(monitor.evaluateVerificationGate().allow, true);
  assert.deepEqual(monitor.observedFailures(), []);

  // A passing rerun of the same selectors can use different scratch options.
  monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c2', arguments: { command: 'pytest -p no:cacheprovider -p no:tmpdir tests/test_a.py' } } });
  monitor.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 0, toolCall: { callId: 'c2' } } });
  monitor.onEvent({ type: 'tool/result', data: { callId: 'c2', message: { toolCallId: 'c2', content: [{ type: 'text', text: '86 passed' }] } } });

  assert.equal(monitor.verificationSummary().status, 'passed');
  assert.equal(monitor.verificationSummary().lastTestExitCode, 0);
  assert.equal(monitor.evaluateVerificationGate().allow, true);
  assert.equal(monitor.observedFailures().length, 0);

  // Tool-level error with exitCode 0 never emits the contradictory "failed (exit code 0)" message
  monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c3', arguments: { command: 'pytest tests/test_b.py' } } });
  monitor.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 0, toolCall: { callId: 'c3' } } });
  monitor.onEvent({ type: 'tool/result', data: { callId: 'c3', isError: true, message: { toolCallId: 'c3', isError: true, content: [{ type: 'text', text: 'tool error' }] } } });
  assert.equal(monitor.verificationSummary().status, 'failed');
  const errNudge = monitor.evaluateVerificationGate();
  assert.equal(errNudge.allow, false);
  assert.doesNotMatch(errNudge.followupPrompt, /failed \(exit code 0\)/u);
  assert.match(errNudge.followupPrompt, /failed \(tool error\)/u);

  monitor.dispose();
});

test('driveAgent runs automatic in-session verificationGate follow-up and stops cleanly once tests pass or cap is reached', async (t) => {
  const workspace = verificationWorkspace(t);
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
  const monitorA = new TaskMonitor({ taskId: 't-a', executionPath: workspace, state: 'running', startedAt: 1000 }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
  const hA = makeDriveHarness((turn, emit) => {
    if (turn === 0) {
      recordEdit(emit, workspace, 'e1');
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

  // Case B: an unchanged failure produces one follow-up and is reported on delivery.
  const monitorB = new TaskMonitor({ taskId: 't-b', executionPath: workspace, state: 'running', startedAt: 1000 }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
  const hB = makeDriveHarness((turn, emit) => {
    if (turn === 0) recordEdit(emit, workspace, 'e1');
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
  assert.equal(hB.followups.length, 2);
  assert.equal(monitorB.verificationSummary().status, 'failed');
  assert.equal(monitorB.verificationSummary().gateRetries, 1);
  monitorB.dispose();

  // Case C: unscheduled worker hits confirmed Windows sandbox blocker -> gate stops nagging immediately (0 retries)
  const monitorC = new TaskMonitor({ taskId: 't-c', executionPath: workspace, state: 'running', startedAt: 1000 }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
  const nodeSpawnEperm = [
    'ℹ tests 1',
    'ℹ pass 0',
    'ℹ fail 1',
    'ℹ skipped 0',
    'test at tests/app.test.mjs:1:1',
    '✖ tests/app.test.mjs',
    '  Error: spawn EPERM',
    '    at ChildProcess.spawn (node:internal/child_process:441:11)',
    '    at TestContext.<anonymous> (node:internal/test_runner/runner:454:19)',
  ].join('\n');
  const hC = makeDriveHarness((turn, emit) => {
    recordEdit(emit, workspace, `e-${turn}`);
    emit({ type: 'tool/call', data: { name: 'pwsh', callId: `c-${turn}`, arguments: { command: 'node --test tests/app.test.mjs' } } });
    emit({ type: 'job/settled', data: { status: 'completed', exitCode: 1, toolCall: { callId: `c-${turn}` } } });
    emit({ type: 'tool/result', data: { callId: `c-${turn}`, message: { toolCallId: `c-${turn}`, content: [{ type: 'text', text: nodeSpawnEperm }] } } });
    emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Sandbox blocked node test runner.' }] } } });
    emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
  });
  const resC = await driveAgent(hC.deps, {
    prompt: 'Make change',
    cwd: ROOT,
    selection: { providerRoute: 'deepseek', model: 'deepseek-chat' },
    placement: { kind: 'new', reused: false, agent: hC.agent, sessionId: 'session-gate', workspaceId: 'ws-1' },
    onEvent: (ev) => monitorC.onEvent(ev),
    verificationGate: () => monitorC.evaluateVerificationGate(),
  });
  assert.equal(resC.outcome, RUN_OUTCOMES.completed);
  assert.equal(hC.followups.length, 1, 'confirmed sandbox blocker must stop auto-nagging with 0 gate follow-ups');
  assert.equal(monitorC.verificationSummary().status, 'blocked');
  assert.equal(monitorC.verificationSummary().gateRetries, 0);
  assert.equal(monitorC.observedFailures()[0].blockReason, 'sandbox-runner');
  monitorC.dispose();
});

test('unscheduled verification gate stops on pytest WinError 5 and shell ACL blocks, but still nudges on real test assertions', (t) => {
  const workspace = verificationWorkspace(t);
  // 1) pytest getbasetemp INTERNALERROR WinError 5 (exit 3) -> blocked -> allow immediately
  const mPy = new TaskMonitor({ taskId: 't-py-block', executionPath: workspace, state: 'running', startedAt: 1000 }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
  recordEdit((event) => mPy.onEvent(event), workspace, 'e1', 'a.py');
  mPy.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c1', arguments: { command: 'python -m pytest -q tests/test_a.py' } } });
  mPy.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 3, toolCall: { callId: 'c1' } } });
  mPy.onEvent({
    type: 'tool/result',
    data: {
      callId: 'c1',
      message: {
        toolCallId: 'c1',
        content: [{
          type: 'text',
          text: [
            'INTERNALERROR>   File "C:\\python\\Lib\\site-packages\\_pytest\\tmpdir.py", line 184, in getbasetemp',
            'INTERNALERROR> PermissionError: [WinError 5] Access is denied',
          ].join('\n'),
        }],
      },
    },
  });
  const pyVerdict = mPy.evaluateVerificationGate();
  assert.equal(pyVerdict.allow, true);
  assert.equal(pyVerdict.reason, 'environment-blocked');
  assert.equal(mPy.verificationSummary().status, 'blocked');
  assert.equal(mPy.verificationSummary().gateRetries, 0);
  assert.equal(mPy.observedFailures()[0].blockReason, 'sandbox-runner');
  mPy.dispose();

  // 2) Shell sandbox preparation failure (SetNamedSecurityInfoW) before any test runs -> blocked -> allow immediately
  const mAcl = new TaskMonitor({ taskId: 't-acl-block', executionPath: workspace, state: 'running', startedAt: 1000 }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
  recordEdit((event) => mAcl.onEvent(event), workspace, 'e1', 'a.js');
  mAcl.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 's1', arguments: { command: 'git status --short' } } });
  mAcl.onEvent({
    type: 'tool/result',
    data: {
      callId: 's1',
      isError: true,
      message: { toolCallId: 's1', isError: true, content: [{ type: 'text', text: 'SetNamedSecurityInfoW failed (Win32 5)' }] },
    },
  });
  const aclVerdict = mAcl.evaluateVerificationGate();
  assert.equal(aclVerdict.allow, true);
  assert.equal(aclVerdict.reason, 'environment-blocked');
  assert.equal(mAcl.verificationSummary().status, 'blocked');
  mAcl.dispose();

  // 3) A later blocked run reports the environment blocker without retrying.
  const mMix = new TaskMonitor({ taskId: 't-mix', executionPath: workspace, state: 'running', startedAt: 1000 }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
  recordEdit((event) => mMix.onEvent(event), workspace, 'e1', 'a.js');
  mMix.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c1', arguments: { command: 'node --test tests/real.test.js' } } });
  mMix.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 1, toolCall: { callId: 'c1' } } });
  mMix.onEvent({
    type: 'tool/result',
    data: { callId: 'c1', message: { toolCallId: 'c1', content: [{ type: 'text', text: 'AssertionError: expected 2 to equal 1' }] } },
  });
  mMix.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'c2', arguments: { command: 'python -m pytest -q tests/blocked.py' } } });
  mMix.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode: 3, toolCall: { callId: 'c2' } } });
  mMix.onEvent({
    type: 'tool/result',
    data: {
      callId: 'c2',
      message: {
        toolCallId: 'c2',
        content: [{
          type: 'text',
          text: 'INTERNALERROR> File "_pytest/tmpdir.py", in getbasetemp\nINTERNALERROR> PermissionError: [WinError 5] Access is denied',
        }],
      },
    },
  });
  const mixVerdict = mMix.evaluateVerificationGate();
  assert.equal(mixVerdict.allow, true);
  assert.equal(mixVerdict.summary.status, 'blocked');
  assert.equal(mMix.observedFailures().length, 1);
  assert.match(mMix.observedFailures()[0].command, /tests\/blocked\.py/u);
  mMix.dispose();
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

  // 2) Retired delegate_permission_decide returns PERMISSION_CHANNEL_RETIRED without waiting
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
  assert.equal(bodyPerm.ok, false);
  assert.equal(bodyPerm.error.code, 'PERMISSION_CHANNEL_RETIRED');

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
  const agyAll = antigravityRuleText();
  const agyAgent = readFileSync(join(ROOT, 'integrations', 'targets', 'antigravity', 'agents', 'dsh-taskbridge.md'), 'utf8');
  const codexSkill = readFileSync(join(ROOT, 'integrations', 'targets', 'codex', 'skills', 'dsh-taskbridge', 'SKILL.md'), 'utf8');

  assert.match(agySkill, /切勿传 `wait: true`/u);
  assert.match(agyAll, /150 秒软超时返回 `wait-limit`/u);
  assert.match(agyAgent, /切勿传 `wait: true`/u);
  assert.match(agyAgent, /150s 软超时返回 `wait-limit`/u);
  assert.match(agyAgent, /零废话直接静默续调/u);
  assert.match(codexSkill, /autoPreflight: true, wait: true/u, 'Codex retains single-call submit+wait');
});

test('ordinary verification uses the latest workspace test and ignores temporary diagnostics', () => {
  const root = mkdtempSync(join(tmpdir(), 'taskbridge-gate-coverage-'));
  const ws = join(root, 'repo');
  const otherPkg = join(ws, 'packages', 'other');
  mkdirSync(join(ws, 'tests', 'unit'), { recursive: true });
  mkdirSync(join(ws, 'tests', 'acceptance'), { recursive: true });
  mkdirSync(otherPkg, { recursive: true });
  writeFileSync(join(ws, 'package.json'), JSON.stringify({
    name: 'tsumiki-fixture',
    type: 'module',
    scripts: {
      test: 'node --test',
      'pre-commit': 'npm run typecheck && npm test',
    },
  }));
  writeFileSync(join(otherPkg, 'package.json'), JSON.stringify({
    name: 'other-pkg',
    scripts: { test: 'node --test' },
  }));

  const runShell = (monitor, callId, command, exitCode, text, cwd = '') => {
    monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId, arguments: { command, ...(cwd ? { cwd } : {}) } } });
    monitor.onEvent({ type: 'job/settled', data: { status: 'completed', exitCode, toolCall: { callId } } });
    monitor.onEvent({ type: 'tool/result', data: { callId, message: { toolCallId: callId, content: [{ type: 'text', text }] } } });
  };

  try {
    // 1) Temporary PowerShell harness classification: multi-statement temp copy/write is excluded; plain $env:TEMP mention is NOT.
    const psHarness = '$tmp = Join-Path $env:TEMP ("verify-" + [guid]::NewGuid().ToString("N"))\n'
      + 'New-Item -ItemType Directory -Path $tmp | Out-Null\n'
      + 'Copy-Item -Path "tests\\acceptance\\phase1.test.mjs" -Destination $tmp\n'
      + 'node --test "$tmp\\phase1.test.mjs"';
    assert.equal(isTemporaryTestHarness(psHarness), true);
    assert.equal(isVerificationTestCommand(psHarness), false);
    assert.equal(isTemporaryTestHarness('$env:TEMP = "C:\\tmp"; node --test tests/unit/a.test.mjs'), false);
    assert.equal(isVerificationTestCommand('$env:TEMP = "C:\\tmp"; node --test tests/unit/a.test.mjs'), true);

    // 2) Pure `before` hook spawn EPERM classification (and rejection of mixed real assertion failures).
    const hookEpermOutput = [
      'ℹ tests 2',
      'ℹ suites 1',
      'ℹ pass 0',
      'ℹ fail 0',
      'ℹ cancelled 2',
      'ℹ skipped 0',
      'ℹ todo 0',
      '✖ failing tests:',
      'test at tests/acceptance/phase1.test.mjs:10:1',
      '✖ P1-01: health check',
      '  \'test did not finish before its parent and was cancelled\'',
      'test at tests/acceptance/phase1.test.mjs:20:1',
      '✖ P1-02: boards list',
      '  \'test did not finish before its parent and was cancelled\'',
      'test at tests/acceptance/phase1.test.mjs:5:1',
      '✖ before',
      '  Error: spawn EPERM',
      '    at ChildProcess.spawn (node:internal/child_process:441:11)',
      '    at TestHook.run (node:internal/test_runner/test:1214:15)',
    ].join('\n');
    assert.equal(isOnlyNodeTestHookSpawnEperm(hookEpermOutput), true);
    assert.equal(isOnlyNodeTestHookSpawnEperm(`${hookEpermOutput}\n  AssertionError: expected 200`), false);

    // 3) Narrow ERR_UNSUPPORTED_DIR_IMPORT classification: only test entrypoint dir, never an internal app import.
    const unitDirAbs = resolve(ws, 'tests/unit');
    const dirEntryErr = [
      'ℹ tests 1',
      'ℹ pass 0',
      'ℹ fail 1',
      `Error [ERR_UNSUPPORTED_DIR_IMPORT]: Directory import '${unitDirAbs}' is not supported resolving ES modules imported from ${resolve(ws, 'node_modules/runner.mjs')}`,
    ].join('\n');
    assert.equal(
      isNodeDirectoryInvocationError('node --test --test-isolation=none tests/unit', ws, dirEntryErr),
      true,
    );
    const appDirErr = dirEntryErr.replace(unitDirAbs, resolve(ws, 'src/internal-dir'));
    assert.equal(
      isNodeDirectoryInvocationError('node --test --test-isolation=none tests/unit', ws, appDirErr),
      false,
    );

    // 4) Phase 2 flow: hook EPERM + temp harness + full npm.cmd test 72/72 pass -> clears covered failures, 0 gate retries!
    const mPhase2 = new TaskMonitor({ taskId: 'm1-p2', executionPath: ws }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
    recordEdit((event) => mPhase2.onEvent(event), ws, 'e1', 'server.mjs');
    runShell(mPhase2, 'c1', 'node --test --test-isolation=none tests/acceptance/phase1.test.mjs tests/acceptance/phase2.test.mjs', 1, hookEpermOutput);
    assert.equal(mPhase2.observedFailures()[0].blockReason, 'sandbox-runner');
    runShell(mPhase2, 'c-tmp', psHarness, 1, 'ℹ tests 2\nℹ pass 0\nℹ fail 2\nAssertionError: temp probe');
    assert.equal(mPhase2.observedFailures().length, 1, 'temporary PowerShell harness must not register as a mandatory gate failure');
    runShell(mPhase2, 'c-full', 'npm.cmd test', 0, 'ℹ tests 72\nℹ pass 72\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0');
    assert.deepEqual(mPhase2.observedFailures(), []);
    assert.equal(mPhase2.verificationSummary().status, 'passed');
    assert.equal(mPhase2.evaluateVerificationGate().allow, true);
    // Writing/editing a scratch probe inside OS temp dir after full pass must NOT mark workspace tests stale!
    mPhase2.onEvent({ type: 'tool/call', data: { name: 'write_file', callId: 'e-temp', arguments: { path: join(tmpdir(), 'tsumiki-browser-smoke.mjs') } } });
    assert.equal(mPhase2.verificationSummary().status, 'passed');
    assert.equal(mPhase2.evaluateVerificationGate().allow, true);
    mPhase2.dispose();

    // A fresh targeted run verifies the latest edit for ordinary L3.
    const mPhase1 = new TaskMonitor({ taskId: 'm1-p1', executionPath: ws }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
    recordEdit((event) => mPhase1.onEvent(event), ws, 'e1', 'server.mjs');
    runShell(mPhase1, 'c-dir', 'node --test --test-isolation=none tests/unit', 1, dirEntryErr);
    assert.equal(mPhase1.observedFailures()[0].blockReason, 'test-invocation');
    runShell(mPhase1, 'c-full-1', 'npm.cmd test', 0, 'ℹ tests 38\nℹ pass 38\nℹ fail 0\nℹ skipped 0');
    assert.deepEqual(mPhase1.observedFailures(), []);
    assert.equal(mPhase1.verificationSummary().status, 'passed');
    recordEdit((event) => mPhase1.onEvent(event), ws, 'e2', 'server.mjs');
    assert.equal(mPhase1.verificationSummary().status, 'stale');
    runShell(mPhase1, 'c-unit', 'node --test --test-name-pattern validation tests/unit/validation.test.mjs', 0,
      'ℹ tests 10\nℹ pass 10\nℹ fail 0\nℹ skipped 0');
    assert.equal(mPhase1.verificationSummary().status, 'passed');
    assert.equal(mPhase1.evaluateVerificationGate().allow, true);
    mPhase1.dispose();

    // Zero executed tests leave the latest real failure in place.
    const mUncovered = new TaskMonitor({ taskId: 'm-uncovered', executionPath: ws }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
    recordEdit((event) => mUncovered.onEvent(event), ws, 'e1', 'packages/other/index.js');
    runShell(mUncovered, 'c-root-fail', 'node --test tests/unit/a.test.mjs', 1, 'ℹ tests 1\nℹ pass 0\nℹ fail 1\nAssertionError: root bug');
    runShell(mUncovered, 'c-other-fail', 'node --test tests/unit/b.test.mjs', 1, 'ℹ tests 1\nℹ pass 0\nℹ fail 1\nAssertionError: other pkg bug', 'packages/other');
    runShell(mUncovered, 'c-empty', 'npm test', 0, 'ℹ tests 0\nℹ pass 0\nℹ fail 0\nℹ skipped 0');
    assert.equal(mUncovered.observedFailures().length, 1);
    assert.match(mUncovered.observedFailures()[0].command, /b\.test\.mjs/u);
    assert.equal(mUncovered.verificationSummary().status, 'failed');
    assert.equal(mUncovered.evaluateVerificationGate().allow, false);
    runShell(mUncovered, 'c-root-full', 'npm test', 0, 'ℹ tests 10\nℹ pass 10\nℹ fail 0\nℹ skipped 0');
    assert.equal(mUncovered.verificationSummary().status, 'passed');
    assert.deepEqual(mUncovered.observedFailures(), []);
    mUncovered.dispose();

    // A pipe's exit code alone does not prove a pass. A matching status report and
    // completed test summary can confirm the test even when the output is filtered.
    const mPiped = new TaskMonitor({ taskId: 'm-piped', executionPath: ws }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
    recordEdit((event) => mPiped.onEvent(event), ws, 'e1', 'src/api.mjs');
    runShell(mPiped, 'p1', 'node --test --test-name-pattern P2-14 tests/acceptance/phase2.test.mjs 2>&1 | Select-String "failed"', 1,
      '✖ P2-14: frontend markers\nℹ tests 14\nℹ pass 13\nℹ fail 1');
    runShell(mPiped, 'p2', 'node --test tests/unit/phase2-api.test.mjs 2>&1 | Out-String', 1,
      '✖ activity log\nℹ tests 12\nℹ pass 11\nℹ fail 1');
    assert.equal(mPiped.observedFailures().length, 1);
    runShell(mPiped, 'p2-piped-pass', 'node --test tests/unit/phase2-api.test.mjs 2>&1 | Out-String', 0,
      'ℹ tests 12\nℹ pass 12\nℹ fail 0\nℹ skipped 0');
    assert.equal(mPiped.observedFailures().length, 1);
    const pipeGate = mPiped.evaluateVerificationGate();
    assert.equal(pipeGate.allow, false);
    assert.match(pipeGate.followupPrompt, /re-run node --test tests\/unit\/phase2-api\.test\.mjs directly \(without pipes or shell wrappers\)/u);
    const report = 'Write-Host "EXIT CODE: $LASTEXITCODE"';
    runShell(mPiped, 'wrong-exit', 'npm test; node --version; ' + report, 0,
      'ℹ tests 140\nℹ pass 140\nℹ fail 0\nℹ skipped 0\nEXIT CODE: 0');
    assert.equal(mPiped.verificationSummary().status, 'failed');
    runShell(mPiped, 'full-pass', 'npm test 2>&1 | Select-String "tests|pass|fail|skipped"; ' + report, 0,
      'ℹ tests 140\nℹ pass 140\nℹ fail 0\nℹ skipped 0\nEXIT CODE: 0');
    assert.deepEqual(mPiped.observedFailures(), []);
    assert.equal(mPiped.verificationSummary().status, 'passed');
    assert.equal(mPiped.evaluateVerificationGate().allow, true);
    mPiped.dispose();

    const mOtherRunner = new TaskMonitor({ taskId: 'm-other-runner', executionPath: ws }, { now: () => 2000, selfCheckSeconds: 0, attentionSeconds: 0 });
    recordEdit((event) => mOtherRunner.onEvent(event), ws, 'e1', 'packages/other/index.js');
    const npmName = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    runShell(mOtherRunner, 'fail', `${npmName} run test:unit 2>&1 | Out-String | Out-Host`, 1,
      'AssertionError: test failed', 'packages/other');
    const retry = mOtherRunner.evaluateVerificationGate();
    assert.equal(retry.allow, false);
    assert.match(retry.followupPrompt, /cwd packages[/\\]other/u);
    runShell(mOtherRunner, 'pass', 'npm run test:unit', 0, '12 passed', 'packages/other');
    assert.deepEqual(mOtherRunner.observedFailures(), []);
    assert.equal(mOtherRunner.verificationSummary().status, 'passed');
    mOtherRunner.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
