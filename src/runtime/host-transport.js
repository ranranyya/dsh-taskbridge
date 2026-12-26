// One private listener per activation. The DSH WebServer authenticates its own
// clients; a stdio host has no DSH browser session and must never borrow one.
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { lstat, mkdir, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { isProcessRunning } from './endpoint-discovery.js';

const HOST_DIR_PATTERN = /^host-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u;
const DEFAULT_STALE_HOST_DIR_MS = 60_000;

const exec = promisify(execFile);
const hosts = new Map([
  ['codex', { connectionId: 'local-mcp', label: 'Codex' }], // retain the legacy task namespace
  ['antigravity', { connectionId: 'local-mcp:antigravity', label: 'Antigravity' }],
  ['claude-code', { connectionId: 'local-mcp:claude-code', label: 'Claude Code' }],
]);

export function localHostOwner(host = 'codex') {
  return hosts.get(host)?.connectionId ?? null;
}

// Protect an empty new directory BEFORE writing any credential. Never change
// the user's existing data directory or the ACL of another activation.
async function privateDirectory(path) {
  if (process.platform !== 'win32') return;
  const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const run = (program, args) => exec(join(system, program), args, { windowsHide: true, timeout: 5000 });
  const { stdout } = await run('whoami.exe', ['/user', '/fo', 'csv', '/nh']);
  const sid = stdout.match(/"((?:S-1-)[0-9-]+)"\s*$/u)?.[1];
  if (!sid) throw new Error('Cannot determine the local Windows SID');
  await run('icacls.exe', [path, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F']);
}

export async function listenForHosts(filePath, handler) {
  const instanceId = randomUUID();
  const directory = join(dirname(filePath), 'host-' + instanceId);
  const credentials = new Map();
  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    const supplied = Buffer.from(req.headers.authorization ?? '');
    for (const [key, connection] of credentials) {
      if (key.length !== supplied.length || !timingSafeEqual(key, supplied)) continue;
      return handler(req, res, { connection });
    }
    res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: { code: 'MCP_HOST_AUTH_REQUIRED', message: 'Refresh the local host integration.' } }));
  });
  let created = false;
  async function dispose() {
    credentials.clear();
    if (server.listening) {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    if (created) {
      await rm(directory, { force: true, recursive: true });
      created = false;
    }
  }
  try {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    await mkdir(directory, { mode: 0o700 });
    created = true;
    await privateDirectory(directory);
    await writeFile(join(directory, 'owner.json'), JSON.stringify({ pid: process.pid }), { mode: 0o600, flag: 'wx' });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    server.unref();
    for (const [host, connection] of hosts) {
      const key = randomBytes(32).toString('hex');
      await writeFile(join(directory, host), server.address().port + ':' + key, { mode: 0o600, flag: 'wx' });
      credentials.set(Buffer.from('Bearer ' + key), Object.freeze(connection));
    }
    return { instanceId, port: server.address().port, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

// Older activations have no PID file. Only a refused loopback connection
// proves that their listener is gone. Never send a credential to the port.
async function legacyListenerStopped(directory, entries) {
  let port;
  for (const name of entries) {
    const path = join(directory, name);
    if ((await lstat(path)).size > 128) return false;
    const match = /^(\d{1,5}):[0-9a-f]{64}$/u.exec(await readFile(path, 'utf8'));
    if (!match || !Number(match[1]) || Number(match[1]) > 65535) return false;
    if (port !== undefined && port !== Number(match[1])) return false;
    port = Number(match[1]);
  }
  if (port === undefined) return true;
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port, timeout: 3000 });
    const finish = stopped => { socket.destroy(); resolve(stopped); };
    socket.once('connect', () => finish(false));
    socket.once('timeout', () => finish(false));
    socket.once('error', error => finish(error.code === 'ECONNREFUSED'));
  });
}

export async function cleanStaleHostDirectories(filePath, {
  keepInstanceIds = [],
  knownDeadInstanceIds = [],
  maxAgeMs = DEFAULT_STALE_HOST_DIR_MS,
  now = Date.now(),
  logger = null,
} = {}) {
  const parent = dirname(filePath);
  let entries;
  try { entries = await readdir(parent, { withFileTypes: true }); }
  catch (error) {
    if (error?.code === 'ENOENT') return { removed: 0, failed: 0 };
    throw error;
  }
  const keep = new Set(keepInstanceIds.filter((id) => typeof id === 'string' && id !== ''));
  const knownDead = new Set(knownDeadInstanceIds.filter((id) => typeof id === 'string' && id !== ''));
  let removed = 0;
  let failed = 0;

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const match = HOST_DIR_PATTERN.exec(entry.name);
    if (!match) continue;
    const id = match[1];
    if (keep.has(id)) continue;

    const target = join(parent, entry.name);
    try {
      const meta = await lstat(target);
      if (meta.isSymbolicLink() || !meta.isDirectory()) continue;
      const files = await readdir(target, { withFileTypes: true });
      if (files.some(file => !file.isFile() || (!hosts.has(file.name)
        && file.name !== 'desktop-observer' && file.name !== 'owner.json'))) continue;
      const names = files.map(file => file.name);
      if (names.includes('owner.json')) {
        const owner = join(target, 'owner.json');
        if ((await lstat(owner)).size > 128) continue;
        const { pid } = JSON.parse(await readFile(owner, 'utf8'));
        if (isProcessRunning(pid) !== false) continue;
      } else if (!knownDead.has(id)) {
        if (now - meta.mtimeMs < maxAgeMs || !await legacyListenerStopped(target, names)) continue;
      }
      for (const name of names) await rm(join(target, name));
      await rmdir(target);
      removed += 1;
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      failed += 1;
      logger?.warn?.(`dsh-delegate: could not clean stale host credential directory ${entry.name} (${error?.code ?? 'error'})`);
    }
  }
  return { removed, failed };
}
