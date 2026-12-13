// Repository-level bare object store, read-only source compatibility probing,
// slot-root separation validation, and controlled Git execution helpers for
// TaskBridge 2.0 isolated placement.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { pathDigest, recordedPathIsMasked } from '../../jobs/continuation-identity.js';
import { isInside } from '../locks.js';

/** Stable machine refusal codes for isolated placement (Spec §10.2). */
export const PLACEMENT_CODES = Object.freeze({
  promotionConflict: 'JOB_PROMOTION_CONFLICT',
  promotionRetry: 'JOB_PROMOTION_RETRY',
  promotionUnsupported: 'JOB_PROMOTION_UNSUPPORTED',
  promotionSensitive: 'JOB_PROMOTION_SENSITIVE',
  promotionBaseLost: 'JOB_PROMOTION_BASE_LOST',
  promotionReverifyFailed: 'JOB_PROMOTION_REVERIFY_FAILED',
  promotionFailed: 'JOB_PROMOTION_FAILED',
  boundaryViolation: 'JOB_BOUNDARY_VIOLATION',
  isolationRequiresFullAccess: 'JOB_ISOLATION_REQUIRES_FULL_ACCESS',
  slotUnavailable: 'JOB_SLOT_UNAVAILABLE',
});

/** Raised by placement modules with a stable TaskBridge machine code. */
export class PlacementError extends Error {
  /**
   * @param {string} code - stable machine code from {@link PLACEMENT_CODES} or `PREFLIGHT_*`.
   * @param {string} message - operator-readable explanation.
   * @param {object} [details] - bounded, non-secret details.
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PlacementError';
    this.code = code;
    this.details = details;
  }
}

/** Git env vars that redirect repo targeting and must never leak into controlled plumbing. */
const STRIPPED_GIT_ENV = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_SHALLOW_FILE',
  'GIT_SUPER_PREFIX',
  'GIT_PREFIX',
]);

const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_GIT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_ATTR_SCAN_DIRS = 5000;
const SKIP_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.tox',
  '.pytest_cache',
  '.mypy_cache',
  '.cache',
]);

/**
 * Build a clean child environment for controlled Git invocations.
 * Ambient repository-targeting `GIT_*` variables are stripped before `overrides`
 * are overlaid so an outer git hook or worktree shell can never hijack plumbing.
 * @param {Record<string, string | undefined>} [overrides] - explicit env additions.
 * @returns {Record<string, string>} clean env map.
 */
export function buildControlledGitEnv(overrides = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (STRIPPED_GIT_ENV.includes(key)) continue;
    env[key] = value;
  }
  // Never acquire optional index locks on any repository read.
  env.GIT_OPTIONAL_LOCKS = '0';
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined || value === null) {
      delete env[key];
    } else {
      env[key] = String(value);
    }
  }
  return env;
}

/**
 * Execute Git with `shell: false`, optional binary stdout, optional Buffer/string stdin,
 * controlled environment, and Windows `-c core.longpaths=true`.
 * @param {string[]} args - git arguments.
 * @param {object} [options] - `cwd`, `env`, `stdin`, `binary`, `timeoutMs`, `maxBytes`, `signal`, `longpaths`.
 * @returns {Promise<{ code: number, stdout: string | Buffer, stderr: string }>} execution result.
 */
