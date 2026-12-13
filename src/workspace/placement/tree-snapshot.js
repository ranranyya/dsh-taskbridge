// Zero-touch Git plumbing working-tree snapshot engine (Spec §6, E20–E34).
//
// Builds immutable commit snapshots (B, O, T) strictly inside the plugin-owned
// bare Store (`GIT_DIR=<store>`, `-c core.splitIndex=false`, temporary index)
// without ever invoking `git add` or mutating the source repository's `.git/`.

import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { DEFAULT_ISOLATION_LIMITS } from '../../config/defaults.js';
import { isSensitivePath } from '../../config/redact.js';
import { isInside } from '../locks.js';
import {
  PLACEMENT_CODES,
  PlacementError,
  probeSourceRepoSupport,
  readGitConfigValue,
  resolveSourceGitDirs,
  resolveTreeSha,
  runGitRaw,
} from './store.js';

const ZERO_OID = '0'.repeat(40);
const AUTHOR_ENV = Object.freeze({
  GIT_AUTHOR_NAME: 'TaskBridge',
  GIT_AUTHOR_EMAIL: 'taskbridge@localhost',
  GIT_COMMITTER_NAME: 'TaskBridge',
  GIT_COMMITTER_EMAIL: 'taskbridge@localhost',
});

/**
 * Normalize a repository-relative path to POSIX forward slashes without leading `./` or trailing `/`.
 * @param {string} rawPath - raw repo-relative path.
 * @returns {string}
 */
export function normalizeRepoPath(rawPath) {
  let out = String(rawPath ?? '').replace(/\\/g, '/').replace(/^\/+/u, '').replace(/\/+$/u, '');
  while (out.startsWith('./')) out = out.slice(2);
  return out;
}

/**
 * Validate every ancestor path segment from `rootReal` downward to block
 * symlink or Windows NTFS junction escapes before reading any bytes (Spec §6 step 2c, E31).
 * @param {string} rootReal - canonical realpath of repository root.
 * @param {string} relPath - normalized POSIX repo-relative path.
 * @param {object} [options] - requireDirectoryAncestors rejects a parent replaced by a file during cleanup.
 * @returns {Promise<{ safe: boolean, reason: string | null, leafStat: import('node:fs').Stats | null, missing: boolean }>}
 */
export async function inspectPathSafely(rootReal, relPath, options = {}) {
  if (typeof relPath !== 'string' || relPath === '' || relPath.includes('\0')) {
    return { safe: false, reason: 'invalid-path', leafStat: null, missing: false };
  }
  const segments = relPath.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')
    || segments[0].toLowerCase() === '.git') {
    return { safe: false, reason: 'unsafe-segment', leafStat: null, missing: false };
  }

  const leafAbs = resolve(rootReal, ...segments);
  if (!isInside(rootReal, leafAbs) || leafAbs === rootReal) {
    return { safe: false, reason: 'outside-root', leafStat: null, missing: false };
  }

  // Walk every ancestor directory top-down and refuse any symlink / NTFS junction.
  let current = rootReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i]);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        return { safe: true, reason: null, leafStat: null, missing: true };
      }
      return { safe: false, reason: `ancestor-stat-error:${error?.code ?? 'unknown'}`, leafStat: null, missing: false };
    }
    if (info.isSymbolicLink()) {
      return { safe: false, reason: 'ancestor-reparse-point', leafStat: null, missing: false };
    }
    if (!info.isDirectory()) {
      if (options.requireDirectoryAncestors) {
        return { safe: false, reason: 'parent-not-directory', leafStat: null, missing: false };
      }
      // An ancestor was replaced by a regular file; the child path no longer exists.
      return { safe: true, reason: null, leafStat: null, missing: true };
    }
    let ancestorReal;
    try {
      ancestorReal = await realpath(current);
    } catch {
      return { safe: false, reason: 'ancestor-realpath-failed', leafStat: null, missing: false };
    }
    if (!isInside(rootReal, ancestorReal)) {
      return { safe: false, reason: 'ancestor-outside-root', leafStat: null, missing: false };
    }
  }

  // Inspect leaf itself with lstat (never follows leaf symlinks).
  let leafStat;
  try {
    leafStat = await lstat(leafAbs);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { safe: true, reason: null, leafStat: null, missing: true };
    }
    return { safe: false, reason: `leaf-stat-error:${error?.code ?? 'unknown'}`, leafStat: null, missing: false };
  }

  if (leafStat.isSymbolicLink()) {
    return { safe: true, reason: null, leafStat, missing: false };
  }

  // Final realpath boundary check for existing files and directories.
  let leafReal;
  try {
    leafReal = await realpath(leafAbs);
  } catch {
    return { safe: false, reason: 'leaf-realpath-failed', leafStat: null, missing: false };
  }
  if (!isInside(rootReal, leafReal) || leafReal === rootReal) {
    return { safe: false, reason: 'leaf-outside-root', leafStat: null, missing: false };
  }
  return { safe: true, reason: null, leafStat, missing: false };
}

