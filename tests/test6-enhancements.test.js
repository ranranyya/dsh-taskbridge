// End-to-end and contract tests for 1.9.6 shared-workspace enhancements:
//   1. Host verification, Windows partial confinement in shared mode, and managed multi-stage runs
//   2. Per-call approvals for legacy preview scope inputs
//   3. MCP round-trip compression (`delegate_submit` `autoPreflight`/`wait`, `delegate_result` `includeDiff: false`)
//   4. Usage receipt delta & cumulative counters across continuations
//   5. Worker prompt hygiene (no `.cache/` temp log creation) & anti-fuzzing layered rules + upgrade hashes

import test from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { Session, SessionId } from '@deepseek-ai/dsh-session';

import { JobEngine, JOB_CODES } from '../src/jobs/engine.js';
import { HistoryStore } from '../src/jobs/history.js';
import { ExecutionControl } from '../src/jobs/execution-control.js';
import { RunCoordinator } from '../src/jobs/run-coordinator.js';
import { userPlaneRoutes } from '../src/http/user-plane.js';
import { createExecutionHandler, EXECUTION_PREFIX } from '../src/http/execution-plane.js';
import { PlanStore } from '../src/jobs/plan-store.js';
import { runOrphanCleanup } from '../src/jobs/record-cleanup.js';
import { createGitRunner } from '../src/workspace/audit.js';
import { WorkspaceLocks } from '../src/workspace/locks.js';
import { SettingsService } from '../src/config/settings.js';
import { SessionStore } from '../src/runtime/session-placement.js';
import { DecisionStore, DECISION_CODES } from '../src/jobs/decision-store.js';
import { QuestionBridge } from '../src/runtime/questions.js';
import { buildWorkerPrompt } from '../src/runtime/worker-prompt.js';
import { providerFailureOf } from '../src/runtime/provider-failure.js';
import { createMcpServer } from '../src/mcp/server.js';
import { KNOWN_SKILL_TEMPLATES } from '../src/codex/installer.js';
import { readAntigravityStatus, useDirectoryClassifier } from '../src/antigravity/installer.js';
import { codexRuleText } from './helpers/codex-rule-files.js';
import {
  cleanup,
  fakeAgents,
  fakeAgentPresets,
  fakeLlm,
  fakeSessionController,
  fakeToolRegistry,
  fakeWorkspaceController,
  makeTempDir,
  nativePolicyServices,
  validSettings,
} from './helpers/fakes.js';

async function initGitRepo(dir, files = {}) {
  const git = createGitRunner({ timeoutMs: 20000 });
  const exec = async (args) => {
    const res = await git(dir, args);
    assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`);
  };
  await exec(['init', '-q', '.']);
  const contents = { 'README.md': '# test6 fixture\n', ...files };
  for (const [path, text] of Object.entries(contents)) await writeFile(join(dir, path), text);
  await exec(['add', ...Object.keys(contents)]);
  await exec([
    '-c', 'user.name=TaskBridge Test',
    '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'initial commit',
  ]);
  return git;
}

async function createSharedEngineFixture({ onTurn, wrapSettings, files, sandbox, parentDir, managedRun, questionBridge }) {
  const root = parentDir ? await mkdtemp(join(await realpath(parentDir), 'taskbridge-host-verification-')) : await makeTempDir();
  const dataDir = join(root, 'data');
  await mkdir(dataDir, { recursive: true });
  const sourceDir = join(root, 'repo');
  await mkdir(sourceDir, { recursive: true });
  const sourcePath = await realpath(sourceDir);
  const runGit = await initGitRepo(sourcePath, files);
  const settings = new SettingsService(dataDir);
  await settings.replace(validSettings({ worker: { isolation: 'shared', maxParallelism: 2 } }));
  const engineSettings = typeof wrapSettings === 'function' ? wrapSettings(settings) : settings;
  const history = new HistoryStore(dataDir);
  const plans = new PlanStore(dataDir);
  const decisions = new DecisionStore(dataDir);
  await decisions.loadOnStartup();
  const sessionStore = new SessionStore(dataDir);
  const workspaces = fakeWorkspaceController();
  const baseSessions = fakeSessionController({ workspaces });
  const sessionController = {
    ...baseSessions,
    async resolveAgent(sessionId) {
      const resolved = await baseSessions.resolveAgent(sessionId);
      if (resolved.agent && !resolved.agent._test6Wrapped) {
        resolved.agent._test6Wrapped = true;
        const agent = resolved.agent;
        if (questionBridge) agent.session.id = agent.session.header.id;
        agent.followup = (message) => {
          agent.followups.push(message);
          agent.turns.push(message);
          agent.idle = false;
          const emit = (event) => {
            for (const entry of agent.listeners) {
              if (entry.event === 'session/event') entry.listener({ id: agent.session.id }, event);
            }
          };
          const cwd = baseSessions.sessions.get(sessionId)?.cwd ?? agent.session.header?.cwd;
          const out = onTurn({ cwd, sessionId, message, agent, emit }) ?? {};
          const finish = () => {
            emit({
              type: 'assistant/message',
              data: {
                message: { id: 'final-' + agent.followups.length, content: [{ type: 'text', text: out.text ?? 'done' }] },
                ...(out.usage === undefined ? {} : { usage: out.usage }),
              },
            });
            emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
            agent.idle = true;
            for (const waiter of agent.idleWaiters.splice(0)) waiter();
          };
          if (out.wait) void out.wait.then(finish, (error) => {
            agent.listeners.find(({ event }) => event === 'agent/error')?.listener({ error });
            finish();
          });
          else finish();
        };
      }
      return resolved;
    },
  };
  const defaultPolicyServices = await nativePolicyServices();
  const llm = fakeLlm({ providers: { relay: { 'deepseek-chat': ['low', 'medium', 'high'] } } });
  const agents = fakeAgents({ respond: { text: 'unused' } });
  const presets = fakeAgentPresets();
  const tools = fakeToolRegistry({ global: ['read'] });
  const deps = {
    allowLegacyProviderRoutes: true,
    settings: engineSettings,
    history,
    plans,
    locks: new WorkspaceLocks(),
    sessionStore,
    runGit,
    llm,
    tools,
    agents,
    agentPresets: presets,
    sessions: { async flush() {} },
    workspaces,
    sessionController,
    policyServices: () => defaultPolicyServices,
    decisions,
    ...(questionBridge ? { questionBridge } : {}),
    getSandbox: () => sandbox,
    ...(managedRun ? { executionControl: new ExecutionControl(dataDir) } : {}),
  };
  const engine = new JobEngine(deps);
  if (managedRun) deps.runCoordinator = new RunCoordinator({ ...deps, engine });
  engine.setDelegationEnabled(true);
  async function waitReady(taskId, connectionId = 'local-mcp') {
    const obs = await engine.observeTask(taskId, { connectionId, waitMs: 10_000 });
    const record = engine.tasks.get(taskId);
    if (record?.settled !== undefined) await record.settled;
    return engine.get(taskId, { connectionId }) ?? obs.task;
  }
  return { root, sourcePath, runGit, settings, history, plans, sessionStore, workspaces, sessionController, engine, waitReady,
    coordinator: deps.runCoordinator };
}

const VERIFIED_FIXTURE_CHECK = { argv: ['node', '--test', 'value.test.cjs'], minPassed: 1, maxSkipped: 0 };
const FIXTURE_SOURCE = "module.exports = 'before';\n";
const FIXTURE_DELIVERY = "module.exports = 'after';\n";

test('workspace opt-in applies to the worker and its registered check without upgrading an earlier session', async (t) => {
  const modes = [];
  const fx = await createSharedEngineFixture({
    files: {
      'package.json': JSON.stringify({ scripts: { 'pre-commit': 'node --test suite.test.cjs' } }),
      'suite.test.cjs': "const test = require('node:test');\n"
        + "const assert = require('node:assert/strict');\n"
        + "const { spawnSync } = require('node:child_process');\n"
        + "test('child process pipes', () => assert.equal(spawnSync(process.execPath, ['--version'], { stdio: 'pipe' }).status, 0));\n",
    },
    onTurn({ agent }) {
      modes.push(fx.engine.deps.policyServices().sandboxPolicy.resolve({ session: agent.session }).mode);
    },
    sandbox: {
      confine() { assert.fail('full access should not use native check confinement'); },
    },
  });
  t.after(() => cleanup(fx.root));
  const common = { connectionId: 'local-mcp', workspacePath: fx.sourcePath, prompt: 'verify' };
  const run = async (extra = {}) => fx.waitReady((await fx.engine.start({ ...common, ...extra })).taskId);

  const earlier = await run();
  assert.equal(earlier.permission.standingSandboxMode, 'workspace-write');
  await fx.settings.setProjectOverride(fx.sourcePath, { sandboxMode: 'danger-full-access' });
  const continued = await run({ continueFromTaskId: earlier.taskId });
  assert.equal(continued.permission.standingSandboxMode, 'workspace-write');
  const full = await run({ verificationPlan: [
    { argv: ['npm', 'run', 'pre-commit'], minPassed: 1 },
    { argv: ['git', '--version'] },
  ] });
  assert.equal(full.state, 'awaiting-host-review', JSON.stringify(full.execution.verification));
  assert.equal(full.permission.standingSandboxMode, 'danger-full-access');
  assert.equal(full.execution.verification.source, 'host');
  assert.equal(full.execution.verification.checks[0].passed, 1);
  assert.equal(full.execution.verification.checks[1].exitCode, 0);
  assert.deepEqual(modes, ['workspace-write', 'workspace-write', 'danger-full-access']);
  const { agent } = await fx.sessionController.resolveAgent(full.conversation.sessionId);
  assert.equal(fx.engine.deps.policyServices().sandboxPolicy.resolve({ session: agent.session }).mode, 'workspace-write');
  await fx.settings.setProjectOverride(fx.sourcePath, null);
  const revoked = await run({ continueFromTaskId: full.taskId });
  assert.equal(revoked.permission.standingSandboxMode, 'workspace-write');
  assert.equal(modes.at(-1), 'workspace-write');
});

test('a workspace-bound native question wakes the host and resumes through MCP while retired permission route returns 410', { timeout: 15_000 }, async (t) => {
  const answersReceived = [];
  const fx = await createSharedEngineFixture({
    questionBridge: (request) => new QuestionBridge(request),
    onTurn({ agent }) {
      const { session } = agent;
      const askListener = agent.listeners.find(({ event }) => event === 'user-questions/request').listener;
      session.append('turn/start', { turn: 1 });
      session.append('tool/call', {
        callId: 'q-call-1',
        turn: 1,
        step: 1,
        name: 'ask_user_question',
        arguments: '{}',
      });
      return {
        wait: (async () => {
          const reply = await askListener({
            agent,
            callId: 'q-call-1',
            questions: [{
              id: 'scope-choice',
              question: 'Should we keep the legacy export alias?',
              detail: 'Removing it may affect downstream consumers.',
              options: [
                { label: 'Keep alias', description: 'Preserve backwards compatibility' },
                { label: 'Drop alias', description: 'Use only the new export' },
              ],
              multiSelect: false,
            }],
          }, async () => ({ status: 'cancelled' }));
          answersReceived.push(reply);
          session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
        })(),
      };
    },
  });
  t.after(async () => {
    await fx.engine.dispose();
    await cleanup(fx.root);
  });
  const endpoint = createServer(createExecutionHandler({ engine: fx.engine }));
  await new Promise((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => endpoint.close(resolve)));
  const server = createMcpServer({
    async callExecution(route, payload) {
      const pathMap = {
        observe: '/tasks/observe',
        question: '/tasks/question',
        permission: '/tasks/permission',
        decisions: '/decisions',
      };
      const response = await fetch(`http://127.0.0.1:${endpoint.address().port}${EXECUTION_PREFIX}${pathMap[route]}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (!response.ok) {
        const err = new Error(data.error?.message ?? 'request failed');
        err.code = data.error?.code ?? 'HTTP_ERROR';
        throw err;
      }
      return data;
    },
  });
  const { taskId } = await fx.engine.start({ connectionId: 'local-mcp', workspacePath: fx.sourcePath, prompt: 'verify' });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const call = async (id, name, args) => {
    const reply = await server.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    return { isError: reply.result.isError === true, body: JSON.parse(reply.result.content[0].text) };
  };
  const pendingRes = await call(2, 'delegate_wait', { taskId, waitSeconds: 4 });
  assert.equal(pendingRes.isError, false, JSON.stringify(pendingRes.body));
  const pending = pendingRes.body;
  assert.equal(pending.reason, 'question', JSON.stringify(pending));
  assert.equal(pending.decisionRequired, true);
  assert.ok(typeof pending.decisionId === 'string' && pending.decisionId.length > 0);
  assert.equal(pending.grantsAccess, false);

  const retired = await call(3, 'delegate_permission_decide', {
    taskId,
    requestId: 'permission-legacy-1',
    decision: 'allow-once',
  });
  assert.equal(retired.isError, true);
  assert.equal(retired.body.error.code, 'PERMISSION_CHANNEL_RETIRED');

  const resumedRes = await call(4, 'delegate_question_answer', {
    taskId,
    requestId: pending.question.requestId,
    decisionId: pending.decisionId,
    revision: pending.decisionRevision,
    answers: [{ id: 'scope-choice', selected: ['Keep alias'] }],
    waitAfterAnswer: true,
  });
  assert.equal(resumedRes.isError, false, JSON.stringify(resumedRes.body));
  assert.equal(resumedRes.body.reason, 'ready');
  assert.equal(resumedRes.body.answerReceipt.applied, true);
  assert.equal(answersReceived.length, 1);
  assert.deepEqual(answersReceived[0].answers[0].selected, ['Keep alias']);
  const settled = await fx.waitReady(taskId);
  assert.equal(settled.state, 'awaiting-host-review');
  assert.equal(settled.decisions.openCount, 0);
});

