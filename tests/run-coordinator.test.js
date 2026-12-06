import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { JobError, MANAGED_RUN_MARKER } from '../src/jobs/engine.js';
import { ExecutionControl, executionIdentity } from '../src/jobs/execution-control.js';
import { PlanStore } from '../src/jobs/plan-store.js';
import { RunCoordinator } from '../src/jobs/run-coordinator.js';
import { boundedJson, createMcpServer } from '../src/mcp/server.js';
import { waitForRun } from '../src/mcp/wait.js';
import { runWaitCli } from '../bin/dsh-delegate-wait.js';
import { cleanup, makeTempDir } from './helpers/fakes.js';

async function fixture(t, flash, prereview = false) {
  const workspace = await makeTempDir();
  t.after(() => cleanup(workspace));
  const owner = 'local-mcp';
  const dataDir = join(workspace, 'data');
  const plans = new PlanStore(dataDir);
  const { nodes } = await plans.create({ connectionId: owner, workspacePath: workspace,
    nodes: [{ title: 'Goal', key: 'root' }, { title: 'A', parentKey: 'root' }, { title: 'B', parentKey: 'root' }] });
  const inputs = [];
  const reached = [Promise.withResolvers(), Promise.withResolvers()];
  const deliveries = [Promise.withResolvers(), Promise.withResolvers()];
  let drift = false;
  let needsHostVerification = false;
  const candidate = (taskId) => taskId === 'task-1' ? 'a'.repeat(64) : 'b'.repeat(64);
  const engine = {
    posture: () => ({ authorized: true }),
    assertRunActive() {}, assertKnownRunActive() {},
    async start(request) {
      const index = inputs.length;
      inputs.push(request);
      reached[index].resolve();
      return { taskId: `task-${index + 1}` };
    },
    async runTaskResult(taskId) {
      await deliveries[Number(taskId.at(-1)) - 1].promise;
      const digest = candidate(taskId);
      if (needsHostVerification && taskId === 'task-1') {
        return { state: 'awaiting-host-verification', diff: { candidate: { digest } },
          execution: { verification: { status: 'blocked', snapshot: digest, hostVerification: {} } } };
      }
      return { state: 'awaiting-host-review', diff: { candidate: { digest } },
        execution: { verification: { status: 'passed', snapshot: digest } } };
    },
    async observeTask() { return { reason: 'ready' }; },
    async runReviewMaterial(taskId) {
      if (drift) throw new JobError('JOB_CANDIDATE_DRIFT', 'changed');
      return { candidate: candidate(taskId), patch: '+delivery', checks: [{ status: 'passed' }] };
    },
  };
  const coordinator = new RunCoordinator({ engine, plans, executionControl: new ExecutionControl(dataDir) });
  t.after(() => coordinator.dispose());
  const checks = [{ argv: ['node', '--test', 'contract.test.js'], minPassed: 1 }];
  const request = { runId: 'example', planId: nodes[0].nodeId, workspacePath: workspace, flash,
    stages: [{ nodeId: nodes[1].nodeId, prompt: 'first', verificationPlan: checks, ...(prereview ? { prereview } : {}) },
      { nodeId: nodes[2].nodeId, prompt: 'second', verificationPlan: checks }],
    integrationChecks: [{ argv: ['node', '--test', 'integration.test.js'] }] };
  const wait = () => coordinator.observe(owner, { runId: request.runId }, 3000);
  return {
    coordinator, owner, request, inputs, reached, deliveries, wait, drift: (value) => { drift = value; },
    needsHostVerification: (value) => { needsHostVerification = value; },
  };
}

test('verified intermediate completion automatically advances in the same shared workspace', async (t) => {
  const { coordinator, owner, request, inputs, reached, deliveries, wait } = await fixture(t, false);
  await coordinator.start(owner, request);
  await coordinator.start(owner, request);
  await reached[0].promise;
  assert.equal(inputs.length, 1);
  deliveries[0].resolve();
  await reached[1].promise;
  assert.equal(inputs[1].workspacePath, request.workspacePath);
  assert.deepEqual(inputs[1].previousStage, { nodeId: request.stages[0].nodeId, taskId: 'task-1', candidate: 'a'.repeat(64) });
  assert.equal(inputs[1].reuseWorktreeFromTaskId, undefined);
  assert.equal(inputs[1].verifiedParent, undefined);
  assert.equal(inputs[1].verificationPlan.length, 2);
  await assert.rejects(() => coordinator.assertReviewAllowed({ connectionId: owner, runId: 'example', taskId: 'task-1' }),
    { code: 'JOB_RUN_FINAL_REVIEW_REQUIRED' });
  deliveries[1].resolve();
  const result = await wait();
  assert.equal(result.reason, 'ready');
  assert.equal(result.taskId, 'task-2');
  assert.equal(inputs.length, 2);
});

test('required prereview stops downstream until a matching receipt and final Flash remains advisory', async (t) => {
  const { coordinator, owner, request, inputs, reached, deliveries, wait, drift } = await fixture(t, true, true);
  await coordinator.start(owner, request);
  await reached[0].promise;
  deliveries[0].resolve();
  const result = await wait();
  assert.equal(result.prereview.kind, 'pre');
  assert.equal(inputs.length, 1);
  const binding = async ({ prereview }) => {
    const material = await coordinator.material(owner, request.runId, prereview.eventId);
    return { runId: request.runId, ...prereview, key: material.key, verdict: 'pass', findings: [] };
  };
  const review = await binding(result);
  await assert.rejects(() => coordinator.prereview(owner, { ...review, key: 'wrong' }), { code: 'JOB_RUN_PREREVIEW_STALE' });
  drift(true);
  await assert.rejects(() => coordinator.prereview(owner, review), { code: 'JOB_CANDIDATE_DRIFT' });
  drift(false);
  await coordinator.prereview(owner, review);
  assert.equal((await coordinator.prereview(owner, review)).duplicate, true);
  await reached[1].promise;
  deliveries[1].resolve();
  const final = await wait();
  assert.equal(final.prereview.kind, 'final');
  await coordinator.prereview(owner, { ...await binding(final), verdict: 'needs-host' });
  assert.equal((await wait()).reason, 'ready');
  assert.equal(inputs.length, 2);
});

test('host verification releases the same stage to Flash without starting another worker', async (t) => {
  const { coordinator, owner, request, inputs, reached, deliveries, wait, needsHostVerification } = await fixture(t, true, true);
  needsHostVerification(true);
  await coordinator.start(owner, request);
  await reached[0].promise;
  deliveries[0].resolve();
  const pending = await wait();
  assert.equal(pending.reason, 'needs-verification');
  assert.equal(pending.terminal, false);
  assert.equal(pending.taskId, 'task-1');
  assert.equal(inputs.length, 1);

  needsHostVerification(false);
  await coordinator.hostVerificationFinished({ runId: request.runId, taskId: pending.taskId, connectionId: owner }, 'passed');
  const verified = await wait();
  assert.equal(verified.reason, 'needs-prereview');
  assert.equal(verified.candidate, pending.candidate);
  assert.equal(inputs.length, 1);
  const material = await coordinator.material(owner, request.runId, verified.prereview.eventId);
  await coordinator.prereview(owner, { runId: request.runId, ...verified.prereview,
    key: material.key, verdict: 'pass', findings: [] });
  await reached[1].promise;
  assert.equal(inputs[1].workspacePath, request.workspacePath);
  assert.equal(inputs[1].reuseWorktreeFromTaskId, undefined);
  deliveries[1].resolve();
  assert.equal((await wait()).reason, 'needs-prereview');
});

