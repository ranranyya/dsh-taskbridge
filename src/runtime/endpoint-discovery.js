import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { lstat, readFile, rm, mkdir, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { writeFileAtomic } from '../config/store.js';

// Serialize publication and conditional removal even across overlapping
// plugin instances. Never steal a possibly live lock after a timeout.
export async function withPublicationLock(filePath, action) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const lock = filePath + '.publishing';
  for (let i = 0; ; i++) {
    try { await mkdir(lock, { mode: 0o700 }); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (i >= 100) throw new EndpointDiscoveryError('MCP_PUBLICATION_BUSY',
        'Endpoint publication is locked. Stop all Desktop instances before removing a stale .publishing directory.');
      await delay(20);
    }
  }
  try { return await action(); }
  finally { await rmdir(lock); }
}

export const ENDPOINT_DISCOVERY_FILE = 'runtime-endpoint.json';
export const ENDPOINT_DISCOVERY_SCHEMA = 1;
const MAX_DISCOVERY_BYTES = 4096;

export class EndpointDiscoveryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'EndpointDiscoveryError';
    this.code = code;
  }
}

export function resolveEndpointDiscoveryPath(env = process.env, homeDirectory = homedir()) {
  const configuredPath = typeof env.DSH_DELEGATE_DISCOVERY_FILE === 'string'
    ? env.DSH_DELEGATE_DISCOVERY_FILE.trim()
    : '';
  if (configuredPath !== '') {
    if (!isAbsolute(configuredPath)) {
      throw new EndpointDiscoveryError('MCP_CONFIG_INVALID', 'DSH_DELEGATE_DISCOVERY_FILE must be an absolute path');
    }
    return resolve(configuredPath);
  }

  return resolveDefaultEndpointDiscoveryPath(env, homeDirectory);
}

export function resolveDefaultEndpointDiscoveryPath(env = process.env, homeDirectory = homedir()) {
  const configuredHome = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  const dshHome = configuredHome === '' ? join(homeDirectory, '.dsh') : configuredHome;
  return join(resolve(dshHome), 'data', 'dsh-delegate', ENDPOINT_DISCOVERY_FILE);
}

export function isProcessRunning(processId) {
  if (!Number.isSafeInteger(processId) || processId < 1) return null;
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    return null;
  }
}

export async function publishRuntimeEndpoint({
  filePath,
  privateInstance,
  host,
  port,
  protocol = 'http:',
  processId = process.pid,
  now = new Date(),
}) {
  if (host !== '127.0.0.1') {
    throw new EndpointDiscoveryError(
      'MCP_ENDPOINT_BIND_UNSUPPORTED',
      'the DSH endpoint must bind to 127.0.0.1; non-loopback listener bindings are unsupported for the local execution plane',
    );
  }
  const normalizedProtocol = protocol === undefined ? 'http:' : protocol;
  if (normalizedProtocol !== 'http:') {
    throw new EndpointDiscoveryError(
      'MCP_ENDPOINT_PROTOCOL_UNSUPPORTED',
      'HTTPS auto-discovery is unsupported for the local DSH execution endpoint; configure plain loopback HTTP on 127.0.0.1 without disabling TLS certificate verification',
    );
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new EndpointDiscoveryError('MCP_ENDPOINT_INVALID', 'the DSH endpoint port is invalid');
  }
  if (!Number.isSafeInteger(processId) || processId < 1) {
    throw new EndpointDiscoveryError('MCP_ENDPOINT_INVALID', 'the DSH process id is invalid');
  }

  const record = {
    schemaVersion: privateInstance ? 2 : ENDPOINT_DISCOVERY_SCHEMA,
    protocol: 'http:',
    host,
    port,
    processId,
    instanceId: privateInstance ?? randomUUID(),
    updatedAt: now.toISOString(),
  };
  await withPublicationLock(filePath, () => writeFileAtomic(filePath, `${JSON.stringify(record)}\n`));

  return {
    filePath,
    instanceId: record.instanceId,
    async dispose() {
      try {
        await withPublicationLock(filePath, async () => {
          const current = await readDiscoveryRecord(filePath);
          if (current.instanceId === record.instanceId) await rm(filePath, { force: true });
        });
      } catch { /* An unreadable or replaced record is not this instance's file to remove. */ }
    },
  };
}

