import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_CLI_WAIT_SECONDS,
  EXIT,
  parseWaitArgs,
  readWaitConfig,
  runWaitCli,
} from '../bin/dsh-delegate-wait.js';
import { createMcpServer } from '../src/mcp/server.js';
import {
  ANTIGRAVITY_PLUGIN_NAME,
  controlWrapperKeyFor,
  readAntigravityStatus,
  refreshManagedAntigravityPlugin,
  renderControlWrapper,
  renderWaitWrapper,
  runAntigravityAction,
  waitWrapperKeyFor,
} from '../src/antigravity/installer.js';
import { buildWorkerPrompt } from '../src/runtime/worker-prompt.js';

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'taskbridge-agy-cli-wait-'));
  const agyHome = join(root, '.gemini', 'config');
  const dshHome = join(root, '.dsh');
  mkdirSync(agyHome, { recursive: true });
  return {
    root,
    agyHome,
    dshHome,
    env: {
      ANTIGRAVITY_CONFIG_DIR: agyHome,
      DSH_HOME: dshHome,
      DSH_DELEGATE_DISCOVERY_FILE: '',
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('parseWaitArgs validates identifiers, supports positional and --task forms, and ignores empty wrapper slots', () => {
  assert.deepEqual(parseWaitArgs(['task-abc-123', '', '', '', '']), {
    ok: true,
    taskId: 'task-abc-123',
    waitSeconds: DEFAULT_CLI_WAIT_SECONDS,
    ackFailureEventId: null,
  });

  assert.deepEqual(parseWaitArgs(['--task', 'task-1', '--wait-seconds', '900', '--ack-failure-event-id', 'evt-9']), {
    ok: true,
    taskId: 'task-1',
    waitSeconds: 900,
    ackFailureEventId: 'evt-9',
  });

  // Reject injection characters, unknown options, and out-of-range waitSeconds
  assert.equal(parseWaitArgs([]).ok, false);
  assert.equal(parseWaitArgs(['task-1 & whoami']).ok, false);
  assert.equal(parseWaitArgs(['task-1', '--base-url', 'http://evil']).ok, false);
  assert.equal(parseWaitArgs(['task-1', '--wait-seconds', '99999']).ok, false);
  assert.equal(parseWaitArgs(['task-1', '--wait-seconds', '0']).ok, false);
  assert.equal(parseWaitArgs(['task-1', '--ack-failure-event-id', 'bad id!']).ok, false);
});

test('readWaitConfig ignores 150s MCP wait override so CLI defaults to 3600s', () => {
  const cfg = readWaitConfig({
    DSH_DELEGATE_DEFAULT_WAIT_SECONDS: '150',
    DSH_HOME: tmpdir(),
  });
  assert.equal(cfg.baseUrl, null);
  assert.equal(typeof cfg.discoveryFile, 'string');
  assert.equal('defaultWaitSeconds' in cfg, false);
});

test('runWaitCli blocks silently across heartbeats, answers compact JSON on ready, and returns wait-limit at deadline', async () => {
  let clock = 10_000;
  let calls = 0;
  const routes = [];
  const res = await runWaitCli(['task-ready-1', '--wait-seconds', '600', '--ack-failure-event-id', 'evt-1'], {
    config: { baseUrl: 'http://127.0.0.1:9999', discoveryFile: '', timeoutMs: 30_000 },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    callExecution: async (route, payload) => {
      routes.push({ route, payload });
      calls += 1;
      clock += 25_000;
      if (calls < 3) {
        return { ok: true, reason: 'heartbeat', task: { taskId: payload.taskId, state: 'running', phase: 'execute' } };
      }
      return {
        ok: true,
        reason: 'ready',
        task: { taskId: payload.taskId, state: 'awaiting-host-review', phase: 'review', elapsedMs: 75_000 },
      };
    },
  });

  assert.equal(res.exitCode, EXIT.ok);
  assert.equal(res.output.ok, true);
  assert.equal(res.output.reason, 'ready');
  assert.equal(res.output.actionable, true);
  assert.equal(res.output.terminal, true);
  assert.equal(res.output.taskId, 'task-ready-1');
  assert.equal(routes.every((r) => r.route === 'observe'), true);
  assert.equal(routes[0].payload.ackFailureEventId, 'evt-1');

  // Deadline -> wait-limit with compact task payload (< 900 bytes)
  let clock2 = 50_000;
  const lim = await runWaitCli(['task-slow-1', '--wait-seconds', '60'], {
    config: { baseUrl: 'http://127.0.0.1:9999', discoveryFile: '', timeoutMs: 30_000 },
    now: () => clock2,
    sleep: async (ms) => { clock2 += ms; },
    callExecution: async (_route, payload) => {
      clock2 += payload.waitMs ?? 25_000;
      return {
        ok: true,
        reason: 'heartbeat',
        task: {
          taskId: payload.taskId,
          state: 'running',
          phase: 'execute',
          elapsedMs: 60_000,
          idleForMs: 500,
          route: { providerId: 'p', model: 'm', monitoring: { selfCheckSeconds: 600, attentionSeconds: 2400 } },
          conversation: { workspaceId: 'ws', sessionId: 'sess' },
          agentTeams: true,
        },
      };
    },
  });
  assert.equal(lim.exitCode, EXIT.ok);
  assert.equal(lim.output.reason, 'wait-limit');
  assert.equal(lim.output.actionable, false);
  assert.equal(lim.output.terminal, false);
  assert.equal('route' in lim.output.task, false, 'wait-limit must omit unchanged route/monitoring blocks');
  assert.equal(lim.output.task.elapsedMs, 60_000);
  assert.ok(JSON.stringify(lim.output).length < 900, `expected compact wait-limit < 900B, got ${JSON.stringify(lim.output).length}`);
});

test('delegate_result({ compact: true }) strips verbose auto-allowed permission evidence while keeping review essentials', async () => {
  const bigEvidence = Array.from({ length: 12 }, (_, idx) => ({
    requestId: `perm-${idx}`,
    toolName: 'pwsh',
    decidedBy: idx === 5 ? 'policy-reject' : 'policy-l1',
    outcome: idx === 5 ? 'rejected' : 'allowed-once',
    arguments: JSON.stringify({ command: `pytest tests/test_${idx}.py`, extra: 'x'.repeat(400) }),
    decisionReason: idx === 5 ? 'Inline probe not allowed' : 'local L1 policy allowed',
    verified: { policyRule: idx === 5 ? 'POLICY_REJECT_INLINE' : 'POLICY_ALLOW_TEST' },
    ...(idx === 5 ? { rejectionFeedback: { text: 'R'.repeat(900) } } : {}),
  }));

  const fullTask = {
    taskId: 'task-res-1',
    state: 'awaiting-host-review',
    title: 'Stage 1',
    phase: 'review',
    sourcePath: 'E:\\repo',
    workspacePath: 'E:\\wt',
    executionWorkspacePath: 'E:\\wt',
    isolation: 'worktree',
    route: { providerId: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' },
    diff: {
      head: 'abc',
      baseHead: 'def',
      files: ['a.py', 'b.py'],
      fileCount: 2,
      patchText: '+'.repeat(6000),
      patchOmitted: false,
    },
    conversation: { workspaceId: 'ws-1', sessionId: 'sess-1' },
    execution: {
      outcome: 'completed',
      text: 'All checks passed.',
      usage: { totalTokens: 1000 },
      conversation: { workspaceId: 'ws-1', sessionId: 'sess-1' },
    },
    activity: {
      lastActivityAt: 123,
      idleForMs: 45,
      waitingOn: null,
      recentTools: Array.from({ length: 20 }, (_, i) => ({ name: `t${i}`, payload: 'y'.repeat(80) })),
    },
    permission: {
      bridged: true,
      waiting: false,
      pending: null,
      summary: { policyAllowed: 11, policyRejected: 1, commanderDecided: 0 },
      evidence: bigEvidence,
    },
    agentTeams: false,
    agentTeamsOrigin: 'settings-default',
    team: { applied: false, enabled: false },
  };

  const server = createMcpServer({
    callExecution: async (route, body) => {
      assert.equal(route, 'result');
      assert.equal('compact' in body, false, 'compact flag must not leak to the HTTP plane');
      return { ok: true, task: structuredClone(fullTask) };
    },
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

  const fullRes = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-res-1', includeDiff: false } },
  });
  const compactRes = await server.handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-res-1', compact: true, includeDiff: false } },
  });

  const fullText = fullRes.result.content[0].text;
  const compactText = compactRes.result.content[0].text;
  const fullBody = JSON.parse(fullText);
  const compactBody = JSON.parse(compactText);

  assert.equal(fullBody.ok, true);
  assert.equal(compactBody.ok, true);
  assert.equal(compactBody.task.diff.patchOmitted, true);
  assert.equal(compactBody.task.diff.patchText, '');
  assert.equal(compactBody.task.permission.evidenceOmitted, true);
  assert.equal(compactBody.task.permission.evidenceTotalCount, 12);
  assert.equal('evidence' in compactBody.task.permission, false);
  assert.equal(compactBody.task.permission.nonAutoDecisions.length, 1);
  assert.equal(compactBody.task.permission.nonAutoDecisions[0].decidedBy, 'policy-reject');
  assert.equal('conversation' in compactBody.task.execution, false);
  assert.equal(compactBody.task.conversation.sessionId, 'sess-1');
  assert.ok(compactText.length < 3000, `expected compact result < 3000B, got ${compactText.length}`);
  assert.ok(compactText.length < fullText.length * 0.35, `expected >65% shrinkage (${compactText.length} vs ${fullText.length})`);
});

test('Antigravity installer manages wait wrapper across install, repair, refresh, custom-preservation, and remove', async () => {
  const fx = makeTempEnv();
  try {
    const installed = await runAntigravityAction('install', { antigravityHome: fx.agyHome, env: fx.env, version: '1.9.6' });
    assert.equal(installed.status.ready, true);
    assert.equal(installed.status.waitWrapper.configured, true);
    const pluginDir = join(fx.agyHome, 'plugins', ANTIGRAVITY_PLUGIN_NAME);
    const wrapperPath = join(pluginDir, waitWrapperKeyFor(process.platform));
    assert.equal(existsSync(wrapperPath), true);
    const wrapperText = readFileSync(wrapperPath, 'utf8');
    assert.match(wrapperText, /dsh-delegate-wait\.js/u);

    // On Windows, verify the generated .cmd wrapper executes cleanly with --help
    if (process.platform === 'win32') {
      const out = execFileSync('cmd.exe', ['/c', wrapperPath, '--help'], { encoding: 'utf8' });
      assert.match(out, /Usage: dsh-delegate-wait/u);
    }

    // Cross-platform renderer check for POSIX sh wrapper with custom discovery file
    const shWrapper = renderWaitWrapper({
      node: '/opt/dsh/node',
      waitScript: '/opt/dsh/bin/dsh-delegate-wait.js',
      discoveryFile: "/tmp/o'hara/runtime-endpoint.json",
      platform: 'linux',
    });
    assert.match(shWrapper, /^#!\/bin\/sh/u);
    assert.match(shWrapper, /export DSH_DELEGATE_DISCOVERY_FILE='\/tmp\/o'\\''hara\/runtime-endpoint\.json'/u);
    assert.match(shWrapper, /exec '\/opt\/dsh\/node' '\/opt\/dsh\/bin\/dsh-delegate-wait\.js' "\$@"/u);

    // Deleting the wrapper marks waitWrapper missing; repair restores it cleanly
    rmSync(wrapperPath);
    const missing = await readAntigravityStatus({ antigravityHome: fx.agyHome, env: fx.env, version: '1.9.6' });
    assert.equal(missing.waitWrapper.configured, false);
    assert.equal(missing.ready, false);

    const repaired = await runAntigravityAction('repair', { antigravityHome: fx.agyHome, env: fx.env, version: '1.9.6' });
    assert.equal(repaired.status.ready, true);
    assert.equal(existsSync(wrapperPath), true);

    // User customization is preserved across refresh & remove
    const customWrapper = `${wrapperText}\n# user edit\n`;
    writeFileSync(wrapperPath, customWrapper);
    const customStatus = await readAntigravityStatus({ antigravityHome: fx.agyHome, env: fx.env, version: '1.9.6' });
    assert.equal(customStatus.waitWrapper.state, 'conflict');
    await refreshManagedAntigravityPlugin({ antigravityHome: fx.agyHome, env: fx.env, version: '1.9.7' });
    assert.equal(readFileSync(wrapperPath, 'utf8'), customWrapper);

    // Restore managed content then remove cleans everything including bin/
    writeFileSync(wrapperPath, wrapperText);
    const removed = await runAntigravityAction('remove', { antigravityHome: fx.agyHome, env: fx.env, version: '1.9.7' });
    assert.equal(existsSync(wrapperPath), false);
    assert.equal(existsSync(pluginDir), false);
    assert.equal(removed.status.waitWrapper.configured, false);
  } finally {
    fx.cleanup();
  }
});

test('startup preserves a split MCP and wait installation until explicit repair', async () => {
  const fx = makeTempEnv();
  const options = { antigravityHome: fx.agyHome, env: fx.env, nodeExecutable: process.execPath, version: '1.9.6' };
  try {
    const installed = await runAntigravityAction('install', options);
    assert.equal(installed.status.ready, true);
    const { path, script } = installed.status.waitWrapper;
    const discoveryFile = join(fx.dshHome, 'data', 'dsh-delegate', 'runtime-endpoint.json');
    const original = readFileSync(path);
    const mcp = readFileSync(installed.status.mcp.path);
    const manifestPath = join(installed.status.pluginDir, 'plugin.json');
    const manifest = readFileSync(manifestPath);
    const cases = [
      { waitScript: join(fx.root, 'other', 'bin', 'dsh-delegate-wait.js'), discoveryFile },
      { waitScript: script, discoveryFile: join(fx.root, 'other', 'runtime-endpoint.json') },
    ];
    for (const target of cases) {
      const split = Buffer.from(renderWaitWrapper({ node: process.execPath, ...target }));
      writeFileSync(path, split);
      const refreshed = await refreshManagedAntigravityPlugin({ ...options, version: '1.9.7' });
      assert.deepEqual(refreshed.changed, []);
      assert.equal(refreshed.refused[0]?.code, 'ANTIGRAVITY_RUNTIME_TARGET_CONFLICT');
      assert.deepEqual(readFileSync(path), split);
      assert.deepEqual(readFileSync(installed.status.mcp.path), mcp);
      assert.deepEqual(readFileSync(manifestPath), manifest);
    }
    const repaired = await runAntigravityAction('repair', options);
    assert.deepEqual(repaired.refused, []);
    assert.equal(repaired.status.ready, true);
    assert.deepEqual(readFileSync(path), original);
  } finally {
    fx.cleanup();
  }
});

test('buildWorkerPrompt omits Windows-ineffective pytest --basetemp advice and guides single-call sandbox escalation', () => {
  const prompt = buildWorkerPrompt({
    taskId: 't-tmp',
    prompt: 'Fix tests',
    workspacePath: 'C:\\repo',
    isolation: 'shared',
  });
  assert.doesNotMatch(prompt, /pytest --basetemp=\.pytest_tmp/u);
  assert.match(prompt, /confirmed restriction/u);
  assert.match(prompt, /single-call escalation/u);
});

test('delegate_result preserves worker final delivery summary and reported blockers under truncation', async () => {
  const narration = 'I will inspect another file and run pytest now. '.repeat(600);
  const finalSummary = 'FINAL SUMMARY: 134 passed. BLOCKER: C/C++ domain ASTDeclaration._stringify is missing and blocks test_html_download.';
  const bigTask = {
    taskId: 'task-tail-1',
    state: 'awaiting-host-review',
    phase: 'review',
    diff: { files: ['a.py'], patchText: '+x\n'.repeat(12000) },
    execution: {
      outcome: 'completed',
      text: `${narration}\n${finalSummary}`,
      finalText: finalSummary,
      usage: { totalTokens: 500 },
    },
  };

  // 1) Normal delegate_result exceeding 20 KB bound keeps finalText instead of leading narration
  const serverWithFinal = createMcpServer({
    callExecution: async () => ({ ok: true, task: structuredClone(bigTask) }),
  });
  await serverWithFinal.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const trimmedRes = await serverWithFinal.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-tail-1' } },
  });
  const trimmedBody = JSON.parse(trimmedRes.result.content[0].text);
  assert.match(trimmedBody.task.execution.text, /ASTDeclaration\._stringify/u);
  assert.doesNotMatch(trimmedBody.task.execution.text, /^I will inspect another file/u);

  // 2) Without finalText (legacy record), truncation still keeps the tail rather than the head
  const legacyTask = structuredClone(bigTask);
  delete legacyTask.execution.finalText;
  const serverLegacy = createMcpServer({
    callExecution: async () => ({ ok: true, task: legacyTask }),
  });
  await serverLegacy.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const legacyRes = await serverLegacy.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-tail-1' } },
  });
  const legacyBody = JSON.parse(legacyRes.result.content[0].text);
  assert.match(legacyBody.task.execution.text, /ASTDeclaration\._stringify/u);

  // 3) Compact mode exposes finalText directly and drops intermediate narration
  const compactRes = await serverWithFinal.handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-tail-1', compact: true } },
  });
  const compactBody = JSON.parse(compactRes.result.content[0].text);
  assert.equal(compactBody.task.execution.text, finalSummary);
  assert.equal(compactBody.task.execution.textMode, 'final-turn');
});

