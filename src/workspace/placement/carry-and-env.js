// M3 isolated workspace helpers:
//  - Safe `carryPaths` validation, symlink/escape defense, copy & SHA-256 digesting (Spec §5.6, T-CARRY)
//  - Dependency lockfile digesting & optional `isolation.setupCommand` runner (Spec §5.6, D3)
//  - Isolated storage inspection & operator-initiated slot/Store deletion (Spec §5.7)

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { isInside } from '../locks.js';
import { PLACEMENT_CODES, PlacementError } from './store.js';
import { reapSlotProcesses } from './slots.js';

const LOCKFILE_EXACT_NAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'uv.lock',
  'poetry.lock',
  'pyproject.toml',
]);
const REQUIREMENTS_TXT_PATTERN = /^requirements.*\.txt$/i;
const DEFAULT_SETUP_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_SETUP_STDERR_BYTES = 4096;
const MAX_STAT_ENTRIES = 50_000;

/**
 * Validate and normalize `carryPaths` entries to repo-relative POSIX paths.
 * Rejects absolute paths, `..` traversal, `.git` internals, and control chars.
 * @param {unknown} carryPaths - array of strings or `{ path, allowSensitive }` objects.
 * @returns {string[]}
 */
export function normalizeCarryPathsStrict(carryPaths) {
  if (!Array.isArray(carryPaths) || carryPaths.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const entry of carryPaths) {
    const raw = typeof entry === 'string'
      ? entry
      : (entry && typeof entry === 'object' && typeof entry.path === 'string' ? entry.path : null);
    if (raw === null) {
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'invalid carryPaths entry', {});
    }
    const trimmed = raw.trim();
    if (trimmed === '' || /[\0\r\n]/u.test(trimmed)) {
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'carryPaths entry is empty or contains control characters', {
        path: trimmed,
      });
    }
    if (/^(?:[A-Za-z]:[\\/]|\\\\|\/|\\|[A-Za-z]:)/u.test(trimmed)) {
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'carryPaths must be repository-relative', {
        path: trimmed,
      });
    }
    let normalized = trimmed.replaceAll('\\', '/').replace(/\/+$/u, '');
    while (normalized.startsWith('./')) normalized = normalized.slice(2);
    const parts = normalized.split('/');
    if (normalized === '' || normalized === '.' || parts.some((p) => p === '' || p === '.' || p === '..')) {
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'carryPaths entry escapes repository boundaries', {
        path: trimmed,
      });
    }
    if (parts[0].toLowerCase() === '.git') {
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'carryPaths cannot reference .git internals', {
        path: trimmed,
      });
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/**
 * Inspect every segment of `relPath` beneath `rootReal` via `lstat`, rejecting any
 * symlink or Windows junction along ancestors or at the leaf, and verifying `realpath`
 * stays strictly inside `rootReal`.
 * @param {string} rootReal - canonical directory root.
 * @param {string} relPath - normalized POSIX relative path.
 * @param {{ requireExisting?: boolean }} [options]
 * @returns {Promise<{ exists: boolean, leafStat: import('node:fs').Stats | null, absPath: string }>}
 */
async function verifyNoSymlinkEscape(rootReal, relPath, { requireExisting = false } = {}) {
  const segments = relPath.split('/');
  let current = rootReal;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]);
    const isLeaf = i === segments.length - 1;
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        if (requireExisting) {
          return { exists: false, leafStat: null, absPath: join(rootReal, ...segments) };
        }
        // Remaining segments do not exist yet; safe to create below verified real directory.
        return { exists: false, leafStat: null, absPath: join(rootReal, ...segments) };
      }
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, `cannot inspect carry path ${relPath}`, {
        path: relPath,
        code: error?.code ?? null,
      });
    }
    if (info.isSymbolicLink()) {
      throw new PlacementError(
        PLACEMENT_CODES.slotUnavailable,
        `carryPaths entry "${relPath}" traverses a symbolic link or junction`,
        { path: relPath, reason: 'symlink-escape' },
      );
    }
    const segReal = await realpath(current).catch(() => null);
    if (!segReal || !isInside(rootReal, segReal)) {
      throw new PlacementError(
        PLACEMENT_CODES.slotUnavailable,
        `carryPaths entry "${relPath}" resolves outside the repository boundary`,
        { path: relPath, reason: 'outside-root' },
      );
    }
    if (!isLeaf && !info.isDirectory()) {
      throw new PlacementError(
        PLACEMENT_CODES.slotUnavailable,
        `carryPaths parent segment for "${relPath}" is not a directory`,
        { path: relPath, reason: 'parent-not-directory' },
      );
    }
    if (isLeaf) {
      return { exists: true, leafStat: info, absPath: current };
    }
  }
  return { exists: false, leafStat: null, absPath: join(rootReal, ...segments) };
}

