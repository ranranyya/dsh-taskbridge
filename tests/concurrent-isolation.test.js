// Concurrency across isolation modes: several delegated runs of ONE source
// repository, and the locks, slots and Git preparation they must (and must not)
// share.
//
// The bug these tests exist for: two ISOLATED submissions against one clean source
// were submitted at the same time, and the second was refused with
// `JOB_WORKSPACE_BUSY` even though the parallelism cap still had a free slot. The
// engine held the source directory exclusively for the whole run, so two runs that
// write to two different checkouts were serialised by a lock neither of them needed.
//
// What must hold now, and is asserted here from the engine's own records:
//  - two isolated runs of one source really reach the runner at the same time, in
//    DIFFERENT directories and with DIFFERENT sessions;
//  - the parallelism cap still refuses the third one, and its refusal is the cap,
//    not the workspace;
//  - two SHARED runs of one source still refuse each other;
//  - two continuations that drive the SAME tree are mutually exclusive;
//  - preparation is serialised inside one source but NOT across sources, and a
//    preparation that is cancelled, abandoned or settles late leaves no lease, no
//    slot and no phantom queue entry behind — and never lets a cancelled task start;
//  - an active execution lease never expires by wall clock, however long the run.
//
// Timing discipline: every test that needs to control preparation timing HOLDS the
// in-flight `engine.start()` promise and reads the task record for the id — it never
// awaits an admission that is waiting for a gate, which is what made earlier versions
// of this file hang for minutes. Every gate is released in `finally`.
//
// The Git worktree service is faked where deterministic timing is needed; the real
// manager's own contract is covered by tests/worktrees.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

import { HistoryStore } from '../src/jobs/history.js';
import { JobEngine, JOB_CODES, TASK_STATES } from '../src/jobs/engine.js';
import { SettingsService } from '../src/config/settings.js';
import { SessionStore } from '../src/runtime/session-placement.js';
import { WorkspaceLocks } from '../src/workspace/locks.js';
import {
  cleanup,
  fakeAgents,
  fakeLlm,
  fakeSessionController,
  fakeWorkspaceController,
  llmTable,
  makeTempDir,
  nativePolicyServices,
  validSettings,
} from './helpers/fakes.js';

/** The pinned commit every fake tree reports. */
const HEAD = 'a'.repeat(40);

/** Public provider profile id → native route id (the two ids must differ). */
const NATIVE_ROUTES = Object.freeze({ relay: 'relay-native' });

/** Terminal task states. */
const TERMINAL = new Set([TASK_STATES.awaitingHostReview, TASK_STATES.failed, TASK_STATES.cancelled]);

/**
 * A git runner answering in the NUL-delimited shapes the audit layer parses.
 * @returns {object} runner with `calls` history.
 */
function auditGit() {
  const calls = [];
  const runner = async (cwd, args) => {
    calls.push({ cwd, args });
    const key = args.join(' ');
    if (key === '--version') return { stdout: 'git version 2.54.0\n', code: 0 };
    if (key === 'rev-parse --is-inside-work-tree') return { stdout: 'true\n', code: 0 };
    if (key === 'rev-parse --verify HEAD') return { stdout: `${HEAD}\n`, code: 0 };
    if (key === 'rev-parse --show-toplevel') return { stdout: `${cwd}\n`, code: 0 };
    if (args[0] === 'status') return { stdout: ' M src/a.js\u0000', code: 0 };
    if (args[0] === 'diff' && args[1] === '--numstat') return { stdout: '2\t0\tsrc/a.js\u0000', code: 0 };
    if (args[0] === 'diff') return { stdout: 'diff --git a/src/a.js b/src/a.js\n+implementation\n', code: 0 };
    if (args[0] === 'ls-files') return { stdout: '', code: 0 };
    return { stdout: '', code: 0 };
  };
  runner.calls = calls;
  return runner;
}

/**
 * A worktree service that records every call and hands out a distinct directory.
 *
 * `prepare` really creates its directory (the engine resolves the execution path
 * before auditing it), and `options.gate(request, index)` is awaited INSIDE it. A test
 * that gates holds the start promise and opens the gate when it decides to.
 *
 * `options.interruptible` models the two kinds of Git work a caller can be waiting on:
 *  - `false` (the default, and what `git worktree add` really is once it has spawned)
 *    — the call runs to completion no matter what happens to the caller, so the source
 *    must stay protected until it answers;
 *  - `true` — the call checks `request.signal` and refuses with `WORKTREE_CANCELLED`,
 *    which is what the real manager does for the steps it can still skip.
 * @param {object} [options] - `gate`, `fail`, `interruptible`.
 * @returns {object} service with `prepares`, `completes`, `trees`.
 */
