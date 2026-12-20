import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { JobEngine, JOB_CODES, TASK_STATES } from '../src/jobs/engine.js';
import { executionIdentity } from '../src/jobs/execution-control.js';
import { captureBaselineConfigSnapshot } from '../src/runtime/verification-policy.js';
import { normalizeVerificationPlan } from '../src/runtime/verification.js';
import { captureContentSnapshot } from '../src/workspace/audit.js';
import { PLACEMENT_CODES } from '../src/workspace/placement/index.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { pathExists, writeRepoFile } from './helpers/placement-git.js';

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

test('legacy managed stages stay read-only without blocking ordinary tasks with a runId', async () => {
  const row = { connectionId: 'local-mcp', runId: 'one', taskId: 'ordinary' };
  const key = executionIdentity(row.connectionId, row.runId);
  const state = {
    runs: { [key]: { taskId: 'active', completed: [{ taskId: 'done' }], previousTasks: ['prior'], stages: [{ nodeId: 'stage' }] } },
    retiredRunGuards: { [key]: { taskIds: ['old'], planNodeIds: ['old-node'] } },
  };
  const engine = Object.assign(Object.create(JobEngine.prototype), {
    executionControl: { read: async (fn) => fn(state) },
  });
  assert.equal(await engine.isRetiredStage({ managedRun: true }), true);
  for (const taskId of ['active', 'done', 'prior', 'old']) {
    assert.equal(await engine.isRetiredStage({ ...row, taskId }), true);
  }
  for (const planNodeId of ['stage', 'old-node']) {
    assert.equal(await engine.isRetiredStage({ ...row, planNodeId }), true);
  }
  assert.equal(await engine.isRetiredStage(row), false);
  assert.equal(await engine.isRetiredStage({ ...row, taskId: 'active', connectionId: 'local-mcp:antigravity' }), false);
});
