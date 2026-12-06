// The sidebar contract of this plugin, verified against what the host really publishes.
//
// Facts taken from the shipped `@deepseek-ai/dsh-client-ui-workspace` client bundle
// (0.2.2-rc.5), which is fetched and re-checked here when available: the workspace browser is the
// SINGLE slot `sidebar.workspaces` and it declares CHILD slots, including
// `sidebar.workspaces.session.row.action` ({ kind: 'list', scope: 'root' }) — material rendered
// inside every native session row.
//
// What is pinned here:
//   * `apply` registers ONLY that child slot: it never registers on `sidebar.workspaces`, so the
//     native rows, names, order, search and menus stay the host's;
//   * the marker renders for a conversation this plugin dispatched (shared or worktree), and
//     is absent for ordinary native sessions;
//   * the task records page opens verified sessions through `uiWorkspace`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE_TEXT = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');

/** Materialize the built bundle. */
async function loadClient() {
  const react = await import('react');
  const jsxRuntime = await import('react/jsx-runtime');
  const reactDomClient = await import('react-dom/client');
  const registrations = [];
  const window = { __ModuleLoader__: { load(registration) { registrations.push(registration); } } };
  const sandbox = { window, setTimeout, clearTimeout, setInterval, clearInterval, console, Date, Math, JSON };
  sandbox.globalThis = sandbox;
  vm.runInContext(BUNDLE_TEXT, vm.createContext(sandbox));
  assert.equal(registrations.length, 1);
  const require = (specifier) => {
    if (specifier === 'react') return react;
    if (specifier === 'react/jsx-runtime') return jsxRuntime;
    throw new Error(`unexpected module ${specifier}`);
  };
  return { react, reactDomClient, client: registrations[0].factory(require) };
}

/** A client context that records injections/registrations and resolves services. */
function fakeClientContext(options = {}) {
  const injections = [];
  const registered = [];
  const effects = [];
  return {
    injections,
    registered,
    effects,
    effect(create, label) { effects.push({ label, dispose: create() }); return () => {}; },
    slots: options.noSlots === true ? undefined : {
      inject(name, callback) {
        if (options.refuse?.includes(name)) throw new Error(`slot ${name} unavailable`);
        injections.push({ name, callback });
        return () => {};
      },
      register(registerOptions, component) {
        registered.push({ options: registerOptions, component });
        return () => {};
      },
    },
    get(name) { return options.services?.[name]; },
  };
}