function fakeWorktrees(options = {}) {
  const prepares = [];
  const completes = [];
  const trees = new Map();
  const cancelled = () => Object.assign(new Error('the worktree was cancelled before the run could start'), {
    code: 'WORKTREE_CANCELLED',
  });
  const service = {
    prepares,
    completes,
    trees,
    async prepare(request) {
      const index = prepares.length + 1;
      prepares.push({ taskId: request.taskId, sourcePath: request.sourcePath, at: Date.now() });
      if (options.interruptible === true && request.signal?.aborted === true) throw cancelled();
      if (typeof options.gate === 'function') await options.gate(request, index);
      if (options.interruptible === true && request.signal?.aborted === true) throw cancelled();
      if (options.fail !== undefined) throw options.fail;
      const base = request.sourcePath;
      const target = join(base, '..', `tree-${index}`);
      const workspacePath = await realpath(await mkdir(target, { recursive: true }).then(() => target));
      const view = {
        taskId: request.taskId,
        workspacePath,
        sourcePath: base,
        baseHead: HEAD,
        isolated: true,
        detached: true,
        state: 'active',
        createdAt: Date.now(),
        completedAt: null,
      };
      trees.set(workspacePath.toLowerCase(), view);
      return view;
    },
    markComplete(workspacePath) {
      const view = trees.get(String(workspacePath).toLowerCase());
      if (view === undefined) {
        throw Object.assign(new Error('no such managed worktree'), { code: 'WORKTREE_UNKNOWN_TREE' });
      }
      view.state = 'awaiting-host-review';
      completes.push(workspacePath);
      return { ...view };
    },
    get(workspacePath) {
      return trees.get(String(workspacePath).toLowerCase()) ?? null;
    },
  };
  return service;
}

/**
 * A gate that a test opens deliberately.
 * @returns {{ wait: (index: number) => Promise<void>, open: (index?: number) => void, opened: number[] }}
 */
function gate() {
  const waiters = new Map();
  const opened = [];
  return {
    opened,
    wait(index) {
      if (opened.includes(index)) return Promise.resolve();
      return new Promise((resolvePromise) => {
        const list = waiters.get(index) ?? [];
        list.push(resolvePromise);
        waiters.set(index, list);
      });
    },
    open(index) {
      const targets = index === undefined ? [...waiters.keys()] : [index];
      for (const target of targets) {
        opened.push(target);
        for (const resolvePromise of waiters.get(target) ?? []) resolvePromise();
        waiters.delete(target);
      }
    },
    get pending() {
      return [...waiters.keys()];
    },
  };
}

/**
 * A session controller whose every resolved agent stays busy until it is cancelled.
 *
 * A placed run drives a RESOLVED agent, so "still working" has to be modelled on the
 * conversation the run actually drives. This keeps an admitted run alive so a test can
 * observe a second submission while the first holds its directory.
 * @returns {object} fake session controller.
 */
function blockingSessionController() {
  const workspaces = fakeWorkspaceController();
  const controller = fakeSessionController({ workspaces });
  const resolveOriginal = controller.resolveAgent.bind(controller);
  controller.entered = [];
  controller.resolveAgent = async (sessionId) => {
    const found = await resolveOriginal(sessionId);
    const agent = found.agent;
    if (agent !== undefined) {
      controller.entered.push({ sessionId, at: Date.now() });
      agent.followup = (message) => {
        agent.followups.push(message);
        // A turn that never ends: nothing but the runner's cancel settles it.
        agent.idle = false;
      };
      agent.cancel = (cause) => {
        agent.cancels.push({ cause });
        agent.idle = true;
        for (const waiter of agent.idleWaiters.splice(0)) waiter();
      };
      agent.whenIdle = async () => {
        if (agent.idle) return;
        await new Promise((resolvePromise) => { agent.idleWaiters.push(resolvePromise); });
      };
    }
    return found;
  };
  controller.boundWorkspaces = workspaces;
  return controller;
}

/**
 * A session controller whose agents finish immediately, so a run settles at once.
 * @returns {object} fake session controller.
 */
function idleSessionController() {
  const workspaces = fakeWorkspaceController();
  const controller = fakeSessionController({ workspaces, respond: { text: 'implemented the change' } });
  controller.boundWorkspaces = workspaces;
  return controller;
}

/**
 * Build an engine over temporary storage and a real source directory.
 * @param {object} [options] - `settings`, `worktrees`, `git`, `sessionController`,
 *   `locks`, `preflightTimeoutMs`, `now`.
 * @returns {Promise<object>} harness.
 */
