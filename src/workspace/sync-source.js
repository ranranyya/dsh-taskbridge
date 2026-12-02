// Safe, zero-destruction worktree-to-source synchronization.
//
// Called ONLY after a durable `accepted` host review when the host explicitly passes
// a final accepted review on a `worktree`-isolated task.
//
// Guarantees enforced before a single byte of `sourcePath` is mutated:
//  1. Both `sourcePath` and `executionPath` are real directories held under exclusive
//     in-process workspace leases (acquired in canonical path order to avoid deadlocks).
//  2. Both checkouts are Git worktree roots whose `HEAD` still equals the pinned `baseHead`.
//  3. Every touched relative path (tracked diff + untracked files) is validated against
//     traversal, `.git/` internals, Windows ADS/drive syntax, symlinks (on disk AND in Git
//     mode `120000`), submodules (`160000`), and `isSensitivePath`.
//  4. Idempotency: skip changes already present in `sourcePath`. If all match, return
//     `already-synced`. Match tracked files using Git content and modes.
//  5. Conflict precheck: any overlapping edit with a different final state, any untracked
//     collision with different content, or any `git apply --check` failure aborts with
//     ZERO bytes modified in `sourcePath` and returns the bounded `conflictingPaths` list.
//  6. Never stages (`git add`), commits (`git commit`), stashes, or pushes.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, win32 } from 'node:path';

import { isSensitivePath, redactText } from '../config/redact.js';
import { AUDIT_LIMITS, parseStatusZ } from './audit.js';
import { LOCK_CODES, LOCK_MODES, isInside, resolveWorkspacePath } from './locks.js';

/** Hard safety bounds for worktree-to-source sync. */
export const SOURCE_SYNC_LIMITS = Object.freeze({
  maxFiles: AUDIT_LIMITS.statusEntries,
  maxReportedFiles: AUDIT_LIMITS.files,
  maxReportedConflicts: 100,
  maxPatchBytes: 16 * 1024 * 1024,
  maxUntrackedTotalBytes: 32 * 1024 * 1024,
  gitTimeoutMs: 15_000,
  stderrChars: 400,
});

/** Closed vocabulary of machine-readable sync reasons. */
export const SOURCE_SYNC_REASONS = Object.freeze({
  synced: 'synced',
  alreadySynced: 'already-synced',
  noChanges: 'no-changes',
  sharedInPlace: 'shared-in-place',
  conflict: 'conflict',
  sourceHeadChanged: 'source-head-changed',
  executionHeadChanged: 'execution-head-changed',
  sensitivePathBlocked: 'sensitive-path-blocked',
  unsafePath: 'symlink-or-unsafe-path',
  workspaceBusy: 'workspace-busy',
  delegationDisabled: 'delegation-disabled',
  reviewNotDurable: 'review-not-durable',
  baselineMissing: 'baseline-missing',
  verifiedSnapshotMissing: 'verified-snapshot-missing',
  reviewedSnapshotChanged: 'reviewed-snapshot-changed',
  pathUnavailable: 'path-unavailable',
  tooManyChanges: 'too-many-changes',
  patchTooLarge: 'patch-too-large',
  applyFailed: 'apply-failed',
  gitUnavailable: 'git-unavailable',
});

const SHA_RE = /^[0-9a-f]{40}$/iu;
const UNMERGED_STATUS = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function samePath(left, right) {
  if (process.platform === 'win32') {
    return win32.normalize(String(left)).toLowerCase() === win32.normalize(String(right)).toLowerCase();
  }
  const trim = (value) => String(value).replace(/[\\/]+$/, '');
  return trim(left) === trim(right);
}