/**
 * Safely copy configured `carryPaths` regular files from `sourceRoot` to `slotRoot` (Spec §5.6, T-CARRY).
 * Rejects path traversal (`..`), symlinks/junctions in either `S` or `slot`, and non-regular files.
 * Computes raw byte SHA-256 digests for every copied file so `seal()` can detect modifications/deletions.
 * @param {string} sourceRoot - source repository root.
 * @param {string} slotRoot - isolated slot root.
 * @param {unknown} carryPaths - configured carry path list.
 * @returns {Promise<{ carriedDigests: Record<string, string>, copiedPaths: string[], missingPaths: string[] }>}
 */
export async function copyCarryPathsToSlot(sourceRoot, slotRoot, carryPaths) {
  const relPaths = normalizeCarryPathsStrict(carryPaths);
  const carriedDigests = {};
  const copiedPaths = [];
  const missingPaths = [];
  if (relPaths.length === 0) {
    return { carriedDigests, copiedPaths, missingPaths };
  }

  const sourceReal = await realpath(resolve(sourceRoot));
  const slotReal = await realpath(resolve(slotRoot));

  for (const relPath of relPaths) {
    const srcCheck = await verifyNoSymlinkEscape(sourceReal, relPath, { requireExisting: true });
    if (!srcCheck.exists || !srcCheck.leafStat) {
      missingPaths.push(relPath);
      continue;
    }
    if (!srcCheck.leafStat.isFile()) {
      throw new PlacementError(
        PLACEMENT_CODES.slotUnavailable,
        `carryPaths entry "${relPath}" must be a regular file`,
        { path: relPath, reason: 'not-regular-file' },
      );
    }

    const dstCheck = await verifyNoSymlinkEscape(slotReal, relPath, { requireExisting: false });
    if (dstCheck.exists && dstCheck.leafStat && dstCheck.leafStat.isDirectory()) {
      throw new PlacementError(
        PLACEMENT_CODES.slotUnavailable,
        `carryPaths destination "${relPath}" collides with a directory in the isolated slot`,
        { path: relPath, reason: 'slot-target-is-directory' },
      );
    }

    const bytes = await readFile(srcCheck.absPath);
    const digest = createHash('sha256').update(bytes).digest('hex');
    await mkdir(dirname(dstCheck.absPath), { recursive: true });
    // Re-verify destination parent realpath after mkdir before writing.
    const dstParentReal = await realpath(dirname(dstCheck.absPath)).catch(() => null);
    if (!dstParentReal || !isInside(slotReal, dstParentReal)) {
      throw new PlacementError(
        PLACEMENT_CODES.slotUnavailable,
        `carryPaths destination parent for "${relPath}" resolves outside the isolated slot`,
        { path: relPath, reason: 'slot-outside-root' },
      );
    }
    await writeFile(dstCheck.absPath, bytes);
    carriedDigests[relPath] = digest;
    copiedPaths.push(relPath);
  }

  return { carriedDigests, copiedPaths, missingPaths };
}

/**
 * Compute SHA-256 digests of dependency lockfiles in the slot root (Spec §5.6, D3).
 * Covers `package-lock.json`, `pnpm-lock.yaml`, `uv.lock`, `poetry.lock`, `pyproject.toml`,
 * and any root `requirements*.txt` regular files.
 * @param {string} slotPath - isolated slot directory.
 * @returns {Promise<Record<string, string>>}
 */
