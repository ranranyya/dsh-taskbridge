import test from 'node:test';
import assert from 'node:assert/strict';
import { listenForHosts } from '../src/runtime/host-transport.js';
import { publishRuntimeEndpoint } from '../src/runtime/endpoint-discovery.js';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { createExecutionHandler } from '../src/http/execution-plane.js';
import { wrapUserPlaneRoutes } from '../src/http/user-plane.js';
import { JobError } from '../src/jobs/engine.js';
import { ExecutionControl, executionIdentity } from '../src/jobs/execution-control.js';
import { PlanStore } from '../src/jobs/plan-store.js';
import { RunCoordinator } from '../src/jobs/run-coordinator.js';
import { createMcpServer, TOOLS } from '../src/mcp/server.js';
import {
  REVIEWER_AUTH_FILE,
  RunReviewerCapabilities,
  publishReviewerAuth,
} from '../src/runtime/run-reviewer-capabilities.js';
import { runControl } from '../bin/dsh-delegate-control.js';
import { createExecutionClient } from '../bin/dsh-delegate-mcp.js';
import { cleanup, makeTempDir } from './helpers/fakes.js';

async function policyFixture(t, { withCapabilities = true, stageCount = 2 } = {}) {
  const workspace = await makeTempDir();
  t.after(() => cleanup(workspace));
  const owner = 'local-mcp';
  const dataDir = join(workspace, 'data');
  const plans = new PlanStore(dataDir);
  const stageDefs = Array.from({ length: stageCount }, (_, i) => ({
    title: `Stage ${i + 1}`,
    parentKey: 'root',
  }));
  const { nodes } = await plans.create({
    connectionId: owner,
    workspacePath: workspace,
    nodes: [{ title: 'Migration Plan', key: 'root', goalDescription: 'Ship review policy v2' }, ...stageDefs],
  });
  let nowMs = 1_000_000;
  const clock = () => nowMs;
  const control = new ExecutionControl(dataDir);
  const capabilities = withCapabilities
    ? new RunReviewerCapabilities({ instanceId: 'inst-test-0001', registrationSecret: 'secret-test-0123456789abcdef', clock })
    : null;
  const starts = [];
  const deliveries = [];
  let seq = 0;
  const candMap = new Map();
  const engine = {
    clock,
    posture: () => ({ authorized: true }),
    assertRunActive() {},
    assertKnownRunActive() {},
    async captureWorkspaceSnapshot() { return { digest: '0'.repeat(64) }; },
    async verifyStageCandidate(taskId, _o, cand) {
      if (candMap.get(taskId) !== cand) throw new JobError('JOB_CANDIDATE_DRIFT', 'drift');
      return { snapshot: { digest: cand } };
    },
    async start(request) {
      seq += 1;
      const taskId = `task-${seq}`;
      const cand = String(seq).padStart(2, '0').repeat(32);
      candMap.set(taskId, cand);
      const d = Promise.withResolvers();
      deliveries.push({ taskId, cand, resolver: d });
      starts.push({ taskId, request });
      return { taskId, baseline: { contentDigest: '0'.repeat(64) } };
    },
    async runTaskResult(taskId) {
      const entry = deliveries.find((d) => d.taskId === taskId);
      const result = await entry.resolver.promise;
      return result ?? {
        state: 'awaiting-host-review',
        diff: { candidate: { digest: entry.cand } },
        execution: { verification: { status: 'passed', snapshot: entry.cand } },
      };
    },
    async observeTask() { return { reason: 'ready' }; },
    async runReviewMaterial(taskId) {
      return {
        candidate: candMap.get(taskId),
        baseHead: 'base-head',
        patch: '+delivery',
        patchScope: 'cumulative-since-base-head',
        truncated: false,
        withheld: false,
        incomplete: false,
        checks: [{ status: 'passed' }],
      };
    },
  };
  const coordinator = new RunCoordinator({
    engine,
    plans,
    executionControl: control,
    reviewerCapabilities: capabilities,
    gateTimeoutMs: 5_000,
  });
  t.after(() => coordinator.dispose());

  const registerReady = (runId, extra = {}) => capabilities.register(owner, {
    runId,
    instanceId: capabilities.instanceId,
    registrationSecret: capabilities.registrationSecret,
    adapterId: 'test-adapter',
    protocolVersion: 2,
    ...extra,
  }, { trustedSurface: 'execution-plane' });

  const checks = [{ argv: ['node', '--test', 'a.test.js'], minPassed: 1 }];
  const integrationChecks = [{ argv: ['node', '--test', 'int.test.js'] }];

  return {
    workspace, dataDir, owner, nodes, control, capabilities, engine, coordinator,
    starts, deliveries, checks, integrationChecks, registerReady,
    advanceClock(ms) { nowMs += ms; },
    setClock(ms) { nowMs = ms; },
    async waitForStart(n) {
      for (let i = 0; i < 100; i += 1) {
        if (starts.length >= n) return starts[n - 1];
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error(`timed out waiting for start #${n}`);
    },
  };
}

test('L3/L4 compatibility matrix: rejects mixed flash+reviewPolicy, exposes 7 verification fields in MCP schema, and supports all 4 v2 combinations', async (t) => {
  const fx = await policyFixture(t);
  const { coordinator, owner, nodes, workspace, checks, integrationChecks, registerReady, deliveries, waitForStart } = fx;

  // 0. MCP schema exposes all 7 verification fields on start-run checks
  const planTool = TOOLS.find((tool) => tool.name === 'delegate_plan');
  const checkProps = Object.keys(planTool.inputSchema.properties.run.properties.integrationChecks.items.properties).sort();
  assert.deepEqual(checkProps, ['argv', 'cwd', 'inputs', 'maxSkipped', 'minPassed', 'timeoutSeconds', 'unrelatedPaths']);

  const criteriaA = [{ id: 'api-compat', text: '旧参数仍返回原约定状态码与字段 🚀' }];

  // 1. Mixed `flash` + `reviewPolicy` is rejected both in MCP and L4
  const mixedRun = {
    runId: 'mixed-run',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    flash: true,
    reviewPolicy: { final: 'off' },
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: checks },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: checks },
    ],
    integrationChecks,
  };
  await assert.rejects(() => coordinator.start(owner, mixedRun), { code: 'JOB_RUN_INVALID' });
  const mcp = createMcpServer({ callExecution: async () => ({ ok: true }) });
  await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const mcpMixed = await mcp.handle({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'delegate_plan', arguments: { action: 'start-run', run: mixedRun } },
  });
  assert.equal(mcpMixed.result.isError, true);

  // 2. Final stage prereview: true is rejected even in v2
  await assert.rejects(() => coordinator.start(owner, {
    runId: 'bad-final-pre',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    reviewPolicy: { final: 'off' },
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: checks },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: checks, prereview: true, acceptanceCriteria: criteriaA },
    ],
    integrationChecks,
  }), { code: 'JOB_RUN_PLAN_INVALID' });

  // 3. v2 middle prereview without acceptanceCriteria / duplicate criterion ID / >240 cp text is rejected
  const readyBad = registerReady('bad-criteria');
  await assert.rejects(() => coordinator.start(owner, {
    runId: 'bad-criteria',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    reviewPolicy: { final: 'off', reviewerReadyId: readyBad.reviewerReadyId },
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: checks, prereview: true },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: checks },
    ],
    integrationChecks,
  }), { code: 'JOB_RUN_INVALID' });
  await assert.rejects(() => coordinator.start(owner, {
    runId: 'dup-criteria',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    reviewPolicy: { final: 'off' },
    stages: [
      {
        nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: checks, prereview: true,
        acceptanceCriteria: [{ id: 'c1', text: 'one' }, { id: 'c1', text: 'two' }],
      },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: checks },
    ],
    integrationChecks,
  }), { code: 'JOB_RUN_INVALID' });
  // 240 supplementary-plane emoji code points is valid; 241 is rejected!
  const exact240 = '🚀'.repeat(240);
  const over241 = '🚀'.repeat(241);
  await assert.rejects(() => coordinator.start(owner, {
    runId: 'over-cp',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    reviewPolicy: { final: 'off' },
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: checks, acceptanceCriteria: [{ id: 'u1', text: over241 }] },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: checks },
    ],
    integrationChecks,
  }), { code: 'JOB_RUN_INVALID' });

  // Combo 1: v2 no middle prereview + final omitted (defaults to "off"), NO reviewer readiness needed!
  await coordinator.start(owner, {
    runId: 'combo-off-off',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    reviewPolicy: {},
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: checks, acceptanceCriteria: [{ id: 'u240', text: exact240 }] },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: checks },
    ],
    integrationChecks,
  });
  await waitForStart(1);
  deliveries[0].resolver.resolve();
  await waitForStart(2);
  deliveries[1].resolver.resolve();
  const r1 = await coordinator.observe(owner, { runId: 'combo-off-off' }, 2000);
  assert.equal(r1.reason, 'ready');
  assert.equal(r1.finalPrereview.mode, 'off');
  assert.equal(r1.finalPrereview.invoked, false);
  assert.equal(r1.finalFlashReview, undefined);

  // Combo 2: v2 no middle prereview + final: "advisory" WITHOUT reviewer readiness -> skips cleanly to ready!
  await coordinator.start(owner, {
    runId: 'combo-off-adv-skip',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    reviewPolicy: { final: 'advisory' },
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: checks },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: checks },
    ],
    integrationChecks,
  });
  await waitForStart(3);
  deliveries[2].resolver.resolve();
  await waitForStart(4);
  deliveries[3].resolver.resolve();
  const r2 = await coordinator.observe(owner, { runId: 'combo-off-adv-skip' }, 2000);
  assert.equal(r2.reason, 'ready');
  assert.equal(r2.finalPrereview.mode, 'advisory');
  assert.equal(r2.finalPrereview.invoked, false);
  assert.equal(r2.finalPrereview.skipReason, 'missing');

  // Combo 3: v2 middle prereview: true + final: "off" (middle gate runs, final goes straight to ready!)
  const ready3 = registerReady('combo-pre-off');
  await coordinator.start(owner, {
    runId: 'combo-pre-off',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    reviewPolicy: { final: 'off', reviewerReadyId: ready3.reviewerReadyId },
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: checks, prereview: true, acceptanceCriteria: criteriaA },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: checks },
    ],
    integrationChecks,
  });
  await waitForStart(5);
  deliveries[4].resolver.resolve();
  const gate3 = await coordinator.observe(owner, { runId: 'combo-pre-off' }, 2000);
  assert.equal(gate3.reason, 'needs-prereview');
  assert.equal(gate3.prereview.kind, 'pre');
  const mat3 = await coordinator.material(owner, 'combo-pre-off', gate3.prereview.eventId);
  assert.deepEqual(mat3.stageContext.acceptanceCriteria, criteriaA);
  // Style suggestions on pass do NOT trigger rework!
  await coordinator.prereview(owner, {
    runId: 'combo-pre-off',
    ...gate3.prereview,
    key: mat3.key,
    verdict: 'pass',
    findings: [],
    suggestions: [{ location: 'a.js:5', text: 'Consider extracting helper' }],
  });
  await waitForStart(6);
  deliveries[5].resolver.resolve();
  const r3 = await coordinator.observe(owner, { runId: 'combo-pre-off' }, 2000);
  assert.equal(r3.reason, 'ready');
  assert.equal(r3.finalPrereview.mode, 'off');

  // Combo 4: v2 middle prereview: true + final: "advisory" (both gates run!)
  const ready4 = registerReady('combo-pre-adv');
  await coordinator.start(owner, {
    runId: 'combo-pre-adv',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    reviewPolicy: { final: 'advisory', reviewerReadyId: ready4.reviewerReadyId },
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: checks, prereview: true, acceptanceCriteria: criteriaA },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: checks, acceptanceCriteria: [{ id: 'final-c1', text: '全部调用方已迁移' }] },
    ],
    integrationChecks,
  });
  await waitForStart(7);
  deliveries[6].resolver.resolve();
  const g4a = await coordinator.observe(owner, { runId: 'combo-pre-adv' }, 2000);
  const m4a = await coordinator.material(owner, 'combo-pre-adv', g4a.prereview.eventId);
  await coordinator.prereview(owner, { runId: 'combo-pre-adv', ...g4a.prereview, key: m4a.key, verdict: 'pass', findings: [] });
  await waitForStart(8);
  deliveries[7].resolver.resolve();
  const g4b = await coordinator.observe(owner, { runId: 'combo-pre-adv' }, 2000);
  assert.equal(g4b.reason, 'needs-prereview');
  assert.equal(g4b.prereview.kind, 'final');
  const m4b = await coordinator.material(owner, 'combo-pre-adv', g4b.prereview.eventId);
  assert.equal(m4b.stageContext.acceptanceCriteria[0].id, 'final-c1');
  await coordinator.prereview(owner, {
    runId: 'combo-pre-adv',
    ...g4b.prereview,
    key: m4b.key,
    verdict: 'changes-requested',
    invoked: true,
    findings: [{ location: 'b.js:12', condition: 'edge null', check: 'node --test b.test.js' }],
  });
  const r4 = await coordinator.observe(owner, { runId: 'combo-pre-adv' }, 2000);
  assert.equal(r4.reason, 'ready');
  assert.equal(r4.finalPrereview.mode, 'advisory');
  assert.equal(r4.finalPrereview.verdict, 'changes-requested');
  assert.equal(r4.finalPrereview.findings.length, 1);
  assert.equal(r4.finalFlashReview, undefined);
});

