import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Session, SessionId } from '@deepseek-ai/dsh-session';

import {
  inspectTaskCommandGrant,
  verifyPinnedFiles,
} from '../src/runtime/permission-policy.js';
import { AUTO_FULL_ACCESS_DECIDER, PermissionBridge } from '../src/runtime/permissions.js';

function makeWorkspaceFixture() {
  const root = mkdtempSync(join(tmpdir(), 'taskbridge-policy-'));
  mkdirSync(join(root, 'tests', 'test_ext_intersphinx'), { recursive: true });
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'policy-fixture',
    version: '1.0.0',
    scripts: {
      test: 'node --test',
      'pre-commit': 'npm test',
      build: 'node scripts/build.js',
      lint: 'eslint src',
    },
  }, null, 2));
  writeFileSync(join(root, 'pytest.ini'), '[pytest]\n');
  writeFileSync(join(root, 'scripts', 'gen.py'), 'print("v1")\n');
  writeFileSync(join(root, 'tests', 'test_ext_intersphinx', 'test_ext_intersphinx.py'), 'def test_ok(): pass\n');
  return root;
}

function createBoundBridge(workspacePath, extraOptions = {}) {
  const sessionId = SessionId(`session-policy-${Math.random().toString(16).slice(2, 8)}`);
  const session = Session.create(sessionId, [], {
    version: 4,
    id: sessionId,
    createdAt: Date.now(),
    cwd: workspacePath,
    isSeeded: false,
  });
  const injected = [];
  const pendingEvents = [];
  const settledEvents = [];
  const agent = {
    id: 'agent-policy',
    session,
    inject: (msg) => injected.push(msg),
  };
  const bridge = new PermissionBridge({
    taskId: 'task-policy-1',
    connectionId: 'local-mcp',
    workspacePath,
    onPending: (view) => pendingEvents.push(view),
    onSettled: (entry) => settledEvents.push(entry),
    ...extraOptions,
  });
  bridge.arm(agent);
  let turn = 0;
  const ask = (toolName, args, reason = 'worker claim') => {
    turn += 1;
    const callId = `call-${turn}`;
    session.append('turn/start', { turn });
    session.append('tool/call', {
      turn,
      step: 1,
      callId,
      name: toolName,
      arguments: JSON.stringify(args),
    });
    const askAgain = () => bridge.answer({ agent, toolName, callId, reason });
    return {
      turn,
      promise: askAgain(),
      askAgain,
      close: () => session.append('turn/end', { turn, reason: 'stop' }),
    };
  };
  return { bridge, ask, injected, pendingEvents, settledEvents };
}

function approve(bridge, pending, scope = 'once') {
  assert.equal(pending.argumentsComplete, true);
  bridge.decide({ requestId: pending.requestId, decision: 'allow-once', fingerprint: pending.fingerprint, scope });
}

