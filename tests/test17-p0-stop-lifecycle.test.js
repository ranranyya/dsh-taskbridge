// Test17 WP02 (P0-01): Unified execution stop proof, subagent cascade cancel,
// late-message/tool write barrier, release/history ordering, team stop gating,
// and sibling/plan-node replacement prevention (A15, A19, A20, A21).

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { JobEngine, JOB_CODES, TASK_STATES } from '../src/jobs/engine.js';
import { createExecutionHandler, EXECUTION_PREFIX } from '../src/http/execution-plane.js';
import { WorkspaceLocks } from '../src/workspace/locks.js';
import { SettingsService } from '../src/config/settings.js';
import { HistoryStore } from '../src/jobs/history.js';
import { driveAgent } from '../src/runtime/agent-runner.js';
import {
  collectDescendantAgents,
  inspectWorkspaceNativeActivity,
  NATIVE_RESUME_CODES,
} from '../src/runtime/native-resume-guard.js';
import { armDelegatedPolicyGuard } from '../src/runtime/sandbox.js';
import { defaultSettings } from '../src/config/defaults.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { cleanup, makeTempDir } from './helpers/fakes.js';

const execFileAsync = promisify(execFile);

async function runGit(args, options = {}) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd: options.cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  return { code: 0, stdout, stderr };
}

async function initRepo(dir) {
  await mkdir(dir, { recursive: true });
  await runGit(['init', '-b', 'main'], { cwd: dir });
  await runGit(['config', 'user.email', 'test@example.com'], { cwd: dir });
  await runGit(['config', 'user.name', 'Test User'], { cwd: dir });
  await writeFile(join(dir, 'app.txt'), 'v1\n', 'utf8');
  await runGit(['add', '.'], { cwd: dir });
  await runGit(['commit', '-m', 'init'], { cwd: dir });
}

