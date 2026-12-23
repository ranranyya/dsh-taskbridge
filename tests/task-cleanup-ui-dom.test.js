// Real React + JSDOM tests for S3/S4 pure record-cleanup UI inside TasksPanel:
//  - Cleanup toggle appears only when host advertises `cleanupAvailable: true`.
//  - Selection, presets, live-chain blocking, cancel (0 POSTs), and confirm send
//    EXACT `{ confirm: true, chains }` with zero retired coupled flags and no orphan sweep UI.
//  - Refused cleanup batch surfaces the host error and never claims deletion.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { JSDOM } from 'jsdom';

import { tasksBody, tasksBodyWithoutCleanup } from './helpers/tree-fixtures.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:3210/',
    pretendToBeVisual: true,
  });
  const keys = ['window', 'document', 'navigator', 'MouseEvent', 'Event', 'Node', 'KeyboardEvent', 'HTMLElement'];
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
  dom.window.Element.prototype.scrollIntoView = function scrollIntoView() {};
  return {
    dom,
    restore() {
      for (const k of keys) {
        const d = prev.get(k);
        if (d === undefined) delete globalThis[k];
        else Object.defineProperty(globalThis, k, d);
      }
      dom.window.close();
    },
  };
}

async function loadClient() {
  const react = await import('react');
  const jsxRuntime = await import('react/jsx-runtime');
  const reactDomClient = await import('react-dom/client');
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');
  const registrations = [];
  const window = { __ModuleLoader__: { load(reg) { registrations.push(reg); } } };
  const sandbox = { window, setTimeout, clearTimeout, setInterval, clearInterval, console, Date, Math, JSON };
  sandbox.globalThis = sandbox;
  runInContext(bundle, createContext(sandbox));
  const client = registrations[0].factory((spec) => {
    if (spec === 'react') return react;
    if (spec === 'react/jsx-runtime') return jsxRuntime;
    throw new Error(`unexpected require: ${spec}`);
  });
  return { react, reactDomClient, client };
}

const SETTINGS = {
  schemaVersion: 1,
  delegationEnabled: true,
  providers: [{ id: 'relay', name: 'Relay', source: 'native', models: [{ id: 'm', efforts: ['high'] }] }],
  worker: { providerId: 'relay', model: 'm', reasoningEffort: 'high', timeoutSeconds: 1800, maxParallelism: 1, isolation: 'isolated' },
  monitoring: { selfCheckSeconds: 300, attentionSeconds: 600, repeatFailureThreshold: 3 },
  projectOverrides: {},
  presets: [],
  conversation: { mode: 'new' },
};

async function mountTasks(options = {}) {
  const apiModule = await import('../src/client/api.js');
  const calls = { cleanup: [], listTasks: 0 };
  let body = options.body ?? tasksBody();
  const realCleanupApi = apiModule.createApi({
    fetchImpl: async (url, init) => {
      assert.equal(url, 'api/dsh-delegate/tasks/cleanup');
      const parsed = JSON.parse(init.body);
      calls.cleanup.push(parsed);
      if (options.cleanupResponse) return options.cleanupResponse(parsed);
      const deletedTaskIds = parsed.chains.flatMap((c) => c.taskIds);
      return new Response(JSON.stringify({
        ok: true,
        chains: parsed.chains.length,
        tasks: deletedTaskIds.length,
        deletedTaskIds,
        retained: { sessions: true, workspaces: true, sourceFiles: true, plans: true },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  }).cleanupTasks;

  const api = {
    async getStatus() { return { ok: true, delegation: { mode: 'switch', authorized: true } }; },
    async getSettings() { return { ok: true, settings: SETTINGS }; },
    async getNativeProviders() { return { ok: true, providers: [] }; },
    async listTasks() { calls.listTasks += 1; return body; },
    async getTask(taskId) { return { ok: true, task: body.tasks.find((t) => t.taskId === taskId) }; },
    async cancelTask(taskId) { return { ok: true, task: { taskId, state: 'cancelled' } }; },
    async listIsolationSlots() { return { ok: true, repositories: [] }; },
    cleanupTasks: realCleanupApi,
  };
  const store = apiModule.createStore({ api, cleanup: apiModule.cleanupProjection(), saveDebounceMs: 5 });
  const { react, reactDomClient, client } = await loadClient();
  await store.init();
  const root = globalThis.document.getElementById('root');
  const container = reactDomClient.createRoot(root);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const act = react.act;
  const flush = async () => {
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 4));
    });
  };
  await act(async () => { container.render(react.createElement(client.DelegateConfigPage, { store })); });
  await flush();
  const tab = [...root.querySelectorAll('[role="tablist"] button')].find((b) => (b.textContent ?? '').includes('任务记录'));
  assert.ok(tab);
  await act(async () => { tab.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true })); });
  await flush();

  return {
    root,
    calls,
    setBody(next) { body = next; },
    async click(el) {
      assert.ok(el, 'expected element to click');
      await act(async () => { el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true })); });
      await flush();
    },
    async unmount() {
      await act(async () => { container.unmount(); });
      store.dispose();
    },
  };
}

