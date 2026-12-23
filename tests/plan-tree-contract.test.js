// S1 / S1a retirement contract & historical read-only compatibility:
//  - `delegate_plan` retired from MCP (9 tools total); calling it is refused.
//  - `delegate_submit` rejects retired `planNodeId` / `parentNodeId` fields.
//  - Execution plane `POST /plans` and user plane `POST /plans`, `POST /plans/delete` return 410 `PLAN_RETIRED`.
//  - `readLegacyPlans` reads historical `plan.json` read-only (never mutating bytes) and surfaces
//    corrupted files explicitly (`PLAN_CORRUPTED`, never silent empty fallback).
//  - `buildTaskChains` preserves historical tasks carrying `planNodeId` / `parentNodeId`,
//    builds continuation chains with cycle breaking, and isolates same-name projects.
//  - `requestFingerprint` remains byte-compatible when `planNodeId` / `parentNodeId` are omitted.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import * as planStoreModule from '../src/jobs/plan-store.js';
import { PLAN_CODES, readLegacyPlans } from '../src/jobs/plan-store.js';
import {
  UNVERIFIED_PROJECT_KEY,
  groupContinuationChains,
  indexTaskRelations,
} from '../src/jobs/task-tree.js';
import { HistoryStore } from '../src/jobs/history.js';
import { ExecutionControl, executionIdentity } from '../src/jobs/execution-control.js';
import { JobEngine } from '../src/jobs/engine.js';
import { sessionPathKey } from '../src/runtime/session-placement.js';
import { createExecutionHandler, EXECUTION_PREFIX } from '../src/http/execution-plane.js';
import { LATEST_PROTOCOL_VERSION, TOOLS, createMcpServer } from '../src/mcp/server.js';
import { mockRequest, mockResponse } from './helpers/node-http-mocks.js';
import { cleanup, makeTempDir } from './helpers/fakes.js';

