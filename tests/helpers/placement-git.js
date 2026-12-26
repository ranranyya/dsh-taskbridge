// Real-Git temporary repository helpers for `tests/placement-*.test.js`.
// Strictly executes real `git` binaries against real temporary directories — zero Git mocks.

import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

import { runGitRaw } from '../../src/workspace/placement/store.js';

// Leave a real lease behind with a dead owner, without changing the test runner's PID.
export async function leaseInExitedProcess(store, taskId, head = null) {
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { SlotPool } from './src/workspace/placement/slots.js';
    const [store, taskId, head] = JSON.parse(process.argv[1]);
    const pool = new SlotPool();
    const { slotId } = await pool.leaseSlot(store, taskId);
    if (head) await pool.resetSlotToCommit(store, slotId, head);
    await pool.confirmAdmission(store.repoDir, slotId);
  `, JSON.stringify([store, taskId, head])], { cwd: new URL('../../', import.meta.url), windowsHide: true });
}

const TEST_GIT_ENV = Object.freeze({
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
});

/**
 * Create a clean temporary directory rooted under OS tmpdir (or optional parent root).
 * @param {string} [prefix] - directory name prefix.
 * @param {string} [parentDir] - optional base directory.
 * @returns {Promise<string>} canonical realpath of the created directory.
 */
export async function makeTempDir(prefix = 'tb-placement-', parentDir = tmpdir()) {
  await mkdir(parentDir, { recursive: true });
  const dir = await mkdtemp(join(parentDir, prefix));
  return await realpath(dir);
}

/**
 * Run real Git in `cwd`, throwing if `allowFail` is not set and exit code is non-zero.
 * @param {string} cwd - working directory.
 * @param {string[]} args - git argv.
 * @param {object} [options] - `{ allowFail, env, stdin, binary }`.
 * @returns {Promise<{ code: number, stdout: string | Buffer, stderr: string }>}
 */
export async function git(cwd, args, options = {}) {
  const res = await runGitRaw(['-C', cwd, ...args], {
    env: { ...TEST_GIT_ENV, ...(options.env ?? {}) },
    stdin: options.stdin,
    binary: options.binary,
  });
  if (!options.allowFail && res.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed (code=${res.code}): ${res.stderr}`);
  }
  return res;
}

/**
 * Write a file relative to `root`, creating parent directories automatically.
 * @param {string} root - repository or slot directory.
 * @param {string} relPath - POSIX relative path.
 * @param {string | Buffer} content - raw file bytes or UTF-8 string.
 */
export async function writeRepoFile(root, relPath, content) {
  const abs = join(root, ...relPath.split('/'));
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content);
  return abs;
}

/**
 * Initialize a real Git repository with optional config entries and an initial commit.
 * @param {string} dir - directory to initialize.
 * @param {Record<string, string | Buffer>} [files] - initial files to commit.
 * @param {Record<string, string>} [config] - repo-local git config pairs.
 * @returns {Promise<{ repoPath: string, head: string }>}
 */
export async function initRealRepo(dir, files = { 'README.md': 'hello\n' }, config = {}) {
  await mkdir(dir, { recursive: true });
  await git(dir, ['init', '-q']);
  await git(dir, ['config', 'user.name', 'Test User']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  // Pin deterministic repo-local `core.autocrlf=false` unless the test explicitly overrides it
  // (e.g. T-CRLF and T-CRASH pass `'core.autocrlf': 'true'`), so host-level Git for Windows
  // `/etc/gitconfig` (`core.autocrlf=true`) cannot skew non-CRLF tests.
  const effectiveConfig = { 'core.autocrlf': 'false', ...config };
  for (const [k, v] of Object.entries(effectiveConfig)) {
    await git(dir, ['config', k, String(v)]);
  }
  const entries = Object.entries(files);
  if (entries.length > 0) {
    for (const [relPath, content] of entries) {
      await writeRepoFile(dir, relPath, content);
    }
    await git(dir, ['add', '-A']);
    await git(dir, ['commit', '-q', '-m', 'initial commit']);
  }
  const headRes = await git(dir, ['rev-parse', '--verify', 'HEAD'], { allowFail: true });
  return {
    repoPath: await realpath(dir),
    head: headRes.code === 0 ? String(headRes.stdout).trim() : null,
  };
}

/**
 * Recursively fingerprint every file under `dir` (`relPath -> sha256`),
 * used by `T-ZT` to prove `S/.git` is byte-for-byte unchanged.
 * @param {string} dir - directory to fingerprint (e.g. `join(repoPath, '.git')`).
 * @returns {Promise<Record<string, string>>}
 */
export async function fingerprintTreeBytes(dir) {
  const result = {};
  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(current, entry.name);
      const rel = relative(dir, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const bytes = await readFile(full);
        result[rel] = createHash('sha256').update(bytes).digest('hex');
      }
    }
  }
  await walk(dir);
  return result;
}

