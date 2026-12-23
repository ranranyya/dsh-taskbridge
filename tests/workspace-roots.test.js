import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { repoKeyBaseFor } from '../src/workspace/placement/store.js';
import { wrapUserPlaneRoutes } from '../src/http/user-plane.js';
import { SessionStore, placeSession, readLegacyParentReceipt } from '../src/runtime/session-placement.js';
import * as recordCleanup from '../src/jobs/record-cleanup.js';
import { fakeSessionController, fakeWorkspaceController } from './helpers/fakes.js';

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'tb-native-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourcePath = join(dir, 'MyWebsite');
  const root = join(dir, 'slots');
  const { digest, baseKey } = repoKeyBaseFor(sourcePath);
  const repo = join(root, baseKey);
  const slot = join(repo, 'slot-1');
  for (const path of [sourcePath, slot, join(repo, 'store.git')]) await mkdir(path, { recursive: true });
  await writeFile(join(repo, 'store.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(repo, 'source-digest.txt'), digest);
  await writeFile(join(repo, 'slots.json'), JSON.stringify({
    schemaVersion: 1, repoKey: baseKey, sourcePath, sourcePathDigest: digest,
    slots: { 'slot-1': { slotId: 'slot-1', slotPath: slot, state: 'leased' } },
  }));
  const workspaces = fakeWorkspaceController();
  const map = workspaces.workspaces;
  workspaces.getSnapshot = () => ({ items: [...map.values()], archivedSessionIds: [] });
  workspaces.delete = async ({ workspaceId }) => assert(map.delete(workspaceId));
  const dataDir = join(dir, 'data');
  const sessionStore = new SessionStore(dataDir);
  const deps = {
    dataDir,
    placementOptions: { slotRoot: root },
    workspaces,
    sessionController: fakeSessionController({ workspaces }),
    sessionStore,
  };
  const request = {
    sourcePath,
    path: slot,
    isolation: 'isolated',
    slotId: 'slot-1',
    title: '重构登录验证',
  };
  return { dir, dataDir, map, root, repo, slot, request, deps, sessionStore };
}

test('retired /workspaces/roots route is absent and workspace-parents/ is never written', async (t) => {
  const { deps, dataDir, request } = await fixture(t);
  const routes = wrapUserPlaneRoutes(deps);
  assert.equal(routes.find((r) => r.path.endsWith('/workspaces/roots')), undefined);

  const placed = await placeSession(deps, request);
  assert.equal(placed.workspaceTitle, '[TB] 重构登录验证 · MyWebsite');
  assert.equal(placed.workspaceTitleConfirmed, true);
  await assert.rejects(access(join(dataDir, 'workspace-parents')), { code: 'ENOENT' });
});

test('legacy parent workspace receipt is refused fail-closed even with matching slot path and never claimed by cleanup', async (t) => {
  const { deps, dataDir, root, map, request } = await fixture(t);
  const parentId = 'ws-legacy-parent';
  const parentDir = join(dataDir, 'workspace-parents');
  await mkdir(parentDir, { recursive: true });
  const receiptPath = join(parentDir, `${createHash('sha256').update(parentId).digest('hex')}.json`);
  await writeFile(receiptPath, JSON.stringify({
    version: 1,
    workspaceId: parentId,
    path: root,
    title: 'TaskBridge · 派工',
  }));
  assert.equal((await readLegacyParentReceipt(dataDir, parentId))?.workspaceId, parentId);

  // Even if DSH erroneously returns the legacy parent ID paired with the slot path, refuse it.
  const origCreate = deps.workspaces.create;
  deps.workspaces.create = async () => ({
    workspace: { workspaceId: parentId, path: request.path, title: 'TaskBridge · 派工', sessionIds: [] },
    created: false,
  });
  await assert.rejects(placeSession(deps, request), /leased slot/);

  // Corrupted legacy receipt also fails closed.
  await writeFile(receiptPath, '{broken-json');
  await assert.rejects(placeSession(deps, request), /leased slot/);
  deps.workspaces.create = origCreate;

  // Restore valid receipt and verify retired empty-workspace routes return 410 while legacy parent stays protected.
  await writeFile(receiptPath, JSON.stringify({
    version: 1,
    workspaceId: parentId,
    path: root,
    title: 'TaskBridge · 派工',
  }));
  map.set(parentId, { workspaceId: parentId, path: root, title: 'TaskBridge · 派工', sessionIds: [] });
  await deps.sessionStore.rememberOwnedWorkspaces([parentId]);
  assert.equal(typeof recordCleanup.previewEmptyWorkspaces, 'undefined');
  const routes = wrapUserPlaneRoutes(deps);
  const emptyGet = routes.find((r) => r.path.endsWith('/workspaces/empty-preview'));
  const emptyPost = routes.find((r) => r.path.endsWith('/workspaces/cleanup-empty'));
  assert.equal((await emptyGet.fetch(new Request('http://127.0.0.1/api/dsh-delegate/workspaces/empty-preview'))).status, 410);
  assert.equal((await emptyPost.fetch(new Request('http://127.0.0.1/api/dsh-delegate/workspaces/cleanup-empty', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }),
  }))).status, 410);
  assert.equal(map.has(parentId), true);
});

test('isolated dispatch refuses the root, a mismatched slot, and a missing or wrong native cwd', async (t) => {
  const { deps, request, root } = await fixture(t);
  await assert.rejects(placeSession(deps, { ...request, path: root }), /leased slot/);
  await assert.rejects(placeSession(deps, { ...request, slotId: 'slot-2' }), /leased slot/);
  assert.equal(deps.workspaces.creates.length, 0);
  const resolveAgent = deps.sessionController.resolveAgent;
  for (const cwd of [undefined, root]) {
    deps.sessionController.resolveAgent = async (id) => {
      const found = await resolveAgent(id);
      found.agent.session.header.cwd = cwd;
      return found;
    };
    await assert.rejects(placeSession(deps, request), /another directory/);
  }
});