test('start-run rejects policy-forbidden checks before persisting or starting workers, and accepts explicit prereview: false', async (t) => {
  const workspace = await makeTempDir();
  t.after(() => cleanup(workspace));
  const owner = 'local-mcp';
  const dataDir = join(workspace, 'data');
  const plans = new PlanStore(dataDir);
  const { nodes } = await plans.create({
    connectionId: owner,
    workspacePath: workspace,
    nodes: [{ title: 'Goal', key: 'root' }, { title: 'A', parentKey: 'root' }, { title: 'B', parentKey: 'root' }],
  });
  let started = 0;
  const control = new ExecutionControl(dataDir);
  const engine = {
    posture: () => ({ authorized: true }),
    assertRunActive() {},
    assertKnownRunActive() {},
    async start() { started += 1; return { taskId: `task-${started}` }; },
    async runTaskResult() { return { state: 'awaiting-host-review' }; },
  };
  const coordinator = new RunCoordinator({ engine, plans, executionControl: control });
  t.after(() => coordinator.dispose());

  // Inline `node -e` check is structurally valid but statically rejected by standing policy
  await assert.rejects(
    () => coordinator.start(owner, {
      runId: 'policy-bad-stage',
      planId: nodes[0].nodeId,
      workspacePath: workspace,
      flash: true,
      stages: [
        { nodeId: nodes[1].nodeId, prompt: 'stage A', verificationPlan: [{ argv: ['node', '-e', '1'] }], prereview: false },
        { nodeId: nodes[2].nodeId, prompt: 'stage B', verificationPlan: [{ argv: ['node', '--test', 'b.test.js'] }] },
      ],
      integrationChecks: [{ argv: ['node', '--test', 'int.test.js'] }],
    }),
    (err) => err.code === 'JOB_RUN_VERIFICATION_POLICY_REJECTED'
      && err.details.nodeId === nodes[1].nodeId
      && err.details.checkIndex === 0
      && err.details.policyCode === 'POLICY_REJECT_INLINE_PROBE',
  );
  assert.equal(started, 0);
  assert.equal(await control.read((s) => Object.keys(s.runs).length), 0);

  // Forbidden integration check merged onto the final stage is also rejected early with its merged index
  await assert.rejects(
    () => coordinator.start(owner, {
      runId: 'policy-bad-int',
      planId: nodes[0].nodeId,
      workspacePath: workspace,
      flash: false,
      stages: [
        { nodeId: nodes[1].nodeId, prompt: 'stage A', verificationPlan: [{ argv: ['node', '--test', 'a.test.js'] }], prereview: false },
        { nodeId: nodes[2].nodeId, prompt: 'stage B', verificationPlan: [{ argv: ['node', '--test', 'b.test.js'] }] },
      ],
      integrationChecks: [{ argv: ['python', '-c', 'pass'] }],
    }),
    (err) => err.code === 'JOB_RUN_VERIFICATION_POLICY_REJECTED'
      && err.details.nodeId === nodes[2].nodeId
      && err.details.checkIndex === 1
      && err.details.policyCode === 'POLICY_REJECT_INLINE_PROBE',
  );
  assert.equal(started, 0);

  // Explicit `prereview: false` is accepted as disabled (compatibility relaxation)
  const receipt = await coordinator.start(owner, {
    runId: 'explicit-false-ok',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    flash: false,
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'stage A', verificationPlan: [{ argv: ['node', '--test', 'a.test.js'] }], prereview: false },
      { nodeId: nodes[2].nodeId, prompt: 'stage B', verificationPlan: [{ argv: ['node', '--test', 'b.test.js'] }], prereview: false },
    ],
    integrationChecks: [{ argv: ['node', '--test', 'int.test.js'] }],
  });
  assert.equal(receipt.runId, 'explicit-false-ok');
});