/**
 * List all entries in a commit's tree inside the Store (`git ls-tree -r -z`).
 * @param {string} storePath - bare store path.
 * @param {string} commitOrTree - commit or tree sha.
 * @param {object} [options] - `{ signal, env }`.
 * @returns {Promise<Map<string, { mode: string, type: string, sha: string }>>}
 */
export async function readCommitTreeMap(storePath, commitOrTree, options = {}) {
  const res = await runGitRaw(
    ['--git-dir', storePath, '-c', 'core.quotepath=false', 'ls-tree', '-r', '-z', commitOrTree],
    { signal: options.signal, env: options.env },
  );
  if (res.code !== 0) {
    throw new PlacementError(PLACEMENT_CODES.promotionBaseLost, 'failed to read base commit tree from store', {
      exitCode: res.code,
      stderr: res.stderr.trim().slice(0, 300),
    });
  }
  const map = new Map();
  const raw = String(res.stdout ?? '');
  if (raw === '') return map;
  for (const record of raw.split('\0')) {
    if (record === '') continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(' ');
    if (meta.length < 3) continue;
    const relPath = record.slice(tab + 1);
    map.set(relPath, { mode: meta[0], type: meta[1], sha: meta[2] });
  }
  return map;
}

/**
 * Parse `git status --porcelain=v1 -z --untracked-files=all --no-renames` output into
 * deduplicated repo-relative paths.
 * @param {string} stdout - NUL-delimited status stdout.
 * @returns {string[]}
 */
export function parsePorcelainPathsZ(stdout) {
  const raw = String(stdout ?? '');
  if (raw === '') return [];
  const tokens = raw.split('\0');
  const paths = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '' || token.length < 4) continue;
    const code = token.slice(0, 2);
    const relPath = normalizeRepoPath(token.slice(3));
    if (relPath !== '') paths.push(relPath);
    if (code.includes('R') || code.includes('C')) {
      const oldPath = tokens[i + 1];
      if (typeof oldPath === 'string' && oldPath !== '') {
        const normalizedOld = normalizeRepoPath(oldPath);
        if (normalizedOld !== '') paths.push(normalizedOld);
        i += 1;
      }
    }
  }
  return paths;
}

/**
 * Mirror `<sourceGitCommonDir>/info/attributes` into `<storePath>/info/attributes`
 * (read-only on source) so `git --git-dir=<store> --work-tree=<dir> hash-object --path`
 * evaluates the exact same full attribute chain (E34, E35).
 * @param {string} dirReal - working tree directory.
 * @param {string} storePath - bare store path.
 * @returns {Promise<void>}
 */
export async function syncStoreInfoAttributes(dirReal, storePath) {
  const dirs = await resolveSourceGitDirs(dirReal);
  const storeAttrPath = join(storePath, 'info', 'attributes');
  if (!dirs) {
    await rm(storeAttrPath, { force: true }).catch(() => {});
    return;
  }
  const sourceAttrPath = join(dirs.gitCommonDir, 'info', 'attributes');
  try {
    const content = await readFile(sourceAttrPath);
    await mkdir(join(storePath, 'info'), { recursive: true });
    await writeFile(storeAttrPath, content);
  } catch {
    await rm(storeAttrPath, { force: true }).catch(() => {});
  }
}

