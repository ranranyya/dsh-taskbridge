// Round 3 formal regression suite for independent review findings V01–V13
// plus S5 8-state cross-channel delivery-fact consistency.
//
// Every defect includes both its counterexample (verifying fail-closed protection)
// and a positive control (verifying normal paths remain unobstructed).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { JobEngine, JOB_CODES, TASK_STATES } from '../src/jobs/engine.js';
import { HistoryStore } from '../src/jobs/history.js';
import { ExecutionControl, executionIdentity } from '../src/jobs/execution-control.js';
import { TaskMonitor } from '../src/jobs/activity.js';
import { CLEANUP_CODES, cleanupOverview, runCleanup } from '../src/jobs/record-cleanup.js';
import { PLAN_CODES, readLegacyPlans } from '../src/jobs/plan-store.js';
import { groupContinuationChains } from '../src/jobs/task-tree.js';
import { classifySlotRecord, resolveHistoricalSessionEvidence } from '../src/jobs/lifecycle-facts.js';
import { compactHostAcceptance, pickEssentialDeliveryFacts } from '../src/config/protocol-rules.js';
import { USER_PLANE_PREFIX, wrapUserPlaneRoutes } from '../src/http/user-plane.js';
import { createMcpServer } from '../src/mcp/server.js';
import { compactTask } from '../src/mcp/wait.js';
import { isOwnedStaleEntry, classifyMcpEntry, desiredMcpCommand, MCP_MARKER } from '../src/codex/installer.js';
import { TomlDocument } from '../src/codex/toml.js';
import { previewEffective, resolvePreviewReviewPolicy, REVIEW_POLICY_LABELS, defaultDraft } from '../src/client/api.js';
import { WorkspaceLocks } from '../src/workspace/locks.js';
import { deleteIsolatedSlot } from '../src/workspace/placement/carry-and-env.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { writeRepoFile } from './helpers/placement-git.js';

const REPO_WIN = process.platform === 'win32' ? 'E:\\work\\r3-repo' : '/work/r3-repo';
const REPO_OTHER = process.platform === 'win32' ? 'E:\\work\\r3-other' : '/work/r3-other';

// ============================================================================
// V01 (P0): Missing historical session identity must fail closed, never treat
// empty sessionId as quiescent; verified SessionStore recovery works cleanly.
// ============================================================================

test('V01: missing historical session identity blocks acceptance & reconcile while verified SessionStore recovery succeeds', async () => {
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    executionControl: true,
    async onFollowup({ cwd, emit }) {
      await writeRepoFile(cwd, 'v01-change.js', 'export const v01 = 1;\n');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });
  let restarted = null;
  try {
    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'V01 historical session identity',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      requestId: 'v01-req',
    });
    await h.engine.tasks.get(started.taskId).settled;
    const cand = h.engine.get(started.taskId).diff?.candidate?.digest;
    assert.ok(cand);

    // Strip stop-proof AND sessionId from history.json to simulate legacy/incomplete row.
    const histPath = join(h.dataDir, 'history.json');
    const rawDoc = JSON.parse(await readFile(histPath, 'utf8'));
    const row = rawDoc.jobs.find((j) => j.taskId === started.taskId);
    delete row.nativeStopped;
    delete row.cleanupSettled;
    delete row.sessionId;
    if (row.execution) delete row.execution.sessionId;
    if (row.execution?.conversation) delete row.execution.conversation.sessionId;
    if (row.conversation) delete row.conversation.sessionId;
    await writeFile(histPath, JSON.stringify(rawDoc, null, 2), 'utf8');

    // Case 1: Empty sessionId directly passed to isNativeSessionQuiescent MUST return ok:false.
    assert.deepEqual(await h.engine.isNativeSessionQuiescent(null), { ok: false, reason: 'missing-session-id' });
    assert.deepEqual(await h.engine.isNativeSessionQuiescent(''), { ok: false, reason: 'missing-session-id' });

    // Case 2: Restart WITHOUT sessionStore entry -> MUST REFUSE acceptance & never write source repo!
    const emptySessionStore = { get: async () => null, list: async () => [] };
    restarted = new JobEngine({
      ...h.engine.deps,
      sessionStore: emptySessionStore,
      history: new HistoryStore(h.dataDir),
      locks: new WorkspaceLocks(),
      dataDir: h.dataDir,
    });
    await assert.rejects(
      () => restarted.recordHistoricalReview(
        { taskId: started.taskId, connectionId: 'local-mcp' },
        'accepted',
        'must refuse without session identity',
        null,
        undefined,
        { candidate: cand },
      ),
      (err) => err?.code === JOB_CODES.nativeNotStopped,
    );
    await assert.rejects(() => readFile(join(h.repoPath, 'v01-change.js'), 'utf8'), { code: 'ENOENT' });

    // Case 3: Conflicting non-chain sessionId reuse in SessionStore -> MUST REFUSE!
    const realRec = await h.engine.deps.sessionStore.get(started.taskId);
    assert.ok(realRec?.sessionId);
    const conflictEvidence = await resolveHistoricalSessionEvidence(row, {
      sessionStore: {
        get: async () => realRec,
        list: async () => [realRec, { ...realRec, taskId: 'task-unrelated-other' }],
      },
      history: new HistoryStore(h.dataDir),
    });
    assert.equal(conflictEvidence.status, 'conflicting');

    // Case 4: Positive control — real SessionStore recovers verified sessionId, probes quiescence, and accepts!
    await restarted.dispose();
    restarted = new JobEngine({
      ...h.engine.deps,
      history: new HistoryStore(h.dataDir),
      locks: new WorkspaceLocks(),
      dataDir: h.dataDir,
    });
    const accepted = await restarted.recordHistoricalReview(
      { taskId: started.taskId, connectionId: 'local-mcp' },
      'accepted',
      'recovered via verified sessionStore',
      null,
      undefined,
      { candidate: cand },
    );
    assert.equal(accepted.promotion?.applied, true);
    assert.match(await readFile(join(h.repoPath, 'v01-change.js'), 'utf8'), /v01 = 1/);
  } finally {
    if (restarted) await restarted.dispose();
    await h.close();
  }
});

// ============================================================================
// V02 (P0): Corrupted / missing-owner / unknown-state slot metadata must fail
// closed on both confirmed and unknown historical records.
// ============================================================================