test('pause and resume handle gate restoration, clean stage re-dispatch with new generation, dirty partial writes, unconfirmed stop, and idempotency', async (t) => {
  const workspace = await makeTempDir();
  t.after(() => cleanup(workspace));
  const owner = 'local-mcp';
  const dataDir = join(workspace, 'data');
  const plans = new PlanStore(dataDir);
  const { nodes } = await plans.create({
    connectionId: owner,
    workspacePath: workspace,
    nodes: [{ title: 'Goal', key: 'root' }, { title: 'A', parentKey: 'root' }, { title: 'B', parentKey: 'root' }],
  });
  const control = new ExecutionControl(dataDir);
  let snapshotDigest = '0'.repeat(64);
  let paused = false;
  let pausing = false;
  const starts = [];
  const stored = new Map();
  let nextDelivery = Promise.withResolvers();
  const engine = {
    posture: () => ({ authorized: true }),
    isRunPausing: () => pausing,
    assertRunActive() { if (paused) throw new JobError('JOB_RUN_PAUSED', 'paused'); },
    assertKnownRunActive() { if (paused) throw new JobError('JOB_RUN_PAUSED', 'paused'); },
    async captureWorkspaceSnapshot() { return { digest: snapshotDigest }; },
    async storedTaskRow(taskId) { return stored.get(taskId) ?? null; },
    async verifyStageCandidate(taskId, _owner, cand) {
      if (cand !== snapshotDigest) throw new JobError('JOB_CANDIDATE_DRIFT', 'drifted');
      return { row: stored.get(taskId), snapshot: { digest: snapshotDigest } };
    },
    async start(request) {
      assert.equal(request[MANAGED_RUN_MARKER], true);
      const id = `task-${starts.length + 1}`;
      starts.push({ id, request });
      return { taskId: id, baseline: { contentDigest: snapshotDigest } };
    },
    async runTaskResult(taskId) {
      const outcome = await nextDelivery.promise;
      stored.set(taskId, outcome);
      return outcome;
    },
    async observeTask() { return { reason: 'ready' }; },
    async runReviewMaterial(taskId) {
      return { candidate: snapshotDigest, baseHead: 'base', patch: '+ok', truncated: false, withheld: false, incomplete: false, checks: [{ status: 'passed' }] };
    },
  };
  const coordinator = new RunCoordinator({ engine, plans, executionControl: control });
  t.after(() => coordinator.dispose());

  const runId = 'resume-run-1';
  const key = executionIdentity(owner, runId);
  await coordinator.start(owner, {
    runId,
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    flash: true,
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: [{ argv: ['node', '--test', 'a.test.js'] }], prereview: true },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: [{ argv: ['node', '--test', 'b.test.js'] }] },
    ],
    integrationChecks: [{ argv: ['node', '--test', 'int.test.js'] }],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(starts.length, 1);

  // 1. Pause while stage 1 is running; unconfirmed stop refuses resume
  paused = true;
  await control.update((state) => {
    state.pauses[key] = { at: Date.now(), pauseId: 'pause-1', taskIds: ['task-1'] };
    state.runs[key].pausedFrom = 'running';
    state.runs[key].status = 'paused';
    state.runs[key].pauseId = 'pause-1';
    state.runs[key].version += 1;
  });
  nextDelivery.resolve({ state: 'cancelled', nativeStopped: true, baseline: { contentDigest: '0'.repeat(64) } });
  await new Promise((r) => setTimeout(r, 20));

  await assert.rejects(() => coordinator.resume(owner, runId, 'pause-1'), { code: 'JOB_RUN_STOP_UNCONFIRMED' });
  await assert.rejects(() => coordinator.resume(owner, runId, 'wrong-pause'), { code: 'JOB_RUN_STOP_UNCONFIRMED' });

  // 2. Confirm native stop with clean matching baseline -> resumes and dispatches generation 1 with NEW requestId
  await control.update((state) => {
    state.pauses[key].receipt = { runId, pauseId: 'pause-1', stopped: true, tasks: [{ taskId: 'task-1', state: 'cancelled', stopped: true }] };
  });
  nextDelivery = Promise.withResolvers();
  paused = false;
  const resumed1 = await coordinator.resume(owner, runId, 'pause-1');
  assert.equal(resumed1.resumed, true);
  assert.equal(resumed1.reason, 'running');
  // Duplicate resume with same pauseId is idempotent and does NOT spawn a duplicate worker
  const dup = await coordinator.resume(owner, runId, 'pause-1');
  assert.equal(dup.repeated, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(starts.length, 2);
  assert.notEqual(starts[1].request.requestId, starts[0].request.requestId);

  // 3. Complete stage 1 into needs-prereview, pause at gate, resume restores gate; drift blocks
  snapshotDigest = 'a'.repeat(64);
  nextDelivery.resolve({
    state: 'awaiting-host-review',
    diff: { candidate: { digest: snapshotDigest } },
    execution: { verification: { status: 'passed', snapshot: snapshotDigest } },
  });
  const gate = await coordinator.observe(owner, { runId }, 2000);
  assert.equal(gate.reason, 'needs-prereview');

  paused = true;
  await control.update((state) => {
    state.pauses[key] = { at: Date.now(), pauseId: 'pause-2', taskIds: [], receipt: { runId, pauseId: 'pause-2', stopped: true, tasks: [] } };
    state.runs[key].pausedFrom = 'needs-prereview';
    state.runs[key].status = 'paused';
    state.runs[key].pauseId = 'pause-2';
    state.runs[key].version += 1;
  });
  paused = false;
  const resumedGate = await coordinator.resume(owner, runId, 'pause-2');
  assert.equal(resumedGate.reason, 'needs-prereview');
  assert.equal(resumedGate.candidate, snapshotDigest);
  assert.equal(resumedGate.prereview.eventId, gate.prereview.eventId);

  // 4. Pause during running stage with dirty partial writes -> preserves site and reports JOB_RUN_DIRTY_AFTER_PAUSE
  const dirtyRunId = 'dirty-pause-run';
  const dirtyKey = executionIdentity(owner, dirtyRunId);
  snapshotDigest = '1'.repeat(64);
  nextDelivery = Promise.withResolvers();
  await coordinator.start(owner, {
    runId: dirtyRunId,
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    flash: false,
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: [{ argv: ['node', '--test', 'a.test.js'] }] },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: [{ argv: ['node', '--test', 'b.test.js'] }] },
    ],
    integrationChecks: [{ argv: ['node', '--test', 'int.test.js'] }],
  });
  await new Promise((r) => setTimeout(r, 20));
  paused = true;
  await control.update((state) => {
    const tid = state.runs[dirtyKey].taskId;
    state.pauses[dirtyKey] = { at: Date.now(), pauseId: 'pause-dirty', taskIds: [tid], receipt: { runId: dirtyRunId, pauseId: 'pause-dirty', stopped: true, tasks: [{ taskId: tid, state: 'cancelled', stopped: true }] } };
    state.runs[dirtyKey].pausedFrom = 'running';
    state.runs[dirtyKey].status = 'paused';
    state.runs[dirtyKey].pauseId = 'pause-dirty';
    state.runs[dirtyKey].version += 1;
  });
  nextDelivery.resolve({ state: 'cancelled', nativeStopped: true, baseline: { contentDigest: '1'.repeat(64) } });
  await new Promise((r) => setTimeout(r, 20));
  // Simulate partial write modifying workspace away from trusted baseline '1'*64
  snapshotDigest = '2'.repeat(64);
  paused = false;
  const dirtyResume = await coordinator.resume(owner, dirtyRunId, 'pause-dirty');
  assert.equal(dirtyResume.reason, 'blocked');
  assert.equal(dirtyResume.block.code, 'JOB_RUN_DIRTY_AFTER_PAUSE');
});