export function runGitRaw(args, options = {}) {
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_GIT_TIMEOUT_MS;
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : DEFAULT_GIT_MAX_BYTES;
  const binary = options.binary === true;
  const prefix = process.platform === 'win32' && options.longpaths !== false
    ? ['-c', 'core.longpaths=true']
    : [];
  const argv = [...prefix, ...args];
  const env = buildControlledGitEnv(options.env ?? {});

  return new Promise((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      rejectPromise(new PlacementError('JOB_CANCELLED', 'git operation was cancelled', {}));
      return;
    }

    let child;
    try {
      child = spawn('git', argv, {
        cwd: options.cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      rejectPromise(error);
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let overflowed = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (options.signal && onAbort) options.signal.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(value);
    };

    const killChild = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        try { child.kill(); } catch { /* ignore */ }
      }
    };

    const timer = setTimeout(() => {
      killChild();
      finish(new PlacementError(PLACEMENT_CODES.slotUnavailable, `git timed out after ${timeoutMs}ms`, {
        timeoutMs,
      }));
    }, timeoutMs);
    timer.unref?.();

    let onAbort = null;
    if (options.signal) {
      onAbort = () => {
        killChild();
        finish(new PlacementError('JOB_CANCELLED', 'git operation was cancelled', {}));
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > maxBytes) {
        overflowed = true;
        killChild();
        finish(new PlacementError(PLACEMENT_CODES.promotionFailed, 'git stdout exceeded maximum buffer limit', {
          maxBytes,
        }));
        return;
      }
      outChunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      errBytes += chunk.length;
      if (errBytes <= 2 * 1024 * 1024) {
        errChunks.push(chunk);
      }
    });

    child.on('error', (error) => {
      finish(error);
    });

    child.on('close', (code) => {
      if (overflowed) return;
      const outBuf = Buffer.concat(outChunks);
      const stderr = Buffer.concat(errChunks).toString('utf8');
      finish(null, {
        code: typeof code === 'number' ? code : 1,
        stdout: binary ? outBuf : outBuf.toString('utf8'),
        stderr,
      });
    });

    if (options.stdin !== undefined && options.stdin !== null) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when git exits early (e.g., invalid input or quick failure).
      });
      child.stdin.end(options.stdin);
    } else {
      child.stdin.end();
    }
  });
}

/**
 * Pure-filesystem resolution of a repository root's `gitDir` and `gitCommonDir`.
 * Handles both standard `.git/` directories and linked worktrees whose `.git` is
 * a `gitdir: ...` file (E28, E31). Never invokes `git`.
 * @param {string} sourcePath - repository root directory.
 * @returns {Promise<{ gitDir: string, gitCommonDir: string, isLinkedWorktree: boolean } | null>}
 */
export async function resolveSourceGitDirs(sourcePath) {
  const dotGit = join(sourcePath, '.git');
  let info;
  try {
    info = await lstat(dotGit);
  } catch {
    return null;
  }
  if (info.isDirectory()) {
    return { gitDir: dotGit, gitCommonDir: dotGit, isLinkedWorktree: false };
  }
  if (!info.isFile()) return null;

  let text;
  try {
    text = await readFile(dotGit, 'utf8');
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!match) return null;
  const gitDir = resolve(sourcePath, match[1].trim());
  let gitCommonDir = gitDir;
  try {
    const commonRaw = await readFile(join(gitDir, 'commondir'), 'utf8');
    const trimmed = commonRaw.trim();
    if (trimmed !== '') {
      gitCommonDir = resolve(gitDir, trimmed);
    }
  } catch {
    // No commondir file: gitDir itself is the common dir.
  }
  return { gitDir, gitCommonDir, isLinkedWorktree: true };
}

/**
 * Check whether an attributes file contains an active `filter=lfs` rule.
 * @param {string} content - UTF-8 attributes file text.
 * @returns {boolean}
 */
function attributesContainLfs(content) {
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (/(?:^|\s)filter=lfs(?:\s|$)/iu.test(line)) return true;
  }
  return false;
}

/**
 * Scan the repository worktree for `.gitattributes` files declaring `filter=lfs`
 * using pure Node filesystem calls, skipping symlinks/junctions and heavy tool dirs.
 * @param {string} sourcePath - repository root.
 * @returns {Promise<boolean>}
 */
async function worktreeAttributesHaveLfs(sourcePath) {
  const queue = [sourcePath];
  let visited = 0;
  while (queue.length > 0 && visited < MAX_ATTR_SCAN_DIRS) {
    const current = queue.shift();
    visited += 1;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && entry.name === '.gitattributes') {
        try {
          const content = await readFile(join(current, entry.name), 'utf8');
          if (attributesContainLfs(content)) return true;
        } catch {
          // Ignore unreadable attribute files here.
        }
        continue;
      }
      if (entry.isDirectory() && !SKIP_SCAN_DIRS.has(entry.name)) {
        queue.push(join(current, entry.name));
      }
    }
  }
  return false;
}

/**
 * Pure-filesystem pre-check rejecting shallow clones, partial/promisor clones,
 * and Git LFS repositories BEFORE any source `git status` runs (Spec §5.2, E31).
 * Never writes to the source repository and never spawns `git`.
 * @param {string} sourcePath - repository root directory.
 * @returns {Promise<{ supported: boolean, reason: string | null, code?: string, message?: string }>}
 */
