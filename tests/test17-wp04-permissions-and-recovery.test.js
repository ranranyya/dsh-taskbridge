// Test17 WP04: reviewPolicy resolution (restricted/auto/full), local trusted project
// authorization (`runtime-policy.json`), identity binding & revocation, safety gate,
// AUTO_REVIEW_FAILED vs AUTO_REVIEW_DENIED classification, and P1-01 recovery guidance
// (A06, A07, A08, A22, A25).

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { RuntimePolicyStore, RUNTIME_POLICY_CODES } from '../src/config/runtime-policy.js';
import { JobEngine } from '../src/jobs/engine.js';
import { HistoryStore } from '../src/jobs/history.js';
import { SessionStore } from '../src/runtime/session-placement.js';
import {
  AUTO_PRESET,
  FULL_ACCESS_PRESET,
  REVIEW_POLICIES,
  SANDBOX_CODES,
  armDelegatedPolicyGuard,
  configureDelegatedSession,
  resolveTaskReviewPolicy,
} from '../src/runtime/sandbox.js';
import { buildWorkerPrompt } from '../src/runtime/worker-prompt.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { createGitRunner } from '../src/workspace/audit.js';
import { cleanup, makeTempDir } from './helpers/fakes.js';

const execFileAsync = promisify(execFile);

async function initGitRepo(dir, seed = 'v1') {
  await mkdir(dir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, windowsHide: true });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: dir, windowsHide: true });
  await writeFile(join(dir, 'file.txt'), `${seed}\n`, 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: dir, windowsHide: true });
  await execFileAsync('git', ['commit', '-m', `init-${seed}`], { cwd: dir, windowsHide: true });
}

