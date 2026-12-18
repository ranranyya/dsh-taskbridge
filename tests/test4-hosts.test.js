import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeIntegration } from '../src/claude-code/installer.js';
import { createExecutionHandler } from '../src/http/execution-plane.js';
import { createExecutionClient, readConfig } from '../bin/dsh-delegate-mcp.js';
import { listenForHosts } from '../src/runtime/host-transport.js';
import { publishRuntimeEndpoint, readRuntimeEndpoint } from '../src/runtime/endpoint-discovery.js';
import { managedLeaseOwner } from '../src/jobs/execution-control.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { writeRepoFile } from './helpers/placement-git.js';

async function temporary(t) {
  const home = await mkdtemp(join(tmpdir(), 'tb-三端-'));
  t.after(() => rm(home, { force: true, recursive: true }));
  return { home, discoveryFile: join(home, 'data', 'runtime-endpoint.json') };
}

test('Claude Code lifecycle preserves unrelated settings, personal overrides and ownership across config changes', async t => {
  const opts = await temporary(t);
  const config = join(opts.home, '.claude.json');
  const ext = createClaudeCodeIntegration({ ...opts, env: {} });
  assert.equal((await ext.run('status')).claudeCode.ready, false);
  await assert.rejects(readFile(config), { code: 'ENOENT' });
  const other = { mcpServers: { unrelated: { command: 'existing' } }, projects: { hello: true } };
  await writeFile(config, JSON.stringify(other));
  const [installed, again] = await Promise.all([ext.run('install'), ext.run('install')]);
  assert.equal(installed.claudeCode.ready, true);
  assert.deepEqual(again.changed, []);
  const skill = installed.claudeCode.skill;
  assert.match(await readFile(skill, 'utf8'), /delegate_wait/);
  const doc = JSON.parse(await readFile(config, 'utf8'));
  assert.equal(doc.mcpServers['dsh-delegate'].env.DSH_DELEGATE_HOST, 'claude-code');
  assert.equal(doc.mcpServers['dsh-delegate'].env.DSH_DELEGATE_DISCOVERY_FILE, opts.discoveryFile);
  delete doc.mcpServers['dsh-delegate'];
  assert.deepEqual(doc, other);
  await writeFile(config, JSON.stringify(doc));
  await writeFile(skill, 'custom');
  assert.deepEqual((await ext.run('repair')).changed, ['mcp']);
  assert.deepEqual((await ext.run('remove')).changed, ['mcp']);
  assert.deepEqual(JSON.parse(await readFile(config, 'utf8')), other);
  assert.equal(await readFile(skill, 'utf8'), 'custom');
  await writeFile(config, '{');
  await assert.rejects(ext.run('install'), { code: 'CLAUDE_CONFIG_INVALID' });
  assert.equal(await readFile(config, 'utf8'), '{');
});

test('Claude Code honors CLAUDE_CONFIG_DIR and refuses linked skill roots and unmanaged MCP entries', async t => {
  const opts = await temporary(t);
  const custom = join(opts.home, 'custom');
  await mkdir(custom);
  const env = { CLAUDE_CONFIG_DIR: custom };
  const ext = createClaudeCodeIntegration({ ...opts, env });
  const file = join(custom, '.claude.json');
  const original = JSON.stringify({ mcpServers: { 'dsh-delegate': { command: 'private' } } });
  await writeFile(file, original);
  assert.equal((await ext.run('repair')).refused[0].target, 'mcp');
  assert.equal(await readFile(file, 'utf8'), original);
  const { symlink } = await import('node:fs/promises');
  await symlink(opts.home, join(custom, 'skills'), 'junction');
  await assert.rejects(ext.run('install'), { code: 'CLAUDE_PATH_CONFLICT' });
});

test('retired permission route returns 410 PERMISSION_CHANNEL_RETIRED across authenticated host transport', async t => {
  const { discoveryFile } = await temporary(t);
  const h = await createRealEngineHarness({
    files: { 'src/a.js': 'export const a = 1;\n' },
    onFollowup: async () => 'done',
  });
  const handler = createExecutionHandler({ engine: h.engine, getBindHost: () => '127.0.0.1' });
  const listener = await listenForHosts(discoveryFile, handler);
  const lease = await publishRuntimeEndpoint({
    filePath: discoveryFile,
    host: '127.0.0.1',
    port: listener.port,
    privateInstance: listener.instanceId,
  });
  try {
    const claude = createExecutionClient(readConfig({
      DSH_DELEGATE_DISCOVERY_FILE: discoveryFile,
      DSH_DELEGATE_HOST: 'claude-code',
    }));
    const listed = await claude('decision', { action: 'list' });
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.decisions, []);
    await assert.rejects(
      claude('permission', { taskId: 'task-1', requestId: 'req-1', decision: 'allow-once' }),
      { code: 'PERMISSION_CHANNEL_RETIRED' },
    );
  } finally {
    await lease.dispose();
    await listener.dispose();
    await h.close();
  }
});

