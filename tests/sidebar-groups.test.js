// Comprehensive tests for TaskBridge 2.0 sidebar task grouping & empty-workspace cleanup:
//   1. Explicit versioned workspace creation credentials (strict fail-closed, no Date.now backfill)
//   2. Server-side read-only `GET /api/dsh-delegate/sidebar-groups` (no leakage, fail-closed)
//   3. Pure 3-level projection model (`projectSidebarGroups`) covering all 22+ edge cases
//   4. Real-host DSH 0.3.0-rc.4 DOM adapter (`mountSidebarGrouping` / `registerSidebarGrouping`),
//      including `HoverCard` `<span>` wrapper, collapsed workspaces, supplementary rows,
//      context menu, keyboard `Shift+F10`, yield conditions, one-click native restore, and dispose
//   5. Historical empty-workspace preview & confirmed cleanup (`previewEmptyWorkspaces`,
//      `runEmptyWorkspaceCleanup`, HTTP routes, concurrency & disk-preservation guards)

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { repoKeyBaseFor } from '../src/workspace/placement/store.js';

import {
  SessionStore,
  WORKSPACE_CREDENTIAL_VERSION,
  isManagedWorkspaceTitle,
  rememberSession,
} from '../src/runtime/session-placement.js';
import { HistoryStore } from '../src/jobs/history.js';
import { pathDigest } from '../src/jobs/continuation-identity.js';
import { buildSidebarGroups, SIDEBAR_GROUPS_SCHEMA_VERSION } from '../src/jobs/sidebar-groups.js';
import {
  previewEmptyWorkspaces,
  runCleanup,
  runEmptyWorkspaceCleanup,
} from '../src/jobs/record-cleanup.js';
import { describeCleanupOutcome } from '../src/client/task-cleanup.js';
import { wrapUserPlaneRoutes, USER_PLANE_PREFIX } from '../src/http/user-plane.js';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkspaceLocks } from '../src/workspace/locks.js';
import { projectSidebarGroups, stripTaskBridgePrefix } from '../src/client/sidebar-groups-model.js';
import {
  DSH_VIEW_STORAGE_KEY,
  SIDEBAR_VIEW_PREF_KEY,
  mountSidebarGrouping,
  readDshWorkspaceView,
  registerSidebarGrouping,
} from '../src/client/sidebar-groups-adapter.js';

const SLOTS_ROOT = 'E:\\.dsh-taskbridge\\slots';
const REPO_A = 'E:\\work\\croner-s1';
const REPO_B = 'E:\\work\\billing-api';
const REPO_A2 = 'E:\\other\\croner-s1';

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

function makeBinding(overrides = {}) {
  const sourcePath = overrides.sourcePath ?? REPO_A;
  const executionPath = overrides.executionPath ?? `${SLOTS_ROOT}\\ab12\\slot-1`;
  return {
    workspaceId: 'ws-a1',
    sourcePathDigest: overrides.sourcePathDigest ?? pathDigest(sourcePath),
    repoName: 'croner-s1',
    executionPath,
    executionPathDigest: pathDigest(executionPath),
    slotId: 'slot-1',
    expectedTitle: 'croner-s1 · 隔离区',
    isolation: 'isolated',
    created: true,
    createdAt: 1000,
    ...overrides,
  };
}