test('A06: resolveTaskReviewPolicy enforces isolated default full, shared default auto + trusted full, and continuation no-escalation rules', () => {
  // 1. workspace-write + isolated -> refused.
  const refusedIso = resolveTaskReviewPolicy({
    isolation: 'isolated',
    sandboxMode: 'workspace-write',
    trustedFullAccessAllowed: true,
    projectGrant: { trusted: true, status: 'granted', authRevision: 1 },
  });
  assert.equal(refusedIso.ok, false);
  assert.equal(refusedIso.code, 'JOB_ISOLATION_REQUIRES_FULL_ACCESS');

  // 2. workspace-write + shared -> restricted.
  const restricted = resolveTaskReviewPolicy({
    isolation: 'shared',
    sandboxMode: 'workspace-write',
    trustedFullAccessAllowed: true,
    projectGrant: { trusted: true, status: 'granted', authRevision: 1 },
  });
  assert.deepEqual(restricted, { ok: true, reviewPolicy: REVIEW_POLICIES.restricted, authRevision: null });

  // 3. Isolated + danger-full-access defaults directly to `full` (independent of projectGrant/corrupted runtime-policy).
  const isolatedDefaultFull = resolveTaskReviewPolicy({
    isolation: 'isolated',
    sandboxMode: 'danger-full-access',
    trustedFullAccessAllowed: true,
    projectGrant: { trusted: false, status: 'corrupted' },
  });
  assert.deepEqual(isolatedDefaultFull, { ok: true, reviewPolicy: REVIEW_POLICIES.full, authRevision: null });

  // 4. Isolated + gate CLOSED -> falls back to `auto`.
  const isolatedGateClosed = resolveTaskReviewPolicy({
    isolation: 'isolated',
    sandboxMode: 'danger-full-access',
    trustedFullAccessAllowed: false,
    projectGrant: null,
  });
  assert.deepEqual(isolatedGateClosed, { ok: true, reviewPolicy: REVIEW_POLICIES.auto, authRevision: null });

  // 5. Shared + ungranted -> defaults to `auto`.
  const sharedDefaultAuto = resolveTaskReviewPolicy({
    isolation: 'shared',
    sandboxMode: 'danger-full-access',
    trustedFullAccessAllowed: true,
    projectGrant: { trusted: false, status: 'none' },
  });
  assert.deepEqual(sharedDefaultAuto, { ok: true, reviewPolicy: REVIEW_POLICIES.auto, authRevision: null });

  // 6. Shared + granted trust + gate CLOSED -> stays `auto`.
  const sharedGateClosed = resolveTaskReviewPolicy({
    isolation: 'shared',
    sandboxMode: 'danger-full-access',
    trustedFullAccessAllowed: false,
    projectGrant: { trusted: true, status: 'granted', authRevision: 1 },
  });
  assert.deepEqual(sharedGateClosed, { ok: true, reviewPolicy: REVIEW_POLICIES.auto, authRevision: null });

  // 7. Shared + granted trust + gate OPEN -> `full` bound to authRevision.
  const sharedFullGranted = resolveTaskReviewPolicy({
    isolation: 'shared',
    sandboxMode: 'danger-full-access',
    trustedFullAccessAllowed: true,
    projectGrant: { trusted: true, status: 'granted', authRevision: 3 },
  });
  assert.deepEqual(sharedFullGranted, { ok: true, reviewPolicy: REVIEW_POLICIES.full, authRevision: 3 });

  // 8. Shared continuation from `auto` NEVER escalates to `full` even after project is granted.
  const contAuto = resolveTaskReviewPolicy({
    isolation: 'shared',
    sandboxMode: 'danger-full-access',
    trustedFullAccessAllowed: true,
    projectGrant: { trusted: true, status: 'granted', authRevision: 3 },
    continuationReviewPolicy: REVIEW_POLICIES.auto,
  });
  assert.deepEqual(contAuto, { ok: true, reviewPolicy: REVIEW_POLICIES.auto, authRevision: null });

  // 9. Shared continuation from `full` refuses when grant is revoked or revision changed.
  const contRevoked = resolveTaskReviewPolicy({
    isolation: 'shared',
    sandboxMode: 'danger-full-access',
    trustedFullAccessAllowed: true,
    projectGrant: { trusted: false, status: 'revoked', authRevision: 4 },
    continuationReviewPolicy: REVIEW_POLICIES.full,
    continuationAuthRevision: 3,
  });
  assert.equal(contRevoked.ok, false);
  assert.equal(contRevoked.code, 'JOB_TRUSTED_FULL_ACCESS_REVOKED');

  // 10. Shared with corrupted runtime-policy.json fails closed (never infers trust).
  const corrupted = resolveTaskReviewPolicy({
    isolation: 'shared',
    sandboxMode: 'danger-full-access',
    trustedFullAccessAllowed: true,
    projectGrant: { trusted: false, status: 'corrupted' },
  });
  assert.equal(corrupted.ok, false);
  assert.equal(corrupted.code, 'JOB_RUNTIME_POLICY_CORRUPTED');
});