test('V02: corrupted slot records (leased+null, unknown state, idle+foreign owner) block historical promotion', async () => {
  assert.equal(classifySlotRecord({ state: 'leased', leasedBy: null }, 't1').kind, 'corrupted');
  assert.equal(classifySlotRecord({ state: 'leased', leasedBy: '' }, 't1').kind, 'corrupted');
  assert.equal(classifySlotRecord({ state: 'weird', leasedBy: null }, 't1').kind, 'corrupted');
  assert.equal(classifySlotRecord({ state: 'idle', leasedBy: 'other' }, 't1').kind, 'corrupted');
  assert.equal(classifySlotRecord({ state: 'broken', leasedBy: 'other' }, 't1').kind, 'corrupted');
  assert.equal(classifySlotRecord({ state: 'provisioning', leasedBy: null }, 't1').kind, 'corrupted');
  assert.equal(classifySlotRecord({ state: 'idle', leasedBy: null }, 't1').kind, 'free');

  const h = await createRealEngineHarness({
    isolation: 'isolated',
    executionControl: true,
    async onFollowup({ cwd, emit }) {
      await writeRepoFile(cwd, 'v02-file.js', 'export const v02 = true;\n');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });
  let restarted = null;
  try {
    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'V02 corrupted slot metadata',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      requestId: 'v02-req',
    });
    await h.engine.tasks.get(started.taskId).settled;
    const view = h.engine.get(started.taskId);
    const cand = view.diff?.candidate?.digest;
    const repoDir = dirname(view.placement.slotPath);
    const slotsPath = join(repoDir, 'slots.json');

    // Corrupt slots.json on disk: leased with leasedBy: null!
    const slotsDoc = JSON.parse(await readFile(slotsPath, 'utf8'));
    slotsDoc.slots[view.placement.slotId].state = 'leased';
    slotsDoc.slots[view.placement.slotId].leasedBy = null;
    await writeFile(slotsPath, JSON.stringify(slotsDoc, null, 2), 'utf8');

    restarted = new JobEngine({
      ...h.engine.deps,
      history: new HistoryStore(h.dataDir),
      locks: new WorkspaceLocks(),
      dataDir: h.dataDir,
    });
    await assert.rejects(
      () => restarted.recordHistoricalReview(
        { taskId: started.taskId, connectionId: 'local-mcp' },
        'accepted',
        'must refuse corrupted slot',
        null,
        undefined,
        { candidate: cand },
      ),
      (err) => err?.code === JOB_CODES.nativeNotStopped,
    );
    await assert.rejects(() => readFile(join(h.repoPath, 'v02-file.js'), 'utf8'), { code: 'ENOENT' });

    // Repair slots.json to idle + null -> positive control succeeds!
    slotsDoc.slots[view.placement.slotId].state = 'idle';
    slotsDoc.slots[view.placement.slotId].leasedBy = null;
    await writeFile(slotsPath, JSON.stringify(slotsDoc, null, 2), 'utf8');
    const accepted = await restarted.recordHistoricalReview(
      { taskId: started.taskId, connectionId: 'local-mcp' },
      'accepted',
      'accept after slot repaired',
      null,
      undefined,
      { candidate: cand },
    );
    assert.equal(accepted.promotion?.applied, true);
  } finally {
    if (restarted) await restarted.dispose();
    await h.close();
  }
});

// ============================================================================
// V03 (P1): Unreviewed isolated candidate cannot be bypassed by record cleanup
// or deleted via Store delete; after review, cleanup + Store delete succeed.
// ============================================================================

test('V03: record cleanup blocks unreviewed isolated candidate and Store delete guards live candidate refs', async () => {
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    executionControl: true,
    async onFollowup({ cwd, emit }) {
      await writeRepoFile(cwd, 'v03-candidate.js', 'export const v03 = 1;\n');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });
  try {
    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'V03 unreviewed candidate protection',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
    });
    const view = await h.waitForSettled(started.taskId);
    const repoDir = dirname(view.placement.slotPath);
    const routes = wrapUserPlaneRoutes({
      settings: h.settings,
      engine: h.engine,
      history: h.history,
      dataDir: h.dataDir,
    });
    const cleanupRoute = routes.find((r) => r.path === `${USER_PLANE_PREFIX}/tasks/cleanup`);
    const delStoreRoute = routes.find((r) => r.path === `${USER_PLANE_PREFIX}/isolation/store/delete`);

    // 1. Direct Store delete -> 409
    const r1 = await delStoreRoute.fetch(new Request('http://localhost/x', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoDir, confirm: true }),
    }));
    assert.equal(r1.status, 409);

    // 2. Record cleanup MUST ALSO refuse unreviewed isolated candidate (409 CLEANUP_UNREVIEWED_CANDIDATE)!
    const r2 = await cleanupRoute.fetch(new Request('http://localhost/x', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true, chains: [{ chainId: started.taskId, taskIds: [started.taskId] }] }),
    }));
    assert.equal(r2.status, 409);
    const r2Body = await r2.json();
    assert.equal(r2Body.error?.code, CLEANUP_CODES.unreviewedCandidate);

    // 3. Positive control: after reviewing (changes-requested), Store delete succeeds (200)!
    await h.engine.recordHostReview({
      connectionId: 'local-mcp',
      taskId: started.taskId,
      decision: 'changes-requested',
      note: 'dismissed before deleting store',
    });
    const r3 = await delStoreRoute.fetch(new Request('http://localhost/x', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoDir, confirm: true }),
    }));
    assert.equal(r3.status, 200);
    assert.equal(await stat(repoDir).then(() => true).catch(() => false), false);
  } finally {
    await h.close();
  }
});

// ============================================================================
// V04 (P1): Continuing from an ancestor cannot bypass an unsettled descendant
// in the same chain, while an independent chain in the same repo runs freely.
// ============================================================================

test('V04: continuing from ancestor blocks when descendant is unsettled, while independent chain proceeds', async () => {
  let blockRelease = false;
  let turn = 0;
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    executionControl: true,
    maxParallelism: 2,
    async onFollowup({ cwd, emit }) {
      turn += 1;
      await writeRepoFile(cwd, `v04-${turn}.js`, `export const t = ${turn};\n`);
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });
  try {
    const origAssert = h.engine.slotPool.assertNativeIdle.bind(h.engine.slotPool);
    h.engine.slotPool.assertNativeIdle = async (slotPath, ownerId) => {
      if (ownerId && blockRelease) throw new Error('still active');
      return await origAssert(slotPath, ownerId);
    };

    // Round A settles cleanly.
    const taskA = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'V04 round A',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
    });
    await h.waitForSettled(taskA.taskId);

    // Round B continues A, but its stop/slot release fails (remains unsettled!).
    blockRelease = true;
    const taskB = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'V04 round B (unsettled)',
      continueFromTaskId: taskA.taskId,
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
    });
    await h.engine.tasks.get(taskB.taskId).settled;
    assert.equal(h.engine.get(taskB.taskId).cleanupSettled, false);

    // Round C tries to continue from ANCESTOR A -> MUST be blocked with conflictingTaskId === B!
    await assert.rejects(
      () => h.engine.start({
        workspacePath: h.repoPath,
        prompt: 'V04 round C from ancestor A',
        continueFromTaskId: taskA.taskId,
        expectedIsolation: 'isolated',
        connectionId: 'local-mcp',
      }),
      (err) => err?.details?.conflictingTaskId === taskB.taskId,
    );

    // Positive control: once B settles, continuing from A is no longer blocked by B!
    blockRelease = false;
    const rec = await h.engine.reconcileTaskStop(taskB.taskId, { owner: 'local-mcp' });
    assert.equal(rec.settled, true);
    const taskC = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'V04 round C after B settled',
      continueFromTaskId: taskA.taskId,
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
    });
    await h.waitForSettled(taskC.taskId);
    assert.equal(h.engine.get(taskC.taskId).state, TASK_STATES.awaitingHostReview);
  } finally {
    blockRelease = false;
    await h.close();
  }
});