export async function computeSlotLockDigests(slotPath) {
  let entries;
  try {
    entries = await readdir(slotPath, { withFileTypes: true });
  } catch {
    return {};
  }
  const names = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (LOCKFILE_EXACT_NAMES.has(entry.name) || REQUIREMENTS_TXT_PATTERN.test(entry.name)) {
      names.push(entry.name);
    }
  }
  names.sort();
  const digests = {};
  for (const name of names) {
    try {
      const bytes = await readFile(join(slotPath, name));
      digests[name] = createHash('sha256').update(bytes).digest('hex');
    } catch {
      // Unreadable file skipped safely.
    }
  }
  return digests;
}

/**
 * Compare two lockfile digest maps and report changed/added/removed lockfiles.
 * @param {Record<string, string> | null | undefined} previous
 * @param {Record<string, string> | null | undefined} current
 * @returns {{ changed: boolean, changedFiles: string[] }}
 */
export function diffLockDigests(previous, current) {
  const curr = current && typeof current === 'object' ? current : {};
  if (!previous || typeof previous !== 'object') {
    return { changed: true, changedFiles: Object.keys(curr).sort() };
  }
  const keys = new Set([...Object.keys(previous), ...Object.keys(curr)]);
  const changedFiles = [];
  for (const key of keys) {
    if (previous[key] !== curr[key]) changedFiles.push(key);
  }
  changedFiles.sort();
  return { changed: changedFiles.length > 0, changedFiles };
}

/**
 * Execute an optional `isolation.setupCommand` inside the isolated slot directory (Spec §5.6).
 * @param {string} slotPath - isolated slot directory.
 * @param {string} command - shell command string configured by the operator.
 * @param {object} [options] - `{ timeoutMs, signal, env }`.
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
export async function runSlotSetupCommand(slotPath, command, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.trunc(options.timeoutMs)
    : DEFAULT_SETUP_TIMEOUT_MS;

  return await new Promise((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      rejectPromise(new PlacementError('JOB_CANCELLED', 'setupCommand was cancelled before start', {}));
      return;
    }
    const child = spawn(command, {
      cwd: slotPath,
      env: { ...process.env, ...(options.env ?? {}) },
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let settled = false;
    let outBytes = 0;
    let errBytes = 0;
    const outChunks = [];
    const errChunks = [];

    const killChild = () => {
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          }).unref?.();
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // Ignore cleanup errors.
      }
    };

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onAbort && options.signal) options.signal.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(value);
    };

    const timer = setTimeout(() => {
      killChild();
      finish(new PlacementError(PLACEMENT_CODES.slotUnavailable, `isolated setupCommand timed out after ${timeoutMs}ms`, {
        timeoutMs,
      }));
    }, timeoutMs);
    timer.unref?.();

    let onAbort = null;
    if (options.signal) {
      onAbort = () => {
        killChild();
        finish(new PlacementError('JOB_CANCELLED', 'isolated setupCommand was cancelled', {}));
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      if (outBytes < MAX_SETUP_STDERR_BYTES) {
        outChunks.push(chunk.subarray(0, MAX_SETUP_STDERR_BYTES - outBytes));
        outBytes += chunk.length;
      }
    });
    child.stderr.on('data', (chunk) => {
      if (errBytes < MAX_SETUP_STDERR_BYTES) {
        errChunks.push(chunk.subarray(0, MAX_SETUP_STDERR_BYTES - errBytes));
        errBytes += chunk.length;
      }
    });
    child.on('error', (error) => {
      finish(new PlacementError(PLACEMENT_CODES.slotUnavailable, 'failed to spawn isolated setupCommand', {
        cause: error?.code ?? error?.message ?? 'spawn-error',
      }));
    });
    child.on('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8').trim();
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      const exitCode = typeof code === 'number' ? code : 1;
      if (exitCode !== 0) {
        finish(new PlacementError(
          PLACEMENT_CODES.slotUnavailable,
          `isolated setupCommand exited with code ${exitCode}`,
          { exitCode, stderr: stderr.slice(0, 600), stdout: stdout.slice(0, 600) },
        ));
        return;
      }
      finish(null, { exitCode: 0, stdout, stderr });
    });
  });
}

/**
 * Bounded disk usage calculation for a directory (skips symlinks, caps visited entries).
 * @param {string} dirPath
 * @returns {Promise<{ bytes: number, truncated: boolean }>}
 */