export async function probeSourceRepoSupport(sourcePath) {
  const dirs = await resolveSourceGitDirs(sourcePath);
  if (dirs === null) {
    return { supported: true, reason: null };
  }

  // 1. Shallow clone check (`<gitDir>/shallow` or `<gitCommonDir>/shallow`)
  for (const dir of new Set([dirs.gitDir, dirs.gitCommonDir])) {
    try {
      const info = await stat(join(dir, 'shallow'));
      if (info.isFile()) {
        return {
          supported: false,
          reason: 'shallow-clone',
          code: PLACEMENT_CODES.slotUnavailable,
          message: 'isolated workspace does not support shallow clones; unshallow the repository or use shared mode',
        };
      }
    } catch {
      // Not shallow.
    }
  }

  // 2. Config inspection for partial clone / promisor and Git LFS filter
  const configFiles = [join(dirs.gitCommonDir, 'config')];
  if (dirs.gitDir !== dirs.gitCommonDir) {
    configFiles.push(join(dirs.gitDir, 'config.worktree'));
  }
  let configText = '';
  for (const cfgPath of configFiles) {
    try {
      configText += `\n${await readFile(cfgPath, 'utf8')}`;
    } catch {
      // Optional config file absent.
    }
  }

  const hasPartialCloneConfig = /^\s*partialclone\s*=/imu.test(configText)
    || /^\s*partialclonefilter\s*=/imu.test(configText)
    || /^\s*promisor\s*=\s*true\b/imu.test(configText);

  if (hasPartialCloneConfig) {
    return {
      supported: false,
      reason: 'partial-clone',
      code: PLACEMENT_CODES.slotUnavailable,
      message: 'isolated workspace does not support partial or promisor clones; use shared mode for this repository',
    };
  }

  try {
    const packEntries = await readdir(join(dirs.gitCommonDir, 'objects', 'pack'));
    if (packEntries.some((name) => name.endsWith('.promisor'))) {
      return {
        supported: false,
        reason: 'partial-clone',
        code: PLACEMENT_CODES.slotUnavailable,
        message: 'isolated workspace does not support partial or promisor clones; use shared mode for this repository',
      };
    }
  } catch {
    // Pack directory absent or empty.
  }

  // 3. Git LFS check (config `[filter "lfs"]`, `info/attributes`, or worktree `.gitattributes`)
  if (/^\s*\[\s*filter\s+"lfs"\s*\]/imu.test(configText)) {
    return {
      supported: false,
      reason: 'git-lfs',
      code: PLACEMENT_CODES.slotUnavailable,
      message: 'isolated workspace does not support Git LFS repositories; use shared mode for this repository',
    };
  }

  try {
    const infoAttrs = await readFile(join(dirs.gitCommonDir, 'info', 'attributes'), 'utf8');
    if (attributesContainLfs(infoAttrs)) {
      return {
        supported: false,
        reason: 'git-lfs',
        code: PLACEMENT_CODES.slotUnavailable,
        message: 'isolated workspace does not support Git LFS repositories; use shared mode for this repository',
      };
    }
  } catch {
    // info/attributes absent.
  }

  if (await worktreeAttributesHaveLfs(sourcePath)) {
    return {
      supported: false,
      reason: 'git-lfs',
      code: PLACEMENT_CODES.slotUnavailable,
      message: 'isolated workspace does not support Git LFS repositories; use shared mode for this repository',
    };
  }

  const [format, merge, diff] = await Promise.all([
    runGitRaw(['-C', sourcePath, 'rev-parse', '--show-object-format']),
    runGitRaw(['-C', sourcePath, 'merge-tree', '-h']),
    runGitRaw(['-C', sourcePath, 'diff', '--default-prefix', '--no-ext-diff', '--no-textconv', '--no-index', '--', join(dirs.gitDir, 'HEAD'), join(dirs.gitDir, 'HEAD')]),
  ]);
  if (format.code !== 0 || format.stdout.trim() !== 'sha1') {
    return { supported: false, reason: 'unsupported-object-format', code: PLACEMENT_CODES.slotUnavailable,
      message: 'isolated mode requires a SHA-1 repository and Git with --show-object-format' };
  }
  if (diff.code !== 0 || !/--(?:\[no-\])?merge-base/u.test(merge.stdout + merge.stderr)) {
    return { supported: false, reason: 'git-capability', code: PLACEMENT_CODES.slotUnavailable,
      message: 'isolated mode requires git merge-tree --merge-base and git diff --default-prefix' };
  }
  return { supported: true, reason: null };
}