test('authenticated transport isolates three hosts, request replay, stale ports and read-only sealed pages', async t => {
  const { discoveryFile } = await temporary(t);
  const h = await createRealEngineHarness({
    executionControl: true,
    files: { 'src/n.js': 'export const n = 1;\n' },
    onFollowup: async ({ cwd }) => {
      await writeRepoFile(cwd, 'src/n.js', '// ' + '中文😀'.repeat(2400) + '\n');
      return 'done';
    },
  });
  const handler = createExecutionHandler({ engine: h.engine, getBindHost: () => '127.0.0.1' });
  const open = async () => {
    const listener = await listenForHosts(discoveryFile, handler);
    const lease = await publishRuntimeEndpoint({ filePath: discoveryFile, host: '127.0.0.1',
      port: listener.port, privateInstance: listener.instanceId });
    return async () => { await lease.dispose(); await listener.dispose(); };
  };
  const close = await open();
  try {
    const one = await readRuntimeEndpoint(discoveryFile);
    assert.doesNotMatch(await readFile(discoveryFile, 'utf8'), /bearer|secret|token|[a-f0-9]{64}/iu);
    const res = await fetch(one.baseUrl + '/dsh-delegate/x/status', { headers: { 'authorization': 'Bearer wrong' } });
    assert.equal(res.status, 401);
    const host = id => createExecutionClient(readConfig({ DSH_DELEGATE_DISCOVERY_FILE: discoveryFile, DSH_DELEGATE_HOST: id }));
    const claude = host('claude-code');
    const codex = host('codex');
    const agy = host('antigravity');
    const owners = await Promise.all([codex, agy, claude].map(async call => (await call('status', {})).connection.connectionId));
    assert.equal(new Set(owners).size, 3);
    assert.equal(new Set(owners.map(owner => managedLeaseOwner(owner, 'run-1'))).size, 3);
    const body = { workspacePath: h.repoPath, prompt: 'change n', requestId: 'test4-request', connectionId: owners[0] };
    const { task } = await claude('submit', body);
    assert.equal(task.connectionId, owners[2]);
    const settled = await h.waitForSettled(task.taskId);
    assert.equal(settled.state, 'awaiting-host-review');
    assert.equal((await claude('submit', body)).task.taskId, task.taskId);
    for (const call of [agy, codex]) {
      await assert.rejects(call('result', { taskId: task.taskId }), { code: 'JOB_TASK_NOT_FOUND' });
      await assert.rejects(call('cancel', { taskId: task.taskId }));
      await assert.rejects(call('result', { taskId: task.taskId, patchPage: 0 }));
      await assert.rejects(call('result', { taskId: task.taskId, patchPaths: ['src/n.js'] }));
    }
    await assert.rejects(claude('result', { taskId: task.taskId, patchPaths: ['../escape'] }));
    const scoped = await claude('result', { taskId: task.taskId, patchPaths: ['src/n.js'] });
    assert.deepEqual(scoped.patchPaths, ['src/n.js']);
    assert.equal(scoped.patchPage, 0);
    assert.ok(scoped.patchText.includes('diff --git a/src/n.js b/src/n.js'));
    const first = await claude('result', { taskId: task.taskId, patchPage: 0 });
    assert.equal(first.nextPage, 1);
    const { patchDigest } = first;
    assert.notEqual(scoped.patchDigest, patchDigest);
    await assert.rejects(claude('result', { taskId: task.taskId, patchPage: 1, patchDigest: 'a'.repeat(64) }));
    await assert.rejects(claude('result', { taskId: task.taskId, patchPaths: ['src/n.js'], patchPage: 1, patchDigest }));
    let page = first;
    let text = page.patchText;
    while (page.nextPage !== null) {
      page = await claude('result', { taskId: task.taskId, patchPage: page.nextPage, patchDigest });
      text += page.patchText;
    }
    assert.ok(text.includes('中文😀'.repeat(2400)));
    const closeNew = await open();
    try {
      await close();
      assert.notEqual((await readRuntimeEndpoint(discoveryFile)).instanceId, one.instanceId);
      assert.equal((await claude('status', {})).connection.connectionId, owners[2]);
    } finally { await closeNew(); }
  } finally { await close(); await h.close(); }
});