test('intermediate needs-host enters actionable needs-host-prereview, hostPrereview advances same candidate, legacy migrates, and final Flash persists across restart', async (t) => {
  const workspace = await makeTempDir();
  t.after(() => cleanup(workspace));
  const owner = 'local-mcp';
  const dataDir = join(workspace, 'data');
  const plans = new PlanStore(dataDir);
  const { nodes } = await plans.create({
    connectionId: owner,
    workspacePath: workspace,
    nodes: [{ title: 'Goal', key: 'root', goalDescription: 'Ship pilot fix' }, { title: 'A', parentKey: 'root' }, { title: 'B', parentKey: 'root' }],
  });
  const control = new ExecutionControl(dataDir);
  const deliveries = [Promise.withResolvers(), Promise.withResolvers()];
  let truncated = true;
  const candOf = (taskId) => taskId === 'task-1' ? 'a'.repeat(64) : 'b'.repeat(64);
  let count = 0;
  const engine = {
    posture: () => ({ authorized: true }),
    assertRunActive() {},
    assertKnownRunActive() {},
    async start() { count += 1; return { taskId: `task-${count}` }; },
    async runTaskResult(taskId) {
      const idx = Number(taskId.at(-1)) - 1;
      await deliveries[idx].promise;
      return { state: 'awaiting-host-review', diff: { candidate: { digest: candOf(taskId) } }, execution: { verification: { status: 'passed', snapshot: candOf(taskId) } } };
    },
    async verifyStageCandidate(taskId, _o, cand) {
      if (cand !== candOf(taskId)) throw new JobError('JOB_CANDIDATE_DRIFT', 'drift');
      return { snapshot: { digest: cand } };
    },
    async observeTask() { return { reason: 'ready' }; },
    async runReviewMaterial(taskId) {
      return {
        candidate: candOf(taskId),
        baseHead: 'base',
        patch: '+change',
        patchScope: 'cumulative-since-base-head',
        truncated,
        withheld: false,
        incomplete: truncated,
        checks: [{ status: 'passed' }],
      };
    },
  };
  const coordinator = new RunCoordinator({ engine, plans, executionControl: control });
  t.after(() => coordinator.dispose());

  await coordinator.start(owner, {
    runId: 'host-takeover-run',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    flash: true,
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: [{ argv: ['node', '--test', 'a.test.js'] }], prereview: true },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: [{ argv: ['node', '--test', 'b.test.js'] }] },
    ],
    integrationChecks: [{ argv: ['node', '--test', 'int.test.js'] }],
  });
  deliveries[0].resolve();
  const preGate = await coordinator.observe(owner, { runId: 'host-takeover-run' }, 2000);
  assert.equal(preGate.reason, 'needs-prereview');
  const mat1 = await coordinator.material(owner, 'host-takeover-run', preGate.prereview.eventId);
  assert.equal(mat1.hostTakeoverSupported, true);
  assert.equal(mat1.prereviewInputMaxBytes, 32768);
  assert.equal(mat1.stageContext.planGoal, 'Ship pilot fix');

  // Flash cannot pass incomplete material
  await assert.rejects(
    () => coordinator.prereview(owner, {
      runId: 'host-takeover-run', ...preGate.prereview, key: mat1.key, verdict: 'pass', findings: [],
    }),
    { code: 'JOB_RUN_PREREVIEW_INCOMPLETE' },
  );

  // Flash submits needs-host -> enters actionable non-terminal needs-host-prereview (NOT blocked!)
  const escalated = await coordinator.prereview(owner, {
    runId: 'host-takeover-run', ...preGate.prereview, key: mat1.key,
    verdict: 'needs-host', findings: [], invoked: false, skipReason: 'material-truncated',
  });
  assert.equal(escalated.reason, 'needs-host-prereview');
  assert.equal(escalated.actionable, true);
  assert.equal(escalated.terminal, false);

  // Host reads supplementary material and approves the same candidate
  const hostMat = await coordinator.material(owner, 'host-takeover-run', escalated.prereview.eventId);
  assert.equal(hostMat.kind, 'host-pre');
  const hostDecided = await coordinator.hostPrereview(owner, {
    runId: 'host-takeover-run', ...escalated.prereview, key: hostMat.key,
    decision: 'pass', note: 'Inspected large generated fixture and verified passing checks',
    findings: [], operatorSource: 'local-mcp', auditLabel: 'host',
  });
  assert.equal(hostDecided.saved, true);
  assert.equal(hostDecided.reason, 'running');
  // Duplicate identical host decision is idempotent
  const dupHost = await coordinator.hostPrereview(owner, {
    runId: 'host-takeover-run', ...escalated.prereview, key: hostMat.key,
    decision: 'pass', note: 'Inspected large generated fixture and verified passing checks',
    findings: [],
  });
  assert.equal(dupHost.duplicate, true);

  // Final stage completes -> Flash reports changes-requested -> persisted on ready and survives restart!
  truncated = false;
  deliveries[1].resolve();
  const finalGate = await coordinator.observe(owner, { runId: 'host-takeover-run' }, 2000);
  assert.equal(finalGate.prereview.kind, 'final');
  const finalMat = await coordinator.material(owner, 'host-takeover-run', finalGate.prereview.eventId);
  await coordinator.prereview(owner, {
    runId: 'host-takeover-run', ...finalGate.prereview, key: finalMat.key,
    verdict: 'changes-requested',
    invoked: true,
    findings: [{ location: 'src/b.js:10', condition: 'edge case', check: 'node --test b.test.js' }],
    trace: { traceId: 'conv:9', reviewCount: 1 },
  });
  // Simulate process restart with a fresh ExecutionControl + RunCoordinator reading from disk
  const restartedControl = new ExecutionControl(dataDir);
  const restarted = new RunCoordinator({ engine, plans, executionControl: restartedControl });
  t.after(() => restarted.dispose());
  await restarted.recover();
  const afterRestart = await restarted.observe(owner, { runId: 'host-takeover-run' }, 2000);
  assert.equal(afterRestart.reason, 'ready');
  assert.equal(afterRestart.finalFlashReview.verdict, 'changes-requested');
  assert.equal(afterRestart.finalFlashReview.invoked, true);
  assert.equal(afterRestart.finalFlashReview.findings.length, 1);
  assert.deepEqual(afterRestart.finalFlashReview.trace, { traceId: 'conv:9', reviewCount: 1 });
});

test('waitForRun and run CLI project human-gate flags identically to single-task wait and preserve failureAck across heartbeats, stage advance, and exceptions', async () => {
  const pendingPermission = {
    requestId: 'req-1',
    state: 'pending',
    toolName: 'bash',
    fingerprint: 'fp-1',
    arguments: '{"command":"npm test"}',
    argumentsComplete: true,
    completeness: 'complete',
  };
  const pendingQuestion = {
    requestId: 'q-1',
    state: 'pending',
    questions: [{ id: 'choice', prompt: 'Pick one', options: ['A', 'B'] }],
  };
  const ack = { acknowledged: true, eventId: 'evt-99', reason: 'acknowledged' };

  // 1. Permission gate via waitForRun + boundedJson
  let calls = 0;
  const sentAcks = [];
  const permAns = await waitForRun({
    runId: 'run-gate',
    waitMs: 5_000,
    ackFailureEventId: 'evt-99',
    now: () => calls * 1000,
    sleep: async () => {},
    callExecution: async (_route, payload) => {
      calls += 1;
      sentAcks.push(payload.ackFailureEventId ?? null);
      if (calls === 1) return { ok: true, runId: 'run-gate', reason: 'heartbeat', failureAck: ack };
      return {
        ok: true,
        runId: 'run-gate',
        taskId: 'task-1',
        stage: 1,
        stageCount: 2,
        reason: 'permission',
        actionable: true,
        terminal: false,
        permission: { pending: pendingPermission },
        task: { taskId: 'task-1', state: 'running', phase: 'awaiting-permission', prompt: 'SECRET_SHOULD_BE_STRIPPED' },
      };
    },
  });
  assert.equal(permAns.permissionDecidable, true);
  assert.equal(permAns.permission.requestId, 'req-1');
  assert.equal(permAns.task.prompt, undefined);
  assert.deepEqual(permAns.failureAck, ack);
  assert.deepEqual(sentAcks, ['evt-99', null], 'must stop resending ackFailureEventId once confirmed');
  const shortPermJson = JSON.parse(boundedJson(permAns).text);
  assert.equal(shortPermJson.permissionDecidable, true);

  // 2. Question gate via runWaitCli (--run) carries questionAnswerable & grantsAccess: false
  const cliRes = await runWaitCli(['--run', 'run-q', '--wait-seconds', '10'], {
    config: { baseUrl: 'http://127.0.0.1:9999', discoveryFile: '', timeoutMs: 10_000 },
    callExecution: async () => ({
      ok: true,
      runId: 'run-q',
      taskId: 'task-2',
      reason: 'question',
      actionable: true,
      terminal: false,
      question: { pending: pendingQuestion },
    }),
  });
  assert.equal(cliRes.exitCode, 0);
  assert.equal(cliRes.output.questionAnswerable, true);
  assert.equal(cliRes.output.grantsAccess, false);

  // 3. Exception thrown after ack preserves failureAck on the thrown error
  let errCalls = 0;
  await assert.rejects(
    () => waitForRun({
      runId: 'run-err',
      waitMs: 5_000,
      ackFailureEventId: 'evt-99',
      now: () => errCalls * 1000,
      sleep: async () => {},
      callExecution: async () => {
        errCalls += 1;
        if (errCalls === 1) return { ok: true, runId: 'run-err', reason: 'heartbeat', failureAck: ack };
        throw Object.assign(new Error('endpoint down'), { code: 'MCP_HARNESS_UNREACHABLE' });
      },
    }),
    (err) => err.code === 'MCP_HARNESS_UNREACHABLE' && err.failureAck?.eventId === 'evt-99',
  );

  // 4. MCP delegate_plan schema validates start-run subfields
  const server = createMcpServer({ callExecution: async () => ({ ok: true }) });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const badStart = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'delegate_plan',
      arguments: {
        action: 'start-run',
        run: { runId: 'r1', planId: 'p1', workspacePath: '/repo', stages: [{ nodeId: 'n1', prompt: 'x', verificationPlan: [{ argv: ['node', '--test'] }] }], integrationChecks: [] },
      },
    },
  });
  assert.equal(badStart.result.isError, true);
});

