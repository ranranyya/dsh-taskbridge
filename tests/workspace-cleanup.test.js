// S3 retirement & SessionStore workspace-credential contract tests:
//  - `SessionStore` writes explicit versioned creation credentials only when `workspaceCreated === true`
//    and never backfills missing `updatedAt` or synthesizes credentials on read.
//  - `isManagedWorkspaceTitle` stays accurate for isolated/slot titles.
//  - Retired routes `GET /workspaces/empty-preview`, `POST /workspaces/cleanup-empty`, and
//    `POST /tasks/cleanup-orphans` return HTTP 410 without touching disk or native workspaces.
//  - `runCleanup` rejects retired coupled options (`cleanSlots: true`, `archiveSessions: true`, etc.)
//    before writing with zero deletions, while explicit `false` stays accepted.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SessionStore,
  isManagedWorkspaceTitle,
  rememberSession,
} from '../src/runtime/session-placement.js';
import { HistoryStore } from '../src/jobs/history.js';
import { pathDigest } from '../src/jobs/continuation-identity.js';
import * as recordCleanup from '../src/jobs/record-cleanup.js';
import { CLEANUP_CODES, runCleanup } from '../src/jobs/record-cleanup.js';
import { describeCleanupOutcome } from '../src/client/task-cleanup.js';
import { wrapUserPlaneRoutes, USER_PLANE_PREFIX } from '../src/http/user-plane.js';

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

test('SessionStore records ownedWorkspaceIds only when workspaceCreated === true and never backfills missing updatedAt on read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-cred-'));
  try {
    const store = new SessionStore(dir);
    const execPath = join(dir, 'slots', 'ab12', 'slot-1');

    await rememberSession(
      store,
      { workspaceId: 'ws-iso-1', workspaceCreated: true, sessionId: 'sess-1' },
      { taskId: 'task-1', sourcePath: REPO_A, executionPath: execPath, isolation: 'isolated' },
    );
    await rememberSession(
      store,
      { workspaceId: 'ws-missing-flag', sessionId: 'sess-3' },
      { taskId: 'task-3', sourcePath: REPO_B, executionPath: join(dir, 'slots', 'ef34', 'slot-1'), isolation: 'isolated' },
    );

    const owned = await store.listOwnedWorkspaceIds();
    assert.deepEqual(owned, ['ws-iso-1']);
    assert.equal(owned.includes('ws-missing-flag'), false, 'missing workspaceCreated must fail closed');
    await store.dispose();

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
      await legacyStore.dispose();
    } finally {
      await rm(legacyDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('S3: retired empty-workspace and orphan-cleanup routes return 410 and helpers are removed', async () => {
  assert.equal(typeof recordCleanup.previewEmptyWorkspaces, 'undefined');
  assert.equal(typeof recordCleanup.runEmptyWorkspaceCleanup, 'undefined');
  assert.equal(typeof recordCleanup.cleanupEmptyDispatchedWorkspaces, 'undefined');
  assert.equal(typeof recordCleanup.runOrphanCleanup, 'undefined');

  const dir = await mkdtemp(join(tmpdir(), 'tb-s3-routes-'));
  try {
    const history = new HistoryStore(dir);
    const deps = { dataDir: dir, history, engine: { list: () => [] } };
    const prev = await callUserRoute(deps, 'GET', 'workspaces/empty-preview');
    assert.equal(prev.status, 410);
    assert.equal(prev.body.ok, false);

    const runEmpty = await callUserRoute(deps, 'POST', 'workspaces/cleanup-empty', { confirm: true });
    assert.equal(runEmpty.status, 410);
    assert.equal(runEmpty.body.ok, false);

    const orphans = await callUserRoute(deps, 'POST', 'tasks/cleanup-orphans', { confirm: true });
    assert.equal(orphans.status, 410);
    assert.equal(orphans.body.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('S3: isManagedWorkspaceTitle still recognizes managed titles, while runCleanup refuses coupled options before any write', async () => {
  assert.equal(isManagedWorkspaceTitle('croner-s1 · 隔离区'), true);
  assert.equal(isManagedWorkspaceTitle('croner-s1 · 隔离区 · slot-2'), true);
  assert.equal(isManagedWorkspaceTitle('TaskBridge · MyWebsite'), true);
  assert.equal(isManagedWorkspaceTitle('我的普通项目'), false);

  const dir = await mkdtemp(join(tmpdir(), 'tb-s3-coupled-'));
  try {
    const history = new HistoryStore(dir);
    await history.save({
      taskId: 'task-s3-1',
      connectionId: 'local-mcp',
      state: 'awaiting-host-review',
      phase: 'awaiting-host-review',
      createdAt: 1_700_000_000_000,
      endedAt: 1_700_000_001_000,
      nativeStopped: true,
      cleanupSettled: true,
      isolation: 'isolated',
      sourcePath: REPO_A,
    });
    await history.flush();
    const beforeBytes = await readFile(history.path, 'utf8');

    let nativeArchiveCalls = 0;
    let nativeDeleteCalls = 0;
    const deps = {
      dataDir: dir,
      history,
      engine: { list: () => [] },
      workspaces: {
        async archiveSession() { nativeArchiveCalls += 1; },
        async delete() { nativeDeleteCalls += 1; },
      },
    };

    for (const option of ['cleanSlots', 'archiveSessions', 'cleanPlans']) {
      await assert.rejects(
        () => runCleanup(deps, {
          confirm: true,
          chains: [{ chainId: 'task-s3-1', taskIds: ['task-s3-1'] }],
          [option]: true,
        }),
        (err) => err.code === CLEANUP_CODES.retiredOption && err.details?.retired === true && err.details?.deleted === 0,
        `${option}: true must be refused before any write`,
      );
      assert.equal(await readFile(history.path, 'utf8'), beforeBytes, `${option}: true must leave history untouched`);
    }
    for (const option of ['removeWorktrees', 'cleanWorkspaces']) {
      await assert.rejects(
        () => runCleanup(deps, {
          confirm: true,
          chains: [{ chainId: 'task-s3-1', taskIds: ['task-s3-1'] }],
          [option]: true,
        }),
        (err) => err.code === CLEANUP_CODES.invalid,
        `unknown/retired option ${option} must be refused before any write`,
      );
      assert.equal(await readFile(history.path, 'utf8'), beforeBytes, `${option}: true must leave history untouched`);
    }

    // Explicit `false` on retired options remains backward-compatible and deletes ONLY the task record.
    const outcome = await runCleanup(deps, {
      confirm: true,
      chains: [{ chainId: 'task-s3-1', taskIds: ['task-s3-1'] }],
      cleanSlots: false,
      archiveSessions: false,
      cleanPlans: false,
    });
    assert.equal(outcome.deletedTaskIds.length, 1);
    assert.equal(nativeArchiveCalls, 0);
    assert.equal(nativeDeleteCalls, 0);
    assert.match(describeCleanupOutcome(outcome), /1 条/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