test('A07: RuntimePolicyStore binds identity strictly, rejects recreated repo / linked worktree / corrupted file, and handles revision conflicts', async () => {
  const dir = await makeTempDir('tb-test17-rp-');
  const dataDir = join(dir, 'data');
  const repoA = join(dir, 'repo-a');
  const worktreeA = join(dir, 'repo-a-wt');
  const runGit = createGitRunner();

  try {
    await initGitRepo(repoA, 'alpha');
    const store = new RuntimePolicyStore(dataDir, { runGit });

    // Before grant -> none, no file created.
    const before = await store.inspectProjectGrant(repoA);
    assert.equal(before.trusted, false);
    assert.equal(before.status, 'none');

    // Grant repoA.
    const granted = await store.grantProject(repoA);
    assert.equal(granted.ok, true);
    assert.equal(granted.grant.status, 'granted');
    assert.equal(granted.grant.authRevision, 1);

    const verified = await store.inspectProjectGrant(repoA);
    assert.equal(verified.trusted, true);
    assert.equal(verified.authRevision, 1);

    // Revision conflict rejected.
    await assert.rejects(
      () => store.grantProject(repoA, { expectedRevision: 0 }),
      (err) => err.code === RUNTIME_POLICY_CODES.revisionConflict,
    );

    // Separate linked worktree of the same repo MUST NOT inherit grant!
    await execFileAsync('git', ['worktree', 'add', '-b', 'wt-branch', worktreeA], { cwd: repoA, windowsHide: true });
    const wtGrant = await store.inspectProjectGrant(worktreeA);
    assert.equal(wtGrant.trusted, false);
    assert.equal(wtGrant.status, 'none');

    // Recreated repository at the EXACT SAME path MUST NOT inherit grant!
    await execFileAsync('git', ['worktree', 'remove', '--force', worktreeA], { cwd: repoA, windowsHide: true });
    await rm(repoA, { recursive: true, force: true });
    await initGitRepo(repoA, 'recreated-completely-new-repo');
    const recreatedGrant = await store.inspectProjectGrant(repoA);
    assert.equal(recreatedGrant.trusted, false);
    assert.equal(recreatedGrant.status, 'identity-mismatch');

    // Re-grant recreated repo and then revoke it.
    await store.grantProject(repoA);
    assert.equal((await store.inspectProjectGrant(repoA)).trusted, true);
    const revoked = await store.revokeProject(repoA, { reason: 'operator-test' });
    assert.equal(revoked.revoked, true);
    assert.equal((await store.inspectProjectGrant(repoA)).trusted, false);
    assert.equal((await store.inspectProjectGrant(repoA)).status, 'revoked');

    // Corrupted runtime-policy.json fails closed.
    await writeFile(store.filePath, '{corrupted json', 'utf8');
    const corruptedCheck = await store.inspectProjectGrant(repoA);
    assert.equal(corruptedCheck.trusted, false);
    assert.equal(corruptedCheck.status, 'corrupted');
  } finally {
    await cleanup(dir);
  }
});

