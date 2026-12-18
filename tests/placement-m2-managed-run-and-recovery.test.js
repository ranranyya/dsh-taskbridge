// M2 real-Git integration tests (§12.2):
// - K10 managed 3-stage `start-run` on dirty repo + prereview rework branch + `B₀..T₃` review material & promotion
//   + managed final-review conflict continuation preserving `user-only.txt` + slot lease release on terminal state
// - Restart recovery (`reconcileIsolatedSlots` / `RunCoordinator.recover`):
//   retaining intact awaitingHostVerification lease, rejecting broken slot, releasing orphan leases,
//   and K7 historical review (both with and without `candidate`, with redacted paths).

import { managedLeaseOwner, VERIFIED_OWNER } from '../src/jobs/execution-control.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { JobEngine, JOB_CODES, TASK_STATES } from '../src/jobs/engine.js';
import { PlanStore } from '../src/jobs/plan-store.js';
import { RunCoordinator } from '../src/jobs/run-coordinator.js';
import { ExecutionControl, executionIdentity } from '../src/jobs/execution-control.js';
import { captureBaselineConfigSnapshot } from '../src/runtime/verification-policy.js';
import { normalizeVerificationPlan } from '../src/runtime/verification.js';
import { captureContentSnapshot } from '../src/workspace/audit.js';
import { PLACEMENT_CODES } from '../src/workspace/placement/index.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { pathExists, writeRepoFile } from './helpers/placement-git.js';

async function waitForRunStatus(coordinator, owner, runId, targetStatuses, timeoutMs = 20_000) {
  const wanted = new Set(Array.isArray(targetStatuses) ? targetStatuses : [targetStatuses]);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { run } = await coordinator.read(owner, runId);
    if (wanted.has(run.status)) return run;
    await coordinator.observe(owner, { runId }, 250).catch(() => {});
  }
  const { run } = await coordinator.read(owner, runId);
  throw new Error(`timed out waiting for run ${runId} to enter [${[...wanted].join(',')}], stayed in ${run.status} (${JSON.stringify(run.block)})`);
}