// ============================================================================
// V05 (P1): Relation anomalies (missing parent, cross-connection, cross-repo,
// cycles), unknown stop proof, and corrupted/duplicate legacy plan.json block cleanup.
// ============================================================================

test('V05: cleanup blocks missing-parent, cross-connection, cross-repo, unknown stop-proof, and malformed legacy plans', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-v05-'));
  try {
    const history = new HistoryStore(dir);
    const mk = (taskId, extra = {}) => ({
      taskId,
      state: 'awaiting-host-review',
      phase: 'awaiting-host-review',
      createdAt: 1_700_000_000_000,
      startedAt: 1_700_000_001_000,
      endedAt: 1_700_000_002_000,
      sourcePath: REPO_WIN,
      workspacePath: REPO_WIN,
      executionWorkspacePath: REPO_WIN,
      isolation: 'shared',
      connectionId: 'codex',
      execution: { workspacePath: REPO_WIN, outcome: 'completed', text: 'ok' },
      ...extra,
    });

    // 1. Orphan missing parent + unknown stop proof
    await history.save(mk('orphan-1', { continueFromTaskId: 'ghost-parent' }));
    // 2. Cross-connection continuation
    await history.save(mk('p-codex', { nativeStopped: true, cleanupSettled: true }));
    await history.save(mk('c-agy', { connectionId: 'antigravity', continueFromTaskId: 'p-codex', nativeStopped: true, cleanupSettled: true }));
    // 3. Cross-repo continuation
    await history.save(mk('p-repo1', { nativeStopped: true, cleanupSettled: true }));
    await history.save(mk('c-repo2', { sourcePath: REPO_OTHER, workspacePath: REPO_OTHER, executionWorkspacePath: REPO_OTHER, continueFromTaskId: 'p-repo1', nativeStopped: true, cleanupSettled: true }));
    // 4. Positive control: valid confirmed settled chain
    await history.save(mk('clean-ok', { nativeStopped: true, cleanupSettled: true }));

    const chains = groupContinuationChains(await history.load());
    // Cross-connection and cross-repo MUST NOT be merged into one chain!
    assert.equal(chains.some((c) => c.taskIds.includes('p-codex') && c.taskIds.includes('c-agy')), false);
    assert.equal(chains.some((c) => c.taskIds.includes('p-repo1') && c.taskIds.includes('c-repo2')), false);

    const deps = { dataDir: dir, history, engine: { list: () => [] } };
    const overview = await cleanupOverview(deps);
    const byId = new Map(overview.chains.map((c) => [c.chainId, c]));

    assert.equal(byId.get('orphan-1').eligible, false);
    assert.ok(byId.get('orphan-1').blockers.includes(CLEANUP_CODES.relationAnomaly));
    assert.ok(byId.get('orphan-1').blockers.includes(CLEANUP_CODES.stopUnconfirmed));
    assert.equal(byId.get('c-agy').eligible, false);
    assert.ok(byId.get('c-agy').blockers.includes(CLEANUP_CODES.relationAnomaly));
    assert.equal(byId.get('c-repo2').eligible, false);
    assert.ok(byId.get('c-repo2').blockers.includes(CLEANUP_CODES.relationAnomaly));
    assert.equal(byId.get('clean-ok').eligible, true);

    // Corrupted/duplicate nodeId in legacy plan.json MUST throw PLAN_MALFORMED and block cleanup!
    await writeFile(join(dir, 'plan.json'), JSON.stringify({
      schemaVersion: 1,
      nodes: [
        { nodeId: 'dup-1', title: 'A' },
        { nodeId: 'dup-1', title: 'B' },
      ],
    }), 'utf8');
    await assert.rejects(() => readLegacyPlans(dir), (e) => e?.code === PLAN_CODES.malformed);
    const blockedOverview = await cleanupOverview(deps);
    assert.equal(blockedOverview.legacyPlansUnavailable, true);
    assert.equal(blockedOverview.chains.every((c) => !c.eligible && c.blockers.includes(CLEANUP_CODES.legacyPlanUnreadable)), true);
    await assert.rejects(
      () => runCleanup(deps, { confirm: true, chains: [{ chainId: 'clean-ok', taskIds: ['clean-ok'] }] }),
      (e) => e?.code === CLEANUP_CODES.legacyPlanUnreadable,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// V06 (P1): Pre-S1 keyed submission with planNodeId is recoverable read-only
// by (owner, requestId) without starting new work, writing disk, or releasing slots.
// ============================================================================

test('V06: reconcileSubmission recovers pre-S1 keyed planNodeId submission read-only by requestId', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-v06-'));
  try {
    const now = 1_700_000_000_000;
    const ec = new ExecutionControl(dir);
    const reqKey = executionIdentity('local-mcp', 'req-old-plan');
    const oldIdentity = executionIdentity(REPO_WIN, 'old prompt', null, null, {}, null, 'node-legacy-1', null, 'switch', undefined, false, null);
    await ec.update((state) => {
      state.requests[reqKey] = {
        identity: oldIdentity,
        owner: 'local-mcp',
        taskId: 'task-pre-s1-001',
        at: now,
        receipt: { state: 'awaiting-host-review', runId: null, endedAt: now + 5000, nativeStopped: true, cleanupSettled: true },
      };
      state.requests[executionIdentity('local-mcp', 'req-expired')] = {
        identity: oldIdentity,
        owner: 'local-mcp',
        taskId: 'task-expired-001',
        at: now - (8 * 24 * 60 * 60_000),
      };
    }, now);

    let ecWrites = 0;
    const origUpdate = ec.update.bind(ec);
    ec.update = async (...args) => { ecWrites += 1; return await origUpdate(...args); };

    const engine = new JobEngine({
      settings: { read: async () => ({ providers: [] }) },
      locks: new WorkspaceLocks(),
      executionControl: ec,
      now: () => now + 10_000,
    });

    // Submitting with planNodeId still refuses with JOB_PLAN_RETIRED.
    await assert.rejects(
      () => engine.start({ prompt: 'old prompt', workspacePath: REPO_WIN, requestId: 'req-old-plan', planNodeId: 'node-legacy-1' }),
      (e) => e?.code === JOB_CODES.planRetired,
    );

    // Read-only reconcileSubmission by requestId recovers original taskId & receipt with ZERO writes!
    const found = await engine.reconcileSubmission('local-mcp', { requestId: 'req-old-plan' });
    assert.equal(found.taskId, 'task-pre-s1-001');
    assert.equal(found.readOnlyLookup, true);
    assert.equal(found.state, 'awaiting-host-review');
    assert.equal(found.nativeStopped, true);
    assert.equal(found.cleanupSettled, true);
    assert.equal(ecWrites, 0, 'V06: requestId lookup MUST be strictly read-only');

    // Also works when passed directly as string without confirmation!
    const foundByStr = await engine.reconcileSubmission('local-mcp', 'req-old-plan');
    assert.equal(foundByStr.taskId, 'task-pre-s1-001');
    assert.equal(ecWrites, 0);

    // Other owner cannot see it!
    await assert.rejects(
      () => engine.reconcileSubmission('other-owner', { requestId: 'req-old-plan' }),
      (e) => e?.code === JOB_CODES.taskNotFound,
    );

    // Expired requestId returns explicit JOB_REQUEST_ID_EXPIRED!
    await assert.rejects(
      () => engine.reconcileSubmission('local-mcp', { requestId: 'req-expired' }),
      (e) => e?.code === 'JOB_REQUEST_ID_EXPIRED' && e?.details?.expired === true,
    );
    await engine.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// V07 (P1): Full replay of the same tool callId does NOT double-count or
// falsely trigger pytest repeat-stall stop; distinct callIds still stop at 5.
// ============================================================================

test('V07: replaying same tool callId ignores duplicates while 5 distinct failing calls still stop', () => {
  const stops = [];
  const monitor = new TaskMonitor(
    { taskId: 'task-v07', executionPath: REPO_WIN, effective: { worker: { sandboxMode: 'workspace-write' } } },
    { repeatFailureThreshold: 3, onTestStall: (stage, facts) => stops.push({ stage, facts }) },
  );
  const emitPytestFail = (callId) => {
    monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId, arguments: JSON.stringify({ command: 'pytest -q', cwd: REPO_WIN }) } });
    monitor.onEvent({ type: 'job/settled', data: { callId, status: 'completed', exitCode: 1 } });
    monitor.onEvent({ type: 'tool/result', data: { message: { toolCallId: callId, isError: false, content: [{ type: 'text', text: 'FAILED tests/test_a.py::test_one - assert 1 == 2\n1 failed in 0.12s\n[exit code: 1]' }] } } });
  };

  // Replaying the EXACT same callId 6 times must count ONCE and NEVER stop!
  for (let i = 0; i < 6; i += 1) emitPytestFail('call-replay-1');
  assert.equal(stops.length, 0, 'V07: full replay of same callId must NOT trigger stop');
  assert.equal(monitor.verificationSummary().testRuns, 1, 'V07: testRuns must only count call-replay-1 once');

  // Positive control: 4 MORE distinct failing callIds (total 5 distinct failures = threshold 3 + 2) triggers stop!
  for (let i = 2; i <= 5; i += 1) emitPytestFail(`call-distinct-${i}`);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].stage, 'stop');
  assert.equal(stops[0].facts.repeats, 5);
  monitor.dispose();
});

