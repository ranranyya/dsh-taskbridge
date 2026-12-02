import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { JobError } from '../src/jobs/engine.js';
import { ExecutionControl } from '../src/jobs/execution-control.js';
import { PlanStore } from '../src/jobs/plan-store.js';
import { RunCoordinator } from '../src/jobs/run-coordinator.js';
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
    authorizationMode: 'switch', posture: () => ({ authorized: true }),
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

test('verified intermediate completion automatically advances the same worktree', async (t) => {
  const { coordinator, owner, request, inputs, reached, deliveries, wait } = await fixture(t, false);
  await coordinator.start(owner, request);
  await coordinator.start(owner, request);
  await reached[0].promise;
  assert.equal(inputs.length, 1);
  deliveries[0].resolve();
  await reached[1].promise;
  assert.equal(inputs[1].reuseWorktreeFromTaskId, 'task-1');
  assert.equal(inputs[1].verifiedParent, true);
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
  assert.equal(inputs[1].reuseWorktreeFromTaskId, pending.taskId);
  deliveries[1].resolve();
  assert.equal((await wait()).reason, 'needs-prereview');
});