function makeEventBus() {
  const map = new Map();
  return {
    on(event, fn, opts) {
      let list = map.get(event);
      if (!list) { list = []; map.set(event, list); }
      if (opts?.prepend) list.unshift(fn);
      else list.push(fn);
      return () => {
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    emit(event, ...args) {
      const list = [...(map.get(event) ?? [])];
      let last;
      for (const fn of list) last = fn(...args);
      return last;
    },
    async runPreExecute(exec, baseNext) {
      const list = [...(map.get('tools/pre-execute') ?? [])];
      let idx = 0;
      const next = async () => {
        if (idx >= list.length) return await baseNext();
        const fn = list[idx++];
        return await fn(exec, next);
      };
      return await next();
    },
  };
}

function makePolicyServices(bus, sessionCwd) {
  let preset = null;
  let approvalPolicy = 'ask';
  let sandboxMode = 'workspace-write';
  const permissionPresets = {
    catalog: () => ({ options: [{ value: 'auto', label: 'Auto' }, { value: 'danger-full-access', label: 'Full' }] }),
    current: () => preset,
    set: (_session, id) => {
      preset = id;
      if (id === 'auto' || id === 'danger-full-access') sandboxMode = 'danger-full-access';
    },
  };
  const sandboxPolicy = {
    resolve: ({ session }) => ({ mode: sandboxMode, workspaceRoot: session?.header?.cwd ?? sessionCwd }),
  };
  const approval = {
    effectivePolicy: () => approvalPolicy,
    overrideOf: () => approvalPolicy,
    setApprovalPolicy: (_session, p) => { approvalPolicy = p; },
  };
  return {
    ctx: bus,
    permissionPresets,
    sandboxPolicy,
    approval,
    agentTeams: {
      enabled: false,
      async setEnabled(_a, v) { this.enabled = v; },
      isEnabled() { return this.enabled; },
    },
  };
}

test('A19: root provider abort with active subagent blocks late writes, cancels subagent, and withholds nativeStopped until settled', async () => {
  const dir = await makeTempDir('tb-test17-a19-');
  const fileTarget = join(dir, 'target.txt');
  await writeFile(fileTarget, 'original\n', 'utf8');

  try {
    const bus = makeEventBus();
    const services = makePolicyServices(bus, dir);
    let subagentSettled = null;
    const subagentIdle = new Promise((r) => { subagentSettled = r; });
    const cancels = [];
    let diskWritesAfterAbort = 0;

    const childBus = makeEventBus();
    const childAgent = {
      id: 'session-child-1',
      status: 'running',
      idle: false,
      session: { id: 'session-child-1', header: { parentSession: 'session-root-1' }, append() {} },
      ctx: childBus,
      inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
      cancels: [],
      cancel(cause) {
        this.cancels.push(cause);
        cancels.push('child');
      },
      whenIdle: () => subagentIdle,
    };

    const rootAgent = {
      id: 'session-root-1',
      status: 'idle',
      idle: true,
      session: { id: 'session-root-1', header: { cwd: dir }, append() {} },
      ctx: bus,
      inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
      cancels: [],
      cancel(cause) {
        this.cancels.push(cause);
        cancels.push('root');
      },
      whenIdle: async () => {},
      followup() {
        // Simulate subagent spawned before root receives provider abort.
        bus.emit('agent/created', { agent: childAgent });
        bus.emit('agent/error', { error: new Error('PI_AI_ERROR: Provider finish_reason: abort') });
        bus.emit('session/event', rootAgent.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
      },
    };

    const liveAgents = [rootAgent, childAgent];
    const deps = {
      agents: {
        list: () => liveAgents,
        get: (id) => liveAgents.find((a) => a.id === id),
        isOwnedBy: (cid, owner) => cid === childAgent.id && owner === rootAgent,
      },
      agentPresets: { async mount() { return { id: 'default' }; } },
      sessions: { async flush() {} },
      policyServices: () => services,
      logger: { warn() {} },
    };

    const result = await driveAgent(deps, {
      prompt: 'implement feature',
      cwd: dir,
      sourcePath: dir,
      selection: {},
      placement: { kind: 'new', agent: rootAgent, sessionId: rootAgent.session.id },
      delegated: true,
      sandboxMode: 'danger-full-access',
      placementMode: 'isolated',
      agentTeams: true,
      confirmNativeStop: true,
      stopConfirmTimeoutMs: 120,
    });

    // Subagent is still running after timeout -> must report nativeStopped: false and keep guards armed.
    assert.equal(result.nativeStopped, false, 'must NOT report nativeStopped: true while subagent is still running');
    assert.equal(result.stopEvidence.confirmed, false);
    assert.ok(childAgent.cancels.length >= 1, 'subagent must have received cascade cancel');

    // Simulate late subagent completion pushing into root inbox AND attempting a tool write.
    rootAgent.inbox.nextTurn.push({ role: 'user', content: 'late subagent message' });
    bus.emit('agent/inbox/inserted', { agent: rootAgent });
    assert.equal(rootAgent.inbox.nextTurn.length, 0, 'late inbox message during drain must be cleared');

    const preStepVerdict = bus.emit('agent/pre-step');
    assert.deepEqual(preStepVerdict, { kind: 'reject' }, 'late pre-step must be rejected while draining');

    const toolDecision = await bus.runPreExecute(
      { agent: childAgent, name: 'apply_patch' },
      async () => {
        diskWritesAfterAbort += 1;
        await writeFile(fileTarget, 'corrupted-by-late-subagent\n', 'utf8');
        return { kind: 'allow' };
      },
    );
    assert.equal(toolDecision.kind, 'deny');
    assert.equal(toolDecision.info?.code, 'TASK_STOPPING');
    assert.equal(diskWritesAfterAbort, 0, 'late subagent writes must be strictly 0');
    assert.equal(await readFile(fileTarget, 'utf8'), 'original\n');

    // Now subagent settles -> nativeStopPromise resolves confirmed: true.
    childAgent.status = 'idle';
    childAgent.idle = true;
    subagentSettled();
    const settled = await result.nativeStopPromise;
    assert.equal(settled.confirmed, true);
    assert.equal(typeof settled.stopConfirmedAt, 'number');
  } finally {
    await cleanup(dir);
  }
});

test('A21: native-resume-guard & sandbox guard detect descendant subagents via isOwnedBy and parentSession even without cwd', async () => {
  const dir = await makeTempDir('tb-test17-a21-desc-');
  try {
    const bus = makeEventBus();
    const rootAgent = {
      id: 'sess-root',
      status: 'idle',
      idle: true,
      session: { id: 'sess-root', header: { cwd: dir } },
    };
    const childAgent = {
      id: 'sess-child',
      status: 'idle',
      idle: true,
      session: { id: 'sess-child', header: { parentSession: 'sess-root' } }, // no cwd
    };
    const grandChild = {
      id: 'sess-grandchild',
      status: 'running',
      idle: false,
      session: { id: 'sess-grandchild', header: { parentSession: 'sess-child' } }, // no cwd
    };
    const agents = {
      list: () => [rootAgent, childAgent, grandChild],
      get: (id) => [rootAgent, childAgent, grandChild].find((a) => a.id === id),
      isOwnedBy: (cid, owner) => (cid === 'sess-child' && owner === rootAgent)
        || (cid === 'sess-grandchild' && owner === childAgent),
    };

    const descendants = collectDescendantAgents(agents, { rootSessionIds: ['sess-root'], rootAgents: [rootAgent] });
    assert.deepEqual(descendants.map((d) => d.id), ['sess-child', 'sess-grandchild']);

    // Passive workspace probe must detect the running grandchild even though root is idle and grandchild has no cwd.
    const activity = await inspectWorkspaceNativeActivity({ agents }, { sourcePath: dir });
    assert.equal(activity.ok, false);
    assert.equal(activity.code, NATIVE_RESUME_CODES.sessionActive);

    // Policy guard tracks child via agent/created with dsh-agent's `{ agent }` shape + parentSession.
    const services = makePolicyServices(bus, dir);
    services.permissionPresets.set(rootAgent.session, 'auto');
    services.approval.setApprovalPolicy(rootAgent.session, 'never');
    const guard = armDelegatedPolicyGuard({
      agent: rootAgent,
      session: rootAgent.session,
      services,
      configured: { mode: 'danger-full-access', autoReview: true, preset: 'auto', approvalPolicy: 'never' },
      ctx: bus,
      agents,
    });
    bus.emit('agent/created', { agent: childAgent });
    guard.freezeForStop();
    const verdict = await bus.runPreExecute({ agent: grandChild, name: 'write_file' }, async () => ({ kind: 'allow' }));
    assert.equal(verdict.kind, 'deny');
    assert.equal(verdict.info?.code, 'TASK_STOPPING');
    guard.dispose();
  } finally {
    await cleanup(dir);
  }
});

test('A21: team stop capability gate refuses explicit agentTeams:true and turns off implicit default without mutating settings', async () => {
  const dir = await makeTempDir('tb-test17-a21-team-');
  try {
    const makeDeps = () => {
      const bus = makeEventBus();
      const teamService = {
        calls: [],
        enabled: false,
        stopCapable: false,
        async setEnabled(agent, val) { this.calls.push(val); this.enabled = val; },
        isEnabled() { return this.enabled; },
      };
      const agent = {
        id: 'sess-team-gate',
        status: 'idle',
        idle: true,
        session: { id: 'sess-team-gate', header: { cwd: dir }, append() {} },
        ctx: bus,
        followup() {
          bus.emit('session/event', agent.session, { type: 'assistant/message', data: { message: { id: 'm1', content: [{ type: 'text', text: 'done' }] } } });
          bus.emit('session/event', agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
        },
        whenIdle: async () => {},
        cancel() {},
      };
      return {
        teamService,
        agent, deps: { teamStopCapable: false, agents: {},
          agentPresets: { async mount() { return { id: 'default' }; } },
          sessions: { async flush() {} },
          policyServices: () => ({ sandboxPolicy: null, approval: null, agentTeams: teamService }),
          logger: { warn() {} },
        },
      };
    };

    // 1. Explicit agentTeams: true is refused before prompt (never silently downgraded).
    const explicit = makeDeps();
    const resExplicit = await driveAgent(explicit.deps, {
      prompt: 'do work',
      cwd: dir,
      selection: {},
      placement: { agent: explicit.agent, sessionId: explicit.agent.id },
      agentTeams: true,
      agentTeamsImplicit: false,
    });
    assert.equal(resExplicit.outcome, 'failed');
    assert.equal(resExplicit.error?.code, 'RUN_AGENT_TEAMS_UNAVAILABLE');
    assert.equal(resExplicit.team.reason, 'agent-teams-stop-unverifiable');

    // 2. Implicit default true turns off for the run without refusing or rewriting settings.
    const implicit = makeDeps();
    const resImplicit = await driveAgent(implicit.deps, {
      prompt: 'do work',
      cwd: dir,
      selection: {},
      placement: { agent: implicit.agent, sessionId: implicit.agent.id },
      agentTeams: true,
      agentTeamsImplicit: true,
    });
    assert.equal(resImplicit.outcome, 'completed');
    assert.equal(resImplicit.team.enabled, false);
    assert.equal(resImplicit.team.reason, 'team-stop-unverifiable-default-off');
  } finally {
    await cleanup(dir);
  }
});

test('A20 & A21: engine holds leases when stop is unconfirmed, persists history before release, blocks continuation/planNodeId replacement, and allows independent tasks', async () => {
  const orderEvents = [];
  let releaseUnconfirmedStop = null;
  const unconfirmedStopPromise = new Promise((r) => { releaseUnconfirmedStop = r; });

  const h = await createRealEngineHarness({
    maxParallelism: 3,
    maxSlotsPerRepo: 2,
    onFollowup: async ({ cwd, turnIndex }) => {
      if (turnIndex === 2) {
        await writeFile(join(cwd, 'app.txt'), 'independent ok\n', 'utf8');
        return 'independent ok';
      }
      return 'first';
    },
  });
  try {
    const currentSettings = await h.settings.read();
    await h.settings.replaceConfiguration({
      ...currentSettings,
      isolation: { ...(currentSettings.isolation ?? {}), maxSlotsPerRepo: 2 },
      worker: {
        ...currentSettings.worker,
        maxParallelism: 3,
      },
    });

    const origSave = h.history.save.bind(h.history);
    h.history.save = async (row) => {
      orderEvents.push(`history.save:${row.taskId}:stopped=${row.nativeStopped}`);
      return await origSave(row);
    };

    const origReleaseSlot = h.engine.slotPool.releaseSlot.bind(h.engine.slotPool);
    h.engine.slotPool.releaseSlot = async (...args) => {
      orderEvents.push(`slotPool.releaseSlot:${args[1]}`);
      return await origReleaseSlot(...args);
    };

    // Intercept resolveAgent for turn 1 to simulate a running subagent / active agent
    // after root turn abort so stop confirmation stays pending until unconfirmedStopPromise resolves.
    let resolveCount = 0;
    const origResolve = h.sessionController.resolveAgent.bind(h.sessionController);
    h.sessionController.resolveAgent = async (sessionId) => {
      const found = await origResolve(sessionId);
      resolveCount += 1;
      if (resolveCount === 1) {
        let idleResolve = null;
        const stuckIdle = new Promise((r) => { idleResolve = r; });
        const agent = found.agent;
        let prompted = false;
        const origFollowup = agent.followup.bind(agent);
        agent.followup = (...args) => {
          prompted = true;
          agent.status = 'running';
          agent.idle = false;
          void origFollowup(...args);
          unconfirmedStopPromise.then(() => {
            agent.status = 'idle';
            agent.idle = true;
            idleResolve?.();
          });
        };
        let idleCalls = 0;
        agent.whenIdle = async () => {
          if (!prompted) return;
          idleCalls += 1;
          if (idleCalls === 1) return; // Turn 1 finishes with abort while background work stays active!
          await stuckIdle;
        };
      }
      return found;
    };

    // Shorten settle timeout for fast unit test.
    h.engine.awaitNativeSettlement = async (task) => {
      const pending = task.native.stopPromise ?? task.native.promise;
      if (!pending) return;
      await Promise.race([
        pending.then((outcome) => {
          if (task.native.stopPromise === pending && outcome?.confirmed === true) {
            task.native.settled = true;
          }
        }, () => {}),
        new Promise((r) => { setTimeout(r, 80).unref?.(); }),
      ]);
    };

    // 1. Start task -> fails without confirming stop.
    const t1 = await h.engine.start({
      connectionId: 'local-mcp',
      workspacePath: h.repoPath,
      prompt: 'stage 3 work',
    });
    await h.engine.tasks.get(t1.taskId).settled;
    const v1 = h.engine.get(t1.taskId);
    assert.equal(v1.state, TASK_STATES.failed);
    assert.equal(v1.nativeStopped, false);
    assert.equal(v1.stopUnconfirmed, true);
    assert.equal(v1.cleanupError?.code, JOB_CODES.nativeNotStopped);
    assert.equal(v1.placement.candidateCommit, null, 'unconfirmed stop must not seal a reviewable candidate');

    // Review/accept on stop-unconfirmed task must be refused.
    await assert.rejects(
      () => h.engine.recordHostReview({ taskId: t1.taskId, connectionId: 'local-mcp', decision: 'accepted', note: 'force accept' }),
      (err) => err.code === JOB_CODES.nativeNotStopped || err.code === JOB_CODES.reviewNotReviewable,
    );

    // 2. Even with a second isolated slot free, continuing the stop-unconfirmed task MUST be blocked.
    await assert.rejects(
      () => h.engine.start({
        connectionId: 'local-mcp',
        workspacePath: h.repoPath,
        prompt: 'retry stage 3 in another slot',
        continueFromTaskId: t1.taskId,
      }),
      (err) => err.code === NATIVE_RESUME_CODES.sessionActive || err.code === JOB_CODES.nativeNotStopped || err.code === JOB_CODES.continuationInvalid,
    );

    // 3. An unrelated independent task MUST still be admitted in parallel into the second slot!
    const t2 = await h.engine.start({
      connectionId: 'local-mcp',
      workspacePath: h.repoPath,
      prompt: 'independent task B',
    });
    await h.engine.tasks.get(t2.taskId).settled;
    const v2 = h.engine.get(t2.taskId);
    assert.equal(v2.state, TASK_STATES.awaitingHostReview);
    assert.equal(v2.nativeStopped, true);

    // Verify history.save ran BEFORE slotPool.releaseSlot for t2.
    const t2SaveIdx = orderEvents.findIndex((e) => e.startsWith(`history.save:${t2.taskId}:`));
    const t2ReleaseIdx = orderEvents.findIndex((e) => e.startsWith('slotPool.releaseSlot:'));
    assert.ok(t2SaveIdx >= 0 && t2ReleaseIdx > t2SaveIdx, `expected history.save before slot release, got ${JSON.stringify(orderEvents)}`);

    // 4. Now let t1 settle -> retryAfterNativeStop releases slot and refreshes history to nativeStopped: true.
    releaseUnconfirmedStop();
    for (let i = 0; i < 60; i += 1) {
      if (h.engine.get(t1.taskId).nativeStopped === true) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(h.engine.get(t1.taskId).nativeStopped, true, JSON.stringify({
      v1: h.engine.get(t1.taskId),
      native: h.engine.tasks.get(t1.taskId).native,
      cleanupSettled: h.engine.tasks.get(t1.taskId).cleanupSettled,
      slotLeaseReleased: h.engine.tasks.get(t1.taskId).slotLeaseReleased,
    }));
    const persisted = await h.history.load();
    const row1 = persisted.find((r) => r.taskId === t1.taskId);
    assert.equal(row1?.nativeStopped, true);
  } finally {
    releaseUnconfirmedStop?.();
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// Controller state, auto-resume queue, recovery and team mode.
// ---------------------------------------------------------------------------

test('R01a/R01b/R01c: unified stop proof refuses confirmation when controller is running, auto-resume is queued, or controller throws, and recovers cleanly once reliable idle arrives', async () => {
  const dir = await makeTempDir('tb-test17-r01abc-');
  try {
    // --- R01a: Controller keeps returning running: true even after whenIdle() resolves ---
    {
      const bus = makeEventBus();
      const services = makePolicyServices(bus, dir);
      let idleResolve = null;
      const rootIdle = new Promise((r) => { idleResolve = r; });
      let lateWrites = 0;

      let idleCalls = 0;
      let prompted = false;
      const rootAgent = {
        id: 'sess-r01a',
        status: 'idle',
        idle: true,
        session: { id: 'sess-r01a', header: { cwd: dir }, append() {} },
        ctx: bus,
        inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
        cancel() {},
        whenIdle: async () => {
          if (!prompted) return;
          idleCalls += 1;
          if (idleCalls >= 2) await rootIdle;
        },
        followup() {
          prompted = true;
          bus.emit('agent/error', { error: new Error('upstream abort') });
          bus.emit('session/event', rootAgent.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
        },
      };

      const sessionController = {
        async state() { return { running: true }; },
      };

      const deps = {
        agents: {
          list: () => [rootAgent],
          get: (id) => (id === rootAgent.id ? rootAgent : undefined),
        },
        sessionController,
        agentPresets: { async mount() { return { id: 'default' }; } },
        sessions: { async flush() {} },
        policyServices: () => services,
        logger: { warn() {} },
      };

      const res = await driveAgent(deps, {
        prompt: 'r01a',
        cwd: dir,
        sourcePath: dir,
        selection: {},
        placement: { kind: 'new', agent: rootAgent, sessionId: rootAgent.session.id },
        delegated: true,
        sandboxMode: 'danger-full-access',
        placementMode: 'isolated',
        confirmNativeStop: true,
        stopConfirmTimeoutMs: 60,
      });

      assert.equal(res.nativeStopped, false, 'R01a: initial proof must be unconfirmed');
      // Now let whenIdle() resolve while controller STILL reports running: true!
      idleResolve();
      const deferred = await res.nativeStopPromise;
      assert.equal(deferred.confirmed, false, 'R01a: deferred check MUST NOT confirm while controller reports running: true');

      // Guards MUST still be armed and block late writes!
      const verdict = await bus.runPreExecute(
        { agent: rootAgent, name: 'write_file' },
        async () => { lateWrites += 1; return { kind: 'allow' }; },
      );
      assert.equal(verdict.kind, 'deny', 'R01a: late tool write must remain denied while controller is running');
      assert.equal(verdict.info?.code, 'TASK_STOPPING');
      assert.equal(lateWrites, 0);
    }

    // --- R01b: Session or child is queued in sessionAutoResume -> unconfirmed until queue drains, then confirms once ---
    {
      const bus = makeEventBus();
      const services = makePolicyServices(bus, dir);
      let queueStatus = 'queued';
      let flushCount = 0;

      const rootAgent = {
        id: 'sess-r01b',
        status: 'idle',
        idle: true,
        session: { id: 'sess-r01b', header: { cwd: dir }, append() {} },
        ctx: bus,
        inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
        cancel() {},
        whenIdle: async () => {},
        followup() {
          bus.emit('session/event', rootAgent.session, { type: 'assistant/message', data: { message: { id: 'm1', content: [{ type: 'text', text: 'done' }] } } });
          bus.emit('session/event', rootAgent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
        },
      };

      const deps = {
        agents: {
          list: () => [rootAgent],
          get: (id) => (id === rootAgent.id ? rootAgent : undefined),
        },
        sessionAutoResume: {
          async snapshot() {
            return { items: queueStatus ? [{ sessionId: rootAgent.id, status: queueStatus }] : [] };
          },
        },
        agentPresets: { async mount() { return { id: 'default' }; } },
        sessions: { async flush() { flushCount++; } },
        policyServices: () => services,
        logger: { warn() {} },
      };

      const res = await driveAgent(deps, {
        prompt: 'r01b',
        cwd: dir,
        sourcePath: dir,
        selection: {},
        placement: { kind: 'new', agent: rootAgent, sessionId: rootAgent.session.id },
        delegated: true,
        sandboxMode: 'danger-full-access',
        placementMode: 'isolated',
        confirmNativeStop: true,
        stopConfirmTimeoutMs: 60,
      });

      assert.equal(res.nativeStopped, false, 'R01b: queued auto-resume must block stop confirmation');
      assert.equal(flushCount, 0, 'R01b: handle must not be disposed while auto-resume is queued');
      assert.equal(typeof res.recheckNativeStop, 'function', 'R01b: runner must expose recheckNativeStop for recovery');

      const stillQueued = await res.recheckNativeStop();
      assert.equal(stillQueued.confirmed, false);
      assert.equal(flushCount, 0);

      // Clear auto-resume queue -> recheck confirms and releases exactly once
      queueStatus = null;
      const nowConfirmed = await res.recheckNativeStop();
      assert.equal(nowConfirmed.confirmed, true);
      assert.ok(flushCount >= 1);
      const afterFlush = flushCount;

      const repeatConfirmed = await res.recheckNativeStop();
      assert.equal(repeatConfirmed.confirmed, true);
      assert.equal(flushCount, afterFlush, 'R01b: recheck must not flush again');
    }

    // --- R01c: Controller read throws -> unknown (NOT quiescent), then recovers cleanly ---
    {
      const bus = makeEventBus();
      const services = makePolicyServices(bus, dir);
      let shouldThrow = true;

      const rootAgent = {
        id: 'sess-r01c',
        status: 'idle',
        idle: true,
        session: { id: 'sess-r01c', header: { cwd: dir }, append() {} },
        ctx: bus,
        inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
        cancel() {},
        whenIdle: async () => {},
        followup() {
          bus.emit('agent/error', { error: new Error('abort') });
          bus.emit('session/event', rootAgent.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
        },
      };

      const deps = {
        agents: {
          list: () => [rootAgent],
          get: (id) => (id === rootAgent.id ? rootAgent : undefined),
        },
        sessionController: {
          async state() {
            if (shouldThrow) throw new Error('ipc-read-failed');
            return { running: false };
          },
        },
        agentPresets: { async mount() { return { id: 'default' }; } },
        sessions: { async flush() {} },
        policyServices: () => services,
        logger: { warn() {} },
      };

      const res = await driveAgent(deps, {
        prompt: 'r01c',
        cwd: dir,
        sourcePath: dir,
        selection: {},
        placement: { kind: 'new', agent: rootAgent, sessionId: rootAgent.session.id },
        delegated: true,
        sandboxMode: 'danger-full-access',
        placementMode: 'isolated',
        confirmNativeStop: true,
        stopConfirmTimeoutMs: 60,
      });

      assert.equal(res.nativeStopped, false, 'R01c: controller read error must NOT become quiescent');
      assert.match(res.stopEvidence.reason, /unknown|session-state-read-failed/u);

      shouldThrow = false;
      const recovered = await res.recheckNativeStop();
      assert.equal(recovered.confirmed, true, 'R01c: once controller recovers and reports idle, stop proof succeeds');
    }
  } finally {
    await cleanup(dir);
  }
});

test('R01e: implicit team disable failure refuses launch', async () => {
  const dir = await makeTempDir('tb-test17-r01de-');
  try {
    // --- R01e: Implicit team disable throws OR readback remains true -> refuses launch instead of lying enabled:false ---
    for (const mode of ['throw', 'still-true']) {
      const bus = makeEventBus();
      const teamService = {
        stopCapable: false,
        async setEnabled() {
          if (mode === 'throw') throw new Error('disable-failed');
        },
        isEnabled() {
          return true;
        },
      };
      let prompted = false;
      const agent = {
        id: `sess-r01e-${mode}`,
        status: 'idle',
        idle: true,
        session: { id: `sess-r01e-${mode}`, header: { cwd: dir }, append() {} },
        ctx: bus,
        cancel() {},
        whenIdle: async () => {},
        followup() { prompted = true; },
      };
      const res = await driveAgent({
        teamStopCapable: false,
        agents: {},
        agentPresets: { async mount() { return { id: 'default' }; } },
        sessions: { async flush() {} },
        policyServices: () => ({ sandboxPolicy: null, approval: null, agentTeams: teamService }),
        logger: { warn() {} },
      }, {
        prompt: 'r01e',
        cwd: dir,
        selection: {},
        placement: { agent, sessionId: agent.id },
        agentTeams: true,
        agentTeamsImplicit: true,
      });
      assert.equal(prompted, false, `R01e (${mode}): must refuse before prompting when implicit disable cannot be verified`);
      assert.equal(res.outcome, 'failed');
      assert.equal(res.error?.code, 'RUN_AGENT_TEAMS_UNAVAILABLE');
      assert.notEqual(res.team?.enabled, false, `R01e (${mode}): must NOT falsely claim team enabled: false`);
    }
  } finally {
    await cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// R02a–R02d: Review eligibility & finish persistence across live, concurrent
// releaseSlot pause, restart/historical review, and HTTP fallback
// ---------------------------------------------------------------------------

test('R02a/R02b/R02c: blocks concurrent accept during paused releaseSlot, blocks historical & HTTP review after failed release, and promotes exactly once after recovery', async () => {
  const h = await createRealEngineHarness({
    executionControl: true,
    onFollowup: async ({ cwd }) => {
      await writeFile(join(cwd, 'result.js'), 'export const ok = true;\n', 'utf8');
      return 'created result.js';
    },
  });
  let allowReleaseReturn = null;
  try {

    let releaseEnteredResolve = null;
    const releaseEntered = new Promise((r) => { releaseEnteredResolve = r; });
    const releaseGate = new Promise((r) => { allowReleaseReturn = r; });

    let releaseCalls = 0;
    const origReleaseSlot = h.engine.slotPool.releaseSlot.bind(h.engine.slotPool);
    h.engine.slotPool.releaseSlot = async (...args) => {
      releaseCalls += 1;
      if (releaseCalls === 1) {
        releaseEnteredResolve();
        await releaseGate;
        // First release attempt fails (e.g. late native activity observed)
        return false;
      }
      return await origReleaseSlot(...args);
    };

    const started = await h.engine.start({
      connectionId: 'local-mcp',
      workspacePath: h.repoPath,
      prompt: 'create result.js',
    });

    // Wait until finishTask enters slotPool.releaseSlot and pauses there!
    await releaseEntered;

    // R02a: Concurrent live accept WHILE releaseSlot is paused MUST be refused and must NOT write source!
    const internalTask = h.engine.tasks.get(started.taskId);
    const candidateDigest = internalTask?.diff?.candidate?.digest ?? null;
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: started.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'premature concurrent accept',
        ...(candidateDigest ? { candidate: candidateDigest } : {}),
      }),
      (err) => err?.code === JOB_CODES.nativeNotStopped || err?.code === JOB_CODES.reviewNotReviewable,
      'R02a: concurrent review while releaseSlot is paused must be refused',
    );
    await assert.rejects(() => readFile(join(h.repoPath, 'result.js'), 'utf8'), { code: 'ENOENT' });

    // Let first releaseSlot return false and wait for finishTask to complete.
    allowReleaseReturn();
    allowReleaseReturn = null;
    await internalTask.settled;

    const afterFailedRelease = h.engine.get(started.taskId);
    assert.equal(afterFailedRelease.nativeStopped, false);
    assert.equal(afterFailedRelease.cleanupSettled, false);
    assert.equal(afterFailedRelease.stopUnconfirmed, true);

    // Persisted history MUST agree: nativeStopped: false and cleanupSettled: false!
    const diskRows = await h.history.load();
    const diskRow = diskRows.find((r) => r.taskId === started.taskId);
    assert.equal(diskRow?.nativeStopped, false, 'R02a: disk history must persist nativeStopped: false');
    assert.equal(diskRow?.cleanupSettled, false, 'R02a: disk history must persist cleanupSettled: false');

    // Live accept after failed release MUST be refused.
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: started.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'accept after failed release',
        ...(candidateDigest ? { candidate: candidateDigest } : {}),
      }),
      (err) => err?.code === JOB_CODES.nativeNotStopped,
    );
    await assert.rejects(() => readFile(join(h.repoPath, 'result.js'), 'utf8'), { code: 'ENOENT' });

    // R02b: New engine instance (simulating restart) + recordHistoricalReview AND HTTP fallback MUST ALSO refuse!
    const freshHistory = new HistoryStore(h.dataDir);
    const restartedEngine = new JobEngine({
      ...h.engine.deps,
      history: freshHistory,
      locks: new WorkspaceLocks(),
      dataDir: h.dataDir,
    });
    try {
      await assert.rejects(
        () => restartedEngine.recordHistoricalReview(
          { taskId: started.taskId, connectionId: 'local-mcp' },
          'accepted',
          'historical accept after restart',
          null,
          undefined,
          candidateDigest ? { candidate: candidateDigest } : undefined,
        ),
        (err) => err?.code === JOB_CODES.nativeNotStopped,
        'R02b: historical review after restart must refuse stop-unconfirmed task',
      );

      // HTTP /tasks/review fallback on restartedEngine (where task is not in live Map) MUST ALSO refuse!
      const handler = createExecutionHandler({ engine: restartedEngine });
      const reqBody = Buffer.from(JSON.stringify({
        taskId: started.taskId,
        decision: 'accepted',
        note: 'http historical accept',
        ...(candidateDigest ? { candidate: candidateDigest } : {}),
      }));
      const req = {
        method: 'POST',
        url: `${EXECUTION_PREFIX}/tasks/review`,
        headers: { host: '127.0.0.1:41567', 'content-type': 'application/json' },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() { yield reqBody; },
      };
      let httpStatus = 200;
      let httpPayload = '';
      await handler(req, {
        writeHead(code) { httpStatus = code; },
        end(buf) { httpPayload = String(buf ?? ''); },
      }, { connection: { connectionId: 'local-mcp' } });
      assert.notEqual(httpStatus, 200, `R02b: HTTP fallback review must refuse, got ${httpPayload}`);
      assert.equal(JSON.parse(httpPayload).error.code, JOB_CODES.nativeNotStopped);
      await assert.rejects(() => readFile(join(h.repoPath, 'result.js'), 'utf8'), { code: 'ENOENT' });
    } finally {
      await restartedEngine.dispose();
    }

    // R02c / B02: Now recover release through production cancel() entry point -> succeeds once -> live accept promotes ONCE; replay does not double-promote!
    const reconciled = await h.engine.cancel(started.taskId, 'host-recovery');
    assert.equal(reconciled.cleanupSettled, true);
    assert.equal(reconciled.nativeStopped, true);

    const accepted1 = await h.engine.recordHostReview({
      taskId: started.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'verified accept',
      ...(candidateDigest ? { candidate: candidateDigest } : {}),
    });
    assert.equal(accepted1.hostAcceptance.accepted, true);
    assert.equal(accepted1.promotion.applied, true);
    assert.equal(await readFile(join(h.repoPath, 'result.js'), 'utf8'), 'export const ok = true;\n');

    // Replay same decision -> idempotent, no second write!
    const accepted2 = await h.engine.recordHostReview({
      taskId: started.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'verified accept',
      ...(candidateDigest ? { candidate: candidateDigest } : {}),
    });
    assert.equal(accepted2.hostAcceptance.accepted, true);
    assert.equal(accepted2.promotion.applied, true);
  } finally {
    allowReleaseReturn?.();
    await h.close();
  }
});

test('R02d/R02e: shared unconfirmed stop blocks same repo but not unrelated repo, stale callback cannot release newer round, and history merge preserves saved decision', async () => {
  // --- R02d: shared stop unconfirmed blocks same repo while unrelated repo still starts ---
  const otherRepo = await makeTempDir('tb-test17-r02d-other-');
  let keepBusy = true;
  let releaseIdle = null;
  const idleWait = new Promise((r) => { releaseIdle = r; });

  const h = await createRealEngineHarness({
    isolation: 'shared',
    maxParallelism: 2,
    executionControl: true,
  });

  try {
    const currentSettings = await h.settings.read();
    await h.settings.replaceConfiguration({
      ...currentSettings,
      worker: { ...currentSettings.worker, maxParallelism: 2, isolation: 'shared' },
    });

    // Intercept resolveAgent for task A (first call) so its agent stays running after turn end.
    let resolveCount = 0;
    const origResolve = h.sessionController.resolveAgent.bind(h.sessionController);
    h.sessionController.resolveAgent = async (sessionId) => {
      const found = await origResolve(sessionId);
      resolveCount += 1;
      if (resolveCount === 1) {
        const agent = found.agent;
        let prompted = false;
        let idleCalls = 0;
        const origFollowup = agent.followup.bind(agent);
        agent.followup = (...args) => {
          prompted = true;
          agent.status = 'running';
          agent.idle = false;
          void origFollowup(...args);
          idleWait.then(() => {
            agent.status = 'idle';
            agent.idle = true;
          });
        };
        agent.whenIdle = async () => {
          if (!prompted) return;
          idleCalls += 1;
          if (idleCalls === 1) return;
          if (keepBusy) await idleWait;
        };
      }
      return found;
    };
    h.engine.awaitNativeSettlement = async (task) => {
      const pending = task.native.stopPromise ?? task.native.promise;
      if (!pending) return;
      await Promise.race([
        pending.then((o) => { if (task.native.stopPromise === pending && o?.confirmed === true) task.native.settled = true; }, () => {}),
        new Promise((r) => setTimeout(r, 80)),
      ]);
    };

    // Initialize unrelated repo as git repo so shared task can run there.
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['init'], { cwd: otherRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: otherRepo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: otherRepo });
    await writeFile(join(otherRepo, 'README.md'), 'other\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: otherRepo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: otherRepo });

    // Start shared task in repo A -> ends stop-unconfirmed while native agent stays busy.
    const tA = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'shared task A',
      expectedIsolation: 'shared',
      connectionId: 'local-mcp',
    });
    await h.engine.tasks.get(tA.taskId).settled;
    const viewA = h.engine.get(tA.taskId);
    assert.equal(viewA.nativeStopped, false);
    assert.equal(viewA.cleanupSettled, false);

    // Same repo A MUST be blocked (source lock still held)!
    await assert.rejects(
      () => h.engine.start({
        workspacePath: h.repoPath,
        prompt: 'same repo second task',
        expectedIsolation: 'shared',
        connectionId: 'local-mcp',
      }),
      (err) => err?.code === JOB_CODES.busy || err?.code === 'JOB_NATIVE_SESSION_ACTIVE',
      'R02d: same repo must stay locked while shared stop is unconfirmed',
    );

    // Unrelated repo B MUST NOT be blocked!
    const tB = await h.engine.start({
      workspacePath: otherRepo,
      prompt: 'unrelated repo task B',
      expectedIsolation: 'shared',
      connectionId: 'local-mcp',
    });
    await h.engine.tasks.get(tB.taskId).settled;
    assert.equal(h.engine.get(tB.taskId).state, 'awaiting-host-review');

    // Stale callback token guard: replace native.stopPromise with a newer promise and resolve the old one;
    // the stale promise must NOT settle or release the task!
    const liveA = h.engine.tasks.get(tA.taskId);
    const newerPending = new Promise(() => {});
    liveA.native.stopPromise = newerPending;
    keepBusy = false;
    releaseIdle();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(liveA.cleanupSettled, false, 'R02d: superseded stopPromise callback must not release newer round');

    // Reconcile through production cancel() entry point -> now cleanly releases lock and records stopConfirmedAt!
    const rec = await h.engine.cancel(tA.taskId, 'host-recovery');
    assert.equal(rec.cleanupSettled, true);
    assert.equal(rec.nativeStopped, true);
    assert.equal(typeof rec.stopConfirmedAt, 'number');

    // --- R02e: persistTerminalRecord after saved review merges stop/cleanup facts without erasing hostAcceptance ---
    const acceptedB = await h.engine.recordHostReview({
      taskId: tB.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'R02e saved acceptance',
    });
    assert.equal(acceptedB.hostAcceptance.accepted, true);
    // Simulate a follow-up terminal persistence write (e.g., late cleanup metadata update)
    const liveB = h.engine.tasks.get(tB.taskId);
    await h.engine.persistTerminalRecord(liveB);
    const rowsAfter = await h.history.load();
    const rowB = rowsAfter.find((r) => r.taskId === tB.taskId);
    assert.equal(rowB.hostAcceptance?.accepted, true, 'R02e: saved hostAcceptance must be preserved');
    assert.equal(rowB.hostAcceptance?.note, 'R02e saved acceptance');
    assert.equal(rowB.cleanupSettled, true, 'R02e: cleanupSettled must be persisted alongside hostAcceptance');
  } finally {
    keepBusy = false;
    releaseIdle?.();
    await h.close();
    await cleanup(otherRepo);
  }
});

// ============================================================================
// B01 (P0): Async stop-proof invalidation, handle-dispose guard ordering,
// and non-cached recheckNativeStop
// ============================================================================

async function runB01AsyncProbeRaceScenario({ label, onChildStateAwait, lateToolTarget }) {
  const dir = await makeTempDir(`tb-test17-b01-${label}-`);
  const fileTarget = join(dir, 'target.txt');
  await writeFile(fileTarget, 'original\n', 'utf8');
  try {
    const bus = makeEventBus();
    const services = makePolicyServices(bus, dir);
    const childBus = makeEventBus();
    let diskWritesAfterAbort = 0;

    const childAgent = {
      id: 'session-child-b01',
      status: 'idle',
      idle: true,
      session: { id: 'session-child-b01', header: { parentSession: 'session-root-b01' }, append() {} },
      ctx: childBus,
      inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
      cancels: [],
      cancel(cause) { this.cancels.push(cause); },
      whenIdle: async () => {},
    };

    const rootAgent = {
      id: 'session-root-b01',
      status: 'idle',
      idle: true,
      session: { id: 'session-root-b01', header: { cwd: dir }, append() {} },
      ctx: bus,
      inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
      cancels: [],
      cancel(cause) { this.cancels.push(cause); },
      whenIdle: async () => {},
      followup() {
        bus.emit('agent/created', { agent: childAgent });
        bus.emit('agent/error', { error: new Error('PI_AI_ERROR: Provider finish_reason: abort') });
        bus.emit('session/event', rootAgent.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
      },
    };

    const liveAgents = [rootAgent, childAgent];
    const deps = {
      agents: {
        list: () => liveAgents,
        get: (id) => liveAgents.find((a) => a.id === id),
        isOwnedBy: (cid, owner) => cid === childAgent.id && owner === rootAgent,
      },
      sessionController: {
        async state({ sessionId }) {
          const snapshot = { running: false, queue: [] };
          if (sessionId === childAgent.id) {
            await Promise.resolve();
            onChildStateAwait({ rootAgent, childAgent, bus, childBus });
          }
          return snapshot;
        },
      },
      agentPresets: { async mount() { return { id: 'default' }; } },
      sessions: { async flush() {} },
      policyServices: () => services,
      logger: { warn() {} },
    };

    const result = await driveAgent(deps, {
      prompt: `B01 async race ${label}`,
      cwd: dir,
      sourcePath: dir,
      selection: {},
      placement: { kind: 'new', agent: rootAgent, sessionId: rootAgent.session.id },
      delegated: true,
      sandboxMode: 'danger-full-access',
      placementMode: 'isolated',
      agentTeams: true,
      confirmNativeStop: true,
      stopConfirmTimeoutMs: 80,
    });

    assert.equal(result.nativeStopped, false, `B01 (${label}): must NOT confirm nativeStopped when activity arrives during async state() probe`);
    assert.notEqual(result.stopEvidence?.reason, 'quiescent', `B01 (${label}): stop reason must not be quiescent`);
    assert.equal(typeof result.recheckNativeStop, 'function');
    const rechecked = await result.recheckNativeStop();
    assert.equal(rechecked.confirmed, false, `B01 (${label}): recheckNativeStop must remain false while late activity persists`);

    const targetAgent = lateToolTarget === 'root' ? rootAgent : childAgent;
    const toolDecision = await bus.runPreExecute(
      { agent: targetAgent, name: 'apply_patch' },
      async () => {
        diskWritesAfterAbort += 1;
        await writeFile(fileTarget, `corrupted-${label}\n`, 'utf8');
        return { kind: 'allow' };
      },
    );
    assert.equal(toolDecision.kind, 'deny', `B01 (${label}): stop guard must remain armed and deny late tool execution`);
    assert.equal(toolDecision.info?.code, 'TASK_STOPPING');
    assert.equal(diskWritesAfterAbort, 0, `B01 (${label}): late tool write callback must never execute`);
    assert.equal(await readFile(fileTarget, 'utf8'), 'original\n');
  } finally {
    await cleanup(dir);
  }
}

test('B01a-c: late activity during async sessionController.state() probe invalidates stop proof and keeps guards armed', async () => {
  // B01a: late message pushed into childAgent.inbox.nextTurn during child state() await
  await runB01AsyncProbeRaceScenario({
    label: 'child-inbox',
    lateToolTarget: 'child',
    onChildStateAwait: ({ childAgent }) => {
      childAgent.inbox.nextTurn.push({ content: 'late' });
    },
  });

  // B01b: root agent re-enters running and receives message during child state() await
  await runB01AsyncProbeRaceScenario({
    label: 'root-running',
    lateToolTarget: 'root',
    onChildStateAwait: ({ rootAgent }) => {
      rootAgent.status = 'running';
      rootAgent.idle = false;
      rootAgent.inbox.nextTurn.push({ content: 'late-root' });
    },
  });

  // B01c: child agent re-enters running during child state() await
  await runB01AsyncProbeRaceScenario({
    label: 'child-running',
    lateToolTarget: 'child',
    onChildStateAwait: ({ childAgent }) => {
      childAgent.status = 'running';
      childAgent.idle = false;
    },
  });
});

test('B01d: sessions.flush() keeps guards armed until post-flush proof passes, and recheckNativeStop never blindly trusts cached true', async () => {
  const dir = await makeTempDir('tb-test17-b01-dispose-');
  const fileTarget = join(dir, 'target.txt');
  await writeFile(fileTarget, 'original\n', 'utf8');
  let releaseFlush = null;
  try {
    const bus = makeEventBus();
    const services = makePolicyServices(bus, dir);
    const childBus = makeEventBus();
    let flushEnteredResolve = null;
    const flushEntered = new Promise((r) => { flushEnteredResolve = r; });
    const flushGate = new Promise((r) => { releaseFlush = r; });
    let diskWrites = 0;

    const childAgent = {
      id: 'session-child-b01d',
      status: 'idle',
      idle: true,
      session: { id: 'session-child-b01d', header: { parentSession: 'session-root-b01d' }, append() {} },
      ctx: childBus,
      inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
      cancels: [],
      cancel(cause) { this.cancels.push(cause); },
      whenIdle: async () => {},
    };

    const rootAgent = {
      id: 'session-root-b01d',
      status: 'idle',
      idle: true,
      session: { id: 'session-root-b01d', header: { cwd: dir }, append() {} },
      ctx: bus,
      inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
      cancels: [],
      cancel(cause) { this.cancels.push(cause); },
      whenIdle: async () => {},
      followup() {
        bus.emit('agent/created', { agent: childAgent });
        bus.emit('session/event', rootAgent.session, {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'done' }] } },
        });
        bus.emit('session/event', rootAgent.session, { type: 'turn/end', data: { reason: { kind: 'stop' } } });
      },
    };

    const liveAgents = [rootAgent, childAgent];
    let controllerRunning = false;
    const deps = {
      agents: {
        list: () => liveAgents,
        get: (id) => liveAgents.find((a) => a.id === id),
        isOwnedBy: (cid, owner) => cid === childAgent.id && owner === rootAgent,
      },
      sessionController: {
        async state() {
          return { running: controllerRunning, queue: [] };
        },
      },
      agentPresets: { async mount() { return { id: 'default' }; } },
      sessions: { async flush() { flushEnteredResolve(); await flushGate; } },
      policyServices: () => services,
      logger: { warn() {} },
    };

    const runPromise = driveAgent(deps, {
      prompt: 'B01d dispose guard ordering',
      cwd: dir,
      sourcePath: dir,
      selection: {},
      placement: { kind: 'new', agent: rootAgent, sessionId: rootAgent.session.id },
      delegated: true,
      sandboxMode: 'danger-full-access',
      placementMode: 'isolated',
      agentTeams: true,
      confirmNativeStop: true,
      stopConfirmTimeoutMs: 120,
    });

    await flushEntered;

    // While sessions.flush() is in flight, guards MUST STILL BE ARMED and block late tool writes!
    const duringDisposeDecision = await bus.runPreExecute(
      { agent: childAgent, name: 'apply_patch' },
      async () => {
        diskWrites += 1;
        await writeFile(fileTarget, 'corrupted-during-flush\n', 'utf8');
        return { kind: 'allow' };
      },
    );
    assert.equal(duringDisposeDecision.kind, 'deny', 'B01d: guard must stay armed during sessions.flush()');
    assert.equal(duringDisposeDecision.info?.code, 'TASK_STOPPING');
    assert.equal(diskWrites, 0);

    // Inject late activity during sessions.flush() before letting dispose finish.
    childAgent.status = 'running';
    childAgent.idle = false;
    releaseFlush();

    const result = await runPromise;
    assert.equal(result.nativeStopped, false, 'B01d: post-flush late child activity must invalidate stop confirmation');
    assert.equal(result.stopEvidence?.confirmed, false);

    // Guard must still block late tool writes because stop confirmation was withheld.
    const afterDisposeDecision = await bus.runPreExecute(
      { agent: childAgent, name: 'apply_patch' },
      async () => {
        diskWrites += 1;
        await writeFile(fileTarget, 'corrupted-after-dispose\n', 'utf8');
        return { kind: 'allow' };
      },
    );
    assert.equal(afterDisposeDecision.kind, 'deny', 'B01d: guard must remain armed after unconfirmed dispose');
    assert.equal(diskWrites, 0);
    assert.equal(await readFile(fileTarget, 'utf8'), 'original\n');

    // Now quiesce child -> recheckNativeStop confirms true.
    childAgent.status = 'idle';
    childAgent.idle = true;
    const confirmedRecheck = await result.recheckNativeStop();
    assert.equal(confirmedRecheck.confirmed, true, 'B01d: recheck confirms once child is truly idle');

    // Now simulate post-confirmation resurgence (e.g., native controller transitions back to running):
    // recheckNativeStop MUST NOT blindly return cached true!
    controllerRunning = true;
    const resurgentRecheck = await result.recheckNativeStop();
    assert.equal(resurgentRecheck.confirmed, false, 'B01d: recheckNativeStop must re-probe and never trust cached true on resurgence');
  } finally {
    releaseFlush?.();
    await cleanup(dir);
  }
});

// ============================================================================
// B02 (P1): Production-path recovery after transient slot release failure,
// reconcileSubmission / HTTP / cancel / history / wait parity, and post-restart recovery
// ============================================================================

test('B02a: transient assertNativeIdle failure keeps reconcileSubmission consistent and recovers via production cancel/reconcile without starting a second worker', async () => {
  let workerStarts = 0;
  let blockRelease = true;
  let ownerIdleChecks = 0;

  const h = await createRealEngineHarness({
    isolation: 'isolated',
    maxParallelism: 2,
    isolationSettings: { maxSlotsPerRepo: 1 },
    executionControl: true,
    async onFollowup({ cwd, emit }) {
      workerStarts += 1;
      await writeFile(join(cwd, `b02-${workerStarts}.js`), `export const n = ${workerStarts};\n`, 'utf8');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `done ${workerStarts}` }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });

  try {
    const origAssertNativeIdle = h.engine.slotPool.assertNativeIdle.bind(h.engine.slotPool);
    h.engine.slotPool.assertNativeIdle = async (slotPath, ownerId) => {
      if (ownerId) {
        ownerIdleChecks += 1;
        if (blockRelease) {
          throw new Error('transient native activity on slot');
        }
      }
      return await origAssertNativeIdle(slotPath, ownerId);
    };

    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'B02 transient release failure task',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      requestId: 'req-b02-transient-1',
    });
    await h.engine.tasks.get(started.taskId).settled;
    const startsAfterFirstTask = workerStarts;
    assert.ok(startsAfterFirstTask >= 1);
    assert.equal(ownerIdleChecks, 1);

    // Phase 1: While native activity is still present, ALL surfaces must agree:
    // live view, history, wait/observe, cancel, AND reconcileSubmission / HTTP /tasks/reconcile!
    const liveBefore = h.engine.get(started.taskId);
    assert.equal(liveBefore.nativeStopped, false);
    assert.equal(liveBefore.cleanupSettled, false);
    assert.equal(liveBefore.stopUnconfirmed, true);

    const histRowsBefore = await h.history.load();
    const histBefore = histRowsBefore.find((r) => r.taskId === started.taskId);
    assert.equal(histBefore.nativeStopped, false);
    assert.equal(histBefore.cleanupSettled, false);

    const recBefore = await h.engine.reconcileSubmission('local-mcp', started.taskId);
    assert.equal(recBefore.nativeStopped, false, 'B02a: reconcileSubmission MUST NOT contradict live/history by reporting nativeStopped: true');
    assert.equal(recBefore.cleanupSettled, false);

    const cancelWhileActive = await h.engine.cancel(started.taskId, 'host-check');
    assert.equal(cancelWhileActive.nativeStopped, false);
    assert.equal(cancelWhileActive.cleanupSettled, false);
    assert.ok(ownerIdleChecks >= 2, 'B02a: production cancel/reconcile must actually re-probe release');

    // Same-repo new task MUST still be blocked with JOB_WORKSPACE_BUSY while active.
    await assert.rejects(
      () => h.engine.start({
        workspacePath: h.repoPath,
        prompt: 'B02 second task while blocked',
        expectedIsolation: 'isolated',
        connectionId: 'local-mcp',
      }),
      (err) => err?.code === JOB_CODES.busy,
    );
    assert.equal(workerStarts, startsAfterFirstTask, 'B02a: blocked submission must not start a worker');

    // Phase 2: Transient activity clears -> concurrent production recovery via cancel + HTTP /tasks/reconcile
    // merges cleanly, releases slot idempotently, updates history & receipt, and starts NO second worker for task 1!
    blockRelease = false;
    const handler = createExecutionHandler({ engine: h.engine });
    const postReconcile = async () => {
      const reqBody = Buffer.from(JSON.stringify({ taskId: started.taskId }));
      const req = {
        method: 'POST',
        url: `${EXECUTION_PREFIX}/tasks/reconcile`,
        headers: { host: '127.0.0.1:41567', 'content-type': 'application/json' },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() { yield reqBody; },
      };
      let status = 200;
      let payload = '';
      await handler(req, {
        writeHead(code) { status = code; },
        end(buf) { payload = String(buf ?? ''); },
      }, { connection: { connectionId: 'local-mcp' } });
      return { status, body: JSON.parse(payload) };
    };

    const [recoveredCancel, httpRec] = await Promise.all([
      h.engine.cancel(started.taskId, 'host-recovery'),
      postReconcile(),
    ]);
    assert.equal(recoveredCancel.nativeStopped, true, 'B02a: production cancel must recover transient release failure');
    assert.equal(recoveredCancel.cleanupSettled, true);
    assert.notEqual(recoveredCancel.stopUnconfirmed, true);
    assert.equal(httpRec.status, 200);
    assert.equal(httpRec.body.nativeStopped, true);
    assert.equal(httpRec.body.cleanupSettled, true);
    assert.equal(workerStarts, startsAfterFirstTask, 'B02a: recovery must NEVER start a second worker for the original task');

    // Verify all surfaces now agree: live view, history, observation/wait, HTTP reconcile.
    const liveAfter = h.engine.get(started.taskId);
    assert.equal(liveAfter.nativeStopped, true);
    assert.equal(liveAfter.cleanupSettled, true);
    const histAfter = (await h.history.load()).find((r) => r.taskId === started.taskId);
    assert.equal(histAfter.nativeStopped, true);
    assert.equal(histAfter.cleanupSettled, true);
    assert.notEqual(histAfter.stopUnconfirmed, true);
    const obsReq = {
      method: 'POST',
      url: `${EXECUTION_PREFIX}/tasks/observe`,
      headers: { host: '127.0.0.1:41567', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ taskId: started.taskId, waitMs: 50 })); },
    };
    let obsStatus = 200;
    let obsPayload = '';
    await handler(obsReq, {
      writeHead(code) { obsStatus = code; },
      end(buf) { obsPayload = String(buf ?? ''); },
    }, { connection: { connectionId: 'local-mcp' } });
    assert.equal(obsStatus, 200);
    const observedAfter = JSON.parse(obsPayload);
    assert.equal(observedAfter.task.nativeStopped, true);
    assert.equal(observedAfter.task.cleanupSettled, true);

    // Same-repo new task now succeeds cleanly!
    const task2 = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'B02 second task after recovery',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
    });
    await h.engine.tasks.get(task2.taskId).settled;
    assert.equal(h.engine.get(task2.taskId).state, 'awaiting-host-review');
    assert.ok(workerStarts > startsAfterFirstTask);
  } finally {
    blockRelease = false;
    await h.close();
  }
});

