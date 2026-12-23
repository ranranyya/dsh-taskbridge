// S4 chain status aggregation (G04), same-name project isolation, and display-archive retirement:
//  - Unresolved failed branch or unsaved review prevents an accepted sibling from finishing the chain.
//  - `POST /api/dsh-delegate/tasks/display-archive` returns 410 and never creates `task-display.json`.
//  - `GET /api/dsh-delegate/tasks` serves flat `chains` with read-only `legacyPlan` metadata.

import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { wrapUserPlaneRoutes, USER_PLANE_PREFIX } from '../src/http/user-plane.js';
import { LegacyPlanReader } from '../src/jobs/plan-store.js';
import { groupContinuationChains } from '../src/jobs/task-tree.js';

const confirmed = {
  state: 'awaiting-host-review',
  hostAcceptance: { accepted: true, state: 'accepted', acceptedAt: 7 },
  reviewPersistence: { state: 'saved' },
};
const task = (taskId, extra = {}) => ({ taskId, title: '任务一', createdAt: 1, ...confirmed, ...extra });

test('G04: an unresolved failed branch or an unsaved review prevents the accepted sibling from finishing the chain', () => {
  const root = task('task-root', { state: 'failed', hostAcceptance: undefined });
  const left = task('task-left', { continueFromTaskId: root.taskId, createdAt: 2, state: 'failed', hostAcceptance: undefined });
  const right = task('task-right', { continueFromTaskId: root.taskId, createdAt: 3 });
  const fixed = task('task-fixed', { continueFromTaskId: left.taskId, createdAt: 4 });
  const statusOf = (tasks) => groupContinuationChains(tasks)[0].nodeStatus;
  assert.equal(statusOf([root, left, right]), 'failed');
  assert.equal(statusOf([root, left, right, fixed]), 'accepted');
  const unsaved = { ...left, ...confirmed, reviewPersistence: { state: 'failed' } };
  assert.equal(statusOf([root, unsaved, right, fixed]), 'awaiting-host-review');
});

test('S4: display-archive route returns 410 without writing task-display.json, and /tasks serves flat chains + read-only legacyPlan', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'taskbridge-display-s4-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'plan.json'), JSON.stringify({
    schemaVersion: 1,
    nodes: [{ nodeId: 'plan-old', parentNodeId: null, title: '旧计划节点', connectionId: 'local-mcp', createdAt: 1, updatedAt: 1 }],
  }), 'utf8');

  const live = [
    task('task-showcase', { planNodeId: 'plan-old' }),
    task('task-pending', { state: 'pending', hostAcceptance: undefined }),
  ];
  const routes = wrapUserPlaneRoutes({
    engine: { list: () => live },
    plans: new LegacyPlanReader(directory),
  });
  const getRoute = routes.find((r) => r.path === `${USER_PLANE_PREFIX}/tasks`);
  const archiveRoute = routes.find((r) => r.path === `${USER_PLANE_PREFIX}/tasks/display-archive`);

  const archiveRes = await archiveRoute.fetch(new Request(`http://localhost${archiveRoute.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nodeId: 'task-showcase', archived: true }),
  }));
  assert.equal(archiveRes.status, 410);
  await assert.rejects(access(join(directory, 'task-display.json')), { code: 'ENOENT' });

  const body = await (await getRoute.fetch(new Request(`http://localhost${getRoute.path}`))).json();
  assert.equal(body.ok, true);
  assert.equal(body.tree, undefined, 'retired tree projection is no longer emitted');
  assert.equal(body.chains.length, 2);
  const showcase = body.chains.find((c) => c.chainId === 'task-showcase');
  assert.equal(showcase.legacyPlan?.title, '旧计划节点');
});