async function harness(options = {}) {
  const dir = await makeTempDir();
  const workspace = await realpath(
    await mkdir(join(dir, 'workspace'), { recursive: true }).then(() => join(dir, 'workspace')),
  );
  const settings = new SettingsService(join(dir, 'data'));
  await settings.replace(options.settings ?? validSettings());
  const locks = options.locks ?? new WorkspaceLocks(options.now === undefined ? {} : { now: options.now });
  const agents = fakeAgents({ respond: { text: 'implemented the change' } });
  // A host that HAS the DSH Agent Teams service. A continuation inherits `false` from
  // its chain, and from 1.6.1 an inherited or explicit choice that cannot be applied is
  // REFUSED before the prompt — so a harness without the service would fail every
  // follow-up for a reason this file is not about.
  const policyServices = await nativePolicyServices({
    agentTeams: {
      async setEnabled() {},
      isEnabled() { return false; },
    },
  });
  // The SESSION controller resolves its Workspaces against ONE registry, so the
  // engine's Workspace controller must be that same registry or a placed run is
  // refused with `SESSION_CREATE_FAILED`/`workspace/not-found`.
  const sessionController = options.sessionController ?? idleSessionController();
  const workspaces = sessionController.boundWorkspaces ?? fakeWorkspaceController();
  // A follow-up is judged from two durable documents: the task-to-conversation
  // identity map and the job history row. Both live under the data directory.
  const sessionStore = new SessionStore(join(dir, 'data'));
  const history = new HistoryStore(join(dir, 'data'));
  const engine = new JobEngine({
    agents,
    agentPresets: {
      async mount(ctx, id) {
        ctx.tools.schemas = () => [
          { name: 'read', description: 'read', parameters: {} },
          { name: 'glob', description: 'glob', parameters: {} },
          { name: 'grep', description: 'grep', parameters: {} },
          { name: 'read_image', description: 'read_image', parameters: {} },
        ];
        return { id: id ?? 'default-preset' };
      },
    },
    sessions: { async flush() {} },
    workspaces,
    sessionController,
    policyServices: () => policyServices,
    llm: fakeLlm({ providers: { 'relay-native': llmTable().relay } }),
    settings,
    locks,
    runGit: options.git ?? auditGit(),
    providerRegistry: {
      async ensure(providers) {
        const routes = new Map();
        for (const provider of providers) routes.set(provider.id, NATIVE_ROUTES[provider.id] ?? `${provider.id}-native`);
        return { routes };
      },
    },
    ...(options.worktrees === undefined ? {} : { worktrees: options.worktrees }),
    ...(options.preflightTimeoutMs === undefined ? {} : { preflightTimeoutMs: options.preflightTimeoutMs }),
    sessionStore,
    history,
    delegationEnabled: true,
    logger: { info() {}, warn() {} },
  });

  function authorize() {
    return { connectionId: 'local-mcp' };
  }

  async function submit(prompt, extra = {}) {
    return await engine.start({
      connectionId: 'local-mcp',
      workspacePath: workspace,
      prompt,
      ...extra,
    });
  }

  async function submitIn(workspacePath, prompt) {
    return await engine.start({ connectionId: 'local-mcp', workspacePath, prompt });
  }

  async function submitAs(credentials, prompt, extra = {}) {
    return await engine.start({
      connectionId: credentials?.connectionId ?? 'local-mcp',
      workspacePath: workspace,
      prompt,
      ...extra,
    });
  }

  /**
   * The newest task record the engine holds, for a submission whose `start()` has
   * not returned yet (it may be waiting for a preparation turn).
   * @param {string} [excludeTaskId] - an id to skip.
   * @returns {object|undefined} task record.
   */
  function newestTask(excludeTaskId) {
    return [...engine.tasks.values()].filter((task) => task.taskId !== excludeTaskId).at(-1);
  }

  return {
    dir,
    workspace,
    engine,
    settings,
    locks,
    sessionController,
    workspaces,
    authorize,
    submit,
    submitIn,
    submitAs,
    newestTask,
    async close() {
      await engine.dispose();
      await cleanup(dir);
    },
  };
}

/**
 * Wait until a task is terminal and its own lifecycle promise has settled.
 * @param {object} engine - job engine.
 * @param {string} taskId - task id.
 * @param {number} [attempts] - polling bound.
 * @returns {Promise<object>} task record.
 */
