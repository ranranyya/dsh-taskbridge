// S4 chain timestamp honesty, project isolation, and unverified-record grouping:
//  - Missing/null creation times stay honest without fabricating current time.
//  - Same-name repositories in distinct directories produce distinct `projectKey`s.
//  - Legacy worktree records without `sourcePath` fall into `UNVERIFIED_PROJECT_KEY`.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  UNVERIFIED_PROJECT_KEY,
  groupContinuationChains,
} from '../src/jobs/task-tree.js';

test('S4: missing timestamps never fabricate Date.now() and chains sort deterministically', () => {
  const chains = groupContinuationChains([
    { taskId: 'task-null-time', title: '无时间旧记录', state: 'failed', createdAt: null, startedAt: null, endedAt: null },
    { taskId: 'task-dated', title: '有时间记录', state: 'awaiting-host-review', createdAt: 1_763_500_000_000, endedAt: 1_763_500_005_000 },
  ]);
  assert.equal(chains.length, 2);
  const noTime = chains.find((c) => c.chainId === 'task-null-time');
  assert.equal(noTime.createdAt, 0, 'missing timestamps stay 0 and never fabricate Date.now()');
  const dated = chains.find((c) => c.chainId === 'task-dated');
  assert.equal(dated.createdAt, 1_763_500_000_000);
});

test('S4: same-name projects keep distinct keys and legacy worktree tasks without sourcePath stay unverified', () => {
  const repoA = process.platform === 'win32' ? 'C:\\north\\portal' : '/north/portal';
  const repoB = process.platform === 'win32' ? 'C:\\south\\portal' : '/south/portal';

  const chains = groupContinuationChains([
    { taskId: 'a1', title: 'A 任务', sourcePath: repoA, createdAt: 100, state: 'awaiting-host-review' },
    { taskId: 'b1', title: 'B 任务', sourcePath: repoB, createdAt: 200, state: 'awaiting-host-review' },
    { taskId: 'legacy-wt', title: '旧 worktree 任务', isolation: 'worktree', workspacePath: repoA, executionWorkspacePath: repoA, createdAt: 300, state: 'failed' },
  ]);

  const byId = new Map(chains.map((c) => [c.chainId, c]));
  assert.equal(byId.get('a1').projectName, 'portal');
  assert.equal(byId.get('b1').projectName, 'portal');
  assert.notEqual(byId.get('a1').projectKey, byId.get('b1').projectKey);
  assert.equal(byId.get('legacy-wt').projectKey, UNVERIFIED_PROJECT_KEY);
});
