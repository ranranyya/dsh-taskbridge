// Test17 Second-Edition Rework Counterexamples: D1, D1a, D2 (20-case matrix), D2a, D3.
// First executed on D0 to lock down exact reproduction evidence, then used as permanent regression gates.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { JobEngine, JOB_CODES, TASK_STATES } from '../src/jobs/engine.js';
import { HistoryStore } from '../src/jobs/history.js';
import { WorkspaceLocks } from '../src/workspace/locks.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';

function makeEventBus() {
  const map = new Map();
  return {
    map,
    listenerCount(event) {
      return (map.get(event) ?? []).length;
    },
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

function makeSharedPolicyServices(bus, sessionCwd) {
  let preset = null;
  let approvalPolicy = 'ask';
  let sandboxMode = 'workspace-write';
  return {
    ctx: bus,
    permissionPresets: {
      catalog: () => ({ options: [{ value: 'auto', label: 'Auto' }, { value: 'danger-full-access', label: 'Full' }] }),
      current: () => preset,
      set: (_session, id) => {
        preset = id;
        if (id === 'auto' || id === 'danger-full-access') sandboxMode = 'danger-full-access';
      },
    },
    sandboxPolicy: {
      resolve: ({ session }) => ({ mode: sandboxMode, workspaceRoot: session?.header?.cwd ?? sessionCwd }),
    },
    approval: {
      effectivePolicy: () => approvalPolicy,
      overrideOf: () => approvalPolicy,
      setApprovalPolicy: (_session, p) => { approvalPolicy = p; },
    },
    agentTeams: {
      enabled: false,
      async setEnabled(_a, v) { this.enabled = v; },
      isEnabled() { return this.enabled; },
    },
  };
}

async function withTimeout(promise, ms, label) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms: ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ============================================================================
// D1 (P0): Recovery persistence still in-flight MUST NOT expose review-delivery
// or allow live review/promotion until final save commits durably.
// ============================================================================

test('D1: recovery final history.save in-flight blocks review-delivery and promotion until durable commit (success, fail, delayed)', async () => {
  const runScenario = async (mode) => {
    let blockRelease = true;
    const saveEntered = Promise.withResolvers();
    const saveGate = Promise.withResolvers();
    let pauseNextRecoverySave = false;
    let pausedSaveTriggered = false;
    let slotReleaseSuccesses = 0;
    let promoteCalls = 0;

    const h = await createRealEngineHarness({
      isolation: 'isolated',
      executionControl: true,
      maxParallelism: 2,
      async onFollowup({ cwd, emit }) {
        await writeFile(join(cwd, 'review-now.js'), 'export const premature = true;\n', 'utf8');
        emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
        emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
      },
    });
    try {
      const { engine, history } = h;
      const origAssert = engine.slotPool.assertNativeIdle.bind(engine.slotPool);
      engine.slotPool.assertNativeIdle = async (slotPath, ownerId) => {
        if (ownerId && blockRelease) throw new Error('still active');
        return await origAssert(slotPath, ownerId);
      };

      const origPlacementFor = engine.placementFor.bind(engine);
      engine.placementFor = (placementMode) => {
        const p = origPlacementFor(placementMode);
        if (placementMode === 'isolated') {
          const origRel = p.release.bind(p);
          p.release = async (...args) => {
            const res = await origRel(...args);
            if (res === true) slotReleaseSuccesses += 1;
            return res;
          };
          const origPro = p.promote.bind(p);
          p.promote = async (...args) => {
            promoteCalls += 1;
            return await origPro(...args);
          };
        }
        return p;
      };

      const origSave = history.save.bind(history);
      history.save = async (record) => {
        if (pauseNextRecoverySave && record?.cleanupSettled === true && !record?.hostAcceptance) {
          pauseNextRecoverySave = false;
          pausedSaveTriggered = true;
          saveEntered.resolve(record);
          await saveGate.promise;
          if (mode === 'save-fail') {
            throw new Error('simulated recovery final save EIO');
          }
        }
        return await origSave(record);
      };

      const started = await engine.start({
        workspacePath: h.repoPath,
        prompt: `D1 ${mode}`,
        expectedIsolation: 'isolated',
        connectionId: 'local-mcp',
        requestId: `d1-${mode}`,
      });
      await engine.tasks.get(started.taskId).settled;

      const beforeView = engine.get(started.taskId);
      assert.equal(beforeView.cleanupSettled, false);
      const cand = beforeView.diff?.candidate?.digest ?? null;
      assert.ok(cand, 'candidate digest must exist');

      // Allow slot release, pause recovery's final durable save.
      blockRelease = false;
      pauseNextRecoverySave = true;
      const reconcilePromise = engine.reconcileSubmission('local-mcp', started.taskId);

      await withTimeout(saveEntered.promise, 5000, `D1(${mode}) recovery save entered`);
      assert.equal(pausedSaveTriggered, true);

      // Confirm disk is STILL cleanupSettled: false while final save is paused.
      const diskRows = await history.load();
      const diskRow = diskRows.find((r) => r.taskId === started.taskId);
      assert.equal(diskRow?.cleanupSettled, false, `D1(${mode}): disk row must still have cleanupSettled=false while save paused`);

      // Live view & observation summary MUST NOT claim cleanupSettled or nextAction=review-delivery.
      const duringView = engine.get(started.taskId);
      const duringObs = engine.observationSummary(engine.tasks.get(started.taskId));
      assert.notEqual(duringView.cleanupSettled, true, `D1(${mode}): live view must not expose cleanupSettled=true before save returns`);
      assert.notEqual(duringView.nextAction, 'review-delivery', `D1(${mode}): live view must not suggest review-delivery before save returns`);
      assert.notEqual(duringObs.cleanupSettled, true, `D1(${mode}): observationSummary must not expose cleanupSettled=true before save returns`);

      // Attempt accept while save is paused — MUST NOT promote during pause!
      const reviewReq = {
        connectionId: 'local-mcp',
        taskId: started.taskId,
        decision: 'accepted',
        note: `accept during ${mode}`,
        candidate: cand,
      };

      if (mode === 'save-fail') {
        // When the in-flight save fails, accept MUST fail and source repo MUST stay clean.
        const acceptPromise = engine.recordHostReview(reviewReq);
        // Yield microtasks so accept runs while save is still blocked
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(promoteCalls, 0, 'D1(save-fail): zero promote calls while save paused');
        await assert.rejects(() => readFile(join(h.repoPath, 'review-now.js'), 'utf8'), { code: 'ENOENT' });

        saveGate.resolve();
        await reconcilePromise;
        await assert.rejects(() => acceptPromise, (err) => Boolean(err?.code));
        assert.equal(promoteCalls, 0, 'D1(save-fail): zero promote calls after save failure');
        await assert.rejects(() => readFile(join(h.repoPath, 'review-now.js'), 'utf8'), { code: 'ENOENT' });

        // Retry reconcile now succeeds by only repairing persistence without re-releasing slot!
        const releasesBeforeRepair = slotReleaseSuccesses;
        const repaired = await engine.reconcileSubmission('local-mcp', started.taskId);
        assert.equal(repaired.cleanupSettled, true);
        assert.equal(slotReleaseSuccesses, releasesBeforeRepair, 'D1(save-fail): persistence repair must not re-release slot');

        // Now acceptance succeeds cleanly once, replay is idempotent (promoteCalls === 1), conflict rejected.
        const accepted = await engine.recordHostReview(reviewReq);
        assert.equal(accepted.promotion?.applied, true);
        assert.equal(accepted.reviewPersistence?.state, 'saved');
        assert.equal(promoteCalls, 1);

        const replay = await engine.recordHostReview(reviewReq);
        assert.equal(replay.reviewPersistence?.state, 'saved');
        assert.equal(promoteCalls, 1, 'D1(save-fail): replay must not promote twice');

        await assert.rejects(
          () => engine.recordHostReview({ connectionId: 'local-mcp', taskId: started.taskId, decision: 'changes-requested', note: 'conflict', candidate: cand }),
          (err) => err?.code === JOB_CODES.reviewNotReviewable || err?.code === JOB_CODES.reviewConflict,
        );
        assert.equal(promoteCalls, 1);
      } else if (mode === 'save-success') {
        // Attempt accept while paused: must not promote before saveGate resolves.
        let acceptDone = false;
        const acceptPromise = engine.recordHostReview(reviewReq)
          .then((res) => { acceptDone = true; return { ok: true, res }; })
          .catch((err) => { acceptDone = true; return { ok: false, err }; });

        await new Promise((r) => setTimeout(r, 30));
        assert.equal(promoteCalls, 0, 'D1(save-success): promote MUST NOT run while recovery final save is in-flight');
        await assert.rejects(() => readFile(join(h.repoPath, 'review-now.js'), 'utf8'), { code: 'ENOENT' });

        // Release gate -> recovery finishes cleanly.
        saveGate.resolve();
        const rec = await reconcilePromise;
        assert.equal(rec.cleanupSettled, true);
        const acceptOutcome = await acceptPromise;
        assert.equal(acceptDone, true);
        // Either accept waited for settlement and promoted after save, or rejected with reviewNotReviewable while in-flight.
        if (!acceptOutcome.ok) {
          assert.equal(acceptOutcome.err?.code, JOB_CODES.reviewNotReviewable);
          const accepted = await engine.recordHostReview(reviewReq);
          assert.equal(accepted.promotion?.applied, true);
          assert.equal(accepted.reviewPersistence?.state, 'saved');
        } else {
          assert.equal(acceptOutcome.res.promotion?.applied, true);
          assert.equal(acceptOutcome.res.reviewPersistence?.state, 'saved');
        }
        assert.equal(promoteCalls, 1, 'D1(save-success): exactly 1 physical promotion');
        const replayed = await engine.recordHostReview(reviewReq);
        assert.equal(replayed.reviewPersistence?.state, 'saved');
        assert.equal(promoteCalls, 1);
      } else if (mode === 'concurrent-reject-and-cancel') {
        // Concurrent reject & cancel while paused must not mutate acceptance or release early.
        const rejectAttempt = engine.recordHostReview({
          connectionId: 'local-mcp',
          taskId: started.taskId,
          decision: 'changes-requested',
          note: 'reject while saving',
          candidate: cand,
        }).then((res) => ({ ok: true, res })).catch((err) => ({ ok: false, err }));
        const cancelAttempt = engine.cancel(started.taskId, 'request', { connectionId: 'local-mcp' }).catch((err) => ({ err }));

        await new Promise((r) => setTimeout(r, 30));
        assert.equal(promoteCalls, 0);
        const diskStill = (await history.load()).find((r) => r.taskId === started.taskId);
        assert.equal(diskStill?.hostAcceptance ?? null, null, 'D1(reject): no review saved while final recovery save paused');

        saveGate.resolve();
        await reconcilePromise;
        await cancelAttempt;
        const rejectRes = await rejectAttempt;
        if (!rejectRes.ok) {
          assert.equal(rejectRes.err?.code, JOB_CODES.reviewNotReviewable);
        }
        assert.equal(promoteCalls, 0);
      }
    } finally {
      blockRelease = false;
      saveGate.resolve();
      await h.close();
    }
  };

  await runScenario('save-success');
  await runScenario('save-fail');
  await runScenario('concurrent-reject-and-cancel');
});

// ============================================================================
// D1a: Short-circuit return on already-settled task must NOT leak
// `task.settlementAttempt` (or leave dangling in-flight promise).
// ============================================================================

test('D1a: reconcileTaskStop on already-settled task clears settlementAttempt and keeps review reachable', async () => {
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    executionControl: true,
    maxParallelism: 2,
    async onFollowup({ cwd, emit }) {
      await writeFile(join(cwd, 'd1a-ok.js'), 'export const ok = true;\n', 'utf8');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });
  try {
    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'D1a already settled',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      requestId: 'd1a-settled',
    });
    const task = h.engine.tasks.get(started.taskId);
    await task.settled;
    assert.equal(task.settlementAttempt, null, 'D1a: settlementAttempt must be null after initial exit');

    const r1 = await h.engine.reconcileTaskStop(started.taskId);
    assert.equal(r1.settled, true);
    assert.equal(task.settlementAttempt, null, 'D1a: settlementAttempt MUST be null after first short-circuit reconcileTaskStop');

    const r2 = await h.engine.reconcileTaskStop(started.taskId);
    assert.equal(r2.settled, true);
    assert.equal(task.settlementAttempt, null, 'D1a: settlementAttempt MUST be null after second short-circuit reconcileTaskStop');

    // Subsequent review must still be reachable and succeed cleanly.
    const cand = h.engine.get(started.taskId).diff?.candidate?.digest;
    const accepted = await h.engine.recordHostReview({
      connectionId: 'local-mcp',
      taskId: started.taskId,
      decision: 'accepted',
      note: 'accept after repeated reconcile',
      candidate: cand,
    });
    assert.equal(accepted.promotion?.applied, true);
    assert.equal(accepted.reviewPersistence?.state, 'saved');
  } finally {
    await h.close();
  }
});