test('native sandbox escalations honor repeat, automatic and commander budgets independently', async (t) => {
  const ws = makeWorkspaceFixture();
  const { bridge, ask, pendingEvents, settledEvents } = createBoundBridge(ws, {
    autoApproveFullAccess: () => true,
  });
  t.after(() => {
    bridge.dispose();
    rmSync(ws, { recursive: true, force: true });
  });
  const args = { command: 'npm.cmd test', sandbox_permissions: 'danger-full-access' };
  const reason = 'escalate sandbox to danger-full-access: the test needs a subprocess';
  for (let index = 0; index < 2; index += 1) {
    if (index === 1) {
      const duplicate = ask('pwsh', args, reason);
      assert.equal(pendingEvents.at(-1).automaticApprovalBlock, 'repeated-without-progress');
      approve(bridge, pendingEvents.at(-1), 'task-command');
      assert.equal(await duplicate.promise, 'allowed-once');
      assert.equal(settledEvents.at(-1).verified.scope, 'once');
      duplicate.close();
      writeFileSync(join(ws, 'package.json'), '{"scripts":{"test":"node --test"}}');
    }
    const request = ask('pwsh', args, reason);
    assert.equal(await request.promise, 'allowed-once');
    request.close();
    const decision = settledEvents.at(-1);
    assert.equal(decision.decidedBy, AUTO_FULL_ACCESS_DECIDER);
    assert.equal(decision.grant.appliesTo, 'this-call-only');
    assert.equal(decision.standingModeUnchanged, true);
  }
  assert.equal(pendingEvents.length, 1);
  assert.equal(bridge.summaryView().policyAllowed, 2);
  assert.equal(bridge.summaryView().commanderDecided, 1);

  const blocked = ask('pwsh', { ...args, command: 'npm.cmd test; git status --short' }, reason);
  assert.equal(await blocked.promise, 'rejected');
  blocked.close();
  assert.equal(settledEvents.at(-1).decidedBy, 'policy-reject');

  const manual = ask('pwsh', args, reason);
  assert.equal(pendingEvents.length, 2);
  assert.equal(pendingEvents.at(-1).automaticApprovalBlock, 'task-budget');
  bridge.decide({ requestId: pendingEvents.at(-1).requestId, decision: 'reject' });
  assert.equal(await manual.promise, 'rejected');
  manual.close();

  const denied = ask('pwsh', args, 'Auto review denied tool pwsh: review required');
  assert.equal(await denied.promise, 'rejected');
  assert.equal(pendingEvents.length, 2, 'the commander review budget still applies');
  assert.equal(bridge.summaryView().taskCommandReused, 0);
  denied.close();
  assert.equal(bridge.summaryView().policyAllowed, 2);
});

test('Auto Review denials and unknown requests only permit a single reviewed call', async (t) => {
  const ws = makeWorkspaceFixture();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  for (const standingSandboxMode of ['workspace-write', 'danger-full-access']) {
    const { bridge, ask, pendingEvents, settledEvents } = createBoundBridge(ws, {
      autoApproveFullAccess: () => true, standingSandboxMode,
    });
    t.after(() => bridge.dispose());
    const args = { command: 'npm.cmd test', sandbox_permissions: 'danger-full-access' };
    for (const [reason, source] of [
      ['Auto review denied tool pwsh: review required', 'native-auto-review-denial'],
      ['worker claim', 'unknown'],
    ]) {
      const request = ask('pwsh', args, reason);
      const pending = pendingEvents.at(-1);
      assert.equal(pending.standingSandboxMode, standingSandboxMode);
      assert.equal(pending.requestSource, source);
      approve(bridge, pending, 'task-command');
      assert.equal(await request.promise, 'allowed-once');
      assert.equal(settledEvents.at(-1).verified.scope, 'once');
      request.close();
    }
    assert.equal(bridge.summaryView().policyAllowed, 0);
    assert.equal(bridge.summaryView().activeTaskCommandGrants, 0);
  }
});

