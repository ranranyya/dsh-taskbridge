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
  runCleanup,
  runOrphanCleanup,
  cleanupEmptyDispatchedWorkspaces,
} from '../src/jobs/record-cleanup.js';
import { HistoryStore } from '../src/jobs/history.js';
import { PlanStore } from '../src/jobs/plan-store.js';
import { JobEngine, JOB_CODES, TASK_STATES } from '../src/jobs/engine.js';
import { SettingsService } from '../src/config/settings.js';
import { WorkspaceLocks } from '../src/workspace/locks.js';
import {
  reconcileHostWorkspacesWithCleaned,
  describeCleanupOutcome,
  describeOrphanCleanupOutcome,
} from '../src/client/api.js';
import {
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

    // Concurrent new session added between initial snapshot and pre-delete re-check
    let snapReads = 0;
    const deleted = [];
    const racyWs = {
      async *follow() {
        snapReads += 1;
        yield {
          type: 'baseline',
          value: {
            items: [{
              workspaceId: 'ws-race',
              title: 'TaskBridge · race',
              sessionIds: snapReads === 1 ? ['s-archived'] : ['s-archived', 's-brand-new'],
            }],
            archivedSessionIds: ['s-archived'],
          },
        };
      },
      async delete(req) {
        deleted.push(req?.workspaceId ?? req);
      },
    };
    const out = await cleanupEmptyDispatchedWorkspaces(
      { workspaces: racyWs, sessionStore: sessions },
      { candidateWorkspaceIds: ['ws-race'], archivedSessionIds: ['s-archived'] },
    );
    assert.equal(snapReads, 2, 'must re-read live snapshot right before delete');
    assert.deepEqual(out.removedWorkspaceIds, []);
    assert.deepEqual(deleted, []);

    // Pre-existing user workspace (workspaceCreated: false) with spoofed prefix is never owned or deleted
    await rememberSession(
      sessions,
      { workspaceId: 'ws-user-preexisting', workspaceCreated: false, sessionId: 's-user-1' },
      { taskId: 'task-preexisting', sourcePath: dir, executionPath: dir, isolation: 'shared' },
    );
    const owned = await sessions.listOwnedWorkspaceIds();
    assert.equal(owned.includes('ws-user-preexisting'), false);
    const spoofWs = {
      async list() {
        return {
          items: [{ workspaceId: 'ws-user-preexisting', title: 'TaskBridge · spoofed-user', sessionIds: [] }],
          archivedSessionIds: [],
        };
      },
      async delete(req) {
        deleted.push(`BAD:${req?.workspaceId ?? req}`);
      },
    };
    const spoofOut = await cleanupEmptyDispatchedWorkspaces(
      { workspaces: spoofWs, sessionStore: sessions },
      { candidateWorkspaceIds: ['ws-user-preexisting'], sweepOwnedEmpty: true },
    );
    assert.deepEqual(spoofOut.removedWorkspaceIds, []);
    assert.deepEqual(deleted, []);
    await sessions.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P2-02 (T13 / T14): 5-session partial archive, dedupe, retryability, client sync
// ---------------------------------------------------------------------------

test('P2-02 (T14): 5-session partial archive reports exact receipts, avoids double-call on business refusal, preserves failed mappings, and retries cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-p202-'));
  try {
    const repo = join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    const history = new HistoryStore(dir);
    const plans = new PlanStore(dir);
    const sessions = new SessionStore(dir);

    // 5 sessions across 6 tasks (t1a + t1b share sess-ok-1 to verify deduplication)
    const rows = [
      { taskId: 't1a', workspaceId: 'ws-ok-1', sessionId: 'sess-ok-1' },
      { taskId: 't1b', workspaceId: 'ws-ok-1', sessionId: 'sess-ok-1', continueFromTaskId: 't1a' },
      { taskId: 't2', workspaceId: 'ws-ok-2', sessionId: 'sess-ok-2' },
      { taskId: 't3', workspaceId: 'ws-already', sessionId: 'sess-already' },
      { taskId: 't4', workspaceId: 'ws-busy', sessionId: 'sess-busy' },
      { taskId: 't5', workspaceId: 'ws-err', sessionId: 'sess-err' },
    ];
    for (const r of rows) {
      await history.save(makeHistoryRow(r.taskId, {
        executionPath: repo,
        workspaceId: r.workspaceId,
        sessionId: r.sessionId,
        continueFromTaskId: r.continueFromTaskId ?? null,
      }));
      await sessions.put({
        taskId: r.taskId,
        sourcePath: repo,
        executionPath: repo,
        workspaceId: r.workspaceId,
        workspaceCreated: true,
        sessionId: r.sessionId,
        isolation: 'shared',
      });
    }

    const archivedSet = new Set(['sess-already']);
    const archiveCalls = [];
    const deletedWorkspaces = [];
    let allowBusyAndErr = false;

    const workspaces = {
      async archiveSession(arg) {
        archiveCalls.push(arg);
        assert.equal(typeof arg, 'object', 'server must call archiveSession({ sessionId }) without falling back on business errors');
        assert.equal(arg.stopActivity, undefined, 'must never pass stopActivity: true');
        const sid = arg.sessionId;
        if (sid === 'sess-busy' && !allowBusyAndErr) {
          throw Object.assign(new Error('Session is active'), { code: 'workspace/session-active' });
        }
        if (sid === 'sess-err' && !allowBusyAndErr) {
          throw new Error('temporary rpc timeout');
        }
        archivedSet.add(sid);
        return { archivedSessionIds: [...archivedSet] };
      },
      async *follow() {
        const all = [
          { workspaceId: 'ws-ok-1', title: 'TaskBridge · ok-1', sessionIds: ['sess-ok-1'] },
          { workspaceId: 'ws-ok-2', title: 'TaskBridge · ok-2', sessionIds: ['sess-ok-2'] },
          { workspaceId: 'ws-already', title: 'TaskBridge · already', sessionIds: ['sess-already'] },
          { workspaceId: 'ws-busy', title: 'TaskBridge · busy', sessionIds: ['sess-busy'] },
          { workspaceId: 'ws-err', title: 'TaskBridge · err', sessionIds: ['sess-err'] },
        ];
        yield {
          type: 'baseline',
          value: {
            items: all.filter((w) => !deletedWorkspaces.includes(w.workspaceId)),
            archivedSessionIds: [...archivedSet],
            pinnedSessionIds: [],
          },
        };
      },
      async delete(req) {
        deletedWorkspaces.push(req.workspaceId);
        return { deleted: true };
      },
    };

    const deps = { history, plans, sessionStore: sessions, workspaces, engine: { list: () => [], forgetCleanedRecords: () => {}, reserveCleanupIds: () => () => {} } };

    const first = await runCleanup(deps, {
      confirm: true,
      archiveSessions: true,
      chains: [
        { chainId: 't1a', taskIds: ['t1a', 't1b'] },
        { chainId: 't2', taskIds: ['t2'] },
        { chainId: 't3', taskIds: ['t3'] },
        { chainId: 't4', taskIds: ['t4'] },
        { chainId: 't5', taskIds: ['t5'] },
      ],
    });

    // Exact receipts: 2 newly archived, 1 already-archived, 2 failed
    assert.deepEqual([...first.cleaned.archivedSessionIds].sort(), ['sess-ok-1', 'sess-ok-2']);
    assert.deepEqual(first.cleaned.alreadyArchivedSessionIds, ['sess-already']);
    assert.equal(first.cleaned.failedArchiveSessions.length, 2);
    assert.deepEqual(
      first.cleaned.failedArchiveSessions.map((f) => [f.sessionId, f.reason]).sort(),
      [['sess-busy', 'session-active'], ['sess-err', 'archive-failed']],
    );

    // Deduplicated (sess-ok-1 called once, sess-already not called, sess-busy/sess-err called once each)
    assert.deepEqual(
      archiveCalls.map((c) => c.sessionId).sort(),
      ['sess-busy', 'sess-err', 'sess-ok-1', 'sess-ok-2'],
    );

    // Empty succeeded/already-archived workspaces removed; failed workspaces preserved
    assert.deepEqual([...deletedWorkspaces].sort(), ['ws-already', 'ws-ok-1', 'ws-ok-2']);

    // Failed session mappings are preserved for orphan retry; succeeded/already-archived forgotten
    assert.deepEqual((await sessions.list()).map((r) => r.taskId).sort(), ['t4', 't5']);

    // User-facing summary mentions both archived count and retryable failures
    const desc = describeCleanupOutcome(first);
    assert.match(desc, /归档 2 个派工对话/u);
    assert.match(desc, /1 个派工对话此前已归档/u);
    assert.match(desc, /2 个派工对话暂未归档/u);

    // Client compensation does NOT re-call archiveSession on already-archived or failed sessions,
    // and does NOT re-delete already-removed workspaces.
    let clientArchiveCalls = 0;
    let clientDeleteCalls = 0;
    await reconcileHostWorkspacesWithCleaned({
      async archiveSession() { clientArchiveCalls += 1; },
      async deleteWorkspace() { clientDeleteCalls += 1; },
      list: { getSnapshot: () => ({ phase: 'ready', items: [], archivedSessionIds: [] }) },
    }, first.cleaned);
    assert.equal(clientArchiveCalls, 0);
    assert.equal(clientDeleteCalls, 0);

    // Now sessions become idle -> retry via cleanup-orphans succeeds and cleans remaining workspaces
    allowBusyAndErr = true;
    const retry = await runOrphanCleanup(deps, { confirm: true });
    assert.equal(retry.orphanSessionsForgotten, 2);
    assert.deepEqual([...retry.cleaned.archivedSessionIds].sort(), ['sess-busy', 'sess-err']);
    assert.deepEqual(retry.cleaned.failedArchiveSessions, []);
    assert.deepEqual([...retry.cleaned.removedWorkspaceIds].sort(), ['ws-busy', 'ws-err']);
    assert.deepEqual(await sessions.list(), []);

    // Repeating orphan cleanup is idempotent and reports nothing left
    const again = await runOrphanCleanup(deps, { confirm: true });
    assert.equal(again.orphanSessionsForgotten, 0);
    assert.deepEqual(again.cleaned.archivedSessionIds, []);
    assert.match(describeOrphanCleanupOutcome(again), /未发现已删记录的残留派工对话/u);

    await sessions.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P2-02: session/not-found is reported under missingSessionIds and client reconciliation handles pendingArchiveSessionIds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-p202-missing-'));
  try {
    const repo = join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    const history = new HistoryStore(dir);
    const sessions = new SessionStore(dir);

    await sessions.put({ taskId: 't-gone', sourcePath: repo, executionPath: repo, workspaceId: 'ws-1', sessionId: 'sess-gone', isolation: 'shared' });
    const missingWs = {
      async archiveSession() {
        throw Object.assign(new Error('not found'), { code: 'session/not-found' });
      },
    };
    const res = await runOrphanCleanup(
      { history, sessionStore: sessions, workspaces: missingWs, engine: { list: () => [] } },
      { confirm: true },
    );
    assert.deepEqual(res.cleaned.archivedSessionIds, []);
    assert.deepEqual(res.cleaned.missingSessionIds, ['sess-gone']);
    assert.equal(res.orphanSessionsForgotten, 1);
    assert.deepEqual(await sessions.list(), []);
    assert.match(describeOrphanCleanupOutcome(res), /清理 1 个已不存在的对话映射/u);

    // Client compensation only processes pendingArchiveSessionIds and ownedWorkspaceIds
    const clientCalls = [];
    const clientDeleted = [];
    const pendingCleaned = {
      archivedSessionIds: [],
      alreadyArchivedSessionIds: [],
      missingSessionIds: [],
      pendingArchiveSessionIds: ['sess-pending', 'sess-pre-archived'],
      failedArchiveSessions: [],
      removedWorkspaceIds: [],
      snapshotRead: false,
      ownedWorkspaceIds: ['ws-owned-pending'],
      candidateWorkspaceIds: ['ws-owned-pending', 'ws-not-owned'],
    };
    await reconcileHostWorkspacesWithCleaned({
      async archiveSession(sid) {
        clientCalls.push(sid);
      },
      async deleteWorkspace(wid) {
        clientDeleted.push(wid);
      },
      list: {
        getSnapshot: () => ({
          phase: 'ready',
          items: [
            { workspaceId: 'ws-owned-pending', title: 'TaskBridge · pending', sessionIds: ['sess-pending'] },
            { workspaceId: 'ws-not-owned', title: 'TaskBridge · spoofed', sessionIds: [] },
          ],
          archivedSessionIds: ['sess-pre-archived'],
        }),
      },
    }, pendingCleaned);
    assert.deepEqual(clientCalls, ['sess-pending']);
    assert.deepEqual(pendingCleaned.archivedSessionIds, ['sess-pending']);
    assert.deepEqual(pendingCleaned.alreadyArchivedSessionIds, ['sess-pre-archived']);
    assert.deepEqual(pendingCleaned.pendingArchiveSessionIds, []);
    assert.deepEqual(clientDeleted, ['ws-owned-pending']);
    assert.deepEqual(pendingCleaned.removedWorkspaceIds, ['ws-owned-pending']);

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
    providerRegistry: {
      async ensure(providers) {
        const routes = new Map();
        for (const p of providers) routes.set(p.id, `${p.id}-native`);
        return { routes };
      },
    },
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