function lockOrderKey(path) {
  const normalized = String(path).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function boundedList(items, limit) {
  const unique = [...new Set(items)].sort();
  return {
    items: unique.slice(0, limit),
    total: unique.length,
    truncated: unique.length > limit,
  };
}

function syncOutcome({ applied, reason, changedFiles = [], conflictingPaths = [], error = null }) {
  const files = boundedList(changedFiles, SOURCE_SYNC_LIMITS.maxReportedFiles);
  const conflicts = boundedList(conflictingPaths, SOURCE_SYNC_LIMITS.maxReportedConflicts);
  return {
    applied: applied === true,
    reason,
    changedFiles: files.items,
    ...(files.truncated ? { changedFilesTotal: files.total, changedFilesTruncated: true } : {}),
    conflictingPaths: conflicts.items,
    ...(conflicts.truncated ? { conflictingPathsTotal: conflicts.total } : {}),
    ...(typeof error === 'string' && error !== '' ? { error: redactText(error).slice(0, SOURCE_SYNC_LIMITS.stderrChars) } : {}),
  };
}

/**
 * Execute git with exact binary stdout and optional binary stdin.
 * @param {string} cwd - working directory.
 * @param {string[]} args - git arguments.
 * @param {{ input?: Buffer, timeoutMs?: number, maxBytes?: number }} [options] - runner options.
 * @returns {Promise<{ ok: true, code: number, stdout: Buffer, stderr: Buffer } | { ok: false, unavailable: boolean, message: string }>} result.
 */
function runGitBinary(cwd, args, options = {}) {
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : SOURCE_SYNC_LIMITS.gitTimeoutMs;
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : SOURCE_SYNC_LIMITS.maxPatchBytes;
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn('git', ['-c', 'core.quotepath=false', ...args], {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : '';
      resolvePromise({
        ok: false,
        unavailable: code === 'ENOENT' || code === 'EPERM' || code === 'EACCES',
        message: error?.message ?? 'git could not be spawned',
      });
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let overflow = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, unavailable: false, message: 'git timed out' });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > maxBytes) {
        overflow = true;
        try { child.kill(); } catch { /* ignore */ }
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (errBytes < 64 * 1024) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      }
    });
    child.on('error', (error) => {
      const code = typeof error?.code === 'string' ? error.code : '';
      finish({
        ok: false,
        unavailable: code === 'ENOENT' || code === 'EPERM' || code === 'EACCES',
        message: error?.message ?? 'git failed to spawn',
      });
    });
    child.on('close', (code) => {
      if (overflow) {
        finish({ ok: false, unavailable: false, overflow: true, message: 'git output exceeded size limit' });
        return;
      }
      finish({
        ok: true,
        code: typeof code === 'number' ? code : 1,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks),
      });
    });

    child.stdin.on('error', () => { /* ignore EPIPE if git exits early */ });
    if (Buffer.isBuffer(options.input) && options.input.length > 0) {
      child.stdin.end(options.input);
    } else {
      child.stdin.end();
    }
  });
}

/**
 * Validate a git-reported relative POSIX path for safe filesystem resolution.
 * @param {string} relPath - relative path from git output.
 * @returns {string[] | null} validated path segments, or null if unsafe.
 */
function safeSegments(relPath) {
  if (typeof relPath !== 'string' || relPath === '' || relPath.includes('\0')) return null;
  if (/[\x00-\x1f]/u.test(relPath)) return null;
  if (relPath.startsWith('/') || relPath.startsWith('\\') || relPath.includes(':')) return null;
  const parts = relPath.split(/[\\/]/u);
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return null;
  }
  if (parts[0].toLowerCase() === '.git') return null;
  return parts;
}

/**
 * Parse `git diff --raw -z <baseHead>` output.
 * @param {string} stdout - NUL-delimited raw diff output.
 * @returns {Array<{ oldMode: string, newMode: string, status: string, path: string, from: string | null }>} entries.
 */
function parseRawDiffZ(stdout) {
  if (typeof stdout !== 'string' || stdout === '') return [];
  const tokens = stdout.split('\0');
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const meta = tokens[index];
    if (meta === '') continue;
    if (!meta.startsWith(':')) continue;
    const match = /^:([0-7]{6})\s+([0-7]{6})\s+[0-9a-f]+\s+[0-9a-f]+\s+([A-Z][0-9]*)$/iu.exec(meta);
    if (match === null) continue;
    const [, oldMode, newMode, status] = match;
    const isRenameOrCopy = status.startsWith('R') || status.startsWith('C');
    const firstPath = tokens[index + 1] ?? '';
    if (firstPath === '') continue;
    index += 1;
    let from = null;
    let path = firstPath;
    if (isRenameOrCopy) {
      const secondPath = tokens[index + 1] ?? '';
      if (secondPath !== '') {
        from = firstPath;
        path = secondPath;
        index += 1;
      }
    }
    entries.push({ oldMode, newMode, status, path, from });
  }
  return entries;
}

