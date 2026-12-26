import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import {
  NATIVE_RESUME_CODES,
  inspectWorkspaceNativeActivity,
  readAutoResumeSnapshot,
} from '../src/runtime/native-resume-guard.js';
import {
  SELF_MCP_EXPOSED_CODE,
  TASKBRIDGE_HOST_TOOL_RAW_NAMES,
  dshPublicMcpToolName,
  isolateRecursiveTaskBridgeTools,
} from '../src/runtime/self-mcp-guard.js';
import { RUN_OUTCOMES, RunError, runAgent } from '../src/runtime/agent-runner.js';
import { buildWorkerPrompt } from '../src/runtime/worker-prompt.js';
import {
  cleanup,
  fakeAgentPresets,
  fakeAgents,
  fakeLlm,
  fakeSessionController,
  fakeWorkspaceController,
  makeTempDir,
  policyServicesFor,
} from './helpers/fakes.js';
import { configureDelegatedSession } from '../src/runtime/sandbox.js';

const MCP_ENTRY_SCRIPT = fileURLToPath(new URL('../bin/dsh-delegate-mcp.js', import.meta.url));

function makeAutoResumeWatch(items) {
  return {
    watchCalls: 0,
    closedCalls: 0,
    watch(signal) {
      this.watchCalls += 1;
      const owner = this;
      return {
        [Symbol.asyncIterator]() {
          let emitted = false;
          return {
            async next() {
              if (signal?.aborted || emitted) return { done: true, value: undefined };
              emitted = true;
              return {
                done: false,
                value: {
                  previousRun: 'settled',
                  selectionLimit: 10,
                  items,
                  earlierRuns: [],
                },
              };
            },
            async return() {
              owner.closedCalls += 1;
              return { done: true, value: undefined };
            },
          };
        },
      };
    },
  };
}

