// TaskBridge 2.0.0-test17 WP06 verification:
//  - A27: P2-02 lightweight phase timing & rework diagnostics (fixed clock, no double-count)
//  - A17: Isolated data copy upgrade/downgrade drill (`test16 -> test17 -> test16 -> test17`),
//         concurrent revision conflict, revocation persistence, legacy record conservatism
//  - UI / DOM: EffectiveSummary reviewPolicy, ProjectSettingsCard trusted full-access gate
//         + risk confirmation + restore-global revocation, 5-state TaskVerification,
//         TaskDetail stopUnconfirmed / policyFailure / timing display.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { JSDOM } from 'jsdom';

import {
  mergeTimeIntervals,
  summarizeChainTiming,
  summarizeTaskTiming,
} from '../src/jobs/timing-diagnostics.js';
import { RuntimePolicyStore, RUNTIME_POLICY_CODES } from '../src/config/runtime-policy.js';
import { SettingsService, publicSettings, resolveEffectiveConfig } from '../src/config/settings.js';
import { deriveVerificationConclusion, VERIFICATION_CONCLUSIONS } from '../src/jobs/verification-observation.js';
import {
  createStore,
  draftFromSettings,
  previewEffective,
  REVIEW_POLICY_LABELS,
} from '../src/client/api.js';
import { validSettings } from './helpers/fakes.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

async function loadBuiltClient(doc) {
  const react = await import('react');
  const jsxRuntime = await import('react/jsx-runtime');
  const reactDomClient = await import('react-dom/client');
  const bundle = await readFile(join(ROOT, 'lib', 'client.js'), 'utf8');
  const registrations = [];
  const window = {
    __ModuleLoader__: {
      load(registration) { registrations.push(registration); },
    },
  };
  const sandbox = {
    window,
    document: doc,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    Date,
    Math,
    JSON,
    URLSearchParams,
  };
  sandbox.globalThis = sandbox;
  runInContext(bundle, createContext(sandbox));
  const require = (specifier) => {
    if (specifier === 'react') return react;
    if (specifier === 'react/jsx-runtime') return jsxRuntime;
    throw new Error(`Unexpected module request ${specifier}`);
  };
  return { react, reactDomClient, client: registrations[0].factory(require) };
}