test('A08 & A25: sandbox configures full preset separately from auto, detects revocation drift, and distinguishes AUTO_REVIEW_DENIED vs AUTO_REVIEW_FAILED', async () => {
  const listeners = new Map();
  const bus = {
    stepEvent(type, step) {
      for (const fn of listeners.get('session/event')) fn(session, { type, data: { turn: 1, step } });
    },
    on(ev, fn, opts) {
      let arr = listeners.get(ev);
      if (!arr) { arr = []; listeners.set(ev, arr); }
      if (opts?.prepend) arr.unshift(fn); else arr.push(fn);
      return () => { const i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); };
    },
    async runPreExecute(exec, nextBase) {
      const arr = [...(listeners.get('tools/pre-execute') ?? [])];
      let idx = 0;
      const next = async () => (idx < arr.length ? arr[idx++](exec, next) : nextBase());
      return await next();
    },
  };

  let currentPreset = null;
  let currentApproval = 'ask';
  let currentMode = 'workspace-write';
  const services = {
    ctx: bus,
    permissionPresets: {
      catalog: () => ({ options: [{ value: AUTO_PRESET }, { value: FULL_ACCESS_PRESET }] }),
      current: () => currentPreset,
      set: (_s, id) => {
        currentPreset = id;
        if (id === AUTO_PRESET || id === FULL_ACCESS_PRESET) currentMode = 'danger-full-access';
      },
    },
    sandboxPolicy: { resolve: ({ session }) => ({ mode: currentMode, workspaceRoot: session.header.cwd }) },
    approval: {
      effectivePolicy: () => currentApproval,
      overrideOf: () => currentApproval,
      setApprovalPolicy: (_s, p) => { currentApproval = p; },
    },
  };
  const session = { id: 's-1', header: { cwd: 'C:\\repo' }, append() {} };
  const agent = { id: 's-1', session, ctx: bus };

  // 1. Configure `reviewPolicy: 'full'` -> sends 'danger-full-access' preset (NOT 'auto' and NOT 'full').
  const cfgFull = configureDelegatedSession(agent, services, {
    sandboxMode: 'danger-full-access',
    reviewPolicy: REVIEW_POLICIES.full,
    placementMode: 'isolated',
  });
  assert.equal(cfgFull.preset, FULL_ACCESS_PRESET);
  assert.equal(cfgFull.autoReview, false);
  assert.equal(cfgFull.reviewPolicy, REVIEW_POLICIES.full);

  let authValid = true;
  let driftSeen = null;
  const fullGuard = armDelegatedPolicyGuard({
    agent,
    session,
    services,
    configured: cfgFull,
    ctx: bus,
    isAuthStillValid: () => authValid,
    onDrift: (info) => { driftSeen = info; },
  });
  // Revocation mid-run triggers drift and cancels tool execution.
  authValid = false;
  const revokedVerdict = await bus.runPreExecute({ agent, name: 'apply_patch' }, async () => ({ kind: 'allow' }));
  assert.equal(revokedVerdict.kind, 'cancel');
  assert.equal(driftSeen?.reason, 'trusted-full-access-revoked');
  fullGuard.dispose();

  // 2. Configure `reviewPolicy: 'auto'` and verify AUTO_REVIEW_DENIED vs AUTO_REVIEW_FAILED with reason propagation.
  const cfgAuto = configureDelegatedSession(agent, services, {
    sandboxMode: 'danger-full-access',
    reviewPolicy: REVIEW_POLICIES.auto,
    placementMode: 'isolated',
  });
  assert.equal(cfgAuto.preset, AUTO_PRESET);
  assert.equal(cfgAuto.autoReview, true);

  let failureReport = null;
  const autoGuard = armDelegatedPolicyGuard({
    agent,
    session,
    services,
    configured: cfgAuto,
    ctx: bus,
    onReviewFailure: (info) => { failureReport = info; },
  });

  // Reviewer denial does NOT freeze or fire onReviewFailure.
  bus.stepEvent('step/start', 1);
  const denied = await bus.runPreExecute({ agent, name: 'read' }, async () => ({
    kind: 'deny',
    reason: 'policy denied read',
    info: { code: 'AUTO_REVIEW_DENIED' },
  }));
  assert.equal(denied.kind, 'deny');
  bus.stepEvent('step/end', 1);
  assert.equal(failureReport, null);
  assert.equal(autoGuard.snapshot().autoReviewDenied, 1);

  // Deny every failure immediately, but wait until the third failed step closes to halt.
  for (let step = 2; step <= 4; step += 1) {
    bus.stepEvent('step/start', step);
    const transient = await bus.runPreExecute({ agent, name: 'read' }, async () => ({
      kind: 'deny',
      reason: 'reviewer ended with tool-calls',
      info: { code: 'AUTO_REVIEW_FAILED', name: 'AutoReviewTechnicalError' },
    }));
    assert.equal(transient.kind, 'deny');
    assert.equal(autoGuard.frozen, false);
    assert.equal(failureReport, null);
    bus.stepEvent('step/end', step);
  }
  assert.equal(autoGuard.frozen, true);
  assert.deepEqual(failureReport, {
    code: SANDBOX_CODES.autoReviewFailed,
    toolName: 'read',
    category: 'AutoReviewTechnicalError',
    reason: 'reviewer ended with tool-calls',
    toolExecuted: false,
    consecutiveFailedSteps: 3,
    totalFailedSteps: 3,
  });
  autoGuard.dispose();
  assert.equal(listeners.get('session/event').length, 0);

  // 3. Worker prompt reflects actual reviewPolicy and isolation boundary.
  const isoFullPrompt = buildWorkerPrompt({ taskId: 't1', prompt: 'hi', isolation: 'isolated', sandboxMode: 'danger-full-access', reviewPolicy: 'full' });
  assert.match(isoFullPrompt, /reviewPolicy: full/u);
  assert.match(isoFullPrompt, /isolated full-access policy/u);
  const sharedFullPrompt = buildWorkerPrompt({ taskId: 't2', prompt: 'hi', isolation: 'shared', sandboxMode: 'danger-full-access', reviewPolicy: 'full' });
  assert.match(sharedFullPrompt, /reviewPolicy: full/u);
  assert.match(sharedFullPrompt, /trusted shared full-access policy/u);
});

