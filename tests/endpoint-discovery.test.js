import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  isProcessRunning,
  publishRuntimeEndpoint,
  readRuntimeEndpoint,
  resolveDefaultEndpointDiscoveryPath,
  resolveEndpointDiscoveryPath,
  withPublicationLock,
} from '../src/runtime/endpoint-discovery.js';
import { cleanStaleHostDirectories, listenForHosts } from '../src/runtime/host-transport.js';

test('the DSH plugin publishes a bounded loopback endpoint record and removes its own record', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-endpoint-publish-'));
  const filePath = join(directory, 'runtime-endpoint.json');
  try {
    const lease = await publishRuntimeEndpoint({
      filePath,
      host: '127.0.0.1',
      port: 14655,
      processId: 1234,
      now: new Date('2026-10-24T00:00:00.000Z'),
    });
    const endpoint = await readRuntimeEndpoint(filePath);
    const record = JSON.parse(await readFile(filePath, 'utf8'));

    assert.equal(endpoint.baseUrl, 'http://127.0.0.1:14655');
    assert.equal(endpoint.processId, 1234);
    assert.equal(typeof endpoint.instanceId, 'string');
    assert.equal(record.schemaVersion, 1);
    assert.equal(record.updatedAt, '2026-10-24T00:00:00.000Z');
    await lease.dispose();
    await assert.rejects(() => readRuntimeEndpoint(filePath), (error) => error.code === 'MCP_ENDPOINT_NOT_FOUND');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('an old DSH instance cannot remove an endpoint published by a newer instance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-endpoint-replace-'));
  const filePath = join(directory, 'runtime-endpoint.json');
  try {
    const oldLease = await publishRuntimeEndpoint({ filePath, host: '127.0.0.1', port: 49111 });
    const newLease = await publishRuntimeEndpoint({ filePath, host: '127.0.0.1', port: 49112 });
    await oldLease.dispose();
    assert.equal((await readRuntimeEndpoint(filePath)).port, 49112);
    await newLease.dispose();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the discovery record refuses non-loopback addresses and invalid ports', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-endpoint-invalid-'));
  const filePath = join(directory, 'runtime-endpoint.json');
  try {
    await assert.rejects(
      () => publishRuntimeEndpoint({ filePath, host: '0.0.0.0', port: 3210 }),
      (error) => error.code === 'MCP_ENDPOINT_BIND_UNSUPPORTED',
    );
    await assert.rejects(
      () => publishRuntimeEndpoint({ filePath, host: '127.0.0.1', port: 0 }),
      (error) => error.code === 'MCP_ENDPOINT_INVALID',
    );
    await assert.rejects(() => readRuntimeEndpoint(filePath), (error) => error.code === 'MCP_ENDPOINT_NOT_FOUND');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the MCP client refuses a discovery record that names a non-loopback host', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-endpoint-host-'));
  const filePath = join(directory, 'runtime-endpoint.json');
  try {
    await writeFile(filePath, JSON.stringify({
      schemaVersion: 1,
      host: '192.0.2.10',
      port: 3210,
      processId: 1234,
      instanceId: 'instance-id-with-enough-length',
      updatedAt: new Date().toISOString(),
    }));
    await assert.rejects(
      () => readRuntimeEndpoint(filePath),
      (error) => error.code === 'MCP_ENDPOINT_INVALID',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the discovery path follows DSH_HOME and requires explicit overrides to be absolute', () => {
  const dshHome = process.platform === 'win32' ? 'C:\\dsh-home' : '/dsh-home';
  const expectedPath = join(dshHome, 'data', 'dsh-delegate', 'runtime-endpoint.json');
  assert.equal(
    resolveEndpointDiscoveryPath({ DSH_HOME: dshHome }),
    expectedPath,
  );
  assert.throws(
    () => resolveEndpointDiscoveryPath({ DSH_DELEGATE_DISCOVERY_FILE: 'relative.json' }),
    (error) => error.code === 'MCP_CONFIG_INVALID',
  );
  assert.equal(
    resolveDefaultEndpointDiscoveryPath({ DSH_DELEGATE_DISCOVERY_FILE: 'ignored.json', DSH_HOME: dshHome }),
    expectedPath,
  );
});