// ============================================================================
// D2 (P0): Historical 5x4 = 20 table-driven stop/cleanup evidence matrix
// ============================================================================

test('D2: 5x4 historical stop/cleanup evidence matrix never fabricates cleanupSettled or bypasses occupied/unreadable slots', async () => {
  const shapes = ['native-only', 'cleanup-only', 'both-missing', 'conflict', 'both-true'];
  const slotStates = ['owner-held', 'read-error', 'released', 'reused-by-other'];

  const expectedAllow = {
    'native-only': { 'owner-held': false, 'read-error': false, 'released': true, 'reused-by-other': true },
    'cleanup-only': { 'owner-held': false, 'read-error': false, 'released': true, 'reused-by-other': true },
    'both-missing': { 'owner-held': false, 'read-error': false, 'released': true, 'reused-by-other': true },
    'conflict': { 'owner-held': false, 'read-error': false, 'released': false, 'reused-by-other': false },
    'both-true': { 'owner-held': false, 'read-error': false, 'released': true, 'reused-by-other': true },
  };

  for (const shape of shapes) {
    for (const slotState of slotStates) {
      let blockRelease = slotState === 'owner-held';
      let slotReleaseCallsAfterRestart = 0;
      let followTurn = 0;
      const h = await createRealEngineHarness({
        isolation: 'isolated',
        executionControl: true,
        maxParallelism: 1,
        async onFollowup({ cwd, emit }) {
          followTurn += 1;
          await writeFile(join(cwd, `d2-${followTurn}.js`), `export const turn = ${followTurn};\n`, 'utf8');
          emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
          emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
        },
      });
      let restarted = null;
      try {
        const origAssert = h.engine.slotPool.assertNativeIdle.bind(h.engine.slotPool);
        h.engine.slotPool.assertNativeIdle = async (slotPath, ownerId) => {
          if (ownerId && blockRelease) throw new Error('still active');
          return await origAssert(slotPath, ownerId);
        };

        const started = await h.engine.start({
          workspacePath: h.repoPath,
          prompt: `D2 ${shape} / ${slotState}`,
          expectedIsolation: 'isolated',
          connectionId: 'local-mcp',
          requestId: `d2-${shape}-${slotState}`,
        });
        await h.engine.tasks.get(started.taskId).settled;
        const cand = h.engine.get(started.taskId).diff?.candidate?.digest ?? null;
        assert.ok(cand);

        // If testing `reused-by-other`, start a legitimate second task that reuses the same slot
        // and write REAL `slots.json` metadata (NO stubbing getSlot!).
        let reuserTaskId = null;
        if (slotState === 'reused-by-other') {
          blockRelease = true; // hold slot under reuser!
          const started2 = await h.engine.start({
            workspacePath: h.repoPath,
            prompt: `D2 reuser ${shape}`,
            expectedIsolation: 'isolated',
            connectionId: 'local-mcp',
            requestId: `d2-reuser-${shape}`,
          });
          reuserTaskId = started2.taskId;
          await h.engine.tasks.get(started2.taskId).settled;
          const slotPath = h.engine.get(started.taskId).placement?.slotPath;
          const slotId = h.engine.get(started.taskId).placement?.slotId;
          const slotsFile = join(slotPath, '..', 'slots.json');
          const slotsDoc = JSON.parse(await readFile(slotsFile, 'utf8'));
          if (slotsDoc.slots?.[slotId]) {
            slotsDoc.slots[slotId].state = 'leased';
            slotsDoc.slots[slotId].leasedBy = reuserTaskId;
            delete slotsDoc.slots[slotId].stopUnconfirmed;
            delete slotsDoc.slots[slotId].nativePending;
            await writeFile(slotsFile, JSON.stringify(slotsDoc, null, 2), 'utf8');
          }
        }

        // Mutate history.json to the target shape.
        const histPath = join(h.dataDir, 'history.json');
        const rawDoc = JSON.parse(await readFile(histPath, 'utf8'));
        const entry = rawDoc.jobs.find((e) => e.taskId === started.taskId);
        assert.ok(entry);
        delete entry.nativeStopped;
        delete entry.cleanupSettled;
        delete entry.cleanupError;
        delete entry.stopUnconfirmed;
        delete entry.cleanupPersistenceFailed;
        if (shape === 'native-only') {
          entry.nativeStopped = true;
        } else if (shape === 'cleanup-only') {
          entry.cleanupSettled = true;
        } else if (shape === 'both-missing') {
          // both omitted
        } else if (shape === 'conflict') {
          entry.nativeStopped = true;
          entry.cleanupSettled = false;
          entry.stopUnconfirmed = true;
        } else if (shape === 'both-true') {
          entry.nativeStopped = true;
          entry.cleanupSettled = true;
        }
        await writeFile(histPath, JSON.stringify(rawDoc, null, 2), 'utf8');

        const freshHistory = new HistoryStore(h.dataDir);
        restarted = new JobEngine({
          ...h.engine.deps,
          history: freshHistory,
          locks: new WorkspaceLocks(),
          dataDir: h.dataDir,
        });

        // Wrap release to verify historical read & reused-by-other NEVER release the slot!
        const rIso = restarted.placementFor('isolated');
        const rOrigRelease = rIso.release.bind(rIso);
        rIso.release = async (...args) => {
          slotReleaseCallsAfterRestart += 1;
          return await rOrigRelease(...args);
        };

        if (slotState === 'read-error') {
          restarted.slotPool.getSlot = async () => {
            throw new Error('simulated slot metadata EACCES');
          };
        }

        // Read-only lookup MUST NOT call save/update or fabricate cleanupSettled or release slots.
        let historyWrites = 0;
        const origHistSave = freshHistory.save.bind(freshHistory);
        const origHistUpdate = freshHistory.update.bind(freshHistory);
        freshHistory.save = async (...args) => { historyWrites += 1; return await origHistSave(...args); };
        freshHistory.update = async (...args) => { historyWrites += 1; return await origHistUpdate(...args); };

        const readable = await restarted.storedTaskRow(started.taskId, 'local-mcp');
        assert.equal(readable?.taskId, started.taskId);
        const histView = restarted.historyViewOf(readable);
        if (shape === 'native-only') {
          assert.equal(histView.cleanupSettled ?? null, null, 'D2(native-only): historyViewOf must NOT fabricate cleanupSettled=true');
        }
        assert.equal(historyWrites, 0, `D2(${shape}/${slotState}): read-only lookup must not save/update history`);
        assert.equal(slotReleaseCallsAfterRestart, 0, `D2(${shape}/${slotState}): read-only lookup must not release slots`);

        const allow = expectedAllow[shape][slotState];
        if (allow) {
          const res = await restarted.recordHistoricalReview(
            { taskId: started.taskId, connectionId: 'local-mcp' },
            'accepted',
            `D2 accept ${shape}/${slotState}`,
            null,
            undefined,
            { candidate: cand },
          );
          assert.equal(res.promotion?.applied, true, `D2(${shape}/${slotState}): expected allowed acceptance`);
          assert.equal(res.reviewPersistence?.state, 'saved');
          const content = await readFile(join(h.repoPath, 'd2-1.js'), 'utf8');
          assert.match(content, /turn = 1/);
          assert.equal(slotReleaseCallsAfterRestart, 0, `D2(${shape}/${slotState}): review must never release a slot`);
        } else {
          await assert.rejects(
            () => restarted.recordHistoricalReview(
              { taskId: started.taskId, connectionId: 'local-mcp' },
              'accepted',
              `D2 refuse ${shape}/${slotState}`,
              null,
              undefined,
              { candidate: cand },
            ),
            (err) => err?.code === JOB_CODES.nativeNotStopped || err?.code === JOB_CODES.reviewNotReviewable,
            `D2(${shape}/${slotState}): MUST refuse acceptance`,
          );
          await assert.rejects(() => readFile(join(h.repoPath, 'd2-1.js'), 'utf8'), { code: 'ENOENT' });
          assert.equal(slotReleaseCallsAfterRestart, 0);
        }
      } finally {
        blockRelease = false;
        if (restarted) await restarted.dispose();
        await h.close();
      }
    }
  }
});