function makeProjectionState(overrides = {}) {
  const execA1 = `${SLOTS_ROOT}\\ab12\\slot-1`;
  const execA2 = `${SLOTS_ROOT}\\ab12\\slot-2`;
  const execB1 = `${SLOTS_ROOT}\\ef34\\slot-1`;
  const srcA = pathDigest(REPO_A);
  const srcB = pathDigest(REPO_B);

  const bindings = [
    makeBinding({ workspaceId: 'ws-a1', sourcePathDigest: srcA, repoName: 'croner-s1', executionPath: execA1, slotId: 'slot-1', expectedTitle: 'croner-s1 · 隔离区' }),
    makeBinding({ workspaceId: 'ws-a2', sourcePathDigest: srcA, repoName: 'croner-s1', executionPath: execA2, slotId: 'slot-2', expectedTitle: 'croner-s1 · 隔离区 2' }),
    makeBinding({ workspaceId: 'ws-b1', sourcePathDigest: srcB, repoName: 'billing-api', executionPath: execB1, slotId: 'slot-1', expectedTitle: 'billing-api · 隔离区' }),
  ];

  const tasks = [
    { taskId: 't-a1', sessionId: 's-a1', workspaceId: 'ws-a1', sourcePathDigest: srcA, executionPath: execA1, isolation: 'isolated', updatedAt: 1000 },
    { taskId: 't-a2', sessionId: 's-a2', workspaceId: 'ws-a2', sourcePathDigest: srcA, executionPath: execA2, isolation: 'isolated', updatedAt: 2000 },
    { taskId: 't-b1', sessionId: 's-b1', workspaceId: 'ws-b1', sourcePathDigest: srcB, executionPath: execB1, isolation: 'isolated', updatedAt: 1500 },
  ];

  const chains = [
    { chainId: 't-a1', rootTaskId: 't-a1', latestTaskId: 't-a1', taskIds: ['t-a1'], roundCount: 1, brokenContinuation: false, hasParallelContinuations: false, hierarchyMismatch: false, updatedAt: 1000 },
    { chainId: 't-a2', rootTaskId: 't-a2', latestTaskId: 't-a2', taskIds: ['t-a2'], roundCount: 1, brokenContinuation: false, hasParallelContinuations: false, hierarchyMismatch: false, updatedAt: 2000 },
    { chainId: 't-b1', rootTaskId: 't-b1', latestTaskId: 't-b1', taskIds: ['t-b1'], roundCount: 1, brokenContinuation: false, hasParallelContinuations: false, hierarchyMismatch: false, updatedAt: 1500 },
  ];

  const workspaces = [
    { workspaceId: 'ws-a1', title: 'croner-s1 · 隔离区', path: execA1, sessionIds: ['s-a1'] },
    { workspaceId: 'ws-user', title: 'TaskBridge', path: 'E:\\TaskBridge', sessionIds: ['s-user'] },
    { workspaceId: 'ws-b1', title: 'billing-api · 隔离区', path: execB1, sessionIds: ['s-b1'] },
    { workspaceId: 'ws-a2', title: 'croner-s1 · 隔离区 2', path: execA2, sessionIds: ['s-a2'] },
  ];

  const sessionsById = new Map([
    ['s-a1', { id: 's-a1', title: '[TaskBridge] 修复跨周日期', cwd: execA1, updatedAt: 1000, blank: false, running: false, access: true }],
    ['s-a2', { id: 's-a2', title: '[TaskBridge] 补充 Quartz 测试', cwd: execA2, updatedAt: 2000, blank: false, running: true, access: true }],
    ['s-b1', { id: 's-b1', title: '用户自定义标题', cwd: execB1, updatedAt: 1500, blank: false, running: false, access: true }],
    ['s-user', { id: 's-user', title: '普通对话', cwd: 'E:\\TaskBridge', updatedAt: 3000, blank: false, running: false, access: true }],
  ]);

  return {
    ready: true,
    serverData: { schemaVersion: 1, complete: true, bindings, tasks, chains },
    workspaces,
    sessionsById,
    archived: [],
    pinned: [],
    statuses: new Map(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Explicit creation credentials & fail-closed legacy handling
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 2. Server-side GET /api/dsh-delegate/sidebar-groups & plane isolation
// ---------------------------------------------------------------------------

test('GET /api/dsh-delegate/sidebar-groups returns verified non-sensitive projection, fails closed on errors, and is absent from execution plane', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-sg-route-'));
  try {
    const store = new SessionStore(dir);
    const execPath = `${SLOTS_ROOT}\\ab12\\slot-1`;
    await rememberSession(
      store,
      { workspaceId: 'ws-1', workspaceCreated: true, workspaceTitle: 'croner-s1 · 隔离区', sessionId: 's-1' },
      { taskId: 't-1', sourcePath: REPO_A, executionPath: execPath, isolation: 'isolated', slotId: 'slot-1' },
    );
    await rememberSession(
      store,
      { workspaceId: 'ws-1', workspaceCreated: false, sessionId: 's-1' },
      { taskId: 't-2', sourcePath: REPO_A, executionPath: execPath, isolation: 'isolated', slotId: 'slot-1' },
    );

    const history = {
      async load() {
        return [
          { taskId: 't-1', createdAt: 1000, endedAt: 1100, prompt: 'SECRET PROMPT', diff: 'SECRET DIFF', credentials: 'SECRET' },
          { taskId: 't-2', continueFromTaskId: 't-1', createdAt: 1200, endedAt: 1300, prompt: 'SECRET FOLLOWUP' },
        ];
      },
    };

    const { status, body } = await callUserRoute({ sessionStore: store, history, logger: { warn() {} } }, 'GET', 'sidebar-groups');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.schemaVersion, SIDEBAR_GROUPS_SCHEMA_VERSION);
    assert.equal(body.complete, true);
    assert.equal(body.bindings.length, 1);
    assert.equal(body.bindings[0].expectedTitle, 'croner-s1 · 隔离区');
    assert.equal(body.tasks.length, 2);
    assert.equal(body.chains.length, 1);
    assert.equal(body.chains[0].roundCount, 2);
    assert.deepEqual(body.chains[0].taskIds, ['t-1', 't-2']);

    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes('SECRET'), false, 'never leaks prompts, diffs, or credentials');

    // History read failure sets complete: false (fail-closed)
    const brokenHist = await callUserRoute(
      { sessionStore: store, history: { async load() { throw new Error('disk fail'); } }, logger: { warn() {} } },
      'GET',
      'sidebar-groups',
    );
    assert.equal(brokenHist.status, 200);
    assert.equal(brokenHist.body.complete, false);

    // Missing sessionStore returns 503
    const missing = await callUserRoute({ sessionStore: null, logger: { warn() {} } }, 'GET', 'sidebar-groups');
    assert.equal(missing.status, 503);
    assert.equal(missing.body.error.code, 'SIDEBAR_GROUPS_UNAVAILABLE');

    // Execution plane never exposes sidebar-groups or empty-workspace cleanup
    const execPlaneSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../src/http/execution-plane.js'),
      'utf8',
    );
    assert.equal(execPlaneSource.includes('sidebar-groups'), false);
    assert.equal(execPlaneSource.includes('empty-preview'), false);
    assert.equal(execPlaneSource.includes('cleanup-empty'), false);

    await store.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Pure projection model (all key edge cases)
// ---------------------------------------------------------------------------

test('projectSidebarGroups merges multi-slot tasks per source repo, strips single [TaskBridge] prefix, preserves native repo order, and sorts pinned > time > id', () => {
  const res = projectSidebarGroups(makeProjectionState({ pinned: ['s-a1'] }));
  assert.equal(res.active, true);
  assert.deepEqual(res.groups.map((g) => g.label), ['croner-s1', 'billing-api']);
  assert.deepEqual(res.groups[0].workspaces, ['ws-a1', 'ws-a2']);
  // Pinned s-a1 comes before newer s-a2
  assert.deepEqual(res.groups[0].items.map((x) => x.id), ['s-a1', 's-a2']);
  assert.equal(res.groups[0].items[0].title, '修复跨周日期');
  assert.equal(res.groups[1].items[0].title, '用户自定义标题');
});

test('projectSidebarGroups disambiguates same-name repos and extends hash length on trailing-6 collision', () => {
  const exec1 = `${SLOTS_ROOT}\\aa\\slot-1`;
  const exec2 = `${SLOTS_ROOT}\\bb\\slot-1`;
  const digest1 = 'sha256:00000000000000000000000000000000000000000000000000000000aa123456';
  const digest2 = 'sha256:00000000000000000000000000000000000000000000000000000000bb123456';
  const res = projectSidebarGroups({
    ready: true,
    serverData: {
      schemaVersion: 1,
      complete: true,
      bindings: [
        makeBinding({ workspaceId: 'w1', sourcePathDigest: digest1, repoName: 'same', executionPath: exec1, expectedTitle: 'same · 隔离区' }),
        makeBinding({ workspaceId: 'w2', sourcePathDigest: digest2, repoName: 'same', executionPath: exec2, expectedTitle: 'same · 隔离区 · 2' }),
      ],
      tasks: [
        { taskId: 't1', sessionId: 's1', workspaceId: 'w1', sourcePathDigest: digest1, executionPath: exec1, isolation: 'isolated', updatedAt: 100 },
        { taskId: 't2', sessionId: 's2', workspaceId: 'w2', sourcePathDigest: digest2, executionPath: exec2, isolation: 'isolated', updatedAt: 200 },
      ],
      chains: [
        { chainId: 't1', taskIds: ['t1'], roundCount: 1, brokenContinuation: false, hasParallelContinuations: false, hierarchyMismatch: false },
        { chainId: 't2', taskIds: ['t2'], roundCount: 1, brokenContinuation: false, hasParallelContinuations: false, hierarchyMismatch: false },
      ],
    },
    workspaces: [
      { workspaceId: 'w1', title: 'same · 隔离区', path: exec1, sessionIds: ['s1'] },
      { workspaceId: 'w2', title: 'same · 隔离区 · 2', path: exec2, sessionIds: ['s2'] },
    ],
    sessionsById: new Map([
      ['s1', { id: 's1', title: '任务一', cwd: exec1, updatedAt: 100, blank: false, access: true }],
      ['s2', { id: 's2', title: '任务二', cwd: exec2, updatedAt: 200, blank: false, access: true }],
    ]),
    archived: [],
    pinned: [],
  });
  assert.equal(res.active, true);
  assert.equal(res.groups.length, 2);
  assert.notEqual(res.groups[0].label, res.groups[1].label, 'colliding trailing-6 suffixes must extend until unique');
  assert.equal(res.groups[0].label, 'same · aa123456');
  assert.equal(res.groups[1].label, 'same · bb123456');
});

test('projectSidebarGroups folds linear continuation chain into one row and keeps independent tasks in the same slot separate', () => {
  const state = makeProjectionState();
  const execA1 = `${SLOTS_ROOT}\\ab12\\slot-1`;
  const srcA = pathDigest(REPO_A);
  // Add round 2 & round 3 on s-a1, plus an independent second task s-a1b in the SAME slot ws-a1
  state.serverData.tasks.push(
    { taskId: 't-a1-r2', sessionId: 's-a1', workspaceId: 'ws-a1', sourcePathDigest: srcA, executionPath: execA1, isolation: 'isolated', updatedAt: 2500 },
    { taskId: 't-a1-r3', sessionId: 's-a1', workspaceId: 'ws-a1', sourcePathDigest: srcA, executionPath: execA1, isolation: 'isolated', updatedAt: 3000 },
    { taskId: 't-a1b', sessionId: 's-a1b', workspaceId: 'ws-a1', sourcePathDigest: srcA, executionPath: execA1, isolation: 'isolated', updatedAt: 1200 },
  );
  state.serverData.chains[0] = {
    chainId: 't-a1',
    rootTaskId: 't-a1',
    latestTaskId: 't-a1-r3',
    taskIds: ['t-a1', 't-a1-r2', 't-a1-r3'],
    roundCount: 3,
    brokenContinuation: false,
    hasParallelContinuations: false,
    hierarchyMismatch: false,
    updatedAt: 3000,
  };
  state.serverData.chains.push({
    chainId: 't-a1b',
    rootTaskId: 't-a1b',
    latestTaskId: 't-a1b',
    taskIds: ['t-a1b'],
    roundCount: 1,
    brokenContinuation: false,
    hasParallelContinuations: false,
    hierarchyMismatch: false,
    updatedAt: 1200,
  });
  state.workspaces[0].sessionIds.push('s-a1b');
  state.sessionsById.set('s-a1b', { id: 's-a1b', title: '[TaskBridge] 独立第二任务', cwd: execA1, updatedAt: 1200, blank: false, access: true });

  const res = projectSidebarGroups(state);
  const croner = res.groups.find((g) => g.repo === 'croner-s1');
  assert.equal(croner.items.length, 3, '3-round chain folded to 1 row + independent slot task + slot-2 task');
  const folded = croner.items.find((x) => x.id === 's-a1');
  assert.equal(folded.attempts, 3);
  assert.equal(folded.time, 3000);
});

test('projectSidebarGroups fails closed on mixed ordinary session, renamed workspace, missing access, broken/parallel/cross-session chains, and duplicates', () => {
  // 1. Mixed ordinary session in ws-a1 -> ws-a1 stays native, ws-a2 & ws-b1 still group
  const mixed = makeProjectionState();
  mixed.workspaces[0].sessionIds.push('s-ordinary-in-slot');
  mixed.sessionsById.set('s-ordinary-in-slot', { id: 's-ordinary-in-slot', title: '手建普通对话', cwd: mixed.workspaces[0].path, updatedAt: 999, blank: false, access: true });
  const rMixed = projectSidebarGroups(mixed);
  assert.deepEqual(rMixed.groups.find((g) => g.repo === 'croner-s1').workspaces, ['ws-a2']);

  // 2. Renamed workspace -> stays native
  const renamed = makeProjectionState();
  renamed.workspaces[0].title = '我改了名字';
  assert.deepEqual(projectSidebarGroups(renamed).groups.find((g) => g.repo === 'croner-s1').workspaces, ['ws-a2']);

  // 3. Missing remoteAccess proof -> stays native
  const noAccess = makeProjectionState();
  noAccess.sessionsById.get('s-a1').access = false;
  assert.deepEqual(projectSidebarGroups(noAccess).groups.find((g) => g.repo === 'croner-s1').workspaces, ['ws-a2']);

  // 4. Broken continuation chain -> stays native
  const broken = makeProjectionState();
  broken.serverData.chains[0].brokenContinuation = true;
  assert.deepEqual(projectSidebarGroups(broken).groups.find((g) => g.repo === 'croner-s1').workspaces, ['ws-a2']);

  // 5. Parallel continuation fork -> stays native
  const parallel = makeProjectionState();
  parallel.serverData.chains[0].hasParallelContinuations = true;
  assert.deepEqual(projectSidebarGroups(parallel).groups.find((g) => g.repo === 'croner-s1').workspaces, ['ws-a2']);

  // 6. Cross-session chain (roundCount=2 while session only has 1 task) -> stays native
  const crossSess = makeProjectionState();
  crossSess.serverData.chains[0].roundCount = 2;
  crossSess.serverData.chains[0].taskIds = ['t-a1', 't-other-sess'];
  assert.deepEqual(projectSidebarGroups(crossSess).groups.find((g) => g.repo === 'croner-s1').workspaces, ['ws-a2']);

  // 7. Archived session -> excluded from visible list; empty workspace not grouped
  const archived = makeProjectionState({ archived: ['s-a1'] });
  assert.deepEqual(projectSidebarGroups(archived).groups.find((g) => g.repo === 'croner-s1').workspaces, ['ws-a2']);

  // 8. Subagent/side sessions ignored without disqualifying workspace
  const withSubagent = makeProjectionState();
  withSubagent.workspaces[0].sessionIds.push('s-sub-1');
  withSubagent.sessionsById.set('s-sub-1', { id: 's-sub-1', origin: 'subagent', title: 'sub', cwd: withSubagent.workspaces[0].path, updatedAt: 1000, access: true });
  assert.deepEqual(projectSidebarGroups(withSubagent).groups.find((g) => g.repo === 'croner-s1').workspaces, ['ws-a1', 'ws-a2']);

  // 9. Duplicate session across workspaces -> whole projection yields
  const dup = makeProjectionState();
  dup.workspaces[2].sessionIds.push('s-a1');
  assert.equal(projectSidebarGroups(dup).active, false);

  // 10. Incomplete server payload -> whole projection yields
  const inc = makeProjectionState();
  inc.serverData.complete = false;
  assert.equal(projectSidebarGroups(inc).active, false);

  // 11. stripTaskBridgePrefix strips only one prefix and preserves user title
  assert.equal(stripTaskBridgePrefix('[TaskBridge] [TaskBridge] 标题'), '[TaskBridge] 标题');
  assert.equal(stripTaskBridgePrefix('[TaskBridge]'), '[TaskBridge]');
});

// ---------------------------------------------------------------------------
// 4. Real-host DSH 0.3.0-rc.4 DOM adapter (HoverCard, collapsed, menus, yields)
// ---------------------------------------------------------------------------

function createSidebarDomFixture(state, { expandedWorkspaces = [], useHoverCardWrapper = true } = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="sidebar"><input type="text" placeholder="搜索会话" /><div data-sidebar-list-area=""><div role="tree"></div></div></div></body></html>', {
    url: 'http://127.0.0.1:3210/',
  });
  const doc = dom.window.document;
  const tree = doc.querySelector('[role="tree"]');
  const expandedSet = new Set(expandedWorkspaces);

  for (const w of state.workspaces) {
    const sec = doc.createElement('div');
    sec.className = 'GAkraW_groupSection';
    const wsRow = doc.createElement('div');
    wsRow.dataset.rowKey = `workspace:${w.workspaceId}`;
    wsRow.setAttribute('role', 'treeitem');
    wsRow.setAttribute('aria-expanded', String(expandedSet.has(w.workspaceId)));
    wsRow.textContent = w.title;
    sec.append(wsRow);

    if (expandedSet.has(w.workspaceId)) {
      for (const sid of w.sessionIds) {
        const summary = state.sessionsById.get(sid);
        const sessRow = doc.createElement('div');
        sessRow.dataset.rowKey = `session:${sid}`;
        sessRow.setAttribute('role', 'treeitem');
        const span = doc.createElement('span');
        span.textContent = summary?.title ?? sid;
        sessRow.append(span);
        if (useHoverCardWrapper) {
          // Exact DSH 0.3.0-rc.4 HoverCard wrapper around session row
          const wrapper = doc.createElement('span');
          wrapper.className = 'KGxpjW_root';
          wrapper.append(sessRow);
          sec.append(wrapper);
        } else {
          sec.append(sessRow);
        }
      }
    }
    tree.append(sec);
  }
  return dom;
}

