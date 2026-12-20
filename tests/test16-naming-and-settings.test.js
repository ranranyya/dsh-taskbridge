// TaskBridge 2.0.0-test16 regression & acceptance coverage:
//  - Isolated workspace naming (`[TB] 任务简述 · 项目名`), conflict disambiguation,
//    reuse rename, rework/continuation preservation, delayed callback non-regression.
//  - User rename protection (including `[TB]` prefix), forged/unowned workspaces,
//    mixed ordinary sessions, failed initial rename, and both cleanup paths.
//  - Retired manual config import/export (`exportDocument`, `exportSettings`),
//    client export vs `lib/client.d.ts` parity, and simplified project settings DOM.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { JSDOM } from 'jsdom';

import { workspaceTaskSummary } from '../src/jobs/title.js';
import {
  SessionStore,
  isolatedWorkspaceTitle,
  placeSession,
  rememberSession,
} from '../src/runtime/session-placement.js';
import {
  cleanupEmptyDispatchedWorkspaces,
  previewEmptyWorkspaces,
} from '../src/jobs/record-cleanup.js';
import { repoKeyBaseFor } from '../src/workspace/placement/store.js';
import {
  SettingsService,
  publicSettings,
  resolveEffectiveConfig,
} from '../src/config/settings.js';
import {
  createStore,
  documentFromDraft,
  draftFromSettings,
  previewEffective,
  reconcileHostWorkspacesWithCleaned,
} from '../src/client/api.js';
import {
  fakeSessionController,
  fakeWorkspaceController,
  validSettings,
} from './helpers/fakes.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function createSlotFixture(t, repoFolderName = 'MyWebsite', slotIds = ['slot-1']) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'tb-test16-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourcePath = join(dir, 'repos', repoFolderName);
  const slotRoot = join(dir, 'slots');
  const { digest, baseKey } = repoKeyBaseFor(sourcePath);
  const repoStoreDir = join(slotRoot, baseKey);
  await mkdir(sourcePath, { recursive: true });
  await mkdir(join(repoStoreDir, 'store.git'), { recursive: true });
  await writeFile(join(repoStoreDir, 'store.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(repoStoreDir, 'source-digest.txt'), digest);
  const slotsMeta = {};
  const slotPaths = {};
  for (const slotId of slotIds) {
    const slotPath = join(repoStoreDir, slotId);
    await mkdir(slotPath, { recursive: true });
    slotPaths[slotId] = slotPath;
    slotsMeta[slotId] = { slotId, slotPath, state: 'leased' };
  }
  await writeFile(join(repoStoreDir, 'slots.json'), JSON.stringify({
    schemaVersion: 1,
    repoKey: baseKey,
    sourcePath,
    sourcePathDigest: digest,
    slots: slotsMeta,
  }));
  const dataDir = join(dir, 'data');
  const workspaces = fakeWorkspaceController();
  workspaces.getSnapshot = () => ({
    items: [...workspaces.workspaces.values()].map((w) => ({ ...w, sessionIds: [...w.sessionIds] })),
    archivedSessionIds: [],
  });
  workspaces.delete = async ({ workspaceId }) => workspaces.workspaces.delete(workspaceId);
  const sessionController = fakeSessionController({ workspaces });
  const sessionStore = new SessionStore(dataDir);
  return { dir, dataDir, sourcePath, slotRoot, repoStoreDir, slotPaths, workspaces, sessionController, sessionStore };
}

test('04: isolatedWorkspaceTitle sanitizes prefixes, duplicate project names, paths, secrets, IDs, emoji and long strings', () => {
  // Missing / blank / role-only fallback
  assert.equal(isolatedWorkspaceTitle('E:\\work\\MyWebsite', ''), '[TB] 委派任务 · MyWebsite');
  assert.equal(isolatedWorkspaceTitle('E:\\work\\MyWebsite', null), '[TB] 委派任务 · MyWebsite');
  assert.equal(isolatedWorkspaceTitle('E:\\work\\MyWebsite', null, { prompt: '目标：修复跨周日期计算' }), '[TB] 修复跨周日期计算 · MyWebsite');

  // Deduplicates [TB], [TaskBridge], and repeated project suffix (preserving original repo case)
  assert.equal(
    isolatedWorkspaceTitle('E:\\work\\MyWebsite', '[TB] [TaskBridge] 重构登录验证 · MyWebsite · MyWebsite（重名 2）'),
    '[TB] 重构登录验证 · MyWebsite',
  );

  // English & emoji stay readable without breaking surrogate pairs
  const emojiTitle = isolatedWorkspaceTitle('/repos/CronerApp', '🚀 Fix login validation 🐛');
  assert.equal(emojiTitle, '[TB] 🚀 Fix login validation 🐛 · CronerApp');

  // Paths, secrets, and technical IDs never leak into workspace title
  assert.equal(isolatedWorkspaceTitle('E:\\work\\MyWebsite', 'C:\\Users\\alice\\secret\\repo'), '[TB] 委派任务 · MyWebsite');
  assert.equal(isolatedWorkspaceTitle('E:\\work\\MyWebsite', 'E:/repo 修复API显示'), '[TB] 修复API显示 · MyWebsite');
  assert.equal(isolatedWorkspaceTitle('E:\\work\\MyWebsite', 'sk-1234567890abcdef1234567890abcdef'), '[TB] 委派任务 · MyWebsite');
  assert.equal(isolatedWorkspaceTitle('E:\\work\\MyWebsite', 'API_KEY=supersecretvalue123456'), '[TB] 委派任务 · MyWebsite');
  assert.equal(isolatedWorkspaceTitle('E:\\work\\MyWebsite', 'task-abc123456789'), '[TB] 委派任务 · MyWebsite');
  assert.equal(isolatedWorkspaceTitle('E:\\work\\MyWebsite', '123e4567-e89b-12d3-a456-426614174000'), '[TB] 委派任务 · MyWebsite');
  assert.equal(workspaceTaskSummary('使用 sk-1234567890abcdef1234567890abcdef 修复登录', '', 'MyWebsite').includes('sk-'), false);

  // Overlong title with emoji truncates cleanly by Unicode code points and keeps project suffix
  const longEmoji = '修复' + '🚀'.repeat(50) + '超长任务描述';
  const truncated = isolatedWorkspaceTitle('E:\\work\\MyWebsite', longEmoji);
  assert.ok(truncated.startsWith('[TB] 修复'));
  assert.ok(truncated.endsWith('… · MyWebsite'));
  assert.equal(truncated.includes('\uFFFD'), false);
  // Ensure no broken lone surrogates
  assert.equal(Array.from(truncated).every((ch) => ch.codePointAt(0) < 0xD800 || ch.codePointAt(0) > 0xDFFF), true);
});

test('01 & 02: create, reuse update, legacy credential update, delayed callback non-regression, rework preservation and restart', async (t) => {
  const f = await createSlotFixture(t, 'MyWebsite', ['slot-1', 'slot-2']);
  const deps = {
    dataDir: f.dataDir,
    workspaces: f.workspaces,
    sessionController: f.sessionController,
    sessionStore: f.sessionStore,
  };

  // Task A creates slot-1 workspace
  const pA = await placeSession(deps, {
    path: f.slotPaths['slot-1'],
    sourcePath: f.sourcePath,
    isolation: 'isolated',
    slotId: 'slot-1',
    title: '重构登录验证',
  });
  assert.equal(pA.workspaceTitle, '[TB] 重构登录验证 · MyWebsite');
  assert.equal(pA.workspaceTitleConfirmed, true);
  assert.equal(pA.workspaceCreated, true);
  await rememberSession(f.sessionStore, pA, {
    taskId: 'task-A',
    sourcePath: f.sourcePath,
    executionPath: f.slotPaths['slot-1'],
    isolation: 'isolated',
    slotId: 'slot-1',
  });

  // Concurrent Task C on slot-2 with IDENTICAL title gets `（重名 2）` (never slot/task/hash)
  const pC = await placeSession(deps, {
    path: f.slotPaths['slot-2'],
    sourcePath: f.sourcePath,
    isolation: 'isolated',
    slotId: 'slot-2',
    title: '重构登录验证',
  });
  assert.equal(pC.workspaceTitle, '[TB] 重构登录验证 · MyWebsite（重名 2）');
  assert.equal(pC.workspaceTitleConfirmed, true);
  assert.doesNotMatch(pC.workspaceTitle, /slot-|task-/u);

  // Task B safely reuses slot-1 -> updates title & expectedTitle via CAS
  const pB = await placeSession(deps, {
    path: f.slotPaths['slot-1'],
    sourcePath: f.sourcePath,
    isolation: 'isolated',
    slotId: 'slot-1',
    title: '优化支付流程',
  });
  assert.equal(pB.workspaceId, pA.workspaceId);
  assert.equal(pB.workspaceCreated, false);
  assert.equal(pB.workspaceTitle, '[TB] 优化支付流程 · MyWebsite');
  assert.equal(pB.workspaceTitleConfirmed, true);
  assert.equal(pB.workspaceRenamedOnReuse, true);
  assert.equal(pB.previousExpectedTitle, '[TB] 重构登录验证 · MyWebsite');
  await rememberSession(f.sessionStore, pB, {
    taskId: 'task-B',
    sourcePath: f.sourcePath,
    executionPath: f.slotPaths['slot-1'],
    isolation: 'isolated',
    slotId: 'slot-1',
  });
  assert.equal((await f.sessionStore.getWorkspaceCredential(pA.workspaceId)).expectedTitle, '[TB] 优化支付流程 · MyWebsite');

  // Delayed callback / terminal save from Task A CANNOT revert expectedTitle back to A
  await rememberSession(f.sessionStore, {
    ...pA,
    workspaceCreated: false,
    workspaceTitleConfirmed: false,
    workspaceRenamedOnReuse: false,
  }, {
    taskId: 'task-A',
    sourcePath: f.sourcePath,
    executionPath: f.slotPaths['slot-1'],
    isolation: 'isolated',
    slotId: 'slot-1',
  });
  assert.equal((await f.sessionStore.getWorkspaceCredential(pA.workspaceId)).expectedTitle, '[TB] 优化支付流程 · MyWebsite');
  // Even a stale CAS attempt with old previousExpectedTitle cannot revert
  await rememberSession(f.sessionStore, {
    workspaceId: pA.workspaceId,
    sessionId: pA.sessionId,
    workspaceCreated: false,
    workspaceTitle: '[TB] 过期标题 · MyWebsite',
    workspaceTitleConfirmed: true,
    workspaceRenamedOnReuse: true,
    previousExpectedTitle: '[TB] 重构登录验证 · MyWebsite',
  }, {
    taskId: 'task-A',
    sourcePath: f.sourcePath,
    executionPath: f.slotPaths['slot-1'],
    isolation: 'isolated',
    slotId: 'slot-1',
  });
  assert.equal((await f.sessionStore.getWorkspaceCredential(pA.workspaceId)).expectedTitle, '[TB] 优化支付流程 · MyWebsite');

  // Rework / continuation of Task B keeps B's workspace title untouched
  const renamesBefore = f.workspaces.renames.length;
  const pB2 = await placeSession(deps, {
    path: f.slotPaths['slot-1'],
    sourcePath: f.sourcePath,
    isolation: 'isolated',
    slotId: 'slot-1',
    title: '根据审查意见返工修正',
    continueFromTaskId: 'task-B',
  });
  assert.equal(f.workspaces.renames.length, renamesBefore);
  assert.equal(pB2.workspaceTitle, '[TB] 优化支付流程 · MyWebsite');
  assert.equal(pB2.sessionId, pB.sessionId);

  // Restart: both A and B sessions remain distinct and queryable, credential persists
  const restartedStore = new SessionStore(f.dataDir);
  assert.equal((await restartedStore.get('task-A')).sessionId, pA.sessionId);
  assert.equal((await restartedStore.get('task-B')).sessionId, pB.sessionId);
  assert.equal((await restartedStore.getWorkspaceCredential(pA.workspaceId)).expectedTitle, '[TB] 优化支付流程 · MyWebsite');
});

test('03 & 04: manual rename (even with [TB]), mixed ordinary session, missing credential, and failed initial rename are all protected', async (t) => {
  const f = await createSlotFixture(t, 'MyWebsite', ['slot-1', 'slot-2', 'slot-3', 'slot-4']);
  const deps = {
    dataDir: f.dataDir,
    workspaces: f.workspaces,
    sessionController: f.sessionController,
    sessionStore: f.sessionStore,
  };

  // 1) User manually renames slot-1 while KEEPING `[TB]` prefix -> protected from reuse rename & both cleanup paths
  const p1 = await placeSession(deps, {
    path: f.slotPaths['slot-1'],
    sourcePath: f.sourcePath,
    isolation: 'isolated',
    slotId: 'slot-1',
    title: '初始任务',
  });
  await rememberSession(f.sessionStore, p1, {
    taskId: 't-1',
    sourcePath: f.sourcePath,
    executionPath: f.slotPaths['slot-1'],
    isolation: 'isolated',
    slotId: 'slot-1',
  });
  f.workspaces.workspaces.get(p1.workspaceId).title = '[TB] 我的自定义名字 · MyWebsite';
  const renamesBefore1 = f.workspaces.renames.length;
  const p1Reuse = await placeSession(deps, {
    path: f.slotPaths['slot-1'],
    sourcePath: f.sourcePath,
    isolation: 'isolated',
    slotId: 'slot-1',
    title: '新独立任务',
  });
  assert.equal(f.workspaces.renames.length, renamesBefore1);
  assert.equal(p1Reuse.workspaceTitle, '[TB] 我的自定义名字 · MyWebsite');
  assert.equal(p1Reuse.workspaceTitleConfirmed, false);
  // Empty workspace cleanup & linked cleanup BOTH keep it untouched
  f.workspaces.workspaces.get(p1.workspaceId).sessionIds = [];
  const preview1 = await previewEmptyWorkspaces(deps);
  assert.equal(preview1.removable.some((w) => w.workspaceId === p1.workspaceId), false);
  assert.equal(preview1.retained.find((w) => w.workspaceId === p1.workspaceId)?.reason, 'user-renamed');
  const linked1 = await cleanupEmptyDispatchedWorkspaces(deps, {
    candidateWorkspaceIds: [p1.workspaceId],
    sweepOwnedEmpty: true,
  });
  assert.deepEqual(linked1.removedWorkspaceIds, []);
  // Client reconciliation also respects ownedWorkspaceExpectedTitles
  let clientDeleted = [];
  await reconcileHostWorkspacesWithCleaned({
    list: { getSnapshot: () => ({ phase: 'ready', items: [...f.workspaces.workspaces.values()], archivedSessionIds: [] }) },
    deleteWorkspace: async (id) => { clientDeleted.push(id); },
  }, {
    snapshotRead: false,
    ownedWorkspaceIds: linked1.ownedWorkspaceIds,
    ownedWorkspaceExpectedTitles: linked1.ownedWorkspaceExpectedTitles,
    candidateWorkspaceIds: [p1.workspaceId],
    sweepOwnedEmpty: true,
  });
  assert.deepEqual(clientDeleted, []);

  // 2) Mixed ordinary session on slot-2 -> skip auto-rename
  const p2 = await placeSession(deps, {
    path: f.slotPaths['slot-2'],
    sourcePath: f.sourcePath,
    isolation: 'isolated',
    slotId: 'slot-2',
    title: '任务二',
  });
  await rememberSession(f.sessionStore, p2, {
    taskId: 't-2',
    sourcePath: f.sourcePath,
    executionPath: f.slotPaths['slot-2'],
    isolation: 'isolated',
    slotId: 'slot-2',
  });
  f.workspaces.workspaces.get(p2.workspaceId).sessionIds.push('ordinary-user-session');
  const renamesBefore2 = f.workspaces.renames.length;
  const p2Reuse = await placeSession(deps, {
    path: f.slotPaths['slot-2'],
    sourcePath: f.sourcePath,
    isolation: 'isolated',
    slotId: 'slot-2',
    title: '任务二后续',
  });
  assert.equal(f.workspaces.renames.length, renamesBefore2);
  assert.equal(p2Reuse.workspaceTitle, '[TB] 任务二 · MyWebsite');

  // 3) Forged / legacy workspace without credential on slot-3 -> never adopted, never auto-renamed, never cleaned
  f.workspaces.workspaces.set('ws-forged', {
    workspaceId: 'ws-forged',
    path: f.slotPaths['slot-3'],
    title: '[TB] 伪造工作区 · MyWebsite',
    sessionIds: [],
  });
  const renamesBefore3 = f.workspaces.renames.length;
  const p3 = await placeSession(deps, {
    path: f.slotPaths['slot-3'],
    sourcePath: f.sourcePath,
    isolation: 'isolated',
    slotId: 'slot-3',
    title: '任务三',
  });
  assert.equal(f.workspaces.renames.length, renamesBefore3);
  assert.equal(p3.workspaceTitle, '[TB] 伪造工作区 · MyWebsite');
  await rememberSession(f.sessionStore, p3, {
    taskId: 't-3',
    sourcePath: f.sourcePath,
    executionPath: f.slotPaths['slot-3'],
    isolation: 'isolated',
    slotId: 'slot-3',
  });
  assert.equal(await f.sessionStore.getWorkspaceCredential('ws-forged'), null);
  f.workspaces.workspaces.get('ws-forged').sessionIds = [];
  const preview3 = await previewEmptyWorkspaces(deps);
  assert.equal(preview3.removable.some((w) => w.workspaceId === 'ws-forged'), false);
  assert.equal(preview3.retained.find((w) => w.workspaceId === 'ws-forged')?.reason, 'legacy-missing-credential');

  // 4) Failed initial rename on slot-4 -> dispatch succeeds, expectedTitle is null, pauses future auto-rename & cleanup
  const origRename = f.workspaces.rename;
  f.workspaces.rename = async () => { throw new Error('native rename unavailable'); };
  const p4 = await placeSession(deps, {
    path: f.slotPaths['slot-4'],
    sourcePath: f.sourcePath,
    isolation: 'isolated',
    slotId: 'slot-4',
    title: '首次改名失败任务',
  });
  assert.equal(p4.workspaceCreated, true);
  assert.equal(p4.workspaceTitleConfirmed, false);
  assert.match(p4.namingError ?? '', /native rename unavailable/u);
  await rememberSession(f.sessionStore, p4, {
    taskId: 't-4',
    sourcePath: f.sourcePath,
    executionPath: f.slotPaths['slot-4'],
    isolation: 'isolated',
    slotId: 'slot-4',
  });
  const cred4 = await f.sessionStore.getWorkspaceCredential(p4.workspaceId);
  assert.equal(cred4.expectedTitle, null);
  f.workspaces.rename = origRename;
  const renamesBefore4 = f.workspaces.renames.length;
  await placeSession(deps, {
    path: f.slotPaths['slot-4'],
    sourcePath: f.sourcePath,
    isolation: 'isolated',
    slotId: 'slot-4',
    title: '二次复用任务',
  });
  assert.equal(f.workspaces.renames.length, renamesBefore4, 'paused auto-rename when initial expectedTitle was unconfirmed');
  f.workspaces.workspaces.get(p4.workspaceId).sessionIds = [];
  const linked4 = await cleanupEmptyDispatchedWorkspaces(deps, {
    candidateWorkspaceIds: [p4.workspaceId],
    sweepOwnedEmpty: true,
  });
  assert.deepEqual(linked4.removedWorkspaceIds, []);
});

async function loadBuiltClient(doc = undefined) {
  const react = await import('react');
  const jsxRuntime = await import('react/jsx-runtime');
  const reactDomClient = doc ? await import('react-dom/client') : null;
  const bundle = await readFile(join(ROOT, 'lib', 'client.js'), 'utf8');
  const registrations = [];
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(registration) { registrations.push(registration); },
      },
    },
    ...(doc ? { document: doc } : {}),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    Date,
    Math,
    JSON,
  };
  sandbox.globalThis = sandbox;
  runInContext(bundle, createContext(sandbox));
  assert.equal(registrations.length, 1);
  const client = registrations[0].factory((specifier) => {
    if (specifier === 'react') return react;
    if (specifier === 'react/jsx-runtime') return jsxRuntime;
    throw new Error(`unexpected require: ${specifier}`);
  });
  return { react, reactDomClient, client, bundle };
}