/**
 * Enumerate every object stored directly in a Git directory's own object database
 * (excluding alternates) or via `git cat-file --batch-all-objects`, and check whether
 * any blob contains `needle`.
 * @param {string} gitDir - bare Store `.git` or slot `.git` directory.
 * @param {string | Buffer} needle - secret or marker to search for.
 * @returns {Promise<{ found: boolean, totalObjects: number, matchedShas: string[] }>}
 */
export async function searchGitObjectsForBytes(gitDir, needle) {
  const needleBuf = Buffer.isBuffer(needle) ? needle : Buffer.from(String(needle), 'utf8');
  const listRes = await runGitRaw(['--git-dir', gitDir, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype) %(objectsize)']);
  if (listRes.code !== 0) {
    return { found: false, totalObjects: 0, matchedShas: [] };
  }
  const lines = String(listRes.stdout).split(/\r?\n/u).filter(Boolean);
  const matchedShas = [];
  for (const line of lines) {
    const [sha, type] = line.split(' ');
    if (type !== 'blob') continue;
    const blobRes = await runGitRaw(['--git-dir', gitDir, 'cat-file', 'blob', sha], { binary: true });
    if (blobRes.code === 0 && Buffer.isBuffer(blobRes.stdout) && blobRes.stdout.includes(needleBuf)) {
      matchedShas.push(sha);
    }
  }
  return { found: matchedShas.length > 0, totalObjects: lines.length, matchedShas };
}

/**
 * List loose object SHAs present directly inside `<gitDir>/objects` (excluding alternates).
 * @param {string} gitDir - bare Store `.git` or slot `.git` directory.
 * @returns {Promise<string[]>}
 */
export async function listOwnLooseObjects(gitDir) {
  const objRoot = join(gitDir, 'objects');
  const shas = [];
  const entries = await readdir(objRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9a-f]{2}$/u.test(entry.name)) continue;
    const files = await readdir(join(objRoot, entry.name), { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (file.isFile() && /^[0-9a-f]{38}$/u.test(file.name)) {
        shas.push(`${entry.name}${file.name}`);
      }
    }
  }
  return shas.sort();
}

/**
 * Check if any own loose blob object in `<gitDir>/objects` contains `needle` (ignores alternates).
 * @param {string} gitDir - bare Store `.git` or slot `.git`.
 * @param {string | Buffer} needle - marker bytes.
 * @returns {Promise<{ found: boolean, matchedShas: string[] }>}
 */
export async function searchOwnLooseBlobsForBytes(gitDir, needle) {
  const needleBuf = Buffer.isBuffer(needle) ? needle : Buffer.from(String(needle), 'utf8');
  const shas = await listOwnLooseObjects(gitDir);
  const matchedShas = [];
  for (const sha of shas) {
    const typeRes = await runGitRaw(['--git-dir', gitDir, 'cat-file', '-t', sha]);
    if (typeRes.code !== 0 || String(typeRes.stdout).trim() !== 'blob') continue;
    const blobRes = await runGitRaw(['--git-dir', gitDir, 'cat-file', 'blob', sha], { binary: true });
    if (blobRes.code === 0 && Buffer.isBuffer(blobRes.stdout) && blobRes.stdout.includes(needleBuf)) {
      matchedShas.push(sha);
    }
  }
  return { found: matchedShas.length > 0, matchedShas };
}

/**
 * Create a large deterministic buffer of `sizeBytes` without slow string loops.
 * @param {number} sizeBytes - exact byte count.
 * @returns {Buffer}
 */
export function makeSizedBuffer(sizeBytes, tag = 'OVERSIZED_MARKER_') {
  const buf = Buffer.alloc(sizeBytes, 0x41);
  Buffer.from(`${tag}${randomBytes(4).toString('hex')}\n`, 'utf8').copy(buf, 0);
  return buf;
}

/**
 * Clean up a list of directories best-effort.
 * @param {string[]} dirs - directories to remove.
 */
export async function cleanupDirs(...dirs) {
  for (const dir of dirs) {
    if (typeof dir === 'string' && dir !== '') {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Check whether a path exists on disk.
 * @param {string} targetPath - absolute path.
 * @returns {Promise<boolean>}
 */
export async function pathExists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}