/**
 * Inspect a path and every existing ancestor inside `root` without following symlinks.
 * @param {string} root - resolved real workspace root.
 * @param {string[]} parts - validated relative path segments.
 * @returns {Promise<{ ok: true, target: string, stat: import('node:fs').Stats | null } | { ok: false, reason: 'symlink' | 'not-directory' | 'not-file' | 'outside' }>} result.
 */
async function inspectPathChain(root, parts) {
  const target = resolve(root, ...parts);
  if (!isInside(root, target) || samePath(root, target)) {
    return { ok: false, reason: 'outside' };
  }
  let cursor = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor = join(cursor, parts[i]);
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) return { ok: false, reason: 'symlink' };
      if (!info.isDirectory()) return { ok: false, reason: 'not-directory' };
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, target, stat: null };
      throw error;
    }
  }
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    if (!info.isFile()) return { ok: false, reason: 'not-file' };
    return { ok: true, target, stat: info };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, target, stat: null };
    throw error;
  }
}

/**
 * Extract candidate file paths mentioned in `git apply --check` stderr diagnostics.
 * @param {string} stderrText - git stderr output.
 * @returns {string[]} extracted relative paths.
 */
function parseApplyConflictPaths(stderrText) {
  const paths = [];
  for (const line of String(stderrText ?? '').split(/\r?\n/u)) {
    const patterns = [
      /^error:\s+patch failed:\s+(.+?):\d+$/u,
      /^error:\s+(.+?):\s+(?:patch does not apply|already exists in working directory|does not exist in working tree|No such file or directory)/u,
    ];
    for (const pattern of patterns) {
      const match = pattern.exec(line.trim());
      if (match !== null && match[1]) {
        paths.push(match[1].trim());
        break;
      }
    }
  }
  return paths;
}