async function settle(engine, taskId, attempts = 2000) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const task = engine.tasks.get(taskId);
    if (task === undefined) return undefined;
    if (TERMINAL.has(task.state)) {
      await Promise.race([
        task.settled,
        new Promise((resolvePromise) => { setTimeout(resolvePromise, 25); }),
      ]);
      return engine.tasks.get(taskId);
    }
    await new Promise((resolvePromise) => { setTimeout(resolvePromise, 5); });
  }
  return engine.tasks.get(taskId);
}

/**
 * Wait until a predicate holds, polling briefly.
 * @param {() => boolean} predicate - condition.
 * @param {() => string} describe - message built lazily on failure.
 * @param {number} [attempts] - polling bound.
 * @returns {Promise<void>} resolves when the predicate holds.
 */
async function waitFor(predicate, describe, attempts = 2000) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolvePromise) => { setTimeout(resolvePromise, 5); });
  }
  assert.fail(typeof describe === 'function' ? describe() : describe);
}

/**
 * Account for every task the engine holds, for a failure message.
 * @param {object} engine - job engine.
 * @returns {string} compact summary.
 */
function tasksBrief(engine) {
  return JSON.stringify([...engine.tasks.values()].map((task) => ({
    state: task.state,
    phase: task.phase,
    error: task.error?.code ?? null,
    path: task.executionPath,
  })));
}

// ---------------------------------------------------------------------------
// Shared-workspace concurrency and single-writer exclusion
// ---------------------------------------------------------------------------

test('two shared runs on different sources run concurrently, and a third over maxParallelism is refused by the cap', async () => {
  const sessions = blockingSessionController();
  const h = await harness({
    sessionController: sessions,
    settings: validSettings({ worker: { isolation: 'shared', maxParallelism: 2 } }),
  });
  try {
    const other = await realpath(
      await mkdir(join(h.dir, 'other-workspace'), { recursive: true }).then(() => join(h.dir, 'other-workspace')),
    );
    const third = await realpath(
      await mkdir(join(h.dir, 'third-workspace'), { recursive: true }).then(() => join(h.dir, 'third-workspace')),
    );

    const [first, second] = await Promise.all([
      h.submitIn(h.workspace, 'shared repo A'),
      h.submitIn(other, 'shared repo B'),
    ]);
    assert.notEqual(first.taskId, second.taskId);
    assert.equal(first.isolation, 'shared');
    assert.equal(second.isolation, 'shared');

    await waitFor(
      () => sessions.entered.length === 2,
      () => `both cross-repo shared runs must reach the runner; ${tasksBrief(h.engine)}`,
    );
    assert.equal(h.locks.isLocked(h.workspace, { mode: 'exclusive' }), true);
    assert.equal(h.locks.isLocked(other, { mode: 'exclusive' }), true);

    await assert.rejects(
      () => h.submitIn(third, 'over cap'),
      (error) => {
        assert.equal(error.code, JOB_CODES.concurrency, `expected the cap, got ${error.code}: ${error.message}`);
        assert.equal(error.details.limit, 2);
        return true;
      },
    );
    assert.equal(sessions.entered.length, 2, 'a task refused by the cap drives no session');
  } finally {
    await h.close();
  }
});

test('two shared runs of one source refuse each other', async () => {
  const sessions = blockingSessionController();
  const h = await harness({
    sessionController: sessions,
    settings: validSettings({ worker: { isolation: 'shared', maxParallelism: 2 } }),
  });
  try {
    const first = await h.submit('shared one');
    await waitFor(() => sessions.entered.length === 1, 'the shared run must reach the runner');
    assert.equal(h.locks.isLocked(h.workspace, { mode: 'exclusive' }), true,
      'a shared run holds the source exclusively while it writes');

    await assert.rejects(
      () => h.submit('shared two'),
      (error) => {
        assert.equal(error.code, JOB_CODES.busy, `expected the workspace refusal, got ${error.code}`);
        assert.equal(error.details.purpose, 'source');
        return true;
      },
    );
    const refused = [...h.engine.tasks.values()].find((task) => task.taskId !== first.taskId);
    assert.equal(refused.state, TASK_STATES.failed);
    assert.equal(refused.error.code, JOB_CODES.busy);
    assert.equal(sessions.entered.length, 1, 'the refused submission never reached a session');
  } finally {
    await h.close();
  }
});