test('Trusted readiness admission rejects missing/forged/expired/revoked/reused/wrong-scope records BEFORE persistence and converges liveness loss at gate', async (t) => {
  const fx = await policyFixture(t);
  const { coordinator, capabilities, control, owner, nodes, workspace, checks, integrationChecks, registerReady, starts, deliveries, waitForStart, advanceClock } = fx;
  const criteria = [{ id: 'c1', text: 'contract check' }];

  const baseReq = (runId, reviewerReadyId) => ({
    runId,
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    reviewPolicy: { final: 'off', ...(reviewerReadyId ? { reviewerReadyId } : {}) },
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: checks, prereview: true, acceptanceCriteria: criteria },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: checks },
    ],
    integrationChecks,
  });

  // 1. Unauthorized execution-plane registration (wrong secret / wrong instanceId) is refused
  assert.throws(() => capabilities.register(owner, {
    runId: 'r-forged', instanceId: capabilities.instanceId, registrationSecret: 'wrong-secret-00000000',
  }), { code: 'JOB_RUN_REVIEWER_UNAVAILABLE' });
  assert.throws(() => capabilities.register(owner, {
    runId: 'r-other-inst', instanceId: 'other-instance-id', registrationSecret: capabilities.registrationSecret,
  }), { code: 'JOB_RUN_REVIEWER_UNAVAILABLE' });

  // 2. Missing readiness (both v2 AND legacy flash:true with middle prereview!) refused BEFORE persistence/worker
  await assert.rejects(() => coordinator.start(owner, baseReq('r-missing')), { code: 'JOB_RUN_REVIEWER_UNAVAILABLE' });
  await assert.rejects(() => coordinator.start(owner, {
    runId: 'legacy-missing',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    flash: true,
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: checks, prereview: true },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: checks },
    ],
    integrationChecks,
  }), { code: 'JOB_RUN_REVIEWER_UNAVAILABLE' });
  assert.equal(starts.length, 0);
  assert.equal(await control.read((s) => Object.keys(s.runs).length), 0);

  // 3. Wrong runId / wrong planId / expired / revoked readiness refused
  const wrongRun = registerReady('other-run-id');
  await assert.rejects(() => coordinator.start(owner, baseReq('r-wrong-run', wrongRun.reviewerReadyId)), { code: 'JOB_RUN_REVIEWER_UNAVAILABLE' });

  const wrongPlan = registerReady('r-wrong-plan', { planId: 'plan-other' });
  await assert.rejects(() => coordinator.start(owner, baseReq('r-wrong-plan', wrongPlan.reviewerReadyId)), { code: 'JOB_RUN_REVIEWER_UNAVAILABLE' });

  const revoked = registerReady('r-revoked');
  capabilities.revoke(owner, { runId: 'r-revoked', reviewerReadyId: revoked.reviewerReadyId, leaseToken: revoked.leaseToken });
  await assert.rejects(() => coordinator.start(owner, baseReq('r-revoked', revoked.reviewerReadyId)), { code: 'JOB_RUN_REVIEWER_UNAVAILABLE' });

  const exp = registerReady('r-expired', { ttlMs: 1_000, leaseTtlMs: 2_000 });
  advanceClock(1_500);
  await assert.rejects(() => coordinator.start(owner, baseReq('r-expired', exp.reviewerReadyId)), { code: 'JOB_RUN_REVIEWER_UNAVAILABLE' });
  assert.equal(starts.length, 0);

  // 4. Valid readiness admits once; same-identity retry is idempotent even after TTL expires;
  //    reusing the same reviewerReadyId on a DIFFERENT run fails; changing criteria for same runId conflicts!
  const good = registerReady('r-admitted', { ttlMs: 1_000, leaseTtlMs: 5_000 });
  const first = await coordinator.start(owner, baseReq('r-admitted', good.reviewerReadyId));
  assert.equal(first.runId, 'r-admitted');
  // Reusing consumed token for another run fails
  await assert.rejects(() => coordinator.start(owner, baseReq('r-second', good.reviewerReadyId)), { code: 'JOB_RUN_REVIEWER_UNAVAILABLE' });
  // Changing acceptanceCriteria with same runId -> CONFLICT
  await assert.rejects(() => coordinator.start(owner, {
    ...baseReq('r-admitted', good.reviewerReadyId),
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'A', verificationPlan: checks, prereview: true, acceptanceCriteria: [{ id: 'c1', text: 'TAMPERED' }] },
      { nodeId: nodes[2].nodeId, prompt: 'B', verificationPlan: checks },
    ],
  }), { code: 'JOB_RUN_CONFLICT' });
  // Idempotent retry after readiness TTL expired still succeeds without consuming again!
  advanceClock(2_000);
  const retry = await coordinator.start(owner, baseReq('r-admitted', good.reviewerReadyId));
  assert.equal(retry.runId, 'r-admitted');

  // 5. Liveness failure at middle gate: revoke escalates immediately to needs-host-prereview and rejects late old receipt!
  await waitForStart(1);
  deliveries[0].resolver.resolve();
  const preGate = await coordinator.observe(owner, { runId: 'r-admitted' }, 2000);
  assert.equal(preGate.reason, 'needs-prereview');
  const staleMat = await coordinator.material(owner, 'r-admitted', preGate.prereview.eventId);

  capabilities.revoke(owner, {
    runId: 'r-admitted',
    reviewerReadyId: good.reviewerReadyId,
    leaseToken: good.leaseToken,
    reason: 'workflow-exited',
  });
  await new Promise((r) => setTimeout(r, 30));
  const escalated = await coordinator.observe(owner, { runId: 'r-admitted' }, 2000);
  assert.equal(escalated.reason, 'needs-host-prereview');
  assert.equal(escalated.prereview.reason, 'workflow-exited');
  assert.notEqual(escalated.prereview.eventId, preGate.prereview.eventId);
  assert.equal(escalated.candidate, preGate.candidate);
  // Late receipt for the old eventId is rejected!
  await assert.rejects(() => coordinator.prereview(owner, {
    runId: 'r-admitted',
    ...preGate.prereview,
    key: staleMat.key,
    verdict: 'pass',
    findings: [],
  }), { code: 'JOB_RUN_PREREVIEW_STALE' });
});