test('A27: P2-02 timing diagnostics accurately separate wall-clock, nested native review, rework, overlaps, blocked attempts and missing timestamps', () => {
  // Base fixed clock (ms)
  const T0 = 1_800_000_000_000;

  // Interval union helper sanity check
  const union = mergeTimeIntervals([[T0, T0 + 10_000], [T0 + 4_000, T0 + 16_000]]);
  assert.equal(union.totalMs, 16_000);
  assert.equal(union.hasOverlap, true);
  assert.equal(union.overlapMs, 6_000);

  // Chain with:
  //  - Attempt 1: blocked before start (admission refused, no Worker execution)
  //  - Round 1: started T0+1000 -> ended T0+61000 (60s execution, with 15s nested Auto Review), host reviewed at T0+91000 (30s host wait) -> changes-requested
  //  - Round 2 (rework, overlapping 5s with Round 1's end window to test overlap warning!): started T0+56000 -> ended T0+86000 (30s, 5s overlap -> union exec = 85s!), host accepted at T0+106000
  const tasks = [
    {
      taskId: 't-blocked',
      state: 'failed',
      phase: 'workspace',
      createdAt: T0,
      endedAt: T0 + 200,
    },
    {
      taskId: 't-r1',
      state: 'awaiting-host-review',
      createdAt: T0 + 500,
      startedAt: T0 + 1_000,
      endedAt: T0 + 61_000,
      reviewPolicy: 'auto',
      execution: {
        nativeReview: { autoReview: true, durationMs: 15_000 },
        usage: { inputTokens: 1000, outputTokens: 200 },
      },
      hostAcceptance: { state: 'changes-requested', accepted: false, acceptedAt: T0 + 91_000 },
    },
    {
      taskId: 't-r2',
      continueFromTaskId: 't-r1',
      state: 'awaiting-host-review',
      createdAt: T0 + 55_000,
      startedAt: T0 + 56_000,
      endedAt: T0 + 86_000,
      reviewPolicy: 'auto',
      execution: {
        nativeReview: { autoReview: true, durationMs: 8_000 },
        usage: { inputTokens: 500, outputTokens: 150 },
      },
      hostAcceptance: { state: 'accepted', accepted: true, acceptedAt: T0 + 106_000 },
    },
  ];

  const summary = summarizeChainTiming(tasks, { blockedSubmissions: 1 });
  assert.equal(summary.counts.submissions, 4, '3 tasks + 1 pre-submit blocked attempt');
  assert.equal(summary.counts.actualStarts, 2, 'only rounds 1 and 2 actually started');
  assert.equal(summary.counts.blockedBeforeStart, 2, 't-blocked + 1 extra blocked');
  assert.equal(summary.counts.reworkRounds, 1);
  assert.equal(summary.wallClock.totalWallClockMs, 105_000, 'earliest start T0+1000 to latest close T0+106000');
  assert.equal(summary.phases.workerExecutionMs, 85_000, 'union of [1s,61s] and [56s,86s] = 85s (not 90s)');
  assert.equal(summary.overlapWarning, true);
  assert.equal(summary.overlapMs, 5_000);
  assert.equal(summary.phases.nativeReviewMs, 23_000, 'nested sub-item inside execution');
  assert.equal(summary.phases.nativeReviewNestedInExecution, true);
  assert.equal(summary.phases.reworkExecutionMs, 30_000);
  assert.equal(summary.phases.awaitingHostReviewSeparateFromExecution, true);
  assert.equal(summary.usage.executionUsage.length, 2);
  assert.equal(summary.usage.costEstimated, false, 'never estimates dollar cost without pricing');

  // Missing timestamps must yield null (unknown), never fabricated 0
  const incomplete = summarizeTaskTiming({
    taskId: 't-legacy',
    state: 'awaiting-host-review',
    reviewPolicy: 'auto',
  });
  assert.equal(incomplete.workerExecutionMs, null);
  assert.equal(incomplete.nativeReviewMs, null);
  assert.equal(incomplete.awaitingHostReviewMs, null);
  assert.equal(incomplete.totalWallClockMs, null);
  assert.ok(incomplete.missingFields.includes('startedAt'));
  assert.ok(incomplete.missingFields.includes('endedAt'));
  assert.ok(incomplete.missingFields.includes('nativeReviewDuration'));
  assert.ok(incomplete.missingFields.includes('hostReviewClosedAt'));
});