// ============================================================================
// D2a: Ordinary isolated task with `runId` must resolve slot owner as `taskId`,
// NOT `managedLeaseOwner(connectionId, runId)`.
// ============================================================================

test('D2a: ordinary isolated task with runId resolves slot ownership as taskId (leased-by-owner, not leased-by-other)', async () => {
  let blockRelease = true;
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    executionControl: true,
    maxParallelism: 2,
    async onFollowup({ cwd, emit }) {
      await writeFile(join(cwd, 'd2a-file.js'), 'export const runScoped = true;\n', 'utf8');
      emit({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } });
      emit({ type: 'turn/end', data: { reason: { kind: 'stop' } } });
    },
  });
  let restarted = null;
  try {
    const origAssert = h.engine.slotPool.assertNativeIdle.bind(h.engine.slotPool);
    h.engine.slotPool.assertNativeIdle = async (slotPath, ownerId) => {
      if (ownerId && blockRelease) throw new Error('still active');
      return await origAssert(slotPath, ownerId);
    };

    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'D2a ordinary batch runId',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      runId: 'group1',
      requestId: 'd2a-group1',
    });
    await h.engine.tasks.get(started.taskId).settled;

    const freshHistory = new HistoryStore(h.dataDir);
    restarted = new JobEngine({
      ...h.engine.deps,
      history: freshHistory,
      locks: new WorkspaceLocks(),
      dataDir: h.dataDir,
    });

    const row = await restarted.storedTaskRow(started.taskId, 'local-mcp');
    assert.equal(row.runId, 'group1');

    // With runId still present, inspectHistoricalSlotSettlement MUST recognize leased-by-owner!
    const withRunId = await restarted.inspectHistoricalSlotSettlement(row, { allowRelease: false });
    const withoutRunId = await restarted.inspectHistoricalSlotSettlement({ ...row, runId: null }, { allowRelease: false });
    assert.equal(withoutRunId.state, 'leased-by-owner');
    assert.equal(withRunId.state, 'leased-by-owner', 'D2a: ordinary runId task must resolve owner as taskId, not managedLeaseOwner');

    // Now allow release and reconcile after restart -> must actually release using taskId!
    blockRelease = false;
    const rec = await restarted.reconcileTaskStop(started.taskId, { owner: 'local-mcp' });
    assert.equal(rec.settled, true, 'D2a: post-restart reconcile must release ordinary runId slot');
  } finally {
    blockRelease = false;
    if (restarted) await restarted.dispose();
    await h.close();
  }
});