// ============================================================================
// V08 (P1) + S5 8-state cross-channel consistency matrix:
// Oversized hostAcceptance.note / execution text never drops essential delivery
// facts (cleanupSettled, verificationConclusion, placement.promotion, candidate).
// ============================================================================

test('V08 + S5: oversized delegate_result and 8-state channels preserve essential delivery facts', async () => {
  const baseTask = {
    taskId: 'task-v08',
    state: 'awaiting-host-review',
    phase: 'awaiting-host-review',
    isolation: 'isolated',
    sourcePath: REPO_WIN,
    executionWorkspacePath: `${REPO_WIN}-slot1`,
    nativeStopped: true,
    cleanupSettled: true,
    verificationConclusion: 'passed',
    recovery: { recoveryAction: 'completed', resumable: false, reason: 'delivery-accepted' },
    placement: {
      mode: 'isolated',
      slotId: 'slot-1',
      candidateCommit: 'a'.repeat(40),
      candidateDigest: 'b'.repeat(64),
      promotion: { state: 'applied', intent: 'accepted', applied: true, baseHead: 'c'.repeat(40), mergedCommit: 'd'.repeat(40) },
    },
    diff: {
      fileCount: 3,
      files: ['a.js', 'b.js', 'c.js'],
      candidate: { commit: 'a'.repeat(40), digest: 'b'.repeat(64) },
    },
    execution: {
      sessionId: 'sess-v08',
      outcome: 'completed',
      text: 'Z'.repeat(8000),
      verification: { status: 'passed', snapshot: 'b'.repeat(64), source: 'native', editsObserved: 3, testRuns: 2 },
    },
    hostAcceptance: {
      accepted: true,
      state: 'accepted',
      acceptedAt: 1_700_000_000_000,
      by: 'host-commander',
      note: 'N'.repeat(3200),
    },
    reviewPersistence: { state: 'saved', decision: 'accepted', accepted: true, durable: true, pending: false },
  };

  // Serve through real MCP server for delegate_result({ compact: true }) with oversized note + text.
  const server = createMcpServer({
    async callExecution(route, body) {
      if (route === 'result' && body?.taskId === 'task-v08') return { ok: true, task: structuredClone(baseTask) };
      throw new Error(`unexpected ${String(route)} ${JSON.stringify(body)}`);
    },
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  const reply = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-v08', compact: true } },
  });
  const parsed = JSON.parse(reply.result.content[0].text);
  const t = parsed.task;
  assert.equal(t.cleanupSettled, true, 'V08: cleanupSettled=true must survive oversize trimming');
  assert.equal(t.nativeStopped, true);
  assert.equal(t.verificationConclusion, 'passed', 'V08: verificationConclusion must survive');
  assert.equal(t.placement?.promotion?.state, 'applied', 'V08: placement.promotion.state must survive');
  assert.equal(t.placement?.promotion?.applied, true);
  assert.equal(t.diff?.candidate?.digest, 'b'.repeat(64));
  assert.equal(t.hostAcceptance?.accepted, true);
  assert.equal(t.hostAcceptance?.noteOmitted, true);
  assert.equal(t.hostAcceptance?.noteChars, 3200);
  assert.equal(t.reviewPersistence?.durable, true);

  // S5 8-state consistency across pickEssentialDeliveryFacts / compactTask / compactHostAcceptance:
  const states8 = [
    { name: 'normal', task: { ...baseTask, hostAcceptance: null } },
    { name: 'oversize', task: baseTask },
    { name: 'pending-decision', task: { ...baseTask, decisions: { blocked: true, corrupted: false, openCount: 1, unknownCount: 0, totalCount: 1, active: { decisionId: 'd1', revision: 1, status: 'pending_offline' } } } },
    { name: 'stop-unknown', task: { ...baseTask, nativeStopped: false, cleanupSettled: false, stopUnconfirmed: true, cleanupError: { code: 'JOB_NATIVE_NOT_STOPPED', message: 'active' } } },
    { name: 'awaiting-verification', task: { ...baseTask, state: 'awaiting-host-verification', verificationConclusion: 'unverified' } },
    { name: 'candidate-conflict', task: { ...baseTask, placement: { ...baseTask.placement, promotion: { state: 'conflict', intent: 'accepted', conflictFiles: ['a.js'] } } } },
    { name: 'applied-unsaved', task: { ...baseTask, hostAcceptance: null, reviewPersistence: { state: 'failed', durable: false, accepted: false } } },
    { name: 'accepted', task: baseTask },
  ];
  for (const { name, task } of states8) {
    const essential = pickEssentialDeliveryFacts(task, { includeDelivery: true });
    const waited = compactTask(task, { terminal: true });
    assert.equal(essential.nativeStopped, task.nativeStopped, `S5(${name}): nativeStopped`);
    assert.equal(waited.nativeStopped, task.nativeStopped, `S5(${name}): wait nativeStopped`);
    if (task.stopUnconfirmed) {
      assert.equal(essential.stopUnconfirmed, true, `S5(${name}): stopUnconfirmed`);
      assert.equal(waited.stopUnconfirmed, true, `S5(${name}): wait stopUnconfirmed`);
      assert.equal(waited.cleanupSettled, false, `S5(${name}): wait cleanupSettled=false`);
    }
    if (task.verificationConclusion) assert.equal(essential.verificationConclusion, task.verificationConclusion, `S5(${name}): verificationConclusion`);
    if (task.placement?.promotion) assert.equal(essential.placement?.promotion?.state, task.placement.promotion.state, `S5(${name}): promotion.state`);
    if (task.decisions) assert.equal(essential.decisions?.blocked, task.decisions.blocked, `S5(${name}): decisions.blocked`);
    if (task.hostAcceptance) {
      assert.equal(compactHostAcceptance(task.hostAcceptance).accepted, task.hostAcceptance.accepted, `S5(${name}): acceptance`);
    }
  }
});