test('A07 & A22: isolated defaults to full, shared defaults to auto and unlocks trusted full-access, and revoking shared grant never aborts active isolated tasks', async () => {
  let holdIso = null;
  let isoEntered = null;
  const isoGate = new Promise((r) => { holdIso = r; });
  const isoRunning = new Promise((r) => { isoEntered = r; });
  const h = await createRealEngineHarness({
    onFollowup: async ({ message }) => {
      if (JSON.stringify(message).includes('HOLD_ISOLATED')) {
        isoEntered();
        await isoGate;
      }
      return 'ok';
    },
  });
  try {
    h.engine.deps.trustedFullAccessEnabled = true;
    const origServices = h.engine.deps.policyServices;
    let livePreset = null;
    h.engine.deps.policyServices = () => {
      const base = origServices();
      const origPresets = base.permissionPresets;
      return {
        ...base,
        permissionPresets: {
          catalog: () => ({ options: [{ value: AUTO_PRESET }, { value: FULL_ACCESS_PRESET }] }),
          set(session, id) {
            livePreset = id;
            if (id === AUTO_PRESET) return origPresets.set(session, id);
            session.append('sandbox/mode', { mode: 'danger-full-access' });
          },
          current(session) {
            return livePreset ?? origPresets.current(session);
          },
        },
      };
    };

    // 1. Isolated task runs as `full` out of the box with NO project grant.
    const tIso = await h.engine.start({ workspacePath: h.repoPath, prompt: 'isolated default full', expectedIsolation: 'isolated' });
    const vIso = await h.waitForSettled(tIso.taskId);
    assert.equal(vIso.reviewPolicy, REVIEW_POLICIES.full);
    assert.equal(vIso.permission.grantScope, 'isolated-full-access');
    assert.equal(vIso.approval.preset, FULL_ACCESS_PRESET);
    assert.equal(vIso.approval.autoReview, false);

    const setRepoIsolation = async (mode) => {
      const cur = await h.settings.read();
      const nextOverrides = { ...(cur.projectOverrides ?? {}) };
      if (mode === null) delete nextOverrides[h.repoPath];
      else nextOverrides[h.repoPath] = { ...(nextOverrides[h.repoPath] ?? {}), isolation: mode };
      await h.settings.replaceConfiguration({ ...cur, projectOverrides: nextOverrides });
    };

    // 2. Switch repo to shared -> before project grant, shared task runs as `auto`.
    await setRepoIsolation('shared');
    const tAuto = await h.engine.start({ workspacePath: h.repoPath, prompt: 'shared auto run', expectedIsolation: 'shared' });
    const vAuto = await h.waitForSettled(tAuto.taskId);
    assert.equal(vAuto.reviewPolicy, REVIEW_POLICIES.auto);
    assert.equal(vAuto.permission.grantScope, 'dsh-native-auto-review');
    assert.equal(vAuto.recovery.recoveryAction, 'review-delivery');

    // 3. Grant project -> new shared task runs as `full` bound to trustedAuthRevision.
    await h.engine.runtimePolicy.grantProject(h.repoPath);
    const tFull = await h.engine.start({ workspacePath: h.repoPath, prompt: 'shared full run', expectedIsolation: 'shared' });
    const vFull = await h.waitForSettled(tFull.taskId);
    assert.equal(vFull.reviewPolicy, REVIEW_POLICIES.full);
    assert.equal(vFull.permission.grantScope, 'trusted-shared-full-access');
    assert.equal(vFull.approval.preset, FULL_ACCESS_PRESET);
    assert.equal(vFull.approval.autoReview, false);

    // 4. Start an active ISOLATED full task on the same repo, then revoke shared full-access:
    //    revocation MUST NOT abort the active isolated task!
    await setRepoIsolation(null);
    const tActiveIso = await h.engine.start({ workspacePath: h.repoPath, prompt: 'HOLD_ISOLATED concurrent check', expectedIsolation: 'isolated' });
    await isoRunning;
    const revokeRes = await h.engine.revokeProjectFullAccess(h.repoPath, { reason: 'audit-revoke' });
    assert.equal(revokeRes.revoked, true);
    assert.deepEqual(revokeRes.abortedTaskIds, [], 'revoking shared grant must NEVER abort an active isolated task');
    holdIso();
    const vActiveIso = await h.waitForSettled(tActiveIso.taskId);
    assert.equal(vActiveIso.state, 'awaiting-host-review');

    // 5. Continuing the revoked shared `tFull` is refused with JOB_TRUSTED_FULL_ACCESS_REVOKED.
    await setRepoIsolation('shared');
    await assert.rejects(
      () => h.engine.start({
        workspacePath: h.repoPath,
        prompt: 'continue shared full after revoke',
        expectedIsolation: 'shared',
        continueFromTaskId: tFull.taskId,
      }),
      (err) => err.code === 'JOB_TRUSTED_FULL_ACCESS_REVOKED',
    );
  } finally {
    holdIso?.();
    await h.close();
  }
});

