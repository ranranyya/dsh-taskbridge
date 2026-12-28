// Regression suite for P2-01 (native Workspace snapshot parsing & ownership proof),
// P2-02 (honest archive receipts & retryability), and P2-03 (archived continuation
// refusal & `blocked` turn ending classification).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  normalizeHostWorkspaceSnapshot,
  readHostWorkspaceSnapshot,
} from '../src/runtime/workspace-snapshot.js';
import {
  SessionStore,
  SESSION_CODES,
  rememberSession,
} from '../src/runtime/session-placement.js';
import {
  CLEANUP_CODES,
  runCleanup,
} from '../src/jobs/record-cleanup.js';
import { HistoryStore } from '../src/jobs/history.js';
import { JobEngine, JOB_CODES, TASK_STATES } from '../src/jobs/engine.js';
import { SettingsService } from '../src/config/settings.js';
import { WorkspaceLocks } from '../src/workspace/locks.js';
import { describeCleanupOutcome } from '../src/client/api.js';
import {
  fakeRoutes,
  fakeWorkspaceController,
  fakeSessionController,
  fakeAgents,
  fakeLlm,
  llmTable,
  nativePolicyServices,
  validSettings,
} from './helpers/fakes.js';

function makeHistoryRow(taskId, { executionPath, workspaceId, sessionId, continueFromTaskId = null }) {
  return {
    taskId,
    connectionId: 'local-mcp',
    state: TASK_STATES.awaitingHostReview,
    sourcePath: executionPath,
    executionWorkspacePath: executionPath,
    isolation: 'shared',
    createdAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    ...(continueFromTaskId ? { continueFromTaskId } : {}),
    execution: {
      outcome: 'completed',
      sessionId,
      conversation: {
        kind: continueFromTaskId ? 'continuation' : 'new',
        workspaceId,
        workspacePath: executionPath,
        sessionId,
      },
    },
    conversation: {
      kind: continueFromTaskId ? 'continuation' : 'new',
      workspaceId,
      workspacePath: executionPath,
      sessionId,
    },
  };
}

// ---------------------------------------------------------------------------
// P2-01 (T12): Native baseline/replace frame parsing, ownership, concurrency
// ---------------------------------------------------------------------------

test('P2-01: normalizeHostWorkspaceSnapshot unwraps baseline/replace value, retains legacy direct shape, and rejects incremental/malformed frames', () => {
  const baseline = normalizeHostWorkspaceSnapshot({
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'ws-1', title: 'TaskBridge · demo', sessionIds: ['s1'] }],
      archivedSessionIds: ['s1'],
      pinnedSessionIds: [],
    },
  });
  assert.ok(baseline);
  assert.equal(baseline.items.length, 1);
  assert.deepEqual(baseline.items[0].sessionIds, ['s1']);
  assert.equal(baseline.archivedSessionIds.has('s1'), true);

  const replace = normalizeHostWorkspaceSnapshot({
    type: 'replace',
    value: {
      items: [{ workspaceId: 'ws-2', title: 'TaskBridge · demo2', sessionIds: [] }],
      archivedSessionIds: [],
    },
  });
  assert.ok(replace);
  assert.equal(replace.items[0].workspaceId, 'ws-2');

  // Legacy direct snapshot compatibility
  const legacy = normalizeHostWorkspaceSnapshot({
    type: 'baseline',
    workspaces: [{ workspaceId: 'ws-legacy', title: 'TaskBridge · legacy', sessionIds: ['s-old'] }],
    archivedSessionIds: ['s-old'],
  });
  assert.ok(legacy);
  assert.equal(legacy.items[0].workspaceId, 'ws-legacy');

  // Incremental frames must return null (fail closed)
  for (const frame of [
    { type: 'upsert', workspace: { workspaceId: 'ws-1', title: 'TaskBridge · demo', sessionIds: [] } },
    { type: 'remove', workspaceId: 'ws-1' },
    { type: 'order', workspaceIds: ['ws-1'] },
    { type: 'archived', archivedSessionIds: ['s1'] },
    { type: 'pinned', pinnedSessionIds: [] },
  ]) {
    assert.equal(normalizeHostWorkspaceSnapshot(frame), null, `incremental frame ${frame.type} must not be accepted`);
  }

  // Missing archivedSessionIds on object snapshot fails closed
  assert.equal(normalizeHostWorkspaceSnapshot({
    type: 'baseline',
    value: { items: [{ workspaceId: 'ws-1', title: 'TaskBridge · demo', sessionIds: [] }] },
  }), null);

  // Invalid sessionIds member becomes null (unverified), NEVER []
  const badMember = normalizeHostWorkspaceSnapshot({
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'ws-bad', title: 'TaskBridge · bad', sessionIds: ['s1', 42] }],
      archivedSessionIds: ['s1'],
    },
  });
  assert.ok(badMember);
  assert.equal(badMember.items[0].sessionIds, null);
});