/**
 * Resolve the canonical realpath of a directory that may not exist yet by
 * resolving its deepest existing ancestor and re-appending remaining segments.
 * @param {string} targetPath - absolute candidate path.
 * @returns {Promise<string>} realpath-anchored path.
 */
export async function resolveRealPathAllowMissing(targetPath) {
  let current = resolve(targetPath);
  const tail = [];
  while (true) {
    try {
      const real = await realpath(current);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch {
      const entry = await lstat(current).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (entry) throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'unresolved slot root ancestor', {});
      const parent = dirname(current);
      if (parent === current) {
        return tail.length === 0 ? current : join(current, ...tail.reverse());
      }
      tail.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Enforce strict separation between `slotRoot` and source repository `S` (Spec §5.1, E31).
 * Refuses when `slotRoot` is equal to `S`, inside `S`, or contains `S`.
 * @param {string} slotRoot - candidate slot root directory.
 * @param {string} sourcePath - resolved source repository root.
 * @returns {Promise<{ slotRootReal: string, sourceReal: string }>}
 */
export async function assertSlotRootSeparated(slotRoot, sourcePath) {
  if (typeof slotRoot !== 'string' || slotRoot.trim() === '') {
    throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'slotRoot must be a non-empty absolute path', {
      reason: 'invalid-slot-root',
    });
  }
  const [slotRootReal, sourceReal] = await Promise.all([
    resolveRealPathAllowMissing(slotRoot),
    resolveRealPathAllowMissing(sourcePath),
  ]);
  const dirs = await resolveSourceGitDirs(sourceReal);
  const protectedPaths = dirs ? await Promise.all([sourceReal, resolveRealPathAllowMissing(dirs.gitDir),
    resolveRealPathAllowMissing(dirs.gitCommonDir), resolveRealPathAllowMissing(join(dirs.gitCommonDir, 'objects'))]) : [sourceReal];
  if (protectedPaths.some((path) => isInside(path, slotRootReal) || isInside(slotRootReal, path))) {
    throw new PlacementError(
      PLACEMENT_CODES.slotUnavailable,
      'slotRoot and source repository must not overlap or contain each other',
      { reason: 'slot-root-overlap' },
    );
  }
  return { slotRootReal, sourceReal };
}

/**
 * Test whether a directory can be created and written to.
 * @param {string} dirPath - candidate directory.
 * @returns {Promise<boolean>}
 */
async function defaultProbeWritable(dirPath) {
  try {
    await mkdir(dirPath, { recursive: true });
    const probeFile = join(dirPath, `.tb-write-probe-${process.pid}-${randomBytes(6).toString('hex')}`);
    await writeFile(probeFile, 'ok', 'utf8');
    await rm(probeFile, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Fallback slot root under the plugin data directory (`~/.dsh/data/dsh-delegate/slots`).
 * @param {string | null | undefined} dataDir - plugin data directory.
 * @returns {string}
 */
export function fallbackSlotRoot(dataDir) {
  if (typeof dataDir === 'string' && dataDir.trim() !== '') {
    return join(resolve(dataDir), 'slots');
  }
  return join(homedir(), '.dsh', 'data', 'dsh-delegate', 'slots');
}

/**
 * Default Windows drive-root slot directory for `sourcePath`, or `null` if not a drive path.
 * @param {string} sourcePath
 * @returns {string | null}
 */
export function windowsDriveSlotRoot(sourcePath) {
  const driveMatch = /^([A-Za-z]):[\\/]/u.exec(resolve(sourcePath));
  return driveMatch ? `${driveMatch[1].toUpperCase()}:\\.dsh-taskbridge\\slots` : null;
}

/**
 * Resolve the effective slot root directory for a source repository (Spec §5.1, D6).
 * - Explicit `configuredSlotRoot` wins (no fallback on failure).
 * - On Windows, defaults to `<SourceDrive>:\.dsh-taskbridge\slots`, falling back
 *   to `fallbackSlotRoot(dataDir)` when the drive root is not writable.
 * - On macOS/Linux, defaults to `fallbackSlotRoot(dataDir)`.
 * @param {string} sourcePath - resolved source repository root.
 * @param {object} [options] - `dataDir`, `configuredSlotRoot`, `platform`, `probeWritable`.
 * @returns {Promise<{ slotRoot: string, usedFallback: boolean }>}
 */
export async function resolveSlotRoot(sourcePath, options = {}) {
  const configured = typeof options.configuredSlotRoot === 'string' && options.configuredSlotRoot.trim() !== ''
    ? resolve(options.configuredSlotRoot.trim())
    : null;
  if (configured !== null) {
    return { slotRoot: configured, usedFallback: false };
  }
  const platform = options.platform ?? process.platform;
  const fallback = fallbackSlotRoot(options.dataDir);
  if (platform === 'win32') {
    const driveMatch = /^([A-Za-z]):[\\/]/u.exec(resolve(sourcePath));
    if (driveMatch) {
      const candidate = `${driveMatch[1].toUpperCase()}:\\.dsh-taskbridge\\slots`;
      const probe = typeof options.probeWritable === 'function' ? options.probeWritable : defaultProbeWritable;
      await assertSlotRootSeparated(candidate, sourcePath);
      if (await probe(candidate)) {
        return { slotRoot: candidate, usedFallback: false };
      }
      return { slotRoot: fallback, usedFallback: true };
    }
  }
  return { slotRoot: fallback, usedFallback: false };
}

/**
 * Compute the 16-hex short base repository key from `pathDigest(canonical sourcePath)`.
 * @param {string} sourcePath - resolved source repository root.
 * @returns {{ digest: string, baseKey: string }}
 */
export function repoKeyBaseFor(sourcePath) {
  const digest = pathDigest(sourcePath);
  if (digest === null) {
    throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'source path could not be digested for slot key', {});
  }
  const hex = digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
  return { digest, baseKey: hex.slice(0, 16) };
}

/**
 * Resolve a collision-free repository directory under `slotRoot` using the 16-hex
 * short key, appending `-2`, `-3`, ... on prefix collision (Spec §5.1).
 * @param {string} slotRoot - resolved slot root.
 * @param {string} sourcePath - resolved source repository root.
 * @param {object} [options] - `baseKeyOverride` (tests only, to exercise prefix collision).
 * @returns {Promise<{ repoKey: string, repoDir: string, sourcePathDigest: string }>}
 */
export async function resolveRepoDirectory(slotRoot, sourcePath, options = {}) {
  const { digest, baseKey } = repoKeyBaseFor(sourcePath);
  const startKey = typeof options.baseKeyOverride === 'string' && options.baseKeyOverride.trim() !== ''
    ? options.baseKeyOverride.trim()
    : baseKey;

  for (let suffix = 1; suffix <= 1024; suffix += 1) {
    const candidateKey = suffix === 1 ? startKey : `${startKey}-${suffix}`;
    const candidateDir = join(slotRoot, candidateKey);
    const slotsMetaPath = join(candidateDir, 'slots.json');
    try {
      const raw = await readFile(slotsMetaPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.sourcePathDigest === digest) {
        return { repoKey: candidateKey, repoDir: candidateDir, sourcePathDigest: digest };
      }
      // Different sourcePathDigest occupies this prefix — try next suffix.
      continue;
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        continue;
      }
      // No slots.json yet; check if an unowned store.git already exists for another repo.
      try {
        await stat(join(candidateDir, 'store.git'));
        // Check marker file if present.
        const marker = await readFile(join(candidateDir, 'source-digest.txt'), 'utf8').catch(() => '');
        if (marker.trim() === digest) {
          return { repoKey: candidateKey, repoDir: candidateDir, sourcePathDigest: digest };
        }
        continue;
      } catch {
        return { repoKey: candidateKey, repoDir: candidateDir, sourcePathDigest: digest };
      }
    }
  }
  throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'unable to allocate a unique repository slot key', {
    baseKey: startKey,
  });
}

/**
 * Resolve the source repository's actual shared `objects` directory using
 * `git -C <S> rev-parse --path-format=absolute --git-path objects` BEFORE any
 * `GIT_OBJECT_DIRECTORY` is set (Spec §5.1, E28). Compatible with linked worktrees.
 * @param {string} sourcePath - resolved source repository root.
 * @param {object} [options] - `{ signal }`.
 * @returns {Promise<string>} absolute path to source shared objects directory.
 */
export async function resolveSourceObjectsDir(sourcePath, options = {}) {
  const res = await runGitRaw(
    ['-C', sourcePath, 'rev-parse', '--path-format=absolute', '--git-path', 'objects'],
    { signal: options.signal },
  );
  if (res.code !== 0) {
    throw new PlacementError(
      PLACEMENT_CODES.slotUnavailable,
      'failed to resolve source repository object directory',
      { exitCode: res.code, stderr: res.stderr.trim().slice(0, 300) },
    );
  }
  const raw = String(res.stdout).trim();
  if (raw === '') {
    throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'source repository object directory is empty', {});
  }
  return resolve(raw);
}

/**
 * Format one path for Git `objects/info/alternates`: forward slashes, LF only, no BOM (E11).
 * @param {string} dirPath - absolute directory path.
 * @returns {string}
 */
export function formatAlternatesLine(dirPath) {
  return `${resolve(dirPath).replace(/\\/g, '/')}\n`;
}

/**
 * Atomically write a UTF-8 file (no BOM) with retry on Windows transient rename errors.
 * @param {string} targetPath - destination file path.
 * @param {string | Buffer} content - payload.
 * @returns {Promise<void>}
 */
export async function writeFileAtomic(targetPath, content) {
  await mkdir(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tempPath, content);
    let delay = 20;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tempPath, targetPath);
        return;
      } catch (error) {
        const transient = process.platform === 'win32'
          && (error?.code === 'EACCES' || error?.code === 'EBUSY' || error?.code === 'EPERM');
        if (!transient || attempt >= 8) throw error;
      }
      await new Promise((resolveDelay) => { setTimeout(resolveDelay, delay); });
      delay = Math.min(delay * 2, 200);
    }
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Ensure the repository-level bare Store exists, has verified separation from `S`,
 * and points its `objects/info/alternates` read-only at `S`'s real shared objects dir.
 * @param {string} sourcePath - resolved source repository root.
 * @param {object} [options] - `dataDir`, `configuredSlotRoot`, `signal`, `probeWritable`, `baseKeyOverride`.
 * @returns {Promise<{
 *   sourcePath: string,
 *   sourcePathDigest: string,
 *   sourceObjectsDir: string,
 *   slotRoot: string,
 *   usedFallback: boolean,
 *   repoKey: string,
 *   repoDir: string,
 *   storePath: string,
 * }>}
 */