test('ExecutionControl compacts archived runs, prunes expired archived runs, protects pending-final-review runs, and isolates non-run writes under capacity', async (t) => {
  const dir = await makeTempDir();
  t.after(() => cleanup(dir));
  const control = new ExecutionControl(dir, { maxRuns: 3, runRetentionMs: 1000 });
  const t0 = 10_000;

  // Populate 3 runs: 1 archived (final review recorded), 1 pending-final-review (ready, no review), 1 active
  await control.update((state) => {
    state.runs.archived1 = {
      owner: 'local-mcp', runId: 'r-arch', planId: 'p1', identity: 'i1', workspace: dir,
      stages: [{ nodeId: 'n1', title: 'S1', prompt: 'BIG PROMPT '.repeat(200), checks: [], prereview: false }],
      status: 'ready', index: 0, taskId: 't-arch', candidate: 'c'.repeat(64), completed: [],
      endedAt: t0, finalReviewRecordedAt: t0,
    };
    state.runs.pendingFinal = {
      owner: 'local-mcp', runId: 'r-pending', planId: 'p2', identity: 'i2', workspace: dir,
      stages: [{ nodeId: 'n2', title: 'S2', prompt: 'keep me', checks: [], prereview: false }],
      status: 'ready', index: 0, taskId: 't-pend', candidate: 'd'.repeat(64), completed: [],
      endedAt: t0,
    };
    state.runs.active1 = {
      owner: 'local-mcp', runId: 'r-active', planId: 'p3', identity: 'i3', workspace: dir,
      stages: [{ nodeId: 'n3', title: 'S3', prompt: 'running', checks: [], prereview: false }],
      status: 'running', index: 0, taskId: 't-act', candidate: null, completed: [],
    };
  }, t0);

  // Archived run was compacted (prompt stripped, identity & candidate retained)
  const afterCompact = await control.read((s) => s.runs.archived1);
  assert.equal(afterCompact.compacted, true);
  assert.equal(afterCompact.stages[0].prompt, undefined);
  assert.equal(afterCompact.candidate, 'c'.repeat(64));

  // At capacity (3/3) BEFORE retention expires: adding a 4th run is refused with JOB_RUN_CAPACITY_REACHED
  await assert.rejects(
    () => control.update((state) => {
      state.runs.extra = {
        owner: 'local-mcp', runId: 'r-extra', planId: 'p4', identity: 'i4', workspace: dir,
        stages: [], status: 'running', index: 0, taskId: null, candidate: null, completed: [],
      };
    }, t0 + 500),
    { code: 'JOB_RUN_CAPACITY_REACHED' },
  );

  // Low-volume pause/request writes STILL succeed at capacity!
  await control.update((state) => {
    state.pauses.p1 = { at: t0 + 500, pauseId: 'pause-cap', taskIds: [] };
    state.requests.req1 = { at: t0 + 500, owner: 'local-mcp', taskId: 't-cap', identity: 'x' };
  }, t0 + 500);

  // Past retention (t0 + 2000): archived1 is pruned automatically, pendingFinal & active1 survive, and new run succeeds!
  await control.update((state) => {
    state.runs.extra = {
      owner: 'local-mcp', runId: 'r-extra', planId: 'p4', identity: 'i4', workspace: dir,
      stages: [], status: 'running', index: 0, taskId: null, candidate: null, completed: [],
    };
  }, t0 + 2000);
  const finalKeys = await control.read((s) => Object.keys(s.runs));
  assert.equal(finalKeys.includes('archived1'), false);
  assert.equal(finalKeys.includes('pendingFinal'), true);
  assert.equal(finalKeys.includes('active1'), true);
  assert.equal(finalKeys.includes('extra'), true);

  // Managed stage task without guardrail fails closed; ordinary single task with runId is allowed
  const coordinator = new RunCoordinator({
    engine: { posture: () => ({ authorized: true }), assertRunActive() {} },
    plans: new PlanStore(dir),
    executionControl: control,
  });
  t.after(() => coordinator.dispose());
  await assert.rejects(
    () => coordinator.assertReviewAllowed({ connectionId: 'local-mcp', runId: 'gone-run', taskId: 't-1', managedRun: true }),
    { code: 'JOB_RUN_FINAL_REVIEW_REQUIRED' },
  );
  await assert.doesNotReject(
    () => coordinator.assertReviewAllowed({ connectionId: 'local-mcp', runId: 'ordinary-single-run', taskId: 't-single' }),
  );
});

