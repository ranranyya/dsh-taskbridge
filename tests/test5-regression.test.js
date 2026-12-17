import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { writeFileAtomic } from '../src/config/store.js';
import { createClaudeCodeIntegration } from '../src/claude-code/installer.js';
import { canAutoSubmit, checkoutConfirmation } from '../src/workspace/preflight.js';
import { PermissionBridge } from '../src/runtime/permissions.js';
import { publishRuntimeEndpoint, readRuntimeEndpoint } from '../src/runtime/endpoint-discovery.js';
import { publishReviewerAuth, readReviewerAuth } from '../src/runtime/run-reviewer-capabilities.js';
import { listenForHosts } from '../src/runtime/host-transport.js';
import { readWaitConfig } from '../bin/dsh-delegate-wait.js';
import { readControlConfig } from '../bin/dsh-delegate-control.js';
import { createExecutionClient } from '../bin/dsh-delegate-mcp.js';

async function temporary(t) {
  const home = await mkdtemp(join(tmpdir(), 'test5-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, discoveryFile: join(home, 'data', 'runtime-endpoint.json') };
}

test('linked checkouts require a separate decision bound to host and gitfile identity', async t => {
  const { home } = await temporary(t);
  const ready = { ok: true, isolation: 'isolated', facts: { clean: false } };
  assert.equal(canAutoSubmit(ready), true);
  assert.equal(await checkoutConfirmation(home, 'local-mcp'), null);
  const file = join(home, '.git');
  await mkdir(join(home, 'metadata'));
  await mkdir(join(home, 'replacement'));
  await writeFile(file, 'gitdir: metadata');
  ready.facts.gitFile = true;
  assert.equal(canAutoSubmit(ready), false);
  assert.equal(canAutoSubmit({ ...ready, isolation: 'shared' }), false);
  const first = await checkoutConfirmation(home, 'local-mcp');
  assert.notEqual(first, await checkoutConfirmation(home, 'local-mcp:claude-code'));
  await writeFile(file, 'gitdir: replacement');
  assert.notEqual(first, await checkoutConfirmation(home, 'local-mcp'));
});

for (const race of [false, true]) {
  test('Claude Code compensates a failed ledger write, concurrent manual change = ' + race, async t => {
    const opts = await temporary(t);
    const config = join(opts.home, '.claude.json');
    await writeFile(config, '{"keep":true}');
    const installer = createClaudeCodeIntegration({ ...opts, env: {}, write: async (file, value) => {
      if (file.includes('claude-code-ownership')) {
        if (race) await writeFile(config, '{"user":true}');
        throw new Error('injected failure');
      }
      await writeFileAtomic(file, value);
    } });
    const { skill } = (await installer.run('status')).claudeCode;
    await assert.rejects(installer.run('install'), race ? /CLAUDE_ROLLBACK_CONFLICT/ : /injected/);
    await assert.rejects(readFile(skill), { code: 'ENOENT' });
    assert.equal(await readFile(config, 'utf8'), race ? '{"user":true}' : '{"keep":true}');
  });
}

test('native read deadline cancels a cooperative answerer and ignores a late allow', async () => {
  const settled = [];
  const request = { signal: new AbortController().signal };
  const original = request.signal;
  const bridge = { timeoutMs: 15, settle: (_, __, outcome) => settled.push(outcome) };
  let forwarded, release;
  const late = new Promise(resolve => { release = resolve; });
  const result = await PermissionBridge.prototype.askNative.call(bridge, {}, null,
    () => { forwarded = request.signal; return late; }, original, request);
  assert.equal(result, 'rejected');
  assert.equal(forwarded.aborted, true);
  assert.equal(request.signal, original);
  assert.equal(original.aborted, false);
  release('allowed-once');
  await late;
  assert.deepEqual(settled, ['rejected']);
});

test('private fixed endpoint preserves host in wait/control and never sends a secret elsewhere', async t => {
  const { discoveryFile } = await temporary(t);
  const listener = await listenForHosts(discoveryFile, (req, res, { connection }) => {
    res.end(JSON.stringify({ ok: true, connection }));
  });
  const lease = await publishRuntimeEndpoint({ filePath: discoveryFile, host: '127.0.0.1',
    port: listener.port, privateInstance: listener.instanceId });
  try {
    for (const read of [readControlConfig, readWaitConfig]) {
      const config = read({ DSH_DELEGATE_DISCOVERY_FILE: discoveryFile, DSH_DELEGATE_HOST: 'antigravity',
        DSH_DELEGATE_BASE_URL: 'http://127.0.0.1:' + listener.port });
      assert.equal((await createExecutionClient(config)('status', {})).connection.connectionId, 'local-mcp:antigravity');
      config.baseUrl = 'http://127.0.0.1:1';
      let sent;
      const other = createExecutionClient(config, { fetch: async (_, options) => {
        sent = options.headers;
        return Response.json({ ok: true });
      } });
      await other('status', {});
      assert.equal(sent.authorization, undefined);
    }
  } finally { await lease.dispose(); await listener.dispose(); }
});

test('disposal competing with publication cannot remove newer endpoint or reviewer', async t => {
  const { home } = await temporary(t);
  for (const [publish, read, name] of [
    [publishRuntimeEndpoint, readRuntimeEndpoint, 'runtime-endpoint.json'],
    [publishReviewerAuth, readReviewerAuth, 'reviewer-auth.json'],
  ]) {
    const filePath = join(home, name);
    const create = instanceId => publish({ filePath, host: '127.0.0.1', port: 1234,
      instanceId, registrationSecret: 'x'.repeat(64) });
    const old = await create('a'.repeat(32));
    const [, current] = await Promise.all([old.dispose(), create('b'.repeat(32))]);
    assert.equal((await read(filePath)).instanceId, current.instanceId);
    await current.dispose();
  }
});

test('isolated linked Git preflight blocks auto-dispatch and revalidates the confirmed checkout', async t => {
  const { createRealEngineHarness } = await import('./helpers/placement-engine.js');
  const { preflightWorkspace } = await import('../src/workspace/preflight.js');
  const { rename } = await import('node:fs/promises');
  const h = await createRealEngineHarness({ files: { 'hello.txt': 'original' } });
  t.after(() => h.close());
  const { home } = await temporary(t);
  const file = join(h.repoPath, '.git');
  const dir = join(home, 'meta');
  await rename(file, dir);
  await writeFile(file, 'gitdir: ' + dir.replaceAll('\\', '/'));
  const request = { workspacePath: h.repoPath, isolation: 'isolated', connectionId: 'local-mcp' };
  const flight = await preflightWorkspace({}, request);
  assert.equal(flight.ok, true, JSON.stringify(flight));
  assert.equal(canAutoSubmit(flight), false);
  assert.equal(flight.facts.writeTarget, h.repoPath);
  const body = { workspacePath: h.repoPath, prompt: 'Read hello.txt' };
  await assert.rejects(h.engine.start(body), { code: 'JOB_CHECKOUT_CONFIRMATION_REQUIRED' });
  const task = await h.engine.start({ ...body, checkoutConfirmation: flight.facts.checkoutConfirmation });
  assert.equal((await h.waitForSettled(task.taskId)).state, 'awaiting-host-review');
});