test('K10 managed 3-stage run on dirty repo: single slot lease, prereview rework branch, B0..T3 final diff & promote, and final conflict continuation preserving user-only.txt', async () => {
  let step = 0;
  const observedCwds = [];

  const h = await createRealEngineHarness({
    executionControl: true,
    files: {
      's1.js': 'export const s1 = 0;\n',
      's2.js': 'export const s2 = 0;\n',
      's3.js': 'line1\nexport const s3 = 0;\nline3\n',
      'pre-dirty.txt': 'committed-v1\n',
      'stage.test.js': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('stage check passes', () => { assert.equal(1 + 1, 2); });",
        '',
      ].join('\n'),
    },
    onFollowup: async ({ cwd, message, emit }) => {
      step += 1;
      observedCwds.push(cwd);
      if (step === 1) {
        // T-RUN-BOUNDARY: the first attempt must survive rework and the final conflict child.
        emit({ type: 'tool/call', data: { callId: 'early', name: 'edit_file',
          arguments: JSON.stringify({ path: join(h.repoPath, 's1.js') }) } });
        // Stage 1 initial attempt.
        await writeRepoFile(cwd, 's1.js', 'export const s1 = 1;\n');
        return 'stage 1 initial';
      }
      if (step === 2) {
        // Stage 1 rework after prereview changes-requested.
        await writeRepoFile(cwd, 's1.js', 'export const s1 = 11;\n');
        return 'stage 1 reworked';
      }
      if (step === 3) {
        // Stage 2 builds in-place on Stage 1's work!
        assert.equal(await readFile(join(cwd, 's1.js'), 'utf8'), 'export const s1 = 11;\n');
        await writeRepoFile(cwd, 's2.js', 'export const s2 = 22;\n');
        return 'stage 2 done';
      }
      if (step === 4) {
        // Stage 3 builds in-place on Stage 1 + Stage 2!
        assert.equal(await readFile(join(cwd, 's1.js'), 'utf8'), 'export const s1 = 11;\n');
        assert.equal(await readFile(join(cwd, 's2.js'), 'utf8'), 'export const s2 = 22;\n');
        await writeRepoFile(cwd, 's3.js', 'line1\nexport const s3 = 33;\nline3\n');
        return 'stage 3 done';
      }
      // Step 5: final-review conflict continuation (host launched continueFromTaskId on final stage task).
      assert.equal(await pathExists(join(cwd, 'user-only.txt')), true, 'managed final conflict continuation must keep user-only.txt');
      assert.equal(await readFile(join(cwd, 's1.js'), 'utf8'), 'export const s1 = 11;\n', 'stage 1 edit must survive conflict overlay');
      assert.equal(await readFile(join(cwd, 's2.js'), 'utf8'), 'export const s2 = 22;\n', 'stage 2 edit must survive conflict overlay');
      const s3Raw = await readFile(join(cwd, 's3.js'), 'utf8');
      if (step === 7) {
        assert.match(s3Raw, /merged user/u);
        await writeRepoFile(cwd, 'rework.txt', 'fixed');
        return 'reworked after changes requested';
      }
      assert.match(s3Raw, /<<<<<<<[\s\S]*=======[\s\S]*>>>>>>>/u, 's3.js must have conflict markers');
      await writeRepoFile(cwd, 's3.js', 'line1\nexport const s3 = 3300; // merged user+worker\nline3\n');
      return 'resolved managed final conflict';
    },
  });

  const plans = new PlanStore(h.dataDir);
  h.deps.plans = plans;
  h.engine.plans = plans;
  const coordinator = new RunCoordinator({
    engine: h.engine,
    plans,
    executionControl: h.deps.executionControl,
    logger: { info() {}, warn() {} },
  });
  h.deps.runCoordinator = coordinator;

  try {
    // Dirty source S BEFORE starting the managed run (must NOT trigger false baseline drift on dirty repo!).
    await writeRepoFile(h.repoPath, 'pre-dirty.txt', 'user-preexisting-dirty-edit\n');

    const owner = 'local-mcp:claude-code';
    const { nodes } = await plans.create({
      connectionId: owner,
      workspacePath: h.repoPath,
      nodes: [
        { title: '3-stage isolated plan', key: 'root', goalDescription: 'Verify K10 multi-stage isolated run' },
        { title: 'Stage 1', parentKey: 'root' },
        { title: 'Stage 2', parentKey: 'root' },
        { title: 'Stage 3', parentKey: 'root' },
      ],
    });
    const [rootNode, st1, st2, st3] = nodes;

    const check = [{ argv: ['node', '--test', 'stage.test.js'], minPassed: 1 }];
    const runId = 'isolated-3stage-run';
    await coordinator.start(owner, {
      runId,
      planId: rootNode.nodeId,
      workspacePath: h.repoPath,
      flash: true,
      integrationChecks: check,
      stages: [
        { nodeId: st1.nodeId, prompt: 'Implement stage 1', verificationPlan: check, prereview: true },
        { nodeId: st2.nodeId, prompt: 'Implement stage 2', verificationPlan: check, prereview: false },
        { nodeId: st3.nodeId, prompt: 'Implement stage 3', verificationPlan: check, prereview: false },
      ],
    });

    // Wait for Stage 1 to hit intermediate prereview gate (`needs-prereview`).
    const atPre1 = await waitForRunStatus(coordinator, owner, runId, 'needs-prereview');
    assert.equal(atPre1.placement?.mode, 'isolated');
    assert.match(atPre1.placement.base, /^[0-9a-f]{40}$/u);
    const repoDir = dirname(atPre1.placement.storePath);

    // RunCoordinator MUST still hold the run-level SlotPool occupancy lease across stages!
    assert.equal(
      await h.engine.slotPool.isSlotLeasedBy(repoDir, atPre1.placement.slotId, managedLeaseOwner(owner, runId)),
      true,
      'coordinator must hold runId slot occupancy lease during multi-stage run',
    );
    // Another unrelated task on the same repo must be blocked while the run holds the slot.
    await assert.rejects(
      () => h.engine.start({ workspacePath: h.repoPath, prompt: 'Competing task' }),
      (err) => err.code === JOB_CODES.busy,
    );

    // Request rework on Stage 1 via prereview -> exercises managed repair branch (`repairFrom` + `[MANAGED_RUN_PLACEMENT]`).
    const mat1 = await coordinator.material(owner, runId, atPre1.review.eventId);
    await coordinator.prereview(owner, {
      runId,
      eventId: atPre1.review.eventId,
      candidate: atPre1.candidate,
      nodeId: st1.nodeId,
      taskId: atPre1.taskId,
      key: mat1.key,
      verdict: 'changes-requested',
      findings: [{ location: 's1.js:1', condition: 's1 should be 11', check: 'node --test stage.test.js' }],
    });

    const atPre1Rework = await waitForRunStatus(coordinator, owner, runId, 'needs-prereview');
    assert.equal(atPre1Rework.attempt, 1);
    const mat1Rework = await coordinator.material(owner, runId, atPre1Rework.review.eventId);
    assert.match(mat1Rework.patch, /\+export const s1 = 11;/u);

    // Pass Stage 1 rework -> automatically drives Stage 2 and Stage 3 in-place -> reaches final advisory prereview -> `ready`!
    await coordinator.prereview(owner, {
      runId,
      eventId: atPre1Rework.review.eventId,
      candidate: atPre1Rework.candidate,
      nodeId: st1.nodeId,
      taskId: atPre1Rework.taskId,
      key: mat1Rework.key,
      verdict: 'pass',
      findings: [],
    });

    let readyRun = await waitForRunStatus(coordinator, owner, runId, ['needs-prereview', 'ready']);
    if (readyRun.status === 'needs-prereview' && readyRun.review?.kind === 'final') {
      const matFinal = await coordinator.material(owner, runId, readyRun.review.eventId);
      assert.match(matFinal.patch, /\+export const s1 = 11;/u);
      assert.match(matFinal.patch, /\+export const s2 = 22;/u);
      assert.match(matFinal.patch, /\+export const s3 = 33;/u);
      await coordinator.prereview(owner, {
        runId,
        eventId: readyRun.review.eventId,
        candidate: readyRun.candidate,
        nodeId: st3.nodeId,
        taskId: readyRun.taskId,
        key: matFinal.key,
        verdict: 'pass',
        findings: [],
      });
      readyRun = await waitForRunStatus(coordinator, owner, runId, 'ready');
    }
    assert.equal(readyRun.completed.length, 3);
    // All 4 executions (stage 1, rework, stage 2, stage 3) ran in the EXACT same isolated slot!
    assert.equal(new Set(observedCwds).size, 1, 'all managed stages and rework must reuse one slot');
    // Terminal `ready` state releases the run-level slot occupancy lease!
    assert.equal(
      await h.engine.slotPool.isSlotLeasedBy(repoDir, readyRun.placement.slotId, managedLeaseOwner(owner, runId)),
      false,
      'run-level slot occupancy lease must be released once run reaches terminal ready',
    );

    // Final review material MUST cover cumulative B₀..T₃ (all 3 stages, zero dropped early stages!).
    const finalMaterial = await h.engine.runReviewMaterial(readyRun.taskId, owner, readyRun.candidate);
    assert.equal(finalMaterial.baseHead, readyRun.placement.base);
    assert.match(finalMaterial.patch, /\+export const s1 = 11;/u);
    assert.match(finalMaterial.patch, /\+export const s2 = 22;/u);
    assert.match(finalMaterial.patch, /\+export const s3 = 33;/u);

    // Source S is still completely untouched prior to acceptance!
    assert.equal(await readFile(join(h.repoPath, 's1.js'), 'utf8'), 'export const s1 = 0;\n');
    assert.equal(await readFile(join(h.repoPath, 'pre-dirty.txt'), 'utf8'), 'user-preexisting-dirty-edit\n');

    await assert.rejects(() => h.engine.recordHostReview({
      taskId: readyRun.taskId, connectionId: owner, decision: 'accepted', candidate: readyRun.candidate,
      note: 'unacknowledged early boundary',
    }), err => err.code === 'JOB_BOUNDARY_VIOLATION' && !!err.details.boundaryViolations[0].taskId);
    // Now test managed final-review conflict continuation (E27, E32):
    // User concurrently modifies s3.js line 2 AND creates brand-new `user-only.txt` on S.
    await writeRepoFile(h.repoPath, 's3.js', 'line1\nexport const s3 = 999; // user edit\nline3\n');
    await writeRepoFile(h.repoPath, 'user-only.txt', 'user added during managed run\n');

    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: readyRun.taskId,
        connectionId: owner,
        decision: 'accepted',
        candidate: readyRun.candidate,
        acknowledgeBoundaryViolation: true,
        note: 'Try accepting managed final stage',
      }),
      (err) => err.code === PLACEMENT_CODES.promotionConflict
        && err.details?.conflictingPaths?.includes('s3.js'),
    );

    // Host resolves final conflict via continueFromTaskId on readyRun.taskId.
    const fixTask = await h.engine.start({
      [VERIFIED_OWNER]: owner,
      workspacePath: h.repoPath,
      prompt: 'Resolve final conflict in s3.js',
      continueFromTaskId: readyRun.taskId,
      verificationPlan: check,
    });
    let fixSettled = await h.waitForSettled(fixTask.taskId);
    assert.equal(
      fixSettled.state,
      TASK_STATES.awaitingHostReview,
      `fixTask failed: ${JSON.stringify({ error: fixSettled.error, verification: fixSettled.execution?.verification })}`,
    );
    assert.equal(fixSettled.placement?.conflictContext?.parentTaskId, readyRun.taskId);

    // NEW-03: a second concurrent edit conflicts with C1. Rework C2
    // without another conflict and verify the actual C3 becomes the final task.
    await writeRepoFile(h.repoPath, 's3.js', 'line1\nsecond concurrent edit\nline3\n');
    await assert.rejects(h.engine.recordHostReview({
      taskId: fixSettled.taskId, connectionId: owner, decision: 'accepted',
      candidate: fixSettled.diff.candidate.digest, acknowledgeBoundaryViolation: true, note: 'C1',
    }), err => err.code === PLACEMENT_CODES.promotionConflict);
    for (const round of [2, 3]) {
      const parent = fixSettled.taskId;
      const next = await h.engine.start({
        [VERIFIED_OWNER]: owner,
        workspacePath: h.repoPath, prompt: 'repair final ' + round, continueFromTaskId: parent,
      });
      fixSettled = await h.waitForSettled(next.taskId);
      assert.equal(fixSettled.state, TASK_STATES.awaitingHostReview, JSON.stringify(fixSettled.error));
      assert.equal(fixSettled.placement.conflictContext.rootFinalTaskId, readyRun.taskId);
      assert.equal(fixSettled.placement.conflictContext.parentTaskId, parent);
      assert.equal(fixSettled.execution.verification.status, 'passed');
      if (round === 2) {
        await h.engine.recordHostReview({
          taskId: fixSettled.taskId, connectionId: owner, decision: 'changes-requested', note: 'please rework',
        });
      }
    }
    const finalAccepted = await h.engine.recordHostReview({
      taskId: fixSettled.taskId,
      connectionId: owner,
      decision: 'accepted',
      candidate: fixSettled.diff.candidate.digest,
      acknowledgeBoundaryViolation: true,
      note: 'Accept resolved managed conflict continuation',
    });
    assert.equal(finalAccepted.promotion?.applied, true);
    assert.equal(await readFile(join(h.repoPath, 'rework.txt'), 'utf8'), 'fixed');
    assert.equal(fixSettled.placement.boundaryViolations.length, 1);
    assert.equal(finalAccepted.hostAcceptance.boundaryViolationAcknowledged, true);
    assert.equal(fixSettled.runId, readyRun.runId);
    assert.equal(fixSettled.managedRun, true);
    const reviewedRun = await coordinator.control.read(state => state.runs[executionIdentity(owner, readyRun.runId)]);
    assert.equal(reviewedRun.finalReviewTaskId, fixSettled.taskId);
    assert.equal(reviewedRun.finalReviewDecision, 'accepted');
    assert.ok(reviewedRun.finalReviewRecordedAt);

    // Source S now contains ALL 3 stages + pre-existing dirty edit + brand-new user-only.txt!
    assert.equal(await readFile(join(h.repoPath, 's1.js'), 'utf8'), 'export const s1 = 11;\n');
    assert.equal(await readFile(join(h.repoPath, 's2.js'), 'utf8'), 'export const s2 = 22;\n');
    assert.equal(await readFile(join(h.repoPath, 's3.js'), 'utf8'), 'line1\nexport const s3 = 3300; // merged user+worker\nline3\n');
    assert.equal(await readFile(join(h.repoPath, 'pre-dirty.txt'), 'utf8'), 'user-preexisting-dirty-edit\n');
    assert.equal(await readFile(join(h.repoPath, 'user-only.txt'), 'utf8'), 'user added during managed run\n');
  } finally {
    coordinator.dispose();
    await h.close();
  }
});