test('T07: native auto-resume guard covers plugin absent, off, ask (awaiting-decision), queued/resuming/running, quiescent, and unknown states without waking dormant sessions', async () => {
  const repoA = await makeTempDir();
  const repoB = await makeTempDir();
  try {
    let resolveAgentCalled = 0;
    const interruptedRow = {
      taskId: 'task-int-1',
      state: 'interrupted',
      interruptedFrom: 'running',
      sourcePath: repoA,
      execution: { conversation: { sessionId: 'sess-int-1', workspaceId: 'ws-a' } },
    };
    const history = {
      async load() {
        return [structuredClone(interruptedRow)];
      },
    };

    // 1. Auto-resume plugin NOT installed, session dormant (`agents.get` returns undefined, `state` reports idle): allowed, resolveAgent never called!
    const idleController = {
      async resolveAgent() {
        resolveAgentCalled += 1;
        throw new Error('must never wake dormant session via resolveAgent');
      },
      async state({ sessionId }) {
        assert.equal(sessionId, 'sess-int-1');
        return { cursor: 5, active: false, running: false, queue: null, pendingInput: [] };
      },
    };
    const absentVerdict = await inspectWorkspaceNativeActivity({
      history,
      agents: { get: () => undefined },
      sessionController: { current: idleController },
      sessionAutoResume: { current: null },
    }, { sourcePath: repoA });
    assert.equal(absentVerdict.ok, true);
    assert.equal(absentVerdict.status, 'quiescent');
    assert.equal(resolveAgentCalled, 0, 'passive probe must never wake a dormant session');

    // 2. Policy `off`: auto-resume service mounted with empty items -> allowed once quiescent.
    const offResume = makeAutoResumeWatch([]);
    const offVerdict = await inspectWorkspaceNativeActivity({
      history,
      agents: { get: () => undefined },
      sessionController: { current: idleController },
      sessionAutoResume: { current: offResume },
    }, { sourcePath: repoA });
    assert.equal(offVerdict.ok, true);
    assert.equal(offResume.closedCalls, 1, 'watch subscription must be closed immediately after baseline frame');

    // 3. Policy `ask` (`awaiting-decision`), `queued`, and `resuming` all block repoA while leaving unrelated repoB completely unblocked!
    for (const status of ['awaiting-decision', 'queued', 'resuming']) {
      const autoResume = makeAutoResumeWatch([{ sessionId: 'sess-int-1', status, title: 'Old task' }]);
      const blockedA = await inspectWorkspaceNativeActivity({
        history,
        agents: { get: () => undefined },
        sessionController: { current: idleController },
        sessionAutoResume: { current: autoResume },
      }, { sourcePath: repoA });
      assert.equal(blockedA.ok, false);
      assert.equal(blockedA.code, NATIVE_RESUME_CODES.sessionActive);
      assert.equal(blockedA.details.nativeStatus, status);
      assert.equal(blockedA.details.conflictingTaskId, 'task-int-1');

      // Unrelated repoB still passes cleanly!
      const cleanB = await inspectWorkspaceNativeActivity({
        history,
        agents: { get: () => undefined },
        sessionController: { current: idleController },
        sessionAutoResume: { current: autoResume },
      }, { sourcePath: repoB });
      assert.equal(cleanB.ok, true);
    }

    // 4. Policy `resume` finished (`status: 'resumed'`), while native session is STILL running -> blocked;
    //    historical interrupted record remains untouched (`state: 'interrupted'`).
    const resumedRunning = await inspectWorkspaceNativeActivity({
      history,
      agents: { get: () => ({ id: 'sess-int-1', status: 'running' }) },
      sessionController: { current: idleController },
      sessionAutoResume: { current: makeAutoResumeWatch([{ sessionId: 'sess-int-1', status: 'resumed' }]) },
    }, { sourcePath: repoA });
    assert.equal(resumedRunning.ok, false);
    assert.equal(resumedRunning.code, NATIVE_RESUME_CODES.sessionActive);
    assert.equal((await history.load())[0].state, 'interrupted');

    // 5. Unverifiable interrupted record (`sessionController.state` throws unexpected failure, or missing sessionId on interrupted running task):
    //    reports JOB_INTERRUPTED_STATE_UNKNOWN instead of auto-allowing, while repoB still works.
    const brokenController = {
      async state() {
        throw new Error('sqlite busy');
      },
    };
    const unknownVerdict = await inspectWorkspaceNativeActivity({
      history,
      agents: { get: () => undefined },
      sessionController: { current: brokenController },
      sessionAutoResume: { current: null },
    }, { sourcePath: repoA });
    assert.equal(unknownVerdict.ok, false);
    assert.equal(unknownVerdict.code, NATIVE_RESUME_CODES.stateUnknown);
    assert.equal(unknownVerdict.details.verification, 'unknown');

    const cleanBWithBrokenOptional = await inspectWorkspaceNativeActivity({
      history,
      agents: null,
      sessionController: { current: brokenController },
      sessionAutoResume: { current: { watch() { throw new Error('broken'); } } },
    }, { sourcePath: repoB });
    assert.equal(cleanBWithBrokenOptional.ok, true, 'broken optional services must not block unrelated clean repos');
  } finally {
    await cleanup(repoA);
    await cleanup(repoB);
  }
});

test('T08: pre-policy and pre-prompt race checks abort overlapping runs before rewriting policy or delivering a prompt', async () => {
  const repo = await makeTempDir();
  try {
    const policy = await policyServicesFor();
    const llm = fakeLlm({ providers: { p: { m: [] } } });
    const presets = fakeAgentPresets();

    // Case 1: An agent becomes busy right before `onBeforePrompt` finishes -> prompt is NEVER delivered!
    let createdAgent = null;
    const agents = fakeAgents({
      respond: { text: 'should never run' },
      script({ agent }) {
        createdAgent = agent;
      },
    });
    const fakeWorkspaces = fakeWorkspaceController();
    const sessionCtrl = fakeSessionController({ workspaces: fakeWorkspaces, respond: { text: 'should never run' } });
    let competingBusy = false;
    const history = {
      async load() {
        return [{
          taskId: 'task-old',
          state: 'interrupted',
          interruptedFrom: 'running',
          sourcePath: repo,
          execution: { conversation: { sessionId: 'sess-old', workspaceId: 'ws-1' } },
        }];
      },
    };
    const deps = {
      agents: {
        ...agents,
        get(id) {
          if (id === 'sess-old' && competingBusy) return { id: 'sess-old', status: 'running' };
          return agents.get(id);
        },
      },
      agentPresets: presets,
      llm,
      workspaces: { current: fakeWorkspaces },
      sessionController: { current: sessionCtrl },
      history,
      configureDelegatedSession,
      policyServices: () => policy,
    };

    await assert.rejects(
      () => runAgent(deps, {
        prompt: 'New overlapping work',
        cwd: repo,
        sourcePath: repo,
        taskId: 'task-new',
        delegated: true,
        sandboxMode: 'workspace-write',
        selection: { providerId: 'p', providerRoute: 'p', model: 'm', reasoningEffort: null },
        onBeforePrompt: async () => {
          // Simulate DSH native auto-resume waking `sess-old` right before TaskBridge sends its prompt!
          competingBusy = true;
        },
      }),
      (err) => err instanceof RunError && err.code === NATIVE_RESUME_CODES.sessionActive,
    );
    const placedAgent = [...sessionCtrl.agents.values()][0];
    assert.equal(placedAgent.followups.length, 0, 'no prompt may be sent after competing native session wakes up');
    void createdAgent;
  } finally {
    await cleanup(repo);
  }
});