async function writeBufferAtomic(targetPath, content, mode = null) {
  const parent = dirname(targetPath);
  await mkdir(parent, { recursive: true });
  const tempPath = join(parent, `.dsh-sync-${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tempPath, content, mode !== null ? { mode } : undefined);
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function removeEmptyAncestors(root, relParts) {
  let cursor = dirname(resolve(root, ...relParts));
  while (!samePath(cursor, root) && isInside(root, cursor)) {
    try {
      await rmdir(cursor);
    } catch {
      break;
    }
    cursor = dirname(cursor);
  }
}

async function readHead(gitExec, cwd) {
  const top = await gitExec(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return { ok: false, unavailable: top.unavailable, message: top.message };
  if (top.code !== 0) return { ok: false, unavailable: false, notRepo: true, message: top.stderr.toString('utf8').trim() };
  const topLevel = top.stdout.toString('utf8').trim();
  const realTop = await resolveWorkspacePath(topLevel).catch(() => topLevel);
  if (!samePath(realTop, cwd)) {
    return { ok: false, unavailable: false, notRoot: true, message: 'path is not a git worktree root' };
  }
  const head = await gitExec(cwd, ['rev-parse', '--verify', 'HEAD']);
  if (!head.ok) return { ok: false, unavailable: head.unavailable, message: head.message };
  if (head.code !== 0) return { ok: false, unavailable: false, notRepo: true, message: head.stderr.toString('utf8').trim() };
  return { ok: true, head: head.stdout.toString('utf8').trim() };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function syncDigest(patch, buffers) {
  const files = [...buffers.keys()].sort().map((path) => {
    const { bytes, mode } = buffers.get(path);
    return [path, mode, sha256(bytes)];
  });
  return sha256(JSON.stringify([sha256(patch), files]));
}

function entryPaths({ path, from }) {
  return from === null ? [path] : [from, path];
}

function gitPathKey(path) {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

async function hashTrackedFiles(gitExec, root, paths) {
  if (paths.length === 0) return new Map();
  // Git accepts C-quoted paths on stdin. This avoids shell and command-line length limits.
  const input = Buffer.from(paths.map((path) => JSON.stringify(path) + '\n').join(''));
  const result = await gitExec(root, ['hash-object', '--stdin-paths'], { input });
  if (!result.ok || result.code !== 0) return null;
  const hashes = result.stdout.toString('ascii').trim().split('\n').map((hash) => hash.trim());
  if (hashes.length !== paths.length || hashes.some((hash) => !SHA_RE.test(hash))) return null;
  return new Map(paths.map((path, index) => [path, hashes[index]]));
}

async function matchingTrackedPaths(gitExec, realSource, realExec, baseHead, entries, possibleMatches, execInspect, sourceInspect, sourceStatusByPath) {
  const matched = new Set();
  if (possibleMatches.length === 0) return matched;
  const paths = new Set(possibleMatches.flatMap(entryPaths));
  const sourceDiff = await gitExec(realSource, ['diff', '--raw', '-z', '--no-ext-diff', '--no-renames', baseHead]);
  if (!sourceDiff.ok || sourceDiff.code !== 0) return matched;
  const sourceModes = new Map(parseRawDiffZ(sourceDiff.stdout.toString('utf8')).map((entry) => [entry.path, entry.newMode]));

  const oldModes = new Map();
  const finalModes = new Map();
  for (const { status, path, from, oldMode, newMode } of entries) {
    oldModes.set(from ?? path, oldMode);
    if (from !== null) {
      oldModes.set(path, '000000');
      if (status.startsWith('R')) finalModes.set(from, '000000');
    }
  }
  for (const { path, newMode } of entries) finalModes.set(path, newMode);

  const existing = [];
  for (const path of paths) {
    const source = sourceInspect.get(path);
    const execution = execInspect.get(path);
    if (!source?.ok || !execution?.ok || UNMERGED_STATUS.has(sourceStatusByPath.get(gitPathKey(path)))) continue;
    const mode = finalModes.get(path) ?? oldModes.get(path);
    if (mode === '000000') {
      if (!source.stat && !execution.stat) matched.add(path);
      continue;
    }
    if (!source.stat || !execution.stat) continue;
    const sourceMode = sourceModes.get(path) ?? (oldModes.get(path) === '000000'
      ? ((source.stat.mode & 0o100) !== 0 ? '100755' : '100644')
      : oldModes.get(path));
    if (mode === sourceMode) existing.push(path);
  }
  const [sourceHashes, executionHashes] = await Promise.all([
    hashTrackedFiles(gitExec, realSource, existing),
    hashTrackedFiles(gitExec, realExec, existing),
  ]);
  if (sourceHashes && executionHashes) {
    for (const path of existing) {
      if (sourceHashes.get(path) === executionHashes.get(path)) matched.add(path);
    }
  }
  return matched;
}

/** Fingerprint the exact patch and untracked bytes that a review may later apply. */
export async function captureSyncDigest(cwd, baseHead, gitExec = runGitBinary) {
  if (!SHA_RE.test(baseHead)) throw new Error('invalid delivery baseline');
  const [patch, status] = await Promise.all([
    gitExec(cwd, ['diff', '--binary', '--no-ext-diff', baseHead], { maxBytes: SOURCE_SYNC_LIMITS.maxPatchBytes }),
    gitExec(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
  ]);
  if (!patch.ok || patch.code !== 0 || !status.ok || status.code !== 0) throw new Error('delivery patch is unavailable');
  const entries = parseStatusZ(status.stdout.toString('utf8'), SOURCE_SYNC_LIMITS.maxFiles);
  if (entries.truncated) throw new Error('delivery has too many changed paths');
  let total = 0;
  const buffers = new Map();
  for (const { path, code } of entries.entries) {
    if (code !== '??') continue;
    const parts = safeSegments(path);
    if (parts === null || isSensitivePath(path)) throw new Error('delivery contains an unsafe path');
    const info = await inspectPathChain(cwd, parts);
    if (!info.ok || !info.stat || (total += info.stat.size) > SOURCE_SYNC_LIMITS.maxUntrackedTotalBytes) {
      throw new Error('delivery file cannot be fingerprinted');
    }
    const bytes = await readFile(info.target);
    if (bytes.length !== info.stat.size) throw new Error('delivery file changed while fingerprinting');
    buffers.set(path, { bytes, mode: info.stat.mode & 0o777 });
  }
  return syncDigest(patch.stdout, buffers);
}

/**
 * Synchronize an accepted isolated worktree's changes back into `sourcePath`.
 * @param {object} request - `{ sourcePath, executionPath, baseHead, locks?, taskId?, gitExec? }`.
 * @returns {Promise<object>} bounded structured `sourceSync` receipt.
 */
export async function syncWorktreeToSource(request) {
  const baseHead = typeof request?.baseHead === 'string' ? request.baseHead.trim() : '';
  if (!SHA_RE.test(baseHead)) {
    return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.baselineMissing });
  }
  let realSource;
  let realExec;
  try {
    realSource = await resolveWorkspacePath(request?.sourcePath);
    realExec = await resolveWorkspacePath(request?.executionPath);
  } catch (error) {
    return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.pathUnavailable, error: error?.message ?? null });
  }
  if (samePath(realSource, realExec)) {
    return syncOutcome({ applied: true, reason: SOURCE_SYNC_REASONS.sharedInPlace });
  }

  const gitExec = typeof request?.gitExec === 'function' ? request.gitExec : runGitBinary;
  const locks = request?.locks ?? null;
  const leases = [];
  if (locks !== null && typeof locks.acquire === 'function') {
    const ordered = [realSource, realExec].sort((a, b) => lockOrderKey(a).localeCompare(lockOrderKey(b)));
    try {
      for (const target of ordered) {
        leases.push(locks.acquire(target, {
          taskId: typeof request?.taskId === 'string' ? `${request.taskId}:sync` : 'source-sync',
          mode: LOCK_MODES.exclusive,
        }));
      }
    } catch (error) {
      for (const lease of leases) locks.release(lease.workspacePath, lease.nonce);
      if (error?.code === LOCK_CODES.busy) {
        return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.workspaceBusy });
      }
      return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.pathUnavailable, error: error?.message ?? null });
    }
  }

  try {
    // 1. Verify both roots and pinned HEAD commits before inspecting diffs.
    const execHead = await readHead(gitExec, realExec);
    if (!execHead.ok) {
      return syncOutcome({
        applied: false,
        reason: execHead.unavailable ? SOURCE_SYNC_REASONS.gitUnavailable : SOURCE_SYNC_REASONS.pathUnavailable,
        error: execHead.message,
      });
    }
    if (execHead.head !== baseHead) {
      return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.executionHeadChanged });
    }
    const sourceHead = await readHead(gitExec, realSource);
    if (!sourceHead.ok) {
      return syncOutcome({
        applied: false,
        reason: sourceHead.unavailable ? SOURCE_SYNC_REASONS.gitUnavailable : SOURCE_SYNC_REASONS.pathUnavailable,
        error: sourceHead.message,
      });
    }
    if (sourceHead.head !== baseHead) {
      return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.sourceHeadChanged });
    }

    // 2. Enumerate tracked diff (`--raw -z` + `--cached --raw -z`) and full status in both trees.
    const [execStatusRes, rawDiffRes, cachedDiffRes, sourceStatusRes] = await Promise.all([
      gitExec(realExec, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
      gitExec(realExec, ['diff', '--raw', '-z', '--no-ext-diff', baseHead]),
      gitExec(realExec, ['diff', '--cached', '--raw', '-z', '--no-ext-diff', baseHead]),
      gitExec(realSource, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    ]);
    for (const res of [execStatusRes, rawDiffRes, cachedDiffRes, sourceStatusRes]) {
      if (!res.ok) {
        return syncOutcome({
          applied: false,
          reason: res.unavailable
            ? SOURCE_SYNC_REASONS.gitUnavailable
            : (res.overflow ? SOURCE_SYNC_REASONS.tooManyChanges : SOURCE_SYNC_REASONS.applyFailed),
          error: res.message,
        });
      }
      if (res.code !== 0) {
        return syncOutcome({
          applied: false,
          reason: SOURCE_SYNC_REASONS.applyFailed,
          error: res.stderr.toString('utf8').trim(),
        });
      }
    }

    const execStatus = parseStatusZ(execStatusRes.stdout.toString('utf8'), SOURCE_SYNC_LIMITS.maxFiles);
    const sourceStatus = parseStatusZ(sourceStatusRes.stdout.toString('utf8'), SOURCE_SYNC_LIMITS.maxFiles);
    if (execStatus.truncated || sourceStatus.truncated) {
      return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.tooManyChanges });
    }
    const rawDiffEntries = parseRawDiffZ(rawDiffRes.stdout.toString('utf8'));
    const cachedDiffEntries = parseRawDiffZ(cachedDiffRes.stdout.toString('utf8'));
    const allRawDiffEntries = [...rawDiffEntries, ...cachedDiffEntries];
    const untrackedPaths = execStatus.entries
      .filter((entry) => entry.code === '??')
      .map((entry) => entry.path);

    const touchedSet = new Set();
    const deletedOrRenamedFrom = [];
    for (const entry of rawDiffEntries) {
      touchedSet.add(entry.path);
      if (entry.from !== null) {
        touchedSet.add(entry.from);
        deletedOrRenamedFrom.push(entry.from);
      }
      if (entry.status === 'D') deletedOrRenamedFrom.push(entry.path);
    }
    for (const entry of execStatus.entries) {
      touchedSet.add(entry.path);
      if (entry.from !== null) touchedSet.add(entry.from);
    }
    const touchedPaths = [...touchedSet].sort();

    if (touchedPaths.length === 0 && allRawDiffEntries.length === 0) {
      if (request.expectedDigest && request.expectedDigest !== syncDigest(Buffer.alloc(0), new Map())) {
        return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.reviewedSnapshotChanged });
      }
      if (typeof request.confirmCandidate === 'function' && !await request.confirmCandidate(realExec)) {
        return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.reviewedSnapshotChanged });
      }
      return syncOutcome({ applied: true, reason: SOURCE_SYNC_REASONS.noChanges, changedFiles: [] });
    }
    if (touchedPaths.length > SOURCE_SYNC_LIMITS.maxFiles) {
      return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.tooManyChanges });
    }

    // 3. Validate git modes (both working tree and index), path safety, sensitivity, and symlinks.
    const unsafePaths = [];
    const sensitivePaths = [];
    for (const entry of allRawDiffEntries) {
      if (entry.oldMode === '120000' || entry.newMode === '120000'
        || entry.oldMode === '160000' || entry.newMode === '160000') {
        unsafePaths.push(entry.path);
      }
    }
    const segmentsByPath = new Map();
    for (const rel of touchedPaths) {
      const parts = safeSegments(rel);
      if (parts === null) {
        unsafePaths.push(rel);
        continue;
      }
      segmentsByPath.set(rel, parts);
      if (isSensitivePath(rel)) {
        sensitivePaths.push(rel);
      }
    }
    if (sensitivePaths.length > 0) {
      return syncOutcome({
        applied: false,
        reason: SOURCE_SYNC_REASONS.sensitivePathBlocked,
        conflictingPaths: sensitivePaths,
      });
    }
    if (unsafePaths.length > 0) {
      return syncOutcome({
        applied: false,
        reason: SOURCE_SYNC_REASONS.unsafePath,
        conflictingPaths: unsafePaths,
      });
    }

    const execInspect = new Map();
    const sourceInspect = new Map();
    for (const rel of touchedPaths) {
      const parts = segmentsByPath.get(rel);
      const [eInfo, sInfo] = await Promise.all([
        inspectPathChain(realExec, parts),
        inspectPathChain(realSource, parts),
      ]);
      if (!eInfo.ok) {
        unsafePaths.push(rel);
        continue;
      }
      if (!sInfo.ok) {
        if (sInfo.reason === 'symlink' || sInfo.reason === 'outside') {
          unsafePaths.push(rel);
        } else {
          // A regular file where a directory is needed or a directory where a file is needed.
          sourceInspect.set(rel, sInfo);
        }
        continue;
      }
      execInspect.set(rel, eInfo);
      sourceInspect.set(rel, sInfo);
    }
    if (unsafePaths.length > 0) {
      return syncOutcome({
        applied: false,
        reason: SOURCE_SYNC_REASONS.unsafePath,
        conflictingPaths: unsafePaths,
      });
    }

    // 4. Read untracked file buffers (bounded), generate tracked patch, and check idempotency.
    const untrackedBuffers = new Map();
    let totalUntrackedBytes = 0;
    let untrackedAllMatch = true;
    const conflictingPaths = [];

    for (const rel of touchedPaths) {
      const sInfo = sourceInspect.get(rel);
      if (sInfo === undefined || !sInfo.ok) {
        untrackedAllMatch = false;
        conflictingPaths.push(rel);
      }
    }

    for (const rel of untrackedPaths) {
      const eInfo = execInspect.get(rel);
      const sInfo = sourceInspect.get(rel);
      if (eInfo?.stat === null || eInfo?.stat === undefined) continue;
      totalUntrackedBytes += eInfo.stat.size;
      if (totalUntrackedBytes > SOURCE_SYNC_LIMITS.maxUntrackedTotalBytes) {
        return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.patchTooLarge });
      }
      const execBytes = await readFile(eInfo.target);
      untrackedBuffers.set(rel, { bytes: execBytes, mode: eInfo.stat.mode & 0o777 });
      if (sInfo === undefined || !sInfo.ok) {
        untrackedAllMatch = false;
        continue;
      }
      if (sInfo.stat === null) {
        untrackedAllMatch = false;
      } else {
        const sourceBytes = await readFile(sInfo.target);
        if (!execBytes.equals(sourceBytes)) {
          untrackedAllMatch = false;
          conflictingPaths.push(rel);
        }
      }
    }

    const diffArgs = ['diff', '--binary', '--no-ext-diff', baseHead];
    const diffOptions = { maxBytes: SOURCE_SYNC_LIMITS.maxPatchBytes };
    let trackedPatch = Buffer.alloc(0);
    if (rawDiffEntries.length > 0) {
      const diffRes = await gitExec(realExec, diffArgs, diffOptions);
      if (!diffRes.ok) {
        return syncOutcome({
          applied: false,
          reason: diffRes.overflow ? SOURCE_SYNC_REASONS.patchTooLarge : SOURCE_SYNC_REASONS.applyFailed,
          error: diffRes.message,
        });
      }
      if (diffRes.code !== 0) {
        return syncOutcome({
          applied: false,
          reason: SOURCE_SYNC_REASONS.applyFailed,
          error: diffRes.stderr.toString('utf8').trim(),
        });
      }
      trackedPatch = diffRes.stdout;
    }

    if (request.expectedDigest && request.expectedDigest !== syncDigest(trackedPatch, untrackedBuffers)) {
      return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.reviewedSnapshotChanged });
    }
    // 5. Skip complete changes already present in the source, including both sides of a rename.
    const sourceStatusByPath = new Map();
    for (const { path, from, code } of sourceStatus.entries) {
      sourceStatusByPath.set(gitPathKey(path), code);
      if (from !== null) sourceStatusByPath.set(gitPathKey(from), code);
    }
    const isSourceDirty = (path) => sourceStatusByPath.has(gitPathKey(path));
    const possibleMatches = rawDiffEntries.filter((entry) => entryPaths(entry).some(isSourceDirty)
      || ((entry.oldMode === '000000' || entry.from !== null) && sourceInspect.get(entry.path)?.stat));
    const matching = await matchingTrackedPaths(gitExec, realSource, realExec, baseHead, rawDiffEntries,
      possibleMatches, execInspect, sourceInspect, sourceStatusByPath);
    const pendingEntries = rawDiffEntries.filter((entry) => !entryPaths(entry).every((rel) => matching.has(rel)));
    const pendingPaths = [...new Set(pendingEntries.flatMap(entryPaths))];
    conflictingPaths.push(...pendingPaths.filter(isSourceDirty));

    if (pendingEntries.length < rawDiffEntries.length && conflictingPaths.length === 0) {
      let pendingPatch = Buffer.alloc(0);
      if (pendingPaths.length > 0) {
        const scopedDiff = await gitExec(realExec, ['--literal-pathspecs', ...diffArgs, '--', ...pendingPaths], diffOptions);
        if (!scopedDiff.ok || scopedDiff.code !== 0) {
          return syncOutcome({
            applied: false,
            reason: scopedDiff.overflow ? SOURCE_SYNC_REASONS.patchTooLarge : SOURCE_SYNC_REASONS.applyFailed,
            error: scopedDiff.ok ? scopedDiff.stderr.toString('utf8').trim() : scopedDiff.message,
          });
        }
        pendingPatch = scopedDiff.stdout;
      }
      // The compared files and the scoped diff must still come from the reviewed delivery.
      const currentDiff = await gitExec(realExec, diffArgs, diffOptions);
      if ((pendingPaths.length > 0 && pendingPatch.length === 0)
        || !currentDiff.ok || currentDiff.code !== 0 || !currentDiff.stdout.equals(trackedPatch)) {
        return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.reviewedSnapshotChanged });
      }
      trackedPatch = pendingPatch;
    }
    if (typeof request.confirmCandidate === 'function' && !await request.confirmCandidate(realExec)) {
      return syncOutcome({ applied: false, reason: SOURCE_SYNC_REASONS.reviewedSnapshotChanged });
    }
    if (pendingPaths.length === 0 && untrackedAllMatch && conflictingPaths.length === 0) {
      return syncOutcome({
        applied: true,
        reason: SOURCE_SYNC_REASONS.alreadySynced,
        changedFiles: touchedPaths,
      });
    }

    if (trackedPatch.length > 0 && conflictingPaths.length === 0) {
      const checkRes = await gitExec(realSource, ['apply', '--check', '--binary', '--whitespace=nowarn', '-'], {
        input: trackedPatch,
      });
      if (!checkRes.ok) {
        return syncOutcome({
          applied: false,
          reason: checkRes.unavailable ? SOURCE_SYNC_REASONS.gitUnavailable : SOURCE_SYNC_REASONS.applyFailed,
          error: checkRes.message,
        });
      }
      if (checkRes.code !== 0) {
        const stderrText = checkRes.stderr.toString('utf8');
        const parsed = parseApplyConflictPaths(stderrText);
        return syncOutcome({
          applied: false,
          reason: SOURCE_SYNC_REASONS.conflict,
          conflictingPaths: parsed.length > 0 ? parsed : pendingPaths,
          error: stderrText.trim(),
        });
      }
    }

    if (conflictingPaths.length > 0) {
      return syncOutcome({
        applied: false,
        reason: SOURCE_SYNC_REASONS.conflict,
        conflictingPaths,
      });
    }

    // 6. All prechecks passed — apply tracked patch and write untracked files atomically.
    if (trackedPatch.length > 0) {
      const applyRes = await gitExec(realSource, ['apply', '--binary', '--whitespace=nowarn', '-'], {
        input: trackedPatch,
      });
      if (!applyRes.ok || applyRes.code !== 0) {
        return syncOutcome({
          applied: false,
          reason: SOURCE_SYNC_REASONS.applyFailed,
          error: applyRes.ok ? applyRes.stderr.toString('utf8').trim() : applyRes.message,
        });
      }
    }

    for (const rel of untrackedPaths) {
      const sInfo = sourceInspect.get(rel);
      const entry = untrackedBuffers.get(rel);
      if (entry === undefined) continue;
      // Skip if identical file already exists in sourcePath.
      if (sInfo?.stat !== null) continue;
      await writeBufferAtomic(sInfo.target, entry.bytes, process.platform === 'win32' ? null : entry.mode);
    }

    for (const rel of deletedOrRenamedFrom) {
      const parts = segmentsByPath.get(rel);
      if (parts !== undefined) await removeEmptyAncestors(realSource, parts);
    }

    return syncOutcome({
      applied: true,
      reason: SOURCE_SYNC_REASONS.synced,
      changedFiles: touchedPaths,
    });
  } finally {
    if (locks !== null && typeof locks.release === 'function') {
      for (const lease of leases) locks.release(lease.workspacePath, lease.nonce);
    }
  }
}