test('inline probes, temp redirections, git mutations and .env reads auto-reject locally with agent.inject steering', async () => {
  const ws = makeWorkspaceFixture();
  const { bridge, ask, pendingEvents, injected, settledEvents } = createBoundBridge(ws);
  const externalPython = process.platform === 'win32'
    ? 'E:\\TaskBridge-Bench\\cache\\sphinx\\.venv\\Scripts\\python.exe'
    : '/opt/bench/sphinx/.venv/bin/python3';

  try {
    const badCommands = [
      `& "${externalPython}" -c "import sphinx; print(1)"`,
      `$exe='${externalPython}'\n& $exe -c "print('sneaky')"`,
      'node -e "console.log(process.env)"',
      `Set-Location "${ws}"\ngit --no-pager diff HEAD > $env:TEMP\\res.diff 2>&1`,
      'git commit -m "sneaky commit"',
      'git push origin main',
      'pwsh -EncodedCommand SQBFAFgA',
      'cat .env',
    ];

    for (const command of badCommands) {
      const req = ask('pwsh', {
        command,
        sandbox_permissions: 'danger-full-access',
        justification: 'quick probe',
      });
      assert.equal(await req.promise, 'rejected', `expected auto-reject for: ${command}`);
      req.close();
    }

    assert.equal(pendingEvents.length, 0, 'auto-rejected probes must not wake the host');
    const distinctReasons = new Set(settledEvents.map((entry) => entry.decisionReason));
    assert.equal(injected.length, distinctReasons.size, 'each distinct local remedy is injected once');
    assert.equal(bridge.summaryView().policyRejected, badCommands.length);
  } finally {
    bridge.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('task-command evidence validates pinned content and excludes overwriting operations', () => {
  const ws = makeWorkspaceFixture();
  try {
    const input = {
      workspacePath: ws,
      toolName: 'bash',
      parsedArgs: { command: 'python scripts/gen.py', justification: 'first request' },
    };
    const original = inspectTaskCommandGrant(input);
    const repeated = inspectTaskCommandGrant({
      ...input,
      parsedArgs: { ...input.parsedArgs, justification: 'repeat' },
    });
    assert.equal(original.reusableEligible, true);
    assert.equal(original.signature, repeated.signature);
    assert.equal(verifyPinnedFiles(ws, original.pinnedFiles), true);
    assert.equal(original.pinnedFiles['tsconfig.json'], null);
    writeFileSync(join(ws, 'tsconfig.json'), '{}');
    assert.equal(verifyPinnedFiles(ws, original.pinnedFiles), false);
    rmSync(join(ws, 'tsconfig.json'));
    assert.equal(verifyPinnedFiles(ws, original.pinnedFiles), true);
    writeFileSync(join(ws, 'scripts', 'gen.py'), 'print("new content")');
    assert.equal(verifyPinnedFiles(ws, original.pinnedFiles), false);
    assert.equal(inspectTaskCommandGrant({
      ...input,
      toolName: 'pwsh',
      parsedArgs: { command: 'Copy-Item pytest.ini copied.ini -Force' },
    }).reusableEligible, false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('workspace-bound requests get local feedback and a single blocker after repeated refusal', async () => {
  const ws = makeWorkspaceFixture();
  const blockers = [];
  const { bridge, ask, pendingEvents, injected } = createBoundBridge(ws, {
    onBlocked: (facts) => blockers.push(facts),
    maxConsecutiveIdentical: 3,
  });
  try {
    const command = 'python -m pytest -q tests 2>&1 | Select-String -Pattern "FAILED"';
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const request = ask('pwsh', { command, justification: 'try ' + attempt });
      assert.equal(await request.promise, 'rejected');
      request.close();
    }
    assert.equal(pendingEvents.length, 0);
    assert.equal(injected.length, 1);
    assert.match(injected[0].content.map((part) => part.text).join(' '), /--tb=short/u);
    assert.equal(blockers.length, 1);
    assert.equal(blockers[0].repeats, 3);
    const direct = ask('pwsh', { command: 'python -m pytest -q --tb=short tests' });
    approve(bridge, pendingEvents[0]);
    assert.equal(await direct.promise, 'allowed-once');
    direct.close();
  } finally {
    bridge.dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('workspace-bound reviews reuse an explicit grant across timeout changes and still bind the requested access', async (t) => {
  const ws = makeWorkspaceFixture();
  const { bridge, ask, pendingEvents, settledEvents } = createBoundBridge(ws);
  t.after(() => { bridge.dispose(); rmSync(ws, { recursive: true, force: true }); });
  const run = (command, options = {}) => ask('pwsh', {
    command, sandbox_permissions: 'danger-full-access', ...options,
  }, 'escalate sandbox to danger-full-access: a project check needs subprocesses');
  const truncated = run('custom-check ' + 'x'.repeat(9000));
  assert.equal(await truncated.promise, 'rejected');
  truncated.close();
  assert.equal(pendingEvents.length, 0);

  const first = run('custom-check suite-a', { timeoutMs: 10_000 });
  approve(bridge, pendingEvents[0], 'task-command');
  assert.equal(await first.promise, 'allowed-once');
  first.close();
  for (const timeoutOptions of [{ timeoutMs: 20_000 }, {}]) {
    const rerun = run('custom-check suite-a', timeoutOptions);
    assert.equal(pendingEvents.length, 1);
    assert.equal(await rerun.promise, 'allowed-once');
    assert.notEqual(settledEvents.at(-1).fingerprint, pendingEvents[0].fingerprint);
    rerun.close();
  }
  assert.equal(bridge.summaryView().taskCommandReused, 2);

  const changedMode = run('custom-check suite-a', { sandbox_permissions: 'workspace-write' });
  assert.equal(pendingEvents[1].requestedAccess.mode, 'workspace-write');
  bridge.decide({ requestId: pendingEvents[1].requestId, decision: 'reject' });
  assert.equal(await changedMode.promise, 'rejected');
  changedMode.close();
  const duplicate = run('custom-check suite-a', { sandbox_permissions: 'workspace-write' });
  assert.equal(await duplicate.promise, 'rejected');
  duplicate.close();
  assert.equal(settledEvents.at(-1).verified.policyRule, 'POLICY_DUPLICATE_REVIEW');
  const overBudget = run('custom-check suite-b');
  assert.equal(await overBudget.promise, 'rejected');
  overBudget.close();
  assert.equal(settledEvents.at(-1).verified.policyRule, 'POLICY_REVIEW_BUDGET');
  assert.equal(pendingEvents.length, 2);
});

test('changing or omitting the timeout cannot reopen a refused permission review', async (t) => {
  const ws = makeWorkspaceFixture();
  const { bridge, ask, pendingEvents, settledEvents } = createBoundBridge(ws);
  t.after(() => { bridge.dispose(); rmSync(ws, { recursive: true, force: true }); });
  const run = (options = {}) => ask('pwsh', {
    command: 'npm run pre-commit', sandbox_permissions: 'danger-full-access', ...options,
  });

  const first = run({ timeoutMs: 10_000 });
  bridge.decide({ requestId: pendingEvents[0].requestId, decision: 'reject' });
  assert.equal(await first.promise, 'rejected');
  first.close();

  for (const timeoutOptions of [{ timeoutMs: 20_000 }, {}]) {
    const duplicate = run(timeoutOptions);
    assert.equal(pendingEvents.length, 1);
    assert.equal(await duplicate.promise, 'rejected');
    assert.equal(settledEvents.at(-1).verified.policyRule, 'POLICY_DUPLICATE_REVIEW');
    duplicate.close();
  }
});

test('after a one-time approval, a new call can use the remaining budget to retest edited source', async (t) => {
  const ws = makeWorkspaceFixture();
  const source = join(ws, 'src', 'pattern.ts');
  writeFileSync(source, 'export const matched = false;\n');
  const { bridge, ask, pendingEvents, settledEvents } = createBoundBridge(ws);
  t.after(() => { bridge.dispose(); rmSync(ws, { recursive: true, force: true }); });
  const run = () => ask('pwsh', { command: 'npm run pre-commit', sandbox_permissions: 'danger-full-access' });
  const first = run();
  const { requestId, fingerprint } = pendingEvents[0];
  bridge.decide({ requestId, fingerprint, decision: 'allow-once' });
  assert.equal(await first.promise, 'allowed-once');
  assert.equal(await first.askAgain(), 'rejected');
  assert.equal(settledEvents.at(-1).verified.policyRule, 'POLICY_DUPLICATE_REVIEW');
  assert.equal(pendingEvents.length, 1);
  first.close();

  writeFileSync(source, 'export const matched = true;\n');
  const rerun = run();
  assert.equal(pendingEvents.length, 2);
  assert.notEqual(pendingEvents[1].callId, pendingEvents[0].callId);
  approve(bridge, pendingEvents[1]);
  assert.equal(await rerun.promise, 'allowed-once');
  rerun.close();

  const overBudget = run();
  assert.equal(await overBudget.promise, 'rejected');
  assert.equal(settledEvents.at(-1).verified.policyRule, 'POLICY_REVIEW_BUDGET');
  assert.equal(pendingEvents.length, 2);
  assert.equal(bridge.summaryView().taskCommandReused, 0);
  overBudget.close();
});
