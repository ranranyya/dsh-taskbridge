import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  ensureWindowsWorkspaceWriteOwner,
  icaclsOutputGrantsWriteOwner,
  isProtectedWindowsRoot,
  parseWhoamiUserCsv,
  resetWindowsAclCache,
} from '../src/workspace/windows-acl.js';
import { buildWorkerPrompt } from '../src/runtime/worker-prompt.js';
import { ensureWorkspace, prefixedWorkspaceTitle } from '../src/runtime/session-placement.js';
import { JobEngine } from '../src/jobs/engine.js';
import { normalizeObservedFailures } from '../src/jobs/delivery-report.js';
import { WorkspaceLocks } from '../src/workspace/locks.js';
import { SettingsService } from '../src/config/settings.js';
import {
  TaskMonitor,
  detectObservedEnvironmentBlocker,
  isOnlyNodeTestSpawnEperm,
  isVerificationTestCommand,
} from '../src/jobs/activity.js';
import { normalizeVerificationPlan, validateVerificationPlanPolicy } from '../src/runtime/verification.js';
import { validSettings } from './helpers/fakes.js';

test('parseWhoamiUserCsv parses account and SID cleanly', () => {
  const parsed = parseWhoamiUserCsv('"ran\\24615","S-1-5-21-1161946936-2776880189-1865766176-1001"\r\n');
  assert.deepEqual(parsed, {
    account: 'ran\\24615',
    sid: 'S-1-5-21-1161946936-2776880189-1865766176-1001',
  });
  assert.equal(parseWhoamiUserCsv('invalid output'), null);
});

test('icaclsOutputGrantsWriteOwner distinguishes direct WO/F from Modify, inherit-only, and Deny', () => {
  const user = { account: 'ran\\24615', sid: 'S-1-5-21-100-1001' };

  const modifyOnly = [
    'E:\\TaskBridge-Bench\\fixture\\tsumiki-kanban BUILTIN\\Administrators:(I)(F)',
    '                                           NT AUTHORITY\\Authenticated Users:(I)(M)',
  ].join('\r\n');
  assert.equal(icaclsOutputGrantsWriteOwner(modifyOnly, user), false);

  const directWo = [
    'E:\\TaskBridge-Bench\\fixture\\tsumiki-kanban ran\\24615:(WO)',
    '                                           NT AUTHORITY\\Authenticated Users:(I)(M)',
  ].join('\r\n');
  assert.equal(icaclsOutputGrantsWriteOwner(directWo, user), true);

  const directFull = [
    'C:\\Users\\24615\\repo ran\\24615:(I)(OI)(CI)(F)',
  ].join('\r\n');
  assert.equal(icaclsOutputGrantsWriteOwner(directFull, user), true);

  const inheritOnlyWo = [
    'E:\\TaskBridge-Bench\\fixture ran\\24615:(CI)(IO)(WO)',
  ].join('\r\n');
  assert.equal(icaclsOutputGrantsWriteOwner(inheritOnlyWo, user), false);

  const denyWo = [
    'E:\\TaskBridge-Bench\\fixture\\repo ran\\24615:(DENY)(WO)',
  ].join('\r\n');
  assert.equal(icaclsOutputGrantsWriteOwner(denyWo, user), false);
});

test('isProtectedWindowsRoot blocks drive roots and SystemRoot', () => {
  assert.equal(isProtectedWindowsRoot('E:\\'), true);
  assert.equal(isProtectedWindowsRoot('C:\\Windows'), true);
  assert.equal(isProtectedWindowsRoot('C:\\Windows\\System32'), true);
  assert.equal(isProtectedWindowsRoot('E:\\TaskBridge-Bench\\fixture\\tsumiki-kanban'), false);
});