// ============================================================================
// V09 (P1): Ordinary batch with same runId as legacy managed run pauses &
// resumes cleanly, while pure legacy managed run stays read-only (JOB_RUN_RETIRED).
// ============================================================================

test('V09: ordinary batch sharing runId with legacy managed run resumes cleanly while legacy managed run stays read-only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-v09-'));
  try {
    const ec = new ExecutionControl(dir);
    const sameKey = executionIdentity('local-mcp', 'same-run');
    const legacyOnlyKey = executionIdentity('local-mcp', 'legacy-only-run');
    await ec.update((state) => {
      state.runs[sameKey] = { runId: 'same-run', owner: 'local-mcp', status: 'blocked', taskId: 'old-managed-task', stages: [{ nodeId: 'n1' }] };
      state.runs[legacyOnlyKey] = { runId: 'legacy-only-run', owner: 'local-mcp', status: 'blocked', taskId: 'old-managed-2', stages: [{ nodeId: 'n2' }] };
    });
    const engine = new JobEngine({
      settings: { read: async () => ({ providers: [] }) },
      locks: new WorkspaceLocks(),
      executionControl: ec,
    });
    // Attach one live ordinary task under `same-run` (not in legacy managed run's taskIds).
    const ord = engine.createTask('ordinary batch item', 'task-ordinary-1');
    ord.connectionId = 'local-mcp';
    ord.runId = 'same-run';
    ord.state = TASK_STATES.awaitingHostReview;
    ord.cleanupSettled = true;
    ord.native.started = false;
    engine.tasks.set(ord.taskId, ord);

    assert.equal(await engine.isRetiredStage(ord), false);
    const paused = await engine.pauseRun('local-mcp', 'same-run');
    assert.equal(paused.stopped, true);
    assert.ok(paused.pauseId);

    // Resuming ordinary batch MUST succeed despite legacy state.runs[sameKey]!
    const resumed = await engine.resumeRun('local-mcp', 'same-run', paused.pauseId);
    assert.equal(resumed.resumed, true);

    // Pure legacy managed run (no ordinary tasks) MUST still refuse resumeRun with JOB_RUN_RETIRED!
    await assert.rejects(
      () => engine.resumeRun('local-mcp', 'legacy-only-run', 'any-pause-id'),
      (e) => e?.code === 'JOB_RUN_RETIRED',
    );
    ord.settle(true);
    await engine.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// V10 (P2): Synchronous throw in recheckStop never leaks task.settlementAttempt
// or leaves task.settling stuck true.
// ============================================================================

test('V10: synchronous throw in recheckStop cleans up settlementAttempt and allows subsequent recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-v10-'));
  try {
    const engine = new JobEngine({
      settings: { read: async () => ({ providers: [] }) },
      locks: new WorkspaceLocks(),
      history: new HistoryStore(dir),
      dataDir: dir,
    });
    const task = engine.createTask('v10 sync throw', 'task-v10');
    task.connectionId = 'local-mcp';
    task.state = TASK_STATES.awaitingHostReview;
    task.phase = TASK_STATES.awaitingHostReview;
    task.endedAt = Date.now();
    task.native.started = true;
    task.native.settled = false;
    task.cleanupSettled = false;
    task.capacityReleased = false;
    let shouldThrow = true;
    task.native.recheckStop = () => {
      if (shouldThrow) throw new Error('sync boom');
      return Promise.resolve({ confirmed: true });
    };
    engine.tasks.set(task.taskId, task);

    // First reconcile hits sync throw -> must NOT throw unhandled and MUST clear settling/settlementAttempt!
    const r1 = await engine.reconcileTaskStop(task.taskId);
    assert.equal(r1.settled, false);
    assert.equal(task.settling, false, 'V10: task.settling must be cleared after sync throw');
    assert.equal(task.settlementAttempt, null, 'V10: task.settlementAttempt must be null after sync throw');

    // Subsequent reconcile succeeds cleanly once recheckStop recovers!
    shouldThrow = false;
    const r2 = await engine.reconcileTaskStop(task.taskId);
    assert.equal(r2.settled, true);
    assert.equal(task.settlementAttempt, null);
    task.settle(true);
    await engine.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// V11 (P2): isOwnedStaleEntry with allowMovedInstall=true calls exported
// isOwnedEntryScript cleanly instead of throwing ReferenceError.
// ============================================================================

test('V11: isOwnedStaleEntry(allowMovedInstall=true) never throws ReferenceError and rejects unowned scripts', async () => {
  const desired = desiredMcpCommand({ node: process.execPath, script: join(process.cwd(), 'bin', 'dsh-delegate-mcp.js') });
  const otherPath = join(tmpdir(), 'not-our-package', 'bin', 'dsh-delegate-mcp.js');
  const toml = [
    MCP_MARKER,
    '[mcp_servers.dsh-delegate]',
    `command = ${JSON.stringify(desired.command)}`,
    `args = [${JSON.stringify(otherPath)}]`,
    `tool_timeout_sec = ${desired.toolTimeoutSec}`,
  ].join('\n');
  const doc = new TomlDocument(toml);
  const classified = classifyMcpEntry(doc, desired);
  assert.equal(classified.marked, true);
  const res = await isOwnedStaleEntry(classified, desired, { allowMovedInstall: true });
  assert.equal(res.owned, false);
  assert.equal(res.reason, 'script-not-provably-ours');
});

// ============================================================================
// V12 (P2): Permission preview shows pending when runtimePolicy is missing for
// a project, and shows blocked for isolated + workspace-write.
// ============================================================================

test('V12: permission preview distinguishes isolated-full, shared-pending/auto/full, and isolated-blocked', () => {
  const draft = defaultDraft();
  draft.worker.isolation = 'isolated';
  draft.execution.sandboxMode = 'danger-full-access';

  // Isolated + full-access defaults directly to full (even when runtimePolicy is null)
  const defaultFull = previewEffective(draft, REPO_WIN, null);
  assert.equal(defaultFull.worker.reviewPolicy, 'full');
  assert.equal(resolvePreviewReviewPolicy(defaultFull, null, REPO_WIN), 'full');
  assert.match(REVIEW_POLICY_LABELS.full, /完全权限/u);

  // Isolated + explicit gate closed -> falls back to auto
  const gateClosedAuto = previewEffective(draft, REPO_WIN, { available: true, trustedFullAccessGateOpen: false, projects: [] });
  assert.equal(gateClosedAuto.worker.reviewPolicy, 'auto');

  // Isolated + workspace-write -> blocked (not dispatchable!)
  draft.execution.sandboxMode = 'workspace-write';
  const blockedPrev = previewEffective(draft, REPO_WIN, { available: true, trustedFullAccessGateOpen: true, projects: [] });
  assert.equal(blockedPrev.worker.reviewPolicy, 'blocked');
  assert.equal(blockedPrev.worker.isolationDispatchBlocked, true);
  assert.match(REVIEW_POLICY_LABELS.blocked, /不可派工/u);

  // Shared + workspace-write -> restricted
  draft.worker.isolation = 'shared';
  const sharedRestricted = previewEffective(draft, REPO_WIN, null);
  assert.equal(sharedRestricted.worker.reviewPolicy, 'restricted');

  // Shared + full-access + runtimePolicy=null -> pending (never definite auto without checking shared grants!)
  draft.execution.sandboxMode = 'danger-full-access';
  const sharedPending = previewEffective(draft, REPO_WIN, null);
  assert.equal(sharedPending.worker.reviewPolicy, 'pending');
  assert.equal(sharedPending.worker.reviewPolicyPendingVerification, true);
  assert.equal(resolvePreviewReviewPolicy(sharedPending, null, REPO_WIN), 'pending');
  assert.match(REVIEW_POLICY_LABELS.pending, /待核实/u);

  // Shared + full-access + loaded policy (ungranted) -> auto; (granted) -> full
  const sharedAuto = previewEffective(draft, REPO_WIN, { available: true, trustedFullAccessGateOpen: true, projects: [] });
  assert.equal(sharedAuto.worker.reviewPolicy, 'auto');
  const sharedFull = previewEffective(draft, REPO_WIN, {
    available: true,
    trustedFullAccessGateOpen: true,
    projects: [{ sourcePath: REPO_WIN, status: 'granted', authRevision: 1 }],
  });
  assert.equal(sharedFull.worker.reviewPolicy, 'full');
});

// ============================================================================
// V13 (P2): Standalone legacy plan.json nodes are exposed read-only in client
// bundle and stale docs no longer advertise retired workflow or 10 MCP tools.
// ============================================================================

test('V13: client bundle exposes read-only legacy plans disclosure and current docs match 9 tools / no review.py', async () => {
  const clientSrc = await readFile(join(process.cwd(), 'src', 'client', 'index.jsx'), 'utf8');
  assert.match(clientSrc, /data-dshdg-legacy-plans/u);
  assert.match(clientSrc, /data-dshdg-legacy-plans-error/u);

  const readme = await readFile(join(process.cwd(), 'README.zh-CN.md'), 'utf8');
  assert.equal(readme.includes('workflows/taskbridge-review.py'), false);

  const upgrade = await readFile(join(process.cwd(), 'docs', 'taskbridge-upgrade.md'), 'utf8');
  assert.match(upgrade, /全套 9 个/u);

  const intro = await readFile(join(process.cwd(), 'docs', 'INTRODUCTION.zh.md'), 'utf8');
  assert.equal(intro.includes('预审工作流'), false);
});

// ============================================================================
// D1 10-round deterministic interleaving replay (success / fail / late-success
// / varied concurrent review-cancel-reconcile-get orderings).
// ============================================================================

test('D1 (10-round deterministic replay): recovery save in-flight never promotes early across 10 varied interleavings', async () => {
  const modes = [
    'success-review-first',
    'success-cancel-first',
    'fail-review-first',
    'fail-reconcile-first',
    'late-success-after-reject',
    'success-get-observe-review',
    'fail-cancel-review',
    'success-double-review',
    'late-success-double-reconcile',
    'fail-then-repair-then-replay',
  ];
  for (let round = 0; round < modes.length; round += 1) {
    const mode = modes[round];
    const dir = await mkdtemp(join(tmpdir(), `tb-d1-r${round}-`));
    try {
      const history = new HistoryStore(dir);
      const engine = new JobEngine({
        settings: { read: async () => ({ providers: [] }) },
        locks: new WorkspaceLocks(),
        history,
        dataDir: dir,
      });
      const task = engine.createTask(`D1 round ${round} ${mode}`, `task-d1-r${round}`);
      task.connectionId = 'local-mcp';
      task.state = TASK_STATES.awaitingHostReview;
      task.phase = TASK_STATES.awaitingHostReview;
      task.endedAt = Date.now();
      task.sourcePath = REPO_WIN;
      task.executionPath = REPO_WIN;
      task.effective = { worker: { isolation: 'shared', sandboxMode: 'workspace-write', providerId: 'relay', model: 'm' }, monitoring: {}, conversation: {} };
      task.execution = { outcome: 'completed', text: 'ok', sessionId: `sess-d1-${round}`, conversation: { kind: 'new', workspaceId: 'ws1', sessionId: `sess-d1-${round}`, workspacePath: REPO_WIN } };
      task.native.started = true;
      task.native.settled = true;
      task.capacityReleased = true;
      task.preReleasePersisted = true;
      task.finalizedAt = Date.now();
      task.cleanupSettled = false;
      task.terminalPersistenceFailed = true;
      engine.tasks.set(task.taskId, task);

      let releaseSave;
      const saveEntered = new Promise((r) => { releaseSave = r; });
      let unblockSave;
      const saveGate = new Promise((r) => { unblockSave = r; });
      const origSave = history.save.bind(history);
      let failFirst = mode.startsWith('fail');
      let intercept = true;
      let saveCalls = 0;
      history.save = async (rec) => {
        saveCalls += 1;
        if (intercept) {
          intercept = false;
          releaseSave();
          await saveGate;
          if (failFirst) {
            failFirst = false;
            throw new Error(`simulated save failure round ${round}`);
          }
        }
        return await origSave(rec);
      };

      const recPromise = engine.reconcileTaskStop(task.taskId, { owner: 'local-mcp' });
      await saveEntered;

      // While recovery save is in-flight, live view MUST NOT claim cleanupSettled=true
      // and review MUST NOT persist acceptance early!
      assert.equal(engine.get(task.taskId).cleanupSettled, false, `D1 round ${round} (${mode}): view must stay unsettled during save`);
      const ops = [];
      if (mode.includes('cancel')) ops.push(engine.cancel(task.taskId, 'request', { connectionId: 'local-mcp' }).catch((e) => ({ err: e })));
      if (mode.includes('reconcile')) ops.push(engine.reconcileTaskStop(task.taskId, { owner: 'local-mcp' }));
      if (mode.includes('get')) ops.push(Promise.resolve(engine.get(task.taskId)));
      const reviewPromise = engine.recordHostReview({
        connectionId: 'local-mcp',
        taskId: task.taskId,
        decision: mode.includes('reject') ? 'changes-requested' : 'accepted',
        note: `review round ${round}`,
      }).then((res) => ({ ok: true, res })).catch((err) => ({ ok: false, err }));
      ops.push(reviewPromise);

      await new Promise((r) => setTimeout(r, 15));
      assert.equal(task.hostAcceptance, null, `D1 round ${round} (${mode}): acceptance must remain null while save is paused`);

      unblockSave();
      const recRes = await recPromise;
      await Promise.allSettled(ops);
      const revOutcome = await reviewPromise;

      if (mode.startsWith('fail')) {
        assert.equal(recRes.settled, false, `D1 round ${round}: failed save stays unsettled`);
        assert.equal(revOutcome.ok, false, `D1 round ${round}: review must reject on failed save`);
        assert.equal(task.settlementAttempt, null, `D1 round ${round}: settlementAttempt cleared`);
        // Retry recovery now succeeds and review lands once!
        const healed = await engine.reconcileTaskStop(task.taskId, { owner: 'local-mcp' });
        assert.equal(healed.settled, true);
        const accepted = await engine.recordHostReview({
          connectionId: 'local-mcp',
          taskId: task.taskId,
          decision: 'accepted',
          note: `healed accept ${round}`,
        });
        assert.equal(accepted.reviewPersistence.state, 'saved');
      } else {
        assert.equal(recRes.settled, true, `D1 round ${round}: successful save settles`);
        assert.equal(task.settlementAttempt, null);
        if (!revOutcome.ok) {
          const accepted = await engine.recordHostReview({
            connectionId: 'local-mcp',
            taskId: task.taskId,
            decision: 'accepted',
            note: `post-settle accept ${round}`,
          });
          assert.equal(accepted.reviewPersistence.state, 'saved');
        } else {
          assert.equal(revOutcome.res.reviewPersistence.state, 'saved');
        }
      }
      assert.ok(saveCalls >= 1);
      task.settle(true);
      await engine.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// D3 10-round deterministic interleaving replay: old root + descendant subagent
// blocked across 10 rounds while concurrent new-task control group succeeds.
// ============================================================================

test('D3 (10-round deterministic replay): shared stop fence blocks old root & descendant across 10 rounds while new task succeeds', async () => {
  const makeBus = () => {
    const map = new Map();
    return {
      listenerCount(ev) { return (map.get(ev) ?? []).length; },
      on(ev, fn, opts) {
        let list = map.get(ev);
        if (!list) { list = []; map.set(ev, list); }
        if (opts?.prepend) list.unshift(fn);
        else list.push(fn);
        return () => {
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      emit(ev, ...args) {
        for (const fn of [...(map.get(ev) ?? [])]) fn(...args);
      },
      async runPreExecute(exec, baseNext) {
        const list = [...(map.get('tools/pre-execute') ?? [])];
        let idx = 0;
        const next = async () => (idx >= list.length ? await baseNext() : await list[idx++](exec, next));
        return await next();
      },
    };
  };

  const bus = makeBus();
  let preset = null;
  let approvalPolicy = 'ask';
  let sandboxMode = 'workspace-write';
  const policyServices = {
    ctx: bus,
    permissionPresets: {
      catalog: () => ({ options: [{ value: 'auto', label: 'Auto' }, { value: 'danger-full-access', label: 'Full' }] }),
      current: () => preset,
      set: (_s, id) => { preset = id; if (id === 'auto' || id === 'danger-full-access') sandboxMode = 'danger-full-access'; },
    },
    sandboxPolicy: { resolve: ({ session }) => ({ mode: sandboxMode, workspaceRoot: session?.header?.cwd ?? process.cwd() }) },
    approval: {
      effectivePolicy: () => approvalPolicy,
      overrideOf: () => approvalPolicy,
      setApprovalPolicy: (_s, p) => { approvalPolicy = p; },
    },
    agentTeams: { enabled: false, async setEnabled(_a, v) { this.enabled = v; }, isEnabled() { return this.enabled; } },
  };

  const h = await createRealEngineHarness({ isolation: 'shared', executionControl: true, policyServices });
  try {
    const { engine, sessionController: ctrl } = h;
    const origResolve = ctrl.resolveAgent.bind(ctrl);
    ctrl.resolveAgent = async (sessionId) => {
      const res = await origResolve(sessionId);
      if (res?.agent) {
        const origOn = res.agent.ctx.on.bind(res.agent.ctx);
        res.agent.ctx = {
          on(ev, fn, opts) {
            if (ev === 'session/event' || ev === 'agent/error') return origOn(ev, fn, opts);
            return bus.on(ev, fn, opts);
          },
          emit: bus.emit.bind(bus),
        };
        res.agent.status = 'idle';
        res.agent.idle = true;
      }
      return res;
    };
    engine.deps.agents.get = (id) => ctrl.agents.get(id);
    engine.deps.agents.list = () => [...ctrl.agents.values()];

    const baseListeners = bus.listenerCount('tools/pre-execute');
    for (let round = 0; round < 10; round += 1) {
      let currentSid = null;
      let injected = false;
      let failFirstProbe = round % 2 === 0;
      let oldWrites = 0;
      let controlWrites = 0;

      const tryExec = async (sid, parentSid = null, isControl = false) => {
        const execCwd = isControl ? join(h.root, 'unrelated-repo') : h.repoPath;
        const exec = {
          tool: 'apply_patch',
          name: 'apply_patch',
          session: { id: sid, header: { cwd: execCwd, ...(parentSid ? { parentSession: parentSid } : {}) } },
          agent: { id: sid, session: { id: sid, header: { cwd: execCwd, ...(parentSid ? { parentSession: parentSid } : {}) } } },
          args: { patch: `r-${round}` },
        };
        try {
          const res = await bus.runPreExecute(exec, async () => {
            if (isControl) controlWrites += 1;
            else oldWrites += 1;
            return { kind: 'allow' };
          });
          return res?.kind !== 'deny';
        } catch {
          return false;
        }
      };

      const origQuiescent = engine.isNativeSessionQuiescent.bind(engine);
      engine.isNativeSessionQuiescent = async (sid, ...rest) => {
        if (!currentSid && sid) currentSid = sid;
        return await origQuiescent(sid, ...rest);
      };
      ctrl.state = async ({ sessionId }) => {
        if (sessionId && sessionId === currentSid && !injected) {
          injected = true;
          const foreignSid = `foreign-control-${round}`;
          if (round % 3 === 0) {
            assert.equal(await tryExec(sessionId), false, `D3 round ${round}: old root blocked`);
            assert.equal(await tryExec(`${sessionId}-child`, sessionId), false, `D3 round ${round}: old descendant blocked`);
            assert.equal(await tryExec(foreignSid, null, true), true, `D3 round ${round}: foreign control allowed`);
          } else {
            assert.equal(await tryExec(foreignSid, null, true), true, `D3 round ${round}: foreign control allowed`);
            assert.equal(await tryExec(`${sessionId}-child`, sessionId), false, `D3 round ${round}: old descendant blocked`);
            assert.equal(await tryExec(sessionId), false, `D3 round ${round}: old root blocked`);
          }
          if (failFirstProbe) {
            failFirstProbe = false;
            return { running: true, queue: [] };
          }
        }
        return { running: false, queue: [] };
      };

      const started = await engine.start({
        workspacePath: h.repoPath,
        expectedIsolation: 'shared',
        connectionId: 'local-mcp',
        prompt: `D3 round ${round}`,
        requestId: `d3-10r-${round}`,
      });
      await engine.tasks.get(started.taskId).settled;
      engine.isNativeSessionQuiescent = origQuiescent;

      assert.equal(injected, true, `D3 round ${round}: probe injection ran`);
      assert.equal(oldWrites, 0, `D3 round ${round}: ZERO old-round writes`);
      assert.equal(controlWrites, 1, `D3 round ${round}: foreign control succeeded`);

      if (round % 2 === 0) {
        assert.equal(engine.locks.isLocked(h.repoPath), true, `D3 round ${round}: lock held after probe failure`);
        const rec = await engine.reconcileSubmission('local-mcp', started.taskId);
        assert.equal(rec.cleanupSettled, true, `D3 round ${round}: reconcile settles cleanly`);
      }
      assert.equal(engine.locks.isLocked(h.repoPath), false, `D3 round ${round}: lock released cleanly`);
      assert.equal(bus.listenerCount('tools/pre-execute'), baseListeners, `D3 round ${round}: listeners returned to baseline`);
    }
  } finally {
    await h.close();
  }
});

// ============================================================================
// Pre-pack Fix 1 & Fix 2 regressions:
//   Fix 1: Reviewed isolated task -> record cleanup removes candidate ref ->
//          subsequent Store delete succeeds (200) instead of 409 deadlock.
//   Fix 2: deleteIsolatedSlot handles absent slot & corrupted null slot entry
//          without throwing TypeError.
// ============================================================================

test('Fix 1 & Fix 2: reviewed record cleanup unblocks Store delete and deleteIsolatedSlot guards absent/corrupted slots', async () => {
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    executionControl: true,
    async onFollowup({ cwd, emit }) {
      await writeRepoFile(cwd, 'fix1-change.js', 'export const fix1 = 1;\n');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });
  try {
    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'Fix 1 + Fix 2 verification',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
    });
    const view = await h.waitForSettled(started.taskId);
    const repoDir = dirname(view.placement.slotPath);
    const slotId = view.placement.slotId;

    await h.engine.recordHostReview({
      connectionId: 'local-mcp',
      taskId: started.taskId,
      decision: 'changes-requested',
      note: 'reject before record cleanup',
    });

    // Fix 2a: absent slot-9 rejects with structured PlacementError (not TypeError)
    await assert.rejects(
      () => deleteIsolatedSlot(h.engine.slotPool, repoDir, 'slot-9'),
      (err) => err?.code === 'ISOLATION_CLEANUP_INVALID' && !(err instanceof TypeError),
    );

    // Fix 2b: corrupted null slot entry rejects with structured PlacementError (not TypeError)
    const slotsPath = join(repoDir, 'slots.json');
    const originalSlots = await readFile(slotsPath, 'utf8');
    const corrupted = JSON.parse(originalSlots);
    corrupted.slots[slotId] = null;
    await writeFile(slotsPath, JSON.stringify(corrupted, null, 2), 'utf8');
    await assert.rejects(
      () => deleteIsolatedSlot(h.engine.slotPool, repoDir, slotId),
      (err) => (err?.code === 'ISOLATION_CLEANUP_INVALID' || err?.code === 'ISOLATION_SLOT_IN_USE') && !(err instanceof TypeError),
    );
    await writeFile(slotsPath, originalSlots, 'utf8');

    // Fix 1: cleanup reviewed task record -> candidate ref cleaned -> Store delete returns 200!
    const routes = wrapUserPlaneRoutes({
      settings: h.settings,
      engine: h.engine,
      history: h.history,
      dataDir: h.dataDir,
    });
    const cleanupRoute = routes.find((r) => r.path === `${USER_PLANE_PREFIX}/tasks/cleanup`);
    const delStoreRoute = routes.find((r) => r.path === `${USER_PLANE_PREFIX}/isolation/store/delete`);

    const rCleanup = await cleanupRoute.fetch(new Request('http://localhost/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true, chains: [{ chainId: started.taskId, taskIds: [started.taskId] }] }),
    }));
    assert.equal(rCleanup.status, 200, 'reviewed record cleanup succeeds');

    const rDelStore = await delStoreRoute.fetch(new Request('http://localhost/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoDir, confirm: true }),
    }));
    assert.equal(rDelStore.status, 200, 'Store delete succeeds after reviewed record cleanup (no 409 deadlock)');
  } finally {
    await h.close();
  }
});