test('B02b: post-restart persisted slot occupancy recovers via production HTTP cancel/reconcile once native activity clears', async () => {
  let blockFirstEngine = true;
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    maxParallelism: 2,
    isolationSettings: { maxSlotsPerRepo: 1 },
    executionControl: true,
    async onFollowup({ cwd, emit }) {
      await writeFile(join(cwd, 'restarted-b02.js'), 'export const restarted = true;\n', 'utf8');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });

  let restartedEngine = null;
  try {
    const origAssert = h.engine.slotPool.assertNativeIdle.bind(h.engine.slotPool);
    h.engine.slotPool.assertNativeIdle = async (slotPath, ownerId) => {
      if (ownerId && blockFirstEngine) throw new Error('still active before restart');
      return await origAssert(slotPath, ownerId);
    };

    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'B02 restart persisted occupancy',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      requestId: 'req-b02-restart-1',
    });
    await h.engine.tasks.get(started.taskId).settled;
    assert.equal(h.engine.get(started.taskId).cleanupSettled, false);

    // Simulate process restart with fresh JobEngine + HistoryStore sharing the same dataDir & executionControl.
    let blockAfterRestart = true;
    const freshHistory = new HistoryStore(h.dataDir);
    restartedEngine = new JobEngine({
      ...h.engine.deps,
      history: freshHistory,
      locks: new WorkspaceLocks(),
      executionControl: h.engine.executionControl,
      dataDir: h.dataDir,
    });
    const origRestartAssert = restartedEngine.slotPool.assertNativeIdle.bind(restartedEngine.slotPool);
    restartedEngine.slotPool.assertNativeIdle = async (slotPath, ownerId) => {
      if (ownerId && blockAfterRestart) throw new Error('still active after restart');
      return await origRestartAssert(slotPath, ownerId);
    };

    // While still active after restart: reconcileSubmission reports false and slot stays busy.
    const recStillBlocked = await restartedEngine.reconcileSubmission('local-mcp', started.taskId);
    assert.equal(recStillBlocked.nativeStopped, false);
    assert.equal(recStillBlocked.cleanupSettled, false);
    await assert.rejects(
      () => restartedEngine.start({
        workspacePath: h.repoPath,
        prompt: 'blocked after restart',
        expectedIsolation: 'isolated',
        connectionId: 'local-mcp',
      }),
      (err) => err?.code === JOB_CODES.busy,
    );

    // Now native activity clears -> production HTTP POST /tasks/cancel recovers persisted slot lease!
    blockAfterRestart = false;
    const handler = createExecutionHandler({ engine: restartedEngine });
    const reqBody = Buffer.from(JSON.stringify({ taskId: started.taskId }));
    const req = {
      method: 'POST',
      url: `${EXECUTION_PREFIX}/tasks/cancel`,
      headers: { host: '127.0.0.1:41567', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield reqBody; },
    };
    let status = 200;
    let payload = '';
    await handler(req, {
      writeHead(code) { status = code; },
      end(buf) { payload = String(buf ?? ''); },
    }, { connection: { connectionId: 'local-mcp' } });
    assert.equal(status, 200, `B02b: HTTP POST /tasks/cancel after restart must recover, got ${payload}`);
    const parsed = JSON.parse(payload);
    assert.equal(parsed.task.nativeStopped, true);
    assert.equal(parsed.task.cleanupSettled, true);

    const histAfter = (await freshHistory.load()).find((r) => r.taskId === started.taskId);
    assert.equal(histAfter.nativeStopped, true);
    assert.equal(histAfter.cleanupSettled, true);
    assert.notEqual(histAfter.stopUnconfirmed, true);

    // Same-repo new task now succeeds on restartedEngine!
    const nextTask = await restartedEngine.start({
      workspacePath: h.repoPath,
      prompt: 'succeeds after restart recovery',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
    });
    await restartedEngine.tasks.get(nextTask.taskId).settled;
    assert.equal(restartedEngine.get(nextTask.taskId).state, 'awaiting-host-review');
  } finally {
    blockFirstEngine = false;
    if (restartedEngine) await restartedEngine.dispose();
    await h.close();
  }
});