test('P2-01: follow timeout fails closed and pre-delete concurrent new session prevents workspace unregistration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-p201-'));
  try {
    const sessions = new SessionStore(dir);
    await sessions.rememberOwnedWorkspaces(['ws-race']);

    // Timeout on hanging follow() returns null and aborts stream
    let aborted = 0;
    const hanging = {
      async *follow(signal) {
        signal?.addEventListener?.('abort', () => { aborted += 1; });
        await new Promise((resolve) => { signal?.addEventListener?.('abort', resolve); });
      },
    };
    const timedOut = await readHostWorkspaceSnapshot({ workspaces: hanging }, { timeoutMs: 40 });
    assert.equal(timedOut, null);
    assert.equal(aborted, 1);

    // Pre-existing user workspace (workspaceCreated: false) with spoofed prefix is never owned
    await rememberSession(
      sessions,
      { workspaceId: 'ws-user-preexisting', workspaceCreated: false, sessionId: 's-user-1' },
      { taskId: 'task-preexisting', sourcePath: dir, executionPath: dir, isolation: 'shared' },
    );
    const owned = await sessions.listOwnedWorkspaceIds();
    assert.equal(owned.includes('ws-user-preexisting'), false);
    await sessions.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S3: Coupled native session archiving / workspace deletion is retired
// ---------------------------------------------------------------------------

test('S3: runCleanup never invokes native session archive or workspace delete and refuses coupled flags', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-s3-nocouple-'));
  try {
    const repo = join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    const history = new HistoryStore(dir);
    const sessions = new SessionStore(dir);
    const row = makeHistoryRow('t-s3-only', { executionPath: repo, workspaceId: 'ws-1', sessionId: 'sess-1' });
    await history.save({ ...row, nativeStopped: true, cleanupSettled: true });
    await history.flush();
    await sessions.put({ taskId: 't-s3-only', sourcePath: repo, executionPath: repo, workspaceId: 'ws-1', sessionId: 'sess-1', isolation: 'shared' });
    let archiveCalls = 0;
    let deleteCalls = 0;
    const deps = {
      dataDir: dir,
      history,
      sessionStore: sessions,
      engine: { list: () => [] },
      workspaces: {
        async archiveSession() { archiveCalls += 1; },
        async delete() { deleteCalls += 1; },
      },
    };
    await assert.rejects(
      () => runCleanup(deps, {
        confirm: true,
        chains: [{ chainId: 't-s3-only', taskIds: ['t-s3-only'] }],
        archiveSessions: true,
      }),
      (err) => err.code === CLEANUP_CODES.retiredOption && err.details?.retired === true && err.details?.deleted === 0,
    );
    assert.equal(archiveCalls, 0);
    assert.equal(deleteCalls, 0);
    const res = await runCleanup(deps, {
      confirm: true,
      chains: [{ chainId: 't-s3-only', taskIds: ['t-s3-only'] }],
    });
    assert.equal(res.deletedTaskIds.length, 1);
    assert.equal(archiveCalls, 0, 'pure record cleanup must never archive native sessions');
    assert.equal(deleteCalls, 0, 'pure record cleanup must never delete native workspaces');
    assert.equal((await sessions.list()).length, 1, 'session mapping stays intact for native DSH management');
    assert.match(describeCleanupOutcome(res), /1 条/);
    await sessions.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P2-03 (T16): Archived continuation refusal & mid-run `blocked` turn ending
// ---------------------------------------------------------------------------

function blockedTestGit() {
  const head = 'a'.repeat(40);
  return async (cwd, args) => {
    const key = args.join(' ');
    if (key === '--version') return { stdout: 'git version 2.0.0\n', code: 0 };
    if (key === 'rev-parse --is-inside-work-tree') return { stdout: 'true\n', code: 0 };
    if (key === 'rev-parse --show-toplevel') return { stdout: `${cwd}\n`, code: 0 };
    if (key === 'rev-parse --verify HEAD') return { stdout: `${head}\n`, code: 0 };
    return { stdout: '', code: 0 };
  };
}

async function createBlockedHarness(dir, { archivedSessionIds, turnEndEvent }) {
  const repoDir = join(dir, 'repo');
  await mkdir(repoDir, { recursive: true });
  const repo = await realpath(repoDir);
  const dataDir = join(dir, 'data');
  const settings = new SettingsService(dataDir);
  await settings.replace(validSettings());
  const history = new HistoryStore(dataDir);
  const sessionStore = new SessionStore(dataDir);
  const defaultPolicyServices = await nativePolicyServices();
  const workspacesBase = fakeWorkspaceController();
  const workspaces = {
    workspaces: workspacesBase.workspaces,
    create: workspacesBase.create,
    rename: workspacesBase.rename,
    async *follow() {
      yield {
        type: 'baseline',
        value: {
          items: [...workspacesBase.workspaces.values()].map((w) => ({
            workspaceId: w.workspaceId,
            title: w.title,
            path: w.path,
            sessionIds: [...(w.sessionIds ?? [])],
          })),
          archivedSessionIds: [...archivedSessionIds],
          pinnedSessionIds: [],
        },
      };
    },
  };

  let followupCount = 0;
  let resolveAgentCalls = 0;
  const sessionControllerBase = fakeSessionController({ workspaces: workspacesBase });
  const wrappedAgents = new WeakSet();
  const sessionController = {
    create: sessionControllerBase.create,
    async resolveAgent(sessionId) {
      resolveAgentCalls += 1;
      const res = await sessionControllerBase.resolveAgent(sessionId);
      if (res?.agent && !wrappedAgents.has(res.agent)) {
        wrappedAgents.add(res.agent);
        const agent = res.agent;
        // Expose tools.register so delivery-report gate is armed, verifying blocked turns skip it!
        agent.ctx.tools = {
          register() { return () => {}; },
        };
        agent.followup = (message) => {
          agent.followups.push(message);
          followupCount += 1;
          const ev = typeof turnEndEvent === 'function' ? turnEndEvent(followupCount, agent) : turnEndEvent;
          const emit = (event) => {
            for (const entry of agent.listeners) {
              if (entry.event === 'session/event') entry.listener({ id: agent.session.id }, event);
            }
          };
          if (ev.emitText) {
            emit({ type: 'assistant/message', data: { message: { id: `m-${followupCount}`, content: [{ type: 'text', text: ev.emitText }] } } });
          }
          emit({ type: 'turn/end', data: { reason: ev.reason } });
        };
      }
      return res;
    },
  };

  const engine = new JobEngine({
    settings,
    history,
    sessionStore,
    workspaces,
    sessionController,
    agents: fakeAgents(),
    agentPresets: {
      async mount(ctx, id) {
        ctx.tools.schemas = () => [];
        return { id: id ?? 'default-preset' };
      },
    },
    sessions: { async flush() {} },
    policyServices: () => defaultPolicyServices,
    locks: new WorkspaceLocks(),
    runGit: blockedTestGit(),
    ensureRoutes: fakeRoutes,
    llm: fakeLlm({ providers: { 'relay-native': llmTable().relay } }),
    delegationEnabled: true,
    logger: { info() {}, warn() {} },
  });
  return {
    repo,
    engine,
    sessionStore,
    archivedSessionIds,
    getFollowupCount: () => followupCount,
    getResolveAgentCalls: () => resolveAgentCalls,
  };
}

async function settle(engine, taskId, attempts = 200) {
  for (let i = 0; i < attempts; i += 1) {
    const task = engine.get(taskId);
    if (task && task.state !== TASK_STATES.running && task.state !== TASK_STATES.pending) return task;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return engine.get(taskId);
}

test('P2-03 (T16): continuing an archived session fails before resolveAgent and succeeds after unarchiving', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-p203-arch-'));
  try {
    const archived = new Set();
    const h = await createBlockedHarness(dir, {
      archivedSessionIds: archived,
      turnEndEvent: { emitText: 'done', reason: { kind: 'completed' } },
    });

    // Round 1 completes normally
    const t1 = await h.engine.start({
      connectionId: 'local-mcp',
      workspacePath: h.repo,
      prompt: 'initial work',
    });
    const r1 = await settle(h.engine, t1.taskId);
    assert.equal(r1.state, TASK_STATES.awaitingHostReview);
    const sid = r1.conversation.sessionId;

    // Archive the session in DSH Desktop
    archived.add(sid);
    const resolvesBefore = h.getResolveAgentCalls();

    // Round 2 continuation MUST refuse before waking/resolving the archived session
    const t2 = await h.engine.start({
      connectionId: 'local-mcp',
      workspacePath: h.repo,
      continueFromTaskId: t1.taskId,
      prompt: 'follow up while archived',
    });
    const r2 = await settle(h.engine, t2.taskId);
    assert.equal(r2.state, TASK_STATES.failed);
    assert.equal(r2.error.code, JOB_CODES.continuationRefused);
    assert.equal(r2.error.details.session, SESSION_CODES.continuationArchived);
    assert.equal(r2.error.details.archived, true);
    assert.equal(r2.error.details.recoveryAction, 'unarchive-original-session-in-dsh');
    assert.equal(h.getResolveAgentCalls(), resolvesBefore, 'archived continuation must not call resolveAgent');
    assert.equal(archived.has(sid), true, 'must never unarchive automatically');

    // Operator unarchives the original session in DSH Desktop -> Round 3 succeeds on the SAME session
    archived.delete(sid);
    const t3 = await h.engine.start({
      connectionId: 'local-mcp',
      workspacePath: h.repo,
      continueFromTaskId: t1.taskId,
      prompt: 'follow up after unarchive',
    });
    const r3 = await settle(h.engine, t3.taskId);
    assert.equal(r3.state, TASK_STATES.awaitingHostReview);
    assert.equal(r3.conversation.sessionId, sid);
    assert.equal(r3.conversation.kind, 'continuation');

    await h.engine.dispose();
    await h.sessionStore.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P2-03 (T16): mid-run blocked turn ending fails with JOB_SESSION_BLOCKED without delivery follow-up and distinguishes archived vs generic gate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-p203-blocked-'));
  try {
    // Case A: Archived mid-run (snapshot shows session archived after blocked turn)
    const archivedA = new Set();
    const hA = await createBlockedHarness(dir, {
      archivedSessionIds: archivedA,
      turnEndEvent: (_count, agent) => {
        archivedA.add(agent.id ?? agent.session?.header?.id);
        return { emitText: 'partial text before block', reason: { kind: 'blocked' } };
      },
    });
    const tA = await hA.engine.start({
      connectionId: 'local-mcp',
      workspacePath: hA.repo,
      prompt: 'run that gets archived mid-turn',
    });
    const rA = await settle(hA.engine, tA.taskId);
    assert.equal(rA.state, TASK_STATES.failed);
    assert.equal(rA.error.code, JOB_CODES.sessionBlocked);
    assert.equal(rA.error.details.archived, true);
    assert.equal(rA.error.details.recoveryAction, 'unarchive-original-session-in-dsh');
    assert.match(rA.error.message, /unarchive/i);
    assert.equal(hA.getFollowupCount(), 1, 'blocked turn must not trigger delivery-report follow-up');
    await hA.engine.dispose();
    await hA.sessionStore.dispose();

    // Case B: Generic blocked gate (NOT archived) must NOT tell user to unarchive
    const dirB = await mkdtemp(join(tmpdir(), 'tb-p203-generic-'));
    try {
      const hB = await createBlockedHarness(dirB, {
        archivedSessionIds: new Set(),
        turnEndEvent: { reason: { kind: 'blocked', message: 'custom pre-step gate' } },
      });
      const tB = await hB.engine.start({
        connectionId: 'local-mcp',
        workspacePath: hB.repo,
        prompt: 'run blocked by generic gate',
      });
      const rB = await settle(hB.engine, tB.taskId);
      assert.equal(rB.state, TASK_STATES.failed);
      assert.equal(rB.error.code, JOB_CODES.sessionBlocked);
      assert.equal(rB.error.details.archived, false);
      assert.equal(rB.error.details.recoveryAction, 'inspect-dsh-session-gate');
      assert.doesNotMatch(rB.error.message, /unarchive/i);
      assert.match(rB.error.message, /custom pre-step gate/i);
      assert.equal(hB.getFollowupCount(), 1);
      await hB.engine.dispose();
      await hB.sessionStore.dispose();
    } finally {
      await rm(dirB, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P2-1 regression: policyErrorCode (AUTO_REVIEW_FAILED) takes precedence over turnEnd.reason === blocked', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-p2-policy-vs-blocked-'));
  try {
    const repo = join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    const dataDir = join(dir, 'data');
    const settings = new SettingsService(dataDir);
    await settings.replace(validSettings({ execution: { sandboxMode: 'danger-full-access' } }));
    const history = new HistoryStore(dataDir);
    const sessionStore = new SessionStore(dataDir);
    const policy = await nativePolicyServices();
    let simulatedTurn;
    const workspaces = fakeWorkspaceController();
    const sessionControllerBase = fakeSessionController({ workspaces });
    const wrappedAgents = new WeakSet();
    const sessionController = {
      create: sessionControllerBase.create,
      async resolveAgent(sessionId) {
        const res = await sessionControllerBase.resolveAgent(sessionId);
        if (res?.agent && !wrappedAgents.has(res.agent)) {
          wrappedAgents.add(res.agent);
          const agent = res.agent;
          agent.session.id = agent.id;
          agent.ctx.on = policy.ctx.on.bind(policy.ctx);
          agent.ctx.tools = { register() { return () => {}; } };
          agent.whenIdle = async () => simulatedTurn;
          agent.followup = (message) => {
            agent.followups.push(message);
            agent.idle = false;
            const emit = (type, data) => policy.ctx.emit('session/event', agent.session, agent.session.append(type, data));
            simulatedTurn = (async () => {
              const turn = 1;
              emit('turn/start', { turn });
              for (const [index, count] of [6, 1, 1].entries()) {
                const step = index + 1;
                emit('step/start', { turn, step });
                for (let i = 0; i < count; i += 1) {
                  const callId = `glob-${step}-${i}`;
                  emit('tool/call', { turn, step, callId, name: 'glob', arguments: '{}' });
                  const decision = await policy.ctx.waterfall('tools/pre-execute', { agent, name: 'glob', callId }, async () => ({
                    kind: 'deny',
                    reason: 'auto-review: reviewer ended with tool-calls',
                    info: { code: 'AUTO_REVIEW_FAILED' },
                  }));
                  assert.equal(decision.kind, 'deny');
                  assert.equal(decision.info.code, 'AUTO_REVIEW_FAILED');
                  emit('tool/result', {
                    turn, step, error: decision.info,
                    message: { role: 'tool', toolCallId: callId, isError: true, content: [{ type: 'text', text: decision.reason }] },
                  });
                }
                emit('step/end', { turn, step });
              }
              emit('turn/end', { turn, reason: { kind: 'blocked' } });
            })().finally(() => {
              agent.idle = true;
            });
          };
        }
        return res;
      },
    };
    const engine = new JobEngine({
      settings,
      history,
      sessionStore,
      workspaces,
      sessionController,
      agents: fakeAgents(),
      agentPresets: {
        async mount(ctx, id) {
          ctx.tools.schemas = () => [];
          return { id: id ?? 'default-preset' };
        },
      },
      sessions: { async flush() {} },
      policyServices: () => policy,
      locks: new WorkspaceLocks(),
      runGit: blockedTestGit(),
      ensureRoutes: fakeRoutes,
      llm: fakeLlm({ providers: { 'relay-native': llmTable().relay } }),
      delegationEnabled: true,
      logger: { info() {}, warn() {} },
    });
    const started = await engine.start({
      connectionId: 'local-mcp',
      workspacePath: repo,
      prompt: 'auto review fails while turnEnd reports blocked',
    });
    const res = await settle(engine, started.taskId);
    await simulatedTurn;
    assert.equal(res.state, TASK_STATES.failed);
    assert.equal(res.error.code, 'AUTO_REVIEW_FAILED');
    assert.notEqual(res.error.code, JOB_CODES.sessionBlocked);
    assert.match(res.error.message, /DSH Auto Review failed/i);
    assert.match(res.error.message, /3 consecutive fully failed steps, 3 steps with failures in total/i);
    assert.equal(res.execution?.nativeReview?.autoReview, true);
    assert.equal(res.execution?.nativeReview?.autoReviewFailed, 8);
    assert.equal(res.execution?.policyFailure?.code, 'AUTO_REVIEW_FAILED');
    assert.equal(res.execution?.policyFailure?.toolName, 'glob');
    assert.notEqual(res.error.details?.recoveryAction, 'inspect-dsh-session-gate');
    await engine.dispose();
    await sessionStore.dispose();
    // Verify persisted history preserves nativeReview.autoReviewFailed and execution.policyFailure.
    const reloadedHistory = new HistoryStore(dataDir);
    const persistedJobs = await reloadedHistory.load();
    const persisted = persistedJobs.find((job) => job.taskId === started.taskId);
    assert.equal(persisted?.execution?.nativeReview?.autoReviewFailed, 8);
    assert.equal(persisted?.execution?.policyFailure?.code, 'AUTO_REVIEW_FAILED');
    assert.equal(persisted?.execution?.policyFailure?.toolName, 'glob');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