export async function readRuntimeEndpoint(filePath) {
  const record = await readDiscoveryRecord(filePath);
  return Object.freeze({
    ...(record.schemaVersion === 2 ? { authenticated: true } : {}),
    baseUrl: `http://${record.host}:${record.port}`,
    host: record.host,
    port: record.port,
    processId: record.processId,
    instanceId: record.instanceId,
    updatedAt: record.updatedAt,
  });
}

async function readDiscoveryRecord(filePath) {
  let metadata;
  try {
    metadata = await lstat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new EndpointDiscoveryError(
        'MCP_ENDPOINT_NOT_FOUND',
        'no DSH endpoint is published; start DSH with the same dsh-delegate build that published one, or set DSH_DELEGATE_BASE_URL',
      );
    }
    throw new EndpointDiscoveryError('MCP_ENDPOINT_READ_FAILED', 'the DSH endpoint discovery file could not be read');
  }
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_DISCOVERY_BYTES) {
    throw new EndpointDiscoveryError('MCP_ENDPOINT_INVALID', 'the DSH endpoint discovery file is not a bounded regular file');
  }

  let record;
  try {
    record = JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    throw new EndpointDiscoveryError('MCP_ENDPOINT_INVALID', 'the DSH endpoint discovery file is malformed');
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)
    || ![ENDPOINT_DISCOVERY_SCHEMA, 2].includes(record.schemaVersion)
    || (record.schemaVersion === 2 && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(record.instanceId))) {
    throw new EndpointDiscoveryError('MCP_ENDPOINT_INVALID', 'invalid endpoint record; reload the TaskBridge MCP after upgrading to 2.0');
  }
  if (record.protocol !== undefined && record.protocol !== 'http:') {
    throw new EndpointDiscoveryError(
      'MCP_ENDPOINT_PROTOCOL_UNSUPPORTED',
      'the DSH endpoint discovery record declares an unsupported non-HTTP protocol; HTTPS auto-discovery is unsupported for the local execution plane',
    );
  }
  if (record.host !== '127.0.0.1') {
    throw new EndpointDiscoveryError(
      'MCP_ENDPOINT_INVALID',
      'the DSH endpoint discovery record names a non-loopback host; only 127.0.0.1 loopback bindings are supported',
    );
  }
  if (!Number.isInteger(record.port) || record.port < 1 || record.port > 65_535
    || !Number.isSafeInteger(record.processId) || record.processId < 1
    || typeof record.instanceId !== 'string' || record.instanceId.length < 16 || record.instanceId.length > 100
    || typeof record.updatedAt !== 'string' || !Number.isFinite(Date.parse(record.updatedAt))) {
    throw new EndpointDiscoveryError('MCP_ENDPOINT_INVALID', 'invalid endpoint record; reload the TaskBridge MCP after upgrading to 2.0');
  }
  return record;
}

// No credentials in discovery, status, tool output, errors or external URL overrides.
export async function localAuthorization(filePath, endpoint, host = 'codex') {
  if (!['codex', 'antigravity', 'claude-code'].includes(host)) {
    throw new EndpointDiscoveryError('MCP_HOST_INVALID', 'unsupported local host integration');
  }
  const dir = join(dirname(filePath), 'host-' + endpoint.instanceId);
  const path = join(dir, host);
  try {
    const meta = await lstat(path);
    if (!(await lstat(dir)).isDirectory() || !meta.isFile() || meta.size > 128
      || (process.platform !== 'win32' && (meta.mode & 0o077) !== 0)) throw new Error();
    const [port, key] = (await readFile(path, 'utf8')).split(':');
    if (port !== String(endpoint.port) || !/^[0-9a-f]{64}$/u.test(key)) throw new Error();
    return 'Bearer ' + key;
  } catch {
    throw new EndpointDiscoveryError('MCP_HOST_AUTH_UNAVAILABLE', 'Refresh the local TaskBridge connection.');
  }
}