// ============================================================================
// B03 (P1): Missing stop proof (legacy/unknown vs confirmed) & post-release
// persistence failure gate (no contradictory state, repair-before-accept,
// applied-tx recovery without double-promote)
// ============================================================================

test('B03a/B03b: missing stop fields on still-leased isolated row are refused (never assumed safe), while genuinely settled legacy row recovers via closure evidence', async () => {
  // --- B03a: Still-leased slot + stripped stop fields in history -> readable, but MUST refuse accept & promotion ---
  let blockRelease = true;
  const h1 = await createRealEngineHarness({
    isolation: 'isolated',
    maxParallelism: 2,
    async onFollowup({ cwd, emit }) {
      await writeFile(join(cwd, 'b03a-secret.js'), 'export const leaked = true;\n', 'utf8');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });
  let engineA = null;
  try {
    const origAssert = h1.engine.slotPool.assertNativeIdle.bind(h1.engine.slotPool);
    h1.engine.slotPool.assertNativeIdle = async (slotPath, ownerId) => {
      if (ownerId && blockRelease) throw new Error('still active');
      return await origAssert(slotPath, ownerId);
    };
    const started = await h1.engine.start({
      workspacePath: h1.repoPath,
      prompt: 'B03a missing stop proof',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
    });
    await h1.engine.tasks.get(started.taskId).settled;
    const cand = h1.engine.get(started.taskId).diff?.candidate?.digest ?? null;

    // Strip stop/cleanup fields in history.json to simulate a legacy/incomplete row.
    const histPath = join(h1.dataDir, 'history.json');
    const rawDoc = JSON.parse(await readFile(histPath, 'utf8'));
    const entry = rawDoc.jobs.find((e) => e.taskId === started.taskId);
    assert.ok(entry);
    delete entry.nativeStopped;
    delete entry.cleanupSettled;
    delete entry.cleanupError;
    delete entry.stopUnconfirmed;
    delete entry.stopConfirmedAt;
    delete entry.stopEvidence;
    await writeFile(histPath, JSON.stringify(rawDoc, null, 2), 'utf8');

    const freshHistory = new HistoryStore(h1.dataDir);
    engineA = new JobEngine({
      ...h1.engine.deps,
      history: freshHistory,
      locks: new WorkspaceLocks(),
      dataDir: h1.dataDir,
    });

    // Legacy/unknown row remains readable!
    const readable = await engineA.storedTaskRow(started.taskId, 'local-mcp');
    assert.equal(readable?.taskId, started.taskId);

    // Accepting & promoting MUST BE REFUSED because slot is still leased/unconfirmed!
    await assert.rejects(
      () => engineA.recordHistoricalReview(
        { taskId: started.taskId, connectionId: 'local-mcp' },
        'accepted',
        'attempt accept on stripped row',
        null,
        undefined,
        cand ? { candidate: cand } : undefined,
      ),
      (err) => err?.code === JOB_CODES.nativeNotStopped,
      'B03a: missing stop fields on unsettled isolated row must NOT be assumed safe',
    );
    await assert.rejects(() => readFile(join(h1.repoPath, 'b03a-secret.js'), 'utf8'), { code: 'ENOENT' });
  } finally {
    blockRelease = false;
    if (engineA) await engineA.dispose();
    await h1.close();
  }

  // --- B03b: Genuinely settled legacy isolated row (slot idle & candidate sealed) recovers & promotes once ---
  const h2 = await createRealEngineHarness({
    isolation: 'isolated',
    maxParallelism: 2,
    async onFollowup({ cwd, emit }) {
      await writeFile(join(cwd, 'b03b-legacy.js'), 'export const legacy = true;\n', 'utf8');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });
  let engineB = null;
  try {
    const started2 = await h2.engine.start({
      workspacePath: h2.repoPath,
      prompt: 'B03b genuine legacy settled row',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
    });
    await h2.engine.tasks.get(started2.taskId).settled;
    const cand2 = h2.engine.get(started2.taskId).diff?.candidate?.digest ?? null;

    // Strip only the newer stop-proof fields while leaving trustworthy slot closure intact.
    const histPath2 = join(h2.dataDir, 'history.json');
    const rawDoc2 = JSON.parse(await readFile(histPath2, 'utf8'));
    const entry2 = rawDoc2.jobs.find((e) => e.taskId === started2.taskId);
    delete entry2.nativeStopped;
    delete entry2.cleanupSettled;
    delete entry2.stopConfirmedAt;
    await writeFile(histPath2, JSON.stringify(rawDoc2, null, 2), 'utf8');

    const freshHistory2 = new HistoryStore(h2.dataDir);
    engineB = new JobEngine({
      ...h2.engine.deps,
      history: freshHistory2,
      locks: new WorkspaceLocks(),
      dataDir: h2.dataDir,
    });

    const acceptedLegacy = await engineB.recordHistoricalReview(
      { taskId: started2.taskId, connectionId: 'local-mcp' },
      'accepted',
      'accept genuinely settled legacy candidate',
      null,
      undefined,
      cand2 ? { candidate: cand2 } : undefined,
    );
    assert.equal(acceptedLegacy.hostAcceptance.accepted, true);
    assert.equal(acceptedLegacy.promotion.applied, true);
    assert.equal(await readFile(join(h2.repoPath, 'b03b-legacy.js'), 'utf8'), 'export const legacy = true;\n');
  } finally {
    if (engineB) await engineB.dispose();
    await h2.close();
  }
});

test('B03c/B03d: post-release history.save failure prevents contradictory reviewable state & blocks accept until healed, while already-applied tx recovers without double-promote', async () => {
  let failPostReleaseSave = true;
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    maxParallelism: 2,
    async onFollowup({ cwd, emit }) {
      await writeFile(join(cwd, 'b03c-out.js'), 'export const out = 1;\n', 'utf8');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });
  let restartedBeforeHeal = null;
  let restartedForReplay = null;
  try {
    const origSave = h.history.save.bind(h.history);
    h.history.save = async (view, ...rest) => {
      if (failPostReleaseSave && view?.cleanupSettled === true && !view?.hostAcceptance) {
        throw new Error('simulated disk error on post-release history.save');
      }
      return await origSave(view, ...rest);
    };

    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'B03c post-release persistence failure',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
    });
    await h.engine.tasks.get(started.taskId).settled;
    const cand = h.engine.get(started.taskId).diff?.candidate?.digest ?? null;

    // Disk still holds cleanupSettled: false from Stage 1; live view MUST NOT contradict disk!
    const diskRow = (await h.history.load()).find((r) => r.taskId === started.taskId);
    assert.equal(diskRow.cleanupSettled, false);
    const liveView = h.engine.get(started.taskId);
    assert.equal(liveView.cleanupSettled, false, 'B03c: live view must NOT contradict disk cleanupSettled: false when Stage 3 persistence failed');
    assert.ok(liveView.historyError, 'B03c: live view must expose historyError');

    // Ordinary live acceptance MUST BE REFUSED while history.save still fails (no promotion into source repo!).
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: started.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'accept while Stage 3 persistence failed',
        ...(cand ? { candidate: cand } : {}),
      }),
      (err) => err?.code === JOB_CODES.reviewNotPersisted,
      'B03c: live accept must be refused when Stage 3 cleanup persistence failed',
    );
    await assert.rejects(() => readFile(join(h.repoPath, 'b03c-out.js'), 'utf8'), { code: 'ENOENT' });

    // Post-restart engine reading disk cleanupSettled: false MUST ALSO refuse acceptance!
    restartedBeforeHeal = new JobEngine({
      ...h.engine.deps,
      history: new HistoryStore(h.dataDir),
      locks: new WorkspaceLocks(),
      dataDir: h.dataDir,
    });
    await assert.rejects(
      () => restartedBeforeHeal.recordHistoricalReview(
        { taskId: started.taskId, connectionId: 'local-mcp' },
        'accepted',
        'accept after restart before heal',
        null,
        undefined,
        cand ? { candidate: cand } : undefined,
      ),
      (err) => err?.code === JOB_CODES.reviewNotReviewable || err?.code === JOB_CODES.nativeNotStopped,
    );
    await assert.rejects(() => readFile(join(h.repoPath, 'b03c-out.js'), 'utf8'), { code: 'ENOENT' });

    // Now disk heals -> live accept repairs durable cleanup facts FIRST, then promotes ONCE!
    failPostReleaseSave = false;
    const accepted = await h.engine.recordHostReview({
      taskId: started.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'accept after disk heals',
      ...(cand ? { candidate: cand } : {}),
    });
    assert.equal(accepted.hostAcceptance.accepted, true);
    assert.equal(accepted.promotion.applied, true);
    assert.equal(await readFile(join(h.repoPath, 'b03c-out.js'), 'utf8'), 'export const out = 1;\n');
    const healedDisk = (await h.history.load()).find((r) => r.taskId === started.taskId);
    assert.equal(healedDisk.cleanupSettled, true);
    assert.equal(healedDisk.hostAcceptance?.accepted, true);

    // --- B03d: Already-applied tx recovery when promote applied, history write failed before cleanup, and process restarted ---
    const startedD = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'B03d already-applied tx recovery',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
    });
    await h.engine.tasks.get(startedD.taskId).settled;
    const candD = h.engine.get(startedD.taskId).diff?.candidate?.digest ?? null;

    // Let promote() apply files & write tx.json (`applied`), then fail history.save so acceptance is NOT saved yet!
    let failFirstReviewWrite = true;
    h.history.save = async (view, ...rest) => {
      if (failFirstReviewWrite && view?.taskId === startedD.taskId && view?.hostAcceptance?.accepted === true) {
        failFirstReviewWrite = false;
        throw new Error('simulated history write failure right after promote applied');
      }
      return await origSave(view, ...rest);
    };
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: startedD.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'accept with post-apply history failure',
        ...(candD ? { candidate: candD } : {}),
      }),
      (err) => err?.code === JOB_CODES.reviewNotPersisted,
    );
    // File was already applied to source repo by promote(), and tx.json stays `applied`!
    assert.equal(await readFile(join(h.repoPath, 'b03c-out.js'), 'utf8'), 'export const out = 1;\n');

    // Simulate restart where history row also lacks stop fields (`unknown`), while tx.json is `applied`.
    const histPath = join(h.dataDir, 'history.json');
    const rawDoc = JSON.parse(await readFile(histPath, 'utf8'));
    const entry = rawDoc.jobs.find((e) => e.taskId === startedD.taskId);
    entry.hostAcceptance = null;
    delete entry.nativeStopped;
    delete entry.cleanupSettled;
    await writeFile(histPath, JSON.stringify(rawDoc, null, 2), 'utf8');

    restartedForReplay = new JobEngine({
      ...h.engine.deps,
      history: new HistoryStore(h.dataDir),
      locks: new WorkspaceLocks(),
      dataDir: h.dataDir,
    });
    const origPlacementFor = restartedForReplay.placementFor.bind(restartedForReplay);
    let recoveryOnlyCalls = 0;
    let freshPromoteCalls = 0;
    restartedForReplay.placementFor = (mode) => {
      const p = origPlacementFor(mode);
      if (mode === 'isolated' && typeof p?.promote === 'function') {
        const origPromote = p.promote.bind(p);
        p.promote = async (rec, opts) => {
          if (opts?.recoveryOnly === true) recoveryOnlyCalls += 1;
          else freshPromoteCalls += 1;
          return await origPromote(rec, opts);
        };
      }
      return p;
    };

    const recovered = await restartedForReplay.recordHistoricalReview(
      { taskId: startedD.taskId, connectionId: 'local-mcp' },
      'accepted',
      'accept with post-apply history failure',
      null,
      undefined,
      candD ? { candidate: candD } : undefined,
    );
    assert.equal(recovered.hostAcceptance.accepted, true, 'B03d: already-applied tx allows recording acceptance');
    assert.equal(recovered.promotion.applied, true);
    assert.equal(recoveryOnlyCalls, 1, 'B03d: recovery must reuse applied tx via recoveryOnly');
    assert.equal(freshPromoteCalls, 0, 'B03d: applied-tx recovery must NEVER run a fresh promote write');
  } finally {
    failPostReleaseSave = false;
    if (restartedBeforeHeal) await restartedBeforeHeal.dispose();
    if (restartedForReplay) await restartedForReplay.dispose();
    await h.close();
  }
});