test('Antigravity installer manages control wrapper across install, backfill, repair, refresh, custom-preservation, split-instance refusal, and remove', async () => {
  const fx = makeTempEnv();
  try {
    const discoveryFile = join(fx.dshHome, 'data', 'dsh-delegate', 'runtime-endpoint.json');
    const options = {
      env: fx.env,
      nodeExecutable: process.execPath,
      discoveryFile,
      version: '1.9.6',
    };

    // 1. Fresh install creates both wait and control wrappers and sets flashControlReady
    const installed = await runAntigravityAction('install', options);
    assert.deepEqual(installed.refused, []);
    assert.equal(installed.status.ready, true);
    assert.equal(installed.status.flashControlReady, true);
    assert.equal(installed.status.controlWrapper.state, 'configured');
    assert.equal(installed.status.controlWrapper.key, controlWrapperKeyFor(process.platform));
    const controlPath = installed.status.controlWrapper.path;
    assert.equal(existsSync(controlPath), true);
    const originalControl = readFileSync(controlPath, 'utf8');
    if (process.platform === 'win32') {
      assert.match(originalControl, /set "DSH_DELEGATE_BASE_URL="/u);
      assert.match(originalControl, /dsh-delegate-control\.js" %\*/u);
    } else {
      assert.match(originalControl, /unset DSH_DELEGATE_BASE_URL/u);
      assert.match(originalControl, /dsh-delegate-control\.js' "\$@"/u);
    }

    // 2. Old installation missing control wrapper keeps ready=true, flashControlReady=false, and startup refresh backfills it
    rmSync(controlPath);
    const missingStatus = await readAntigravityStatus(options);
    assert.equal(missingStatus.ready, true);
    assert.equal(missingStatus.flashControlReady, false);
    assert.equal(missingStatus.controlWrapper.state, 'not-configured');
    const backfilled = await refreshManagedAntigravityPlugin(options);
    assert.deepEqual(backfilled.refused, []);
    assert.equal(backfilled.status.flashControlReady, true);
    assert.equal(existsSync(controlPath), true);

    // 3. Split/different-instance control wrapper is refused by startup refresh until explicit repair
    const foreignControl = renderControlWrapper({
      node: process.execPath,
      controlScript: join(fx.root, 'other', 'bin', 'dsh-delegate-control.js'),
      discoveryFile,
    });
    writeFileSync(controlPath, foreignControl, 'utf8');
    const splitRefresh = await refreshManagedAntigravityPlugin({ ...options, version: '1.9.7' });
    assert.deepEqual(splitRefresh.changed, []);
    assert.equal(splitRefresh.refused[0]?.code, 'ANTIGRAVITY_RUNTIME_TARGET_CONFLICT');
    const repaired = await runAntigravityAction('repair', options);
    assert.deepEqual(repaired.refused, []);
    assert.equal(repaired.status.flashControlReady, true);
    assert.equal(readFileSync(controlPath, 'utf8'), originalControl);

    // 4. Execute managed control wrapper directly: preserves exact 2/3 arg counts, stdin, JSON stdout, exit code, and ignores inherited BASE_URL
    if (process.platform === 'win32') {
      const helpOut = execFileSync('cmd.exe', ['/d', '/c', controlPath, '--help'], {
        encoding: 'utf8',
        env: { ...process.env, DSH_DELEGATE_BASE_URL: 'http://127.0.0.1:1' },
      });
      assert.match(helpOut, /Usage: dsh-delegate-control/u);
      assert.match(helpOut, /host-prereview <runId>/u);

      // 3-arg review-material with missing discovery fails cleanly with JSON and exit 1 (not exit 2 args-invalid!)
      let threeArgStatus = 0;
      let threeArgStdout = '';
      try {
        execFileSync('cmd.exe', ['/d', '/c', controlPath, 'review-material', 'run-1', 'evt-1'], {
          encoding: 'utf8',
          env: { ...process.env, DSH_DELEGATE_BASE_URL: 'http://127.0.0.1:1' },
        });
      } catch (err) {
        threeArgStatus = err.status;
        threeArgStdout = String(err.stdout ?? '');
      }
      assert.equal(threeArgStatus, 1);
      const threeParsed = JSON.parse(threeArgStdout);
      assert.equal(threeParsed.action, 'review-material');
      assert.equal(threeParsed.error.code, 'MCP_ENDPOINT_NOT_FOUND');

      // 2-arg prereview with stdin JSON passes stdin through and reaches discovery check (proving exact 2 args & stdin forwarding)
      let twoArgStatus = 0;
      let twoArgStdout = '';
      try {
        execFileSync('cmd.exe', ['/d', '/c', controlPath, 'prereview', 'run-1'], {
          input: JSON.stringify({ verdict: 'pass', findings: [] }),
          encoding: 'utf8',
          env: { ...process.env, DSH_DELEGATE_BASE_URL: 'http://127.0.0.1:1' },
        });
      } catch (err) {
        twoArgStatus = err.status;
        twoArgStdout = String(err.stdout ?? '');
      }
      assert.equal(twoArgStatus, 1);
      const twoParsed = JSON.parse(twoArgStdout);
      assert.equal(twoParsed.action, 'prereview');
      assert.equal(twoParsed.error.code, 'MCP_ENDPOINT_NOT_FOUND');
    }

    // 5. Customized control wrapper is preserved across refresh and remove, AND does NOT block
    //    same-instance startup refresh of the rest of the plugin; owned one is removed cleanly.
    const customControl = '@echo off\r\nrem custom operator control\r\necho custom\r\n';
    writeFileSync(controlPath, customControl, 'utf8');
    const customStatus = await readAntigravityStatus(options);
    assert.equal(customStatus.controlWrapper.state, 'conflict');
    assert.equal(customStatus.ready, true);
    assert.equal(customStatus.flashControlReady, false);

    // Same-instance refresh still updates outdated plugin files while preserving custom control wrapper!
    const refreshedWithCustomControl = await refreshManagedAntigravityPlugin({ ...options, version: '1.9.7' });
    assert.equal(refreshedWithCustomControl.refused.some((r) => r.code === 'ANTIGRAVITY_RUNTIME_TARGET_CONFLICT'), false);
    assert.ok(refreshedWithCustomControl.changed.includes('plugin'));
    assert.equal(readFileSync(controlPath, 'utf8'), customControl);
    assert.equal(refreshedWithCustomControl.status.ready, true);
    assert.equal(refreshedWithCustomControl.status.flashControlReady, false);

    const removedCustom = await runAntigravityAction('remove', options);
    assert.equal(existsSync(controlPath), true);
    assert.equal(readFileSync(controlPath, 'utf8'), customControl);
    assert.ok(removedCustom.refused.some((r) => r.code === 'PLUGIN_USER_MODIFIED'));

    // Re-install cleanly after removing custom file, then remove removes owned control wrapper
    rmSync(controlPath);
    await runAntigravityAction('install', options);
    assert.equal(existsSync(controlPath), true);
    const removedOwned = await runAntigravityAction('remove', options);
    assert.deepEqual(removedOwned.refused, []);
    assert.equal(existsSync(controlPath), false);
  } finally {
    fx.cleanup();
  }
});
