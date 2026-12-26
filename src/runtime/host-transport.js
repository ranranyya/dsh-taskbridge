// One private listener per activation. The DSH WebServer authenticates its own
// clients; a stdio host has no DSH browser session and must never borrow one.
import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';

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

// Sweep `host-<uuid>` credential directories left behind by crashed activations
// without touching the active instance, a live previous instance, symlinks, or
// freshly created directories from an overlapping startup.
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
    if (!knownDead.has(id)) {
      let meta;
      try { meta = await lstat(target); }
      catch { continue; }
      if (meta.isSymbolicLink() || !meta.isDirectory()) continue;
      if (now - meta.mtimeMs < maxAgeMs) continue;
    }

    try {
      await rm(target, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      failed += 1;
      logger?.warn?.(`dsh-delegate: could not clean stale host credential directory ${entry.name} (${error?.code ?? 'error'})`);
    }
  }
  return { removed, failed };
}
