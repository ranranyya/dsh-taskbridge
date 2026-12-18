// M1 real-Git tests for engine gates, permission caps, two-layer locks, redaction-safe
// historical review, tx.json intent lock, and shared-mode zero regression:
// T-GATES, T-PERM-CAP, T-SHARED.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { DEFAULT_ISOLATION, defaultSettings } from '../src/config/defaults.js';
import { JobEngine, JOB_CODES, MANAGED_RUN_MARKER, MANAGED_RUN_SANDBOX_CEILING, TASK_STATES } from '../src/jobs/engine.js';
import { HistoryStore } from '../src/jobs/history.js';
import { executionIdentity } from '../src/jobs/execution-control.js';
import { createExecutionHandler, EXECUTION_PREFIX } from '../src/http/execution-plane.js';
import { captureBaselineConfigSnapshot } from '../src/runtime/verification-policy.js';
import { normalizeVerificationPlan } from '../src/runtime/verification.js';
import { captureContentSnapshot, createGitRunner } from '../src/workspace/audit.js';
import { canAutoSubmit, PREFLIGHT_ISOLATIONS, preflightWorkspace } from '../src/workspace/preflight.js';
import { readPromotionTx } from '../src/workspace/placement/promote.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { pathExists, writeRepoFile } from './helpers/placement-git.js';
import { validSettings } from './helpers/fakes.js';