test('Criteria-backed findings, 1x per-stage rework quota (independent across stages and across restarts), and out-of-contract-critical safety escalation', async (t) => {
  const fx = await policyFixture(t, { stageCount: 3 });
  const { coordinator, control, owner, nodes, workspace, checks, integrationChecks, registerReady, starts, deliveries, waitForStart } = fx;
  const critA = [{ id: 'c-auth', text: '未授权请求必须返回 401' }, { id: 'c-log', text: '保持审计格式' }];
  const critB = [{ id: 'c-schema', text: '响应体必须保留 version 字段' }];

  const ready = registerReady('rework-run');
  await coordinator.start(owner, {
    runId: 'rework-run',
    planId: nodes[0].nodeId,
    workspacePath: workspace,
    reviewPolicy: { final: 'off', reviewerReadyId: ready.reviewerReadyId },
    stages: [
      { nodeId: nodes[1].nodeId, prompt: 'Stage A', verificationPlan: checks, prereview: true, acceptanceCriteria: critA },
      { nodeId: nodes[2].nodeId, prompt: 'Stage B', verificationPlan: checks, prereview: true, acceptanceCriteria: critB },
      { nodeId: nodes[3].nodeId, prompt: 'Stage C', verificationPlan: checks },
    ],
    integrationChecks,
  });

  // Stage A completes -> enters needs-prereview
  const startA = await waitForStart(1);
  assert.equal(startA.request.prompt, 'Stage A');
  assert.deepEqual(startA.request.stageAcceptanceCriteria, critA);
  deliveries[0].resolver.resolve();
  const gateA1 = await coordinator.observe(owner, { runId: 'rework-run' }, 2000);
  const matA1 = await coordinator.material(owner, 'rework-run', gateA1.prereview.eventId);
  assert.equal(matA1.stageContext.reworkBudgetRemaining, 1);

  // Missing criterionId and unknown criterionId are BOTH rejected with JOB_RUN_PREREVIEW_INVALID (event stays intact!)
  await assert.rejects(() => coordinator.prereview(owner, {
    runId: 'rework-run', ...gateA1.prereview, key: matA1.key,
    verdict: 'changes-requested',
    findings: [{ location: 'auth.js:10', condition: 'returns 200', check: 'node --test a.test.js' }],
  }), { code: 'JOB_RUN_PREREVIEW_INVALID' });
  await assert.rejects(() => coordinator.prereview(owner, {
    runId: 'rework-run', ...gateA1.prereview, key: matA1.key,
    verdict: 'changes-requested',
    findings: [{ criterionId: 'nonexistent', location: 'auth.js:10', condition: 'returns 200', check: 'node --test a.test.js' }],
  }), { code: 'JOB_RUN_PREREVIEW_INVALID' });

  // Valid criteria-backed changes-requested + style suggestion -> consumes Stage A's 1x rework quota!
  const rwA = await coordinator.prereview(owner, {
    runId: 'rework-run', ...gateA1.prereview, key: matA1.key,
    verdict: 'changes-requested',
    findings: [{ criterionId: 'c-auth', location: 'auth.js:10', condition: 'returns 200 without token', check: 'node --test a.test.js' }],
    suggestions: [{ text: 'STYLE_SHOULD_NOT_ENTER_REPAIR_PROMPT' }],
  });
  assert.equal(rwA.reason, 'running');
  // Duplicate identical submission does NOT double-dispatch
  assert.equal((await coordinator.prereview(owner, {
    runId: 'rework-run', ...gateA1.prereview, key: matA1.key,
    verdict: 'changes-requested',
    findings: [{ criterionId: 'c-auth', location: 'auth.js:10', condition: 'returns 200 without token', check: 'node --test a.test.js' }],
    suggestions: [{ text: 'STYLE_SHOULD_NOT_ENTER_REPAIR_PROMPT' }],
  })).duplicate, true);

  const repairStartA = await waitForStart(2);
  assert.match(repairStartA.request.prompt, /c-auth/);
  assert.deepEqual(repairStartA.request.stageAcceptanceCriteria, critA);
  assert.doesNotMatch(repairStartA.request.prompt, /STYLE_SHOULD_NOT_ENTER_REPAIR_PROMPT/);

  // Reworked Stage A completes -> SECOND changes-requested escalates to needs-host-prereview (no 2nd rework!)
  deliveries[1].resolver.resolve();
  const gateA2 = await coordinator.observe(owner, { runId: 'rework-run' }, 2000);
  const matA2 = await coordinator.material(owner, 'rework-run', gateA2.prereview.eventId);
  assert.equal(matA2.stageContext.autoPrereviewReworksUsed, 1);
  assert.equal(matA2.stageContext.reworkBudgetRemaining, 0);
  const escA = await coordinator.prereview(owner, {
    runId: 'rework-run', ...gateA2.prereview, key: matA2.key,
    verdict: 'changes-requested',
    findings: [{ criterionId: 'c-auth', location: 'auth.js:14', condition: 'still fails on empty bearer', check: 'node --test a.test.js' }],
  });
  assert.equal(escA.reason, 'needs-host-prereview');
  assert.equal(escA.prereview.reason, 'rework-limit-reached');
  assert.equal(starts.length, 2);

  // Host takeover cannot bypass rework limit with changes-requested, so host passes after inspecting
  const hostMatA = await coordinator.material(owner, 'rework-run', escA.prereview.eventId);
  await assert.rejects(() => coordinator.hostPrereview(owner, {
    runId: 'rework-run', ...escA.prereview, key: hostMatA.key,
    decision: 'changes-requested', note: 'try again',
    findings: [{ location: 'auth.js:14', condition: 'x', check: 'y' }],
  }), { code: 'JOB_RUN_REWORK_LIMIT_REACHED' });
  await coordinator.hostPrereview(owner, {
    runId: 'rework-run', ...escA.prereview, key: hostMatA.key,
    decision: 'pass', note: 'verified acceptable', findings: [],
  });

  // Stage B has its OWN independent 1x rework quota!
  await waitForStart(3);
  deliveries[2].resolver.resolve();
  const gateB1 = await coordinator.observe(owner, { runId: 'rework-run' }, 2000);
  const matB1 = await coordinator.material(owner, 'rework-run', gateB1.prereview.eventId);
  assert.equal(matB1.stageContext.autoPrereviewReworksUsed, 0);
  assert.equal(matB1.stageContext.reworkBudgetRemaining, 1);
  // Out-of-contract critical issue (no criterionId!) escalates safely to needs-host-prereview without auto-expanding scope!
  const escB = await coordinator.prereview(owner, {
    runId: 'rework-run', ...gateB1.prereview, key: matB1.key,
    verdict: 'needs-host',
    escalationReason: 'out-of-contract-critical',
    findings: [{ location: 'src/secrets.js:8', condition: 'hardcoded secret outside stage scope', check: 'grep secret' }],
  });
  assert.equal(escB.reason, 'needs-host-prereview');
  assert.equal(escB.prereview.reason, 'out-of-contract-critical');
  assert.equal(escB.candidate, gateB1.candidate);
  // Stage B's rework quota was NOT consumed by needs-host, so host can still trigger 1x in-scope rework if desired
  const hostMatB = await coordinator.material(owner, 'rework-run', escB.prereview.eventId);
  assert.equal(hostMatB.stageContext.reworkBudgetRemaining, 1);
  await coordinator.hostPrereview(owner, {
    runId: 'rework-run', ...escB.prereview, key: hostMatB.key,
    decision: 'pass', note: 'confirmed false positive', findings: [],
  });

  // Stage C finishes -> direct ready (final: off)
  await waitForStart(4);
  deliveries[3].resolver.resolve();
  const done = await coordinator.observe(owner, { runId: 'rework-run' }, 2000);
  assert.equal(done.reason, 'ready');
  assert.equal(done.finalPrereview.mode, 'off');
  const persisted = await control.read((s) => s.runs[executionIdentity(owner, 'rework-run')]);
  assert.equal(persisted.stageReworksUsed[nodes[1].nodeId], 1);
});