test('A17: upgrade/downgrade drill preserves legacy restrictions, handles concurrent revision conflicts, and never resurrects revoked grants', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'tb-test17-a17-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const repoA = join(dir, 'repo-a');
  const repoRestricted = join(dir, 'repo-restricted');
  const dataDir = join(dir, 'data');
  await import('node:fs/promises').then(async ({ mkdir }) => {
    await mkdir(repoA, { recursive: true });
    await mkdir(repoRestricted, { recursive: true });
    await mkdir(dataDir, { recursive: true });
  });
  initGitRepo(repoA);
  initGitRepo(repoRestricted);

  // 1. Seed a test16-style settings.json with legacy workspace-write project override
  const service1 = new SettingsService(dataDir);
  const seed = validSettings({
    delegationEnabled: true,
    worker: { isolation: 'isolated' },
    projectOverrides: {
      [repoRestricted]: {
        isolation: 'shared',
        sandboxMode: 'workspace-write',
        setupCommand: 'npm ci',
      },
    },
  });
  await service1.replaceConfiguration(seed);

  // 2. Reading RuntimePolicyStore before any grant does NOT create runtime-policy.json on disk
  const policyStore1 = new RuntimePolicyStore(dataDir);
  const initialSnap = await policyStore1.snapshot();
  assert.equal(initialSnap.projects.length, 0);
  await assert.rejects(() => readFile(join(dataDir, 'runtime-policy.json'), 'utf8'), { code: 'ENOENT' });

  // 3. Grant trusted full-access to repoA -> persists runtime-policy.json with revision 1
  const granted = await policyStore1.grantProject(repoA);
  assert.equal(granted.revision, 1);
  assert.equal(granted.grant.status, 'granted');

  // 4. Concurrent stale revision write is rejected with RUNTIME_POLICY_REVISION_CONFLICT without clobbering
  await assert.rejects(
    () => policyStore1.grantProject(repoA, { expectedRevision: 0 }),
    (err) => err?.code === RUNTIME_POLICY_CODES.revisionConflict,
  );

  // 5. Revoke repoA -> persisted as revoked (revision 2)
  const revoked = await policyStore1.revokeProject(repoA, { expectedRevision: 1, reason: 'operator-revoked' });
  assert.equal(revoked.revokedCount, 1);
  assert.equal(revoked.revision, 2);

  // 6. Simulate downgrade to test16 (ignores runtime-policy.json, modifies settings.json normally) then re-upgrade to test17:
  const service2 = new SettingsService(dataDir);
  const currentSettings = structuredClone(await service2.read());
  currentSettings.worker.maxParallelism = 2;
  await service2.replaceConfiguration(currentSettings);

  // Re-upgrade to test17: legacy workspace-write ceiling preserved AND revoked grant stays revoked!
  const reloadedSettings = await new SettingsService(dataDir).read();
  assert.equal(reloadedSettings.projectOverrides[repoRestricted].sandboxMode, 'workspace-write');
  assert.equal(reloadedSettings.worker.maxParallelism, 2);

  const policyStore2 = new RuntimePolicyStore(dataDir);
  const checkAfterReupgrade = await policyStore2.inspectProjectGrant(repoA);
  assert.equal(checkAfterReupgrade.trusted, false);
  assert.equal(checkAfterReupgrade.status, 'revoked');

  // 7. Legacy history row missing verification/nativeStopped stays conservative
  const legacyConclusion = deriveVerificationConclusion({ taskId: 'legacy-1', state: 'awaiting-host-review' });
  assert.equal(legacyConclusion.code, VERIFICATION_CONCLUSIONS.unverified);
});

