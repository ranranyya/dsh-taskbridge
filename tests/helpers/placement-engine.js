// Real-Git JobEngine test harness for M1 placement verification (`tests/placement-*.test.js`).
// Runs real `JobEngine`, real `createGitRunner()`, real `HistoryStore`, real `SessionStore`,
// and real temporary Git repositories — only DSH native runtime services are faked.

import { join } from 'node:path';

import { JobEngine } from '../../src/jobs/engine.js';
import { HistoryStore } from '../../src/jobs/history.js';
import { ExecutionControl } from '../../src/jobs/execution-control.js';
import { SettingsService } from '../../src/config/settings.js';
import { PermissionBridge } from '../../src/runtime/permissions.js';
import { SessionStore } from '../../src/runtime/session-placement.js';
import { WorkspaceLocks } from '../../src/workspace/locks.js';
import { createGitRunner } from '../../src/workspace/audit.js';
import {
  fakeAgents,
  fakeLlm,
  fakeSession,
  fakeWorkspaceController,
  llmTable,
  nativePolicyServices,
  validSettings,
} from './fakes.js';
import { cleanupDirs, initRealRepo, makeTempDir } from './placement-git.js';

const NATIVE_ROUTES = Object.freeze({ relay: 'relay-native' });

function engineProviderRegistry() {
  return {
    async ensure(providers) {
      const routes = new Map();
      for (const provider of providers) {
        routes.set(provider.id, NATIVE_ROUTES[provider.id] ?? `${provider.id}-native`);
      }
      return { routes };
    },
  };
}

function enginePresets(inventory = ['read', 'glob', 'grep', 'read_image']) {
  return {
    async mount(ctx, id) {
      ctx.tools.schemas = () => inventory.map((name) => ({ name, description: name, parameters: {} }));
      return { id: id ?? 'default-preset' };
    },
  };
}

/**
 * Scriptable native session controller that executes an optional async `onFollowup`
 * callback against the real execution directory (`record.cwd` = isolated slot path or
 * shared source path) before completing the turn.
 * @param {object} options
 * @returns {object} session controller compatible with `JobEngine`.
 */
export function scriptedSessionController(options = {}) {
  const sessions = new Map();
  const creates = [];
  const resolves = [];
  const agents = new Map();
  let turnIndex = 0;

  return {
    sessions,
    creates,
    resolves,
    agents,
    async create(request) {
      creates.push(request);
      if (typeof request?.workspaceId !== 'string' || request.workspaceId === '') {
        throw Object.assign(new Error('a workspaceId is required'), { code: 'gateway/bad-request' });
      }
      const workspace = options.workspaces?.workspaces?.get(request.workspaceId);
      if (!workspace) {
        throw Object.assign(new Error('workspace/not-found'), { code: 'workspace/not-found' });
      }
      const sessionId = `session-${sessions.size + 1}`;
      sessions.set(sessionId, {
        sessionId,
        workspaceId: request.workspaceId,
        cwd: workspace.path,
        preset: request.agentPreset,
        disposed: false,
      });
      workspace.sessionIds.unshift(sessionId);
      return { sessionId };
    },
    async resolveAgent(sessionId) {
      resolves.push(sessionId);
      const record = sessions.get(sessionId);
      if (!record || record.disposed) {
        return { error: { code: 'session/not-found', message: `session "${sessionId}" not found` } };
      }
      const existing = agents.get(sessionId);
      if (existing) return { agent: existing };

      const listeners = [];
      const session = fakeSession({ id: record.sessionId, cwd: record.cwd });
      const emit = (event) => {
        for (const entry of listeners) {
          if (entry.event !== 'session/event') continue;
          entry.listener({ id: session.id }, event);
        }
      };

      const agent = {
        id: record.sessionId,
        session,
        listeners,
        ctx: {
          on(event, listener) {
            listeners.push({ event, listener });
            return () => {
              const idx = listeners.findIndex((item) => item.listener === listener);
              if (idx >= 0) listeners.splice(idx, 1);
            };
          },
        },
        followups: [],
        cancels: [],
        turns: [],
        idle: true,
        idleWaiters: [],
        followup(message) {
          agent.followups.push(message);
          agent.turns.push(message);
          agent.idle = false;
          const myTurn = turnIndex++;
          Promise.resolve()
            .then(async () => {
              let text = options.defaultText ?? 'completed delegated work';
              if (typeof options.onFollowup === 'function') {
                const res = await options.onFollowup({
                  cwd: record.cwd,
                  sessionId: record.sessionId,
                  workspaceId: record.workspaceId,
                  message,
                  turnIndex: myTurn,
                  agent,
                  emit,
                });
                if (typeof res === 'string') text = res;
              }
              if (typeof options.beforeTurnEnd === 'function') {
                await options.beforeTurnEnd({ cwd: record.cwd, sessionId: record.sessionId, turnIndex: myTurn, agent });
              }
              emit({
                type: 'assistant/message',
                data: { message: { content: [{ type: 'text', text }] } },
              });
              emit({
                type: 'turn/end',
                data: { reason: { kind: 'completed' } },
              });
            })
            .catch((err) => {
              for (const entry of listeners) {
                if (entry.event === 'agent/error') entry.listener({ error: err?.message ?? String(err) });
              }
              emit({ type: 'turn/end', data: { reason: { kind: 'error' } } });
            })
            .finally(() => {
              agent.idle = true;
              for (const waiter of agent.idleWaiters.splice(0)) waiter();
            });
        },
        cancel(cause, cancelOptions) {
          agent.cancels.push({ cause, options: cancelOptions });
          if (options.ignoreCancelIdle !== true) {
            agent.idle = true;
            for (const waiter of agent.idleWaiters.splice(0)) waiter();
          }
        },
        async whenIdle() {
          if (agent.idle) return;
          await new Promise((resolvePromise) => { agent.idleWaiters.push(resolvePromise); });
        },
      };
      agents.set(sessionId, agent);
      return { agent };
    },
  };
}