// ============================================================================
// C01 (P0): Post-restart slot read failure / missing metadata must NEVER be
// turned into cleanupSettled: true or allow historical promotion
// ============================================================================

test('C01: post-restart getSlot throw or null preserves lease & stopUnconfirmed across cancel and reconcileSubmission, blocks promotion until recovered, then promotes once', async () => {
  let blockFirstEngine = true;
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    maxParallelism: 2,
    executionControl: true,
    async onFollowup({ cwd, emit }) {
      await writeFile(join(cwd, 'c01-guarded.js'), 'export const c01 = true;\n', 'utf8');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });

  let restartedEngine = null;
  try {
    const origAssert = h.engine.slotPool.assertNativeIdle.bind(h.engine.slotPool);
    h.engine.slotPool.assertNativeIdle = async (slotPath, ownerId) => {
      if (ownerId && blockFirstEngine) throw new Error('still active before restart');
      return await origAssert(slotPath, ownerId);
    };

    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'C01 slot read error after restart',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      requestId: 'req-c01-restart-1',
    });
    await h.engine.tasks.get(started.taskId).settled;
    const cand = h.engine.get(started.taskId).diff?.candidate?.digest ?? null;

    let blockAfterRestart = true;
    const freshHistory = new HistoryStore(h.dataDir);
    restartedEngine = new JobEngine({
      ...h.engine.deps,
      history: freshHistory,
      locks: new WorkspaceLocks(),
      executionControl: h.engine.executionControl,
      dataDir: h.dataDir,
    });
    const origRestartAssert = restartedEngine.slotPool.assertNativeIdle.bind(restartedEngine.slotPool);
    restartedEngine.slotPool.assertNativeIdle = async (slotPath, ownerId) => {
      if (ownerId && blockAfterRestart) throw new Error('still active after restart');
      return await origRestartAssert(slotPath, ownerId);
    };

    // Case 1: Inject transient getSlot throw -> HTTP POST /tasks/cancel MUST keep unconfirmed & leased!
    const pool = restartedEngine.slotPool;
    const realGetSlot = pool.getSlot.bind(pool);
    let mode = 'throw';
    pool.getSlot = async (...args) => {
      if (mode === 'throw') throw new Error('transient read failure');
      if (mode === 'null') return null;
      return await realGetSlot(...args);
    };

    const handler = createExecutionHandler({ engine: restartedEngine });
    const postCancel = async () => {
      const req = {
        method: 'POST',
        url: `${EXECUTION_PREFIX}/tasks/cancel`,
        headers: { host: '127.0.0.1:41567', 'content-type': 'application/json' },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ taskId: started.taskId })); },
      };
      let status = 200;
      let payload = '';
      await handler(req, {
        writeHead(code) { status = code; },
        end(buf) { payload = String(buf ?? ''); },
      }, { connection: { connectionId: 'local-mcp' } });
      return { status, body: JSON.parse(payload) };
    };

    const cancelOnThrow = await postCancel();
    assert.equal(cancelOnThrow.status, 200);
    assert.equal(cancelOnThrow.body.task.nativeStopped, false, 'C01: getSlot throw must NEVER produce nativeStopped: true');
    assert.equal(cancelOnThrow.body.task.cleanupSettled, false, 'C01: getSlot throw must NEVER produce cleanupSettled: true');

    // Case 2: Inject getSlot returning null -> reconcileSubmission MUST ALSO keep unconfirmed!
    mode = 'null';
    const recOnNull = await restartedEngine.reconcileSubmission('local-mcp', started.taskId);
    assert.equal(recOnNull.nativeStopped, false, 'C01: missing slot metadata must NEVER produce nativeStopped: true');
    assert.equal(recOnNull.cleanupSettled, false, 'C01: missing slot metadata must NEVER produce cleanupSettled: true');

    // Restore real getSlot while native activity is still active -> history still unconfirmed & historical review REFUSED!
    mode = 'real';
    const histStillBlocked = (await freshHistory.load()).find((r) => r.taskId === started.taskId);
    assert.equal(histStillBlocked.nativeStopped, false);
    assert.equal(histStillBlocked.cleanupSettled, false);
    await assert.rejects(
      () => restartedEngine.recordHistoricalReview(
        { taskId: started.taskId, connectionId: 'local-mcp' },
        'accepted',
        'must be refused while slot read failed / still active',
        null,
        undefined,
        cand ? { candidate: cand } : undefined,
      ),
      (err) => err?.code === JOB_CODES.nativeNotStopped,
      'C01: historical review must be refused while slot lease is unresolved',
    );
    await assert.rejects(() => readFile(join(h.repoPath, 'c01-guarded.js'), 'utf8'), { code: 'ENOENT' });

    // Now native activity clears -> reconcile recovers release cleanly, historical accept promotes ONCE, replay idempotent!
    blockAfterRestart = false;
    const recHealed = await restartedEngine.reconcileSubmission('local-mcp', started.taskId);
    assert.equal(recHealed.nativeStopped, true);
    assert.equal(recHealed.cleanupSettled, true);

    const accepted1 = await restartedEngine.recordHistoricalReview(
      { taskId: started.taskId, connectionId: 'local-mcp' },
      'accepted',
      'accept after real slot release',
      null,
      undefined,
      cand ? { candidate: cand } : undefined,
    );
    assert.equal(accepted1.hostAcceptance.accepted, true);
    assert.equal(accepted1.promotion.applied, true);
    assert.equal(await readFile(join(h.repoPath, 'c01-guarded.js'), 'utf8'), 'export const c01 = true;\n');

    const accepted2 = await restartedEngine.recordHistoricalReview(
      { taskId: started.taskId, connectionId: 'local-mcp' },
      'accepted',
      'accept after real slot release',
      null,
      undefined,
      cand ? { candidate: cand } : undefined,
    );
    assert.equal(accepted2.hostAcceptance.accepted, true);
    assert.equal(accepted2.promotion.applied, true);
  } finally {
    blockFirstEngine = false;
    if (restartedEngine) await restartedEngine.dispose();
    await h.close();
  }
});

