import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repoKeyBaseFor } from '../src/workspace/placement/store.js';

import {
  SessionStore,
  WORKSPACE_CREDENTIAL_VERSION,
  isManagedWorkspaceTitle,
  rememberSession,
} from '../src/runtime/session-placement.js';
import { HistoryStore } from '../src/jobs/history.js';
import { pathDigest } from '../src/jobs/continuation-identity.js';
import {
  previewEmptyWorkspaces,
  runCleanup,
  runEmptyWorkspaceCleanup,
} from '../src/jobs/record-cleanup.js';
import { describeCleanupOutcome } from '../src/client/task-cleanup.js';
import { wrapUserPlaneRoutes, USER_PLANE_PREFIX } from '../src/http/user-plane.js';
import { WorkspaceLocks } from '../src/workspace/locks.js';
const REPO_B = 'E:\\work\\billing-api';
const REPO_A = 'E:\\work\\croner-s1';
async function callUserRoute(deps, method, subPath, body = undefined) {
  const routes = wrapUserPlaneRoutes(deps);
  const fullPath = `${USER_PLANE_PREFIX}/${subPath}`;
  const route = routes.find((r) => r.path === fullPath && r.methods.includes(method));
  assert.ok(route, `route ${method} ${fullPath} should exist`);
  const init = body === undefined
    ? { method }
    : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const res = await route.fetch(new Request(`http://127.0.0.1:3210${fullPath}`, init));
  return { status: res.status, body: await res.json() };
}