/**
 * Create a complete real-Git `JobEngine` test harness with isolated storage under a fresh temp directory.
 * @param {object} [options]
 * @returns {Promise<object>}
 */
export async function createRealEngineHarness(options = {}) {
  const root = await makeTempDir('tb-engine-real-');
  const dataDir = join(root, 'data');
  const slotRoot = options.slotRoot ?? join(root, 'slots');
  const repoDir = join(root, 'repo');

  const { repoPath, head } = options.repoPath
    ? { repoPath: options.repoPath, head: options.head ?? null }
    : await initRealRepo(
      repoDir,
      options.files ?? { 'app.js': 'export const v = 1;\n', 'README.md': 'hello\n' },
      options.gitConfig ?? {},
    );

  const settings = new SettingsService(dataDir);
  const baseSettings = options.settings ?? {
    ...validSettings({
      worker: {
        isolation: options.isolation ?? 'isolated',
        maxParallelism: options.maxParallelism ?? 2,
      },
      execution: {
        sandboxMode: options.sandboxMode ?? 'danger-full-access',
      },
      ...(options.projectOverrides ? { projectOverrides: options.projectOverrides } : {}),
    }),
    ...(options.includeIsolationBlock === false ? {} : {
      isolation: {
        slotRoot,
        ...(options.isolationSettings ?? {}),
      },
    }),
  };
  await settings.replace(baseSettings);

  const history = options.history ?? new HistoryStore(dataDir);
  const sessionStore = options.sessionStore ?? new SessionStore(dataDir);
  const locks = options.locks ?? new WorkspaceLocks();
  const workspaces = options.workspaces ?? fakeWorkspaceController();
  const sessionController = options.sessionController ?? scriptedSessionController({
    workspaces,
    onFollowup: options.onFollowup,
    beforeTurnEnd: options.beforeTurnEnd,
    defaultText: options.defaultText,
    ignoreCancelIdle: options.ignoreCancelIdle,
  });
  const policyServices = await nativePolicyServices();
  const runGit = options.runGit ?? createGitRunner();

  const deps = {
    agents: fakeAgents(),
    agentPresets: enginePresets(),
    sessions: { async flush() {} },
    workspaces,
    sessionController,
    policyServices: () => policyServices,
    permissionBridge: (request) => new PermissionBridge({
      taskId: request?.taskId,
      connectionId: request?.connectionId,
      workspacePath: request?.workspacePath ?? null,
      standingSandboxMode: request?.standingSandboxMode,
      snapshotInputs: request?.snapshotInputs,
      onPending: request?.onPending,
      onSettled: request?.onSettled,
      onBlocked: request?.onBlocked,
    }),
    llm: fakeLlm({ providers: { 'relay-native': llmTable().relay } }),
    settings,
    locks,
    runGit,
    history,
    sessionStore,
    dataDir,
    providerRegistry: engineProviderRegistry(),
    delegationEnabled: options.delegationEnabled ?? true,
    autoArchiveAcceptedSessions: false,
    ...(options.executionControl === true
      ? { executionControl: new ExecutionControl(dataDir) }
      : (options.executionControl ? { executionControl: options.executionControl } : {})),
    ...(options.getSandbox ? { getSandbox: options.getSandbox } : {}),
    ...(options.placementOptions ? { placementOptions: options.placementOptions } : {}),
    logger: { info() {}, warn() {} },
  };

  const engine = new JobEngine(deps);

  async function waitForSettled(taskId) {
    const live = engine.tasks.get(taskId);
    if (live?.settled) await live.settled;
    return engine.get(taskId);
  }

  return {
    root,
    dataDir,
    slotRoot,
    repoPath,
    head,
    settings,
    history,
    sessionStore,
    locks,
    workspaces,
    sessionController,
    deps,
    engine,
    waitForSettled,
    async close() {
      await engine.dispose().catch(() => {});
      await cleanupDirs(root);
    },
  };
}
