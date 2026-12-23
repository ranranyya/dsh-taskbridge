// S4 retirement & flat chain projection contract:
//  - `src/client/task-view.js` (client date-range filter / view-mode tree engine) and
//    `src/jobs/task-display.js` (display-archive persistence) are retired and deleted.
//  - `POST /api/dsh-delegate/tasks/display-archive` returns 410 `TASK_DISPLAY_RETIRED`.
//  - `groupContinuationChains` keeps continuation chains whole and preserves honest timestamps.

import test from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { groupContinuationChains } from '../src/jobs/task-tree.js';
import { USER_PLANE_PREFIX, wrapUserPlaneRoutes } from '../src/http/user-plane.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('S4: retired task-view.js and task-display.js modules are deleted and display-archive route returns 410', async () => {
  await assert.rejects(access(join(ROOT, 'src', 'client', 'task-view.js')), { code: 'ENOENT' });
  await assert.rejects(access(join(ROOT, 'src', 'client', 'task-records-table.jsx')), { code: 'ENOENT' });
  await assert.rejects(access(join(ROOT, 'src', 'jobs', 'task-display.js')), { code: 'ENOENT' });

  const routes = wrapUserPlaneRoutes({ engine: { list: () => [] } });
  const archiveRoute = routes.find((r) => r.path === `${USER_PLANE_PREFIX}/tasks/display-archive`);
  assert.ok(archiveRoute);
  const resp = await archiveRoute.fetch(new Request(`http://127.0.0.1${archiveRoute.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nodeId: 'task-1', archived: true }),
  }));
  assert.equal(resp.status, 410);
  const body = await resp.json();
  assert.equal(body.ok, false);
});

test('S4: groupContinuationChains keeps multi-round continuation chains whole and preserves honest activity bounds', () => {
  const repoA = process.platform === 'win32' ? 'C:\\org-one\\portal' : '/org-one/portal';
  const t1 = 1_763_400_000_000;
  const t2 = t1 + 86_400_000;
  const t3 = t2 + 86_400_000;

  const chains = groupContinuationChains([
    { taskId: 'r1', title: '跨日首轮', sourcePath: repoA, createdAt: t1, endedAt: t1 + 1000, state: 'awaiting-host-review', hostAcceptance: { accepted: false, state: 'changes-requested', acceptedAt: t1 + 2000 } },
    { taskId: 'r2', title: '跨日返工', continueFromTaskId: 'r1', sourcePath: repoA, createdAt: t2, endedAt: t2 + 1000, state: 'awaiting-host-review', hostAcceptance: { accepted: true, state: 'accepted', acceptedAt: t3 } },
    { taskId: 'solo', title: '独立任务', sourcePath: repoA, createdAt: t2, endedAt: t2 + 500, state: 'failed' },
  ]);

  assert.equal(chains.length, 2);
  const multi = chains.find((c) => c.chainId === 'r1');
  assert.deepEqual(multi.taskIds, ['r1', 'r2']);
  assert.equal(multi.roundCount, 2);
  assert.equal(multi.createdAt, t1);
  assert.ok(multi.updatedAt >= t2);
  assert.equal(multi.nodeStatus, 'accepted');
});