async function verificationFixture(t, { expectedValue = 'after', wrapCheck, afterTest = '', managedRun, simulateAclFailure = false } = {}) {
  const fx = await createSharedEngineFixture({
    managedRun,
    parentDir: process.env.TASKBRIDGE_HOST_VERIFICATION_TEST_ROOT,
    files: {
      'value.cjs': FIXTURE_SOURCE,
      'value.test.cjs': "const test = require('node:test');\n"
        + "const assert = require('node:assert/strict');\n"
        + "test('value', () => assert.equal(require('./value.cjs'), " + JSON.stringify(expectedValue) + '));\n'
        + afterTest,
    },
    sandbox: {
      async confine(argv, policy) {
        if (wrapCheck) return wrapCheck(argv, policy);
        if (simulateAclFailure) {
          throw Object.assign(new Error('SetNamedSecurityInfoW failed (Win32 5)'), { code: 'SANDBOX_PREPARATION_FAILED' });
        }
        return { argv, enforcement: 'partial' };
      },
    },
    onTurn({ cwd }) {
      writeFileSync(join(cwd, 'value.cjs'), FIXTURE_DELIVERY);
      return { text: 'changed value' };
    },
  });
  t.after(async () => {
    fx.coordinator?.dispose();
    await fx.engine.dispose();
    await cleanup(fx.root);
  });
  const route = userPlaneRoutes({ engine: fx.engine }).find((entry) => entry.path.endsWith('/tasks/verify-on-host'));
  const callHost = (body) => route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const start = async (verificationPlan = [VERIFIED_FIXTURE_CHECK], runId) => {
    const { taskId } = await fx.engine.start({
      workspacePath: fx.sourcePath, prompt: 'Change the value', verificationPlan, runId,
    });
    return await fx.waitReady(taskId);
  };
  return { ...fx, start, callHost };
}

test('operator host verification resumes a shared delivery after a native sandbox block', async (t) => {
  const fx = await verificationFixture(t, { simulateAclFailure: true });
  const task = await fx.start();
  const { taskId } = task;
  const candidate = task.diff.candidate.digest;
  assert.equal(task.state, 'awaiting-host-verification');
  assert.equal(task.execution.outcome, 'completed');
  assert.equal(task.execution.verification.checks[0].exitCode, null);
  assert.equal((await fx.engine.observeTask(taskId, { connectionId: 'local-mcp', waitMs: 5 })).reason, 'needs-verification');
  const [stored] = await new HistoryStore(join(fx.root, 'data')).load();
  assert.equal(stored.nativeStopped, true);
  assert.equal(stored.diff.candidate.digest, candidate);
  assert.deepEqual(stored.execution.verification.hostVerification.plan[0].argv, VERIFIED_FIXTURE_CHECK.argv);
  const review = {
    taskId, connectionId: 'local-mcp', candidate,
    decision: 'accepted', note: 'verified fixture',
  };
  await assert.rejects(() => fx.engine.recordHostReview(review), { code: JOB_CODES.reviewNotReviewable });
  await assert.rejects(() => fx.engine.start({
    workspacePath: fx.sourcePath, prompt: 'Unsafe early continuation', continueFromTaskId: taskId,
  }), { code: 'JOB_HOST_VERIFICATION_REQUIRED' });
  await assert.rejects(() => fx.callHost({ taskId, candidate, verificationPlan: [] }), { code: 'HOST_VERIFICATION_INVALID' });
  await assert.rejects(() => fx.callHost({ taskId, candidate: '0'.repeat(64) }), { code: 'JOB_CANDIDATE_DRIFT' });
  assert.equal(await readFile(join(fx.sourcePath, 'value.cjs'), 'utf8'), FIXTURE_DELIVERY);

  const verification = await (await fx.callHost({ taskId, candidate })).json();
  assert.equal(verification.status, 'passed', JSON.stringify(verification));
  assert.equal(verification.checks[0].exitCode, 0);
  assert.equal(verification.checks[0].passed, 1);
  assert.equal(fx.engine.get(taskId).state, 'awaiting-host-review');
  const afterReload = (await new HistoryStore(join(fx.root, 'data')).load()).find((row) => row.taskId === taskId);
  assert.equal(afterReload.execution.verification.source, 'host');
  assert.equal(afterReload.execution.verification.snapshot, candidate);
  assert.equal(afterReload.execution.verification.nativeChecks[0].exitCode, null);
  assert.equal((await (await fx.callHost({ taskId, candidate })).json()).repeated, true);
  const file = join(task.executionWorkspacePath, 'value.cjs');
  await writeFile(file, FIXTURE_SOURCE);
  await assert.rejects(() => fx.engine.recordHostReview(review), { code: 'JOB_CANDIDATE_DRIFT' });
  await writeFile(file, FIXTURE_DELIVERY);
  await assert.rejects(() => fx.engine.recordHostReview({ ...review, candidate: undefined }),
    { code: 'JOB_REVIEW_CANDIDATE_REQUIRED' });
  const accepted = await fx.engine.recordHostReview(review);
  assert.equal(accepted.sourceSync, undefined);
  assert.equal((await readFile(join(fx.sourcePath, 'value.cjs'), 'utf8')).replace(/\r\n/gu, '\n'), FIXTURE_DELIVERY);
});