const STORE_INIT_QUEUES = new Map();

function serializeStoreInit(key, fn) {
  const normalized = process.platform === 'win32' ? key.toLowerCase() : key;
  const tail = STORE_INIT_QUEUES.get(normalized) ?? Promise.resolve();
  const run = tail.then(fn, fn);
  STORE_INIT_QUEUES.set(normalized, run.then(() => undefined, () => undefined));
  return run;
}

// Reads and slot operations may overlap. GC and destructive maintenance require exclusive access.
const storesInUse = new Map();
export async function withStoreAccess(source, exclusive, fn, verifiedDigest = null) {
  const key = verifiedDigest ?? pathDigest(await realpath(source));
  const count = storesInUse.get(key) ?? 0;
  if (count < 0 || (exclusive && count)) {
    throw new PlacementError('ISOLATION_STORE_IN_USE', 'isolated Store operation in progress', {});
  }
  storesInUse.set(key, exclusive ? -1 : count + 1);
  try { return await fn(); }
  finally {
    const left = storesInUse.get(key) - 1;
    if (left > 0) storesInUse.set(key, left);
    else storesInUse.delete(key);
  }
}

export async function ensureStore(sourcePath, options = {}) {
  const sourceReal = await realpath(resolve(sourcePath)).catch(() => {
    throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'source repository directory is unavailable', {});
  });
  return await serializeStoreInit(sourceReal, async () => await ensureStoreSerialized(sourceReal, options));
}