test('Phase 0.1: pause racing with in-flight start receipt reconciles pendingDispatch and allocates new generation instead of replaying cancelled task', async (t) => {
  const workspace = await makeTempDir();
  t.after(() => cleanup(workspace));
  const owner = 'local-mcp';
  const dataDir = join(workspace, 'data');
  const plans = new PlanStore(dataDir);
  const { nodes } = await plans.create({
    connectionId: owner,
    workspacePath: workspace,
    nodes: [{ title: 'Goal', key: 'root' }, { title: 'A', parentKey: 'root' }, { title: 'B', parentKey: 'root' }],
  });
  const control = new ExecutionControl(dataDir);
  const runId = 'pause-race-run';
  const key = executionIdentity(owner, runId);
  let paused = false;
  let snapshotDigest = '0'.repeat(64);
  const starts = [];
  const stored = new Map();
  const firstStartEntered = Promise.withResolvers();
  const firstStartRelease = Promise.withResolvers();
  const secondDelivery = Promise.withResolvers();
  const thirdDelivery = Promise.withResolvers();

  const engine = {
    posture: () => ({ authorized: true }),
    assertRunActive() { if (paused) throw new JobError('JOB_RUN_PAUSED', 'paused'); },
    assertKnownRunActive() { if (paused) throw new JobError('JOB_RUN_PAUSED', 'paused'); },
    async captureWorkspaceSnapshot() { return { digest: snapshotDigest }; },
    async storedTaskRow(taskId) { return stored.get(taskId) ?? null; },
    async verifyStageCandidate(_taskId, _o, cand) {
      if (cand !== snapshotDigest) throw new JobError('JOB_CANDIDATE_DRIFT', 'drift');
      return { snapshot: { digest: snapshotDigest } };
    },
    async start(request) {
      const reqKey = executionIdentity(owner, request.requestId);
      const existingReq = await control.read((s) => s.requests[reqKey]);
      if (existingReq) {
        return stored.get(existingReq.taskId) ?? { taskId: existingReq.taskId, state: 'cancelled' };
      }
      const taskId = `task-${starts.length + 1}`;
      starts.push({ taskId, request });
      await control.update((s) => {
        s.requests[reqKey] = { identity: 'id', owner, taskId, at: Date.now() };
      }, Date.now(), { lifecycle: true });
      if (starts.length === 1) {
        firstStartEntered.resolve(taskId);
        await firstStartRelease.promise;
      }
      return { taskId, baseline: { contentDigest: snapshotDigest } };
    },
    async runTaskResult(taskId) {
      if (taskId === 'task-1') return stored.get('task-1');
      if (taskId === 'task-2') {
        const res = await secondDelivery.promise;
        stored.set(taskId, res);
        return res;
      }
      const res = await thirdDelivery.promise;
      stored.set(taskId, res);
      return res;
    },
    async observeTask() { return { reason: 'ready' }; },
  };
  const coordinator = new RunCoordinator({ engine, plans, executionControl: control });
  t.after(() => coordinator.dispose());

  await coordinator.start(owner, {
    runId,
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    flash: false,
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: [{ argv: ['node', '--test', 'a.test.js'] }] },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: [{ argv: ['node', '--test', 'b.test.js'] }] },
    ],
    integrationChecks: [{ argv: ['node', '--test', 'int.test.js'] }],
  });

  // Wait until engine.start reserved task-1, BEFORE drive() writes run.taskId!
  const firstTaskId = await firstStartEntered.promise;
  assert.equal(await control.read((s) => s.runs[key].taskId), null);
  assert.ok(await control.read((s) => s.runs[key].pendingDispatch?.requestId));

  // Pause happens while engine.start receipt is still in flight; task-1 is cancelled natively.
  paused = true;
  stored.set(firstTaskId, { taskId: firstTaskId, state: 'cancelled', nativeStopped: true, baseline: { contentDigest: snapshotDigest } });
  await control.update((s) => {
    s.pauses[key] = {
      at: Date.now(),
      pauseId: 'pause-race-1',
      taskIds: [firstTaskId],
      receipt: { runId, pauseId: 'pause-race-1', stopped: true, tasks: [{ taskId: firstTaskId, state: 'cancelled', stopped: true }] },
    };
    s.runs[key].pausedFrom = 'running';
    s.runs[key].status = 'paused';
    s.runs[key].pauseId = 'pause-race-1';
    s.runs[key].version += 1;
  }, Date.now(), { lifecycle: true });

  // Late start receipt arrives after pause bumped run.version -> CAS rejects saving task-1
  firstStartRelease.resolve();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(await control.read((s) => s.runs[key].taskId), null);

  // Resume reconciles pendingDispatch + state.requests, allocates generation 1 (NEW requestId), and completes cleanly!
  paused = false;
  const resumed = await coordinator.resume(owner, runId, 'pause-race-1');
  assert.equal(resumed.reason, 'running');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(starts.length, 2);
  assert.notEqual(starts[1].request.requestId, starts[0].request.requestId);
  assert.equal(starts[1].request.expectedBaselineDigest, snapshotDigest);

  snapshotDigest = 'a'.repeat(64);
  secondDelivery.resolve({
    state: 'awaiting-host-review',
    diff: { candidate: { digest: snapshotDigest } },
    execution: { verification: { status: 'passed', snapshot: snapshotDigest } },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(starts.length, 3);
  snapshotDigest = 'b'.repeat(64);
  thirdDelivery.resolve({
    state: 'awaiting-host-review',
    diff: { candidate: { digest: snapshotDigest } },
    execution: { verification: { status: 'passed', snapshot: snapshotDigest } },
  });
  const final = await coordinator.observe(owner, { runId }, 2000);
  assert.equal(final.reason, 'ready');
  assert.equal(final.taskId, 'task-3');
});