test('mountSidebarGrouping handles DSH 0.3.0-rc.4 HoverCard wrappers, collapsed workspaces, supplementary row actions, one-click native restore, and clean dispose', async () => {
  const state = makeProjectionState();
  // ws-a1 expanded (with HoverCard span wrapper), ws-a2 and ws-b1 COLLAPSED!
  const dom = createSidebarDomFixture(state, { expandedWorkspaces: ['ws-a1', 'ws-user'], useHoverCardWrapper: true });
  const area = dom.window.document.querySelector('#sidebar');
  const openedSessions = [];
  const openedMenus = [];
  const statusMessages = [];

  const uiWorkspace = { openSession(id) { openedSessions.push(id); } };
  const workspacesSvc = {
    list: {
      getSnapshot: () => ({
        phase: 'ready',
        items: state.workspaces,
        archivedSessionIds: state.archived,
        pinnedSessionIds: state.pinned,
      }),
    },
  };
  const contextMenus = { open(target, point) { openedMenus.push({ target, point }); } };

  const adapter = mountSidebarGrouping(area, {
    read: () => state,
    uiWorkspace,
    workspaces: workspacesSvc,
    contextMenus,
    storage: dom.window.localStorage,
    supportsReadingFlow: () => true,
    onStatus: (msg) => statusMessages.push(msg),
  });

  await Promise.resolve();
  await Promise.resolve();

  const doc = dom.window.document;
  const tree = doc.querySelector('[role="tree"]');
  assert.equal(tree.getAttribute('data-tb-list'), 'on');

  // Root & 2 repo buttons rendered
  assert.equal(doc.querySelector('[data-tb-btn="root"] span').textContent, 'TaskBridge · 派工');
  assert.equal(doc.querySelectorAll('[data-tb-btn="repo"]').length, 2);

  // Mounted HoverCard wrapper for s-a1 carries `data-tb-item`, and its inner label has stripped `[TaskBridge]`
  const sA1Inner = doc.querySelector('[data-row-key="session:s-a1"]');
  const sA1Wrapper = sA1Inner.parentElement;
  assert.equal(sA1Wrapper.className, 'KGxpjW_root');
  assert.ok(sA1Wrapper.hasAttribute('data-tb-item'), 'order attribute must live on the HoverCard flex item wrapper');
  assert.equal(sA1Inner.querySelector('span').getAttribute('data-tb-label'), '修复跨周日期');

  // Collapsed ws-a2 and ws-b1 got supplementary buttons without expanding native workspaces
  const suppA2 = doc.querySelector('[data-tb-sid="s-a2"]');
  const suppB1 = doc.querySelector('[data-tb-sid="s-b1"]');
  assert.ok(suppA2, 'collapsed slot-2 task rendered as supplementary row');
  assert.ok(suppB1, 'collapsed billing-api task rendered as supplementary row');
  assert.equal(doc.querySelector('[data-row-key="workspace:ws-a2"]').getAttribute('aria-expanded'), 'false', 'never auto-expands native workspace');

  // Ordinary workspace ws-user stays completely untouched
  assert.equal(doc.querySelector('[data-row-key="workspace:ws-user"]').hasAttribute('data-tb-mask'), false);

  // Clicking supplementary row calls locateSession -> uiWorkspace.openSession
  suppA2.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(openedSessions, ['s-a2']);

  // Right-click & Shift+F10 open native session context menu
  suppA2.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 42, clientY: 88 }));
  suppB1.dispatchEvent(new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'F10', shiftKey: true }));
  assert.equal(openedMenus.length, 2);
  assert.equal(openedMenus[0].target.kind, 'session');
  assert.equal(openedMenus[0].target.value.sessionId, 's-a2');
  assert.equal(openedMenus[1].target.value.sessionId, 's-b1');

  // Revoking access before click cancels action (fail-closed re-check)
  state.sessionsById.get('s-b1').access = false;
  suppB1.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(openedSessions, ['s-a2'], 'revoked session must NOT be opened');
  assert.ok(statusMessages.some((m) => m.includes('已取消')));
  state.sessionsById.get('s-b1').access = true;

  // One-click switch to native list restores DOM & writes ONLY TaskBridge pref (never DSH view pref)
  const toggleBtn = doc.querySelector('[data-tb-btn="toggle"]');
  assert.ok(toggleBtn);
  toggleBtn.click();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(tree.hasAttribute('data-tb-list'), false, 'native tree restored');
  assert.equal(sA1Wrapper.hasAttribute('data-tb-item'), false, 'row attributes cleaned');
  assert.equal(dom.window.localStorage.getItem(SIDEBAR_VIEW_PREF_KEY), 'native');
  assert.equal(dom.window.localStorage.getItem(DSH_VIEW_STORAGE_KEY), null, 'must never write DSH view prefs');

  // Re-enable grouping via restore button
  doc.querySelector('[data-tb-restore-btn]').click();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(tree.getAttribute('data-tb-list'), 'on');

  // Non-default DSH view (flat / manual / archivedFilter) yields immediately
  dom.window.localStorage.setItem(DSH_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'flat', orderBy: 'updated', archivedFilter: 'default' }));
  adapter.refresh();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(tree.hasAttribute('data-tb-list'), false, 'flat mode must yield');
  dom.window.localStorage.setItem(DSH_VIEW_STORAGE_KEY, JSON.stringify({ groupBy: 'workspace', orderBy: 'updated', archivedFilter: 'default' }));
  adapter.refresh();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(tree.getAttribute('data-tb-list'), 'on');

  // Active search input yields immediately
  const searchInput = doc.querySelector('input');
  searchInput.value = 'croner';
  searchInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(tree.hasAttribute('data-tb-list'), false, 'active search must yield');
  searchInput.value = '';
  searchInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(tree.getAttribute('data-tb-list'), 'on');

  // Clean dispose removes all styles, attributes, and bars
  adapter.dispose();
  assert.equal(tree.hasAttribute('data-tb-list'), false);
  assert.equal(doc.querySelectorAll('[data-tb-sidebar-base], [data-tb-sidebar-order]').length, 0);
  assert.equal(doc.querySelector('[data-tb-bar]'), null);
  assert.equal(doc.querySelector('[data-tb-restore-bar]'), null);
  dom.window.close();
});