/**
 * Batch query `git -C <dir> check-attr -z text eol --stdin` (read-only).
 * @param {string} dirReal - working tree directory.
 * @param {string[]} relPaths - repository-relative paths.
 * @param {object} [options] - `{ signal }`.
 * @returns {Promise<Map<string, { text: string, eol: string }>>}
 */
export async function queryLineEndingAttributes(dirReal, relPaths, options = {}) {
  const out = new Map();
  if (!Array.isArray(relPaths) || relPaths.length === 0) return out;
  const stdin = `${relPaths.join('\0')}\0`;
  const res = await runGitRaw(
    ['-C', dirReal, '-c', 'core.quotepath=false', 'check-attr', '-z', '--stdin', 'text', 'eol'],
    { stdin, signal: options.signal },
  );
  if (res.code !== 0) {
    return out;
  }
  const tokens = String(res.stdout ?? '').split('\0');
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const filePath = tokens[i];
    const attrName = tokens[i + 1];
    const attrVal = tokens[i + 2];
    if (filePath === '') continue;
    let entry = out.get(filePath);
    if (!entry) {
      entry = { text: 'unspecified', eol: 'unspecified' };
      out.set(filePath, entry);
    }
    if (attrName === 'text' || attrName === 'eol') {
      entry[attrName] = attrVal;
    }
  }
  return out;
}

/**
 * Check whether a stored blob object in Store contains byte `0x0d` (`\r`),
 * replicating Git `convert.c`'s `has_cr_in_index` heuristic for historical CRLF commits (E34).
 * @param {string} storePath - bare store path.
 * @param {string} blobSha - 40-hex blob SHA.
 * @param {object} [options] - `{ signal, env }`.
 * @returns {Promise<boolean>}
 */
export async function blobHasCr(storePath, blobSha, options = {}) {
  const res = await runGitRaw(['--git-dir', storePath, 'cat-file', 'blob', blobSha], {
    binary: true,
    signal: options.signal,
    env: options.env,
  });
  if (res.code !== 0) return false;
  return Buffer.isBuffer(res.stdout) && res.stdout.includes(0x0d);
}

/**
 * Read effective line-ending & filemode settings from a working tree (read-only).
 * @param {string} dirReal - working tree directory.
 * @param {object} [options] - `{ signal }`.
 * @returns {Promise<{ autocrlf: string | null, eol: string | null, useFileMode: boolean, attributesFile: string | null }>}
 */
export async function readWorkingTreeGitConfig(dirReal, options = {}) {
  const [autocrlf, eol, filemodeRaw, attributesFile] = await Promise.all([
    readGitConfigValue(dirReal, 'core.autocrlf', options),
    readGitConfigValue(dirReal, 'core.eol', options),
    readGitConfigValue(dirReal, 'core.filemode', options),
    readGitConfigValue(dirReal, 'core.attributesFile', options),
  ]);
  const useFileMode = filemodeRaw !== null
    ? filemodeRaw.toLowerCase() === 'true'
    : process.platform !== 'win32';
  return { autocrlf, eol, useFileMode, attributesFile };
}

/**
 * Determine whether a tracked file should bypass clean line-ending filters (`--no-filters`)
 * to preserve historical CRLF encoding per Git `convert.c`'s `has_cr_in_index` (Spec §6 4c, E34).
 * @param {string} storePath - bare store path.
 * @param {string} relPath - repo-relative path.
 * @param {{ mode: string, sha: string } | undefined} baseEntry - entry in baseCommit.
 * @param {Map<string, { text: string, eol: string }>} attrMap - output of {@link queryLineEndingAttributes}.
 * @param {object} [options] - `{ signal, env }`.
 * @returns {Promise<boolean>}
 */
export async function shouldPreserveHistoricalCrlf(storePath, relPath, baseEntry, attrMap, options = {}) {
  if (!baseEntry || !baseEntry.sha) return false;
  const attrs = attrMap.get(relPath) ?? { text: 'unspecified', eol: 'unspecified' };
  if (attrs.text !== 'unspecified' || attrs.eol !== 'unspecified') return false;
  return await blobHasCr(storePath, baseEntry.sha, options);
}