test('S1: PlanStore write APIs are retired and readLegacyPlans is strictly read-only', async () => {
  assert.equal(typeof planStoreModule.PlanStore, 'undefined');
  assert.equal(typeof planStoreModule.MAX_PLAN_BATCH, 'undefined');
  assert.equal(typeof planStoreModule.MAX_PLAN_DEPTH, 'undefined');

  const dir = await makeTempDir();
  try {
    // Missing plan.json -> empty read-only result without creating any file.
    const empty = await readLegacyPlans(dir);
    assert.equal(empty.exists, false);
    assert.deepEqual(empty.nodes, []);

    // Pre-existing historical plan.json -> read verbatim without touching bytes on disk.
    const planPath = join(dir, 'plan.json');
    const legacyDoc = {
      schemaVersion: 1,
      nodes: [
        {
          nodeId: 'plan-root',
          parentNodeId: null,
          title: '历史总目标',
          connectionId: 'local-mcp',
          sourcePath: 'E:\\work\\portal',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
        {
          nodeId: 'plan-other',
          parentNodeId: null,
          title: '其他连接节点',
          connectionId: 'other-conn',
          sourcePath: 'E:\\work\\portal',
          createdAt: 1_700_000_000_100,
          updatedAt: 1_700_000_000_100,
        },
      ],
    };
    const originalRaw = JSON.stringify(legacyDoc, null, 2);
    await writeFile(planPath, originalRaw, 'utf8');

    const all = await readLegacyPlans(dir);
    assert.equal(all.exists, true);
    assert.equal(all.nodes.length, 2);

    const scoped = await readLegacyPlans(dir, { connectionId: 'local-mcp' });
    assert.equal(scoped.exists, true);
    assert.deepEqual(scoped.nodes.map((n) => n.nodeId), ['plan-root']);
    assert.equal(await readFile(planPath, 'utf8'), originalRaw, 'readLegacyPlans must never mutate plan.json');

    // Corrupted plan.json -> explicit PlanError(PLAN_MALFORMED) without overwriting or silently returning empty.
    const corruptRaw = '{ broken json !!!';
    await writeFile(planPath, corruptRaw, 'utf8');
    await assert.rejects(
      () => readLegacyPlans(dir),
      (err) => err.code === PLAN_CODES.malformed,
    );
    assert.equal(await readFile(planPath, 'utf8'), corruptRaw, 'corrupted plan.json must never be overwritten');
  } finally {
    await cleanup(dir);
  }
});

test('S1: MCP removes delegate_plan, rejects planNodeId/parentNodeId on submit, and HTTP POST /plans returns 410', async () => {
  assert.equal(TOOLS.length, 9);
  assert.equal(TOOLS.some((t) => t.name === 'delegate_plan'), false);

  const calls = [];
  const server = createMcpServer({
    async callExecution(route, payload) {
      calls.push({ route, payload });
      return { ok: true };
    },
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION } });

  const planCall = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_plan', arguments: { action: 'list' } },
  });
  assert.equal(planCall.error !== undefined || planCall.result?.isError === true, true);

  for (const extra of [{ planNodeId: 'plan-1' }, { parentNodeId: 'plan-0' }]) {
    const res = await server.handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'delegate_submit', arguments: { workspacePath: 'E:\\repo', prompt: 'hi', ...extra } },
    });
    assert.equal(res.result.isError, true);
    assert.equal(JSON.parse(res.result.content[0].text).error.code, 'MCP_ARGUMENT_UNKNOWN');
  }
  assert.deepEqual(calls, [], 'retired plan calls must never reach execution plane');

  // Execution plane POST /plans returns 410 PLAN_RETIRED.
  const handler = createExecutionHandler({
    engine: {
      posture: () => ({ mode: 'switch', authorized: true }),
      list: () => [],
    },
    settings: { read: async () => ({}) },
    logger: { info() {}, warn() {} },
  });
  const req = mockRequest({
    method: 'POST',
    url: `${EXECUTION_PREFIX}/plans`,
    headers: { host: '127.0.0.1:41567', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'list' }),
  });
  const res = mockResponse();
  await handler(req, res);
  assert.equal(res.status, 410);
  const body = JSON.parse(Buffer.concat(res.chunks).toString('utf8'));
  assert.equal(body.ok, false);
  assert.equal(body.error.code, PLAN_CODES.retired);
});

