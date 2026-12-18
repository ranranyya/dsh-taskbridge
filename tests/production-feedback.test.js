// Production composition for TaskBridge 2.0:
// - `apply` mounts the durable DecisionStore and retires the legacy per-call
//   PermissionBridge factory (no `permissionBridge` is created or wired).
// - `HistoryStore` continues to read/preserve historical read-only permission
//   evidence alongside 2.0 `nativeReview`, `decisions`, and `scopeEvaluation`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import * as entry from '../src/index.js';
import { HistoryStore } from '../src/jobs/history.js';
import { makeTempDir, validSettings } from './helpers/fakes.js';

async function mountPlugin() {
  const directory = await makeTempDir();
  const settingsDir = join(directory, 'dsh-delegate');
  await mkdir(settingsDir, { recursive: true, mode: 0o700 });
  await writeFile(join(settingsDir, 'settings.json'), JSON.stringify(validSettings()), 'utf8');

  const routes = new Map();
  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    reflect: { provide: () => () => {} },
    events: { dispatch: () => [] },
    effect(effect) {
      if (typeof effect === 'function' && effect.constructor?.name !== 'GeneratorFunction') {
        const dispose = effect();
        return typeof dispose === 'function' ? dispose : () => {};
      }
      const iterator = effect.call(ctx);
      const first = iterator.next();
      return typeof first.value === 'function' ? first.value : () => {};
    },
    waterfall: () => Promise.resolve([]),
    get(name) {
      if (name === 'credentials') return null;
      if (name === 'agentPresets') return null;
      return null;
    },
    provide() {},
    agents: { create: async () => ({}) },
    sessions: {},
    tools: {},
    webServer: { host: '127.0.0.1', port: 3210, register: () => () => {} },
    connection: {
      fetch: {
        register(route) {
          if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`);
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      },
    },
  };
  const { LlmRuntime } = await import('@deepseek-ai/dsh-llm');
  ctx.llm = new LlmRuntime(ctx);

  const previousHome = process.env.DSH_HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.DSH_HOME = directory;
  process.env.CODEX_HOME = join(directory, 'codex-home');
  let published = null;
  ctx.provide = (_name, value) => { published = value; };
  try {
    await entry.apply(ctx, { dataDir: directory });
  } finally {
    process.env.DSH_HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
  return { published, directory, routes };
}

test('the PRODUCTION entry wires DecisionStore and retires permissionBridge', async () => {
  const { published } = await mountPlugin();
  try {
    assert.equal(published.deps.permissionBridge, null, 'legacy permissionBridge factory must be retired');
    assert.ok(published.decisions !== null && typeof published.decisions?.listForConnection === 'function', 'DecisionStore is mounted');
    assert.equal(published.engine.decisions, published.decisions, 'engine receives durable DecisionStore');
  } finally {
    published.decisions?.dispose?.();
    await published.history.dispose().catch(() => {});
    await published.sessionStore.dispose().catch(() => {});
    await published.engine.dispose().catch(() => {});
  }
});

test('HistoryStore preserves historical read-only permission evidence and 2.0 nativeReview + decisions across reload', async () => {
  const dir = await makeTempDir();
  const store = new HistoryStore(dir);
  try {
    await store.save({
      taskId: 'task-compat-1',
      state: 'awaiting-host-review',
      phase: 'complete',
      permission: {
        bridged: false,
        waiting: false,
        pending: null,
        evidence: [{
          requestId: 'permission-legacy-1',
          toolName: 'bash',
          callId: 'call-1',
          outcome: 'rejected',
          decidedBy: 'host',
          rejectionFeedback: { delivered: true, reason: 'delivered', text: 'narrow it' },
        }],
        pausedExecutionMs: 0,
      },
      execution: {
        outcome: 'completed',
        nativeReview: {
          mode: 'danger-full-access',
          preset: 'auto',
          approvalPolicy: 'never',
          autoReview: true,
          autoReviewDenied: 1,
          autoReviewFailed: 0,
          ptcBlockedCount: 0,
          drifted: false,
          reusable: true,
        },
      },
      decisions: {
        blocked: false,
        corrupted: false,
        openCount: 0,
        unknownCount: 0,
        totalCount: 1,
      },
      scopeEvaluation: {
        mode: 'declared',
        checked: true,
        passed: true,
        blocking: false,
        status: 'passed',
        revision: 1,
        violations: [],
        manualReviewReasons: [],
        ambiguousDirtyPaths: [],
      },
    });
    const reloaded = (await store.load()).find((row) => row.taskId === 'task-compat-1');
    assert.ok(reloaded, 'saved task reloads');
    const legacyFb = reloaded.permission?.evidence?.[0]?.rejectionFeedback;
    assert.equal(legacyFb?.delivered, true);
    assert.equal(legacyFb?.reason, 'delivered');
    assert.match(JSON.stringify(legacyFb), /narrow it/u);
    assert.equal(reloaded.execution?.nativeReview?.preset, 'auto');
    assert.equal(reloaded.execution?.nativeReview?.autoReviewDenied, 1);
    assert.equal(reloaded.decisions?.totalCount, 1);
    assert.equal(reloaded.scopeEvaluation?.status, 'passed');
  } finally {
    await store.dispose();
  }
});