/**
 * Hash working-tree bytes using the exact §6 step 4c rules (either writing to Store with `-w`
 * or computing read-only blob SHA without `-w` for pre-apply drift verification).
 * @param {string} dirReal - canonical working tree directory.
 * @param {string} storePath - bare store path.
 * @param {string} relPath - normalized repo-relative path.
 * @param {Buffer} fileBytes - raw bytes read from disk.
 * @param {object} config - `{ useNoFilters, autocrlf, eol, attributesFile, writeObject, signal }`.
 * @returns {Promise<string>} 40-hex Git blob SHA.
 */
export async function hashWorkingTreeBytes(dirReal, storePath, relPath, fileBytes, config = {}) {
  const writeFlag = config.writeObject === true ? ['-w'] : [];
  let args;
  if (config.useNoFilters === true) {
    args = [
      '--git-dir', storePath,
      '-c', 'core.splitIndex=false',
      '-c', 'core.quotepath=false',
      'hash-object', ...writeFlag, '--no-filters', '--stdin',
    ];
  } else {
    args = [
      '--git-dir', storePath,
      '--work-tree', dirReal,
      '-c', 'core.splitIndex=false',
      '-c', 'core.quotepath=false',
      ...(config.autocrlf !== null && config.autocrlf !== undefined ? ['-c', `core.autocrlf=${config.autocrlf}`] : []),
      ...(config.eol !== null && config.eol !== undefined ? ['-c', `core.eol=${config.eol}`] : []),
      ...(config.attributesFile !== null && config.attributesFile !== undefined
        ? ['-c', `core.attributesFile=${config.attributesFile}`]
        : []),
      'hash-object', ...writeFlag, '--path', relPath, '--stdin',
    ];
  }
  const res = await runGitRaw(args, { stdin: fileBytes, signal: config.signal });
  if (res.code !== 0) {
    throw new PlacementError(PLACEMENT_CODES.promotionFailed, `git hash-object failed for ${relPath}`, {
      path: relPath,
      exitCode: res.code,
      stderr: res.stderr.trim().slice(0, 300),
    });
  }
  const sha = String(res.stdout).trim();
  if (!/^[0-9a-f]{40}$/u.test(sha)) {
    throw new PlacementError(PLACEMENT_CODES.promotionFailed, `git hash-object returned invalid oid for ${relPath}`, {
      path: relPath,
    });
  }
  return sha;
}

/**
 * Resolve the Git index filemode (`100755` or `100644`) for an upserted file (Spec §6 step 4c).
 * @param {number} lstatMode - `fs.Stats.mode`.
 * @param {boolean} useFileMode - whether `core.filemode` is active (POSIX).
 * @param {{ mode: string } | undefined} baseEntry - entry in `baseCommit` if tracked.
 * @returns {'100644' | '100755'}
 */
export function resolveIndexFileMode(lstatMode, useFileMode, baseEntry) {
  if (useFileMode) {
    return (lstatMode & 0o111) !== 0 ? '100755' : '100644';
  }
  if (baseEntry && (baseEntry.mode === '100755' || baseEntry.mode === '100644')) {
    return baseEntry.mode;
  }
  return '100644';
}

/**
 * Snapshot a working tree into an immutable commit inside `storePath` using
 * zero-touch Git plumbing (never calls `git add`, never mutates `dir/.git`).
 *
 * Implements Spec §6 steps 0–5 verbatim.
 * @param {string} dir - working tree directory (source `S` or isolated slot).
 * @param {string} storePath - bare Store `.git` directory.
 * @param {object} [options] - `{ baseCommit, kind, id, extraPaths, carryPaths, carriedDigests, probeSource, limits, signal }`.
 * @returns {Promise<{
 *   commit: string,
 *   head: string,
 *   baseCommit: string,
 *   fileCount: number,
 *   snapshotSkipped: string[],
 *   sensitiveTouched: string[],
 *   carriedTouched: string[],
 *   unsupportedPaths: string[],
 * }>}
 */