test('Restart recovery: retains intact awaitingHostVerification lease, rejects broken slot, frees orphan leases, and completes K7 redacted historical review with & without candidate', async () => {
  let round = 0;
  const h = await createRealEngineHarness({
    executionControl: true,
    files: {
      'app.js': 'export const v = 1;\n',
      'smoke.test.js': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('ok', () => { assert.equal(2 + 2, 4); });",
        '',
      ].join('\n'),
    },
    onFollowup: async ({ cwd }) => {
      round += 1;
      await writeRepoFile(cwd, 'app.js', `export const v = ${round + 10};\n`);
      return `round ${round}`;
    },
  });

  try {
    // 1. Run a verified task (with candidate) -> place into awaiting-host-verification holding slot-1 lease.
    const t1 = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'Verified delivery waiting for host verification',
      verificationPlan: [{ argv: ['node', '--test', 'smoke.test.js'] }],
    });
    const s1 = await h.waitForSettled(t1.taskId);
    const repoDir = dirname(s1.placement.storePath);
    const slotPath = s1.executionWorkspacePath;
    const plan = normalizeVerificationPlan([{ argv: ['node', '--test', 'smoke.test.js'] }]);
    const planDigest = executionIdentity(plan);
    const candSnap = await captureContentSnapshot(h.deps, slotPath);
    const inputSnap = await captureContentSnapshot(h.deps, slotPath, plan[0]);
    const configDigest = executionIdentity(captureBaselineConfigSnapshot(slotPath)?.digests);

    await h.engine.slotPool.leaseSlot(
      { repoDir, storePath: s1.placement.storePath, sourcePath: h.repoPath, repoKey: s1.placement.repoKey },
      s1.taskId,
      { maxSlots: 1 },
    );
    await h.history.update(s1.taskId, (row) => ({
      ...row,
      state: TASK_STATES.awaitingHostVerification,
      phase: TASK_STATES.awaitingHostVerification,
      nativeStopped: true,
      diff: { ...row.diff, candidate: { digest: candSnap.digest, commit: s1.placement.candidateCommit } },
      execution: {
        ...row.execution,
        verification: {
          status: 'blocked',
          snapshot: candSnap.digest,
          registeredPlanDigest: planDigest,
          checks: [{ argv: plan[0].argv, cwd: plan[0].cwd, status: 'blocked', blockReason: 'sandbox-unavailable', inputsDigest: inputSnap.digest }],
          hostVerification: { plan, planDigest, configurationDigest: configDigest },
        },
      },
    }));

    // Simulate DSH restart (brand new JobEngine instance with empty in-memory tasks!).
    const engineAfterRestart = new JobEngine({ ...h.deps });
    try {
      const rec1 = await engineAfterRestart.reconcileIsolatedSlots({ activeRunIds: new Set() });
      assert.equal(rec1.retained, 1, 'intact awaiting-host-verification slot lease must be retained across restart');
      assert.equal(await engineAfterRestart.slotPool.isSlotLeasedBy(repoDir, s1.placement.slotId, s1.taskId), true);

      // Host verifies after restart -> succeeds cleanly and releases the slot occupancy lease!
      const verified = await engineAfterRestart.verifyOnHost({
        taskId: s1.taskId,
        connectionId: 'local-mcp',
        candidate: candSnap.digest,
      });
      assert.equal(verified.status, 'passed');
      assert.equal(verified.state, TASK_STATES.awaitingHostReview);
      assert.equal(await engineAfterRestart.slotPool.isSlotLeasedBy(repoDir, s1.placement.slotId, s1.taskId), false);

      // K7: Mask placement paths in history.json with `masks-user-profile-segment`, then run historical acceptance
      // WITH `candidate` -> succeeds via deterministic Store lookup and promotes v = 11!
      const maskedBase = process.platform === 'win32'
        ? 'C:\\Users\\masks-user-profile-segment\\slots\\x'
        : '/home/masks-user-profile-segment/slots/x';
      await h.history.update(s1.taskId, (row) => ({
        ...row,
        executionWorkspacePath: join(maskedBase, 'slot-1'),
        placement: {
          ...row.placement,
          storePath: join(maskedBase, 'store.git'),
          slotPath: join(maskedBase, 'slot-1'),
        },
      }));
      const histWithCand = await engineAfterRestart.recordHistoricalReview(
        { taskId: s1.taskId, connectionId: 'local-mcp' },
        'accepted',
        'Historical accept with candidate and masked paths',
        5000,
        undefined,
        { candidate: candSnap.digest },
      );
      assert.equal(histWithCand.promotion?.applied, true);
      assert.equal(await readFile(join(h.repoPath, 'app.js'), 'utf8'), 'export const v = 11;\n');

      // 2. Test broken slot on restart for an awaiting-host-verification task + orphan lease cleanup.
      const t2 = await engineAfterRestart.start({
        workspacePath: h.repoPath,
        prompt: 'Task 2 for broken slot restart test',
        verificationPlan: [{ argv: ['node', '--test', 'smoke.test.js'] }],
      });
      const live2 = engineAfterRestart.tasks.get(t2.taskId);
      if (live2?.settled) await live2.settled;
      const s2 = engineAfterRestart.get(t2.taskId);
      const snap2 = await captureContentSnapshot(h.deps, s2.executionWorkspacePath);
      const input2 = await captureContentSnapshot(h.deps, s2.executionWorkspacePath, plan[0]);
      const cfg2 = executionIdentity(captureBaselineConfigSnapshot(s2.executionWorkspacePath)?.digests);

      await engineAfterRestart.slotPool.leaseSlot(
        { repoDir, storePath: s2.placement.storePath, sourcePath: h.repoPath, repoKey: s2.placement.repoKey },
        s2.taskId,
        { maxSlots: 1 },
      );
      await h.history.update(s2.taskId, (row) => ({
        ...row,
        state: TASK_STATES.awaitingHostVerification,
        phase: TASK_STATES.awaitingHostVerification,
        nativeStopped: true,
        diff: { ...row.diff, candidate: { digest: snap2.digest, commit: s2.placement.candidateCommit } },
        execution: {
          ...row.execution,
          verification: {
            status: 'blocked',
            snapshot: snap2.digest,
            registeredPlanDigest: planDigest,
            checks: [{ argv: plan[0].argv, cwd: plan[0].cwd, status: 'blocked', blockReason: 'sandbox-unavailable', inputsDigest: input2.digest }],
            hostVerification: { plan, planDigest, configurationDigest: cfg2 },
          },
        },
      }));
      // Corrupt/delete the slot directory before the second restart.
      await rm(s2.executionWorkspacePath, { recursive: true, force: true });

      const engineAfterRestart2 = new JobEngine({ ...h.deps });
      try {
        const rec2 = await engineAfterRestart2.reconcileIsolatedSlots({ activeRunIds: new Set() });
        assert.equal(rec2.broken, 1, 'deleted awaiting-host-verification slot must be marked broken on startup');
        assert.equal(await engineAfterRestart2.slotPool.isSlotLeasedBy(repoDir, s2.placement.slotId, s2.taskId), false);
        // Host verification on broken slot MUST be explicitly refused (never claim passed!).
        await assert.rejects(
          () => engineAfterRestart2.verifyOnHost({
            taskId: s2.taskId,
            connectionId: 'local-mcp',
            candidate: snap2.digest,
          }),
          (err) => err.code === 'JOB_CANDIDATE_DRIFT',
        );

        // 3. Test orphan lease release on restart.
        await engineAfterRestart2.slotPool.leaseSlot(
          { repoDir, storePath: s2.placement.storePath, sourcePath: h.repoPath, repoKey: s2.placement.repoKey },
          'orphan-crashed-task-id',
          { maxSlots: 1 },
        );
        assert.equal(await engineAfterRestart2.slotPool.isSlotLeasedBy(repoDir, 'slot-1', 'orphan-crashed-task-id'), true);
        const rec3 = await engineAfterRestart2.reconcileIsolatedSlots({ activeRunIds: new Set() });
        assert.equal(rec3.released, 1, 'orphan lease from crashed process must be released back to idle');
        assert.equal(await engineAfterRestart2.slotPool.isSlotLeasedBy(repoDir, 'slot-1', 'orphan-crashed-task-id'), false);
      } finally {
        await engineAfterRestart2.dispose().catch(() => {});
      }
    } finally {
      await engineAfterRestart.dispose().catch(() => {});
    }
  } finally {
    await h.close();
  }
});