test('SessionStore writes explicit versioned creation credentials only when workspaceCreated === true and never backfills missing updatedAt on read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-cred-'));
  try {
    const store = new SessionStore(dir);
    const execPath = join(dir, 'slots', 'ab12', 'slot-1');

    // Explicit creation -> writes versioned credential and ownedWorkspaceIds
    await rememberSession(
      store,
      {
        workspaceId: 'ws-iso-1',
        workspaceCreated: true,
        workspaceTitle: 'croner-s1 · 隔离区',
        sessionId: 'sess-1',
      },
      {
        taskId: 'task-1',
        sourcePath: REPO_A,
        executionPath: execPath,
        isolation: 'isolated',
        slotId: 'slot-1',
      },
    );

    // Subsequent reuse (workspaceCreated: false) keeps original credential intact
    await rememberSession(
      store,
      {
        workspaceId: 'ws-iso-1',
        workspaceCreated: false,
        workspaceTitle: 'renamed-should-not-overwrite',
        sessionId: 'sess-2',
      },
      {
        taskId: 'task-2',
        sourcePath: REPO_A,
        executionPath: execPath,
        isolation: 'isolated',
        slotId: 'slot-1',
      },
    );

    // Pre-existing or missing workspaceCreated NEVER creates a credential or ownedWorkspaceIds entry
    await rememberSession(
      store,
      { workspaceId: 'ws-missing-flag', sessionId: 'sess-3' },
      { taskId: 'task-3', sourcePath: REPO_B, executionPath: join(dir, 'slots', 'ef34', 'slot-1'), isolation: 'isolated' },
    );

    const creds = await store.listWorkspaceCredentials();
    assert.equal(creds.length, 1);
    assert.equal(creds[0].version, WORKSPACE_CREDENTIAL_VERSION);
    assert.equal(creds[0].workspaceId, 'ws-iso-1');
    assert.equal(creds[0].created, true);
    assert.equal(creds[0].expectedTitle, 'croner-s1 · 隔离区');
    assert.equal(creds[0].repoName, 'croner-s1');
    assert.equal(creds[0].slotId, 'slot-1');
    assert.equal(creds[0].sourcePathDigest, pathDigest(REPO_A));
    assert.equal(creds[0].executionPathDigest, pathDigest(execPath));

    const owned = await store.listOwnedWorkspaceIds();
    assert.deepEqual(owned, ['ws-iso-1']);
    assert.equal(owned.includes('ws-missing-flag'), false, 'missing workspaceCreated must fail closed');
    await store.dispose();

    // Legacy schemaVersion 2 document without workspaceCredentials & without updatedAt
    const legacyDir = await mkdtemp(join(tmpdir(), 'tb-cred-legacy-'));
    try {
      await writeFile(join(legacyDir, 'sessions.json'), JSON.stringify({
        schemaVersion: 2,
        sessions: [{
          taskId: 'legacy-1',
          sourcePath: REPO_A,
          executionPath: execPath,
          workspaceId: 'ws-legacy',
          sessionId: 'sess-legacy',
          isolation: 'isolated',
        }],
        ownedWorkspaceIds: ['ws-legacy'],
      }), 'utf8');

      const legacyStore = new SessionStore(legacyDir);
      const rows = await legacyStore.list();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].updatedAt, null, 'missing updatedAt must NOT be backfilled with Date.now()');
      assert.deepEqual(await legacyStore.listWorkspaceCredentials(), [], 'legacy ownedWorkspaceIds must never synthesize creation credentials');
      await legacyStore.dispose();
    } finally {
      await rm(legacyDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('previewEmptyWorkspaces & runEmptyWorkspaceCleanup remove only verified empty isolated registrations, explain every retained workspace, respect locks/leases, and never delete disk files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-empty-ws-'));
  try {
    const repoDir = join(dir, 'slots', 'ab12');
    const slotEmpty = join(repoDir, 'slot-1');
    const slotArchived = join(repoDir, 'slot-2');
    const slotLeased = join(repoDir, 'slot-3');
    const slotRenamed = join(repoDir, 'slot-4');
    const slotLegacy = join(repoDir, 'slot-5');
    for (const p of [slotEmpty, slotArchived, slotLeased, slotRenamed, slotLegacy]) {
      await mkdir(p, { recursive: true });
    }
    const sentinel = join(slotEmpty, 'keep-on-disk.txt');
    await writeFile(sentinel, 'never delete disk files', 'utf8');
    await writeFile(join(repoDir, 'slots.json'), JSON.stringify({
      schemaVersion: 1,
      slots: {
        'slot-1': { slotId: 'slot-1', slotPath: slotEmpty, state: 'idle', leasedBy: null },
        'slot-3': { slotId: 'slot-3', slotPath: slotLeased, state: 'leased', leasedBy: 'task-live' },
      },
    }), 'utf8');

    const store = new SessionStore(dir);
    // Verified empty isolated workspace
    await rememberSession(
      store,
      { workspaceId: 'ws-empty', workspaceCreated: true, workspaceTitle: 'croner-s1 · 隔离区', sessionId: 's-gone' },
      { taskId: 't-gone', sourcePath: REPO_A, executionPath: slotEmpty, isolation: 'isolated', slotId: 'slot-1' },
    );
    await store.forget('t-gone'); // task record & mapping gone, creation credential remains!

    // Verified isolated workspace with archived session -> MUST retain
    await rememberSession(
      store,
      { workspaceId: 'ws-archived', workspaceCreated: true, workspaceTitle: 'croner-s1 · 隔离区 2', sessionId: 's-arch' },
      { taskId: 't-arch', sourcePath: REPO_A, executionPath: slotArchived, isolation: 'isolated', slotId: 'slot-2' },
    );
    await store.forget('t-arch');

    // Verified isolated workspace with active disk slot lease -> MUST retain
    await rememberSession(
      store,
      { workspaceId: 'ws-leased', workspaceCreated: true, workspaceTitle: 'croner-s1 · 隔离区 3', sessionId: 's-leased' },
      { taskId: 't-leased', sourcePath: REPO_A, executionPath: slotLeased, isolation: 'isolated', slotId: 'slot-3' },
    );
    await store.forget('t-leased');

    // Verified isolated workspace renamed by user -> MUST retain
    await rememberSession(
      store,
      { workspaceId: 'ws-renamed', workspaceCreated: true, workspaceTitle: 'croner-s1 · 隔离区 4', sessionId: 's-ren' },
      { taskId: 't-ren', sourcePath: REPO_A, executionPath: slotRenamed, isolation: 'isolated', slotId: 'slot-4' },
    );
    await store.forget('t-ren');

    // Legacy ownedWorkspaceIds without explicit creation credential -> MUST retain
    await store.rememberOwnedWorkspaces(['ws-legacy']);

    const deletedIds = [];
    const liveItems = [
      { workspaceId: 'ws-empty', title: 'croner-s1 · 隔离区', path: slotEmpty, sessionIds: [] },
      { workspaceId: 'ws-archived', title: 'croner-s1 · 隔离区 2', path: slotArchived, sessionIds: ['s-arch'] },
      { workspaceId: 'ws-leased', title: 'croner-s1 · 隔离区 3', path: slotLeased, sessionIds: [] },
      { workspaceId: 'ws-renamed', title: '我的自定义名称', path: slotRenamed, sessionIds: [] },
      { workspaceId: 'ws-legacy', title: 'croner-s1 · 隔离区 5', path: slotLegacy, sessionIds: [] },
      { workspaceId: 'ws-personal', title: 'Personal Project', path: REPO_B, sessionIds: [] },
    ];

    const workspaces = {
      async list() {
        return {
          items: liveItems.filter((w) => !deletedIds.includes(w.workspaceId)),
          archivedSessionIds: ['s-arch'],
        };
      },
      async delete(req) {
        deletedIds.push(req.workspaceId);
        return { deleted: true };
      },
    };

    const locks = new WorkspaceLocks();
    const deps = { workspaces, sessionStore: store, history: { async load() { return []; } }, engine: { list: () => [] }, locks, logger: { warn() {} } };

    // Read-only preview via HTTP route
    const prevRes = await callUserRoute(deps, 'GET', 'workspaces/empty-preview');
    assert.equal(prevRes.status, 200);
    assert.equal(prevRes.body.snapshotAvailable, true);
    assert.deepEqual(prevRes.body.removable.map((x) => x.workspaceId), ['ws-empty']);
    const retainedMap = new Map(prevRes.body.retained.map((x) => [x.workspaceId, x.reason]));
    assert.equal(retainedMap.get('ws-archived'), 'archived-sessions');
    assert.equal(retainedMap.get('ws-leased'), 'active-lease');
    assert.equal(retainedMap.get('ws-renamed'), 'user-renamed');
    assert.equal(retainedMap.get('ws-legacy'), 'legacy-missing-credential');
    assert.equal(retainedMap.has('ws-personal'), false, 'unrelated personal workspace never listed');
    assert.deepEqual(deletedIds, [], 'preview must never mutate anything');

    // Refuses missing confirm or empty list
    const badConfirm = await callUserRoute(deps, 'POST', 'workspaces/cleanup-empty', { confirm: false, workspaceIds: ['ws-empty'] });
    assert.equal(badConfirm.status, 400);

    // Concurrently held WorkspaceLocks prevents cleanup cleanly (skips instead of deleting)
    const lease = locks.acquire(slotEmpty, { taskId: 'concurrent-dispatch', explicitRelease: true });
    const busyRes = await callUserRoute(deps, 'POST', 'workspaces/cleanup-empty', { confirm: true, workspaceIds: ['ws-empty'] });
    assert.equal(busyRes.status, 200);
    assert.deepEqual(busyRes.body.removed, []);
    assert.equal(busyRes.body.skipped[0].workspaceId, 'ws-empty');
    locks.release(slotEmpty, lease.nonce);

    // Confirmed cleanup removes ONLY ws-empty, skips ws-legacy & ws-archived, forgets credential, keeps disk file intact
    const cleanRes = await callUserRoute(deps, 'POST', 'workspaces/cleanup-empty', {
      confirm: true,
      workspaceIds: ['ws-empty', 'ws-archived', 'ws-legacy'],
    });
    assert.equal(cleanRes.status, 200);
    assert.deepEqual(cleanRes.body.removed, ['ws-empty']);
    assert.deepEqual(cleanRes.body.skipped.map((s) => s.workspaceId).sort(), ['ws-archived', 'ws-legacy']);
    assert.deepEqual(cleanRes.body.failed, []);
    assert.deepEqual(deletedIds, ['ws-empty']);
    assert.equal(await store.getWorkspaceCredential('ws-empty'), null, 'credential forgotten after unregistration');
    assert.equal(await readFile(sentinel, 'utf8'), 'never delete disk files', 'disk files must remain untouched');

    await store.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('isManagedWorkspaceTitle recognizes slot numbers and conflict suffixes, and runCleanup({ cleanSlots: true }) deletes only idle managed isolated slots without touching source repos', async () => {
  assert.equal(isManagedWorkspaceTitle('TaskBridge · demo'), true);
  assert.equal(isManagedWorkspaceTitle('croner-s1 · 隔离区'), true);
  assert.equal(isManagedWorkspaceTitle('croner-s1 · 隔离区 2'), true);
  assert.equal(isManagedWorkspaceTitle('croner-s1 · 隔离区 · 6f9259'), true);
  assert.equal(isManagedWorkspaceTitle('dirty-repo · 隔离区 2 · 53cb89'), true);
  assert.equal(isManagedWorkspaceTitle(' · 隔离区'), false);
  assert.equal(isManagedWorkspaceTitle('Personal Project'), false);

  const dir = await realpath(await mkdtemp(join(tmpdir(), 'tb-clean-slots-')));
  try {
    const sourceRepo = join(dir, 'source-repo');
    await mkdir(sourceRepo, { recursive: true });
    const { digest, baseKey } = repoKeyBaseFor(sourceRepo);
    const repoDir = join(dir, 'slots', baseKey);
    const slotIdle = join(repoDir, 'slot-1');
    const slotLeased = join(repoDir, 'slot-2');
    const slotSharedByOther = join(repoDir, 'slot-3');
    for (const p of [join(repoDir, 'store.git'), slotIdle, slotLeased, slotSharedByOther]) {
      await mkdir(p, { recursive: true });
    }
    const sourceSentinel = join(sourceRepo, 'README.md');
    await writeFile(sourceSentinel, 'source untouched', 'utf8');
    await writeFile(join(repoDir, 'store.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    await writeFile(join(repoDir, 'source-digest.txt'), `${digest}\n`, 'utf8');
    await writeFile(join(slotIdle, 'temp.txt'), 'removable slot copy', 'utf8');
    await writeFile(join(repoDir, 'slots.json'), JSON.stringify({
      schemaVersion: 1,
      repoKey: baseKey,
      sourcePath: sourceRepo,
      sourcePathDigest: digest,
      slots: {
        'slot-1': { slotId: 'slot-1', slotPath: slotIdle, state: 'idle', leasedBy: null, slotGeneration: 1 },
        'slot-2': { slotId: 'slot-2', slotPath: slotLeased, state: 'leased', leasedBy: 'task-live', slotGeneration: 1 },
        'slot-3': { slotId: 'slot-3', slotPath: slotSharedByOther, state: 'idle', leasedBy: null, slotGeneration: 1 },
      },
    }), 'utf8');

    const history = new HistoryStore(dir);
    const sessions = new SessionStore(dir);
    const saveTask = async (taskId, slotPath, workspaceId, sessionId) => {
      await history.save({
        taskId,
        connectionId: 'local-mcp',
        state: 'awaiting-host-review',
        sourcePath: sourceRepo,
        executionWorkspacePath: slotPath,
        isolation: 'isolated',
        createdAt: 1_700_000_000_000,
        endedAt: 1_700_000_001_000,
        execution: { outcome: 'completed', sessionId, conversation: { kind: 'new', workspaceId, workspacePath: slotPath, sessionId } },
        conversation: { kind: 'new', workspaceId, workspacePath: slotPath, sessionId },
      });
      await sessions.put({
        taskId,
        sourcePath: sourceRepo,
        executionPath: slotPath,
        workspaceId,
        workspaceCreated: true,
        workspaceTitle: 'source-repo · 隔离区 · 6f9259',
        sessionId,
        isolation: 'isolated',
      });
    };

    await saveTask('t-idle', slotIdle, 'ws-1', 's-1');
    await saveTask('t-leased', slotLeased, 'ws-2', 's-2');
    await saveTask('t-shared-del', slotSharedByOther, 'ws-3', 's-3');
    await saveTask('t-shared-keep', slotSharedByOther, 'ws-3', 's-4');

    const deletedWs = [];
    const archivedSet = new Set();
    const workspaces = {
      async archiveSession(req) {
        archivedSet.add(req.sessionId);
        return { archivedSessionIds: [...archivedSet] };
      },
      async list() {
        return {
          items: [
            { workspaceId: 'ws-1', title: 'source-repo · 隔离区 · 6f9259', path: slotIdle, sessionIds: ['s-1'] },
          ].filter((w) => !deletedWs.includes(w.workspaceId)),
          archivedSessionIds: [...archivedSet],
        };
      },
      async delete(req) {
        deletedWs.push(req.workspaceId);
        return { deleted: true };
      },
    };

    const deps = {
      history,
      sessionStore: sessions,
      workspaces,
      engine: { list: () => [], forgetCleanedRecords: () => {}, reserveCleanupIds: () => () => {} },
    };

    const outcome = await runCleanup(deps, {
      confirm: true,
      archiveSessions: true,
      cleanSlots: true,
      chains: [
        { chainId: 't-idle', taskIds: ['t-idle'] },
        { chainId: 't-leased', taskIds: ['t-leased'] },
        { chainId: 't-shared-del', taskIds: ['t-shared-del'] },
      ],
    });

    // Empty workspace with conflict suffix `· 6f9259` is now properly removed!
    assert.deepEqual(deletedWs, ['ws-1']);
    // Idle isolated slot-1 removed; leased slot-2 and still-referenced slot-3 skipped!
    assert.deepEqual(outcome.cleaned.removedSlots.map((s) => s.slotId), ['slot-1']);
    assert.deepEqual(outcome.cleaned.skippedSlots.map((s) => [s.slotId, s.reason]).sort(), [
      ['slot-2', 'ISOLATION_SLOT_IN_USE'],
      ['slot-3', 'retained-task-refs'],
    ]);
    // Source repo untouched
    assert.equal(await readFile(sourceSentinel, 'utf8'), 'source untouched');
    // Description mentions removed slot & workspace
    const summary = describeCleanupOutcome(outcome);
    assert.match(summary, /删除 1 个空闲隔离槽位目录/u);
    assert.match(summary, /移除 1 个已清空的派工工作区分组/u);

    await sessions.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
