// Real React + JSDOM tests for S4 flat chain list DOM:
//  - Renders continuation chains, multi-round expansion (>3 rounds), read-only legacy plan badge,
//    repo filter dropdown, inline detail open/close with focus, and omits retired plan-creation
//    and display-archive controls.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { JSDOM } from 'jsdom';

import { groupContinuationChains } from '../src/jobs/task-tree.js';
import { tasksBody } from './helpers/tree-fixtures.js';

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

test('DOM S4: flat chain list renders multi-round chains, read-only legacy plan badges, inline detail, and repo filter without retired plan/archive UI', async () => {
  const dom = installDom();
  const body = tasksBody();
  try {
    const apiModule = await import('../src/client/api.js');
    const store = apiModule.createStore({
      api: {
        async getStatus() { return { ok: true }; },
        async getSettings() { return { ok: true, settings: SETTINGS }; },
        async getNativeProviders() { return { ok: true, providers: [] }; },
        async listTasks() { return body; },
        async getTask(taskId) { return { ok: true, task: body.tasks.find((t) => t.taskId === taskId) }; },
        async cancelTask(taskId) { return { ok: true, task: { taskId, state: 'cancelled' } }; },
        async listIsolationSlots() { return { ok: true, repositories: [] }; },
      },
      saveDebounceMs: 5,
    });
    const { react, reactDomClient, client } = await loadClient();
    await store.init();
    const root = globalThis.document.getElementById('root');
    const container = reactDomClient.createRoot(root);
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

    // Renders all 4 chains & 3 rounds of task-ui-1
    assert.equal(root.querySelectorAll('[data-dshdg-chain-card]').length, 4);
    const uiChain = root.querySelector('[data-dshdg-chain="task-ui-1"]');
    assert.ok(uiChain !== null);
    assert.equal(uiChain.querySelectorAll('[data-dshdg-round]').length, 3);
    assert.ok(root.textContent.includes('历史计划（只读）：历史防抖目标'), 'read-only legacy plan badge rendered');

    // Retired plan-create form and display-archive buttons are absent
    assert.equal(root.textContent.includes('新建规划'), false);
    assert.equal(root.textContent.includes('归档到展示'), false);

    // Clicking round detail opens inline detail and moves focus to it
    const detailBtn = root.querySelector('[data-dshdg-round-detail="task-ui-3"]');
    assert.ok(detailBtn !== null);
    await react.act(async () => { detailBtn.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true })); });
    await flush();
    const detail = root.querySelector('[data-dshdg-task-detail]');
    assert.ok(detail !== null);
    assert.equal(globalThis.document.activeElement, detail);

    // Repository filter dropdown narrows visible chains
    const select = root.querySelector('select[aria-label="按仓库筛选"]');
    assert.ok(select !== null);
    const portalOpt = [...select.options].find((o) => o.textContent.includes('portal'));
    assert.ok(portalOpt !== undefined);
    await react.act(async () => {
      select.value = portalOpt.value;
      select.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
    });
    await flush();
    assert.equal(root.querySelectorAll('[data-dshdg-chain-card]').length, 2);

    await react.act(async () => { container.unmount(); });
    store.dispose();
  } finally {
    dom.restore();
  }
});

test('DOM S4: chains with more than 3 rounds collapse older rounds behind 显示全部 N 轮 toggle', async () => {
  const dom = installDom();
  const base = 1_763_300_000_000;
  const tasks = [
    { taskId: 'r1', title: '第1轮', state: 'awaiting-host-review', createdAt: base, endedAt: base + 10 },
    { taskId: 'r2', title: '第2轮', continueFromTaskId: 'r1', state: 'awaiting-host-review', createdAt: base + 100, endedAt: base + 110 },
    { taskId: 'r3', title: '第3轮', continueFromTaskId: 'r2', state: 'awaiting-host-review', createdAt: base + 200, endedAt: base + 210 },
    { taskId: 'r4', title: '第4轮', continueFromTaskId: 'r3', state: 'awaiting-host-review', createdAt: base + 300, endedAt: base + 310 },
  ];
  const chains = groupContinuationChains(tasks);
  try {
    const apiModule = await import('../src/client/api.js');
    const store = apiModule.createStore({
      api: {
        async getStatus() { return { ok: true }; },
        async getSettings() { return { ok: true, settings: SETTINGS }; },
        async getNativeProviders() { return { ok: true, providers: [] }; },
        async listTasks() { return { ok: true, tasks, chains, cleanupAvailable: false }; },
        async getTask(id) { return { ok: true, task: tasks.find((t) => t.taskId === id) }; },
        async cancelTask(id) { return { ok: true, task: { taskId: id, state: 'cancelled' } }; },
        async listIsolationSlots() { return { ok: true, repositories: [] }; },
      },
      saveDebounceMs: 5,
    });
    const { react, reactDomClient, client } = await loadClient();
    await store.init();
    const root = globalThis.document.getElementById('root');
    const container = reactDomClient.createRoot(root);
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

    assert.equal(root.querySelectorAll('[data-dshdg-round]').length, 3, 'shows latest 3 rounds initially');
    const moreBtn = root.querySelector('[data-dshdg-chain-more="r1"]');
    assert.ok(moreBtn !== null);
    assert.match(moreBtn.textContent, /显示全部 4 轮/u);
    await react.act(async () => { moreBtn.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true })); });
    await flush();
    assert.equal(root.querySelectorAll('[data-dshdg-round]').length, 4, 'expands to all 4 rounds');

    await react.act(async () => { container.unmount(); });
    store.dispose();
  } finally {
    dom.restore();
  }
});