test('Model-agnostic second host adapter (e.g. future Claude Code) works over real HTTP + control CLI reviewer handshake without any Flash/Antigravity code path', async (t) => {
  const fx = await policyFixture(t);
  const { workspace, dataDir, owner, nodes, capabilities, coordinator, engine, plans, checks, integrationChecks, deliveries, waitForStart } = fx;

  const handler = createExecutionHandler({
    engine,
    plans,
    runCoordinator: coordinator,
    reviewerCapabilities: capabilities,
    getBindHost: () => '127.0.0.1',
  });

  // Publish local reviewer-auth.json beside discoveryFile (never exposed in runtime-endpoint.json!)
  const discoveryFile = join(dataDir, 'runtime-endpoint.json');
  const server = await listenForHosts(discoveryFile, handler);
  t.after(() => server.dispose());
  capabilities.setInstanceId(server.instanceId);
  const endpoint = await publishRuntimeEndpoint({ filePath: discoveryFile, privateInstance: server.instanceId,
    host: '127.0.0.1', port: server.port });
  t.after(() => endpoint.dispose());
  const authLease = await publishReviewerAuth({
    filePath: join(dataDir, REVIEWER_AUTH_FILE),
    instanceId: capabilities.instanceId,
    registrationSecret: capabilities.registrationSecret,
  });
  t.after(() => authLease.dispose());

  const config = { baseUrl: null, discoveryFile, timeoutMs: 5_000 };
  const client = createExecutionClient(config);

  // 1. Generic non-Antigravity host adapter registers readiness via control CLI (`reviewer-ready`)
  const readyOut = await runControl(['reviewer-ready', 'generic-host-run'], {
    config,
    stdin: Readable.from([JSON.stringify({
      adapterId: 'claude-code-mock-adapter',
      protocolVersion: 2,
      capabilities: { middlePrereview: true, finalAdvisory: false },
    })]),
  });
  assert.equal(readyOut.exitCode, 0);
  assert.equal(readyOut.output.ok, true);
  assert.ok(readyOut.output.reviewerReadyId);
  assert.ok(readyOut.output.leaseToken);
  // Secrets must never appear in error or discovery; registrationSecret is NOT echoed back!
  assert.equal(readyOut.output.registrationSecret, undefined);

  // 2. Heartbeat via control CLI renews lease
  const hbOut = await runControl(['reviewer-heartbeat', 'generic-host-run'], {
    config,
    stdin: Readable.from([JSON.stringify({
      reviewerReadyId: readyOut.output.reviewerReadyId,
      leaseToken: readyOut.output.leaseToken,
    })]),
  });
  assert.equal(hbOut.exitCode, 0);
  assert.ok(hbOut.output.leaseExpiresAt >= readyOut.output.leaseExpiresAt);

  // 3. User-plane trusted route can also register readiness without execution-plane secret
  const userRoutes = wrapUserPlaneRoutes({
    engine,
    plans,
    runCoordinator: coordinator,
    reviewerCapabilities: capabilities,
    settings: { read: async () => ({}) },
    describeRuntime: () => ({}),
  });
  const readyRoute = userRoutes.find((r) => r.path === '/api/dsh-delegate/runs/reviewer/ready');
  assert.ok(readyRoute);
  const upResp = await readyRoute.fetch(new Request('http://127.0.0.1/api/dsh-delegate/runs/reviewer/ready', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId: 'user-plane-run', adapterId: 'desktop-trusted' }),
  }));
  const upBody = await upResp.json();
  assert.equal(upResp.status, 200);
  assert.equal(upBody.ok, true);
  assert.ok(upBody.reviewerReadyId);

  // 4. Start run over real HTTP `POST /plans` (start-run), review stage 1 via generic adapter, complete stage 2 -> ready
  const started = await client('plan', {
    action: 'start-run',
    run: {
      runId: 'generic-host-run',
      planId: nodes[0].nodeId,
      workspacePath: workspace,
      reviewPolicy: { final: 'off', reviewerReadyId: readyOut.output.reviewerReadyId },
      stages: [
        {
          nodeId: nodes[1].nodeId,
          prompt: 'Implement endpoint',
          verificationPlan: checks,
          prereview: true,
          acceptanceCriteria: [{ id: 'ep-1', text: 'Endpoint returns 200 JSON' }],
        },
        { nodeId: nodes[2].nodeId, prompt: 'Wire callers', verificationPlan: checks },
      ],
      integrationChecks,
    },
  });
  assert.equal(started.runId, 'generic-host-run');
  await waitForStart(1);
  deliveries[0].resolver.resolve();
  const obs1 = await client('observeRun', { runId: 'generic-host-run', waitMs: 2000 });
  assert.equal(obs1.reason, 'needs-prereview');

  const mat = await runControl(['review-material', 'generic-host-run', obs1.prereview.eventId], { config });
  assert.equal(mat.exitCode, 0);
  assert.equal(mat.output.stageContext.acceptanceCriteria[0].id, 'ep-1');

  const submitPre = await runControl(['prereview', 'generic-host-run'], {
    config,
    stdin: Readable.from([JSON.stringify({
      eventId: mat.output.eventId,
      candidate: mat.output.candidate,
      nodeId: mat.output.nodeId,
      taskId: mat.output.taskId,
      key: mat.output.key,
      verdict: 'pass',
      findings: [],
      invoked: true,
    })]),
  });
  assert.equal(submitPre.exitCode, 0);

  await waitForStart(2);
  deliveries[1].resolver.resolve();
  const obs2 = await client('observeRun', { runId: 'generic-host-run', waitMs: 2000 });
  assert.equal(obs2.reason, 'ready');
  assert.equal(obs2.finalPrereview.mode, 'off');

  // 5. Revoke via control CLI cleans up cleanly
  const revOut = await runControl(['reviewer-revoke', 'generic-host-run'], {
    config,
    stdin: Readable.from([JSON.stringify({
      reviewerReadyId: readyOut.output.reviewerReadyId,
      leaseToken: readyOut.output.leaseToken,
      reason: 'adapter-complete',
    })]),
  });
  assert.equal(revOut.exitCode, 0);
  assert.equal(revOut.output.revoked, true);
});