test('a benchmark-verification file on disk never bypasses sandbox delivery verification', async (t) => {
  const fx = await verificationFixture(t, { simulateAclFailure: true, managedRun: true });
  const dataDir = join(fx.root, 'data');
  const runId = 'a'.repeat(32);
  const plan = [VERIFIED_FIXTURE_CHECK];
  const folder = join(dataDir, 'benchmark-verification');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${runId}.json`), JSON.stringify({
    runId, workspace: fx.sourcePath, plan, protectedFiles: { 'value.test.cjs': '0'.repeat(64) }, expiresAt: Date.now() + 60_000,
  }));

  const task = await fx.start(plan, runId);
  assert.equal(task.state, 'awaiting-host-verification');
  assert.notEqual(task.execution.verification.source, 'host');
});

test('a native retry checks the same candidate and original argv once eligible confinement is available', async (t) => {
  let eligible = false;
  const availableEnforcement = process.platform === 'win32' ? 'partial' : 'full';
  const calls = [];
  const fx = await verificationFixture(t, {
    wrapCheck(argv, policy) {
      calls.push({ argv, policy });
      // The fake wrapper uses an invalid executable if the unconfirmed result is ever launched.
      return eligible ? { argv, enforcement: availableEnforcement } : { argv: ['fixture-must-not-start'], enforcement: 'unconfirmed' };
    },
  });
  const task = await fx.start();
  const candidate = task.diff.candidate.digest;
  const request = { taskId: task.taskId, candidate, connectionId: 'local-mcp' };
  await assert.rejects(() => fx.engine.reverifyDelivery({ ...request, candidate: '0'.repeat(64) }), { code: 'JOB_CANDIDATE_DRIFT' });
  await assert.rejects(() => fx.engine.reverifyDelivery({ ...request, verificationPlan: [VERIFIED_FIXTURE_CHECK] }),
    { code: 'JOB_VERIFICATION_PLAN_INVALID' });

  const blocked = await fx.engine.reverifyDelivery({ ...request, source: 'host', onHost: true });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.state, 'awaiting-host-verification');
  assert.equal(blocked.checks[0].sandboxEnforcement, 'unconfirmed');
  assert.equal(blocked.checks[0].blockReason, 'sandbox-confinement');
  assert.equal(blocked.checks[0].exitCode, null);

  eligible = true;
  const result = await fx.engine.reverifyDelivery(request);
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(result.state, 'awaiting-host-review');
  assert.equal(result.checks[0].exitCode, 0);
  assert.equal(result.checks[0].sandboxEnforcement, availableEnforcement);
  assert.equal((await fx.engine.observeTask(task.taskId, { connectionId: 'local-mcp', waitMs: 5 })).reason, 'ready');
  assert.equal((await fx.engine.reverifyDelivery(request)).repeated, true);
  assert.equal(calls.length, 3);
  const session = await fx.sessionStore.get(task.taskId);
  for (const call of calls) {
    assert.match(call.argv[0], /[/\\]node(?:\.exe)?$/iu);
    assert.deepEqual(call.argv.slice(1), VERIFIED_FIXTURE_CHECK.argv.slice(1));
    assert.equal(call.policy.workspaceRoot, task.executionWorkspacePath);
    assert.equal(call.policy.sessionId, session.sessionId);
  }
  const [stored] = await new HistoryStore(join(fx.root, 'data')).load();
  assert.equal(stored.diff.candidate.digest, candidate);
  assert.equal(stored.execution.verification.source, 'native');
  assert.equal(stored.execution.verification.snapshot, candidate);
  assert.equal(stored.execution.verification.checks[0].sandboxEnforcement, availableEnforcement);
  assert.equal(stored.execution.verification.nativeChecks[0].sandboxEnforcement, 'unconfirmed');
});

test('a native denial on retry cannot be sent to host verification', async (t) => {
  let checking = false;
  const fx = await verificationFixture(t, {
    wrapCheck(argv) {
      if (!checking) return { argv, enforcement: 'unconfirmed' };
      return { argv: [process.execPath, '-e', 'console.error("fixture sandbox denial"); process.exitCode = 1;'],
        enforcement: 'full', denialSignatures: ['fixture sandbox denial'] };
    },
  });
  const task = await fx.start();
  const request = { taskId: task.taskId, candidate: task.diff.candidate.digest };
  checking = true;
  const result = await fx.engine.reverifyDelivery({ ...request, connectionId: 'local-mcp' });
  assert.equal(result.checks[0].blockReason, 'sandbox-denied');
  assert.equal(result.state, 'failed');
  assert.equal(fx.engine.get(task.taskId).execution.verification.hostVerification, undefined);
  await assert.rejects(() => fx.callHost(request), { code: JOB_CODES.reviewNotReviewable });
});

const WINDOWS_PILOT_CHECK = { ...VERIFIED_FIXTURE_CHECK, argv: ['node', '--test', '--test-isolation=none', 'value.test.cjs'] };

test('direct shared submission refuses a subdirectory of the Git checkout', async (t) => {
  const fx = await verificationFixture(t);
  const subdirectory = join(fx.sourcePath, 'nested');
  await mkdir(subdirectory);
  await assert.rejects(() => fx.engine.start({ workspacePath: subdirectory, prompt: 'Change the value' }),
    { code: JOB_CODES.workspaceRequired });
  assert.equal(await readFile(join(fx.sourcePath, 'value.cjs'), 'utf8'), FIXTURE_SOURCE);
});

test('a managed stage refuses to start when the preceding verified workspace changes', async (t) => {
  const fx = await verificationFixture(t, { managedRun: true, wrapCheck: (argv) => ({ argv, enforcement: 'full' }) });
  const owner = 'local-mcp';
  const runId = 'managed-handoff-drift';
  const value = join(fx.sourcePath, 'value.cjs');
  const start = fx.engine.start.bind(fx.engine);
  fx.engine.start = async (request) => {
    if (request.previousStage) await writeFile(value, 'changed between stages');
    return await start(request);
  };
  const { nodes } = await fx.plans.create({ connectionId: owner, workspacePath: fx.sourcePath,
    nodes: [{ title: 'Goal', key: 'root' }, { title: 'A', parentKey: 'root' }, { title: 'B', parentKey: 'root' }] });
  await fx.coordinator.start(owner, { runId, planId: nodes[0].nodeId, workspacePath: fx.sourcePath,
    stages: nodes.slice(1).map(({ nodeId }) => ({ nodeId, prompt: 'Change the value', verificationPlan: [VERIFIED_FIXTURE_CHECK] })),
    integrationChecks: [VERIFIED_FIXTURE_CHECK] });
  const result = await fx.coordinator.observe(owner, { runId }, 30_000);
  assert.equal(result.reason, 'blocked', JSON.stringify(result));
  assert.equal(result.block.code, 'JOB_CANDIDATE_DRIFT');
  assert.equal(await readFile(value, 'utf8'), 'changed between stages');
});

test('live and restored reviews validate a registered candidate and preserve durable replay', async (t) => {
  const fx = await verificationFixture(t, { wrapCheck: (argv) => ({ argv, enforcement: 'full' }) });
  const task = await fx.start();
  assert.equal(task.state, 'awaiting-host-review');
  const value = join(fx.sourcePath, 'value.cjs');
  const review = { taskId: task.taskId, connectionId: 'local-mcp', decision: 'accepted', note: 'Verified' };
  const restoreReview = (candidate) => fx.engine.recordHistoricalReview(review, review.decision, review.note, 0, undefined, { candidate });
  await assert.rejects(() => fx.engine.recordHostReview({ ...review, candidate: '0'.repeat(64) }),
    { code: 'JOB_REVIEW_CANDIDATE_REQUIRED' });
  await writeFile(value, 'changed after verification');
  await assert.rejects(() => fx.engine.recordHostReview(review), { code: 'JOB_CANDIDATE_DRIFT' });
  await assert.rejects(() => restoreReview(task.diff.candidate.digest), { code: 'JOB_CANDIDATE_DRIFT' });
  await writeFile(value, FIXTURE_DELIVERY);
  const accepted = await fx.engine.recordHostReview(review);
  assert.equal(accepted.hostAcceptance?.accepted, true);
  await writeFile(value, 'changed after acceptance');
  await assert.rejects(() => fx.engine.reverifyDelivery({ taskId: task.taskId, connectionId: review.connectionId,
    verificationPlan: [VERIFIED_FIXTURE_CHECK] }), { code: JOB_CODES.reviewNotReviewable });
  assert.equal((await restoreReview(task.diff.candidate.digest)).hostAcceptance?.accepted, true);
});

test('Windows shared runs accept partial confinement across managed stages and require final review',
  { skip: process.platform !== 'win32' }, async (t) => {
    const fx = await verificationFixture(t, { managedRun: true });
    const owner = 'local-mcp';
    const { nodes } = await fx.plans.create({ connectionId: owner, workspacePath: fx.sourcePath,
      nodes: [{ title: 'Goal', key: 'root' }, { title: 'A', parentKey: 'root' }, { title: 'B', parentKey: 'root' }] });
    const runId = 'windows-unattended';
    await fx.coordinator.start(owner, { runId, planId: nodes[0].nodeId, workspacePath: fx.sourcePath,
      flash: true, stages: nodes.slice(1).map(({ nodeId }) => ({ nodeId, prompt: 'Change the value', verificationPlan: [WINDOWS_PILOT_CHECK] })),
      integrationChecks: [WINDOWS_PILOT_CHECK] });
    const event = await fx.coordinator.observe(owner, { runId }, 30_000);
    assert.equal(event.reason, 'needs-prereview', JSON.stringify(event));
    assert.equal(event.prereview.kind, 'final');
    assert.equal(event.stage, 2);
    const rows = await fx.history.load();
    assert.equal(rows.length, 2);
    assert.equal(new Set(rows.map((row) => row.executionWorkspacePath)).size, 1);
    for (const row of rows) {
      const verification = row.execution.verification;
      assert.equal(verification.snapshot, row.diff.candidate.digest);
      for (const check of verification.checks) {
        assert.deepEqual(check.argv, WINDOWS_PILOT_CHECK.argv);
        assert.equal(check.exitCode, 0);
        assert.equal(check.passed, 1);
        assert.equal(check.sandboxEnforcement, 'partial');
      }
    }
    const material = await fx.coordinator.material(owner, runId, event.prereview.eventId);
    assert.equal(material.candidate, event.candidate);
    await fx.coordinator.prereview(owner, { runId, ...event.prereview, key: material.key, verdict: 'pass', findings: [] });
    const ready = await fx.coordinator.observe(owner, { runId }, 1000);
    assert.equal(ready.reason, 'ready');
    const review = { connectionId: owner, decision: 'accepted', note: 'Verified integration candidate' };
    const intermediate = rows.find(({ taskId }) => taskId !== ready.taskId);
    await assert.rejects(() => fx.engine.recordHostReview({ ...review, taskId: intermediate.taskId }),
      { code: 'JOB_RUN_FINAL_REVIEW_REQUIRED' });
    const sourceFile = join(fx.sourcePath, 'value.cjs');
    const acceptance = await fx.engine.recordHostReview({ ...review, taskId: ready.taskId, candidate: ready.candidate });
    assert.equal(acceptance.sourceSync, undefined);
    assert.equal((await readFile(sourceFile, 'utf8')).replace(/\r\n/gu, '\n'), FIXTURE_DELIVERY);
  });

test('Windows test failures block acceptance, while shared ACL preparation failures allow host verification',
  { skip: process.platform !== 'win32' }, async (t) => {
    const negative = await verificationFixture(t, { expectedValue: 'unreachable' });
    const failed = await negative.start([WINDOWS_PILOT_CHECK]);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.execution.verification.checks[0].failed, 1);
    assert.equal(failed.execution.verification.checks[0].exitCode, 1);
    assert.equal(failed.execution.verification.hostVerification, undefined);

    const shared = await verificationFixture(t, { simulateAclFailure: true });
    const blocked = await shared.start([WINDOWS_PILOT_CHECK]);
    assert.equal(blocked.state, 'awaiting-host-verification');
    assert.equal(blocked.execution.verification.checks[0].blockReason, 'sandbox-preparation');
    assert.equal(blocked.execution.verification.checks[0].exitCode, null);
    assert.ok(blocked.execution.verification.hostVerification);
  });

test('a direct check rejected by policy cannot reach the worker or host fallback', async (t) => {
  let launched = false;
  const fx = await verificationFixture(t, { wrapCheck() { launched = true; } });
  await assert.rejects(() => fx.start([{ argv: ['node', '-e', '1'] }]), {
    code: 'JOB_VERIFICATION_POLICY_REJECTED',
  });
  assert.equal(launched, false);
});

test('an explicit reverify accepts partial confinement in the original Windows shared workspace',
  { skip: process.platform !== 'win32' }, async (t) => {
    const fx = await verificationFixture(t);
    const task = await fx.start([WINDOWS_PILOT_CHECK]);
    const result = await fx.engine.reverifyDelivery({
      taskId: task.taskId, connectionId: 'local-mcp', verificationPlan: [WINDOWS_PILOT_CHECK],
    });
    assert.equal(result.status, 'passed');
    assert.equal(result.checks[0].sandboxEnforcement, 'partial');
  });

test('a confirmed native check failure remains failed beside a sandbox block', async (t) => {
  const fx = await verificationFixture(t, {
    expectedValue: 'unreachable',
    wrapCheck(argv) {
      return { argv, enforcement: argv.at(-1) === 'value.test.cjs' ? 'full' : 'unconfirmed' };
    },
  });
  const task = await fx.start([VERIFIED_FIXTURE_CHECK, { argv: ['node', '--test', 'other.test.cjs'] }]);
  assert.equal(task.state, 'failed');
  assert.equal(task.execution.verification.status, 'failed');
  assert.equal(task.execution.verification.gateRetries, 0, 'mixed failed + blocked verification must stop auto-repair');
  assert.deepEqual(task.execution.verification.checks.map((check) => check.status), ['failed', 'blocked']);
  assert.equal(task.execution.verification.hostVerification, undefined);
});

const NODE_SPAWN_FAILURE = [
  'test at value.test.cjs:1:1',
  '✖ value.test.cjs',
  '  Error: spawn EPERM',
  '    at ChildProcess.spawn (node:internal/child_process:441:11)',
  '    at TestContext.<anonymous> (node:internal/test_runner/runner:454:19)',
].join('\n');

function simulatedCheck(output, exitCode) {
  return { argv: [process.execPath, '-e', `console.log(${JSON.stringify(output)}); process.exitCode = ${exitCode}`],
    enforcement: 'partial' };
}

test('a Windows Node runner spawn failure can reverify the same delivery on the host',
  { skip: process.platform !== 'win32' }, async (t) => {
    const output = `ℹ tests 1\nℹ pass 0\nℹ fail 1\nℹ skipped 0\n✖ failing tests:\n${NODE_SPAWN_FAILURE}`;
    const fx = await verificationFixture(t, { wrapCheck: () => simulatedCheck(output, 1) });
    const task = await fx.start();
    assert.equal(task.state, 'awaiting-host-verification');
    assert.equal(task.execution.verification.checks[0].blockReason, 'sandbox-runner');
    assert.equal(task.execution.verification.gateRetries, 0);
    const candidate = task.diff.candidate.digest;
    const result = await (await fx.callHost({ taskId: task.taskId, candidate })).json();
    assert.equal(result.status, 'passed');
    assert.equal(result.candidate, candidate);
  });

test('a Windows runner spawn failure cannot hide a real assertion in another test',
  { skip: process.platform !== 'win32' }, async (t) => {
    const output = `ℹ tests 2\nℹ pass 0\nℹ fail 2\n${NODE_SPAWN_FAILURE}\n`
      + 'test at other.test.cjs:5:1\n✖ assertion\n  AssertionError: expected true';
    const fx = await verificationFixture(t, { wrapCheck: () => simulatedCheck(output, 1) });
    const task = await fx.start();
    assert.equal(task.state, 'failed');
    assert.equal(task.execution.verification.checks[0].status, 'failed');
    assert.equal(task.execution.verification.hostVerification, undefined);
  });

test('a pytest temporary-directory internal error admits the original delivery for host verification',
  { skip: process.platform !== 'win32' }, async (t) => {
    const output = [
      'INTERNALERROR>   File "C:\\python\\Lib\\site-packages\\_pytest\\tmpdir.py", line 184, in getbasetemp',
      'INTERNALERROR> PermissionError: [WinError 5] Access is denied',
    ].join('\n');
    const fx = await verificationFixture(t, { wrapCheck: () => simulatedCheck(output, 3) });
    const task = await fx.start([{ argv: ['python', '-m', 'pytest', 'tests/test_value.py'] }]);
    assert.equal(task.state, 'awaiting-host-verification');
    assert.equal(task.execution.verification.checks[0].blockReason, 'sandbox-runner');
    assert.equal(task.execution.verification.gateRetries, 0);
  });

const PYTEST_TEMP_SETUP_FAILURE = [
  '________________ ERROR at setup of test_tmp_path ________________',
  'C:\\python\\Lib\\site-packages\\_pytest\\tmpdir.py:186: in getbasetemp',
  'E   PermissionError: [WinError 5] Access is denied',
].join('\n');

test('pytest tmp_path setup errors can enter host verification even with exit code 1',
  { skip: process.platform !== 'win32' }, async (t) => {
    const output = `${PYTEST_TEMP_SETUP_FAILURE}\n2 warnings, 1 error in 0.44s`;
    const fx = await verificationFixture(t, { wrapCheck: () => simulatedCheck(output, 1) });
    const task = await fx.start([{ argv: ['python', '-m', 'pytest', 'tests/test_value.py'] }]);
    assert.equal(task.state, 'awaiting-host-verification');
    assert.equal(task.execution.verification.checks[0].blockReason, 'sandbox-runner');
    assert.equal(task.execution.verification.gateRetries, 0);
  });

test('a pytest tmp_path error cannot hide another setup error or an assertion failure',
  { skip: process.platform !== 'win32' }, async (t) => {
    const output = {
      'tests/test_setup.py': `${PYTEST_TEMP_SETUP_FAILURE}\n`
        + '________________ ERROR at setup of test_service ________________\n'
        + 'E   RuntimeError: the service configuration is invalid\n2 errors in 0.42s',
      'tests/test_assertion.py': `${PYTEST_TEMP_SETUP_FAILURE}\n`
        + '________________ test_result ________________\nE   AssertionError: expected status 200\n'
        + '1 failed, 1 error in 0.44s',
    };
    const fx = await verificationFixture(t, { wrapCheck: (argv) => simulatedCheck(output[argv.at(-1)], 1) });
    const task = await fx.start(Object.keys(output).map((file) => ({ argv: ['python', '-m', 'pytest', file] })));
    assert.equal(task.state, 'failed');
    assert.deepEqual(task.execution.verification.checks.map((check) => check.status), ['failed', 'failed']);
    assert.equal(task.execution.verification.hostVerification, undefined);
  });

test('a passing suite below its registered count reports the mismatch without worker repair', async (t) => {
  const fx = await verificationFixture(t, { wrapCheck: (argv) => ({ argv, enforcement: 'full' }) });
  const task = await fx.start([{ ...VERIFIED_FIXTURE_CHECK, minPassed: 2 }]);
  assert.equal(task.state, 'failed');
  assert.equal(task.error.code, 'JOB_VERIFICATION_COUNT_MISMATCH');
  assert.match(task.error.message, /passed 1, minimum required 2/u);
  assert.equal(task.execution.verification.gateRetries, 0);
  const [row] = await new HistoryStore(join(fx.root, 'data')).load();
  const [check] = row.execution.verification.checks;
  assert.equal(check.failureReason, 'test-count-mismatch');
  assert.equal(check.minPassed, 2);
  assert.equal(check.passed, 1);
  assert.equal(check.exitCode, 0);
});

test('a count mismatch does not suppress repair for a separate failing check', async (t) => {
  const fx = await verificationFixture(t, {
    wrapCheck(argv) {
      if (argv.at(-1) === 'other.test.cjs') {
        const output = 'ℹ tests 1\nℹ pass 0\nℹ fail 1\nAssertionError: expected true';
        return { ...simulatedCheck(output, 1), enforcement: 'full' };
      }
      return { argv, enforcement: 'full' };
    },
  });
  const task = await fx.start([
    { ...VERIFIED_FIXTURE_CHECK, minPassed: 2 },
    { argv: ['node', '--test', 'other.test.cjs'] },
  ]);
  assert.equal(task.state, 'failed');
  assert.equal(task.execution.verification.gateRetries, 1);
  const [belowMinimum, assertion] = task.execution.verification.checks;
  assert.equal(belowMinimum.failureReason, 'test-count-mismatch');
  assert.equal(assertion.status, 'failed');
  assert.equal(assertion.exitCode, 1);
  assert.equal(task.error.code, 'JOB_VERIFICATION_BLOCKED');
  const { agent } = await fx.sessionController.resolveAgent(task.conversation.sessionId);
  const repairPrompt = agent.followups.at(-1).content[0].text;
  assert.match(repairPrompt, /other\.test\.cjs/u);
  assert.doesNotMatch(repairPrompt, /value\.test\.cjs|minimum required/u);
});

test('a check that changes the candidate cannot report a confirmed count mismatch', async (t) => {
  const fx = await verificationFixture(t, {
    wrapCheck: (argv) => ({ argv, enforcement: 'full' }),
    afterTest: "require('node:fs').writeFileSync('README.md', 'changed by fixture');\n",
  });
  const task = await fx.start([{ ...VERIFIED_FIXTURE_CHECK, minPassed: 2 }]);
  assert.equal(task.state, 'failed');
  assert.equal(task.execution.verification.status, 'stale');
  assert.equal(task.execution.verification.checks[0].failureReason, undefined);
  assert.equal(task.error.code, 'JOB_VERIFICATION_BLOCKED');
});

test('a failed host check ends the verification gate without publishing a passing receipt', async (t) => {
  const fx = await verificationFixture(t, { expectedValue: 'unreachable', simulateAclFailure: true });
  const task = await fx.start();
  const result = await (await fx.callHost({ taskId: task.taskId, candidate: task.diff.candidate.digest })).json();
  assert.equal(result.status, 'failed');
  assert.equal(result.checks[0].exitCode, 1);
  assert.equal(fx.engine.get(task.taskId).error.code, 'JOB_VERIFICATION_FAILED');
});

test('a host check that changes the candidate cannot publish a passing receipt', async (t) => {
  const fx = await verificationFixture(t, {
    simulateAclFailure: true,
    afterTest: "require('node:fs').writeFileSync('README.md', 'changed by fixture');\n",
  });
  const task = await fx.start();
  const result = await (await fx.callHost({ taskId: task.taskId, candidate: task.diff.candidate.digest })).json();
  assert.equal(result.status, 'stale');
  assert.equal(fx.engine.get(task.taskId).state, 'awaiting-host-verification');
});

test('orphan cleanup protects upstream session claimed by a pending continueFromTaskId task', async () => {
  let pauseNextSettingsRead = false;
  let pausedResolve;
  let resumeGateResolve;
  const paused = new Promise((resolve) => { pausedResolve = resolve; });
  const resumeGate = new Promise((resolve) => { resumeGateResolve = resolve; });

  const fx = await createSharedEngineFixture({
    wrapSettings: (settings) => ({
      async read() {
        if (pauseNextSettingsRead) {
          pauseNextSettingsRead = false;
          pausedResolve();
          await resumeGate;
        }
        return await settings.read();
      },
    }),
    onTurn: ({ cwd }) => {
      writeFileSync(join(cwd, 'cont.txt'), 'ok\n');
      return { text: 'continuation ok' };
    },
  });
  try {
    const t1 = await fx.engine.start({
      connectionId: 'local-mcp',
      workspacePath: fx.sourcePath,
      prompt: 'Round 1',
    });
    const done1 = await fx.waitReady(t1.taskId);
    assert.equal(done1.state, 'awaiting-host-review');
    assert.equal(done1.isolation, 'shared');
    const upstreamSessionId = done1.conversation.sessionId;
    const upstreamWorkspaceId = done1.conversation.workspaceId;

    // Start continuation and pause right after assertContinuation (at settings.read).
    pauseNextSettingsRead = true;
    const t2Start = fx.engine.start({
      connectionId: 'local-mcp',
      workspacePath: fx.sourcePath,
      prompt: 'Round 2',
      continueFromTaskId: done1.taskId,
    });
    await paused;

    // Simulate upstream record being rotated out of history and pruned from memory while its
    // sessionStore entry remains.
    await fx.history.deleteMany([done1.taskId]);
    fx.engine.tasks.delete(done1.taskId);

    const archivedCalls = [];
    const deletedWorkspaces = [];
    const orphanRes = await runOrphanCleanup({
      engine: fx.engine,
      history: fx.history,
      plans: fx.plans,
      sessionStore: fx.sessionStore,
      workspaces: {
        async archiveSession(id) { archivedCalls.push(id); },
        async delete(id) { deletedWorkspaces.push(id); },
      },
    }, { confirm: true, archiveSessions: true });

    assert.equal(orphanRes.orphanSessionsForgotten, 0);
    assert.deepEqual(orphanRes.cleaned.archivedSessionIds, []);
    assert.deepEqual(archivedCalls, []);
    assert.deepEqual(deletedWorkspaces, []);
    assert.ok((await fx.sessionStore.get(done1.taskId)) !== null);
    await access(done1.executionWorkspacePath);

    // Resuming the continuation completes cleanly on the preserved session.
    resumeGateResolve();
    const t2 = await t2Start;
    const done2 = await fx.waitReady(t2.taskId);
    assert.equal(done2.state, 'awaiting-host-review');
    assert.equal(done2.conversation.sessionId, upstreamSessionId);
    assert.equal(done2.conversation.workspaceId, upstreamWorkspaceId);
    assert.equal(done2.executionWorkspacePath, done1.executionWorkspacePath);
  } finally {
    resumeGateResolve();
    await fx.engine.dispose();
    await cleanup(fx.root);
  }
});

test('usage receipt deduplicates native response usage and uses trusted cumulative totals on continuation', async () => {
  let round = 0;
  const fx = await createSharedEngineFixture({
    onTurn: ({ emit }) => {
      round += 1;
      if (round === 1) {
        const firstResponse = {
          type: 'assistant/message',
          data: {
            message: { id: 'response-1', content: [] },
            usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 20000, totalTokens: 21500, reasoningTokens: 150 },
          },
        };
        emit(firstResponse);
        emit(firstResponse);
        emit({ type: 'usage', data: { usage: firstResponse.data.usage } });
        return {
          text: 'round 1',
          usage: { inputTokens: 2094, outputTokens: 622, cacheReadTokens: 28768, totalTokens: 31484, reasoningTokens: 250 },
        };
      }
      return {
        text: 'round 2',
        usage: { inputTokens: 2452, outputTokens: 1246, cacheReadTokens: 106504, totalTokens: 110202, reasoningTokens: 900 },
      };
    },
  });
  try {
    const t1 = await fx.engine.start({
      connectionId: 'local-mcp',
      workspacePath: fx.sourcePath,
      prompt: 'Round 1',
    });
    const done1 = await fx.waitReady(t1.taskId);
    assert.deepEqual(done1.execution.usage.delta, {
      inputTokens: 3094, outputTokens: 1122, cacheReadTokens: 48768, totalTokens: 52984, reasoningTokens: 400,
    });
    assert.deepEqual(done1.execution.usage.cumulative, done1.execution.usage.delta);
    assert.equal(done1.execution.usage.cumulativeComplete, true);

    const t2 = await fx.engine.start({
      connectionId: 'local-mcp',
      workspacePath: fx.sourcePath,
      prompt: 'Round 2 follow-up',
      continueFromTaskId: done1.taskId,
    });
    const done2 = await fx.waitReady(t2.taskId);
    assert.equal(done2.execution.usage.totalTokens, 110202);
    assert.deepEqual(done2.execution.usage.cumulative, {
      inputTokens: 5546, outputTokens: 2368, cacheReadTokens: 155272, totalTokens: 163186, reasoningTokens: 1300,
    });
    assert.deepEqual(done2.execution.usage.delta, {
      inputTokens: 2452,
      outputTokens: 1246,
      cacheReadTokens: 106504,
      totalTokens: 110202,
      reasoningTokens: 900,
    });

    // Survives durable HistoryStore reload intact.
    const rows = await fx.history.load();
    const stored2 = rows.find((r) => r.taskId === done2.taskId);
    assert.deepEqual(stored2.execution.usage.delta, done2.execution.usage.delta);
    assert.deepEqual(stored2.execution.usage.cumulative, done2.execution.usage.cumulative);
    assert.equal(stored2.execution.usage.cumulativeComplete, true);

    // A legacy parent has only the old last-response counter. Restore it from disk.
    await fx.history.update(done2.taskId, (row) => ({
      ...row, execution: { ...row.execution, usage: { totalTokens: 152358, cumulative: { totalTokens: 152358 } } },
    }));
    fx.engine.tasks.delete(done2.taskId);
    const t3 = await fx.engine.start({
      connectionId: 'local-mcp',
      workspacePath: fx.sourcePath,
      prompt: 'Continue the legacy record',
      continueFromTaskId: done2.taskId,
    });
    const done3 = await fx.waitReady(t3.taskId);
    assert.equal(done3.execution.usage.cumulativeComplete, false);
    assert.deepEqual(done3.execution.usage.cumulative, done3.execution.usage.delta);
  } finally {
    await fx.engine.dispose();
    await cleanup(fx.root);
  }
});

test('a durable task decision enforces CAS revision matching and idempotent single-apply semantics', async (t) => {
  const dir = await makeTempDir();
  t.after(() => cleanup(dir));
  const store = new DecisionStore(dir);
  await store.loadOnStartup();
  const { record: created } = await store.registerOfflineDecision({
    taskId: 'task-decision-cas',
    connectionId: 'local-mcp',
    source: 'delivery-handoff',
    category: 'scope_change',
    summary: 'Need host confirmation before updating public schema',
  });
  assert.equal(created.status, 'pending_offline');
  assert.equal(created.revision, 1);

  await assert.rejects(
    store.resolveDecision({
      taskId: 'task-decision-cas',
      decisionId: created.decisionId,
      connectionId: 'local-mcp',
      expectedRevision: 99,
      action: 'record_decision',
      note: 'Keep v1 schema',
    }),
    { code: DECISION_CODES.conflict },
  );

  const { record: resolved, idempotent: firstIdem } = await store.resolveDecision({
    taskId: 'task-decision-cas',
    decisionId: created.decisionId,
    connectionId: 'local-mcp',
    expectedRevision: created.revision,
    action: 'record_decision',
    note: 'Keep v1 schema',
    idempotencyKey: 'key-1',
  });
  assert.equal(firstIdem, false);
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.revision, 2);

  // Replay with the same idempotencyKey returns the exact settled record without re-applying.
  const { record: replayed, idempotent: secondIdem } = await store.resolveDecision({
    taskId: 'task-decision-cas',
    decisionId: created.decisionId,
    connectionId: 'local-mcp',
    expectedRevision: created.revision,
    action: 'record_decision',
    note: 'Keep v1 schema',
    idempotencyKey: 'key-1',
  });
  assert.equal(secondIdem, true);
  assert.equal(replayed.revision, 2);
  assert.equal(replayed.resolution.note, 'Keep v1 schema');

  // A different mutation on the already-resolved decision is rejected.
  await assert.rejects(
    store.resolveDecision({
      taskId: 'task-decision-cas',
      decisionId: created.decisionId,
      connectionId: 'local-mcp',
      expectedRevision: 2,
      action: 'terminate',
    }),
    { code: DECISION_CODES.alreadySettled },
  );
  store.dispose();
});

test('MCP delegate_submit supports autoPreflight + wait, preserves submitReceipt on waitError, and delegate_result supports includeDiff: false', async () => {
  const calls = [];
  let observeMode = 'ready';
  let preflightIso = 'shared';
  let dirty = false;
  const server = createMcpServer({
    callExecution: async (route, payload) => {
      calls.push({ route, payload });
      if (route === 'preflight') {
        if (dirty) return { ok: true, isolation: 'shared', reason: 'PREFLIGHT_DIRTY_REPOSITORY',
          facts: { clean: false, changedFiles: 1, changedPaths: ['draft.txt'] } };
        return { ok: true, isolation: preflightIso, reason: preflightIso === 'block' ? 'PREFLIGHT_NO_COMMITS' : 'PREFLIGHT_CLEAN_REPOSITORY' };
      }
      if (route === 'submit') {
        return {
          ok: true,
          task: {
            taskId: 'task-mcp-1',
            state: 'pending',
            sourcePath: payload.workspacePath,
            executionWorkspacePath: payload.workspacePath,
            isolation: 'shared',
            agentTeams: false,
            agentTeamsOrigin: 'settings-default',
          },
        };
      }
      if (route === 'observe') {
        if (observeMode === 'fail') {
          const err = new Error('transient disconnect');
          err.code = 'MCP_TRANSPORT_LOST';
          throw err;
        }
        return {
          ok: true,
          reason: 'ready',
          state: 'awaiting-host-review',
          actionable: true,
          terminal: true,
          task: { taskId: 'task-mcp-1', state: 'awaiting-host-review' },
        };
      }
      if (route === 'result') {
        return {
          ok: true,
          task: {
            taskId: payload.taskId,
            state: 'awaiting-host-review',
            diff: {
              fileCount: 1,
              files: [{ path: 'src/a.js', status: 'M' }],
              patchText: '+++ huge diff content +++',
            },
          },
        };
      }
      throw new Error(`unexpected route ${route}`);
    },
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

  // 1. autoPreflight stops without submitting when blocked.
  preflightIso = 'block';
  const blockedRes = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'delegate_submit',
      arguments: { workspacePath: '/repo', prompt: 'fix', autoPreflight: true, wait: true },
    },
  });
  const blockedBody = JSON.parse(blockedRes.result.content[0].text);
  assert.equal(blockedBody.ok, true);
  assert.equal(blockedBody.submitted, false);
  assert.equal(blockedBody.preflight.isolation, 'block');
  assert.deepEqual(calls.map((c) => c.route), ['preflight']);

  calls.length = 0;
  dirty = true;
  const dirtyReply = await server.handle({
    jsonrpc: '2.0', id: 12, method: 'tools/call',
    params: { name: 'delegate_submit', arguments: { workspacePath: '/repo', prompt: 'fix', autoPreflight: true, wait: true } },
  });
  const dirtyBody = JSON.parse(dirtyReply.result.content[0].text);
  assert.equal(dirtyBody.submitted, false);
  assert.equal(dirtyBody.preflight.reason, 'PREFLIGHT_DIRTY_REPOSITORY');
  assert.deepEqual(dirtyBody.preflight.facts.changedPaths, ['draft.txt']);
  assert.deepEqual(calls.map((c) => c.route), ['preflight']);

  // 2. autoPreflight + wait submits and waits in ONE MCP call.
  calls.length = 0;
  dirty = false;
  preflightIso = 'shared';
  observeMode = 'ready';
  const combinedRes = await server.handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'delegate_submit',
      arguments: { workspacePath: '/repo', prompt: 'fix', autoPreflight: true, wait: true },
    },
  });
  const combinedBody = JSON.parse(combinedRes.result.content[0].text);
  assert.equal(combinedBody.ok, true);
  assert.equal(combinedBody.submitted, true);
  assert.equal(combinedBody.reason, 'ready');
  assert.equal(combinedBody.submitReceipt.taskId, 'task-mcp-1');
  assert.equal(combinedBody.submitReceipt.executionWorkspacePath, '/repo');
  assert.deepEqual(calls.map((c) => c.route), ['preflight', 'submit', 'observe']);
  assert.equal(calls[1].payload.autoPreflight, true, 'admission must also enforce automatic preflight');
  assert.equal('wait' in calls[1].payload, false, 'MCP-only flag must be stripped before plane');

  // 3. wait: true preserves submitReceipt + taskId if follow-up wait fails after submit succeeded.
  calls.length = 0;
  observeMode = 'fail';
  const errWaitRes = await server.handle({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'delegate_submit',
      arguments: { workspacePath: '/repo', prompt: 'fix', wait: true },
    },
  });
  assert.notEqual(errWaitRes.result.isError, true);
  const errWaitBody = JSON.parse(errWaitRes.result.content[0].text);
  assert.equal(errWaitBody.submitted, true);
  assert.equal(errWaitBody.taskId, 'task-mcp-1');
  assert.equal(errWaitBody.submitReceipt.taskId, 'task-mcp-1');
  assert.equal(errWaitBody.waitError.code, 'MCP_TRANSPORT_LOST');

  // 4. delegate_result with includeDiff: false strips patchText while keeping files & counts.
  calls.length = 0;
  const slimRes = await server.handle({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'delegate_result',
      arguments: { taskId: 'task-mcp-1', includeDiff: false },
    },
  });
  const slimBody = JSON.parse(slimRes.result.content[0].text);
  assert.equal(slimBody.task.diff.patchText, '');
  assert.equal(slimBody.task.diff.patchOmitted, true);
  assert.equal(slimBody.task.diff.omittedByRequest, true);
  assert.equal(slimBody.task.diff.fileCount, 1);
  assert.equal('includeDiff' in calls[0].payload, false);

  // 5. Validation refuses waitSeconds without wait: true and rejects retired allowShared/reuseWorktreeFromTaskId.
  const bad1 = await server.handle({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'delegate_submit', arguments: { workspacePath: '/repo', prompt: 'x', waitSeconds: 60 } },
  });
  assert.equal(bad1.result.isError, true);
  assert.equal(JSON.parse(bad1.result.content[0].text).error.code, 'MCP_ARGUMENT_REQUIRED');

  const bad2 = await server.handle({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'delegate_submit', arguments: { workspacePath: '/repo', prompt: 'x', allowShared: true } },
  });
  assert.equal(bad2.result.isError, true);
  assert.equal(JSON.parse(bad2.result.content[0].text).error.code, 'MCP_ARGUMENT_UNKNOWN');
});

test('MCP delegate_submit cancels without calling submit when aborted before or during autoPreflight', async () => {
  const routes = [];
  let preflightSignal = null;
  let preflightStartedResolve;
  let releasePreflight;
  const preflightStarted = new Promise((resolve) => { preflightStartedResolve = resolve; });
  const preflightGate = new Promise((resolve) => { releasePreflight = resolve; });

  const server = createMcpServer({
    callExecution: async (route, payload, ctx) => {
      routes.push(route);
      if (route === 'preflight') {
        preflightSignal = ctx?.signal ?? null;
        preflightStartedResolve();
        await preflightGate;
        // Even if the underlying preflight transport ignores signal and resolves, submit must not run.
        return { ok: true, isolation: 'shared', reason: 'PREFLIGHT_CLEAN_REPOSITORY' };
      }
      if (route === 'submit') {
        return { ok: true, task: { taskId: 'task-should-not-submit', state: 'pending', sourcePath: payload.workspacePath } };
      }
      throw new Error(`unexpected route ${route}`);
    },
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

  // 1. Cancel while preflight is still in flight.
  const c1 = new AbortController();
  const req1 = server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_submit', arguments: { workspacePath: '/repo', prompt: 'fix', autoPreflight: true, wait: true } },
  }, { signal: c1.signal });
  await preflightStarted;
  assert.equal(preflightSignal, c1.signal, 'preflight must receive the request AbortSignal');
  const cancelErr = Object.assign(new Error('the request was cancelled by the host'), {
    name: 'AbortError',
    code: 'MCP_REQUEST_CANCELLED',
  });
  c1.abort(cancelErr);
  releasePreflight();
  const res1 = await req1;
  assert.equal(res1.result.isError, true);
  assert.equal(JSON.parse(res1.result.content[0].text).error.code, 'MCP_REQUEST_CANCELLED');
  assert.deepEqual(routes, ['preflight'], 'submit must never be called after cancellation during preflight');

  // 2. Already-aborted request does not invoke preflight or submit at all.
  routes.length = 0;
  const c2 = new AbortController();
  c2.abort(cancelErr);
  const res2 = await server.handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'delegate_submit', arguments: { workspacePath: '/repo', prompt: 'fix', autoPreflight: true } },
  }, { signal: c2.signal });
  assert.equal(res2.result.isError, true);
  assert.equal(JSON.parse(res2.result.content[0].text).error.code, 'MCP_REQUEST_CANCELLED');
  assert.deepEqual(routes, []);
});

test('worker-prompt, layered rules, and Antigravity test5 upgrade recognition align with test6 design', async () => {
  const prompt = buildWorkerPrompt({ taskId: 't-1', prompt: 'Fix pricing', workspacePath: '/repo', isolation: 'shared', sandboxMode: 'workspace-write' });
  assert.match(prompt, /Use only a runtime-permitted OS temporary directory for scratch scripts, probes, caches and logs\./u);
  assert.match(prompt, /any leftover scratch files/u);
  assert.match(prompt, /Run the complete project-native tests/u);

  const codex = codexRuleText().replace(/\s+/gu, ' ');
  assert.match(codex, /PREFLIGHT_DIRTY_REPOSITORY/u);
  assert.doesNotMatch(codex, /reuseWorktreeFromTaskId/u);
  assert.match(codex, /delegate_decision/u);
  assert.match(codex, /delegate_question_answer/u);
  assert.doesNotMatch(codex, /mcp__dsh_delegate__delegate_permission_decide/u);
  assert.match(codex, /includeDiff: false/u);
  assert.match(codex, /Do NOT invent adversarial out-of-spec fuzz probes/u);
  assert.match(codex, /returns `submitted: true` with `waitError`/u);

  // Exact published 1.9.3 Codex SKILL.md LF & CRLF digests are registered for seamless upgrade.
  for (const sha of [
    '2b195109056f36b38b0797e196f71832b9f45ed211ecc5ec48339ed8a60104ac',
    '57f7ce378a40a9f0b9f32c8f3dc170fe0de788db46e41441e2ce3fbcdee92d00',
  ]) {
    assert.ok(KNOWN_SKILL_TEMPLATES.some((entry) => entry.version === '1.9.3' && entry.sha256 === sha));
  }

  // Antigravity installer starts clean as not-installed in an empty home.
  const root = await makeTempDir();
  const restore = useDirectoryClassifier(async (paths) => {
    const kinds = new Map();
    for (const p of paths) {
      let info = null;
      try { info = lstatSync(p); } catch { info = null; }
      if (info === null) kinds.set(p, 'missing');
      else if (info.isSymbolicLink()) kinds.set(p, 'link');
      else if (info.isDirectory()) kinds.set(p, 'directory');
      else kinds.set(p, 'other');
    }
    return kinds;
  });
  try {
    const agyHome = join(root, 'agy');
    await mkdir(agyHome, { recursive: true });
    const dshHome = join(root, 'dsh');
    await mkdir(dshHome, { recursive: true });
    const status = await readAntigravityStatus({ antigravityHome: agyHome, env: { DSH_HOME: dshHome } });
    assert.equal(status.plugin.state, 'not-installed');
  } finally {
    restore();
    await cleanup(root);
  }
});

test('compact delegate_result over 6000 bytes retains passed checks, counts, thresholds, snapshot, and known error details', async () => {
  const snapshotDigest = 'a'.repeat(64);
  const longFiles = Array.from({ length: 120 }, (_, i) => ({ path: `src/module-${i}/nested/component-${i}.mjs`, additions: 10, deletions: 2 }));
  const hugeText = 'Detailed worker transcript output. '.repeat(200);
  const checks = [
    {
      command: 'node --test tests/acceptance/phase1.test.mjs tests/acceptance/phase2.test.mjs',
      cwd: '.',
      status: 'passed',
      exitCode: 0,
      passed: 32,
      failed: 0,
      skipped: 0,
      total: 32,
      minPassed: 1,
      maxSkipped: 0,
      countSource: 'node-test',
      sandboxEnforcement: 'partial',
    },
    {
      command: 'python -m pytest -q tests/test_napoleon.py',
      cwd: 'tests',
      status: 'blocked',
      exitCode: 3,
      passed: null,
      skipped: null,
      total: null,
      minPassed: 20,
      maxSkipped: 0,
      blockReason: 'sandbox-runner',
      diagnostic: 'pytest could not access its temporary directory (WinError 5)',
    },
  ];
  const server = createMcpServer({
    callExecution: async (route) => {
      if (route !== 'result') return { ok: true };
      return {
        ok: true,
        task: {
          taskId: 'task-compact-big',
          state: 'awaiting-host-review',
          sourcePath: 'E:\\TaskBridge\\fixture\\tsumiki-kanban',
          executionWorkspacePath: 'E:\\TaskBridge\\fixture\\tsumiki-kanban',
          isolation: 'shared',
          error: {
            code: 'JOB_VERIFICATION_BLOCKED',
            message: 'registered checks did not confirm the final delivery',
            details: { status: 'blocked', blockReason: 'sandbox-runner', minPassed: 20 },
          },
          diff: {
            fileCount: longFiles.length,
            files: longFiles,
            candidate: { digest: snapshotDigest },
            incremental: { status: 'captured', fileCount: 12 },
          },
          execution: {
            sessionId: 'sess-compact-1',
            outcome: 'completed',
            text: hugeText,
            usage: { inputTokens: 1000, outputTokens: 200 },
            observedFailures: [{
              command: 'npm run pre-commit',
              exitCode: 1,
              excerpt: 'AssertionError: fixture',
              latestBlockReason: 'sandbox-denied',
              latestBlockExcerpt: 'the user rejected escalating this command',
            }],
            handoff: {
              source: 'tool',
              completed: Array.from({ length: 20 }, (_, i) => `Completed step ${i}: ${'x'.repeat(120)}`),
              checks: ['node --test passed 32/32'],
              problems: [],
              needsHostDecision: [],
            },
            verification: {
              status: 'passed',
              source: 'host',
              snapshot: snapshotDigest,
              editsObserved: 8,
              testRuns: 2,
              lastTestExitCode: 0,
              gateRetries: 0,
              checks,
            },
          },
        },
      };
    },
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const res = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-compact-big', compact: true, includeDiff: false } },
  });
  assert.notEqual(res.result.isError, true);
  const rawJson = res.result.content[0].text;
  const body = JSON.parse(rawJson);
  assert.equal(body.ok, true);
  assert.equal(body.task.detailsOmitted, true);
  assert.ok(Buffer.byteLength(JSON.stringify(body.task)) <= 6000, `expected <= 6000B, got ${Buffer.byteLength(JSON.stringify(body.task))}`);
  assert.equal(body.task.execution.verification.snapshot, snapshotDigest);
  assert.equal(body.task.diff.candidate.digest, snapshotDigest);
  assert.equal(body.task.execution.verification.source, 'host');
  assert.equal(body.task.execution.observedFailures[0].latestBlockReason, 'sandbox-denied');
  assert.match(body.task.execution.observedFailures[0].latestBlockExcerpt, /rejected escalating/u);
  assert.equal(body.task.execution.verification.checks.length, 2, 'must preserve passed AND non-passed checks');
  const [passedCheck, blockedCheck] = body.task.execution.verification.checks;
  assert.equal(passedCheck.status, 'passed');
  assert.equal(passedCheck.exitCode, 0);
  assert.equal(passedCheck.passed, 32);
  assert.equal(passedCheck.total, 32);
  assert.equal(passedCheck.skipped, 0);
  assert.equal(passedCheck.minPassed, 1);
  assert.equal(passedCheck.maxSkipped, 0);
  assert.equal(passedCheck.countSource, 'node-test');
  assert.equal(blockedCheck.status, 'blocked');
  assert.equal(blockedCheck.exitCode, 3);
  assert.equal(blockedCheck.blockReason, 'sandbox-runner');
  assert.equal(blockedCheck.minPassed, 20);
  assert.equal(body.task.error.details.status, 'blocked');
  assert.equal(body.task.error.details.blockReason, 'sandbox-runner');
  assert.equal(body.task.error.details.minPassed, 20);
});

test('passed verification checks retain registered minPassed and maxSkipped through HistoryStore', async (t) => {
  const fx = await verificationFixture(t, { wrapCheck: (argv) => ({ argv, enforcement: 'full' }) });
  const task = await fx.start([{ ...VERIFIED_FIXTURE_CHECK, minPassed: 1, maxSkipped: 0 }]);
  assert.equal(task.state, 'awaiting-host-review');
  const [row] = await new HistoryStore(join(fx.root, 'data')).load();
  const [check] = row.execution.verification.checks;
  assert.equal(check.status, 'passed');
  assert.equal(check.passed, 1);
  assert.equal(check.minPassed, 1);
  assert.equal(check.maxSkipped, 0);
});

test('providerFailureOf extracts clean recoveryHint from WorkBuddy JSON 503 and preserves Retry-After authority', () => {
  const now = 1_700_000_000_000;
  const workbuddyMsg = 'SERVER: 503: {"code":503,"message":"无可用账号: 账号池暂时不可用，最早恢复=2026-12-03 18:27:32","type":"no_available_account"}';
  const parsed = providerFailureOf(new Error(workbuddyMsg), { providerRoute: 'workbuddy', model: 'glm-5' }, now);
  assert.equal(parsed.kind, 'pool-unavailable');
  assert.equal(parsed.httpStatus, 503);
  assert.equal(parsed.providerCode, 'no_available_account');
  assert.equal(parsed.recoveryHint, '最早恢复=2026-12-03 18:27:32');
  assert.equal(parsed.recoveryTimeConfirmed, false);
  assert.equal(parsed.retryAllowedAt, now + 5 * 60_000);

  // Truncated/malformed JSON fallback still stops before JSON quotes/braces
  const malformed = 'SERVER: 503: {"code":503,"message":"无可用账号，最早恢复=2026-12-03 18:27:32","type":"no_available_account"';
  const fallback = providerFailureOf(new Error(malformed), null, now);
  assert.equal(fallback.kind, 'pool-unavailable');
  assert.equal(fallback.recoveryHint, '最早恢复=2026-12-03 18:27:32');
  assert.equal(fallback.recoveryTimeConfirmed, false);

  // Retry-After alone confirms the retry timestamp
  const withRetryAfter = providerFailureOf({
    message: workbuddyMsg,
    response: { status: 503, headers: { 'retry-after': '120' } },
  }, null, now);
  assert.equal(withRetryAfter.recoveryHint, '最早恢复=2026-12-03 18:27:32');
  assert.equal(withRetryAfter.recoveryTimeConfirmed, true);
  assert.equal(withRetryAfter.retryAllowedAt, now + 120_000);
});

test('reverifyDelivery uses host execution only when standing full-access, current override, and registered plan all match', async (t) => {
  let confineCalls = 0;
  const fx = await createSharedEngineFixture({
    files: {
      'value.cjs': FIXTURE_SOURCE,
      'value.test.cjs': "const test = require('node:test');\nconst assert = require('node:assert/strict');\n"
        + "test('ok', () => assert.equal(require('./value.cjs'), 'after'));\n",
      'extra.test.cjs': "const test = require('node:test');\nconst assert = require('node:assert/strict');\n"
        + "test('extra', () => assert.equal(1 + 1, 2));\n",
    },
    onTurn({ cwd }) {
      writeFileSync(join(cwd, 'value.cjs'), FIXTURE_DELIVERY);
      writeFileSync(join(cwd, 'scratch-probe.txt'), 'probe\n');
    },
    sandbox: {
      confine(argv) {
        confineCalls += 1;
        return { argv, enforcement: 'full' };
      },
    },
  });
  t.after(() => cleanup(fx.root));
  await fx.settings.setProjectOverride(fx.sourcePath, { sandboxMode: 'danger-full-access' });

  const planA = [{ argv: ['node', '--test', 'value.test.cjs'], minPassed: 1, maxSkipped: 0 }];
  const planB = [{ argv: ['node', '--test', 'extra.test.cjs'], minPassed: 1, maxSkipped: 0 }];

  // 1) Registered full-access task persists registeredPlanDigest; after host removes scratch file,
  //    reverify with the same registered plan runs on host, updates candidate digest, and accepts cleanly.
  const fullTask = await fx.waitReady((await fx.engine.start({
    connectionId: 'local-mcp',
    workspacePath: fx.sourcePath,
    prompt: 'deliver value',
    verificationPlan: planA,
  })).taskId);
  assert.equal(fullTask.state, 'awaiting-host-review');
  assert.equal(fullTask.execution.verification.source, 'host');
  assert.equal(confineCalls, 0);
  const [stored] = await new HistoryStore(join(fx.root, 'data')).load();
  assert.ok(stored.execution.verification.registeredPlanDigest, 'registeredPlanDigest must persist in history');

  const oldCandidate = fullTask.diff.candidate.digest;
  await unlink(join(fx.sourcePath, 'scratch-probe.txt'));

  // A different unregistered plan must NOT run on host even while danger-full-access is active.
  const differentPlan = await fx.engine.reverifyDelivery({
    taskId: fullTask.taskId,
    connectionId: 'local-mcp',
    verificationPlan: planB,
  });
  assert.equal(differentPlan.status, 'passed');
  assert.equal(confineCalls, 1, 'unregistered plan on reverify must stay confined');
  assert.notEqual(differentPlan.candidate, oldCandidate);

  // Re-adding scratch file and cleaning again, then reverifying with the ORIGINAL registered plan runs on host!
  await writeFile(join(fx.sourcePath, 'scratch-probe-2.txt'), 'probe2\n');
  const hostReverify = await fx.engine.reverifyDelivery({
    taskId: fullTask.taskId,
    connectionId: 'local-mcp',
    verificationPlan: planA,
  });
  assert.equal(hostReverify.status, 'passed');
  assert.equal(confineCalls, 1, 'matching registered plan under active danger-full-access uses host executor');
  assert.equal(fx.engine.get(fullTask.taskId, { connectionId: 'local-mcp' }).execution.verification.source, 'host');
  await unlink(join(fx.sourcePath, 'scratch-probe-2.txt'));

  // Revoking project override drops host execution even for the registered plan!
  await fx.settings.setProjectOverride(fx.sourcePath, null);
  const afterRevoke = await fx.engine.reverifyDelivery({
    taskId: fullTask.taskId,
    connectionId: 'local-mcp',
    verificationPlan: planA,
  });
  assert.equal(afterRevoke.status, 'passed');
  assert.equal(confineCalls, 2, 'revoked project override must fall back to confined execution');

  // Accepting requires the fresh reverified digest persisted by the engine.
  await assert.rejects(() => fx.engine.recordHostReview({
    taskId: fullTask.taskId, connectionId: 'local-mcp', decision: 'accepted', note: 'stale', candidate: oldCandidate,
  }), { code: 'JOB_REVIEW_CANDIDATE_REQUIRED' });
  const accepted = await fx.engine.recordHostReview({
    taskId: fullTask.taskId, connectionId: 'local-mcp', decision: 'accepted', note: 'cleaned & reverified',
    candidate: afterRevoke.candidate,
  });
  assert.equal(accepted.hostAcceptance.state, 'accepted');
  assert.equal(accepted.hostAcceptance.accepted, true);
  assert.equal(accepted.reviewPersistence.durable, true);

  // 2) Ordinary dispatch (no registered verificationPlan) under danger-full-access must NEVER silently run reverify on host.
  await fx.settings.setProjectOverride(fx.sourcePath, { sandboxMode: 'danger-full-access' });
  const ordinaryTask = await fx.waitReady((await fx.engine.start({
    connectionId: 'local-mcp',
    workspacePath: fx.sourcePath,
    prompt: 'ordinary work',
  })).taskId);
  assert.equal(ordinaryTask.state, 'awaiting-host-review');
  assert.equal(ordinaryTask.permission.standingSandboxMode, 'danger-full-access');
  await unlink(join(fx.sourcePath, 'scratch-probe.txt'));
  const ordinaryReverify = await fx.engine.reverifyDelivery({
    taskId: ordinaryTask.taskId,
    connectionId: 'local-mcp',
    verificationPlan: planA,
  });
  assert.equal(ordinaryReverify.status, 'passed');
  assert.equal(confineCalls, 3, 'ordinary dispatch without registeredPlanDigest must stay confined during reverify');
});

test('a Windows Node before-hook spawn EPERM enters host verification while mixed hook EPERM + assertion stays failed',
  { skip: process.platform !== 'win32' }, async (t) => {
    const hookOutput = [
      'ℹ tests 2',
      'ℹ suites 1',
      'ℹ pass 0',
      'ℹ fail 0',
      'ℹ cancelled 2',
      'ℹ skipped 0',
      '✖ failing tests:',
      'test at value.test.cjs:4:1',
      '✖ case 1',
      '  \'test did not finish before its parent and was cancelled\'',
      'test at value.test.cjs:8:1',
      '✖ case 2',
      '  \'test did not finish before its parent and was cancelled\'',
      'test at value.test.cjs:1:1',
      '✖ before',
      '  Error: spawn EPERM',
      '    at ChildProcess.spawn (node:internal/child_process:441:11)',
      '    at TestHook.run (node:internal/test_runner/test:1214:15)',
    ].join('\n');
    const fx = await verificationFixture(t, { wrapCheck: () => simulatedCheck(hookOutput, 1) });
    const blocked = await fx.start();
    assert.equal(blocked.state, 'awaiting-host-verification');
    assert.equal(blocked.execution.verification.checks[0].blockReason, 'sandbox-runner');
    assert.equal(blocked.execution.verification.gateRetries, 0);

    const mixedOutput = `${hookOutput}\ntest at other.test.cjs:9:1\n✖ real failure\n  AssertionError: expected 1 to equal 2`;
    const fxMixed = await verificationFixture(t, { wrapCheck: () => simulatedCheck(mixedOutput, 1) });
    const failed = await fxMixed.start();
    assert.equal(failed.state, 'failed');
    assert.equal(failed.execution.verification.checks[0].status, 'failed');
  });