test('Phase 0.2: needs-verification converges across pause race, restart, and lost callback while pending tasks stay needs-verification', async (t) => {
  const workspace = await makeTempDir();
  t.after(() => cleanup(workspace));
  const owner = 'local-mcp';
  const dataDir = join(workspace, 'data');
  const plans = new PlanStore(dataDir);
  const { nodes } = await plans.create({
    connectionId: owner,
    workspacePath: workspace,
    nodes: [{ title: 'Goal', key: 'root' }, { title: 'A', parentKey: 'root' }, { title: 'B', parentKey: 'root' }],
  });
  const control = new ExecutionControl(dataDir);
  const cand1 = 'a'.repeat(64);
  const stored = new Map();
  let paused = false;
  let count = 0;
  const engine = {
    posture: () => ({ authorized: true }),
    assertRunActive() { if (paused) throw new JobError('JOB_RUN_PAUSED', 'paused'); },
    assertKnownRunActive() { if (paused) throw new JobError('JOB_RUN_PAUSED', 'paused'); },
    async storedTaskRow(taskId) { return stored.get(taskId) ?? null; },
    async verifyStageCandidate() { return { snapshot: { digest: cand1 } }; },
    async start() { count += 1; return { taskId: `task-${count}` }; },
    async runTaskResult(taskId) { return stored.get(taskId); },
    async observeTask() { return { reason: 'ready' }; },
    async runReviewMaterial() { return { candidate: cand1, patch: '+ok', checks: [{ status: 'passed' }] }; },
  };
  const coordinator = new RunCoordinator({ engine, plans, executionControl: control });
  t.after(() => coordinator.dispose());

  // 1. Start into needs-verification, then verify passes while paused (callback raced with pause)
  stored.set('task-1', {
    taskId: 'task-1',
    state: 'awaiting-host-verification',
    diff: { candidate: { digest: cand1 } },
    execution: { verification: { status: 'blocked', snapshot: cand1, hostVerification: {} } },
  });
  const runId = 'verify-converge-1';
  const key = executionIdentity(owner, runId);
  await coordinator.start(owner, {
    runId,
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    flash: true,
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: [{ argv: ['node', '--test', 'a.test.js'] }], prereview: true },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: [{ argv: ['node', '--test', 'b.test.js'] }] },
    ],
    integrationChecks: [{ argv: ['node', '--test', 'int.test.js'] }],
  });
  assert.equal((await coordinator.observe(owner, { runId }, 2000)).reason, 'needs-verification');

  // Pause while needs-verification; meanwhile host verification succeeds on disk (callback missed/raced)
  paused = true;
  await control.update((s) => {
    s.pauses[key] = { at: Date.now(), pauseId: 'p-v1', taskIds: [], receipt: { runId, pauseId: 'p-v1', stopped: true, tasks: [] } };
    s.runs[key].pausedFrom = 'needs-verification';
    s.runs[key].status = 'paused';
    s.runs[key].pauseId = 'p-v1';
    s.runs[key].version += 1;
  }, Date.now(), { lifecycle: true });
  stored.set('task-1', {
    taskId: 'task-1',
    state: 'awaiting-host-review',
    diff: { candidate: { digest: cand1 } },
    execution: { verification: { status: 'passed', snapshot: cand1 } },
  });
  paused = false;
  const resumed = await coordinator.resume(owner, runId, 'p-v1');
  assert.equal(resumed.reason, 'running');
  const gate = await coordinator.observe(owner, { runId }, 2000);
  assert.equal(gate.reason, 'needs-prereview');
  assert.equal(count, 1, 'must advance same task to prereview gate without starting a duplicate worker');

  // 2. Restart with one passed needs-verification run and one still-pending needs-verification run
  const runPassedId = 'verify-restart-passed';
  const runPendingId = 'verify-restart-pending';
  stored.set('task-pass', {
    taskId: 'task-pass',
    state: 'awaiting-host-review',
    diff: { candidate: { digest: cand1 } },
    execution: { verification: { status: 'passed', snapshot: cand1 } },
  });
  stored.set('task-pend', {
    taskId: 'task-pend',
    state: 'awaiting-host-verification',
    diff: { candidate: { digest: cand1 } },
    execution: { verification: { status: 'blocked', snapshot: cand1, hostVerification: {} } },
  });
  await control.update((s) => {
    s.runs[executionIdentity(owner, runPassedId)] = {
      owner, runId: runPassedId, planId: nodes[0].nodeId, identity: 'id-p1', workspace,
      stages: [
        { nodeId: nodes[1].nodeId, title: 'A', prompt: 'A', checks: [], prereview: true },
        { nodeId: nodes[2].nodeId, title: 'B', prompt: 'B', checks: [], prereview: false },
      ],
      flash: true, status: 'needs-verification', index: 0, taskId: 'task-pass', candidate: cand1,
      attempt: 0, version: 1, completed: [], previousTasks: [],
    };
    s.runs[executionIdentity(owner, runPendingId)] = {
      owner, runId: runPendingId, planId: nodes[0].nodeId, identity: 'id-p2', workspace,
      stages: [
        { nodeId: nodes[1].nodeId, title: 'A', prompt: 'A', checks: [], prereview: true },
        { nodeId: nodes[2].nodeId, title: 'B', prompt: 'B', checks: [], prereview: false },
      ],
      flash: true, status: 'needs-verification', index: 0, taskId: 'task-pend', candidate: cand1,
      attempt: 0, version: 1, completed: [], previousTasks: [],
    };
  });
  const restarted = new RunCoordinator({ engine, plans, executionControl: new ExecutionControl(dataDir) });
  t.after(() => restarted.dispose());
  await restarted.recover();
  assert.equal((await restarted.observe(owner, { runId: runPassedId }, 2000)).reason, 'needs-prereview');
  assert.equal((await restarted.observe(owner, { runId: runPendingId }, 2000)).reason, 'needs-verification');
});

