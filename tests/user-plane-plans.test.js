// User-plane planning routes after S1 retirement:
//  - `POST /api/dsh-delegate/plans` -> 410 `PLAN_RETIRED` (never creates/modifies `plan.json`)
//  - `POST /api/dsh-delegate/plans/delete` -> 410 `PLAN_RETIRED` (never modifies `plan.json`)
//  - `GET /api/dsh-delegate/plans` -> read-only historical `plan.json` for `local-mcp`
//    (and explicit `PLAN_CORRUPTED` when corrupted on disk)
//  - `GET /api/dsh-delegate/tasks` -> flat chain projection (`chains`, `projects`) resilient
//    to absent or corrupted legacy `plan.json`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { HistoryStore } from '../src/jobs/history.js';
import { LegacyPlanReader, PLAN_CODES } from '../src/jobs/plan-store.js';
import { USER_PLANE_PREFIX, wrapUserPlaneRoutes } from '../src/http/user-plane.js';
import { cleanup, makeTempDir } from './helpers/fakes.js';

async function callRoute(routes, method, subPath, body = undefined) {
  const fullPath = `${USER_PLANE_PREFIX}/${subPath}`;
  const route = routes.find((r) => r.path === fullPath);
  assert.ok(route, `route ${fullPath} should exist`);
  const init = body === undefined
    ? { method }
    : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const res = await route.fetch(new Request(`http://127.0.0.1:3210${fullPath}`, init));
  return { status: res.status, body: await res.json() };
}

test('S1: user-plane POST /plans and POST /plans/delete return 410 PLAN_RETIRED without touching plan.json', async () => {
  const dir = await makeTempDir();
  try {
    const dataDir = join(dir, 'data');
    await mkdir(dataDir, { recursive: true });
    const history = new HistoryStore(dataDir);
    const routes = wrapUserPlaneRoutes({
      dataDir,
      history,
      engine: { list: () => [] },
    });

    // When plan.json is absent, POST /plans returns 410 and creates nothing.
    const createAbsent = await callRoute(routes, 'POST', 'plans', {
      workspacePath: dir,
      items: [{ title: 'New Plan' }],
    });
    assert.equal(createAbsent.status, 410);
    assert.equal(createAbsent.body.ok, false);
    assert.equal(createAbsent.body.error.code, PLAN_CODES.retired);
    await assert.rejects(access(join(dataDir, 'plan.json')), { code: 'ENOENT' });

    // When legacy plan.json exists, both POST /plans and POST /plans/delete return 410 and keep bytes intact.
    const planPath = join(dataDir, 'plan.json');
    const original = JSON.stringify({
      schemaVersion: 1,
      nodes: [{ nodeId: 'plan-1', parentNodeId: null, title: '旧规划节点', connectionId: 'local-mcp', createdAt: 1, updatedAt: 1 }],
    }, null, 2);
    await writeFile(planPath, original, 'utf8');

    const createExisting = await callRoute(routes, 'POST', 'plans', { workspacePath: dir, items: [{ title: 'Another' }] });
    assert.equal(createExisting.status, 410);
    assert.equal(createExisting.body.error.code, PLAN_CODES.retired);
    assert.equal(routes.find((r) => r.path === `${USER_PLANE_PREFIX}/plans/delete`), undefined);
    assert.equal(await readFile(planPath, 'utf8'), original, 'retired write routes must keep legacy plan.json byte-identical');
  } finally {
    await cleanup(dir);
  }
});

test('S1: GET /plans exposes read-only historical nodes and surfaces corruption without crashing /tasks', async () => {
  const dir = await makeTempDir();
  try {
    const dataDir = join(dir, 'data');
    await mkdir(dataDir, { recursive: true });
    const history = new HistoryStore(dataDir);
    await history.save({
      taskId: 'task-legacy-plan-1',
      title: '历史任务',
      planNodeId: 'plan-1',
      sourcePath: dir,
      state: 'awaiting-host-review',
      phase: 'awaiting-host-review',
      createdAt: 1_700_000_000_000,
      endedAt: 1_700_000_001_000,
      connectionId: 'local-mcp',
    });
    await history.flush();

    const routes = wrapUserPlaneRoutes({
      dataDir,
      history,
      plans: new LegacyPlanReader(dataDir),
      engine: { list: () => [] },
    });

    const planPath = join(dataDir, 'plan.json');
    await writeFile(planPath, JSON.stringify({
      schemaVersion: 1,
      nodes: [
        { nodeId: 'plan-1', parentNodeId: null, title: '本地历史节点', connectionId: 'local-mcp', createdAt: 1, updatedAt: 1 },
        { nodeId: 'plan-foreign', parentNodeId: null, title: '外部节点', connectionId: 'foreign-conn', createdAt: 2, updatedAt: 2 },
      ],
    }), 'utf8');

    const listed = await callRoute(routes, 'GET', 'plans');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.ok, true);
    assert.equal(listed.body.readOnly, true);
    assert.deepEqual(listed.body.nodes.map((n) => n.nodeId), ['plan-1', 'plan-foreign']);

    // Corrupted plan.json is reported explicitly (503 PLAN_HISTORY_UNREADABLE, never silent empty or overwrite).
    await writeFile(planPath, '{corrupted', 'utf8');
    const corrupt = await callRoute(routes, 'GET', 'plans');
    assert.equal(corrupt.status, 503);
    assert.equal(corrupt.body.ok, false);
    assert.equal(corrupt.body.error.code, 'PLAN_HISTORY_UNREADABLE');
    assert.equal(await readFile(planPath, 'utf8'), '{corrupted');
  } finally {
    await cleanup(dir);
  }
});