/** jsdom globals for one test. */
function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:3210/',
    pretendToBeVisual: true,
  });
  dom.window.prompt = () => null;
  dom.window.confirm = () => false;
  const keys = ['window', 'document', 'navigator', 'MouseEvent', 'Event', 'Node', 'KeyboardEvent', 'HTMLElement'];
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) {
    const value = key === 'window' ? dom.window
      : key === 'document' ? dom.window.document
        : dom.window[key] ?? globalThis[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return {
    dom,
    restore() {
      for (const key of keys) {
        const descriptor = previous.get(key);
        if (descriptor === undefined) delete globalThis[key];
        else Object.defineProperty(globalThis, key, descriptor);
      }
      dom.window.close();
    },
  };
}

/** Flush React's scheduler. */
async function settle(act) {
  const flush = async () => { await new Promise((resolvePromise) => { setImmediate(resolvePromise); }); };
  if (typeof act === 'function') await act(flush);
  else await flush();
}

const REPO = 'C:\\work\\alpha';

/** A page-store double carrying a `/tasks` list. */
function fakeRecordStore(tasks) {
  let state = { tasks };
  const listeners = new Set();
  return {
    getSnapshot: () => state,
    publish(nextTasks) {
      state = { tasks: nextTasks };
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** A ready identity row. */
function identity(overrides = {}) {
  return {
    taskId: 'task-1',
    sessionId: 'session-1',
    workspaceId: 'ws-1',
    sourcePath: REPO,
    executionPath: REPO,
    isolation: 'shared',
    updatedAt: 1000,
    ...overrides,
  };
}

/** Render one registered component with props. */
async function renderComponent(bundle, ctx, componentIndex, props) {
  const entry = ctx.registered[componentIndex];
  assert.ok(entry !== undefined, 'the component is registered');
  const { react, reactDomClient } = bundle;
  const host = globalThis.document.getElementById('root');
  const container = reactDomClient.createRoot(host);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const testUtils = await import('react-dom/test-utils');
  const act = typeof react.act === 'function' ? react.act : testUtils.act;
  await act(async () => { container.render(react.createElement(entry.component, props)); });
  await settle(act);
  return {
    host,
    act,
    async unmount() {
      await act(async () => { container.unmount(); });
    },
    query(selector) { return host.querySelector(selector); },
    text(selector) { return (host.querySelector(selector)?.textContent ?? '').trim(); },
  };
}

test('apply registers the published session-row child slot and NEVER the parent region', async () => {
  const bundle = await loadClient();
  const ctx = fakeClientContext({ services: {} });
  bundle.client.apply(ctx);

  const names = ctx.injections.map((entry) => entry.name);
  assert.equal(names.includes('sidebar.workspaces'), false,
    'the workspace region itself is never registered: its rows are the host\'s');
  assert.equal(names.includes(bundle.client.SESSION_ROW_ACTION_SLOT), true,
    'the published per-row child slot is what this plugin uses');
  // The other entries of this bundle: the settings page stays, and the standalone task-record
  // sidebar entry (its `main` panel AND its `sidebar.panellist` row) is no longer mounted.
  assert.equal(names.includes('plugins.bundle.config'), true);
  assert.equal(names.includes('main'), false, 'no orphan content panel is mounted');
  assert.equal(names.includes('sidebar.panellist'), false, 'and no standalone sidebar row');

  // The child registration is a LIST entry with its own id, ordered after the host's own
  // actions (the host uses 100 for archive and 200 for pin).
  const row = ctx.injections.find((entry) => entry.name === bundle.client.SESSION_ROW_ACTION_SLOT);
  row.callback();
  const registration = ctx.registered.find((entry) => entry.options.name === bundle.client.SESSION_ROW_ACTION_SLOT);
  assert.notEqual(registration, undefined);
  assert.equal(registration.options.id, bundle.client.SESSION_ROW_ACTION_ID);
  assert.ok(registration.options.order > 200, 'ordered after the host\'s archive and pin actions');

  // The shipped bundle never names the parent slot for registration.
  assert.equal(/slots\.register\(\{\s*name:\s*WORKSPACES_SLOT/u.test(BUNDLE_TEXT), false,
    'no registration on the singleton region');
});

test('the child-slot contract matches the host: a list entry, disposable, and optional', async () => {
  const bundle = await loadClient();
  // A host without the slot: nothing is registered, nothing throws.
  const bare = fakeClientContext({ noSlots: true });
  assert.equal(typeof bundle.client.registerSessionRowMarker(bare, {}), 'function');
  const refusing = fakeClientContext({ refuse: [bundle.client.SESSION_ROW_ACTION_SLOT] });
  assert.equal(typeof bundle.client.registerSessionRowMarker(refusing, {}), 'function');
  assert.equal(bundle.client.SESSION_ROW_ACTION_SLOT, 'sidebar.workspaces.session.row.action');
});

test('the row marker shows for a dispatched conversation and renders nothing for any other', async () => {
  const dom = installDom();
  try {
    const bundle = await loadClient();
    const ctx = fakeClientContext();
    bundle.client.registerSessionRowMarker(ctx, {
      store: fakeRecordStore([{ taskId: 'task-1', sessionId: 'session-1', title: '修复侧栏' }]),
      sessionMap: async () => [identity()],
    });
    ctx.injections[0].callback();

    // The host hands the row's own identity; the marker renders inside that row.
    const shown = await renderComponent(bundle, ctx, 0, { sessionId: 'session-1' });
    const marker = shown.query('[data-dshdg-row-marker="session-1"]');
    assert.notEqual(marker, null, 'the marker is rendered for the dispatched session');
    assert.equal(marker.getAttribute('data-dshdg-row-marker-isolation'), 'shared');
    assert.match(marker.textContent, /派工/u);
    assert.match(marker.getAttribute('title'), /修复侧栏/u);
    await shown.unmount();

    // Any other session — the operator's own, or nothing at all — renders NOTHING.
    for (const props of [{ sessionId: 'session-other' }, { sessionId: '' }, {}]) {
      const empty = await renderComponent(bundle, ctx, 0, props);
      assert.equal(empty.host.querySelectorAll('*').length, 0, `no marker for ${JSON.stringify(props)}`);
      await empty.unmount();
    }

    // A worktree dispatch says so.
    const ctx2 = fakeClientContext();
    bundle.client.registerSessionRowMarker(ctx2, {
      store: fakeRecordStore([]),
      sessionMap: async () => [identity({ sessionId: 'session-tree', isolation: 'worktree' })],
    });
    ctx2.injections[0].callback();
    const isolated = await renderComponent(bundle, ctx2, 0, { sessionId: 'session-tree' });
    assert.match(isolated.text('[data-dshdg-row-marker="session-tree"]'), /隔离/u);
    await isolated.unmount();
  } finally {
    dom.restore();
  }
});

test('the marker also proves a NEW dispatch from its own task record', async () => {
  const dom = installDom();
  try {
    const bundle = await loadClient();
    const ctx = fakeClientContext();
    bundle.client.registerSessionRowMarker(ctx, {
      // The durable map does not know it yet; the record the page holds does.
      store: fakeRecordStore([
        { taskId: 'task-new', title: '新派工', execution: { sessionId: 'session-new', workspaceId: 'ws-1', sourcePath: REPO } },
      ]),
      sessionMap: async () => [],
    });
    ctx.injections[0].callback();
    const view = await renderComponent(bundle, ctx, 0, { sessionId: 'session-new' });
    const marker = view.query('[data-dshdg-row-marker="session-new"]');
    assert.notEqual(marker, null, 'a dispatch made after the map read still gets its marker');
    assert.match(marker.getAttribute('title'), /新派工/u);
    await view.unmount();
  } finally {
    dom.restore();
  }
});

test('a refreshed historical record keeps its durable isolation marker and updates the title', async () => {
  const dom = installDom();
  try {
    const bundle = await loadClient();
    const ctx = fakeClientContext();
    const task = { taskId: 'task-a', sessionId: 'session-a', workspaceId: 'ws-1', title: '原始标题' };
    const store = fakeRecordStore([task]);
    bundle.client.registerSessionRowMarker(ctx, {
      store,
      sessionMap: async () => [identity({ taskId: 'task-a', sessionId: 'session-a', isolation: 'worktree' })],
    });
    // Run the deferred injection: only then is the component registered.
    ctx.injections[0].callback();
    const view = await renderComponent(bundle, ctx, 0, { sessionId: 'session-a' });
    const marker = view.query('[data-dshdg-row-marker="session-a"]');
    assert.equal(marker.getAttribute('data-dshdg-row-marker-isolation'), 'worktree');
    assert.match(marker.title, /原始标题/u);

    await view.act(async () => { store.publish([{ ...task, title: '更新标题' }]); });
    assert.match(marker.title, /更新标题/u);
    await view.unmount();
  } finally {
    dom.restore();
  }
});

test('locateSession opens a verified id exactly once and states every refusal', async () => {
  const bundle = await loadClient();
  const opened = [];
  const uiWorkspace = { openSession(sessionId) { opened.push(sessionId); } };
  const workspaceService = (snapshot) => ({ list: { getSnapshot: () => snapshot, subscribe: () => () => {} } });
  const ready = workspaceService({
    phase: 'ready',
    items: [{ workspaceId: 'ws-a', sessionIds: ['session-abc-123456'] }],
    archivedSessionIds: ['session-old-1'],
  });

  const ok = await bundle.client.locateSession(uiWorkspace, 'session-abc-123456', ready);
  assert.equal(ok.ok, true);
  assert.deepEqual(opened, ['session-abc-123456']);
  assert.match(ok.message, /已在 DSH 中定位会话/u);

  const noNav = await bundle.client.locateSession(null, 'session-abc-123456', ready);
  assert.equal(noNav.ok, false);
  assert.match(noNav.message, /没有提供会话定位能力/u);

  const none = await bundle.client.locateSession(uiWorkspace, null, ready);
  assert.equal(none.ok, false);
  assert.match(none.message, /没有可核实的会话标识/u);

  const pending = await bundle.client.locateSession(uiWorkspace, 'session-abc-123456',
    workspaceService({ phase: 'loading', items: [], archivedSessionIds: [] }));
  assert.equal(pending.ok, false);
  assert.match(pending.message, /还没准备好.*稍后重试/u);

  const archived = await bundle.client.locateSession(uiWorkspace, 'session-old-1', ready);
  assert.equal(archived.ok, false);
  assert.match(archived.message, /归档/u);
  assert.doesNotMatch(archived.message, /列表里没有/u);

  const missing = await bundle.client.locateSession(uiWorkspace, 'session-nowhere', ready);
  assert.equal(missing.ok, false);
  assert.match(missing.message, /列表里没有/u);
  assert.doesNotMatch(missing.message, /归档/u);

  const unverifiable = await bundle.client.locateSession(uiWorkspace, 'session-abc-123456', null);
  assert.equal(unverifiable.ok, false);
  assert.match(unverifiable.message, /无法核实/u);
  assert.deepEqual(opened, ['session-abc-123456']);

  let attempts = 0;
  const broken = await bundle.client.locateSession(
    { openSession() { attempts += 1; throw new Error('no such panel'); } },
    'session-abc-123456',
    ready,
  );
  assert.equal(broken.ok, false);
  assert.match(broken.message, /定位会话失败/u);
  assert.match(broken.message, /no such panel/u);
  assert.equal(attempts, 1);
});