test('a loader-only catalog identifies current and legacy TaskBridge but preserves unrelated tools', async () => {
  const { TOOLS } = await import('../src/mcp/server.js');
  const name = dshPublicMcpToolName('renamed', 'load_tools');
  for (const [method, text] of [
    ['definitions', TOOLS.map(t => t.name).join(' ')],
    ['getAll', () => TOOLS.map(t => dshPublicMcpToolName('renamed', t.name)).join(' ')],
    ['getAll', 'delegate_submit delegate_permission_decide'],
  ]) {
    const tools = { [method]: () => [{ name, guidance: { text } }] };
    const result = await isolateRecursiveTaskBridgeTools({ agent: {}, agentCtx: { tools }, deps: {} });
    assert.equal(result.code, SELF_MCP_EXPOSED_CODE);
  }
  const tools = { definitions: () => [{ name, guidance: { text: 'delegate_submit delegate_review delegate_wait_other' } }] };
  const result = await isolateRecursiveTaskBridgeTools({ agent: {}, agentCtx: { tools }, deps: {} });
  assert.equal(result.status, 'clean');
  result.dispose();
});

test('Desktop refuses before prompting if the pre-execute guard cannot register', async t => {
  const repo = await makeTempDir();
  t.after(() => cleanup(repo));
  const services = await policyServicesFor();
  const ctx = { on(event, listener, opts) {
    if (event === 'tools/pre-execute') throw new Error('hook unavailable');
    return services.ctx.on(event, listener, opts);
  } };
  const workspaces = fakeWorkspaceController();
  const sessions = fakeSessionController({ workspaces, respond: { text: 'must not run' } });
  await assert.rejects(runAgent({
    agents: fakeAgents(), llm: fakeLlm({ providers: { p: { m: [] } } }),
    agentPresets: fakeAgentPresets(), workspaces: { current: workspaces },
    sessionController: { current: sessions }, policyServices: () => ({ ...services, ctx }),
  }, {
    prompt: 'test', cwd: repo, sourcePath: repo, taskId: 'guard', delegated: true,
    sandboxMode: 'workspace-write', selection: { providerId: 'p', providerRoute: 'p', model: 'm', reasoningEffort: null },
  }), { code: 'RUN_SANDBOX_POLICY_UNAVAILABLE', message: /pre-execute/u });
  assert.equal([...sessions.agents.values()][0].followups.length, 0);
});