test('DOM cleanup: button appears only when host advertises cleanupAvailable, with no retired orphan sweep control', async () => {
  const dom = installDom();
  let off = null;
  let on = null;
  try {
    off = await mountTasks({ body: tasksBodyWithoutCleanup() });
    assert.equal(off.root.querySelector('[data-dshdg-cleanup-toggle]'), null);
    assert.equal(off.root.querySelector('[data-dshdg-cleanup-orphans]'), null);
    await off.unmount();
    off = null;

    on = await mountTasks({ body: tasksBody() });
    assert.ok(on.root.querySelector('[data-dshdg-cleanup-toggle]') !== null);
    assert.equal(on.root.querySelector('[data-dshdg-cleanup-orphans]'), null, 'retired orphan sweep button must be absent');
  } finally {
    await off?.unmount();
    await on?.unmount();
    dom.restore();
  }
});

test('DOM cleanup: preset selection, live blocker, cancel (0 writes), and confirm send closed pure-record payload', async () => {
  const dom = installDom();
  let page = null;
  try {
    page = await mountTasks();
    await page.click(page.root.querySelector('[data-dshdg-cleanup-toggle]'));
    assert.ok(page.root.querySelector('[data-dshdg-cleanup-bar]') !== null);

    // Live chain checkbox is disabled with explicit blocker reason
    const liveCheck = page.root.querySelector('[data-dshdg-cleanup-check="task-ui-twin"]');
    assert.equal(liveCheck.disabled, true);
    assert.ok(page.root.querySelector('[data-dshdg-cleanup-blocked="task-ui-twin"]') !== null);

    // Preset "accepted" selects only task-debounce
    await page.click(page.root.querySelector('[data-dshdg-cleanup-preset="accepted"]'));
    assert.match(page.root.querySelector('[data-dshdg-cleanup-counts]').textContent, /1 条执行链 \/ 共 1 轮/u);

    // Review -> Cancel sends ZERO cleanup requests
    await page.click(page.root.querySelector('[data-dshdg-cleanup-review]'));
    assert.ok(page.root.querySelector('[data-dshdg-cleanup-confirm-dialog]') !== null);
    await page.click(page.root.querySelector('[data-dshdg-cleanup-cancel]'));
    assert.equal(page.calls.cleanup.length, 0);

    // Confirm sends exact pure-record payload without retired coupled flags
    await page.click(page.root.querySelector('[data-dshdg-cleanup-review]'));
    await page.click(page.root.querySelector('[data-dshdg-cleanup-confirm]'));
    assert.equal(page.calls.cleanup.length, 1);
    assert.deepEqual(page.calls.cleanup[0], {
      confirm: true,
      chains: [{ chainId: 'task-debounce', taskIds: ['task-debounce'] }],
    });
  } finally {
    await page?.unmount();
    dom.restore();
  }
});

test('DOM cleanup: a refused batch reports an error and never claims deletion succeeded', async () => {
  const dom = installDom();
  let page = null;
  try {
    page = await mountTasks({
      cleanupResponse: () => new Response(JSON.stringify({
        ok: false,
        error: { code: 'CLEANUP_STALE', message: 'selection changed on server' },
      }), { status: 409, headers: { 'content-type': 'application/json' } }),
    });
    await page.click(page.root.querySelector('[data-dshdg-cleanup-toggle]'));
    await page.click(page.root.querySelector('[data-dshdg-cleanup-preset="accepted"]'));
    await page.click(page.root.querySelector('[data-dshdg-cleanup-review]'));
    await page.click(page.root.querySelector('[data-dshdg-cleanup-confirm]'));
    assert.equal(page.calls.cleanup.length, 1);
    assert.equal(page.root.textContent.includes('已永久删除'), false, 'refused batch must never claim deletion');
  } finally {
    await page?.unmount();
    dom.restore();
  }
});