async function measureDirectoryBytes(dirPath) {
  let bytes = 0;
  let visited = 0;
  let truncated = false;
  const queue = [dirPath];
  while (queue.length > 0) {
    const current = queue.shift();
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_STAT_ENTRIES) {
        truncated = true;
        return { bytes, truncated };
      }
      if (entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(full);
      } else if (entry.isFile()) {
        try {
          const info = await stat(full);
          bytes += info.size;
        } catch {
          // Ignore transient disappearance.
        }
      }
    }
  }
  return { bytes, truncated };
}

/**
 * Check whether a repo directory has any in-flight `applying` promotion transaction.
 * @param {string} repoDir
 * @returns {Promise<boolean>}
 */
async function hasApplyingPromotionTx(repoDir) {
  const backupRoot = join(repoDir, 'promote-backup');
  let entries;
  try {
    entries = await readdir(backupRoot, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const raw = await readFile(join(backupRoot, entry.name, 'tx.json'), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed?.state === 'applying') return true;
    } catch {
      // Ignore unreadable/partial files.
    }
  }
  return false;
}

/**
 * Inspect isolated Stores and slot directories across one or more candidate slotRoots (Spec §5.7).
 * @param {string[]} slotRoots - candidate slot root directories.
 * @returns {Promise<{ slotRoots: string[], repositories: object[] }>}
 */
export async function inspectIsolatedStorage(slotRoots) {
  const seenRoots = new Set();
  const resolvedRoots = [];
  for (const candidate of slotRoots ?? []) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue;
    const real = await realpath(resolve(candidate)).catch(() => null);
    if (!real) continue;
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    resolvedRoots.push(real);
  }

  const repositories = [];
  for (const root of resolvedRoots) {
    let repoEntries;
    try {
      repoEntries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of repoEntries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const repoDir = join(root, entry.name);
      const storePath = join(repoDir, 'store.git');
      const slotsMetaPath = join(repoDir, 'slots.json');
      const storeExists = await stat(join(storePath, 'HEAD')).then((s) => s.isFile()).catch(() => false);
      let meta = null;
      try {
        const raw = await readFile(slotsMetaPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') meta = parsed;
      } catch {
        meta = null;
      }
      if (!storeExists && !meta) continue;

      const storeSize = storeExists ? await measureDirectoryBytes(storePath) : { bytes: 0, truncated: false };
      const slots = [];
      const slotMap = meta?.slots && typeof meta.slots === 'object' ? meta.slots : {};
      const slotIds = new Set(Object.keys(slotMap));
      const subEntries = await readdir(repoDir, { withFileTypes: true }).catch(() => []);
      for (const sub of subEntries) {
        if (sub.isDirectory() && /^slot-\d+$/u.test(sub.name)) slotIds.add(sub.name);
      }

      for (const slotId of [...slotIds].sort()) {
        const record = slotMap[slotId] ?? null;
        const slotPath = join(repoDir, slotId);
        const existsOnDisk = await stat(slotPath).then((s) => s.isDirectory()).catch(() => false);
        if (!existsOnDisk && (!record || record.state === 'absent')) continue;
        const size = existsOnDisk ? await measureDirectoryBytes(slotPath) : { bytes: 0, truncated: false };
        slots.push({
          slotId,
          slotPath,
          state: record?.state ?? (existsOnDisk ? 'idle' : 'absent'),
          leasedBy: record?.leasedBy ?? null,
          slotGeneration: record?.slotGeneration ?? 0,
          envReady: record?.envReady === true,
          lastSealedTaskId: record?.lastSealedTaskId ?? null,
          bytes: size.bytes,
          bytesTruncated: size.truncated,
          existsOnDisk,
        });
      }

      const applyingTx = await hasApplyingPromotionTx(repoDir);
      repositories.push({
        repoKey: meta?.repoKey ?? entry.name,
        repoDir,
        slotRoot: root,
        sourcePath: typeof meta?.sourcePath === 'string' ? meta.sourcePath : null,
        sourcePathDigest: typeof meta?.sourcePathDigest === 'string' ? meta.sourcePathDigest : null,
        storeExists,
        storeBytes: storeSize.bytes,
        storeBytesTruncated: storeSize.truncated,
        applyingTx,
        slots,
      });
    }
  }

  repositories.sort((a, b) => String(a.sourcePath ?? a.repoKey).localeCompare(String(b.sourcePath ?? b.repoKey)));
  return { slotRoots: resolvedRoots, repositories };
}