test('readDshWorkspaceView supports both plain and state-enveloped persisted formats and fails closed on corrupt JSON', () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null };
  assert.deepEqual(readDshWorkspaceView(storage), { valid: true, groupBy: 'workspace', orderBy: 'updated', archivedFilter: 'default' });

  mem.set(DSH_VIEW_STORAGE_KEY, JSON.stringify({ state: { groupBy: 'workspace-tree', orderBy: 'manual', archivedFilter: 'only' } }));
  assert.deepEqual(readDshWorkspaceView(storage), { valid: true, groupBy: 'workspace-tree', orderBy: 'manual', archivedFilter: 'only' });

  mem.set(DSH_VIEW_STORAGE_KEY, '{corrupt');
  assert.equal(readDshWorkspaceView(storage).valid, false);
});

test('registerSidebarGrouping starts up with all workspaces collapsed and wires event-driven refresh with zero polling', async () => {
  const state = makeProjectionState();
  const dom = createSidebarDomFixture(state, { expandedWorkspaces: [] });
  dom.window.CSS = { supports: (p, v) => p === 'reading-flow' && v === 'flex-visual' };

  let apiCalls = 0;
  const wsListeners = new Set();
  const fakeCtx = {
    get(name) {
      if (name === 'workspaces') {
        return {
          list: {
            getSnapshot: () => ({ phase: 'ready', items: state.workspaces, archivedSessionIds: [], pinnedSessionIds: [] }),
            subscribe: (fn) => { wsListeners.add(fn); return () => wsListeners.delete(fn); },
          },
        };
      }
      if (name === 'sessions') {
        return {
          list: {
            getSnapshot: () => ({ phase: 'ready', ids: [...state.sessionsById.keys()], byId: Object.fromEntries(state.sessionsById) }),
            subscribe: () => () => {},
          },
        };
      }
      if (name === 'uiWorkspace') return { openSession() {} };
      if (name === 'uiSession.sessionStatus') return { getSnapshot: () => new Map(), subscribe: () => () => {} };
      if (name === 'contextMenus') return { open() {} };
      if (name === 'remoteAccess') {
        return { source: () => ({ getSnapshot: () => true, subscribe: () => () => {} }) };
      }
      return undefined;
    },
  };

  const dispose = registerSidebarGrouping(fakeCtx, {
    document: dom.window.document,
    window: dom.window,
    api: {
      async getSidebarGroups() {
        apiCalls += 1;
        return { ok: true, ...state.serverData };
      },
    },
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(apiCalls, 1, 'single fetch on startup, no per-row fanout');
  assert.equal(dom.window.document.querySelector('[role="tree"]').getAttribute('data-tb-list'), 'on');
  assert.equal(dom.window.document.querySelectorAll('[data-tb-btn="task"]').length, 3, 'all 3 collapsed tasks visible');

  dispose();
  assert.equal(wsListeners.size, 0, 'all service subscriptions released on dispose');
  dom.window.close();
});

// ---------------------------------------------------------------------------
// 5. Historical empty-workspace preview & confirmed cleanup
// ---------------------------------------------------------------------------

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