async function ensureStoreSerialized(sourceReal, options = {}) {

  // 1. Pure-filesystem repository support probe (before any git status / filter execution).
  const support = await probeSourceRepoSupport(sourceReal);
  if (!support.supported) {
    throw new PlacementError(
      support.code ?? PLACEMENT_CODES.slotUnavailable,
      support.message ?? 'source repository configuration is not supported in isolated mode',
      { reason: support.reason },
    );
  }

  // 2. Resolve slot root and verify strict separation from source repository S.
  const { slotRoot, usedFallback } = await resolveSlotRoot(sourceReal, options);
  const { slotRootReal } = await assertSlotRootSeparated(slotRoot, sourceReal);
  await mkdir(slotRootReal, { recursive: true });

  // 3. Allocate short repoKey (handling prefix collision) and resolve actual source objects dir.
  const { repoKey, repoDir, sourcePathDigest } = await resolveRepoDirectory(slotRootReal, sourceReal, options);
  const storePath = join(repoDir, 'store.git');
  for (const target of [repoDir, storePath, join(storePath, 'objects', 'info')]) {
    if (await resolveRealPathAllowMissing(target) !== target) {
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'Store must not cross filesystem links', {});
    }
  }
  const sourceObjectsDir = await resolveSourceObjectsDir(sourceReal, { signal: options.signal });

  await mkdir(repoDir, { recursive: true });

  // 4. Initialize bare store if missing.
  let initialized = false;
  try {
    const headInfo = await stat(join(storePath, 'HEAD'));
    initialized = headInfo.isFile();
  } catch {
    initialized = false;
  }
  if (!initialized) {
    await mkdir(storePath, { recursive: true });
    const initRes = await runGitRaw(['init', '--bare', '--object-format=sha1', storePath], { signal: options.signal });
    if (initRes.code !== 0) {
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'failed to initialize bare placement store', {
        exitCode: initRes.code,
        stderr: initRes.stderr.trim().slice(0, 300),
      });
    }
  }

  // 5. Write LF-only, BOM-free alternates pointing to S's real shared objects directory.
  const alternatesPath = join(storePath, 'objects', 'info', 'alternates');
  const desiredLine = formatAlternatesLine(sourceObjectsDir);
  const existingAlternates = await readFile(alternatesPath, 'utf8').catch(() => null);
  if (existingAlternates !== desiredLine) {
    await writeFileAtomic(alternatesPath, Buffer.from(desiredLine, 'utf8'));
  }

  // Record source digest marker beside store so an empty repoDir before slots.json is never misclaimed.
  const markerPath = join(repoDir, 'source-digest.txt');
  const existingMarker = await readFile(markerPath, 'utf8').catch(() => '');
  if (existingMarker.trim() !== sourcePathDigest) {
    await writeFileAtomic(markerPath, `${sourcePathDigest}\n`);
  }

  return {
    sourcePath: sourceReal,
    sourcePathDigest,
    sourceObjectsDir,
    slotRoot: slotRootReal,
    usedFallback,
    repoKey,
    repoDir,
    storePath,
  };
}