test('ensureWindowsWorkspaceWriteOwner checks the owner SID before granting only WO and rechecks the ACL on reuse', async () => {
  resetWindowsAclCache();
  const repo = 'E:\\TaskBridge-Bench\\fixture\\repo [literal]';
  const calls = [];
  let granted = false;
  const execFile = async (executable, args, options) => {
    assert.ok(win32.isAbsolute(executable));
    const cmd = win32.basename(executable);
    calls.push([cmd, ...args.slice(0, cmd === 'powershell.exe' ? 4 : undefined)]);
    if (cmd === 'whoami.exe') {
      return { stdout: '"ran\\24615","S-1-5-21-100-1001"\r\n' };
    }
    if (cmd === 'powershell.exe') {
      assert.match(args[4], /GetAccessControl\(\$env:TASKBRIDGE_WORKSPACE_ACL_PATH,/u);
      assert.equal(options.env.TASKBRIDGE_WORKSPACE_ACL_PATH, repo);
      return { stdout: 'S-1-5-21-100-1001\r\n' };
    }
    if (cmd === 'icacls.exe' && args.length === 1) {
      const rule = granted ? 'ran\\24615:(WO)' : 'NT AUTHORITY\\Authenticated Users:(I)(M)';
      return { stdout: `${repo} ${rule}\r\n` };
    }
    if (cmd === 'icacls.exe' && args[1] === '/grant') {
      granted = true;
      return { stdout: 'Successfully processed 1 files; Failed processing 0 files\r\n' };
    }
    throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`);
  };

  const options = { platform: 'win32', execFile, isDirectory: () => true };
  const first = await ensureWindowsWorkspaceWriteOwner(repo, options);
  assert.equal(first.status, 'granted');
  assert.deepEqual(calls, [
    ['whoami.exe', '/user', '/fo', 'csv', '/nh'],
    ['icacls.exe', repo],
    ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command'],
    ['icacls.exe', repo, '/grant', '*S-1-5-21-100-1001:(WO)'],
  ]);

  assert.equal((await ensureWindowsWorkspaceWriteOwner(repo, options)).status, 'already-granted');
  assert.deepEqual(calls.slice(4), [['icacls.exe', repo]]);
  granted = false;
  assert.equal((await ensureWindowsWorkspaceWriteOwner(repo, options)).status, 'granted');
  assert.deepEqual(calls.slice(5), calls.slice(1, 4));
});

test('ensureWindowsWorkspaceWriteOwner skips directories owned by another SID even when icacls could grant', async () => {
  const repo = 'E:\\Shared\\repo';
  const calls = [];
  const result = await ensureWindowsWorkspaceWriteOwner(repo, {
    platform: 'win32',
    currentUser: { account: 'ran\\24615', sid: 'S-1-5-21-100-1001' },
    isDirectory: () => true,
    execFile: async (executable, args) => {
      const name = win32.basename(executable);
      calls.push([name, args[0]]);
      if (name === 'powershell.exe') return { stdout: 'S-1-5-32-544\r\n' };
      return { stdout: `${repo} BUILTIN\\Administrators:(F)\r\n` };
    },
  });
  assert.deepEqual(result, { status: 'skipped', reason: 'owner-mismatch', path: repo });
  assert.deepEqual(calls, [['icacls.exe', repo], ['powershell.exe', '-NoLogo']]);
});

test('ensureWindowsWorkspaceWriteOwner fails open when icacls returns Access Denied', async () => {
  resetWindowsAclCache();
  const warnings = [];
  const execFile = async (executable, args) => {
    const cmd = win32.basename(executable);
    if (cmd === 'whoami.exe') return { stdout: '"ran\\24615","S-1-5-21-100-1001"\r\n' };
    if (cmd === 'powershell.exe') return { stdout: 'S-1-5-21-100-1001\r\n' };
    if (cmd === 'icacls.exe' && args.length === 1) {
      return { stdout: 'E:\\Locked\\repo BUILTIN\\Administrators:(F)\r\n' };
    }
    const err = new Error('Access is denied');
    err.stderr = 'E:\\Locked\\repo: Access is denied.';
    throw err;
  };
  const result = await ensureWindowsWorkspaceWriteOwner('E:\\Locked\\repo', {
    platform: 'win32',
    execFile,
    isDirectory: () => true,
    logger: { warn: (msg) => warnings.push(msg) },
  });
  assert.equal(result.status, 'failed');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /could not auto-grant Windows \(WO\)/u);
});

test('buildWorkerPrompt puts [TaskBridge] title on line 1 for new tasks while keeping continuation prefix', () => {
  const withTitle = buildWorkerPrompt({
    taskId: 'task-1',
    title: '修复 Croner 跨周范围\n并补充单测',
    prompt: 'Fix range logic',
    workspacePath: 'E:\\repo',
    isolation: 'shared',
  });
  const firstLines = withTitle.split('\n');
  assert.equal(firstLines[0], '[TaskBridge] 修复 Croner 跨周范围 并补充单测');
  assert.equal(firstLines[1], 'You are a delegated worker.');

  const withoutTitle = buildWorkerPrompt({
    taskId: 'task-2',
    prompt: 'Fix range logic',
    workspacePath: 'E:\\repo',
    isolation: 'shared',
  });
  assert.equal(withoutTitle.split('\n')[0], 'You are a delegated worker.');

  const cont = buildWorkerPrompt({
    taskId: 'task-3',
    title: '修复测试断言',
    prompt: 'Adjust expected dates',
    workspacePath: 'E:\\repo',
    isolation: 'shared',
    continuation: true,
    continueFromTaskId: 'task-1',
  });
  assert.equal(cont.split('\n')[0], 'Continue as the delegated worker in this session.');
  assert.match(cont, /^Task: 修复测试断言$/mu);
});

test('ensureWorkspace prefixes newly created Workspaces with TaskBridge · <repo> and leaves existing ones untouched', async () => {
  assert.equal(prefixedWorkspaceTitle('E:\\TaskBridge-Bench\\fixture\\croner-s1'), 'TaskBridge · croner-s1');
  assert.equal(prefixedWorkspaceTitle('/tmp/my-repo/'), 'TaskBridge · my-repo');
  assert.equal(prefixedWorkspaceTitle('E:\\'), null);

  const renames = [];
  const controller = {
    create: async ({ path }) => ({
      workspace: { workspaceId: 'ws-1', path, title: 'croner-s1' },
      created: true,
    }),
    rename: async (req) => {
      renames.push(req);
      if (req.title === 'TaskBridge · croner-s1') {
        const err = new Error('conflict');
        err.code = 'workspace/name-conflict';
        throw err;
      }
      return { workspace: { workspaceId: req.workspaceId, title: req.title } };
    },
  };

  const created = await ensureWorkspace(controller, 'E:\\TaskBridge-Bench\\fixture\\croner-s1', {
    renameOnCreate: true,
    taskId: 'task-abcdef123456',
  });
  assert.equal(created.workspaceTitle, 'TaskBridge · croner-s1 · 123456');
  assert.equal(renames.length, 2);

  const existingRenames = [];
  const existingController = {
    create: async ({ path }) => ({
      workspace: { workspaceId: 'ws-2', path, title: 'My Custom Name' },
      created: false,
    }),
    rename: async (req) => {
      existingRenames.push(req);
      return { workspace: { workspaceId: req.workspaceId, title: req.title } };
    },
  };
  const existing = await ensureWorkspace(existingController, 'E:\\projects\\croner-s1', {
    renameOnCreate: true,
    taskId: 'task-999',
  });
  assert.equal(existing.workspaceTitle, 'My Custom Name');
  assert.equal(existingRenames.length, 0);
});

test('JobEngine.archiveAcceptedSession archives on accepted and ignores active shared sessions or archive failures', async () => {
  const archived = [];
  const engine = new JobEngine({
    workspaces: {
      archiveSession: async (sessionId) => {
        archived.push(sessionId);
      },
    },
  });

  const ok = await engine.archiveAcceptedSession({
    taskId: 'task-done',
    execution: { sessionId: 'session-123' },
  });
  assert.equal(ok, true);
  assert.deepEqual(archived, [{ sessionId: 'session-123' }]);

  // Another live non-terminal task sharing the same session prevents premature archival.
  engine.tasks.set('task-live', {
    taskId: 'task-live',
    state: 'running',
    execution: { sessionId: 'session-busy' },
  });
  const skipped = await engine.archiveAcceptedSession({
    taskId: 'task-old',
    execution: { sessionId: 'session-busy' },
  });
  assert.equal(skipped, false);
  assert.deepEqual(archived, [{ sessionId: 'session-123' }]);

  // Host archive failure never throws.
  const failingEngine = new JobEngine({
    workspaces: {
      archiveSession: async () => {
        throw new Error('host busy');
      },
    },
  });
  const failed = await failingEngine.archiveAcceptedSession({
    taskId: 'task-err',
    execution: { sessionId: 'session-err' },
  });
  assert.equal(failed, false);
});

test('JobEngine.writeReview auto-archives only on accepted decision and never on changes-requested', async () => {
  const archived = [];
  const saved = [];
  const engine = new JobEngine({
    history: {
      save: async (row) => { saved.push(row); },
    },
    workspaces: {
      archiveSession: async (sessionId) => { archived.push(sessionId); },
    },
  });

  const makeTask = (taskId, sessionId) => ({
    taskId,
    connectionId: 'local-mcp',
    state: 'awaiting-host-review',
    phase: 'awaiting-host-review',
    title: 'Demo',
    sourcePath: 'E:\\repo',
    executionPath: 'E:\\repo',
    isolation: 'shared',
    effective: { worker: { isolation: 'shared' } },
    route: {},
    execution: { sessionId, outcome: 'completed', text: 'done' },
    diff: { fileCount: 0, candidate: { digest: 'abc' } },
    native: { started: true, settled: true },
    hostAcceptance: null,
    runId: null,
  });

  const reworkTask = makeTask('task-rework', 'session-rework');
  engine.tasks.set(reworkTask.taskId, reworkTask);
  await engine.recordHostReview({
    connectionId: 'local-mcp',
    taskId: reworkTask.taskId,
    decision: 'changes-requested',
    note: 'Please fix failing test',
  });
  assert.deepEqual(archived, [], 'changes-requested must NOT archive the session');

  const okTask = makeTask('task-accept', 'session-accept');
  engine.tasks.set(okTask.taskId, okTask);
  await engine.recordHostReview({
    connectionId: 'local-mcp',
    taskId: okTask.taskId,
    decision: 'accepted',
    note: 'All checks passed',
  });
  assert.deepEqual(archived, [{ sessionId: 'session-accept' }], 'accepted must auto-archive the session');
  assert.equal(saved.length, 2);
});

test('detectObservedEnvironmentBlocker classifies DSH sandbox denials, escalation refusals, and tsx/esbuild spawn EPERM', () => {
  assert.equal(
    detectObservedEnvironmentBlocker(
      '[sandbox: file access denied under workspace-write mode]\n[exit code: 1]',
      1,
      [],
    ),
    'sandbox-denied',
  );
  assert.equal(
    detectObservedEnvironmentBlocker(
      'Error: the user rejected escalating this command to "danger-full-access"; it stays denied, so stop and explain instead of working around it',
      1,
      [],
    ),
    'sandbox-denied',
  );
  assert.equal(
    detectObservedEnvironmentBlocker(
      [
        '✖ test\\timezone.helpers.test.ts (0.5018ms)',
        '  Error: spawn EPERM',
        '      at ChildProcess.spawn (node:internal/child_process:420:11)',
        '      at ensureServiceIsRunning (node_modules/esbuild/lib/main.js:1992:29)',
        'ℹ fail 1',
      ].join('\n'),
      1,
      ['test\\timezone.helpers.test.ts (0.5018ms)', 'failing tests:'],
    ),
    'sandbox-runner',
  );
  // Real assertion failures must NEVER be masked as environment blockers.
  assert.equal(
    detectObservedEnvironmentBlocker(
      '✖ parses wrap-around range\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal\nℹ fail 1',
      1,
      ['parses wrap-around range'],
    ),
    null,
  );
});

test('isOnlyNodeTestSpawnEperm handles pure TAP EPERM and rejects mixed EPERM + TypeError or truncated summaries', () => {
  const pureTapEperm = [
    'TAP version 13',
    '# Subtest: test/a.test.ts',
    'not ok 1 - test/a.test.ts',
    '  ---',
    '  duration_ms: 14.1',
    "  location: 'E:\\\\repo\\\\test\\\\a.test.ts:1:1'",
    "  failureType: 'testCodeFailure'",
    "  error: 'spawn EPERM'",
    "  code: 'EPERM'",
    '  stack: |-',
    '    ChildProcess.spawn (node:internal/child_process:420:11)',
    '  ...',
    '1..1',
    '# tests 1',
    '# fail 1',
  ].join('\n');
  assert.equal(isOnlyNodeTestSpawnEperm(pureTapEperm), true);
  assert.equal(detectObservedEnvironmentBlocker(pureTapEperm, 1, []), 'sandbox-runner');

  const mixedTap = [
    'TAP version 13',
    'not ok 1 - test/a.test.ts',
    '  ---',
    "  location: 'E:\\\\repo\\\\test\\\\a.test.ts:1:1'",
    "  error: 'spawn EPERM'",
    "  code: 'EPERM'",
    '  stack: |-',
    '    ChildProcess.spawn (node:internal/child_process:420:11)',
    '  ...',
    'not ok 2 - test/b.test.ts',
    '  ---',
    "  location: 'E:\\\\repo\\\\test\\\\b.test.ts:1:1'",
    "  error: 'Cannot read properties of undefined'",
    "  name: 'TypeError'",
    '  stack: |-',
    '    TypeError: Cannot read properties of undefined',
    '  ...',
    '1..2',
    '# tests 2',
    '# fail 2',
  ].join('\n');
  assert.equal(isOnlyNodeTestSpawnEperm(mixedTap), false);
  assert.equal(detectObservedEnvironmentBlocker(mixedTap, 1, []), null);

  const mixedSpec = [
    '✖ test\\a.test.ts (10ms)',
    '✖ test\\b.test.ts (2ms)',
    'ℹ fail 2',
    '✖ failing tests:',
    'test at test\\a.test.ts:1:1',
    '✖ test\\a.test.ts (10ms)',
    '  Error: spawn EPERM',
    '      at ChildProcess.spawn (node:internal/child_process:420:11)',
    'test at test\\b.test.ts:1:1',
    '✖ test\\b.test.ts (2ms)',
    '  TypeError: boom during module load',
    '      at file:///E:/repo/test/b.test.ts:1:1',
  ].join('\n');
  assert.equal(isOnlyNodeTestSpawnEperm(mixedSpec), false);
  assert.equal(detectObservedEnvironmentBlocker(mixedSpec, 1, []), null);

  const truncatedSpec = [
    'ℹ fail 2',
    'test at test\\a.test.ts:1:1',
    '✖ test\\a.test.ts (10ms)',
    '  Error: spawn EPERM',
    '      at ChildProcess.spawn (node:internal/child_process:420:11)',
  ].join('\n');
  assert.equal(isOnlyNodeTestSpawnEperm(truncatedSpec), false);
});

test('Node spec and TAP distinguish loader EPERM from named tests under both isolation modes', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'tb-node-reporter-'));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const spawnFailure = [
    'const error = new Error("spawn EPERM");',
    'error.code = "EPERM";',
    'error.stack += "\\n    at ChildProcess.spawn (node:internal/child_process:420:11)";',
    'throw error;',
  ].join('\n');
  try {
    writeFileSync(join(cwd, 'loader.test.mjs'), spawnFailure);
    writeFileSync(join(cwd, 'bad-load.test.mjs'), 'throw new Error("fixture module failure");');
    writeFileSync(join(cwd, 'named.test.mjs'), [
      'test("application test", () => {',
      spawnFailure,
      '});',
      'import { test } from "node:test";',
    ].join('\n'));

    for (const reporter of ['spec', 'tap']) {
      const run = (isolation, ...files) => {
        const result = spawnSync(process.execPath, [
          '--test', '--test-reporter=' + reporter, '--test-isolation=' + isolation, ...files,
        ], { cwd, env, encoding: 'utf8' });
        assert.ifError(result.error);
        assert.equal(result.status, 1, result.stderr);
        return result.stdout + result.stderr;
      };
      for (const isolation of ['none', 'process']) {
        const load = run(isolation, 'loader.test.mjs');
        assert.equal(isOnlyNodeTestSpawnEperm(load), true, reporter + '/' + isolation);
        assert.equal(isOnlyNodeTestSpawnEperm(load, 2), false);
        assert.equal(isOnlyNodeTestSpawnEperm(load.replace(/^[#ℹ] fail \d+\r?$/gmu, '')), false);
        assert.equal(isOnlyNodeTestSpawnEperm(run(isolation, 'loader.test.mjs', 'bad-load.test.mjs')), false);
        assert.equal(isOnlyNodeTestSpawnEperm(run(isolation, 'named.test.mjs')), false);
      }
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('TaskMonitor reports the latest policy refusal and preserves real failure signals', () => {
  assert.equal(isVerificationTestCommand('npm run pre-commit'), true);
  assert.equal(isVerificationTestCommand('npm.cmd run pre-commit'), true);
  assert.equal(isVerificationTestCommand('npm run precommit'), true);
  assert.equal(isVerificationTestCommand('pnpm run ci'), true);

  const monitor = new TaskMonitor({ taskId: 'task-preserve', executionPath: 'E:\\repo' });
  monitor.observeVerification({ type: 'tool/call', data: { name: 'edit_file', callId: 'e1', arguments: '{}' } });

  // First run: real assertion failure.
  monitor.observeVerification({
    type: 'tool/call',
    data: { name: 'pwsh', callId: 't1', arguments: JSON.stringify({ command: 'npm run pre-commit' }) },
  });
  monitor.observeVerification({
    type: 'tool/result',
    data: {
      message: {
        toolCallId: 't1',
        isError: true,
        content: [{ type: 'text', text: '✖ range test\n  AssertionError: expected 1 to equal 2\nℹ fail 1\n[exit code: 1]' }],
      },
    },
  });
  assert.equal(monitor.verificationSummary().status, 'failed');

  // A policy refusal is the current test blocker.
  monitor.observeVerification({
    type: 'tool/call',
    data: { name: 'pwsh', callId: 't2', arguments: JSON.stringify({ command: 'npm run pre-commit' }) },
  });
  monitor.observeVerification({
    type: 'tool/result',
    data: {
      message: {
        toolCallId: 't2',
        isError: true,
        content: [{ type: 'text', text: 'Error: the user rejected escalating this command to "danger-full-access"; it stays denied' }],
      },
    },
  });
  assert.equal(monitor.verificationSummary().status, 'blocked');
  const gate = monitor.evaluateVerificationGate();
  assert.equal(gate.allow, true);
  assert.equal(gate.reason, 'environment-blocked');
  assert.equal(gate.summary.status, 'blocked');
  assert.equal(gate.summary.gateRetries, 0);
  const recorded = monitor.observedFailures();
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].blockReason, 'sandbox-denied');
  assert.match(recorded[0].excerpt, /rejected escalating/u);
  assert.deepEqual(normalizeObservedFailures(recorded), recorded);

  monitor.observeVerification({
    type: 'tool/call',
    data: { name: 'pwsh', callId: 't-nested', arguments: { command: 'npm run pre-commit' } },
  });
  monitor.observeVerification({
    type: 'tool/result',
    data: { message: { toolCallId: 't-nested', content: [{
      type: 'text', text: 'Inner check complete\n[exit code: 0]\nAssertionError: outer check failed\n[exit code: 1]',
    }] } },
  });
  assert.equal(monitor.verificationSummary().status, 'failed');

  // A passing rerun clears the real failure.
  monitor.observeVerification({
    type: 'tool/call',
    data: { name: 'pwsh', callId: 't3', arguments: JSON.stringify({ command: 'npm run pre-commit' }) },
  });
  monitor.observeVerification({
    type: 'tool/result',
    data: { message: { toolCallId: 't3', isError: false, content: [{ type: 'text', text: 'ℹ pass 10\nℹ fail 0\n[exit code: 0]' }] } },
  });
  assert.equal(monitor.verificationSummary().status, 'passed');
  assert.equal(monitor.observedFailures().length, 0);
});

const PASSING_SUITE = '# tests 8\n# pass 8\n# fail 0\n# skipped 0\n[exit code: 0]';
const SANDBOX_PREPARATION_ERROR = 'sandbox-local: windows-acl workspace grant failed: SetNamedSecurityInfoW failed (Win32 5)';

function verificationFixture(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'tb-observed-verification-'));
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({
    scripts: { test: 'tsx --test test/*.test.ts', 'pre-commit': 'npm run typecheck && npm test' },
  }));
  const monitor = new TaskMonitor({ taskId: 'observed-verification', executionPath: workspace });
  t.after(() => {
    monitor.dispose();
    rmSync(workspace, { recursive: true, force: true });
  });
  return { workspace, monitor };
}

function observeEdit(monitor, callId) {
  const path = 'worker-change.txt';
  monitor.onEvent({ type: 'tool/call', data: { name: 'edit_file', callId, arguments: { path } } });
  appendFileSync(join(monitor.task.executionPath, path), 'edit\n');
  monitor.onEvent({ type: 'tool/result', data: { message: { toolCallId: callId, isError: false, content: [] } } });
}

function observeShell(monitor, callId, command, text, { isError = false, ...args } = {}) {
  monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId, arguments: { command, ...args } } });
  monitor.onEvent({ type: 'tool/result', data: { message: { toolCallId: callId, isError, content: [{ text }] } } });
}

test('a successful outer command cannot confirm a compound test, and the direct rerun clears a proven failure', (t) => {
  const { monitor } = verificationFixture(t);
  const command = 'node --test; Write-Output "done"';
  observeShell(monitor, 'ambiguous', command, 'done\n[exit code: 0]');
  assert.equal(monitor.verificationSummary().status, 'untested');
  observeShell(monitor, 'failure', command, 'AssertionError: actual differs\n# fail 1\ndone\n[exit code: 0]');
  assert.equal(monitor.verificationSummary().status, 'failed');
  assert.equal(monitor.verificationSummary().lastTestExitCode, null);
  observeShell(monitor, 'direct', 'node --test', PASSING_SUITE);
  assert.equal(monitor.verificationSummary().status, 'passed');
});

test('an unsuccessful edit preserves verification and a concurrent real edit makes an earlier test stale', (t) => {
  const { monitor, workspace } = verificationFixture(t);
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({
    scripts: { 'pre-commit': 'npm run typecheck && npm test', test: 'node --test' },
  }));
  observeShell(monitor, 'first', 'npm.cmd run pre-commit', PASSING_SUITE);
  monitor.onEvent({ type: 'tool/call', data: { name: 'edit_file', callId: 'failed-edit', arguments: { path: 'missing.js' } } });
  monitor.onEvent({ type: 'tool/result', data: { message: { toolCallId: 'failed-edit', isError: true, content: [] } } });
  assert.equal(monitor.verificationSummary().status, 'passed');
  monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'old-run', arguments: { command: 'node --test' } } });
  observeEdit(monitor, 'real-edit');
  monitor.onEvent({ type: 'tool/result', data: { message: { toolCallId: 'old-run', content: [{ text: PASSING_SUITE }] } } });
  assert.equal(monitor.verificationSummary().status, 'stale');
  assert.equal(monitor.evaluateVerificationGate().allow, false);
  observeShell(monitor, 'node-ok', 'node --test', PASSING_SUITE);
  assert.equal(monitor.verificationSummary().status, 'passed');
});

test('a fresh passing suite supersedes previous failures and refusals', (t) => {
  const { monitor } = verificationFixture(t);
  const denial = 'The user rejected escalating this command';
  const wrapper = 'node --version; npm.cmd test';
  observeShell(monitor, 'refused1', wrapper, denial, { isError: true });
  observeShell(monitor, 'refused2', 'npm.cmd test 2>&1 | Select-Object -Last 40', denial, { isError: true });
  observeShell(monitor, 'refused3', 'npm.cmd test; if ($LASTEXITCODE -eq 0) { node "$env:TEMP/browser-check.mjs" }',
    denial, { isError: true });
  assert.equal(monitor.verificationSummary().status, 'blocked');
  observeShell(monitor, 'ok', 'npm.cmd test', PASSING_SUITE);
  assert.equal(monitor.verificationSummary().status, 'passed');
  assert.deepEqual(monitor.observedFailures(), []);
  const unrelated = 'cd elsewhere; npm.cmd test';
  observeShell(monitor, 'other', unrelated, denial, { isError: true });
  observeShell(monitor, 'failure', wrapper, '✖ failing check\nAssertionError: actual differs\n[exit code: 1]');
  assert.deepEqual(monitor.observedFailures().map((item) => item.command), [wrapper]);
  observeShell(monitor, 'ok2', 'npm.cmd test', PASSING_SUITE);
  assert.equal(monitor.verificationSummary().status, 'passed');
  assert.deepEqual(monitor.observedFailures(), []);
});

test('tests run only on temporary copies neither satisfy nor block repository verification', (t) => {
  const { monitor, workspace } = verificationFixture(t);
  observeEdit(monitor, 'edit');
  const probe = 'node --test --test-isolation=none "$env:TEMP/tsumiki-probe/phase2.test.mjs"';
  observeShell(monitor, 'probe-failed', probe, '✖ failed probe\nAssertionError: diff\n[exit code: 1]');
  observeShell(monitor, 'probe-passed', probe, PASSING_SUITE);
  assert.equal(monitor.verificationSummary().status, 'untested');
  assert.equal(monitor.verificationSummary().testRuns, 0);
  assert.deepEqual(monitor.observedFailures(), []);
  const shim = pathToFileURL(join(tmpdir(), 'tsumiki-probe', 'prototype-shim.mjs')).href;
  const shimmedSuite = `node --import "${shim}" --test --test-isolation=none`;
  const scratchHarness = `$p = "${join(tmpdir(), 'extra-probes.test.mjs')}"; Set-Content $p $source; ${shimmedSuite} $p`;
  observeShell(monitor, 'shim-failed', scratchHarness, '✖ temp assertion\nAssertionError: diff\n[exit code: 1]');
  observeShell(monitor, 'shim-passed', shimmedSuite, PASSING_SUITE);
  assert.equal(monitor.verificationSummary().status, 'untested');
  assert.equal(monitor.verificationSummary().testRuns, 0);
  assert.deepEqual(monitor.observedFailures(), []);
  assert.equal(isVerificationTestCommand(`npm.cmd test; ${shimmedSuite}`, workspace), true);

  observeShell(monitor, 'repo-pass', 'npm.cmd test', PASSING_SUITE);
  observeShell(monitor, 'late-probe', scratchHarness, '✖ temp probe\n[exit code: 1]');
  assert.equal(monitor.verificationSummary().status, 'passed');
  assert.equal(monitor.evaluateVerificationGate().summary.gateRetries, 0);
});

test('verification uses the reported npm exit code when PowerShell echo masks it', (t) => {
  const { monitor } = verificationFixture(t);
  const wrapped = 'npm.cmd test; echo "NPM_TEST_EXITCODE:$LASTEXITCODE"';
  observeShell(monitor, 'no-test-status', wrapped, PASSING_SUITE);
  assert.equal(monitor.verificationSummary().status, 'untested');
  observeShell(monitor, 'npm-failed', wrapped, '✖ required test\nAssertionError: mismatch\nNPM_TEST_EXITCODE:1\n[exit code: 0]');
  assert.equal(monitor.verificationSummary().lastTestExitCode, 1);
  assert.equal(monitor.verificationSummary().status, 'failed');
  assert.equal(monitor.observedFailures()[0].exitCode, 1);
  observeShell(monitor, 'direct-pass', 'npm.cmd test', PASSING_SUITE);
  assert.equal(monitor.verificationSummary().status, 'passed');
  assert.deepEqual(monitor.observedFailures(), []);
});

test('a stale full suite does not hide a test preparation failure or a rejected rerun', (t) => {
  const { monitor } = verificationFixture(t);
  observeShell(monitor, 'baseline', 'npm.cmd test', PASSING_SUITE);
  observeEdit(monitor, 'edit');
  const first = monitor.evaluateVerificationGate();
  assert.equal(first.summary.status, 'stale');
  assert.equal(first.allow, false);

  observeShell(monitor, 'blocked', 'npm.cmd test', SANDBOX_PREPARATION_ERROR, { isError: true });
  observeShell(monitor, 'rejected', 'npm.cmd run pre-commit', 'The user rejected escalating this command', { isError: true });
  const second = monitor.evaluateVerificationGate();
  assert.equal(second.summary.status, 'blocked');
  assert.equal(second.allow, true);
  assert.equal(second.summary.gateRetries, 1);
  assert.deepEqual(monitor.observedFailures().map((item) => item.blockReason), ['sandbox-denied']);
});

test('workspace sandbox preparation failures block after edits and expire on a newer success in the same sandbox', (t) => {
  const { workspace, monitor } = verificationFixture(t);
  observeShell(monitor, 'baseline', 'npm.cmd test', PASSING_SUITE);
  monitor.onEvent({ type: 'tool/call', data: { name: 'pwsh', callId: 'older-probe', arguments: { command: 'git status' } } });
  observeShell(monitor, 'status-error', 'git status', SANDBOX_PREPARATION_ERROR, { isError: true });
  monitor.onEvent({ type: 'tool/result', data: { callId: 'older-probe', exitCode: 0 } });
  observeEdit(monitor, 'edit');
  const first = monitor.evaluateVerificationGate();
  assert.equal(first.summary.status, 'blocked');
  assert.equal(first.allow, true);
  assert.equal(first.summary.gateRetries, 0);

  observeShell(monitor, 'test-acl', 'npm.cmd test', SANDBOX_PREPARATION_ERROR, { isError: true });
  observeShell(monitor, 'outside', 'git status', '[exit code: 0]', { cwd: join(workspace, '..') });
  observeShell(monitor, 'host', 'git status', '[exit code: 0]', { sandbox_permissions: 'danger-full-access' });
  assert.equal(monitor.verificationSummary().status, 'blocked');
  assert.equal(monitor.observedFailures()[0].blockReason, 'sandbox-preparation');

  observeShell(monitor, 'recovered', 'git status', '[exit code: 0]', { cwd: workspace });
  assert.equal(monitor.observedFailures().length, 0);
  assert.equal(monitor.verificationSummary().status, 'untested');
  assert.equal(monitor.evaluateVerificationGate().allow, false);
  observeShell(monitor, 'verified', 'npm.cmd test', PASSING_SUITE);
  assert.equal(monitor.verificationSummary().status, 'passed');
});

test('wrapped tsx tests observe current results and distinguish failures from sandbox errors', (t) => {
  const { monitor } = verificationFixture(t);
  const file = 'test/alternative-weekdays.test.ts';
  for (const wrapper of ['npx --no-install', 'pnpx -y', '& npx.cmd --yes']) {
    const command = `${wrapper} tsx --test ${file}`;
    assert.equal(isVerificationTestCommand(command), true);
  }
  assert.equal(isVerificationTestCommand('npx --no-install tsx app.ts'), false);
  const single = `npx --no-install tsx --test ${file}`;
  observeShell(monitor, 'baseline', 'npm.cmd test', PASSING_SUITE);
  observeEdit(monitor, 'edit');
  observeShell(monitor, 'partial', single, PASSING_SUITE);
  assert.equal(monitor.verificationSummary().status, 'passed');

  observeShell(monitor, 'failed', single, '✖ range test\nAssertionError: unexpected SetNamedSecurityInfoW result\n[exit code: 1]');
  assert.equal(monitor.verificationSummary().status, 'failed');
  assert.equal(monitor.evaluateVerificationGate().allow, false);
  observeShell(monitor, 'blocked', single, SANDBOX_PREPARATION_ERROR, { isError: true });
  assert.equal(monitor.observedFailures()[0].blockReason, 'sandbox-preparation');
  assert.equal(monitor.evaluateVerificationGate().allow, true);
  assert.equal(monitor.verificationSummary().status, 'blocked');

  observeShell(monitor, 'recovered', 'node --version', '[exit code: 0]');
  assert.deepEqual(monitor.observedFailures(), []);
  assert.equal(monitor.evaluateVerificationGate().allow, false);
  const outsideGlob = 'pnpx --yes tsx --test other/alternative-weekdays.test.ts';
  observeShell(monitor, 'outside-glob', outsideGlob, '✖ another test\nAssertionError: expected true\n[exit code: 1]');
  assert.deepEqual(monitor.observedFailures().map((item) => item.command), [outsideGlob]);
  observeShell(monitor, 'full', 'npm.cmd run pre-commit', PASSING_SUITE);
  assert.equal(monitor.verificationSummary().status, 'passed');
  assert.deepEqual(monitor.observedFailures(), []);
});

test('verification accepts new tools while refusing shell wrappers and explicit unauthorized operations', async (t) => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'taskbridge-checks-'));
  t.after(() => rmSync(workspacePath, { recursive: true, force: true }));
  const validate = (argv, cwd) => validateVerificationPlanPolicy(normalizeVerificationPlan([{ argv, cwd }]), { workspacePath });
  assert.deepEqual(await validate(['custom-tool', 'check', 'src']), { ok: true });
  assert.deepEqual(await validate(['npm', 'run', 'pre-commit']), { ok: true });
  assert.equal((await validate(['pwsh', '-File', 'verify.ps1'])).policyCode, 'POLICY_REJECT_SHELL_WRAPPER');
  assert.equal((await validate(['git', 'reset', '--hard'])).policyCode, 'POLICY_REJECT_GIT_MUTATION');
  assert.equal((await validate(['../elsewhere/custom-tool'])).policyCode, 'POLICY_REJECT_OUTSIDE_EXECUTABLE');
  assert.equal((await validate(['custom-tool', '--output=../elsewhere'])).policyCode, 'POLICY_REJECT_OUTSIDE_ARGUMENT');
  assert.equal((await validate(['custom-tool'], '../elsewhere')).policyCode, 'POLICY_REJECT_OUTSIDE_CWD');
});

test('JobEngine.admit guards ensureWorkspaceAcl under guardPreflight, propagates AbortSignal, and releases locks on timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-acl-timeout-'));
  try {
    const ws = join(dir, 'repo');
    mkdirSync(ws, { recursive: true });
    const settings = new SettingsService(join(dir, 'data'));
    await settings.replace(validSettings());
    const locks = new WorkspaceLocks();
    let observedSignal = null;
    const engine = new JobEngine({
      settings,
      locks,
      preflightTimeoutMs: 80,
      delegationEnabled: true,
      runGit: async (_cwd, args) => {
        const key = args.join(' ');
        if (key === '--version') return { stdout: 'git version 2.0.0\n', code: 0 };
        if (key === 'rev-parse --is-inside-work-tree') return { stdout: 'true\n', code: 0 };
        if (key === 'rev-parse --show-toplevel') return { stdout: `${_cwd}\n`, code: 0 };
        if (key === 'rev-parse --verify HEAD') return { stdout: `${'a'.repeat(40)}\n`, code: 0 };
        return { stdout: '', code: 0 };
      },
      providerRegistry: { async ensure(providers) { return { routes: new Map(providers.map((p) => [p.id, `${p.id}-native`])) }; } },
      llm: { async listModels() { return [{ id: 'deepseek-chat' }]; } },
      ensureWorkspaceAcl: async (_path, opts) => {
        observedSignal = opts?.signal ?? null;
        await new Promise(() => {});
      },
      logger: { info() {}, warn() {} },
    });

    await assert.rejects(
      () => engine.start({ connectionId: 'local-mcp', workspacePath: ws, prompt: 'test acl timeout' }),
      /exceeded its time budget during workspace-acl/iu,
    );
    assert.ok(observedSignal !== null, 'ensureWorkspaceAcl must receive the preflight AbortSignal');
    assert.equal(observedSignal.aborted, true, 'preflight timeout must abort the signal passed to ensureWorkspaceAcl');
    // Workspace lock must be released after preflight timeout.
    const lease = locks.acquire(ws, 'after-timeout');
    assert.ok(lease);
    locks.releaseAll();
    await engine.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