test('Phase 0.3 & 0.5: legacy migration before compaction, idempotent host block, retired guardrails, lifecycle capacity headroom, final-review backfill, and idempotent start-run retry', async (t) => {
  const workspace = await makeTempDir();
  t.after(() => cleanup(workspace));
  const owner = 'local-mcp';
  const dataDir = join(workspace, 'data');
  const plans = new PlanStore(dataDir);
  const { nodes } = await plans.create({
    connectionId: owner,
    workspacePath: workspace,
    nodes: [{ title: 'Goal', key: 'root' }, { title: 'A', parentKey: 'root' }, { title: 'B', parentKey: 'root' }],
  });
  const cand = 'c'.repeat(64);
  const t0 = 100_000;
  const control = new ExecutionControl(dataDir, { maxRuns: 4, maxRunsBytes: 4096, runRetentionMs: 1000 });

  // 1. Legacy JOB_RUN_PREREVIEW_NEEDS_HOST (without timestamps!) is migrated BEFORE compaction
  //    and keeps its findings + stage B prompt intact!
  const legacyKey = executionIdentity(owner, 'legacy-needs-host');
  const timelessBlockedKey = executionIdentity(owner, 'timeless-blocked');
  const legacyExpiredKey = executionIdentity(owner, 'legacy-expired-managed');
  await control.update((state) => {
    state.runs[legacyKey] = {
      owner, runId: 'legacy-needs-host', planId: nodes[0].nodeId, identity: 'id-leg', workspace,
      stages: [
        { nodeId: nodes[1].nodeId, title: 'A', prompt: 'Stage A prompt', checks: [], prereview: true },
        { nodeId: nodes[2].nodeId, title: 'B', prompt: 'Stage B MUST SURVIVE', checks: [], prereview: false },
      ],
      flash: true, status: 'blocked', index: 0, taskId: 'task-leg-1', candidate: cand,
      attempt: 0, version: 1, completed: [], previousTasks: [],
      block: { code: 'JOB_RUN_PREREVIEW_NEEDS_HOST', message: 'needs host' },
      findings: [{ location: 'a.js:1', condition: 'bug', check: 'node --test a.test.js' }],
    };
    state.runs[timelessBlockedKey] = {
      owner, runId: 'timeless-blocked', planId: nodes[0].nodeId, identity: 'id-tb', workspace,
      stages: [{ nodeId: nodes[1].nodeId, title: 'A', prompt: 'gone', checks: [], prereview: false }],
      flash: false, status: 'blocked', index: 0, taskId: 'task-tb-1', candidate: null,
      attempt: 0, version: 1, completed: [], previousTasks: [],
      block: { code: 'JOB_RUN_FAILED', message: 'failed' },
    };
    state.runs[legacyExpiredKey] = {
      owner, runId: 'legacy-expired-managed', planId: nodes[0].nodeId, identity: 'id-exp', workspace,
      stages: [
        { nodeId: nodes[1].nodeId, title: 'A', prompt: 'A', checks: [], prereview: false },
        { nodeId: nodes[2].nodeId, title: 'B', prompt: 'B', checks: [], prereview: false },
      ],
      flash: false, status: 'blocked', index: 0, taskId: 'task-legacy-unmarked', candidate: cand,
      attempt: 0, version: 1, completed: [], previousTasks: [],
      block: { code: 'JOB_RUN_HOST_BLOCKED', message: 'blocked' },
      endedAt: t0 - 2000,
    };
  }, t0);

  const migrated = await control.read((s) => s.runs[legacyKey]);
  assert.equal(migrated.status, 'needs-host-prereview');
  assert.equal(migrated.compacted, undefined);
  assert.equal(migrated.stages[1].prompt, 'Stage B MUST SURVIVE');
  assert.equal(migrated.findings.length, 1);

  // Timeless blocked run got an explicit retention timestamp at t0 and is pruned at t0 + 1500
  const timelessStamped = await control.read((s) => s.runs[timelessBlockedKey]);
  assert.equal(timelessStamped.endedAt, t0);
  await control.update(() => {}, t0 + 1500);
  assert.equal(await control.read((s) => s.runs[timelessBlockedKey]), undefined);
  assert.ok(await control.read((s) => s.runs[legacyKey]), 'migrated recoverable run must not be pruned');

  // Legacy managed task WITHOUT `managedRun: true` is STILL rejected after its expired run was pruned,
  // while an ordinary single task with the SAME runId is allowed!
  assert.equal(await control.read((s) => s.runs[legacyExpiredKey]), undefined);
  const storedRows = new Map();
  let fakeNow = t0 + 2000;
  const engine = {
    clock: () => fakeNow,
    posture: () => ({ authorized: true }),
    assertRunActive() {},
    assertKnownRunActive() {},
    async verifyStageCandidate() { return { snapshot: { digest: cand } }; },
    async storedTaskRow(taskId) { return storedRows.get(taskId) ?? null; },
  };
  const coordinator = new RunCoordinator({ engine, plans, executionControl: control });
  t.after(() => coordinator.dispose());
  await assert.rejects(
    () => coordinator.assertReviewAllowed({ connectionId: owner, runId: 'legacy-expired-managed', taskId: 'task-legacy-unmarked' }),
    { code: 'JOB_RUN_FINAL_REVIEW_REQUIRED' },
  );
  await assert.doesNotReject(
    () => coordinator.assertReviewAllowed({ connectionId: owner, runId: 'legacy-expired-managed', taskId: 'ordinary-single-task' }),
  );

  // 2. Host `block` decision on needs-host-prereview is idempotent even after immediate compaction!
  const blockInput = {
    runId: 'legacy-needs-host',
    eventId: migrated.review.eventId,
    key: migrated.review.key,
    candidate: cand,
    nodeId: nodes[1].nodeId,
    taskId: 'task-leg-1',
    decision: 'block',
    note: 'Blocking after manual review',
    findings: [],
  };
  const firstBlock = await coordinator.hostPrereview(owner, blockInput);
  assert.equal(firstBlock.saved, true);
  assert.equal(firstBlock.reason, 'blocked');
  const dupBlock = await coordinator.hostPrereview(owner, blockInput);
  assert.equal(dupBlock.saved, true);
  assert.equal(dupBlock.duplicate, true);

  // 3. Startup reconciliation of final host review persisted in history when control update had failed
  const readyRunId = 'ready-needs-backfill';
  const readyKey = executionIdentity(owner, readyRunId);
  storedRows.set('task-final-1', {
    taskId: 'task-final-1',
    diff: { candidate: { digest: cand } },
    hostAcceptance: { accepted: true, state: 'accepted', acceptedAt: t0 + 2000 },
  });
  await control.update((state) => {
    state.runs[readyKey] = {
      owner, runId: readyRunId, planId: nodes[0].nodeId, identity: 'id-rf', workspace,
      stages: [{ nodeId: nodes[1].nodeId, title: 'A', prompt: 'A', checks: [], prereview: false }],
      flash: false, status: 'ready', index: 0, taskId: 'task-final-1', candidate: cand,
      attempt: 0, version: 1, completed: [], previousTasks: [], endedAt: t0 + 1800,
    };
  }, t0 + 2000);
  await coordinator.recover();
  const reconciledReady = await control.read((s) => s.runs[readyKey]);
  assert.equal(reconciledReady.finalReviewDecision, 'accepted');
  assert.equal(reconciledReady.finalReviewRecordedAt, t0 + 2000);
  assert.equal(reconciledReady.compacted, true);

  // 4. Lifecycle headroom allows pausing/updating existing runs even when run bytes hit maxRunsBytes,
  //    while new run admission is still refused.
  const tightDir = await makeTempDir();
  t.after(() => cleanup(tightDir));
  const tightRun = {
    owner, runId: 'tight-1', planId: nodes[0].nodeId, identity: 'id-tight', workspace: tightDir,
    stages: [{ nodeId: nodes[1].nodeId, title: 'A', prompt: 'short', checks: [], prereview: false }],
    status: 'running', index: 0, taskId: null, candidate: null, version: 1, completed: [],
  };
  const exactCeiling = Buffer.byteLength(JSON.stringify({ tight: tightRun }));
  const tightControl = new ExecutionControl(tightDir, { maxRuns: 4, maxRunsBytes: exactCeiling });
  await tightControl.update((s) => { s.runs.tight = tightRun; }, t0);
  await assert.rejects(
    () => tightControl.update((s) => { s.runs.another = { ...tightRun, runId: 'tight-2', identity: 'id-2' }; }, t0),
    { code: 'JOB_RUN_CAPACITY_REACHED' },
  );
  // Lifecycle pause write on existing run succeeds using reserved headroom!
  await tightControl.update((s) => {
    s.pauses.tight = { at: t0, pauseId: 'p-tight', taskIds: [] };
    s.runs.tight.status = 'paused';
    s.runs.tight.pausedFrom = 'running';
    s.runs.tight.pauseId = 'p-tight';
    s.runs.tight.block = { code: 'JOB_RUN_PAUSED', message: 'paused at capacity ceiling' };
  }, t0, { lifecycle: true });
  assert.equal((await tightControl.read((s) => s.runs.tight.status)), 'paused');

  // 5. Idempotent start-run retry returns existing receipt BEFORE live policy check
  const retryRunId = 'idempotent-retry-run';
  const retryReq = {
    runId: retryRunId,
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    flash: false,
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: [{ argv: ['node', '--test', 'a.test.js'] }] },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: [{ argv: ['node', '--test', 'b.test.js'] }] },
    ],
    integrationChecks: [{ argv: ['node', '--test', 'int.test.js'] }],
  };
  const retryCoord = new RunCoordinator({
    engine: {
      posture: () => ({ authorized: true }),
      assertRunActive() {},
      assertKnownRunActive() {},
      async start() { return { taskId: 'task-r1' }; },
      async runTaskResult() { return new Promise(() => {}); },
    },
    plans,
    executionControl: new ExecutionControl(await makeTempDir()),
  });
  t.after(() => retryCoord.dispose());
  const firstStart = await retryCoord.start(owner, retryReq);
  assert.equal(firstStart.runId, retryRunId);
  // Second identical call returns existing receipt cleanly without conflict
  const secondStart = await retryCoord.start(owner, retryReq);
  assert.equal(secondStart.runId, retryRunId);
});