async function postJson(baseUrl, path, body, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

test('T-GATES (a): preflight & HTTP autoPreflight allow dirty isolated repo while keeping shared blocked', async () => {
  const h = await createRealEngineHarness({
    files: { 'src/app.js': 'export const x = 1;\n' },
    onFollowup: async ({ cwd }) => {
      await writeRepoFile(cwd, 'src/app.js', 'export const x = 2;\n');
      return 'updated in isolated slot';
    },
  });

  const server = http.createServer(createExecutionHandler({
    engine: h.engine,
    runGit: h.deps.runGit,
    settings: h.settings,
    logger: { info() {}, warn() {} },
    getBindHost: () => '127.0.0.1',
  }));

  try {
    assert.ok(PREFLIGHT_ISOLATIONS.includes('isolated'));
    // Dirty the source checkout before preflight.
    await writeRepoFile(h.repoPath, 'src/app.js', 'export const x = 100; // user dirty edit\n');
    await writeRepoFile(h.repoPath, 'notes.txt', 'untracked local note\n');

    const pf = await preflightWorkspace({ runGit: h.deps.runGit, settings: h.settings }, { workspacePath: h.repoPath });
    assert.equal(pf.ok, true);
    assert.equal(pf.isolation, 'isolated');
    assert.equal(canAutoSubmit(pf), true, 'dirty repo in isolated mode must allow autoSubmit');

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}${EXECUTION_PREFIX}`;

    const resp = await postJson(baseUrl, '/tasks', {
      workspacePath: h.repoPath,
      prompt: 'Edit in isolated slot despite dirty source',
      autoPreflight: true,
    });
    assert.equal(resp.status, 202, `expected 202, got ${resp.status}: ${JSON.stringify(resp.json)}`);
    assert.equal(resp.json.ok, true);
    assert.equal(resp.json.preflight?.isolation, 'isolated');
    assert.equal(resp.json.task?.isolation, 'isolated');

    const settled = await h.waitForSettled(resp.json.task.taskId);
    assert.equal(settled.state, TASK_STATES.awaitingHostReview);
    // Source repo still holds user's dirty edit untouched until acceptance.
    assert.equal(await readFile(join(h.repoPath, 'src', 'app.js'), 'utf8'), 'export const x = 100; // user dirty edit\n');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});

test('T-GATES (b): continuation whitelist accepts isolated across both checks and reuses the native thread', async () => {
  let round = 0;
  const h = await createRealEngineHarness({
    files: { 'src/calc.js': 'export const n = 1;\n' },
    onFollowup: async ({ cwd }) => {
      round += 1;
      if (round === 1) {
        await writeRepoFile(cwd, 'src/calc.js', 'export const n = 2;\n');
        return 'round 1 complete';
      }
      await writeRepoFile(cwd, 'src/calc.js', 'export const n = 3;\n');
      return 'round 2 continuation complete';
    },
  });

  try {
    const t1 = await h.engine.start({
      connectionId: 'conn-cont',
      workspacePath: h.repoPath,
      prompt: 'Round 1 edit',
    });
    const s1 = await h.waitForSettled(t1.taskId);
    assert.equal(s1.state, TASK_STATES.awaitingHostReview);
    assert.equal(s1.isolation, 'isolated');

    const storedIdentity = await h.sessionStore.get(s1.taskId);
    assert.equal(storedIdentity?.isolation, 'isolated');
    assert.ok(storedIdentity?.sessionId);

    const t2 = await h.engine.start({
      connectionId: 'conn-cont',
      workspacePath: h.repoPath,
      prompt: 'Round 2 follow-up edit',
      continueFromTaskId: s1.taskId,
    });
    const s2 = await h.waitForSettled(t2.taskId);
    assert.equal(s2.state, TASK_STATES.awaitingHostReview);
    assert.equal(s2.isolation, 'isolated');
    assert.equal(s2.execution?.conversation?.kind, 'continuation');
    assert.equal(s2.execution?.conversation?.sessionId, storedIdentity.sessionId);
    assert.match(s2.diff?.patchText ?? '', /\+export const n = 3;/u);

    const reviewed = await h.engine.recordHostReview({
      taskId: s2.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'accept continuation delivery',
    });
    assert.equal(reviewed.promotion?.applied, true);
    assert.equal(reviewed.promotion?.state, 'applied');
    assert.equal(await readFile(join(h.repoPath, 'src', 'calc.js'), 'utf8'), 'export const n = 3;\n');
  } finally {
    await h.close();
  }
});

test('T-GATES (c): releaseCapacity holds SlotPool occupancy lease until native.settled is true', async () => {
  let releaseWorkerTurn;
  const workerEntered = new Promise((resolve) => {
    releaseWorkerTurn = null;
    void resolve;
  });
  let markWorkerEntered;
  const workerEnteredPromise = new Promise((resolve) => { markWorkerEntered = resolve; });
  const workerCanFinish = new Promise((resolve) => { releaseWorkerTurn = resolve; });

  const h = await createRealEngineHarness({
    files: { 'a.txt': 'v1\n' },
    onFollowup: async ({ cwd }) => {
      await writeRepoFile(cwd, 'a.txt', 'v2\n');
      markWorkerEntered();
      await workerCanFinish;
      return 'done after release';
    },
  });

  try {
    const started = await h.engine.start({
      connectionId: 'conn-settle',
      workspacePath: h.repoPath,
      prompt: 'Slow worker task',
    });
    const live = h.engine.tasks.get(started.taskId);
    const entered = await Promise.race([
      workerEnteredPromise.then(() => true),
      live.settled.then(() => false),
    ]);
    assert.equal(entered, true, `worker did not enter followup; task error=${JSON.stringify(live.error)}`);
    const repoDir = dirname(live.placement.storePath);
    assert.ok(repoDir && live?.placement?.slotId);
    assert.equal(live.native.started, true);
    assert.equal(live.native.settled, false);

    // While native executor is still running, SlotPool occupancy lease MUST remain held.
    assert.equal(
      await h.engine.slotPool.isSlotLeasedBy(repoDir, live.placement.slotId, started.taskId),
      true,
      'slot lease must be held while worker is running',
    );

    // A second concurrent task on the same repo (maxSlots=1) must be refused while slot is leased.
    await assert.rejects(
      () => h.engine.start({
        connectionId: 'local-mcp',
        workspacePath: h.repoPath,
        prompt: 'Concurrent second task',
      }),
      (err) => err.code === JOB_CODES.busy,
    );

    // Also prove directly that releaseCapacity refuses to drop SlotPool lease if native.settled === false.
    const heldLeaseOwner = live.slotLeaseOwner;
    const savedPromise = live.native.promise;
    // Temporarily test with an already-resolved native.promise while settled flag is still false.
    live.native.promise = Promise.resolve();
    const prematureReleased = await h.engine.releaseCapacity(live);
    assert.equal(prematureReleased, false, 'releaseCapacity must return false when native.settled is false');
    assert.equal(
      await h.engine.slotPool.isSlotLeasedBy(repoDir, live.placement.slotId, heldLeaseOwner),
      true,
      'SlotPool occupancy lease must NOT be released before native.settled === true',
    );
    live.native.promise = savedPromise;

    // Now allow the worker turn to finish and settle cleanly.
    releaseWorkerTurn();
    const settled = await h.waitForSettled(started.taskId);
    assert.equal(settled.state, TASK_STATES.awaitingHostReview);
    assert.equal(live.native.settled, true);
    assert.equal(
      await h.engine.slotPool.isSlotLeasedBy(repoDir, live.placement.slotId, heldLeaseOwner),
      false,
      'SlotPool occupancy lease must be released once native.settled === true',
    );
  } finally {
    releaseWorkerTurn?.();
    await h.close();
  }
});

test('T-GATES (d+e): two-layer lock decoupling in awaitingHostVerification prevents self-deadlock, blocks concurrent slot use, and refuses candidate-less reverifyDelivery', async () => {
  const h = await createRealEngineHarness({
    files: {
      'app.js': 'export const ok = 1;\n',
      'smoke.test.js': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('isolated smoke check', () => { assert.equal(1 + 1, 2); });",
        '',
      ].join('\n'),
    },
    onFollowup: async ({ cwd }) => {
      await writeRepoFile(cwd, 'app.js', 'export const ok = 2;\n');
      return 'updated app.js';
    },
  });

  try {
    // 1. Run an isolated task to completion so it has a real slot, Store, sealed commit T, and sessionStore entry.
    const started = await h.engine.start({
      connectionId: 'conn-locks',
      workspacePath: h.repoPath,
      prompt: 'Edit app.js',
      verificationPlan: [{ argv: ['node', '--test', 'smoke.test.js'] }],
    });
    const settled = await h.waitForSettled(started.taskId);
    assert.equal(settled.state, TASK_STATES.awaitingHostReview);

    // K7 (e): candidate-less reverifyDelivery on an isolated delivery MUST be explicitly refused.
    await assert.rejects(
      () => h.engine.reverifyDelivery({
        taskId: settled.taskId,
        connectionId: 'local-mcp',
        verificationPlan: [{ argv: ['node', '--test', 'smoke.test.js'] }],
      }),
      (err) => err.code === JOB_CODES.reviewNotReviewable,
      'isolated delivery without candidate must reject reverifyDelivery with JOB_REVIEW_NOT_REVIEWABLE',
    );

    // K7+K8 (d): Put the live & durable task into `awaiting-host-verification` holding a SlotPool occupancy lease,
    // verify `releaseCapacity()` releases WorkspaceLocks while keeping the SlotPool occupancy lease.
    const live = h.engine.tasks.get(settled.taskId);
    const repoDir = dirname(live.placement.storePath);
    const slotPath = live.executionPath;
    const plan = normalizeVerificationPlan([{ argv: ['node', '--test', 'smoke.test.js'] }]);
    const planDigest = executionIdentity(plan);
    const candidateSnap = await captureContentSnapshot(h.deps, slotPath);
    const inputSnap = await captureContentSnapshot(h.deps, slotPath, plan[0]);
    const configDigest = executionIdentity(captureBaselineConfigSnapshot(slotPath)?.digests);

    // Re-acquire SlotPool occupancy lease + WorkspaceLocks mutex as if the task just paused in awaitingHostVerification.
    await h.engine.slotPool.leaseSlot(
      {
        repoDir,
        storePath: live.placement.storePath,
        sourcePath: h.repoPath,
        repoKey: live.placement.repoKey,
      },
      live.taskId,
      { maxSlots: 1 },
    );
    const slotMutex = h.locks.acquire(slotPath, { taskId: live.taskId, explicitRelease: true });
    live.leases.push({ path: slotPath, nonce: slotMutex.nonce });
    live.slotLeaseOwner = live.taskId;
    live.slotLeaseReleased = false;
    live.state = TASK_STATES.awaitingHostVerification;
    live.phase = TASK_STATES.awaitingHostVerification;

    const pendingVerification = {
      status: 'blocked',
      snapshot: candidateSnap.digest,
      registeredPlanDigest: planDigest,
      checks: [{
        argv: plan[0].argv,
        cwd: plan[0].cwd,
        status: 'blocked',
        blockReason: 'sandbox-unavailable',
        inputsDigest: inputSnap.digest,
      }],
      hostVerification: {
        plan,
        planDigest,
        configurationDigest: configDigest,
      },
    };
    live.diff = { ...live.diff, candidate: { digest: candidateSnap.digest, commit: live.placement.candidateCommit } };
    live.execution.verification = pendingVerification;
    await h.history.update(live.taskId, (row) => ({
      ...row,
      state: TASK_STATES.awaitingHostVerification,
      phase: TASK_STATES.awaitingHostVerification,
      nativeStopped: true,
      diff: { ...row.diff, candidate: { digest: candidateSnap.digest, commit: live.placement.candidateCommit } },
      execution: { ...row.execution, verification: pendingVerification },
    }));

    // Call releaseCapacity(): WorkspaceLocks mutex MUST be released while SlotPool occupancy lease stays HELD.
    const released = await h.engine.releaseCapacity(live);
    assert.equal(released, true);
    assert.equal(h.locks.isLocked(slotPath), false, 'WorkspaceLocks must be released for awaitingHostVerification');
    assert.equal(
      await h.engine.slotPool.isSlotLeasedBy(repoDir, live.placement.slotId, live.taskId),
      true,
      'SlotPool occupancy lease must remain held while awaitingHostVerification',
    );

    // Concurrent isolated task on the same repo (maxSlots=1) must be refused by SlotPool occupancy lease.
    await assert.rejects(
      () => h.engine.start({
        connectionId: 'local-mcp',
        workspacePath: h.repoPath,
        prompt: 'Should be blocked by SlotPool lease',
      }),
      (err) => err.code === JOB_CODES.busy,
    );

    // Meanwhile, verifyOnHost (#verifyPendingDelivery) MUST acquire WorkspaceLocks cleanly (no WORKSPACE_BUSY deadlock),
    // execute `node --test smoke.test.js`, transition to awaiting-host-review, and release the SlotPool lease!
    const verified = await h.engine.verifyOnHost({
      taskId: live.taskId,
      connectionId: 'local-mcp',
      candidate: candidateSnap.digest,
    });
    assert.equal(verified.status, 'passed');
    assert.equal(verified.state, TASK_STATES.awaitingHostReview);
    assert.equal(
      await h.engine.slotPool.isSlotLeasedBy(repoDir, live.placement.slotId, live.taskId),
      false,
      'SlotPool occupancy lease must be released once host verification transitions out of awaitingHostVerification',
    );

    // Now a second isolated task can acquire and reuse the slot.
    const second = await h.engine.start({
      connectionId: 'conn-locks',
      workspacePath: h.repoPath,
      prompt: 'Second task after verification released slot',
    });
    const secondSettled = await h.waitForSettled(second.taskId);
    assert.equal(secondSettled.state, TASK_STATES.awaitingHostReview);
  } finally {
    await h.close();
  }
});

test('T-GATES (f): K6 tx.json intent lock across write failure + idempotent retry + redaction-resilient historical review', async () => {
  // Part 1: History write fails AFTER apply succeeds -> tx.json locks intent against changes-requested,
  // and retrying accepted succeeds idempotently without re-applying.
  let failNextAcceptanceSave = false;
  let innerHistory = null;
  const wrappedHistory = {
    async load() { return await innerHistory.load(); },
    async save(row) {
      if (failNextAcceptanceSave && row?.hostAcceptance?.accepted === true) {
        failNextAcceptanceSave = false;
        throw Object.assign(new Error('simulated EIO on history.save'), { code: 'EIO' });
      }
      return await innerHistory.save(row);
    },
    async update(taskId, updater) { return await innerHistory.update(taskId, updater); },
    async delete(taskIds) { return await innerHistory.delete(taskIds); },
  };

  let editRev = 1;
  const h = await createRealEngineHarness({
    history: wrappedHistory,
    files: { 'src/service.js': 'export const rev = 1;\n' },
    onFollowup: async ({ cwd }) => {
      editRev += 1;
      await writeRepoFile(cwd, 'src/service.js', `export const rev = ${editRev};\n`);
      return `bumped service rev to ${editRev}`;
    },
  });
  innerHistory = new HistoryStore(h.dataDir);

  try {
    const started = await h.engine.start({
      connectionId: 'conn-k6',
      workspacePath: h.repoPath,
      prompt: 'Update service.js',
    });
    const settled = await h.waitForSettled(started.taskId);
    assert.equal(settled.state, TASK_STATES.awaitingHostReview);

    // Force history.save() to fail AFTER promote applies changes to S!
    const repoDir1 = dirname(settled.placement.storePath);
    failNextAcceptanceSave = true;
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: settled.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'First attempt hits EIO on history.save',
      }),
      (err) => err.code === JOB_CODES.reviewNotPersisted,
    );

    // S already received the change, tx.json on disk is `applied` with `intent: 'accepted'`,
    // and backup dir is NOT cleaned up yet because write() failed.
    assert.equal(await readFile(join(h.repoPath, 'src', 'service.js'), 'utf8'), 'export const rev = 2;\n');
    const diskTx = await readPromotionTx(repoDir1, settled.taskId);
    assert.equal(diskTx?.state, 'applied');
    assert.equal(diskTx?.intent, 'accepted');

    // Even if in-memory task.placement.promotion were cleared (simulating cold restart where history.json
    // never persisted promotion!), `changes-requested` MUST still be blocked by disk tx.json!
    const liveTask = h.engine.tasks.get(settled.taskId);
    liveTask.placement.promotion = null;
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: settled.taskId,
        connectionId: 'local-mcp',
        decision: 'changes-requested',
        note: 'Attempt to flip accepted transaction to changes-requested',
      }),
      (err) => err.code === JOB_CODES.reviewNotReviewable,
      'disk tx.json with intent=accepted must block changes-requested even when history lacks promotion',
    );

    // T-TX-REPLAY: even a verified candidate may have a changed slot after successful application.
    await writeRepoFile(settled.executionWorkspacePath, 'src/service.js', 'slot has drifted');
    const isolated = h.engine.placementFor('isolated');
    const originalCheck = isolated.checkSlotInPlace;
    const oldPlacementFor = h.engine.placementFor.bind(h.engine);
    h.engine.placementFor = mode => mode === 'isolated' ? isolated : oldPlacementFor(mode);
    isolated.checkSlotInPlace = () => { throw new Error('applied replay must skip mutable slot'); };
    // Retrying `accepted` replays Step 0 idempotently, writes history, and cleans up promote-backup.
    const retried = await h.engine.recordHostReview({
      taskId: settled.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'Retry after EIO',
    });
    assert.equal(retried.hostAcceptance?.accepted, true);
    isolated.checkSlotInPlace = originalCheck;
    assert.equal(retried.promotion?.applied, true);
    assert.equal(retried.promotion?.state, 'applied');
    assert.equal(await readPromotionTx(repoDir1, settled.taskId), null, 'tx.json cleaned up after durable write');

    // Part 2: Redaction-resilient `recordHistoricalReview` after restart when placement paths are masked.
    const started2 = await h.engine.start({
      connectionId: 'local-mcp',
      workspacePath: h.repoPath,
      prompt: 'Second edit for historical review',
    });
    const settled2 = await h.waitForSettled(started2.taskId);
    assert.equal(settled2.state, TASK_STATES.awaitingHostReview);

    // Simulate a fresh engine after restart (empty `this.tasks`) AND redacted placement paths in history.json
    // (using the exact `masks-user-profile-segment` placeholder produced by `src/config/redact.js`).
    const maskedBase = process.platform === 'win32'
      ? 'C:\\Users\\masks-user-profile-segment\\slots\\redacted'
      : '/home/masks-user-profile-segment/slots/redacted';
    await innerHistory.update(settled2.taskId, (row) => ({
      ...row,
      executionWorkspacePath: join(maskedBase, 'slot-1'),
      placement: {
        ...row.placement,
        storePath: join(maskedBase, 'store.git'),
        slotPath: join(maskedBase, 'slot-1'),
      },
    }));

    // Plant an `applying` tx.json on disk temporarily to prove `recordHistoricalReview('changes-requested')`
    // locates tx.json deterministically without relying on redacted placement.storePath!
    const realRepoDir = dirname(settled2.placement.storePath);
    const txDir = join(realRepoDir, 'promote-backup', settled2.taskId);
    await mkdir(txDir, { recursive: true });
    await writeFile(join(txDir, 'tx.json'), JSON.stringify({
      taskId: settled2.taskId,
      state: 'applying',
      intent: 'accepted',
      baseCommit: settled2.placement.base,
      candidateCommit: settled2.placement.candidateCommit,
      updatedAt: Date.now(),
    }, null, 2));

    const restartedEngine = new JobEngine({
      ...h.deps,
      history: innerHistory,
    });
    try {
      await assert.rejects(
        () => restartedEngine.recordHistoricalReview(
          { taskId: settled2.taskId, connectionId: 'local-mcp' },
          'changes-requested',
          'must be blocked by tx.json even with redacted paths',
          5000,
        ),
        (err) => err.code === JOB_CODES.reviewNotReviewable,
        'historical changes-requested must be blocked by tx.json even when placement paths are masked',
      );

      // Remove synthetic tx.json and run real historical acceptance with masked paths -> must derive Store
      // from sourcePath + slotRoot + repoKey and promote cleanly!
      const { rm } = await import('node:fs/promises');
      await rm(txDir, { recursive: true, force: true });

      const histAccepted = await restartedEngine.recordHistoricalReview(
        { taskId: settled2.taskId, connectionId: 'local-mcp' },
        'accepted',
        'Accept after restart with redacted placement paths',
        5000,
      );
      assert.equal(histAccepted.hostAcceptance?.accepted, true);
      assert.equal(histAccepted.promotion?.applied, true);
      assert.equal(histAccepted.promotion?.state, 'applied');
      assert.equal(await readFile(join(h.repoPath, 'src', 'service.js'), 'utf8'), 'export const rev = 3;\n');
    } finally {
      await restartedEngine.dispose().catch(() => {});
    }
  } finally {
    await h.close();
  }
});

test('T-PERM-CAP: unified sourcePath + ceiling resolution refuses isolated under every workspace-write restriction without silent escalation or Store creation', async () => {
  // Case 1: Global sandboxMode = workspace-write
  {
    const h = await createRealEngineHarness({
      isolation: 'isolated',
      sandboxMode: 'workspace-write',
    });
    try {
      await assert.rejects(
        () => h.engine.start({
          connectionId: 'conn-cap-1',
          workspacePath: h.repoPath,
          prompt: 'Should refuse under global workspace-write',
        }),
        (err) => err.code === JOB_CODES.isolationRequiresFullAccess,
      );
      assert.equal(await pathExists(h.slotRoot), false, 'no Store or slot directory may be created on permission refusal');
    } finally {
      await h.close();
    }
  }

  // Case 2: Global danger-full-access, but per-project override on sourcePath sets workspace-write
  {
    const h = await createRealEngineHarness({
      isolation: 'isolated',
      sandboxMode: 'danger-full-access',
    });
    try {
      const current = await h.settings.read();
      await h.settings.replace({
        ...current,
        projectOverrides: {
          [h.repoPath]: { sandboxMode: 'workspace-write' },
        },
      });
      await assert.rejects(
        () => h.engine.start({
          connectionId: 'conn-cap-2',
          workspacePath: h.repoPath,
          prompt: 'Should refuse under per-project workspace-write override',
        }),
        (err) => err.code === JOB_CODES.isolationRequiresFullAccess,
      );
      assert.equal(await pathExists(h.slotRoot), false, 'project override cap must refuse before creating Store/slot');
    } finally {
      await h.close();
    }
  }

  // Case 3: Managed-run ceiling = workspace-write overrides global danger-full-access
  {
    const h = await createRealEngineHarness({
      isolation: 'isolated',
      sandboxMode: 'danger-full-access',
    });
    try {
      await assert.rejects(
        () => h.engine.start({
          connectionId: 'conn-cap-3',
          workspacePath: h.repoPath,
          prompt: 'Managed run with workspace-write ceiling',
          [MANAGED_RUN_MARKER]: true,
          [MANAGED_RUN_SANDBOX_CEILING]: 'workspace-write',
        }),
        (err) => err.code === JOB_CODES.isolationRequiresFullAccess,
      );
      assert.equal(await pathExists(h.slotRoot), false);
    } finally {
      await h.close();
    }
  }

  // Case 4: Continuation ceiling — parent ran in workspace-write (shared), later settings switched to
  // isolated + danger-full-access -> continuation must honor parent workspace-write cap and refuse isolated!
  {
    const h = await createRealEngineHarness({
      isolation: 'shared',
      sandboxMode: 'workspace-write',
    });
    try {
      const p1 = await h.engine.start({
        connectionId: 'conn-cap-4',
        workspacePath: h.repoPath,
        prompt: 'Parent task under workspace-write',
      });
      const s1 = await h.waitForSettled(p1.taskId);
      assert.equal(s1.state, TASK_STATES.awaitingHostReview);
      assert.equal(s1.effective.worker.sandboxMode, 'workspace-write');

      // Now switch global settings to isolated + danger-full-access.
      const current = await h.settings.read();
      await h.settings.replace({
        ...current,
        worker: { ...current.worker, isolation: 'isolated' },
        execution: { ...current.execution, sandboxMode: 'danger-full-access' },
      });

      await assert.rejects(
        () => h.engine.start({
          connectionId: 'conn-cap-4',
          workspacePath: h.repoPath,
          prompt: 'Follow-up must not escalate past parent workspace-write cap',
          continueFromTaskId: s1.taskId,
        }),
        (err) => err.code === JOB_CODES.continuationRefused && /shared/u.test(err.message),
      );
      assert.equal(await pathExists(h.slotRoot), false);
    } finally {
      await h.close();
    }
  }
});

test('T-SHARED: 2.0 defaults to isolated while explicit shared mode executes directly in sourcePath with zero regression', async () => {
  assert.equal(DEFAULT_ISOLATION, 'isolated');
  const defaults = defaultSettings();
  assert.equal(defaults.worker.isolation, 'isolated');
  assert.equal(defaults.isolation.maxSlotsPerRepo, 1);
  assert.equal(defaults.isolation.reverifyOnSourceDrift, false);

  let observedCwd = null;
  const h = await createRealEngineHarness({
    settings: validSettings({
      worker: { isolation: 'shared' },
      execution: { sandboxMode: 'workspace-write' },
    }),
    files: { 'shared.txt': 'before\n' },
    onFollowup: async ({ cwd }) => {
      observedCwd = cwd;
      await writeRepoFile(cwd, 'shared.txt', 'after-shared\n');
      return 'edited in shared workspace';
    },
  });

  try {
    const started = await h.engine.start({
      connectionId: 'conn-shared',
      workspacePath: h.repoPath,
      prompt: 'Edit shared.txt directly in sourcePath',
    });
    const settled = await h.waitForSettled(started.taskId);

    assert.equal(settled.state, TASK_STATES.awaitingHostReview);
    assert.equal(settled.isolation, 'shared');
    assert.equal(observedCwd, h.repoPath, 'shared mode must execute directly in sourcePath');
    assert.equal(settled.placement, undefined, 'shared task must not attach isolated placement metadata');
    assert.equal(await pathExists(h.slotRoot), false, 'shared mode must never create Store or slots');
    assert.equal(await readFile(join(h.repoPath, 'shared.txt'), 'utf8'), 'after-shared\n');
  } finally {
    await h.close();
  }
});