test('08: lib/client.js actual exports align with lib/client.d.ts and omit retired exportDocument', async () => {
  const { client, bundle } = await loadBuiltClient();
  const dts = await readFile(join(ROOT, 'lib', 'client.d.ts'), 'utf8');
  assert.equal(dts.includes('exportDocument'), false);
  assert.equal(bundle.includes('previewWorkspaceRoots'), false);
  assert.equal(bundle.includes('dshdg-workspace-roots'), false);
  assert.equal(bundle.includes('dshdg-export'), false);
  assert.equal(bundle.includes('dshdg-import'), false);
  assert.equal('exportDocument' in client, false);
  assert.equal(typeof client.documentFromDraft, 'function');
  assert.equal(typeof client.DelegateConfigPage, 'function');
});

test('08–12: simplified project settings DOM, candidate dedup, legacy limit preservation, carryPaths 3-state, and restore-global confirm/cancel', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'tb-settings-dom-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const legacyRepo = 'E:\\work\\LegacyRepo';
  const dupRepoA = 'E:\\alpha\\MyWebsite';
  const dupRepoB = 'D:\\beta\\MyWebsite';
  const slotDir = 'C:\\.dsh-taskbridge\\slots\\mywebsite-abc123\\slot-1';

  const nativeProviders = [{
    id: 'deepseek',
    name: 'DeepSeek',
    source: 'native',
    models: [{ id: 'deepseek-chat', efforts: ['low', 'medium', 'high'] }],
  }];
  const service = new SettingsService(dir);
  await service.replace({
    ...validSettings(),
    delegationEnabled: true,
    providers: nativeProviders,
    worker: { providerId: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium', timeoutSeconds: 1800, maxParallelism: 3, isolation: 'isolated' },
    execution: { agentTeamsDefault: false, sandboxMode: 'danger-full-access' },
    isolation: {
      maxSlotsPerRepo: 2,
      setupCommand: 'npm ci',
      carryPaths: ['fixtures/global.bin'],
    },
    presets: [{
      id: 'old-preset',
      name: 'Legacy Preset',
      worker: { providerId: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high', timeoutSeconds: 1800, maxParallelism: 2 },
    }],
    projectOverrides: {
      [legacyRepo]: {
        isolation: 'shared',
        sandboxMode: 'workspace-write',
        worker: { maxParallelism: 1 },
        maxSlotsPerRepo: 1,
        setupCommand: 'pnpm i',
        carryPaths: [],
      },
    },
  });

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:3210/',
    pretendToBeVisual: true,
  });
  const keys = ['window', 'document', 'navigator', 'MouseEvent', 'Event', 'Node', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : dom.window[key],
      configurable: true,
      writable: true,
    });
  }
  t.after(() => {
    for (const key of keys) {
      const desc = previous.get(key);
      if (desc === undefined) delete globalThis[key];
      else Object.defineProperty(globalThis, key, desc);
    }
    dom.window.close();
  });

  const { react, reactDomClient, client } = await loadBuiltClient(dom.window.document);

  const savedBodies = [];
  const tasksPayload = [
    { taskId: 't-dup-a1', sourcePath: dupRepoA, workspacePath: slotDir, executionWorkspacePath: slotDir, isolation: 'isolated', state: 'awaiting-host-review' },
    { taskId: 't-dup-a2', sourcePath: 'e:/alpha/MyWebsite/', workspacePath: slotDir, executionWorkspacePath: slotDir, isolation: 'isolated', state: 'awaiting-host-review' },
    { taskId: 't-dup-b1', sourcePath: dupRepoB, workspacePath: dupRepoB, executionWorkspacePath: dupRepoB, isolation: 'shared', state: 'awaiting-host-review' },
  ];
  const api = {
    async getStatus() { return { ok: true, delegationEnabled: true, runtime: { autoReviewStatus: 'configurable' } }; },
    async getSettings() { return { ok: true, settings: publicSettings(await service.read()) }; },
    async getNativeProviders() { return { ok: true, providers: nativeProviders }; },
    async getCatalog(query = {}) {
      const projectPath = query?.projectPath ?? null;
      const s = await service.read();
      return {
        ok: true,
        providers: [],
        effective: resolveEffectiveConfig(s, { projectPath }),
        projectPath,
      };
    },
    async listTasks() { return { ok: true, tasks: tasksPayload }; },
    async getSessionMap() { return { ok: true, sessions: [] }; },
    async putSettings(doc) {
      savedBodies.push(structuredClone(doc));
      const committed = await service.replaceConfiguration(doc);
      return { ok: true, settings: publicSettings(committed) };
    },
    async setDelegationEnabled(enabled) {
      const committed = await service.setDelegation(enabled);
      return { ok: true, settings: publicSettings(committed) };
    },
  };

  const store = createStore({ api, saveDebounceMs: 0 });
  const rootEl = dom.window.document.getElementById('root');
  const root = reactDomClient.createRoot(rootEl);

  try {
    await react.act(async () => {
      root.render(react.createElement(client.DelegateConfigPage, { store }));
    });
  await react.act(async () => { await new Promise((r) => setTimeout(r, 30)); });

  // 08: Retired controls absent; project settings collapsed by default with count
  assert.equal(rootEl.querySelector('#dshdg-export'), null);
  assert.equal(rootEl.querySelector('#dshdg-import'), null);
  assert.equal(rootEl.querySelector('#dshdg-override-path'), null);
  assert.equal(rootEl.querySelector('#dshdg-override-json'), null);
  assert.equal(rootEl.querySelector('#dshdg-effective-project'), null);
  assert.equal(rootEl.querySelector('[data-dshdg-project-settings-body]'), null);
  assert.match(rootEl.querySelector('[data-dshdg-project-override-count]').textContent, /1 个项目单独设置/u);

  const changeSelect = async (el, value) => {
    await react.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set;
      setter.call(el, value);
      el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  };
  const changeInput = async (el, value) => {
    await react.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, value);
      el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  };
  const click = async (el) => {
    await react.act(async () => {
      el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });
    await react.act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  };

  // Expand Project Settings -> loads tasks -> deduplicates candidates, excludes slotDir, shows distinguishing paths for duplicate basenames
  await click(rootEl.querySelector('[data-dshdg-project-settings-toggle]'));
  const selectEl = rootEl.querySelector('#dshdg-project-select');
  const options = [...selectEl.querySelectorAll('option')].map((o) => ({ value: o.value, text: o.textContent }));
  assert.equal(options.length, 4, 'global + LegacyRepo + dupRepoA + dupRepoB (deduped alias, no slotDir)');
  assert.equal(options.some((o) => o.text.includes('slot-1')), false);
  assert.equal(options.some((o) => o.text.includes('LegacyRepo')), true, 'historical project with zero tasks still appears');
  assert.equal(options.some((o) => o.text.includes(dupRepoA)), true, 'duplicate repo name shows distinguishing path');
  assert.equal(options.some((o) => o.text.includes(dupRepoB)), true, 'duplicate repo name shows distinguishing path');

  // 10: Switching projects does NOT create config or save; unsaved edits do not leak to global auto-save
  const savesBeforeBrowse = savedBodies.length;
  await changeSelect(selectEl, options.find((o) => o.text.includes(dupRepoA)).value);
  assert.equal(savedBodies.length, savesBeforeBrowse);
  await changeInput(rootEl.querySelector('#dshdg-project-setup-command'), 'unsaved-cmd');
  // Toggle global Agent Teams checkbox (triggers immediate global auto-save)
  await click(rootEl.querySelector('#dshdg-agent-teams-default'));
  assert.equal((await service.read()).projectOverrides[dupRepoA], undefined, 'unsaved project form edit was NOT auto-saved by global toggle');

  // 11: Edit legacy restricted project's setupCommand and save -> preserves sandboxMode, worker.maxParallelism, maxSlotsPerRepo
  await changeSelect(selectEl, options.find((o) => o.text.includes('LegacyRepo')).value);
  assert.match(rootEl.querySelector('[data-dshdg-project-legacy-limits]').textContent, /workspace-write/u);
  assert.match(rootEl.querySelector('[data-dshdg-project-shared-note]').textContent, /原地直改模式下/u);
  await changeInput(rootEl.querySelector('#dshdg-project-setup-command'), 'pnpm install --frozen-lockfile');
  await click(rootEl.querySelector('[data-dshdg-project-save]'));
  const afterLegacyEdit = await service.read();
  assert.equal(afterLegacyEdit.projectOverrides[legacyRepo].setupCommand, 'pnpm install --frozen-lockfile');
  assert.equal(afterLegacyEdit.projectOverrides[legacyRepo].sandboxMode, 'workspace-write');
  assert.equal(afterLegacyEdit.projectOverrides[legacyRepo].worker.maxParallelism, 1);
  assert.equal(afterLegacyEdit.projectOverrides[legacyRepo].maxSlotsPerRepo, 1);
  assert.deepEqual(afterLegacyEdit.projectOverrides[legacyRepo].carryPaths, []);
  assert.equal(afterLegacyEdit.delegationEnabled, true);
  assert.equal(afterLegacyEdit.presets.length, 1);

  // 12: On dupRepoA, test carryPaths `none` (`[]` survives restart!) and `custom` with invalid & sensitive validation
  await changeSelect(selectEl, options.find((o) => o.text.includes(dupRepoA)).value);
  await changeSelect(rootEl.querySelector('#dshdg-project-carry-mode'), 'none');
  await click(rootEl.querySelector('[data-dshdg-project-save]'));
  const restarted1 = await new SettingsService(dir).read();
  assert.deepEqual(restarted1.projectOverrides[dupRepoA].carryPaths, []);
  assert.deepEqual(resolveEffectiveConfig(restarted1, { projectPath: dupRepoA }).isolation.carryPaths, []);
  assert.deepEqual(previewEffective(draftFromSettings(publicSettings(restarted1)), dupRepoA).isolation.carryPaths, []);

  // Switch to custom: invalid path rejected, unconfirmed sensitive path rejected, confirmed sensitive path accepted
  await changeSelect(rootEl.querySelector('#dshdg-project-carry-mode'), 'custom');
  await changeInput(rootEl.querySelector('#dshdg-project-carry-input'), '../outside.txt');
  await click(rootEl.querySelector('[data-dshdg-project-carry-add]'));
  assert.match(rootEl.textContent, /相对路径/u);
  await changeInput(rootEl.querySelector('#dshdg-project-carry-input'), '.env.local');
  await click(rootEl.querySelector('[data-dshdg-project-carry-add]'));
  assert.match(rootEl.textContent, /敏感文件规则/u);
  await click(rootEl.querySelector('#dshdg-project-carry-sensitive-confirm'));
  await click(rootEl.querySelector('[data-dshdg-project-carry-add]'));
  await click(rootEl.querySelector('[data-dshdg-project-save]'));
  const restarted2 = await new SettingsService(dir).read();
  assert.deepEqual(restarted2.projectOverrides[dupRepoA].carryPaths, [{ path: '.env.local', allowSensitive: true }]);

  // 11 & 12: Restore global on LegacyRepo -> confirmation shows lifted workspace-write AND re-inherited global carryPaths; cancel writes nothing, confirm clears ONLY LegacyRepo
  await changeSelect(selectEl, options.find((o) => o.text.includes('LegacyRepo')).value);
  await click(rootEl.querySelector('[data-dshdg-project-restore]'));
  const confirmBox = rootEl.querySelector('[data-dshdg-project-restore-confirm]');
  assert.ok(confirmBox !== null);
  assert.match(confirmBox.textContent, /解除工作区写入限制/u);
  assert.match(confirmBox.textContent, /fixtures\/global\.bin/u);
  await click(rootEl.querySelector('[data-dshdg-project-restore-cancel]'));
  assert.ok((await service.read()).projectOverrides[legacyRepo] !== undefined, 'cancel writes nothing');
  await click(rootEl.querySelector('[data-dshdg-project-restore]'));
  await click(rootEl.querySelector('[data-dshdg-project-restore-submit]'));
  const restarted3 = await new SettingsService(dir).read();
  assert.equal(restarted3.projectOverrides[legacyRepo], undefined);
  assert.deepEqual(restarted3.projectOverrides[dupRepoA].carryPaths, [{ path: '.env.local', allowSensitive: true }]);
  assert.equal(restarted3.delegationEnabled, true);
  assert.equal(restarted3.presets.length, 1);
  assert.equal(JSON.stringify(publicSettings(restarted3)).includes('sk-'), false);
  // Document round trip still valid
  assert.equal(documentFromDraft(draftFromSettings(publicSettings(restarted3))).presets.length, 1);
  } finally {
    await react.act(async () => { root.unmount(); });
    store.dispose();
  }
});