test('S1: buildTaskChains preserves historical planNodeId tasks, breaks cycles, and isolates same-name projects', async () => {
  const dir = await makeTempDir();
  try {
    const history = new HistoryStore(dir);
    const repoA = process.platform === 'win32' ? 'C:\\org-a\\portal' : '/org-a/portal';
    const repoB = process.platform === 'win32' ? 'C:\\org-b\\portal' : '/org-b/portal';

    await history.save({
      taskId: 'task-r1',
      title: '首轮实现',
      planNodeId: 'plan-legacy-1',
      parentNodeId: 'plan-legacy-root',
      sourcePath: repoA,
      state: 'awaiting-host-review',
      phase: 'awaiting-host-review',
      createdAt: 1_700_000_000_000,
      endedAt: 1_700_000_001_000,
      connectionId: 'local-mcp',
      hostAcceptance: { accepted: false, state: 'changes-requested', acceptedAt: 1_700_000_002_000, note: '补单测' },
    });
    await history.save({
      taskId: 'task-r2',
      title: '返工补测',
      continueFromTaskId: 'task-r1',
      planNodeId: 'plan-legacy-1',
      sourcePath: repoA,
      state: 'awaiting-host-review',
      phase: 'awaiting-host-review',
      createdAt: 1_700_000_003_000,
      endedAt: 1_700_000_004_000,
      connectionId: 'local-mcp',
      hostAcceptance: { accepted: true, state: 'accepted', acceptedAt: 1_700_000_005_000, note: '通过' },
    });
    await history.save({
      taskId: 'task-b1',
      title: '同名项目任务',
      sourcePath: repoB,
      state: 'awaiting-host-review',
      phase: 'awaiting-host-review',
      createdAt: 1_700_000_006_000,
      endedAt: 1_700_000_007_000,
      connectionId: 'local-mcp',
      hostAcceptance: null,
    });
    await history.save({
      taskId: 'task-unverified',
      title: '旧版未验证路径任务',
      isolation: 'worktree',
      workspacePath: repoA,
      executionWorkspacePath: repoA,
      state: 'failed',
      phase: 'failed',
      createdAt: 1_700_000_008_000,
      endedAt: 1_700_000_009_000,
      connectionId: 'local-mcp',
    });
    await history.flush();

    const loaded = await history.load();
    assert.equal(loaded.length, 4);
    assert.equal(loaded.find((r) => r.taskId === 'task-r1').planNodeId, 'plan-legacy-1');

    const chains = groupContinuationChains(loaded);
    assert.equal(chains.length, 3, 'r1+r2 form one continuation chain, b1 and unverified form separate chains');
    const rChain = chains.find((c) => c.chainId === 'task-r1');
    assert.deepEqual(rChain.taskIds, ['task-r1', 'task-r2']);
    assert.equal(rChain.nodeStatus, 'accepted');
    const projectKeys = new Set(chains.map((c) => c.projectKey));
    assert.equal(projectKeys.size, 3, 'same-name repos and unverified task keep distinct project keys');
    assert.ok(projectKeys.has(UNVERIFIED_PROJECT_KEY));
    const relations = indexTaskRelations(loaded, [{ nodeId: 'plan-legacy-1', parentNodeId: 'plan-legacy-root' }]);
    assert.ok(relations.byChain.has('task-r1'));

    // Cycle breaking in continuation chains never loops infinitely.
    const cyclic = groupContinuationChains([
      { taskId: 'c1', continueFromTaskId: 'c2', createdAt: 1, state: 'failed' },
      { taskId: 'c2', continueFromTaskId: 'c1', createdAt: 2, state: 'failed' },
    ]);
    assert.equal(cyclic.length, 1);
    assert.deepEqual(cyclic[0].taskIds, ['c1', 'c2']);
  } finally {
    await cleanup(dir);
  }
});

test('S1a: keyed submit identity remains byte-compatible with pre-retirement records without plan fields', async () => {
  const dir = await makeTempDir();
  try {
    const workspace = join(dir, 'repo');
    await mkdir(workspace, { recursive: true });
    const control = new ExecutionControl(dir);
    const owner = 'local-mcp';
    const requestId = 'req-s1a-compat';
    const legacyIdentity = executionIdentity(
      sessionPathKey(workspace),
      'implement feature X',
      'Feature X',
      null,
      {},
      null,
      null,
      null,
      'switch',
      null,
      false,
      null,
    );
    const key = executionIdentity(owner, requestId);
    await control.update((state) => {
      state.requests[key] = {
        at: Date.now(),
        owner,
        identity: legacyIdentity,
        taskId: 'task-pre-s1',
        receipt: { state: 'awaiting-host-review', nativeStopped: true, cleanupSettled: true },
      };
    });
    const engine = new JobEngine({
      executionControl: control,
      delegationEnabled: true,
      logger: { info() {}, warn() {} },
    });
    const replayed = await engine.start({
      connectionId: owner,
      requestId,
      workspacePath: workspace,
      prompt: 'implement feature X',
      title: 'Feature X',
    });
    assert.equal(replayed.taskId, 'task-pre-s1', 'same request without plan fields must replay stored pre-S1 identity');
    await assert.rejects(
      () => engine.start({
        connectionId: owner,
        requestId,
        workspacePath: workspace,
        prompt: 'different prompt',
        title: 'Feature X',
      }),
      (err) => err.code === 'JOB_REQUEST_ID_CONFLICT',
    );
  } finally {
    await cleanup(dir);
  }
});