test('WP06 UI DOM: renders reviewPolicy, trusted full-access grant/revoke + restore-global revocation, 5-state verificationConclusion and task diagnostics', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'tb-test17-ui-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repoA = join(dir, 'ProjectAlpha');
  const dataDir = join(dir, 'data');
  await import('node:fs/promises').then(async ({ mkdir }) => {
    await mkdir(repoA, { recursive: true });
    await mkdir(dataDir, { recursive: true });
  });
  initGitRepo(repoA);

  const service = new SettingsService(dataDir);
  await service.replaceConfiguration(validSettings({
    delegationEnabled: true,
    worker: { isolation: 'isolated' },
    projectOverrides: {
      [repoA]: { isolation: 'shared', setupCommand: 'npm ci' },
    },
  }));
  const policyStore = new RuntimePolicyStore(dataDir);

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

  let gateOpen = false;
  const revokedReasons = [];
  const sampleTask = {
    taskId: 'task-diag-1',
    title: '诊断展示验证',
    sourcePath: repoA,
    workspacePath: repoA,
    executionWorkspacePath: repoA,
    isolation: 'isolated',
    state: 'failed',
    reviewPolicy: 'auto',
    nativeStopped: false,
    stopUnconfirmed: true,
    recovery: { recoveryAction: 'wait_or_inspect_native_stop', reason: 'subagent-active' },
    policyFailure: { category: 'AUTO_REVIEW_FAILED', reason: 'reviewer-timeout', toolName: 'read', toolExecuted: false },
    verificationConclusion: {
      code: 'partial_with_host_exception',
      label: '部分验证通过，宿主确认例外',
      rawExitCode: 1,
      exceptionReason: 'known-flaky-lint',
    },
    createdAt: 1_800_000_000_000,
    startedAt: 1_800_000_001_000,
    endedAt: 1_800_000_031_000,
    execution: {
      nativeReview: { autoReview: true, durationMs: 5_000, autoReviewFailed: 8 },
      verification: { status: 'failed', checks: [{ command: 'npm test', status: 'failed' }] },
    },
  };

  const api = {
    async getStatus() {
      return {
        ok: true,
        delegation: { mode: 'switch', authorized: true },
        runtime: { autoReviewStatus: 'configurable', trustedFullAccessGateOpen: gateOpen },
      };
    },
    async getSettings() { return { ok: true, settings: publicSettings(await service.read()) }; },
    async getNativeProviders() { return { ok: true, providers: [] }; },
    async getCatalog(query = {}) {
      const s = await service.read();
      return { ok: true, providers: [], effective: resolveEffectiveConfig(s, { projectPath: query.projectPath ?? null }) };
    },
    async listTasks() { return { ok: true, tasks: [sampleTask] }; },
    async getTask() { return { ok: true, task: sampleTask }; },
    async putSettings(doc) { return { ok: true, settings: publicSettings(await service.replaceConfiguration(doc)) }; },
    async getRuntimePolicy() {
      const snap = await policyStore.snapshot();
      return { ok: true, available: true, trustedFullAccessGateOpen: gateOpen, ...snap };
    },
    async grantRuntimePolicy(sourcePath, opts) {
      return await policyStore.grantProject(sourcePath, { expectedRevision: opts.expectedRevision });
    },
    async revokeRuntimePolicy(sourcePath, opts) {
      revokedReasons.push(opts.reason);
      return await policyStore.revokeProject(sourcePath, { expectedRevision: opts.expectedRevision, reason: opts.reason });
    },
  };

  const store = createStore({ api, saveDebounceMs: 0 });
  const rootEl = dom.window.document.getElementById('root');
  const root = reactDomClient.createRoot(rootEl);

  const click = async (el) => {
    await react.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await react.act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  };
  const changeSelect = async (el, value) => {
    await react.act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    await react.act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  };

  try {
    await react.act(async () => { root.render(react.createElement(client.DelegateConfigPage, { store })); });
    await react.act(async () => { await new Promise((r) => setTimeout(r, 40)); });

    // EffectiveSummary shows real reviewPolicy (isolated global default is full)
    assert.match(rootEl.querySelector('[data-dshdg-effective-review-policy]').textContent, /完全权限/u);

    // Expand ProjectSettingsCard while gate is closed -> gated notice shown, no grant button
    await click(rootEl.querySelector('[data-dshdg-project-settings-toggle]'));
    const selectEl = rootEl.querySelector('#dshdg-project-select');
    const optA = [...selectEl.querySelectorAll('option')].find((o) => o.textContent.includes('ProjectAlpha'));
    await changeSelect(selectEl, optA.value);
    assert.ok(rootEl.querySelector('[data-dshdg-project-full-access-gated]') !== null);
    assert.equal(rootEl.querySelector('[data-dshdg-project-full-access-open]'), null);

    // Open gate and reload runtime policy -> can open risk confirmation and grant
    gateOpen = true;
    await react.act(async () => { await store.loadRuntimePolicy(); });
    await click(rootEl.querySelector('[data-dshdg-project-full-access-open]'));
    const riskBox = rootEl.querySelector('[data-dshdg-project-full-access-confirm]');
    assert.ok(riskBox !== null);
    assert.match(riskBox.textContent, /并非操作系统级沙箱/u);
    await click(rootEl.querySelector('[data-dshdg-project-full-access-submit]'));
    for (let i = 0; i < 30 && rootEl.querySelector('[data-dshdg-project-full-access-revoke]') === null; i += 1) {
      await react.act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    }
    assert.ok(rootEl.querySelector('[data-dshdg-project-full-access-revoke]') !== null);

    // Preview now truthfully shows full policy label for granted shared project
    const draft = draftFromSettings(publicSettings(await service.read()));
    const prev = previewEffective(draft, repoA, store.getSnapshot().runtimePolicy);
    assert.equal(prev.worker.reviewPolicy, 'full');
    assert.equal(REVIEW_POLICY_LABELS[prev.worker.reviewPolicy], '完全权限（无自动审查）');

    // Restore global settings revokes trusted grant too!
    await click(rootEl.querySelector('[data-dshdg-project-restore]'));
    assert.match(rootEl.querySelector('[data-dshdg-project-restore-confirm]').textContent, /同步撤销并恢复为 DSH 自动审查/u);
    await click(rootEl.querySelector('[data-dshdg-project-restore-submit]'));
    assert.ok(revokedReasons.includes('restore-global'));

    // Switch to Tasks tab and open task detail -> verify 5-state verificationConclusion, stopUnconfirmed, policyFailure, timing
    await click(rootEl.querySelector('#dshdg-tab-tasks'));
    await react.act(async () => { await store.openTask('task-diag-1'); });
    assert.match(rootEl.querySelector('[data-dshdg-host-verification]').textContent, /部分验证通过，宿主确认例外/u);
    assert.match(rootEl.querySelector('[data-dshdg-verification-exception]').textContent, /known-flaky-lint/u);
    assert.match(rootEl.querySelector('[data-dshdg-task-stop-recovery]').textContent, /停止未确认/u);
    assert.match(rootEl.querySelector('[data-dshdg-task-stop-recovery]').textContent, /wait_or_inspect_native_stop/u);
    assert.match(rootEl.querySelector('[data-dshdg-policy-failure]').textContent, /AUTO_REVIEW_FAILED/u);
    assert.match(rootEl.querySelector('[data-dshdg-native-review-summary]').textContent, /复核失败 8 次/u);
    assert.match(rootEl.querySelector('[data-dshdg-task-timing]').textContent, /Worker 执行 30 秒/u);
    assert.match(rootEl.querySelector('[data-dshdg-task-timing]').textContent, /原生审核（执行内子项） 5 秒/u);
  } finally {
    await react.act(async () => { root.unmount(); });
    store.dispose();
  }
});