// ============================================================================
// C02 (P0): Controller / auto-resume resurgence during sessions.flush() OR
// after prior confirmation must block late old-round tools without blocking new tasks
// ============================================================================

test('C02: controller/queue resurgence during sessions.flush() or after confirmation denies old-round tools while allowing a new task', async () => {
  const runScenario = async (mode) => {
    const dir = await makeTempDir(`tb-test17-c02-${mode}-`);
    const fileTarget = join(dir, 'target.txt');
    await writeFile(fileTarget, 'original\n', 'utf8');
    let releaseFlush = null;
    try {
      const bus = makeEventBus();
      const services = makePolicyServices(bus, dir);
      const childBus = makeEventBus();
      let flushEnteredResolve = null;
      const flushEntered = new Promise((r) => { flushEnteredResolve = r; });
      const flushGate = new Promise((r) => { releaseFlush = r; });
      let diskWrites = 0;

      const childAgent = {
        id: `session-child-c02-${mode}`,
        status: 'idle',
        idle: true,
        session: { id: `session-child-c02-${mode}`, header: { parentSession: `session-root-c02-${mode}` }, append() {} },
        ctx: childBus,
        inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
        cancels: [],
        cancel(cause) { this.cancels.push(cause); },
        whenIdle: async () => {},
      };
      const rootAgent = {
        id: `session-root-c02-${mode}`,
        status: 'idle',
        idle: true,
        session: { id: `session-root-c02-${mode}`, header: { cwd: dir }, append() {} },
        ctx: bus,
        inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
        cancels: [],
        cancel(cause) { this.cancels.push(cause); },
        whenIdle: async () => {},
        followup() {
          bus.emit('agent/created', { agent: childAgent });
          bus.emit('session/event', rootAgent.session, {
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: 'done' }] } },
          });
          bus.emit('session/event', rootAgent.session, { type: 'turn/end', data: { reason: { kind: 'stop' } } });
        },
      };

      const liveAgents = [rootAgent, childAgent];
      let controllerRunning = false;
      let autoResumeQueue = [];
      const deps = {
        agents: {
          list: () => liveAgents,
          get: (id) => liveAgents.find((a) => a.id === id),
          isOwnedBy: (cid, owner) => cid === childAgent.id && owner === rootAgent,
        },
        sessionController: {
          async state() {
            return { running: controllerRunning, queue: [] };
          },
        },
        sessionAutoResume: {
          async *watch() {
            yield { items: autoResumeQueue };
          },
        },
        agentPresets: { async mount() { return { id: 'default' }; } },
        sessions: { async flush() { flushEnteredResolve(); await flushGate; } },
        policyServices: () => services,
        logger: { warn() {} },
      };

      const runPromise = driveAgent(deps, {
        prompt: `C02 ${mode}`,
        cwd: dir,
        sourcePath: dir,
        selection: {},
        placement: { kind: 'new', agent: rootAgent, sessionId: rootAgent.session.id },
        delegated: true,
        sandboxMode: 'danger-full-access',
        placementMode: 'isolated',
        agentTeams: true,
        confirmNativeStop: true,
        stopConfirmTimeoutMs: 120,
      });

      await flushEntered;

      if (mode === 'controller-during-flush') {
        // Local root/child stay idle; ONLY sessionController flips to running during sessions.flush()!
        controllerRunning = true;
        releaseFlush();
        const result = await runPromise;
        assert.equal(result.nativeStopped, false, 'C02A: controller turning active during sessions.flush() must withhold nativeStopped');
      } else if (mode === 'queue-during-flush') {
        // Local root/child stay idle; ONLY autoResume queue flips to queued during sessions.flush()!
        autoResumeQueue = [{ sessionId: childAgent.id, status: 'queued' }];
        releaseFlush();
        const result = await runPromise;
        assert.equal(result.nativeStopped, false, 'C02A-queue: auto-resume queue turning queued during sessions.flush() must withhold nativeStopped');
      } else {
        // Repro B: initial confirmation succeeds (tearing down guards), then controller turns active ->
        // recheckNativeStop() returns confirmed: false AND must re-arm old-round protection!
        releaseFlush();
        const result = await runPromise;
        assert.equal(result.nativeStopped, true);
        controllerRunning = true;
        const resurgent = await result.recheckNativeStop();
        assert.equal(resurgent.confirmed, false);
      }

      // Old-round late tool callback MUST be denied with 0 disk writes!
      const lateDecision = await bus.runPreExecute(
        { agent: childAgent, name: 'apply_patch' },
        async () => {
          diskWrites += 1;
          await writeFile(fileTarget, 'late-test-only', 'utf8');
          return { kind: 'allow' };
        },
      );
      assert.equal(lateDecision.kind, 'deny', `C02 (${mode}): old-round late tool must be denied`);
      assert.equal(lateDecision.info?.code, 'TASK_STOPPING');
      assert.equal(diskWrites, 0, `C02 (${mode}): old-round tool callback must never execute`);
      assert.equal(await readFile(fileTarget, 'utf8'), 'original\n');

      // A NEW task's unrelated agent on the same bus MUST NOT be blocked by the old-round fence!
      const newTaskAgent = {
        id: 'session-new-task',
        session: { id: 'session-new-task' },
      };
      let newTaskRan = false;
      const newTaskDecision = await bus.runPreExecute(
        { agent: newTaskAgent, name: 'apply_patch' },
        async () => {
          newTaskRan = true;
          return { kind: 'allow' };
        },
      );
      assert.equal(newTaskDecision.kind, 'allow', `C02 (${mode}): new task must not be blocked by old-round stop fence`);
      assert.equal(newTaskRan, true);

      // Re-quiesce and verify subsequent recheckNativeStop() re-confirms and disposes the fence cleanly (no infinite leak).
      controllerRunning = false;
      autoResumeQueue = [];
      const finalRun = await runPromise;
      const reConfirmed = await finalRun.recheckNativeStop();
      assert.equal(reConfirmed.confirmed, true, `C02 (${mode}): recheck confirms cleanly once resurgence ends`);
    } finally {
      releaseFlush?.();
      await cleanup(dir);
    }
  };

  await runScenario('controller-during-flush');
  await runScenario('queue-during-flush');
  await runScenario('resurgent-after-confirm');
});