/**
 * Write or update one ref inside the Store.
 * @param {string} storePath - bare store `.git` path.
 * @param {string} refName - full ref name (e.g. `refs/taskbridge/base/<taskId>`).
 * @param {string} sha - 40-hex commit or tree sha.
 * @param {object} [options] - `{ signal }`.
 */
export async function writeStoreRef(storePath, refName, sha, options = {}) {
  const res = await runGitRaw(['--git-dir', storePath, 'update-ref', refName, sha], {
    signal: options.signal,
  });
  if (res.code !== 0) {
    throw new PlacementError(PLACEMENT_CODES.promotionFailed, `failed to update store ref ${refName}`, {
      refName,
      exitCode: res.code,
      stderr: res.stderr.trim().slice(0, 300),
    });
  }
}

/**
 * Read a ref from the Store, returning `null` if absent.
 * @param {string} storePath - bare store path.
 * @param {string} refName - full ref name.
 * @param {object} [options] - `{ signal }`.
 * @returns {Promise<string | null>}
 */
export async function readStoreRef(storePath, refName, options = {}) {
  const res = await runGitRaw(['--git-dir', storePath, 'rev-parse', '--verify', '--quiet', refName], {
    signal: options.signal,
  });
  if (res.code !== 0) return null;
  const sha = String(res.stdout).trim();
  return /^[0-9a-f]{40}$/u.test(sha) ? sha : null;
}