// ============================================================================
// D3 (P1): Shared mode stop-to-lock-handoff must keep one continuous fence
// with ZERO late tool writes between runner recheck and final lock release.
// ============================================================================

test('D3: shared mode keeps continuous round stop fence across final check and lock release, blocking late old-round tool writes', async () => {
  const bus = makeEventBus();
  const h = await createRealEngineHarness({
    isolation: 'shared',
    executionControl: true,
    policyServices: makeSharedPolicyServices(bus, process.cwd()),
  });

  try {
    const { engine, sessionController: ctrl } = h;
    // Wire every resolved root agent's ctx to share `bus` for tools/pre-execute while preserving session/event delivery.
    const origResolve = ctrl.resolveAgent.bind(ctrl);
    ctrl.resolveAgent = async (sessionId) => {
      const res = await origResolve(sessionId);
      if (res?.agent) {
        const origOn = res.agent.ctx.on.bind(res.agent.ctx);
        res.agent.ctx = {
          on(event, fn, opts) {
            if (event === 'session/event' || event === 'agent/error') return origOn(event, fn, opts);
            return bus.on(event, fn, opts);
          },
          emit: bus.emit.bind(bus),
        };
        res.agent.status = 'idle';
        res.agent.idle = true;
      }
      return res;
    };

    const registry = engine.deps.agents;
    registry.get = (id) => ctrl.agents.get(id);
    registry.list = () => [...ctrl.agents.values()];

    let lateToolWrites = 0;
    let lateToolAllowed = 0;
    let injectedSessionId = null;
    let injectedDuringFinalCheck = false;
    let failFirstReleaseProbe = true;
    const baseListeners = bus.listenerCount('tools/pre-execute');

    const injectLateTool = async (sessionId, agentId = sessionId) => {
      const agent = ctrl.agents.get(sessionId);
      const exec = {
        tool: 'apply_patch',
        name: 'apply_patch',
        session: agent?.session ?? { id: agentId, header: { cwd: h.repoPath, ...(agentId !== sessionId ? { parentSession: sessionId } : {}) } },
        agent: agentId === sessionId ? agent : { id: agentId, session: { id: agentId, header: { parentSession: sessionId, cwd: h.repoPath } } },
        args: { patch: 'late' },
      };
      let allowed = false;
      try {
        await bus.runPreExecute(exec, async () => {
          allowed = true;
          lateToolAllowed += 1;
          lateToolWrites += 1;
          await writeFile(join(h.repoPath, 'late-event.js'), 'export const leaked = true;\n', 'utf8');
          return { ok: true };
        });
      } catch {
        // Denied by stop fence — expected!
      }
      return allowed;
    };

    ctrl.state = async ({ sessionId }) => {
      // Inject during final quiescence check (both root and descendant) right before lock release!
      if (sessionId && sessionId === injectedSessionId && !injectedDuringFinalCheck) {
        injectedDuringFinalCheck = true;
        await injectLateTool(sessionId, sessionId);
        await injectLateTool(sessionId, `${sessionId}-child`);
        if (failFirstReleaseProbe) {
          failFirstReleaseProbe = false;
          return { running: true, queue: [] };
        }
      }
      return { running: false, queue: [] };
    };

    // Start first shared task.
    const started = await engine.start({
      workspacePath: h.repoPath,
      expectedIsolation: 'shared',
      connectionId: 'local-mcp',
      prompt: 'D3 shared fence test',
      requestId: 'd3-shared-1',
    });
    const task = engine.tasks.get(started.taskId);
    // Capture session id as soon as created
    const origCreate = ctrl.create.bind(ctrl);
    // Already created or creating; wait for settled
    // Poll-free hook: wrap isNativeSessionQuiescent to capture sessionId before ctrl.state runs
    const origQuiescent = engine.isNativeSessionQuiescent.bind(engine);
    engine.isNativeSessionQuiescent = async (sid, ...rest) => {
      if (!injectedSessionId && sid) injectedSessionId = sid;
      return await origQuiescent(sid, ...rest);
    };

    await task.settled;

    // First release probe returned running:true -> lock must STILL be held and fence STILL active!
    assert.equal(injectedDuringFinalCheck, true, 'D3: final check injection must have run');
    assert.equal(engine.locks.isLocked(h.repoPath), true, 'D3: lock must stay held after release refusal');
    assert.equal(lateToolAllowed, 0, 'D3: ZERO old-round tool calls allowed during final check');
    assert.equal(lateToolWrites, 0, 'D3: ZERO late file writes during final check');

    // Inject again AFTER release refusal (lock still held) -> MUST STILL BE BLOCKED!
    await injectLateTool(injectedSessionId, injectedSessionId);
    await injectLateTool(injectedSessionId, `${injectedSessionId}-child`);
    assert.equal(lateToolAllowed, 0, 'D3: ZERO old-round tool calls allowed after release refusal');
    assert.equal(lateToolWrites, 0, 'D3: ZERO late file writes after release refusal');

    // Now reconcile succeeds -> lock released AND fence cleaned up cleanly!
    injectedDuringFinalCheck = false; // inject ONE MORE TIME during the final passing probe right before lock handoff!
    const rec = await engine.reconcileSubmission('local-mcp', started.taskId);
    assert.equal(rec.cleanupSettled, true);
    assert.equal(engine.locks.isLocked(h.repoPath), false, 'D3: lock released after successful reconcile');
    assert.equal(lateToolAllowed, 0, 'D3: ZERO old-round tool calls allowed during final passing check before handoff');
    assert.equal(lateToolWrites, 0, 'D3: ZERO late file writes before handoff');
    await assert.rejects(() => readFile(join(h.repoPath, 'late-event.js'), 'utf8'), { code: 'ENOENT' });

    // Round listeners must be cleaned up back to baseline!
    assert.equal(bus.listenerCount('tools/pre-execute'), baseListeners, 'D3: round pre-execute listeners must return to baseline after handoff');

    // A brand new task on the same repo must work normally!
    const started2 = await engine.start({
      workspacePath: h.repoPath,
      expectedIsolation: 'shared',
      connectionId: 'local-mcp',
      prompt: 'D3 second task after handoff',
      requestId: 'd3-shared-2',
    });
    await engine.tasks.get(started2.taskId).settled;
    assert.equal(engine.get(started2.taskId).cleanupSettled, true);
  } finally {
    await h.close();
  }
});