test('R04: shared continuation reviewPolicy & trustedAuthRevision survive engine/history/sessionStore rebuild without ever escalating Auto->Full or reusing revoked/mismatched Full', async () => {
  let followupPrompts = 0;
  const h = await createRealEngineHarness({
    isolation: 'shared',
    onFollowup: async () => {
      followupPrompts += 1;
      return `r04-ok-${followupPrompts}`;
    },
  });

  const makeFullCapablePolicyServices = (origServices) => {
    let livePreset = null;
    return () => {
      const base = origServices();
      const origPresets = base.permissionPresets;
      return {
        ...base,
        permissionPresets: {
          catalog: () => ({ options: [{ value: AUTO_PRESET }, { value: FULL_ACCESS_PRESET }] }),
          set(session, id) {
            livePreset = id;
            if (id === AUTO_PRESET) return origPresets.set(session, id);
            session.append('sandbox/mode', { mode: 'danger-full-access' });
          },
          current(session) {
            return livePreset ?? origPresets.current(session);
          },
        },
      };
    };
  };

  const origServices = h.engine.deps.policyServices;
  h.engine.deps.trustedFullAccessEnabled = true;
  h.engine.deps.policyServices = makeFullCapablePolicyServices(origServices);

  const rebuildEngine = (trustedFullAccessEnabled = true) => {
    const freshHistory = new HistoryStore(h.dataDir);
    const freshSessionStore = new SessionStore(h.dataDir);
    const freshRuntimePolicy = new RuntimePolicyStore(h.dataDir);
    const rebuilt = new JobEngine({
      ...h.engine.deps,
      history: freshHistory,
      sessionStore: freshSessionStore,
      runtimePolicy: freshRuntimePolicy,
      trustedFullAccessEnabled,
      policyServices: makeFullCapablePolicyServices(origServices),
      delegationEnabled: true,
    });
    return { rebuilt, freshHistory, freshSessionStore, freshRuntimePolicy };
  };

  try {
    // 1. Run shared `auto` parent BEFORE granting project trust -> request changes -> grant trust!
    const tAuto = await h.engine.start({ workspacePath: h.repoPath, prompt: 'r04 auto parent' });
    const vAuto = await h.waitForSettled(tAuto.taskId);
    assert.equal(vAuto.reviewPolicy, REVIEW_POLICIES.auto);
    await h.engine.recordHostReview({
      taskId: tAuto.taskId,
      connectionId: 'local-mcp',
      decision: 'changes-requested',
      note: 'needs rework',
    });

    await h.engine.runtimePolicy.grantProject(h.repoPath);
    const grant1 = await h.engine.runtimePolicy.inspectProjectGrant(h.repoPath);
    assert.equal(grant1.trusted, true);

    // 2. Rebuild engine + HistoryStore + SessionStore + RuntimePolicyStore -> continue `tAuto`:
    //    MUST stay `auto` (NEVER escalate to `full`)!
    {
      const { rebuilt } = rebuildEngine(true);
      try {
        const tAutoCont = await rebuilt.start({
          workspacePath: h.repoPath,
          prompt: 'r04 continue auto after restart + grant',
          continueFromTaskId: tAuto.taskId,
        });
        await rebuilt.tasks.get(tAutoCont.taskId).settled;
        const vAutoCont = rebuilt.get(tAutoCont.taskId);
        assert.equal(vAutoCont.reviewPolicy, REVIEW_POLICIES.auto, 'R04: Auto parent continued after restart+grant MUST remain auto');
        assert.equal(vAutoCont.approval.autoReview, true);
      } finally {
        await rebuilt.dispose();
      }
    }

    // 3. Start a genuine `full` parent under grant1 -> request changes -> rebuild engine ->
    //    continue `tFull` with matching grant1 & revision -> succeeds as `full`!
    const tFull = await h.engine.start({ workspacePath: h.repoPath, prompt: 'r04 full parent' });
    const vFull = await h.waitForSettled(tFull.taskId);
    assert.equal(vFull.reviewPolicy, REVIEW_POLICIES.full);
    assert.equal(vFull.permission.trustedAuthRevision, grant1.authRevision);
    await h.engine.recordHostReview({
      taskId: tFull.taskId,
      connectionId: 'local-mcp',
      decision: 'changes-requested',
      note: 'rework full',
    });

    {
      const { rebuilt } = rebuildEngine(true);
      try {
        const tFullCont = await rebuilt.start({
          workspacePath: h.repoPath,
          prompt: 'r04 continue full with matching grant after restart',
          continueFromTaskId: tFull.taskId,
        });
        await rebuilt.tasks.get(tFullCont.taskId).settled;
        const vFullCont = rebuilt.get(tFullCont.taskId);
        assert.equal(vFullCont.reviewPolicy, REVIEW_POLICIES.full);
        assert.equal(vFullCont.permission.trustedAuthRevision, grant1.authRevision);
      } finally {
        await rebuilt.dispose();
      }
    }

    // 4. Close trustedFullAccess gate on rebuilt engine -> continue `tFull` MUST refuse with 0 prompts sent!
    {
      const promptsBefore = followupPrompts;
      const { rebuilt } = rebuildEngine(false);
      try {
        await assert.rejects(
          () => rebuilt.start({
            workspacePath: h.repoPath,
            prompt: 'r04 continue full with gate closed',
            continueFromTaskId: tFull.taskId,
          }),
          (err) => err.code === 'JOB_TRUSTED_FULL_ACCESS_REVOKED',
        );
        assert.equal(followupPrompts, promptsBefore, 'R04: refused continuation must send 0 prompts');
      } finally {
        await rebuilt.dispose();
      }
    }

    // 5. Revoke AND re-grant (bumping authRevision!) -> rebuild engine -> continue `tFull` MUST refuse (revision mismatch) with 0 prompts!
    await h.engine.revokeProjectFullAccess(h.repoPath, { reason: 'r04-revoke' });
    await h.engine.runtimePolicy.grantProject(h.repoPath);
    const grant2 = await h.engine.runtimePolicy.inspectProjectGrant(h.repoPath);
    assert.notEqual(grant2.authRevision, grant1.authRevision);
    {
      const promptsBefore = followupPrompts;
      const { rebuilt } = rebuildEngine(true);
      try {
        await assert.rejects(
          () => rebuilt.start({
            workspacePath: h.repoPath,
            prompt: 'r04 continue full after revoke+regrant',
            continueFromTaskId: tFull.taskId,
          }),
          (err) => err.code === 'JOB_TRUSTED_FULL_ACCESS_REVOKED',
        );
        assert.equal(followupPrompts, promptsBefore, 'R04: revision mismatch must send 0 prompts');
      } finally {
        await rebuilt.dispose();
      }
    }

    // 6. Legacy history+session row missing `reviewPolicy` while project IS trusted -> MUST NOT escalate to `full` (caps at `auto`)!
    {
      const hist = new HistoryStore(h.dataDir);
      await hist.update(tAuto.taskId, (row) => {
        const copy = structuredClone(row);
        delete copy.reviewPolicy;
        if (copy.effective?.worker) delete copy.effective.worker.reviewPolicy;
        return copy;
      });
      const sess = new SessionStore(h.dataDir);
      const rawSess = await sess.get(tAuto.taskId);
      const { reviewPolicy: _rp, trustedAuthRevision: _tr, ...legacySess } = rawSess;
      await sess.put(legacySess);

      const { rebuilt } = rebuildEngine(true);
      try {
        const tLegacyCont = await rebuilt.start({
          workspacePath: h.repoPath,
          prompt: 'r04 continue legacy row lacking reviewPolicy under active trust',
          continueFromTaskId: tAuto.taskId,
        });
        await rebuilt.tasks.get(tLegacyCont.taskId).settled;
        assert.equal(rebuilt.get(tLegacyCont.taskId).reviewPolicy, REVIEW_POLICIES.auto, 'R04: legacy row lacking reviewPolicy must never escalate to full');
      } finally {
        await rebuilt.dispose();
      }
    }

    // 7. Conflicting policy evidence between history (`auto`) and sessionStore (`full`) -> refused, 0 prompts!
    {
      const hist = new HistoryStore(h.dataDir);
      await hist.update(tAuto.taskId, (row) => ({ ...row, reviewPolicy: REVIEW_POLICIES.auto }));
      const sess = new SessionStore(h.dataDir);
      const rawSess = await sess.get(tAuto.taskId);
      await sess.put({ ...rawSess, reviewPolicy: REVIEW_POLICIES.full, trustedAuthRevision: grant2.authRevision });

      const promptsBefore = followupPrompts;
      const { rebuilt } = rebuildEngine(true);
      try {
        await assert.rejects(
          () => rebuilt.start({
            workspacePath: h.repoPath,
            prompt: 'r04 conflicting policy evidence',
            continueFromTaskId: tAuto.taskId,
          }),
          (err) => err.code === 'JOB_CONTINUATION_POLICY_CONFLICT' || err.code === 'JOB_TRUSTED_FULL_ACCESS_REVOKED',
        );
        assert.equal(followupPrompts, promptsBefore, 'R04: policy conflict must send 0 prompts');
      } finally {
        await rebuilt.dispose();
      }
    }

    // 8. Corrupted runtime-policy.json -> continue `tFull` refuses with 0 prompts!
    await writeFile(join(h.dataDir, 'runtime-policy.json'), '{not-valid-json', 'utf8');
    {
      const promptsBefore = followupPrompts;
      const { rebuilt } = rebuildEngine(true);
      try {
        await assert.rejects(
          () => rebuilt.start({
            workspacePath: h.repoPath,
            prompt: 'r04 corrupted runtime policy',
            continueFromTaskId: tFull.taskId,
          }),
          (err) => err.code === 'JOB_RUNTIME_POLICY_CORRUPTED' || err.code === 'JOB_TRUSTED_FULL_ACCESS_REVOKED',
        );
        assert.equal(followupPrompts, promptsBefore, 'R04: corrupted runtime-policy must send 0 prompts');
      } finally {
        await rebuilt.dispose();
      }
    }
  } finally {
    await h.close();
  }
});