test('R07 production path: real engine stopConfirmedAt, observed vs absent nativeReview duration, rework chain, cross-project isolation, and UI chain timing render', async (t) => {
  const { createRealEngineHarness } = await import('./helpers/placement-engine.js');
  const { HistoryStore } = await import('../src/jobs/history.js');
  const { groupContinuationChains } = await import('../src/jobs/task-tree.js');
  const { armDelegatedPolicyGuard, configureDelegatedSession, AUTO_PRESET } = await import('../src/runtime/sandbox.js');

  // 1. Verify sandbox guard records real reviewDurationMs ONLY when observed (and leaves absent as undefined -> null "未知").
  {
    const listeners = new Map();
    const bus = {
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
        return () => {};
      },
    };
    let preset = AUTO_PRESET;
    const mockRoot = join(tmpdir(), 'r07-mock-ws');
    const session = { id: 'sess-r07-guard', header: { cwd: mockRoot }, append() {} };
    const agent = { id: 'sess-r07-guard', session, ctx: bus };
    const services = {
      sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: mockRoot }) },
      approval: { effectivePolicy: () => 'never', setApprovalPolicy() {}, overrideOf: () => 'never' },
      permissionPresets: {
        catalog: () => ({ options: [{ value: AUTO_PRESET }] }),
        set(_s, p) { preset = p; },
        current: () => preset,
      },
    };
    const configured = configureDelegatedSession(agent, services, { sandboxMode: 'danger-full-access', reviewPolicy: 'auto', workspaceRoot: mockRoot });
    const guardWithTiming = armDelegatedPolicyGuard({ ctx: bus, agent, session, services, configured });
    const preExec = listeners.get('tools/pre-execute')[0];
    await preExec({ agent, name: 'bash' }, async () => ({ kind: 'allow', reviewDurationMs: 1250 }));
    await preExec({ agent, name: 'bash' }, async () => ({ kind: 'allow', info: { reviewDurationMs: 750 } }));
    const snap1 = guardWithTiming.dispose();
    assert.equal(snap1.durationMs, 2000, 'R07: real reviewDurationMs events accumulate accurately');

    const listeners2 = new Map();
    const bus2 = { on(ev, fn) { if (!listeners2.has(ev)) listeners2.set(ev, []); listeners2.get(ev).push(fn); return () => {}; } };
    const agent2 = { id: 'sess-r07-notiming', session: { id: 'sess-r07-notiming', append() {} }, ctx: bus2 };
    const guardNoTiming = armDelegatedPolicyGuard({ ctx: bus2, agent: agent2, session: agent2.session, services, configured });
    await listeners2.get('tools/pre-execute')[0]({ agent: agent2, name: 'bash' }, async () => ({ kind: 'deny', info: { code: 'AUTO_REVIEW_DENIED' } }));
    const snap2 = guardNoTiming.dispose();
    assert.equal(snap2.autoReviewDenied, 1);
    assert.equal(snap2.durationMs, undefined, 'R07: absent review timing must stay undefined (never estimated from counts or fabricated as 0)');
  }

  // 2. Real engine production path: Round 1 (with delayed stop confirmation) -> changes-requested -> Round 2 continuation -> accepted
  let releaseRound1Stop = null;
  const round1StopGate = new Promise((r) => { releaseRound1Stop = r; });
  const h = await createRealEngineHarness({
    onFollowup: async () => 'r07-delivery',
  });
  // Exercise auto-review missing-duration diagnostic by running this test under auto policy.
  h.engine.deps.trustedFullAccessEnabled = false;
  const otherRepo = await realpath(await mkdtemp(join(tmpdir(), 'tb-test17-r07-other-')));
  t.after(async () => {
    releaseRound1Stop?.();
    await h.close();
    await rm(otherRepo, { recursive: true, force: true });
  });
  initGitRepo(otherRepo);

  // Delay Round 1's agent settlement slightly so stopConfirmedAt > endedAt and is immutable across reconcile replays.
  let resolveIdx = 0;
  const origResolve = h.sessionController.resolveAgent.bind(h.sessionController);
  h.sessionController.resolveAgent = async (sid) => {
    const found = await origResolve(sid);
    resolveIdx += 1;
    if (resolveIdx === 1) {
      const agent = found.agent;
      let followupCount = 0;
      let delayedOnce = false;
      const origFollowup = agent.followup.bind(agent);
      const origWhenIdle = agent.whenIdle.bind(agent);
      agent.followup = (...args) => {
        followupCount += 1;
        return origFollowup(...args);
      };
      agent.whenIdle = async () => {
        await origWhenIdle();
        if (followupCount >= 2 && !delayedOnce) {
          delayedOnce = true;
          agent.status = 'running';
          agent.idle = false;
          setTimeout(() => {
            agent.status = 'idle';
            agent.idle = true;
            releaseRound1Stop?.();
          }, 45);
          return;
        }
        if (agent.status === 'running') {
          await round1StopGate;
        }
      };
    }
    return found;
  };

  // Round 1
  const r1 = await h.engine.start({ workspacePath: h.repoPath, title: 'Shared Title Feature', prompt: 'round 1' });
  const v1 = await h.waitForSettled(r1.taskId);
  assert.equal(v1.state, 'awaiting-host-review', `R07 r1 failed unexpectedly: ${JSON.stringify(v1.error)}`);
  assert.equal(typeof v1.stopConfirmedAt, 'number', 'R07: real stopConfirmedAt recorded from R01 stop proof');
  const firstStopAt = v1.stopConfirmedAt;
  // Repeated reconcile must NEVER reset stopConfirmedAt!
  await new Promise((r) => setTimeout(r, 20));
  const rec = await h.engine.reconcileTaskStop(r1.taskId);
  assert.equal(rec.stopConfirmedAt, firstStopAt, 'R07: repeated reconcile must not reset stopConfirmedAt');

  // Request changes -> Round 2 continuation
  await h.engine.recordHostReview({ taskId: r1.taskId, connectionId: 'local-mcp', decision: 'changes-requested', note: 'fix edge case' });
  const r2 = await h.engine.start({ workspacePath: h.repoPath, title: 'Shared Title Feature', prompt: 'round 2', continueFromTaskId: r1.taskId });
  await h.waitForSettled(r2.taskId);
  await h.engine.recordHostReview({ taskId: r2.taskId, connectionId: 'local-mcp', decision: 'accepted', note: 'looks good' });

  // Unrelated project with the EXACT SAME TITLE -> must NEVER merge into repoA's chain!
  const otherTask = await h.engine.start({ workspacePath: otherRepo, title: 'Shared Title Feature', prompt: 'other repo work' });
  await h.waitForSettled(otherTask.taskId);

  // Reload from fresh HistoryStore on disk
  const diskRows = await new HistoryStore(h.dataDir).load();
  const restored = diskRows.map((row) => h.engine.historyViewOf(row));
  const row1 = restored.find((r) => r.taskId === r1.taskId);
  assert.equal(row1.stopConfirmedAt, firstStopAt, 'R07: stopConfirmedAt survives HistoryStore reload verbatim');
  const t1Summary = summarizeTaskTiming(row1);
  assert.equal(t1Summary.stopConfirmedAt, firstStopAt);
  assert.equal(t1Summary.nativeReviewMs, null, 'R07: absent native review timing reads back as null (unknown)');
  assert.ok(t1Summary.missingFields.includes('nativeReviewDuration'));

  // Build task chains -> verify repoA chain has exactly 2 rounds (r1, r2), NOT otherTask from otherRepo!
  const chains = groupContinuationChains(restored);
  const mainChain = chains.find((c) => Array.isArray(c?.taskIds) && c.taskIds.includes(r1.taskId));
  assert.ok(mainChain, 'R07: main chain exists in task chains');
  assert.deepEqual(mainChain.taskIds, [r1.taskId, r2.taskId], 'R07: same-title task in another project must NOT merge into this chain');
  const chainSummary = summarizeChainTiming(mainChain.rounds);
  assert.equal(chainSummary.counts.submissions, 2);
  assert.equal(chainSummary.counts.actualStarts, 2);
  assert.equal(chainSummary.counts.reworkRounds, 1);

  // Render in JSDOM using built lib/client.js -> verify chain-level timing summary renders in Task Center!
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:41567/',
    pretendToBeVisual: true,
  });
  const domKeys = ['window', 'document', 'navigator', 'MouseEvent', 'Event', 'Node', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'IS_REACT_ACT_ENVIRONMENT'];
  const prevDesc = new Map(domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, {
      value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : dom.window[key],
      configurable: true,
      writable: true,
    });
  }
  t.after(() => {
    for (const key of domKeys) {
      const desc = prevDesc.get(key);
      if (desc === undefined) delete globalThis[key];
      else Object.defineProperty(globalThis, key, desc);
    }
    dom.window.close();
  });
  const { react, reactDomClient, client } = await loadBuiltClient(dom.window.document);
  const api = {
    async getStatus() {
      return {
        ok: true,
        delegation: { mode: 'switch', authorized: true },
        runtime: { autoReviewStatus: 'configurable', trustedFullAccessGateOpen: false },
      };
    },
    async getSettings() { return { ok: true, settings: publicSettings(await h.settings.read()) }; },
    async getNativeProviders() { return { ok: true, providers: [] }; },
    async getCatalog(query = {}) {
      const s = await h.settings.read();
      return { ok: true, providers: [], effective: resolveEffectiveConfig(s, { projectPath: query.projectPath ?? null }) };
    },
    async getRuntimePolicy() { return { ok: true, available: true, trustedFullAccessGateOpen: false, projects: [] }; },
    async listTasks() { return { ok: true, tasks: restored, chains }; },
    async getTask(id) { return { ok: true, task: restored.find((r) => r.taskId === id) ?? row1 }; },
    async listIsolationSlots() { return { ok: true, repos: [] }; },
  };
  const store = createStore({ api, saveDebounceMs: 0 });
  const rootEl = dom.window.document.getElementById('root');
  const root = reactDomClient.createRoot(rootEl);
  try {
    await react.act(async () => { root.render(react.createElement(client.DelegateConfigPage, { store })); });
    await react.act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    const tasksTab = rootEl.querySelector('#dshdg-tab-tasks');
    await react.act(async () => { tasksTab.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    await react.act(async () => { await new Promise((r) => setTimeout(r, 60)); });
    // Expand the multi-round chain row in Task Center so ChainRounds renders
    const toggleBtns = [...rootEl.querySelectorAll('button')].filter((b) => /Shared Title Feature|▸|展开|2 轮/u.test(b.textContent ?? ''));
    for (const btn of toggleBtns) {
      await react.act(async () => { btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
    }
    await react.act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    const chainTimingEl = rootEl.querySelector('[data-dshdg-chain-timing]');
    assert.ok(chainTimingEl !== null, `R07: Task Center must render chain-level timing summary (DOM text: ${rootEl.textContent?.slice(0, 400)})`);
    assert.match(chainTimingEl.textContent, /链汇总（提交 2 \/ 实启 2 \/ 启前阻断 0 \/ 返工 1 轮）/u);
    assert.match(chainTimingEl.textContent, /原生审核（执行内） 未知/u);
  } finally {
    await react.act(async () => { root.unmount(); });
    store.dispose();
  }
});