/**
 * Delete one idle/broken isolated slot directory while leaving its repository Store intact (Spec §5.7).
 * Refuses if the slot is currently leased.
 * @param {import('./slots.js').SlotPool} slotPool
 * @param {string} repoDir
 * @param {string} slotId
 * @param {object} [options]
 * @returns {Promise<{ deleted: boolean, slotId: string, repoDir: string }>}
 */
export async function deleteIsolatedSlot(slotPool, repoDir, slotId, options = {}) {
  if (!/^slot-\d+$/u.test(String(slotId ?? ''))) {
    throw new PlacementError('ISOLATION_CLEANUP_INVALID', 'invalid slotId', { slotId });
  }
  return await slotPool.serialize(repoDir, async () => {
    const doc = await slotPool.readDocument(repoDir);
    const entry = doc.slots?.[slotId] ?? null;
    if (entry && entry.state === 'leased') {
      throw new PlacementError(
        'ISOLATION_SLOT_IN_USE',
        `slot ${slotId} is currently leased by ${entry.leasedBy ?? 'an active task'}`,
        { slotId, leasedBy: entry.leasedBy ?? null },
      );
    }
    const slotPath = join(repoDir, slotId);
    await reapSlotProcesses(slotPath, {
      processReaper: options.processReaper,
      signal: options.signal,
    }).catch(() => {});
    await rm(slotPath, { recursive: true, force: true });
    if (entry) {
      entry.state = 'absent';
      entry.leasedBy = null;
      entry.slotGeneration = (Number.isSafeInteger(entry.slotGeneration) ? entry.slotGeneration : 0) + 1;
      entry.lastSealedTaskId = null;
      entry.lastCarriedPaths = [];
      entry.envReady = false;
      entry.lockDigests = null;
      entry.updatedAt = Date.now();
      doc.slots[slotId] = entry;
      await slotPool.writeDocument(repoDir, doc);
    }
    return { deleted: true, slotId, repoDir };
  });
}

/**
 * Delete an entire repository isolated directory (Store + slots) after confirming no slot
 * is leased and no `applying` promotion transaction is in progress (Spec §5.7).
 * @param {import('./slots.js').SlotPool} slotPool
 * @param {string} repoDir
 * @param {object} [options]
 * @returns {Promise<{ deleted: boolean, repoDir: string }>}
 */
export async function deleteIsolatedRepoStore(slotPool, repoDir, options = {}) {
  return await slotPool.serialize(repoDir, async () => {
    const doc = await slotPool.readDocument(repoDir);
    for (const [slotId, entry] of Object.entries(doc.slots ?? {})) {
      if (entry?.state === 'leased') {
        throw new PlacementError(
          'ISOLATION_STORE_IN_USE',
          `cannot delete Store while slot ${slotId} is leased by ${entry.leasedBy ?? 'an active task'}`,
          { slotId, leasedBy: entry.leasedBy ?? null },
        );
      }
    }
    if (await hasApplyingPromotionTx(repoDir)) {
      throw new PlacementError(
        'ISOLATION_STORE_IN_USE',
        'cannot delete Store while a promotion transaction is in applying state',
        { repoDir },
      );
    }
    for (const slotId of Object.keys(doc.slots ?? {})) {
      await reapSlotProcesses(join(repoDir, slotId), {
        processReaper: options.processReaper,
        signal: options.signal,
      }).catch(() => {});
    }
    await rm(repoDir, { recursive: true, force: true });
    return { deleted: true, repoDir };
  });
}
