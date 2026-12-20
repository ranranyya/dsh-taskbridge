import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { repoKeyBaseFor } from '../src/workspace/placement/store.js';
import { wrapUserPlaneRoutes } from '../src/http/user-plane.js';
import { placeSession } from '../src/runtime/session-placement.js';
import { fakeSessionController, fakeWorkspaceController } from './helpers/fakes.js';

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'tb-native-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourcePath = join(dir, 'source');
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
  const rows = [];
  const deps = {
    dataDir: join(dir, 'data'), placementOptions: { slotRoot: root }, workspaces,
    sessionController: fakeSessionController({ workspaces }),
    sessionStore: { list: async () => rows, listOwnedWorkspaceIds: async () => [] },
  };
  const routes = wrapUserPlaneRoutes(deps);
  const route = routes.find(r => r.path.endsWith('/workspaces/roots'));
  async function call(body) {
    const res = await route.fetch(new Request('http://localhost' + route.path, body
      ? { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}));
    return { status: res.status, ...await res.json() };
  }
  const preview = async () => (await call()).roots.find(r => r.path === root);
  const request = { sourcePath, path: slot, isolation: 'isolated', slotId: 'slot-1' };
  return { map, root, repo, slot, request, deps, rows, preview, call };
}

const confirm = ({ action, key }) => ({ confirm: true, action, key });

test('operator confirms a verified ancestor once, keeps slot identities and only revokes its empty parent', async t => {
  const { deps, root, repo, map, rows, request, call, preview } = await fixture(t);
  const { workspaceId, sessionId } = await placeSession(deps, request);
  rows.push({ workspaceId, sessionId, isolation: 'isolated', sourcePath: request.sourcePath, executionPath: request.path });
  map.get(workspaceId).title = 'TaskBridge · 派工';
  const before = await preview();
  assert.equal(before.children.length, 1);
  assert.equal(before.action, 'register');
  assert.equal(map.size, 1);
  assert.equal((await call({ ...confirm(before), confirm: false })).status, 400);
  assert.equal((await call({ ...confirm(before), path: root })).status, 400);
  const outcomes = await Promise.all([call(confirm(before)), call(confirm(before))]);
  assert.deepEqual(outcomes.map(r => r.status), [200, 409]);
  assert.equal(deps.sessionController.creates.length, 1);
  const parent = [...map.values()].find(w => w.path === root);
  assert.notEqual(parent.title, 'TaskBridge · 派工');
  const remove = confirm(await preview());
  assert.equal(remove.action, 'remove');
  const child = map.get(workspaceId);
  map.delete(workspaceId);
  map.set(workspaceId, child);
  assert.equal((await preview()).key, remove.key, 'reordering the same membership is harmless');
  parent.sessionIds.push('user-session');
  assert.equal((await call(remove)).status, 409);
  parent.sessionIds.pop();
  const original = parent.title;
  parent.title = 'my workspace';
  assert.equal((await preview()).action, null);
  parent.title = original;
  const create = deps.workspaces.create;
  deps.workspaces.create = async () => ({ workspace: { ...parent, path: request.path }, created: false });
  await assert.rejects(placeSession(deps, request), /leased slot/);
  deps.workspaces.create = create;
  assert.equal((await call(remove)).status, 200);
  assert.equal(map.size, 1);
  assert.deepEqual(map.get(workspaceId).sessionIds, [sessionId]);
  assert.equal(await readFile(join(repo, 'source-digest.txt'), 'utf8'), repoKeyBaseFor(request.sourcePath).digest);
});

test('unowned parent, unknown files, stale preview and mixed conversations are never adopted', async t => {
  const { deps, root, map, preview, call, request } = await fixture(t);
  const pending = confirm(await preview());
  await writeFile(join(root, 'foreign.txt'), 'foreign');
  assert.equal((await call(pending)).status, 409);
  assert.equal(map.size, 0);
  await rm(join(root, 'foreign.txt'));
  await placeSession(deps, request);
  assert.equal((await preview()).action, null);
  const { workspace } = await deps.workspaces.create({ path: root });
  assert.match((await preview()).reason, /已有父工作区/u);
  assert.equal(map.get(workspace.workspaceId).title, workspace.title);
  deps.workspaces.getSnapshot = () => null;
  assert.equal((await call()).status, 503);
});

test('isolated dispatch refuses the root, a mismatched slot, and a missing or wrong native cwd', async t => {
  const { deps, request, root } = await fixture(t);
  await assert.rejects(placeSession(deps, { ...request, path: root }), /leased slot/);
  await assert.rejects(placeSession(deps, { ...request, slotId: 'slot-2' }), /leased slot/);
  assert.equal(deps.workspaces.creates.length, 0);
  const resolveAgent = deps.sessionController.resolveAgent;
  for (const cwd of [undefined, root]) {
    deps.sessionController.resolveAgent = async id => {
      const found = await resolveAgent(id);
      found.agent.session.header.cwd = cwd;
      return found;
    };
    await assert.rejects(placeSession(deps, request), /another directory/);
  }
});