test('two continuations that drive the same shared workspace are mutually exclusive', async () => {
  const h = await harness({
    settings: validSettings({ worker: { isolation: 'shared', maxParallelism: 2 } }),
  });
  try {
    const owner = h.authorize();
    const parent = await h.submitAs(owner, 'original package');
    await settle(h.engine, parent.taskId);
    const parentRecord = h.engine.tasks.get(parent.taskId);
    assert.equal(parentRecord.state, TASK_STATES.awaitingHostReview,
      `the parent must end before it can be continued: ${JSON.stringify(parentRecord.error)}`);
    const workspacePath = parentRecord.executionPath;
    assert.equal(h.locks.isLocked(workspacePath, { mode: 'exclusive' }), false, 'a settled run releases its workspace');

    const holder = h.locks.acquire(workspacePath, { taskId: 'task-other-continuation', mode: 'exclusive' });
    try {
      await assert.rejects(
        () => h.submitAs(owner, 'continue the same workspace', { continueFromTaskId: parent.taskId }),
        (error) => {
          assert.equal(error.code, JOB_CODES.busy, `expected the workspace refusal, got ${error.code}: ${error.message}`);
          assert.equal(error.details.purpose, 'source');
          return true;
        },
      );
    } finally {
      h.locks.release(workspacePath, holder.nonce);
    }

    const child = await h.submitAs(owner, 'continue the same workspace', { continueFromTaskId: parent.taskId });
    await settle(h.engine, child.taskId);
    const childRecord = h.engine.tasks.get(child.taskId);
    assert.equal(childRecord.state, TASK_STATES.awaitingHostReview,
      `the follow-up must run: ${JSON.stringify(childRecord.error)}`);
    assert.equal(childRecord.executionPath, parentRecord.executionPath, 'a follow-up drives its parent workspace');
    assert.equal(h.locks.isLocked(workspacePath, { mode: 'exclusive' }), false, 'and releases it when it ends');
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// Lock registry semantics
// ---------------------------------------------------------------------------

test('the lock registry enforces exclusive ownership on one path, and releases only the matching nonce', async () => {
  const locks = new WorkspaceLocks();
  const path = join('C:', 'fake', 'workspace');
  const exclusive = locks.acquire(path, { taskId: 'a' });
  assert.equal(exclusive.mode, 'exclusive');
  assert.equal(locks.describe(path).length, 1);
  assert.equal(locks.isLocked(path), true);
  assert.throws(
    () => locks.acquire(path, { taskId: 'b' }),
    (error) => error.code === 'WORKSPACE_BUSY' && error.details.mode === 'exclusive' && error.details.taskId === 'a',
  );
  assert.equal(locks.release(path, 'wrong-nonce'), false, 'a wrong nonce must never release another job lock');
  assert.equal(locks.isLocked(path), true);
  assert.equal(locks.release(path, exclusive.nonce), true);
  assert.equal(locks.isLocked(path), false);
  assert.equal(locks.describe(path).length, 0);
});

test('an explicitly released lease never expires, while an ordinary lease still does', async () => {
  let now = 1_000_000;
  const locks = new WorkspaceLocks({ now: () => now, maxHoldMs: 150 * 60 * 1000 });
  const path = join('C:', 'fake', 'long');
  const execution = locks.acquire(path, { taskId: 'long-run', explicitRelease: true });
  assert.equal(execution.explicitRelease, true);
  now += 150 * 60 * 1000;
  assert.equal(locks.isLocked(path), true, 'an execution lease must outlive the hold bound');
  assert.throws(() => locks.acquire(path, { taskId: 'intruder' }), (error) => error.code === 'WORKSPACE_BUSY');
  now += 365 * 24 * 60 * 60 * 1000;
  assert.equal(locks.isLocked(path), true, 'and it never expires by wall clock');
  assert.equal(locks.release(path, execution.nonce), true);
  assert.equal(locks.isLocked(path), false, 'the explicit release returns it');

  const bounded = locks.acquire(path, { taskId: 'bounded' });
  now += 150 * 60 * 1000;
  assert.equal(locks.isLocked(path), false, 'an ordinary lease still expires after its hold bound');
  void bounded;
});

test('a long-running shared task keeps its execution lease well past the hold bound', async () => {
  let now = 1_000_000;
  const sessions = blockingSessionController();
  const h = await harness({
    sessionController: sessions,
    now: () => now,
    settings: validSettings({ worker: { isolation: 'shared', maxParallelism: 2 } }),
  });
  try {
    const first = await h.submit('long shared run');
    await waitFor(() => sessions.entered.length === 1, 'the run must reach the runner');
    const record = h.engine.tasks.get(first.taskId);
    assert.equal(record.state, TASK_STATES.running);
    const workspacePath = record.executionPath;
    now += 4 * 60 * 60 * 1000;
    assert.equal(h.locks.isLocked(workspacePath, { mode: 'exclusive' }), true,
      'a running task keeps its workspace lease no matter how long it has been running');
    assert.equal(record.leases.some((lease) => lease.path === workspacePath), true);
  } finally {
    await h.close();
  }
});