export async function snapshotWorkingTree(dir, storePath, options = {}) {
  const signal = options.signal;
  const kind = options.kind ?? 'base';
  const id = options.id ?? 'snapshot';
  const rootReal = await realpath(resolve(dir));
  const maxUntrackedFileBytes = options.limits?.maxUntrackedFileBytes ?? DEFAULT_ISOLATION_LIMITS.maxUntrackedFileBytes;
  const maxUntrackedTotalBytes = options.limits?.maxUntrackedTotalBytes ?? DEFAULT_ISOLATION_LIMITS.maxUntrackedTotalBytes;

  // Step 0: pure-filesystem repo support check (before any `git status`).
  if (options.probeSource !== false) {
    const support = await probeSourceRepoSupport(rootReal);
    if (!support.supported) {
      throw new PlacementError(
        support.code ?? PLACEMENT_CODES.slotUnavailable,
        support.message ?? 'source repository configuration is not supported in isolated mode',
        { reason: support.reason },
      );
    }
  }

  const headRes = await runGitRaw(['-C', rootReal, 'rev-parse', '--verify', 'HEAD'], { signal });
  if (headRes.code !== 0 || String(headRes.stdout).trim() === '') {
    throw new PlacementError('PREFLIGHT_NO_COMMITS', 'the repository has no commit yet', {
      reason: 'PREFLIGHT_NO_COMMITS',
    });
  }
  const head = String(headRes.stdout).trim();
  const baseCommit = typeof options.baseCommit === 'string' && options.baseCommit.trim() !== ''
    ? options.baseCommit.trim()
    : head;

  const gitConfig = await readWorkingTreeGitConfig(rootReal, { signal });

  // Step 1: enumerate candidate changed paths (pure read-only, LFS filters neutralized).
  const statusRes = await runGitRaw(
    [
      '-C', rootReal,
      '-c', 'core.quotepath=false',
      '-c', 'filter.lfs.clean=cat',
      '-c', 'filter.lfs.smudge=cat',
      '-c', 'filter.lfs.process=',
      'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames',
    ],
    { signal },
  );
  if (statusRes.code !== 0) {
    throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'git status failed during workspace snapshot', {
      exitCode: statusRes.code,
      stderr: statusRes.stderr.trim().slice(0, 300),
    });
  }

  const carrySet = new Set((options.carryPaths ?? []).map(normalizeRepoPath).filter(Boolean));
  const carriedDigests = options.carriedDigests && typeof options.carriedDigests === 'object'
    ? options.carriedDigests
    : {};

  const candidateSet = new Set(parsePorcelainPathsZ(statusRes.stdout));
  if (Array.isArray(options.extraPaths)) {
    for (const rawPath of options.extraPaths) {
      const normalized = normalizeRepoPath(rawPath);
      if (normalized !== '') candidateSet.add(normalized);
    }
  }
  if (kind === 'candidate') {
    for (const rawCarried of [...carrySet, ...Object.keys(carriedDigests)]) {
      const normalized = normalizeRepoPath(rawCarried);
      if (normalized !== '') {
        candidateSet.add(normalized);
        carrySet.add(normalized);
      }
    }
  }
  const candidatePaths = [...candidateSet].sort();

  const snapshotSkipped = [];
  const sensitiveTouched = [];
  const carriedTouched = [];
  const unsupportedPaths = [];

  if (candidatePaths.length === 0) {
    return {
      commit: baseCommit,
      head,
      baseCommit,
      fileCount: 0,
      snapshotSkipped,
      sensitiveTouched,
      carriedTouched,
      unsupportedPaths,
    };
  }

  const baseEntries = await readCommitTreeMap(storePath, baseCommit, { signal });

  // Step 2: Node-side filtering, per-segment realpath validation, and strict file-type classification.
  const deletes = [];
  const upserts = [];
  let untrackedTotalBytes = 0;

  for (const relPath of candidatePaths) {
    // 2a. carryPaths handling (excluded across B, O, and T; T checks for modifications).
    if (carrySet.has(relPath)) {
      if (kind === 'candidate') {
        const expectedDigest = carriedDigests[relPath] ?? null;
        const check = await inspectPathSafely(rootReal, relPath);
        let modified = false;
        if (!check.safe || check.missing || !check.leafStat?.isFile() || expectedDigest === null) {
          modified = !(check.safe && check.missing && expectedDigest === null);
        } else {
          const bytes = await readFile(join(rootReal, ...relPath.split('/')));
          const actualDigest = createHash('sha256').update(bytes).digest('hex');
          if (actualDigest !== expectedDigest) modified = true;
        }
        if (modified) {
          if (isSensitivePath(relPath)) sensitiveTouched.push(relPath);
          else carriedTouched.push(relPath);
        }
      }
      continue;
    }

    // 2b. Sensitive path filter (never hashed, never enters Store).
    if (isSensitivePath(relPath)) {
      sensitiveTouched.push(relPath);
      continue;
    }

    const baseEntry = baseEntries.get(relPath);

    // 2c. Per-segment ancestor lstat + realpath escape guard (Windows junction / symlink defense).
    const safety = await inspectPathSafely(rootReal, relPath);
    if (!safety.safe) {
      snapshotSkipped.push(relPath);
      unsupportedPaths.push(relPath);
      continue;
    }

    // 2d. Strict file-type classification.
    if (baseEntry && (baseEntry.mode === '160000' || baseEntry.mode === '120000')) {
      snapshotSkipped.push(relPath);
      unsupportedPaths.push(relPath);
      continue;
    }

    if (safety.missing || safety.leafStat === null) {
      if (baseEntry) {
        deletes.push(relPath);
      }
      continue;
    }

    const leafStat = safety.leafStat;
    if (leafStat.isSymbolicLink()) {
      snapshotSkipped.push(relPath);
      unsupportedPaths.push(relPath);
      continue;
    }

    if (leafStat.isDirectory()) {
      if (baseEntry && (baseEntry.mode === '100644' || baseEntry.mode === '100755')) {
        // Tracked regular file replaced by a directory (e.g. `layout` -> `layout/.env`, E21):
        // emit an exact delete of the file entry and NEVER recurse the directory.
        deletes.push(relPath);
      } else {
        // Untracked directory entry (e.g. nested Git repository): unsupported in v1.
        snapshotSkipped.push(relPath);
        unsupportedPaths.push(relPath);
      }
      continue;
    }

    if (leafStat.isFile()) {
      if (!baseEntry) {
        if (leafStat.size > maxUntrackedFileBytes || untrackedTotalBytes + leafStat.size > maxUntrackedTotalBytes) {
          snapshotSkipped.push(relPath);
          continue;
        }
        untrackedTotalBytes += leafStat.size;
      }
      upserts.push({ path: relPath, lstatMode: leafStat.mode, size: leafStat.size });
      continue;
    }

    // Other special filesystem nodes (socket, FIFO, device).
    snapshotSkipped.push(relPath);
    unsupportedPaths.push(relPath);
  }

  // Step 3: empty-delta short-circuit.
  if (deletes.length === 0 && upserts.length === 0) {
    return {
      commit: baseCommit,
      head,
      baseCommit,
      fileCount: 0,
      snapshotSkipped,
      sensitiveTouched,
      carriedTouched,
      unsupportedPaths,
    };
  }

  if (options.contentSnapshot && deletes.some((name) => {
    const entry = options.contentSnapshot.entries.get(name);
    return entry && JSON.parse(entry)[1] !== 'missing';
  })) throw new PlacementError('JOB_CANDIDATE_DRIFT', 'candidate deletion changed while sealing', {});

  // Step 4: controlled `GIT_DIR=<store>` temporary index construction.
  await syncStoreInfoAttributes(rootReal, storePath);

  const trackedUpsertPaths = upserts.filter((u) => baseEntries.has(u.path)).map((u) => u.path);
  const attrMap = await queryLineEndingAttributes(rootReal, trackedUpsertPaths, { signal });

  const hashedUpserts = [];
  for (const item of upserts) {
    const baseEntry = baseEntries.get(item.path);
    const useNoFilters = await shouldPreserveHistoricalCrlf(storePath, item.path, baseEntry, attrMap, { signal });
    const absPath = join(rootReal, ...item.path.split('/'));
    const fileBytes = await readFile(absPath);
    // Bind the exact bytes sent to Git, even if a writer changes them back before the final scan.
    if (options.contentSnapshot) {
      const entry = options.contentSnapshot.entries.get(item.path);
      const blob = entry && JSON.parse(entry)[1];
      if (!Array.isArray(blob) || blob[1] !== createHash('sha256').update(fileBytes).digest('hex')
        || blob[0] !== (item.lstatMode & 0o177777)) {
        throw new PlacementError('JOB_CANDIDATE_DRIFT', 'candidate changed while sealing', { path: item.path });
      }
    }
    const blobSha = await hashWorkingTreeBytes(rootReal, storePath, item.path, fileBytes, {
      useNoFilters,
      autocrlf: gitConfig.autocrlf,
      eol: gitConfig.eol,
      attributesFile: gitConfig.attributesFile,
      writeObject: true,
      signal,
    });
    const mode = resolveIndexFileMode(item.lstatMode, gitConfig.useFileMode, baseEntry);
    hashedUpserts.push({ path: item.path, mode, sha: blobSha });
  }

  const tempIndexPath = join(tmpdir(), `tb-idx-${process.pid}-${randomBytes(8).toString('hex')}`);
  const plumbingEnv = {
    ...AUTHOR_ENV,
    GIT_DIR: storePath,
    GIT_INDEX_FILE: tempIndexPath,
  };

  try {
    // 4a. Populate temporary index from baseCommit.
    const readTreeRes = await runGitRaw(
      ['--git-dir', storePath, '-c', 'core.splitIndex=false', '-c', 'core.quotepath=false', 'read-tree', baseCommit],
      { env: plumbingEnv, signal },
    );
    if (readTreeRes.code !== 0) {
      throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'git read-tree failed during snapshot', {
        exitCode: readTreeRes.code,
        stderr: readTreeRes.stderr.trim().slice(0, 300),
      });
    }

    // 4d. Update temporary index via NUL-delimited `--index-info` (deletes first to handle D/F swaps cleanly).
    const lines = [];
    for (const delPath of deletes) {
      lines.push(`0 ${ZERO_OID}\t${delPath}\0`);
    }
    for (const entry of hashedUpserts) {
      lines.push(`${entry.mode} ${entry.sha}\t${entry.path}\0`);
    }
    const updateRes = await runGitRaw(
      ['--git-dir', storePath, '-c', 'core.splitIndex=false', '-c', 'core.quotepath=false', 'update-index', '-z', '--index-info'],
      { env: plumbingEnv, stdin: Buffer.from(lines.join(''), 'utf8'), signal },
    );
    if (updateRes.code !== 0) {
      throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'git update-index failed during snapshot', {
        exitCode: updateRes.code,
        stderr: updateRes.stderr.trim().slice(0, 300),
      });
    }

    // 4e. Write tree object into Store.
    const writeTreeRes = await runGitRaw(
      ['--git-dir', storePath, '-c', 'core.splitIndex=false', 'write-tree'],
      { env: plumbingEnv, signal },
    );
    if (writeTreeRes.code !== 0) {
      throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'git write-tree failed during snapshot', {
        exitCode: writeTreeRes.code,
        stderr: writeTreeRes.stderr.trim().slice(0, 300),
      });
    }
    const treeSha = String(writeTreeRes.stdout).trim();

    // 4f. Short-circuit if resulting tree matches baseCommit's tree.
    const baseTreeSha = await resolveTreeSha(storePath, baseCommit, { signal });
    if (baseTreeSha !== null && treeSha === baseTreeSha) {
      return {
        commit: baseCommit,
        head,
        baseCommit,
        fileCount: 0,
        snapshotSkipped,
        sensitiveTouched,
        carriedTouched,
        unsupportedPaths,
      };
    }

    const commitRes = await runGitRaw(
      ['--git-dir', storePath, '-c', 'core.splitIndex=false', 'commit-tree', treeSha, '-p', baseCommit, '-m', `taskbridge ${kind} ${id}`],
      { env: plumbingEnv, signal },
    );
    if (commitRes.code !== 0) {
      throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'git commit-tree failed during snapshot', {
        exitCode: commitRes.code,
        stderr: commitRes.stderr.trim().slice(0, 300),
      });
    }
    const commitSha = String(commitRes.stdout).trim();

    return {
      commit: commitSha,
      head,
      baseCommit,
      fileCount: deletes.length + hashedUpserts.length,
      snapshotSkipped,
      sensitiveTouched,
      carriedTouched,
      unsupportedPaths,
    };
  } finally {
    // Step 5: always clean up temporary index file.
    await rm(tempIndexPath, { force: true }).catch(() => {});
  }
}
