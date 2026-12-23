// S4 flat task-chain list ordering & repo-filtering DOM tests:
//  - Renders the built `lib/client.js` bundle with real React + JSDOM.
//  - Verifies chains render in the server's deterministic order (newest first, tie-broken
//    deterministically by `groupContinuationChains` across re-reads).
//  - Verifies retired dual table/tree switcher and date-range inputs are absent.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { JSDOM } from 'jsdom';

import { groupContinuationChains } from '../src/jobs/task-tree.js';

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

const TIE_AT = 1_763_200_900_000;
const OLDER_AT = TIE_AT - 3_600_000;

function bodyFor(rows) {
  const tasks = rows.map(({ taskId, createdAt, endedAt }) => ({
    taskId,
    title: `任务 ${taskId}`,
    state: 'awaiting-host-review',
    phase: 'awaiting-host-review',
    createdAt,
    startedAt: createdAt,
    endedAt,
    archived: false,
    live: true,
    hostAcceptance: null,
  }));
  const chains = groupContinuationChains(tasks).sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt) || b.chainId.localeCompare(a.chainId));
  return { ok: true, tasks, chains, cleanupAvailable: true, cleanupError: null };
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

test('DOM order: flat chain list renders deterministic server order across permuted re-reads and omits retired dual-view/date controls', async () => {
  const dom = installDom();
  const rows = [
    { taskId: 'task-b', createdAt: TIE_AT, endedAt: TIE_AT },
    { taskId: 'task-c', createdAt: TIE_AT, endedAt: TIE_AT },
    { taskId: 'task-a', createdAt: TIE_AT, endedAt: TIE_AT },
    { taskId: 'task-older', createdAt: OLDER_AT, endedAt: OLDER_AT },
  ];
  let current = bodyFor(rows);
  let container = null;
  let store = null;
  let react = null;
  try {
    const apiModule = await import('../src/client/api.js');
    store = apiModule.createStore({
      api: {
        async getStatus() { return { ok: true }; },
        async getSettings() { return { ok: true, settings: SETTINGS }; },
        async getNativeProviders() { return { ok: true, providers: [] }; },
        async listTasks() { return current; },
        async getTask(id) { return { ok: true, task: current.tasks.find((t) => t.taskId === id) }; },
        async cancelTask(id) { return { ok: true, task: { taskId: id, state: 'cancelled' } }; },
        async listIsolationSlots() { return { ok: true, repositories: [] }; },
      },
      saveDebounceMs: 5,
    });
    const loaded = await loadClient();
    react = loaded.react;
    const { reactDomClient, client } = loaded;
    await store.init();
    const root = globalThis.document.getElementById('root');
    container = reactDomClient.createRoot(root);
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const flush = async () => {
      await react.act(async () => {
        for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 4));
      });
    };
    await react.act(async () => { container.render(react.createElement(client.DelegateConfigPage, { store })); });
    await flush();
    const tab = [...root.querySelectorAll('[role="tablist"] button')].find((b) => (b.textContent ?? '').includes('任务记录'));
    await react.act(async () => { tab.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true })); });
    await flush();

    const list = root.querySelector('[data-dshdg-task-list]');
    assert.ok(list !== null, 'flat task list card is rendered');
    assert.equal(root.querySelector('[data-dshdg-records-table]'), null, 'retired recent-table view is gone');
    assert.equal(root.querySelector('input[type="date"]'), null, 'retired date-range inputs are gone');

    const ids = () => [...list.querySelectorAll('[data-dshdg-chain-card]')].map((el) => el.dataset.dshdgChainCard);
    const firstOrder = ids();
    assert.deepEqual(firstOrder, ['task-c', 'task-b', 'task-a', 'task-older']);

    // Permuted input order yields the exact same deterministic DOM order after refresh.
    current = bodyFor([rows[3], rows[1], rows[2], rows[0]]);
    await react.act(async () => { await store.refreshTasks('manual'); });
    await flush();
    assert.deepEqual(ids(), firstOrder, 're-read with permuted API array keeps deterministic DOM order');
  } finally {
    if (container && react) await react.act(async () => { container.unmount(); });
    store?.dispose?.();
    dom.restore();
  }
});