// ============================================================================
// C03 (P1): Unified external lifecycle facts across view(), observeTask(),
// reconcileSubmission(), and history during Stage 3 persistence failure & recovery
// ============================================================================

test('C03: Stage 3 history.save failure keeps get(), observeTask(), reconcileSubmission(), and history consistent on cleanupSettled & recoveryAction', async () => {
  let failPostReleaseSave = true;
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    maxParallelism: 2,
    executionControl: true,
    async onFollowup({ cwd, emit }) {
      await writeFile(join(cwd, 'c03-out.js'), 'export const c03 = 1;\n', 'utf8');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });
  try {
    const origSave = h.history.save.bind(h.history);
    h.history.save = async (view, ...rest) => {
      if (failPostReleaseSave && view?.cleanupSettled === true && !view?.hostAcceptance) {
        throw new Error('simulated Stage 3 history.save error');
      }
      return await origSave(view, ...rest);
    };

    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'C03 unified projection on Stage 3 persistence failure',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      requestId: 'req-c03-1',
    });
    await h.engine.tasks.get(started.taskId).settled;

    // While Stage 3 persistence has failed, ALL external surfaces MUST agree:
    // cleanupSettled: false, cleanupPersistenceFailed: true, recoveryAction: wait-or-stop-original-task (NOT review-delivery!).
    const diskRow = (await h.history.load()).find((r) => r.taskId === started.taskId);
    const liveView = h.engine.get(started.taskId);
    const observed = await h.engine.observeTask(started.taskId, { connectionId: 'local-mcp', waitMs: 1 });
    const rec = await h.engine.reconcileSubmission('local-mcp', started.taskId);

    assert.equal(diskRow.cleanupSettled, false);
    assert.equal(liveView.cleanupSettled, false);
    assert.equal(liveView.cleanupPersistenceFailed, true);
    assert.equal(liveView.recovery.recoveryAction, 'wait-or-stop-original-task');

    assert.equal(observed.task.cleanupSettled, false, 'C03: observeTask().task must match get() with cleanupSettled: false');
    assert.equal(observed.task.cleanupPersistenceFailed, true, 'C03: observeTask().task must carry cleanupPersistenceFailed: true');
    assert.equal(observed.task.recovery.recoveryAction, 'wait-or-stop-original-task', 'C03: observeTask() must NOT advise review-delivery when Stage 3 persistence failed');
    assert.equal(rec.cleanupSettled, false);

    // Wait/reconnect compactTask projection must ALSO preserve cleanupSettled: false, cleanupPersistenceFailed: true, and wait-or-stop-original-task!
    const { compactTask } = await import('../src/mcp/wait.js');
    const compactWhileFailed = compactTask(observed.task, { terminal: true });
    assert.equal(compactWhileFailed.cleanupSettled, false);
    assert.equal(compactWhileFailed.cleanupPersistenceFailed, true);
    assert.equal(compactWhileFailed.recovery?.recoveryAction, 'wait-or-stop-original-task');

    // Finishing `failed` task must mask BOTH get() and observationSummary() to `running` until finishTask settles!
    const liveTaskObj = h.engine.tasks.get(started.taskId);
    const savedState = liveTaskObj.state;
    const savedFinishing = liveTaskObj.finishing;
    try {
      liveTaskObj.state = 'failed';
      liveTaskObj.finishing = true;
      assert.equal(h.engine.get(started.taskId).state, 'running', 'C03: finishing failed task masks get().state to running');
      assert.equal(h.engine.observationSummary(liveTaskObj, Date.now()).state, 'running', 'C03: finishing failed task masks observationSummary().state to running');
    } finally {
      liveTaskObj.state = savedState;
      liveTaskObj.finishing = savedFinishing;
    }

    // Now disk heals -> reconcileSubmission repairs durable persistence -> ALL surfaces flip to cleanupSettled: true & review-delivery!
    failPostReleaseSave = false;
    const recHealed = await h.engine.reconcileSubmission('local-mcp', started.taskId);
    assert.equal(recHealed.cleanupSettled, true);
    assert.equal(recHealed.nativeStopped, true);

    const liveAfter = h.engine.get(started.taskId);
    const obsAfter = await h.engine.observeTask(started.taskId, { connectionId: 'local-mcp', waitMs: 1 });
    const diskAfter = (await h.history.load()).find((r) => r.taskId === started.taskId);
    assert.equal(diskAfter.cleanupSettled, true);
    assert.equal(liveAfter.cleanupSettled, true);
    assert.notEqual(liveAfter.cleanupPersistenceFailed, true);
    assert.equal(liveAfter.recovery.recoveryAction, 'review-delivery');
    assert.equal(obsAfter.task.cleanupSettled, true);
    assert.notEqual(obsAfter.task.cleanupPersistenceFailed, true);
    assert.equal(obsAfter.task.recovery.recoveryAction, 'review-delivery');
  } finally {
    failPostReleaseSave = false;
    await h.close();
  }
});

// ============================================================================
// W1 Counterexamples (F1, F2, F3, F5): Reproduced before architecture refactor
// ============================================================================

test('F1: shared final quiescence probe re-samples late descendant, root busy, replaced descendant, queue busy, and probe error', async () => {
  const runVariant = async (variant) => {
    const h = await createRealEngineHarness({ isolation: 'shared', executionControl: true });
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    let probeCalls = 0;
    let blockNextProbe = true;
    try {
      const { engine, sessionController: ctrl } = h;
      const registry = engine.deps.agents;
      registry.get = (id) => ctrl.agents.get(id);
      registry.list = () => [...ctrl.agents.values()];
      const origInspect = engine.isNativeSessionQuiescent.bind(engine);
      let inspecting = false;
      engine.isNativeSessionQuiescent = async (id, ...rest) => {
        inspecting = true;
        try { return await origInspect(id, ...rest); } finally { inspecting = false; }
      };
      let rootBusyState = false;
      let queueBusy = false;
      let throwError = false;
      const baseChild = { id: 'child-old', parentSessionId: null, status: 'idle', idle: true };
      ctrl.state = async ({ sessionId }) => {
        if (inspecting && blockNextProbe) {
          probeCalls += 1;
          blockNextProbe = false;
          entered.resolve(sessionId);
          await gate.promise;
          if (throwError) throw new Error('controller state timeout');
          return { running: false, queue: queueBusy ? [{ text: 'queued' }] : [] };
        }
        return { running: rootBusyState, queue: queueBusy ? [{ text: 'queued' }] : [] };
      };
      if (variant === 'replaced-child-same-count') {
        const origInspectWrap = engine.isNativeSessionQuiescent;
        engine.isNativeSessionQuiescent = async (id, ...rest) => {
          if (blockNextProbe && id) {
            baseChild.parentSessionId = id;
            ctrl.agents.set(baseChild.id, baseChild);
          }
          return await origInspectWrap(id, ...rest);
        };
      }

      const started = await engine.start({
        workspacePath: h.repoPath,
        expectedIsolation: 'shared',
        connectionId: 'local-mcp',
        prompt: `F1 shared probe ${variant}`,
        requestId: `f1-${variant}`,
      });
      const done = engine.tasks.get(started.taskId).settled;
      const sessionId = await Promise.race([entered.promise, done.then(() => null)]);
      assert.ok(sessionId, `F1 (${variant}): must enter final quiescence probe`);

      let lateChild = null;
      if (variant === 'late-child') {
        lateChild = { id: 'late-child', parentSessionId: sessionId, status: 'running', idle: false };
        ctrl.agents.set(lateChild.id, lateChild);
      } else if (variant === 'root-local-busy') {
        const root = ctrl.agents.get(sessionId);
        assert.ok(root);
        root.status = 'running';
        root.idle = false;
        rootBusyState = true;
      } else if (variant === 'replaced-child-same-count') {
        // Replace with a brand new IDLE child keeping total count identical (1 -> 1).
        ctrl.agents.delete(baseChild.id);
        lateChild = { id: 'child-new-idle', parentSessionId: sessionId, status: 'idle', idle: true };
        ctrl.agents.set(lateChild.id, lateChild);
      } else if (variant === 'queue-busy') {
        queueBusy = true;
      } else if (variant === 'probe-error') {
        throwError = true;
      }

      assert.equal(engine.locks.isLocked(h.repoPath), true, `F1 (${variant}): lock must be held before probe returns`);
      gate.resolve();
      await done;

      const live = engine.get(started.taskId);
      const row = (await h.history.load()).find((r) => r.taskId === started.taskId);
      assert.equal(engine.locks.isLocked(h.repoPath), true, `F1 (${variant}): source repo lock MUST remain held when activity appeared during probe`);
      assert.equal(live.nativeStopped, false, `F1 (${variant}): live nativeStopped must be false`);
      assert.equal(live.cleanupSettled, false, `F1 (${variant}): live cleanupSettled must be false`);
      assert.equal(row?.nativeStopped, false, `F1 (${variant}): persisted nativeStopped must be false`);
      assert.equal(row?.cleanupSettled, false, `F1 (${variant}): persisted cleanupSettled must be false`);

      // Another shared task on the SAME repo MUST be rejected while lock is held.
      await assert.rejects(
        () => engine.start({
          workspacePath: h.repoPath,
          expectedIsolation: 'shared',
          connectionId: 'local-mcp',
          prompt: `F1 concurrent same repo ${variant}`,
          requestId: `f1-dup-${variant}`,
        }),
        (err) => err?.code === JOB_CODES.busy || err?.code === NATIVE_RESUME_CODES.sessionActive,
        `F1 (${variant}): same-repo shared task must be rejected while lock held`,
      );

      // Now quiesce the injected activity and reconcile -> releases cleanly once.
      if (lateChild) {
        lateChild.status = 'idle';
        lateChild.idle = true;
      }
      if (variant === 'root-local-busy') {
        const root = ctrl.agents.get(sessionId);
        root.status = 'idle';
        root.idle = true;
        rootBusyState = false;
      }
      queueBusy = false;
      throwError = false;

      const rec = await engine.reconcileSubmission('local-mcp', started.taskId);
      assert.equal(rec.nativeStopped, true, `F1 (${variant}): reconcile confirms nativeStopped after quiescence`);
      assert.equal(rec.cleanupSettled, true, `F1 (${variant}): reconcile settles cleanup after quiescence`);
      assert.equal(engine.locks.isLocked(h.repoPath), false, `F1 (${variant}): lock released once quiesced`);
      assert.equal(probeCalls >= 1, true);
    } finally {
      gate.resolve();
      await h.close();
    }
  };

  await runVariant('late-child');
  await runVariant('root-local-busy');
  await runVariant('replaced-child-same-count');
  await runVariant('queue-busy');
  await runVariant('probe-error');
});