test('T10 & T11: self-imported TaskBridge MCP tools are isolated across eager, renamed, lazy on-demand, and Agent Teams while preserving third-party MCP, native tools, and submit_delivery_report', async () => {
  const repo = await makeTempDir();
  try {
    // 1. Not imported + imported-but-disabled + third-party similar name (`delegate-notes`) -> status disabled-only, 0 restrictions!
    const disabledManager = {
      config: {
        servers: {
          get: () => ({
            'dsh-delegate': {
              transport: 'stdio',
              command: process.execPath,
              args: [MCP_ENTRY_SCRIPT],
              enabled: false,
              toolLoading: 'eager',
            },
            'delegate-notes': {
              transport: 'stdio',
              command: process.execPath,
              args: ['/opt/other-notes-mcp/index.js'],
              enabled: true,
              toolLoading: 'eager',
            },
          }),
        },
      },
      list: () => [
        { name: 'dsh-delegate', configured: true, status: { state: 'disabled' } },
        { name: 'delegate-notes', configured: true, status: { state: 'connected' } },
      ],
    };
    const thirdPartyTool = {
      name: 'mcp__delegate-notes__search_notes',
      description: 'Search personal notes',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
    };
    const disabledCheck = await isolateRecursiveTaskBridgeTools({
      agent: { id: 'a-1' },
      agentCtx: {
        tools: {
          getAll: () => [thirdPartyTool, { name: 'bash', description: 'shell' }],
          restrict() { throw new Error('must not restrict when self-MCP is disabled'); },
        },
      },
      deps: { mcpManager: { current: disabledManager } },
    });
    assert.equal(disabledCheck.ok, true);
    assert.equal(disabledCheck.status, 'disabled-only');
    assert.deepEqual(disabledCheck.isolatedTools, []);

    // 2. Active renamed server (`team-bridge`, eager) + active lazy server (`agy-bridge`, on-demand) + Agent Teams teammate spawn!
    const activeManager = {
      config: {
        servers: {
          get: () => ({
            'team-bridge': {
              transport: 'stdio',
              command: process.execPath,
              args: [MCP_ENTRY_SCRIPT],
              enabled: true,
              toolLoading: 'eager',
            },
            'agy-bridge': {
              transport: 'stdio',
              command: 'dsh-taskbridge-mcp',
              args: [],
              enabled: true,
              toolLoading: 'on-demand',
            },
            'github-mcp': {
              transport: 'stdio',
              command: 'npx',
              args: ['@modelcontextprotocol/server-github'],
              enabled: true,
              toolLoading: 'eager',
            },
          }),
        },
      },
    };

    const makeScopedTools = (initialTools) => {
      const denied = new Set();
      const guards = [];
      const localTools = [...initialTools];
      return {
        denied,
        guards,
        register(tool) {
          localTools.push(tool);
          return () => {
            const idx = localTools.indexOf(tool);
            if (idx >= 0) localTools.splice(idx, 1);
          };
        },
        restrict({ deny = [] }) {
          for (const n of deny) denied.add(n);
          return () => {
            for (const n of deny) denied.delete(n);
          };
        },
        guard(fn) {
          guards.push(fn);
          return () => {
            const idx = guards.indexOf(fn);
            if (idx >= 0) guards.splice(idx, 1);
          };
        },
        get(name) {
          if (denied.has(name)) return undefined;
          return localTools.find((t) => t.name === name);
        },
        getAll() {
          return localTools.filter((t) => !denied.has(t.name));
        },
      };
    };

    const baseTools = [
      { name: 'str_replace_editor', description: 'Edit files' },
      { name: 'pwsh', description: 'Run tests' },
      { name: 'team_task_list', description: 'Team task board' },
      { name: 'mcp__github-mcp__list_issues', description: 'GitHub issues' },
      { name: dshPublicMcpToolName('agy-bridge', 'load_tools'), description: 'On-demand loader' },
      ...TASKBRIDGE_HOST_TOOL_RAW_NAMES.map((raw) => ({
        name: dshPublicMcpToolName('team-bridge', raw),
        description: `TaskBridge ${raw}`,
      })),
    ];

    const subagentListeners = new Map();
    const rootTools = makeScopedTools(baseTools);
    const teammateTools = makeScopedTools(baseTools);
    const teammateAgent = {
      id: 'teammate-1',
      ctx: { tools: teammateTools },
    };
    const rootCtx = {
      tools: rootTools,
      on(event, fn) {
        subagentListeners.set(event, fn);
        return () => subagentListeners.delete(event);
      },
    };

    const isolated = await isolateRecursiveTaskBridgeTools({
      agent: { id: 'root-1' },
      agentCtx: rootCtx,
      deps: {
        mcpManager: { current: activeManager },
        agents: { get: (id) => (id === 'teammate-1' ? teammateAgent : undefined) },
      },
    });
    assert.equal(isolated.ok, true);
    assert.equal(isolated.status, 'isolated');

    // Mount submit_delivery_report in root scope (just as agent-runner does):
    const unregisterDelivery = rootTools.register({ name: 'submit_delivery_report', description: 'Structured report' });

    // Root worker sees native tools, team tools, third-party GitHub MCP, and submit_delivery_report,
    // and sees ZERO TaskBridge host tools or lazy loader!
    const rootVisibleNames = rootTools.getAll().map((t) => t.name);
    assert.ok(rootVisibleNames.includes('str_replace_editor'));
    assert.ok(rootVisibleNames.includes('pwsh'));
    assert.ok(rootVisibleNames.includes('team_task_list'));
    assert.ok(rootVisibleNames.includes('mcp__github-mcp__list_issues'));
    assert.ok(rootVisibleNames.includes('submit_delivery_report'));
    assert.equal(rootVisibleNames.some((n) => n.startsWith('mcp__team-bridge__')), false);
    assert.equal(rootVisibleNames.includes('mcp__agy-bridge__load_tools'), false);

    // Guard blocks direct/PTC execution of any TaskBridge host tool, even if previously loaded!
    assert.ok(rootTools.guards[0]({ name: 'mcp__agy-bridge__delegate_permission_decide' }) !== undefined);
    assert.equal(rootTools.guards[0]({ name: 'submit_delivery_report' }), undefined);
    assert.equal(rootTools.guards[0]({ name: 'mcp__github-mcp__list_issues' }), undefined);

    // Spawn an Agent Teams teammate -> teammate ALSO automatically isolates all TaskBridge host tools!
    subagentListeners.get('subagent/start')?.({ id: 'teammate-1' });
    const teammateVisible = teammateTools.getAll().map((t) => t.name);
    assert.ok(teammateVisible.includes('team_task_list'));
    assert.ok(teammateVisible.includes('mcp__github-mcp__list_issues'));
    assert.equal(teammateVisible.some((n) => n.startsWith('mcp__team-bridge__')), false);
    assert.equal(teammateVisible.includes('mcp__agy-bridge__load_tools'), false);

    // Cleanup unwinds temporary restrictions cleanly without touching global connectors!
    unregisterDelivery();
    isolated.dispose();
    assert.equal(rootTools.denied.size, 0);
    assert.equal(teammateTools.denied.size, 0);

    // 3. Exposed self-MCP when runtime lacks `tools.restrict` -> fails closed BEFORE prompt delivery!
    const unisolatable = await isolateRecursiveTaskBridgeTools({
      agent: { id: 'root-no-restrict' },
      agentCtx: {
        tools: {
          getAll: () => baseTools,
        },
      },
      deps: { mcpManager: { current: activeManager } },
    });
    assert.equal(unisolatable.ok, false);
    assert.equal(unisolatable.code, SELF_MCP_EXPOSED_CODE);
    assert.match(unisolatable.message, /Connectors \/ MCP Servers/u);

    // 4. Enumeration unavailable -> reports honest limitation and worker prompt carries advisory anti-recursion rule.
    const unverified = await isolateRecursiveTaskBridgeTools({
      agent: { id: 'root-legacy' },
      agentCtx: {},
      deps: {},
    });
    assert.equal(unverified.ok, true);
    assert.equal(unverified.status, 'unverified');
    assert.match(unverified.limitation, /not process isolation/u);
    const promptText = buildWorkerPrompt({ taskId: 't-1', prompt: 'Implement x', workspacePath: repo, isolation: 'shared' });
    assert.match(promptText, /Never invoke DSH TaskBridge \/ dsh-delegate host MCP tools/u);

    // Also verify readAutoResumeSnapshot handles timeout/broken streams gracefully without throwing.
    const hungSnap = await readAutoResumeSnapshot({
      watch() {
        return {
          [Symbol.asyncIterator]() {
            return { next: () => new Promise(() => {}) };
          },
        };
      },
    }, 30);
    assert.equal(hungSnap.available, true);
    assert.equal(hungSnap.ok, false);
    assert.equal(hungSnap.reason, 'auto-resume-watch-timeout');
  } finally {
    await cleanup(repo);
  }
});

test('auto-resume blocks only the native execution slot for an isolated history row', async () => {
  const root = await makeTempDir();
  try {
    const slot = join(root, 'slot-1');
    const deps = {
      history: { load: async () => [{ taskId: 'task-old', isolation: 'isolated', sourcePath: root,
        executionWorkspacePath: slot, execution: { conversation: { sessionId: 'old' } } }] },
      sessionAutoResume: { current: makeAutoResumeWatch([{ sessionId: 'old', status: 'queued' }]) },
    };
    assert.equal((await inspectWorkspaceNativeActivity(deps, { sourcePath: root })).ok, true);
    assert.equal((await inspectWorkspaceNativeActivity(deps, { sourcePath: join(root, 'slot-2') })).ok, true);
    assert.equal((await inspectWorkspaceNativeActivity(deps, { sourcePath: slot })).code, 'JOB_NATIVE_SESSION_ACTIVE');
  } finally { await cleanup(root); }
});