test('the discovery publisher and reader explicitly reject HTTPS auto-discovery while keeping legacy HTTP records compatible', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-endpoint-https-'));
  const filePath = join(directory, 'runtime-endpoint.json');
  try {
    await assert.rejects(
      () => publishRuntimeEndpoint({ filePath, host: '127.0.0.1', port: 3210, protocol: 'https:' }),
      (error) => error.code === 'MCP_ENDPOINT_PROTOCOL_UNSUPPORTED' && /HTTPS auto-discovery is unsupported/u.test(error.message),
    );
    await assert.rejects(() => readRuntimeEndpoint(filePath), (error) => error.code === 'MCP_ENDPOINT_NOT_FOUND');

    // A malformed or future HTTPS record on disk is rejected with MCP_ENDPOINT_PROTOCOL_UNSUPPORTED.
    await writeFile(filePath, JSON.stringify({
      schemaVersion: 1,
      protocol: 'https:',
      host: '127.0.0.1',
      port: 3210,
      processId: process.pid,
      instanceId: 'instance-id-with-enough-length',
      updatedAt: new Date().toISOString(),
    }));
    await assert.rejects(
      () => readRuntimeEndpoint(filePath),
      (error) => error.code === 'MCP_ENDPOINT_PROTOCOL_UNSUPPORTED',
    );

    // A legacy 1.9.7 record that omits `protocol` remains valid HTTP.
    await writeFile(filePath, JSON.stringify({
      schemaVersion: 1,
      host: '127.0.0.1',
      port: 3210,
      processId: process.pid,
      instanceId: 'instance-id-with-enough-length',
      updatedAt: new Date().toISOString(),
    }));
    const legacy = await readRuntimeEndpoint(filePath);
    assert.equal(legacy.baseUrl, 'http://127.0.0.1:3210');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('withPublicationLock reclaims stale locks from dead owners or aged legacy dirs, but never steals a live lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-endpoint-lock-'));
  const filePath = join(directory, 'runtime-endpoint.json');
  const lockDir = `${filePath}.publishing`;
  try {
    // 1. Live owner lock is never stolen and times out with MCP_PUBLICATION_BUSY.
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    await assert.rejects(
      () => withPublicationLock(filePath, async () => 'never', { maxAttempts: 4, retryDelayMs: 5, reclaimAfter: 1 }),
      (error) => error.code === 'MCP_PUBLICATION_BUSY',
    );
    await rm(lockDir, { recursive: true, force: true });

    // 2. Dead owner PID lock is safely reclaimed without manual deletion.
    let deadPid = 2_147_483_640;
    while (isProcessRunning(deadPid) !== false && deadPid > 100_000) deadPid -= 1;
    assert.equal(isProcessRunning(deadPid), false);
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: deadPid, createdAt: Date.now() }));
    const recovered = await withPublicationLock(
      filePath,
      async () => 'recovered-dead-pid',
      { maxAttempts: 10, retryDelayMs: 5, reclaimAfter: 1 },
    );
    assert.equal(recovered, 'recovered-dead-pid');
    await assert.rejects(() => stat(lockDir), { code: 'ENOENT' });

    // 3. Fresh ownerless legacy lock is respected until staleMs elapses, then reclaimed once aged.
    await mkdir(lockDir, { mode: 0o700 });
    await assert.rejects(
      () => withPublicationLock(
        filePath,
        async () => 'never',
        { maxAttempts: 3, retryDelayMs: 5, reclaimAfter: 1, staleMs: 60_000 },
      ),
      (error) => error.code === 'MCP_PUBLICATION_BUSY',
    );
    const oldTime = new Date(Date.now() - 120_000);
    await utimes(lockDir, oldTime, oldTime);
    const legacyRecovered = await withPublicationLock(
      filePath,
      async () => 'recovered-legacy',
      { maxAttempts: 10, retryDelayMs: 5, reclaimAfter: 1, staleMs: 30_000 },
    );
    assert.equal(legacyRecovered, 'recovered-legacy');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('one publication waits out the remaining grace period for an ownerless lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ownerless-'));
  const filePath = join(directory, 'runtime-endpoint.json');
  try {
    await mkdir(filePath + '.publishing');
    const lease = await withPublicationLock(filePath, () => 'published', { retryDelayMs: 0, staleMs: 600 });
    assert.equal(lease, 'published');
    await assert.rejects(stat(filePath + '.publishing'), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('concurrent publications recover a crashed publisher and respect the next live owner', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const directory = await mkdtemp(join(tmpdir(), 'dsh-publication-crash-'));
  const filePath = join(directory, 'runtime-endpoint.json');
  try {
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
      import { withPublicationLock } from './src/runtime/endpoint-discovery.js';
      await withPublicationLock(process.argv[1], () => process.exit(0));
    `, filePath], { cwd: new URL('../', import.meta.url), windowsHide: true });
    await stat(filePath + '.publishing');
    let inside = false;
    const publish = () => withPublicationLock(filePath, async () => {
      assert.equal(inside, false);
      inside = true;
      try {
        await assert.rejects(withPublicationLock(filePath, () => {}, {
          reclaimAfter: 0, maxAttempts: 0, staleMs: 0,
        }), { code: 'MCP_PUBLICATION_BUSY' });
      } finally {
        inside = false;
      }
    }, { reclaimAfter: 0 });
    const results = await Promise.allSettled([publish(), publish()]);
    for (const result of results) assert.equal(result.status, 'fulfilled', result.reason?.stack);
    await assert.rejects(stat(filePath + '.publishing'), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('sweep preserves older live listeners with or without an owner file and leaves unrelated files alone', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-live-hosts-'));
  const filePath = join(directory, 'runtime-endpoint.json');
  const listeners = [];
  try {
    for (let i = 0; i < 3; i++) listeners.push(await listenForHosts(filePath, () => {}));
    const paths = listeners.map(listener => join(directory, 'host-' + listener.instanceId));
    await rm(join(paths[0], 'owner.json'));
    const unrelated = join(directory, 'host-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    await mkdir(unrelated);
    await writeFile(join(unrelated, 'notes'), 'keep');
    const now = Date.now() + 120_000;
    const result = await cleanStaleHostDirectories(filePath, {
      keepInstanceIds: [listeners[2].instanceId], now,
    });
    assert.deepEqual(result, { removed: 0, failed: 0 });
    for (const path of paths) await stat(join(path, 'codex'));
    assert.equal(await readFile(join(unrelated, 'notes'), 'utf8'), 'keep');
  } finally {
    for (const listener of listeners) await listener.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test('cleanStaleHostDirectories removes dead and aged host directories while keeping active, fresh, and unrelated entries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-host-sweep-'));
  const filePath = join(directory, 'runtime-endpoint.json');
  const keepId = '11111111-1111-4111-8111-111111111111';
  const deadId = '22222222-2222-4222-8222-222222222222';
  const agedId = '33333333-3333-4333-8333-333333333333';
  const freshId = '44444444-4444-4444-8444-444444444444';
  const exitedId = '55555555-5555-4555-8555-555555555555';
  try {
    const stopped = await listenForHosts(filePath, () => {});
    await stopped.dispose();
    for (const name of [`host-${keepId}`, `host-${deadId}`, `host-${agedId}`, `host-${freshId}`, `host-${exitedId}`, 'host-custom']) {
      await mkdir(join(directory, name), { recursive: true });
      await writeFile(join(directory, name, 'codex'), stopped.port + ':' + 'a'.repeat(64));
    }
    const exitedPath = join(directory, `host-${exitedId}`);
    await writeFile(join(exitedPath, 'owner.json'), JSON.stringify({ pid: 2_147_483_640 }));
    const agedPath = join(directory, `host-${agedId}`);
    const oldTime = new Date(Date.now() - 120_000);
    await utimes(agedPath, oldTime, oldTime);

    const outcome = await cleanStaleHostDirectories(filePath, {
      keepInstanceIds: [keepId],
      knownDeadInstanceIds: [deadId],
      maxAgeMs: 60_000,
    });
    assert.deepEqual(outcome, { removed: 3, failed: 0 });
    await assert.rejects(() => stat(exitedPath), { code: 'ENOENT' });
    await stat(join(directory, `host-${keepId}`));
    await stat(join(directory, `host-${freshId}`));
    await stat(join(directory, 'host-custom'));
    await assert.rejects(() => stat(join(directory, `host-${deadId}`)), { code: 'ENOENT' });
    await assert.rejects(() => stat(agedPath), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