test('F2: concurrent cancel or reconcile during first terminal history.save cannot hijack settlement, double-save, or unlock early', async () => {
  for (const isolation of ['shared', 'isolated']) {
    for (const action of ['cancel', 'reconcile']) {
      const h = await createRealEngineHarness({ isolation, executionControl: true });
      const first = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const second = Promise.withResolvers();
      try {
        const origSave = h.history.save.bind(h.history);
        let terminalWrites = 0;
        h.history.save = async (v, ...args) => {
          if (v?.state === 'awaiting-host-review') {
            terminalWrites += 1;
            if (terminalWrites === 1) first.resolve();
            if (terminalWrites === 2) second.resolve();
            await gate.promise;
          }
          return origSave(v, ...args);
        };

        const { taskId } = await h.engine.start({
          workspacePath: h.repoPath,
          expectedIsolation: isolation,
          connectionId: 'local-mcp',
          requestId: `f2-${isolation}-${action}`,
          prompt: `F2 terminal concurrency ${isolation} ${action}`,
        });
        const task = h.engine.tasks.get(taskId);
        await first.promise;

        let settledFired = false;
        task.settled.then(() => { settledFired = true; });

        const concurrent = action === 'cancel'
          ? h.engine.cancel(taskId)
          : h.engine.reconcileSubmission('local-mcp', taskId);

        let timer;
        await Promise.race([
          second.promise,
          concurrent,
          new Promise((r) => { timer = setTimeout(r, 250); }),
        ]);
        clearTimeout(timer);

        // Critical mid-flight invariants while first terminal history.save is still pending:
        assert.equal(terminalWrites, 1, `F2 (${isolation}/${action}): MUST NOT start a second terminal save while first is pending`);
        assert.equal(settledFired, false, `F2 (${isolation}/${action}): task.settled MUST NOT resolve before first terminal persistence completes`);
        assert.equal(
          h.engine.locks.isLocked(task.executionPath),
          true,
          `F2 (${isolation}/${action}): workspace lock MUST remain held while first terminal save is pending`,
        );

        // Release first terminal save and let everything converge cleanly.
        gate.resolve();
        const [concRes] = await Promise.all([concurrent, task.settled]);
        if (action === 'reconcile') {
          // Never report running + cleanupSettled=true
          assert.notEqual(
            concRes?.state === 'running' && concRes?.cleanupSettled === true,
            true,
            `F2 (${isolation}/reconcile): must never return running with cleanupSettled=true`,
          );
        }
        const finalView = h.engine.get(taskId);
        assert.equal(finalView.state, 'awaiting-host-review');
        assert.equal(finalView.cleanupSettled, true);
        assert.equal(h.engine.locks.isLocked(task.executionPath), false);
      } finally {
        gate.resolve();
        await h.close();
      }
    }
  }

  // F2 extra (§4.3 step ④): Stage 1 pre-release history.save rejection keeps workspace lock held
  // until persistence recovers, and simultaneous cancel + reconcile during recovery do not double-release.
  {
    let failStage1 = true;
    const h = await createRealEngineHarness({ isolation: 'shared', executionControl: true });
    try {
      const origSave = h.history.save.bind(h.history);
      h.history.save = async (v, ...args) => {
        if (failStage1 && v?.state === 'awaiting-host-review') {
          throw new Error('simulated Stage 1 EIO');
        }
        return origSave(v, ...args);
      };
      const { taskId } = await h.engine.start({
        workspacePath: h.repoPath,
        expectedIsolation: 'shared',
        connectionId: 'local-mcp',
        requestId: 'f2-stage1-reject',
        prompt: 'F2 Stage 1 persistence rejection',
      });
      const task = h.engine.tasks.get(taskId);
      await task.settled;
      const midView = h.engine.get(taskId);
      assert.equal(midView.cleanupSettled, false, 'F2 Stage 1 reject: cleanupSettled must remain false');
      assert.equal(midView.cleanupPersistenceFailed, true, 'F2 Stage 1 reject: cleanupPersistenceFailed must be true');
      assert.equal(h.engine.locks.isLocked(h.repoPath), true, 'F2 Stage 1 reject: workspace lock MUST stay held');

      failStage1 = false;
      const [cancelRes, recRes] = await Promise.all([
        h.engine.cancel(taskId),
        h.engine.reconcileSubmission('local-mcp', taskId),
      ]);
      assert.equal(cancelRes.cleanupSettled, true);
      assert.equal(recRes.cleanupSettled, true);
      assert.equal(h.engine.locks.isLocked(h.repoPath), false, 'F2 Stage 1 reject: lock released once persistence heals');
    } finally {
      failStage1 = false;
      await h.close();
    }
  }
});

test('F3: recheckNativeStop re-arms write guard BEFORE async probe so late old-run tools cannot write during recheck', async () => {
  const dir = await makeTempDir('tb-test17-f3-recheck-');
  const fileTarget = join(dir, 'target.txt');
  await writeFile(fileTarget, 'original\n', 'utf8');
  const probeEntered = Promise.withResolvers();
  const probeGate = Promise.withResolvers();
  try {
    const bus = makeEventBus();
    const services = makePolicyServices(bus, dir);
    const childBus = makeEventBus();
    let diskWrites = 0;

    const childAgent = {
      id: 'session-child-f3',
      status: 'idle',
      idle: true,
      session: { id: 'session-child-f3', header: { parentSession: 'session-root-f3' }, append() {} },
      ctx: childBus,
      inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
      cancels: [],
      cancel(cause) { this.cancels.push(cause); },
      whenIdle: async () => {},
    };

    const rootAgent = {
      id: 'session-root-f3',
      status: 'idle',
      idle: true,
      session: { id: 'session-root-f3', header: { cwd: dir }, append() {} },
      ctx: bus,
      inbox: { nextTurn: [], nextStep: [], clear() { this.nextTurn.length = 0; this.nextStep.length = 0; } },
      cancels: [],
      cancel(cause) { this.cancels.push(cause); },
      whenIdle: async () => {},
      followup() {
        bus.emit('agent/created', { agent: childAgent });
        bus.emit('session/event', rootAgent.session, {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'done' }] } },
        });
        bus.emit('session/event', rootAgent.session, { type: 'turn/end', data: { reason: { kind: 'stop' } } });
      },
    };

    const liveAgents = [rootAgent, childAgent];
    let phase = 'initial';
    const deps = {
      agents: {
        list: () => liveAgents,
        get: (id) => liveAgents.find((a) => a.id === id),
        isOwnedBy: (cid, owner) => cid === childAgent.id && owner === rootAgent,
      },
      sessionController: {
        async state() {
          if (phase === 'resurge-gated') {
            probeEntered.resolve();
            await probeGate.promise;
            return { running: true, queue: [] };
          }
          return { running: false, queue: [] };
        },
      },
      agentPresets: { async mount() { return { id: 'default' }; } },
      sessions: { async flush() {} },
      policyServices: () => services,
      logger: { warn() {} },
    };

    const result = await driveAgent(deps, {
      prompt: 'F3 recheck window guard',
      cwd: dir,
      sourcePath: dir,
      selection: {},
      placement: { kind: 'new', agent: rootAgent, sessionId: rootAgent.session.id },
      delegated: true,
      sandboxMode: 'danger-full-access',
      placementMode: 'isolated',
      agentTeams: true,
      confirmNativeStop: true,
      stopConfirmTimeoutMs: 120,
    });
    assert.equal(result.nativeStopped, true);

    // Trigger a second recheck whose async controller probe will pause and return running=true.
    phase = 'resurge-gated';
    const recheckPromise = result.recheckNativeStop();
    await probeEntered.promise;

    // Deliver late old-run child tool DURING the in-flight async recheck!
    const duringRecheck = await bus.runPreExecute(
      { agent: childAgent, name: 'apply_patch' },
      async () => {
        diskWrites += 1;
        await writeFile(fileTarget, 'corrupted-during-recheck\n', 'utf8');
        return { kind: 'allow' };
      },
    );
    assert.equal(duringRecheck.kind, 'deny', 'F3: guard MUST be armed BEFORE async recheck probe awaits');
    assert.equal(diskWrites, 0, 'F3: old run must perform zero disk writes during async recheck');

    // A brand-new unrelated agent on the SAME bus must still be allowed!
    const freshAgent = {
      id: 'session-new-task-f3',
      status: 'running',
      idle: false,
      session: { id: 'session-new-task-f3', header: { cwd: dir }, append() {} },
    };
    const newTaskDuringRecheck = await bus.runPreExecute(
      { agent: freshAgent, name: 'apply_patch' },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(newTaskDuringRecheck.kind, 'allow', 'F3: unrelated new task on same bus must stay allowed');

    probeGate.resolve();
    const afterRecheck = await recheckPromise;
    assert.equal(afterRecheck.confirmed, false, 'F3: recheck must report unconfirmed when controller is running');

    // Still denied AFTER unconfirmed recheck.
    const postDecision = await bus.runPreExecute(
      { agent: childAgent, name: 'apply_patch' },
      async () => {
        diskWrites += 1;
        await writeFile(fileTarget, 'corrupted-after-recheck\n', 'utf8');
        return { kind: 'allow' };
      },
    );
    assert.equal(postDecision.kind, 'deny', 'F3: guard must remain armed after unconfirmed recheck');
    assert.equal(diskWrites, 0);
    assert.equal(await readFile(fileTarget, 'utf8'), 'original\n');

    // Quiesce again and re-confirm -> listeners return cleanly to 0.
    phase = 'idle-again';
    const reConfirmed = await result.recheckNativeStop();
    assert.equal(reConfirmed.confirmed, true);
  } finally {
    probeGate.resolve();
    await cleanup(dir);
  }
});

test('F5: Stage 3 history.save failure reports consistent nativeStopped=true and cleanupSettled=false across ALL surfaces including reconcileSubmission and executionControl receipt', async () => {
  let failPostReleaseSave = true;
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    maxParallelism: 2,
    executionControl: true,
    async onFollowup({ cwd, emit }) {
      await writeFile(join(cwd, 'f5-out.js'), 'export const f5 = 1;\n', 'utf8');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });
  try {
    const origSave = h.history.save.bind(h.history);
    h.history.save = async (view, ...rest) => {
      if (failPostReleaseSave && view?.cleanupSettled === true && !view?.hostAcceptance) {
        throw new Error('simulated F5 Stage 3 history.save error');
      }
      return await origSave(view, ...rest);
    };

    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'F5 unified nativeStopped vs cleanupSettled facts',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      requestId: 'req-f5-1',
    });
    await h.engine.tasks.get(started.taskId).settled;

    const liveView = h.engine.get(started.taskId);
    const observed = await h.engine.observeTask(started.taskId, { connectionId: 'local-mcp', waitMs: 1 });
    const rec = await h.engine.reconcileSubmission('local-mcp', started.taskId);
    const receipt = await h.engine.executionControl.read(
      (state) => Object.values(state.requests).find((entry) => entry?.taskId === started.taskId)?.receipt ?? null,
    );
    const diskRow = (await h.history.load()).find((r) => r.taskId === started.taskId);

    // Every live reader at the same point in time MUST agree on nativeStopped=true AND cleanupSettled=false!
    assert.equal(liveView.nativeStopped, true, 'F5: get().nativeStopped must be true');
    assert.equal(observed.task.nativeStopped, true, 'F5: observeTask().task.nativeStopped must be true');
    assert.equal(rec.nativeStopped, true, 'F5: reconcileSubmission().nativeStopped must be true (not conflated with persistence failure)');
    assert.equal(receipt?.nativeStopped, true, 'F5: executionControl receipt.nativeStopped must be true');

    assert.equal(liveView.cleanupSettled, false, 'F5: get().cleanupSettled must be false');
    assert.equal(observed.task.cleanupSettled, false, 'F5: observeTask().task.cleanupSettled must be false');
    assert.equal(rec.cleanupSettled, false, 'F5: reconcileSubmission().cleanupSettled must be false');
    assert.equal(receipt?.cleanupSettled, false, 'F5: executionControl receipt.cleanupSettled must be false');
    assert.equal(diskRow?.nativeStopped, true, 'F5: previous persisted disk row nativeStopped is true');
    assert.equal(diskRow?.cleanupSettled, false, 'F5: previous persisted disk row cleanupSettled is false');

    // Host acceptance MUST still be blocked while Stage 3 persistence has failed!
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: started.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'should be blocked while cleanupSettled is false',
        candidate: liveView.diff?.candidate?.digest,
      }),
      (err) => err?.code === JOB_CODES.reviewNotPersisted || err?.code === JOB_CODES.nativeNotStopped,
      'F5: host review must stay blocked while persistence failed',
    );

    // Heal disk -> reconcile repairs persistence -> all surfaces become cleanupSettled=true & review-delivery.
    failPostReleaseSave = false;
    const healed = await h.engine.reconcileSubmission('local-mcp', started.taskId);
    assert.equal(healed.nativeStopped, true);
    assert.equal(healed.cleanupSettled, true);
    const healedReceipt = await h.engine.executionControl.read(
      (state) => Object.values(state.requests).find((entry) => entry?.taskId === started.taskId)?.receipt ?? null,
    );
    assert.equal(healedReceipt?.nativeStopped, true);
    assert.equal(healedReceipt?.cleanupSettled, true);
    assert.equal(h.engine.get(started.taskId).recovery.recoveryAction, 'review-delivery');
  } finally {
    failPostReleaseSave = false;
    await h.close();
  }
});