/**
 * Delete a ref from the Store if it exists (idempotent).
 * @param {string} storePath - bare store path.
 * @param {string} refName - full ref name.
 * @param {object} [options] - `{ signal }`.
 */
export async function deleteStoreRef(storePath, refName, options = {}) {
  const existing = await readStoreRef(storePath, refName, options);
  if (existing === null) return;
  await runGitRaw(['--git-dir', storePath, 'update-ref', '-d', refName], {
    signal: options.signal,
  }).catch(() => {});
}

/**
 * Verify that `ref^{tree}` exists and is readable in the Store (via alternates if needed).
 * @param {string} storePath - bare store path.
 * @param {string} commitOrTree - commit or tree sha.
 * @param {object} [options] - `{ signal, env }`.
 * @returns {Promise<boolean>}
 */
export async function hasTreeObject(storePath, commitOrTree, options = {}) {
  if (typeof commitOrTree !== 'string' || !/^[0-9a-f]{40}$/u.test(commitOrTree)) return false;
  const res = await runGitRaw(['--git-dir', storePath, 'cat-file', '-e', `${commitOrTree}^{tree}`], {
    signal: options.signal,
    env: options.env,
  });
  return res.code === 0;
}

/**
 * Resolve the tree SHA of a commit or tree object inside the Store.
 * @param {string} storePath - bare store path.
 * @param {string} commitOrTree - commit or tree sha.
 * @param {object} [options] - `{ signal, env }`.
 * @returns {Promise<string | null>}
 */
export async function resolveTreeSha(storePath, commitOrTree, options = {}) {
  if (typeof commitOrTree !== 'string' || !/^[0-9a-f]{40}$/u.test(commitOrTree)) return null;
  const res = await runGitRaw(['--git-dir', storePath, 'rev-parse', '--verify', '--quiet', `${commitOrTree}^{tree}`], {
    signal: options.signal,
    env: options.env,
  });
  if (res.code !== 0) return null;
  const sha = String(res.stdout).trim();
  return /^[0-9a-f]{40}$/u.test(sha) ? sha : null;
}

/**
 * Read a git config value from a repository working tree (read-only, `GIT_OPTIONAL_LOCKS=0`).
 * @param {string} repoDir - repository directory.
 * @param {string} key - git config key (e.g. `core.autocrlf`).
 * @param {object} [options] - `{ signal }`.
 * @returns {Promise<string | null>}
 */
export async function readGitConfigValue(repoDir, key, options = {}) {
  const res = await runGitRaw(['-C', repoDir, 'config', '--get', key], { signal: options.signal });
  if (res.code !== 0) return null;
  const value = String(res.stdout).trim();
  return value === '' ? null : value;
}

/**
 * Deterministically resolve `<repoDir>` from available unmasked placement / source facts,
 * resilient to path redaction in persisted history rows.
 * @param {object} input - `{ storePath, slotPath, sourcePath, repoKey, dataDir, configuredSlotRoot }`.
 * @returns {Promise<string | null>}
 */
export async function locateRepoDir(input = {}) {
  const isUsable = (value) => typeof value === 'string'
    && value.trim() !== ''
    && isAbsolute(value)
    && !recordedPathIsMasked(value);

  const isExistingDir = async (dir) => {
    try {
      const info = await stat(dir);
      return info.isDirectory();
    } catch {
      return false;
    }
  };

  if (isUsable(input.storePath)) {
    const candidate = dirname(resolve(input.storePath));
    if (await isExistingDir(candidate)) return candidate;
  }
  if (isUsable(input.slotPath)) {
    const candidate = dirname(resolve(input.slotPath));
    if (await isExistingDir(candidate)) return candidate;
  }
  if (isUsable(input.sourcePath)) {
    const sourceReal = await realpath(resolve(input.sourcePath)).catch(() => resolve(input.sourcePath));
    const { slotRoot } = await resolveSlotRoot(sourceReal, {
      dataDir: input.dataDir,
      configuredSlotRoot: input.configuredSlotRoot,
      probeWritable: isExistingDir,
    });
    if (typeof input.repoKey === 'string' && input.repoKey.trim() !== '') {
      const keyed = join(slotRoot, input.repoKey.trim());
      if (await isExistingDir(keyed)) return keyed;
    }
    const { repoDir } = await resolveRepoDirectory(slotRoot, sourceReal);
    return repoDir;
  }
  return null;
}
