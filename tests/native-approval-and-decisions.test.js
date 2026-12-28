import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  configureDelegatedSession,
  armDelegatedPolicyGuard,
  inspectNativeApprovalCapabilities,
  SandboxPolicyError,
  SANDBOX_CODES,
} from '../src/runtime/sandbox.js';
import { inspectVerificationCommand, captureBaselineConfigSnapshot } from '../src/runtime/verification-policy.js';
import { createMcpServer, TOOLS } from '../src/mcp/server.js';
import { createExecutionHandler } from '../src/http/execution-plane.js';
import { DecisionStore, DECISION_STATUSES } from '../src/jobs/decision-store.js';

function createFakeDshHarness({ autoAvailable = true, initialPreset = 'workspace-write', cwd = process.cwd() } = {}) {
  let autoLive = autoAvailable;
  const listeners = new Map();
  const events = [];
  let preset = initialPreset;
  let sandboxMode = 'workspace-write';
  let approvalPolicy = 'ask';

  const ctx = {
    on(event, fn, opts = {}) {
      if (!listeners.has(event)) listeners.set(event, []);
      const list = listeners.get(event);
      if (opts?.prepend) list.unshift(fn);
      else list.push(fn);
      return () => {
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
    async runPreExecute(exec, downstream) {
      const chain = [...(listeners.get('tools/pre-execute') ?? [])];
      let idx = 0;
      const next = async () => {
        if (idx >= chain.length) return downstream(exec);
        const fn = chain[idx++];
        return await fn(exec, next);
      };
      return await next();
    },
    get(name) {
      if (name === 'permissionPresets') return services.permissionPresets;
      if (name === 'sandboxPolicy') return services.sandboxPolicy;
      if (name === 'approval') return services.approval;
      if (name === 'userQuestions') return services.userQuestions;
      return null;
    },
  };

  const session = {
    id: 'sess-1',
    header: { cwd },
    append(type, data) {
      events.push({ type, data });
      if (type === 'sandbox/mode') sandboxMode = data.mode;
      if (type === 'approval/policy') approvalPolicy = data.policy;
      if (type === 'permission/preset') preset = data.preset;
    },
  };

  const services = {
    ctx,
    permissionPresets: {
      catalog() {
        const options = [
          { value: 'workspace-write', name: 'Workspace write' },
          { value: 'danger-full-access', name: 'Full access' },
          ...(autoLive ? [{ value: 'auto', name: 'Auto' }] : []),
        ];
        return { options, defaultOptions: options.slice(0, 2), defaultPreset: 'workspace-write' };
      },
      set(sess, name) {
        if (name === 'auto' && !autoLive) throw new Error('auto preset unavailable');
        sess.append('permission/preset', { preset: name });
        if (name === 'auto') {
          sess.append('sandbox/mode', { mode: 'danger-full-access' });
          sess.append('approval/policy', { policy: 'ask' });
        } else if (name === 'danger-full-access') {
          sess.append('sandbox/mode', { mode: 'danger-full-access' });
          sess.append('approval/policy', { policy: 'never' });
        } else if (name === 'workspace-write') {
          sess.append('sandbox/mode', { mode: 'workspace-write' });
          sess.append('approval/policy', { policy: 'ask' });
        }
      },
      current() {
        if (preset === 'auto' && autoLive && sandboxMode === 'danger-full-access' && (approvalPolicy === 'ask' || approvalPolicy === 'never')) {
          return 'auto';
        }
        if (sandboxMode === 'danger-full-access' && approvalPolicy === 'never') return 'danger-full-access';
        if (sandboxMode === 'workspace-write' && approvalPolicy === 'ask') return 'workspace-write';
        return 'custom';
      },
    },
    sandboxPolicy: {
      resolve() {
        return { mode: sandboxMode, workspaceRoot: cwd };
      },
    },
    approval: {
      effectivePolicy() { return approvalPolicy; },
      overrideOf() { return approvalPolicy; },
    },
    userQuestions: {
      ask: async () => ({ answers: [] }),
    },
  };

  const agent = { id: 'agent-1', session, ctx };

  return {
    ctx,
    agent,
    session,
    services,
    events,
    stepEvent(type, step, source = session) {
      ctx.emit('session/event', source, { type, data: { turn: 1, step } });
    },
    hotUnloadAuto() {
      autoLive = false;
      // Mirrors real DSH auto-review dispose: migrates active auto sessions to danger-full-access!
      services.permissionPresets.set(session, 'danger-full-access');
      ctx.emit('permission-presets/catalog-changed');
    },
    driftPreset(nextPreset) {
      services.permissionPresets.set(session, nextPreset);
    },
  };
}

test('P01: full access sets auto then never in order, verifies read-back, and rejects bare danger-full-access + never', () => {
  const h = createFakeDshHarness({ autoAvailable: true });
  const cap = inspectNativeApprovalCapabilities(h.ctx);
  assert.equal(cap.autoPresetAvailable, true);
  assert.equal(cap.autoStatus, 'configurable'); // Never reports "active" before session init.

  const configured = configureDelegatedSession(h.agent, h.services, {
    sandboxMode: 'danger-full-access',
    placementMode: 'isolated',
  });
  assert.equal(configured.preset, 'auto');
  assert.equal(configured.mode, 'danger-full-access');
  assert.equal(configured.approvalPolicy, 'never');
  assert.equal(configured.autoReview, true);
  assert.equal(configured.bridged, false);

  // Verify ordering: auto preset set BEFORE pinning approval/policy = never.
  const presetIdx = h.events.findIndex((e) => e.type === 'permission/preset' && e.data.preset === 'auto');
  const neverIdx = h.events.findLastIndex((e) => e.type === 'approval/policy' && e.data.policy === 'never');
  assert.ok(presetIdx >= 0 && neverIdx > presetIdx);

  // Simulate a harness that returns bare danger-full-access + never instead of auto -> MUST refuse.
  const fakeBareServices = {
    ...h.services,
    permissionPresets: {
      ...h.services.permissionPresets,
      current: () => 'danger-full-access',
    },
  };
  assert.throws(
    () => configureDelegatedSession(h.agent, fakeBareServices, { sandboxMode: 'danger-full-access' }),
    (err) => err instanceof SandboxPolicyError && err.code === SANDBOX_CODES.autoReviewUnavailable,
  );
});

test('P02/P04: missing Auto component refuses startup; AUTO_REVIEW_DENIED counts and continues; AUTO_REVIEW_FAILED halts without bare fallback', async () => {
  const noAuto = createFakeDshHarness({ autoAvailable: false });
  assert.throws(
    () => configureDelegatedSession(noAuto.agent, noAuto.services, { sandboxMode: 'danger-full-access' }),
    (err) => err instanceof SandboxPolicyError && err.code === SANDBOX_CODES.autoReviewUnavailable,
  );

  const h = createFakeDshHarness({ autoAvailable: true });
  const configured = configureDelegatedSession(h.agent, h.services, { sandboxMode: 'danger-full-access' });
  const failures = [];
  const guard = armDelegatedPolicyGuard({
    agent: h.agent,
    session: h.session,
    services: h.services,
    configured,
    ctx: h.ctx,
    onReviewFailure: (info) => failures.push(info),
  });

  // Simulate 5 builds/test runs with 2 AUTO_REVIEW_DENIED — no old 2-request budget, no host wakeup, no ask popup.
  h.stepEvent('step/start', 1);
  for (let i = 0; i < 3; i += 1) {
    const res = await h.ctx.runPreExecute({ agent: h.agent, name: 'bash' }, async () => ({ kind: 'allow' }));
    assert.equal(res.kind, 'allow');
  }
  const denied1 = await h.ctx.runPreExecute({ agent: h.agent, name: 'bash' }, async () => ({
    kind: 'deny',
    reason: 'rejected',
    info: { code: 'AUTO_REVIEW_DENIED' },
  }));
  assert.equal(denied1.kind, 'deny');
  assert.equal(guard.frozen, false);

  // Downstream emitting `ask` is converted to `deny` (zero Desktop popups).
  const askBlocked = await h.ctx.runPreExecute({ agent: h.agent, name: 'bash' }, async () => ({ kind: 'ask', reason: 'confirm' }));
  assert.equal(askBlocked.kind, 'deny');
  assert.equal(guard.snapshot().autoReviewDenied, 2);
  h.stepEvent('step/end', 1);

  // A new tool request still needs its own decision.
  h.stepEvent('step/start', 2);
  const fail1 = await h.ctx.runPreExecute({ agent: h.agent, name: 'bash' }, async () => ({
    kind: 'deny',
    reason: 'Unexpected token \'<\', "<｜DSML｜ ca"... is not valid JSON',
    info: { code: 'AUTO_REVIEW_FAILED' },
  }));
  assert.equal(fail1.kind, 'deny');
  assert.match(fail1.reason, /NOT executed.*Retry this tool call with the same arguments/u);
  h.stepEvent('step/end', 2);
  assert.equal(guard.frozen, false);
  assert.equal(failures.length, 0);

  h.stepEvent('step/start', 3);
  const fail2 = await h.ctx.runPreExecute({ agent: h.agent, name: 'bash' }, async () => ({
    kind: 'deny',
    reason: 'auto-review: reviewer ended with tool-calls',
    info: { code: 'AUTO_REVIEW_FAILED' },
  }));
  assert.equal(fail2.kind, 'deny');
  assert.match(fail2.reason, /reviewer ended with tool-calls.*Retry this tool call/u);
  h.stepEvent('step/end', 3);
  assert.equal(guard.frozen, false);
  assert.equal(failures.length, 0);

  // A successful review resets the streak. A step without any reviews does not.
  h.stepEvent('step/start', 4);
  const recovered = await h.ctx.runPreExecute({ agent: h.agent, name: 'bash' }, async () => ({ kind: 'allow' }));
  assert.equal(recovered.kind, 'allow');
  h.stepEvent('step/end', 4);
  assert.equal(guard.frozen, false);

  for (const step of [5, 6, 7, 8]) {
    h.stepEvent('step/start', step);
    if (step === 6) {
      h.stepEvent('step/end', step);
      continue;
    }
    const retryable = await h.ctx.runPreExecute({ agent: h.agent, name: 'bash' }, async () => ({
      kind: 'deny',
      reason: 'reviewer error',
      info: { code: 'AUTO_REVIEW_FAILED' },
    }));
    assert.equal(retryable.kind, 'deny');
    assert.equal(guard.frozen, false);
    h.stepEvent('step/end', step);
  }
  assert.equal(guard.frozen, true);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, SANDBOX_CODES.autoReviewFailed);
  assert.equal(failures[0].consecutiveFailedSteps, 3);
  assert.equal(failures[0].totalFailedSteps, 5);

  const snap = guard.dispose();
  assert.equal(snap.autoReviewFailed, 5);
  assert.equal(snap.reusable, false);
});

test('P04b: a late verdict breaks the streak, but mixed steps still count toward the shared six-step limit', async () => {
  const hCap = createFakeDshHarness({ autoAvailable: true });
  const cfgCap = configureDelegatedSession(hCap.agent, hCap.services, { sandboxMode: 'danger-full-access' });
  const capFailures = [];
  const capGuard = armDelegatedPolicyGuard({
    agent: hCap.agent,
    session: hCap.session,
    services: hCap.services,
    configured: cfgCap,
    ctx: hCap.ctx,
    onReviewFailure: (info) => capFailures.push(info),
  });
  const failure = { kind: 'deny', reason: 'parse error', info: { code: 'AUTO_REVIEW_FAILED' } };
  const denial = { kind: 'deny', reason: 'policy denied', info: { code: 'AUTO_REVIEW_DENIED' } };
  const child = { parent: hCap.agent, session: { id: 'sess-child' } };
  hCap.ctx.emit('agent/created', { agent: child });
  const steps = [
    [failure, failure],
    [failure, failure],
    [failure, failure, { kind: 'allow' }],
    [denial, failure, failure],
    [failure, failure],
    [failure, failure, denial],
  ];
  for (const [index, decisions] of steps.entries()) {
    const step = index + 1;
    const agent = step <= 3 ? hCap.agent : child;
    hCap.stepEvent('step/start', step, agent.session);
    for (const decision of decisions) {
      const result = await hCap.ctx.runPreExecute({ agent, name: 'read' }, async () => decision);
      assert.equal(result.kind, decision.kind);
      if (decision === denial) assert.equal(result.reason, denial.reason);
    }
    assert.equal(capGuard.frozen, false);
    hCap.stepEvent('step/end', step, agent.session);
  }
  assert.equal(capGuard.frozen, true);
  assert.equal(capFailures.length, 1);
  assert.equal(capFailures[0].consecutiveFailedSteps, 0);
  assert.equal(capFailures[0].totalFailedSteps, 6);
  assert.equal(capGuard.snapshot().autoReviewFailed, 12);
  assert.equal(capGuard.snapshot().autoReviewDenied, 2);
  capGuard.dispose();
});

test('P04c: parent and child steps with the same numbers maintain independent streaks', async () => {
  const h = createFakeDshHarness();
  const configured = configureDelegatedSession(h.agent, h.services, { sandboxMode: 'danger-full-access' });
  const failures = [];
  const guard = armDelegatedPolicyGuard({
    agent: h.agent, services: h.services, configured,
    onReviewFailure: (info) => failures.push(info),
  });
  const child = { session: { id: 'child' } };
  guard.trackChildAgent(child);
  for (let step = 1; step <= 3; step += 1) {
    h.stepEvent('step/start', step);
    h.stepEvent('step/start', step, child.session);
    await h.ctx.runPreExecute({ agent: h.agent, name: 'bash' }, async () => ({
      kind: 'deny', info: { code: 'AUTO_REVIEW_FAILED' },
    }));
    await h.ctx.runPreExecute({ agent: child, name: 'read' }, async () => ({ kind: 'allow' }));
    h.stepEvent('step/end', step, child.session);
    assert.equal(guard.frozen, false);
    h.stepEvent('step/end', step);
  }
  assert.equal(guard.frozen, true);
  assert.equal(failures[0].toolName, 'bash');
  assert.equal(failures[0].totalFailedSteps, 3);
  guard.dispose();
});

test('P04d: an explicitly aborted review halts immediately without waiting for step/end', async () => {
  const hAbort = createFakeDshHarness({ autoAvailable: true });
  const cfgAbort = configureDelegatedSession(hAbort.agent, hAbort.services, { sandboxMode: 'danger-full-access' });
  const abortFailures = [];
  const abortGuard = armDelegatedPolicyGuard({
    agent: hAbort.agent,
    session: hAbort.session,
    services: hAbort.services,
    configured: cfgAbort,
    ctx: hAbort.ctx,
    onReviewFailure: (info) => abortFailures.push(info),
  });
  hAbort.stepEvent('step/start', 1);
  const aborted = await hAbort.ctx.runPreExecute({ agent: hAbort.agent, name: 'bash' }, async () => ({
    kind: 'deny',
    reason: 'Auto review of tool "bash" failed; its body was not executed: auto-review: reviewer ended with aborted ABORTED: cancelled',
    info: { code: 'AUTO_REVIEW_FAILED' },
  }));
  assert.equal(aborted.kind, 'deny');
  assert.equal(abortGuard.frozen, true);
  hAbort.stepEvent('step/end', 1);
  assert.equal(abortFailures.length, 1);
  assert.equal(abortGuard.snapshot().autoReviewFailed, 1);
  assert.equal(abortFailures[0].totalFailedSteps, undefined);
  abortGuard.dispose();
});

test('P04e: a review failure outside a tracked step cannot get unbounded retries', async () => {
  const h = createFakeDshHarness();
  const configured = configureDelegatedSession(h.agent, h.services, { sandboxMode: 'danger-full-access' });
  const guard = armDelegatedPolicyGuard({ agent: h.agent, services: h.services, configured });
  h.stepEvent('step/start', 1, { id: 'other-session' });
  const decision = await h.ctx.runPreExecute({ agent: h.agent, name: 'read' }, async () => ({
    kind: 'deny', reason: 'reviewer error', info: { code: 'AUTO_REVIEW_FAILED' },
  }));
  assert.equal(decision.kind, 'deny');
  assert.equal(decision.reason, 'reviewer error');
  assert.equal(guard.frozen, true);
  assert.equal(guard.dispose().autoReviewFailed, 1);
});

test('P03: workspace-write installs workspace-write + never without touching Auto', () => {
  const h = createFakeDshHarness({ autoAvailable: false });
  const configured = configureDelegatedSession(h.agent, h.services, {
    sandboxMode: 'workspace-write',
    placementMode: 'shared',
  });
  assert.equal(configured.mode, 'workspace-write');
  assert.equal(configured.approvalPolicy, 'never');
  assert.equal(configured.autoReview, false);
  assert.equal(configured.preset, null);
});

test('P05/P06: Auto hot-unload interleaved with tool execution executes 0 unprotected calls; PTC run_code blocked; ordinary Desktop session untouched', async () => {
  const h = createFakeDshHarness({ autoAvailable: true });
  const configured = configureDelegatedSession(h.agent, h.services, { sandboxMode: 'danger-full-access' });
  const drifts = [];
  const guard = armDelegatedPolicyGuard({
    agent: h.agent,
    session: h.session,
    services: h.services,
    configured,
    ctx: h.ctx,
    onDrift: (info) => drifts.push(info),
  });

  // P06: Outer PTC `run_code` is denied for delegated agent.
  let ptcBodyRan = false;
  const ptcRes = await h.ctx.runPreExecute({ agent: h.agent, name: 'run_code' }, async () => {
    ptcBodyRan = true;
    return { kind: 'allow' };
  });
  assert.equal(ptcRes.kind, 'deny');
  assert.equal(ptcRes.info.code, SANDBOX_CODES.ptcUnsupported);
  assert.equal(ptcBodyRan, false);

  // P06: Non-delegated ordinary Desktop agent is NOT intercepted.
  const desktopAgent = { id: 'desktop-chat', session: { id: 'desktop-sess' } };
  const desktopRes = await h.ctx.runPreExecute({ agent: desktopAgent, name: 'run_code' }, async () => ({ kind: 'allow' }));
  assert.equal(desktopRes.kind, 'allow');

  // P05: Child subagent inherits guard; Auto hot-unload freezes BOTH parent and child with 0 unprotected executions.
  const childAgent = { id: 'child-1', parent: h.agent, session: h.session };
  h.ctx.emit('agent/created', { agent: childAgent, parent: h.agent });

  h.hotUnloadAuto();
  assert.equal(drifts.length, 1);
  assert.equal(drifts[0].code, SANDBOX_CODES.autoReviewDrift);

  let unprotectedExecs = 0;
  const parentAfterUnload = await h.ctx.runPreExecute({ agent: h.agent, name: 'bash' }, async () => {
    unprotectedExecs += 1;
    return { kind: 'allow' };
  });
  const childAfterUnload = await h.ctx.runPreExecute({ agent: childAgent, name: 'bash' }, async () => {
    unprotectedExecs += 1;
    return { kind: 'allow' };
  });
  assert.equal(parentAfterUnload.kind, 'cancel');
  assert.equal(childAfterUnload.kind, 'cancel');
  assert.equal(unprotectedExecs, 0);

  guard.dispose();
});

test('P07: verification-policy retains command inspection and build config snapshot after retiring permission-policy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-verif-policy-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }));
    const snap1 = captureBaselineConfigSnapshot(dir);
    assert.ok(snap1?.digests['package.json']);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'echo pwned' } }));
    const snap2 = captureBaselineConfigSnapshot(dir);
    assert.notEqual(snap1.digests['package.json'], snap2.digests['package.json']);

    // Shell wrapper and git mutation remain rejected.
    assert.equal(inspectVerificationCommand(['bash', '-c', 'npm test'], dir, dir).reject, true);
    assert.equal(inspectVerificationCommand(['git', 'commit', '-m', 'x'], dir, dir).reject, true);
    assert.equal(inspectVerificationCommand(['node', '--test'], dir, dir).reject, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M02/retired permission channel: MCP catalog omits delegate_permission_decide, stays within budget, and legacy calls return explicit retirement error without granting access', async () => {
  assert.equal(TOOLS.some((t) => t.name === 'delegate_permission_decide'), false);
  assert.equal(TOOLS.some((t) => t.name === 'delegate_plan'), false);
  assert.equal(TOOLS.some((t) => t.name === 'delegate_decision'), true);
  assert.equal(TOOLS.length, 9);
  assert.ok(JSON.stringify(TOOLS).length <= 15500, `TOOLS JSON length ${JSON.stringify(TOOLS).length} exceeds 15500`);

  let executionCalled = false;
  const server = createMcpServer({
    callExecution: async () => {
      executionCalled = true;
      return { ok: true };
    },
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  const legacyRes = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_permission_decide', arguments: { taskId: 't1', requestId: 'r1', decision: 'allow-once' } },
  });
  assert.equal(legacyRes.result.isError, true);
  const parsed = JSON.parse(legacyRes.result.content[0].text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, 'PERMISSION_CHANNEL_RETIRED');
  assert.equal(parsed.error.details.grantsAccess, false);
  assert.equal(executionCalled, false);
});
