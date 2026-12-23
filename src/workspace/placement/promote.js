// Safe isolated-to-source promotion engine (Spec §7.4–§7.5, K6, E24–E35).
//
// Guarantees:
//  - Runs outside `if (entry.candidate)` for every `accepted` isolated delivery.
//  - Checks `sensitiveTouched`/`unsupportedPaths` BEFORE empty-candidate short-circuit.
//  - Executes `git merge-tree --write-tree --name-only -z` and `O..M` final audit
//    inside a disposable `tempObjDir`; rejected merges write ZERO objects into Store.
//  - Distinguishes deterministic path collisions (existing ignored file / empty dir
//    or unchanged `tree(O_retry) === tree(O)`) as `JOB_PROMOTION_CONFLICT`, while
//    genuine concurrent source edits auto-retry once before `JOB_PROMOTION_RETRY`.
//  - Records structured disk fingerprints `{ type, mode (POSIX only), sha256 }`
//    with full attribute-chain sandbox projection (ancestor `.gitattributes` +
//    `info/attributes` + `core.attributesFile` + `autocrlf`/`eol`).
//  - Crash recovery and mid-apply rollback preserve any third-state user edits
//    (`needs-attention`) and bind `accepted` intent in `tx.json` + task record.

import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { isSensitivePath } from '../../config/redact.js';
import { isInside } from '../locks.js';
import {
  PLACEMENT_CODES,
  PlacementError,
  deleteStoreRef,
  formatAlternatesLine,
  repoKeyBaseFor,
  hasTreeObject,
  resolveSourceGitDirs,
  resolveTreeSha,
  runGitRaw,
  writeFileAtomic,
  writeStoreRef,
} from './store.js';
import {
  hashWorkingTreeBytes,
  inspectPathSafely,
  normalizeRepoPath,
  queryLineEndingAttributes,
  readCommitTreeMap,
  readWorkingTreeGitConfig,
  resolveIndexFileMode,
  shouldPreserveHistoricalCrlf,
  snapshotWorkingTree,
  syncStoreInfoAttributes,
} from './tree-snapshot.js';

const ZERO_OID = '0'.repeat(40);
const MAX_REPORTED_PATHS = 100;
const LFS_POINTER_MAX_BYTES = 1024;
const PROMOTE_BACKUP_DIR = 'promote-backup';
const TX_FILE = 'tx.json';
const MANIFEST_FILE = 'manifest.json';

export const APPLY_PATCH_ARGS = Object.freeze(['apply', '-p1', '--binary', '--whitespace=nowarn']);

// Exercise Git's actual patch parser in a disposable index. Equality with the
// audited tree checks every path, addition, deletion, mode and blob, including
// binary data and quoted paths. Neither the slot nor source index is opened.
export async function buildVerifiedPatch(storePath, origin, tree, tempObjDir, signal) {
  const env = { GIT_OBJECT_DIRECTORY: tempObjDir, GIT_INDEX_FILE: join(tempObjDir, 'patch.index') };
  const git = async (args, options = {}) => {
    const res = await runGitRaw(['--git-dir', storePath, '-c', 'core.splitIndex=false', ...args], {
      env, signal, ...options,
    });
    if (res.code !== 0) {
      throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'cannot generate or verify isolated patch', {
        command: args[0], exitCode: res.code, stderr: res.stderr.trim().slice(0, 300),
      });
    }
    return res.stdout;
  };
  const patch = await git([
    'diff', '--binary', '--full-index', '--default-prefix', '--no-ext-diff',
    '--no-textconv', '--no-color', '--no-renames', '--no-relative', origin, tree, '--',
  ], { binary: true });
  await git(['read-tree', origin]);
  if (patch.length) await git([...APPLY_PATCH_ARGS, '--cached'], { stdin: patch });
  if ((await git(['write-tree'])).trim() !== tree) {
    throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'isolated patch does not reproduce the audited tree', {
      reason: 'patch-tree-mismatch',
    });
  }
  return patch;
}

/**
 * Backup directory for one task's promotion transaction.
 * @param {string} repoDir - repository slot pool directory (`<slotRoot>/<repoKey>`).
 * @param {string} taskId - task id.
 * @returns {string}
 */
export function promotionBackupDir(repoDir, taskId) {
  return join(repoDir, PROMOTE_BACKUP_DIR, taskId);
}

/**
 * Synchronous reader for on-disk `tx.json` used by `beginReviewWrite` / `beginHistoryReviewWrite`
 * to enforce the `accepted` intent lock even if a previous `history.save()` failed after `apply`.
 * @param {string | null | undefined} repoDir - repository slot pool directory.
 * @param {string} taskId - task id.
 * @returns {object | null}
 */
export function readPromotionTxSync(repoDir, taskId, forCleanup = false) {
  if (typeof repoDir !== 'string' || repoDir.trim() === '' || typeof taskId !== 'string' || taskId.trim() === '') {
    return null;
  }
  try {
    const raw = readFileSync(join(promotionBackupDir(repoDir, taskId), TX_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && (!forCleanup || typeof parsed.state === 'string')) return parsed;
    return forCleanup ? { state: 'needs-attention' } : null;
  } catch (error) {
    if (!forCleanup) return null;
    if (error.code === 'ENOENT') {
      try { lstatSync(promotionBackupDir(repoDir, taskId)); }
      catch (missing) { if (missing.code === 'ENOENT') return null; }
    }
    // A partially persisted backup still needs its history entry.
    return { state: 'needs-attention' };
  }
}

/**
 * Asynchronous reader for on-disk `tx.json`.
 * @param {string} repoDir - repository slot pool directory.
 * @param {string} taskId - task id.
 * @returns {Promise<object | null>}
 */
export async function readPromotionTx(repoDir, taskId) {
  if (typeof repoDir !== 'string' || repoDir.trim() === '' || typeof taskId !== 'string' || taskId.trim() === '') {
    return null;
  }
  try {
    const raw = await readFile(join(promotionBackupDir(repoDir, taskId), TX_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    if (['pending', 'applying', 'applied', 'needs-attention'].includes(parsed?.state)) return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
  }
  return { state: 'needs-attention', taskId, intent: 'accepted', reason: 'unreadable-transaction' };
}

/**
 * Check whether a buffer looks like a Git LFS pointer file.
 * @param {Buffer} buf - raw blob bytes.
 * @returns {boolean}
 */
export function isLfsPointerBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > LFS_POINTER_MAX_BYTES) return false;
  const text = buf.toString('utf8');
  return text.startsWith('version https://git-lfs.github.com/spec/v1')
    && /\noid sha256:[0-9a-f]{64}\r?\n/u.test(text)
    && /\nsize \d+\r?\n?$/u.test(text);
}

/**
 * Parse `git merge-tree --write-tree --name-only -z` stdout (E17).
 * Format on conflict: `<tree>\0<path1>\0<path2>\0...\0\0<informational messages>`
 * Format on clean merge: `<tree>\0` (or `<tree>\n`).
 * @param {string} stdout - raw stdout.
 * @returns {{ tree: string | null, conflictingPaths: string[] }}
 */
export function parseMergeTreeZ(stdout) {
  const raw = String(stdout ?? '');
  if (raw === '') return { tree: null, conflictingPaths: [] };
  const firstNul = raw.indexOf('\0');
  if (firstNul < 0) {
    const trimmed = raw.trim();
    return { tree: /^[0-9a-f]{40}$/u.test(trimmed) ? trimmed : null, conflictingPaths: [] };
  }
  const tree = raw.slice(0, firstNul).trim();
  const rest = raw.slice(firstNul + 1);
  const conflictingPaths = [];
  if (rest !== '') {
    const tokens = rest.split('\0');
    for (const token of tokens) {
      if (token === '') break; // Double-NUL separates conflicting path list from prose messages.
      conflictingPaths.push(token);
    }
  }
  return {
    tree: /^[0-9a-f]{40}$/u.test(tree) ? tree : null,
    conflictingPaths,
  };
}

/**
 * Inspect `diff-tree -r --raw -z --no-renames <from> <to>` inside Store (or disposable tempObjDir)
 * to extract changed/added paths and detect sensitive, carry, gitlink, symlink, or LFS pointer entries.
 * @param {string} storePath - bare store path.
 * @param {string} fromRef - origin commit/tree SHA.
 * @param {string} toRef - target commit/tree SHA.
 * @param {object} [options] - `{ env, signal, carrySet }`.
 * @returns {Promise<{
 *   entries: Array<{ oldMode: string, newMode: string, oldSha: string, newSha: string, status: string, path: string }>,
 *   changedPaths: string[],
 *   addedPaths: string[],
 *   deletedPaths: string[],
 *   sensitivePaths: string[],
 *   unsupportedPaths: string[],
 * }>}
 */
export async function inspectTreeDelta(storePath, fromRef, toRef, options = {}) {
  const res = await runGitRaw(
    [
      '--git-dir', storePath,
      '-c', 'core.quotepath=false',
      'diff-tree', '-r', '--raw', '-z', '--no-renames',
      fromRef, toRef,
    ],
    { env: options.env, signal: options.signal },
  );
  if (res.code !== 0) {
    throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'git diff-tree failed while inspecting candidate delta', {
      exitCode: res.code,
      stderr: res.stderr.trim().slice(0, 300),
    });
  }

  const carrySet = options.carrySet instanceof Set ? options.carrySet : new Set();
  const entries = [];
  const changedPaths = [];
  const addedPaths = [];
  const deletedPaths = [];
  const sensitivePaths = [];
  const unsupportedPaths = [];

  const tokens = String(res.stdout ?? '').split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const header = tokens[i];
    if (header === '' || !header.startsWith(':')) continue;
    const parts = header.slice(1).split(' ');
    if (parts.length < 5) continue;
    const [oldMode, newMode, oldSha, newSha, status] = parts;
    const relPath = tokens[i + 1] ?? '';
    i += 1;
    if (relPath === '') continue;
    if (status.startsWith('R') || status.startsWith('C')) {
      // Defensive: --no-renames disables R/C, but handle extra token if emitted.
      i += 1;
    }

    entries.push({ oldMode, newMode, oldSha, newSha, status, path: relPath });
    changedPaths.push(relPath);
    if (oldMode === '000000') addedPaths.push(relPath);
    if (newMode === '000000') deletedPaths.push(relPath);

    if (isSensitivePath(relPath) || carrySet.has(relPath)) {
      sensitivePaths.push(relPath);
    }

    if (oldMode === '160000' || newMode === '160000' || oldMode === '120000' || newMode === '120000') {
      unsupportedPaths.push(relPath);
      continue;
    }

    if (newSha !== ZERO_OID && (newMode === '100644' || newMode === '100755')) {
      const sizeRes = await runGitRaw(['--git-dir', storePath, 'cat-file', '-s', newSha], {
        env: options.env,
        signal: options.signal,
      });
      const blobSize = sizeRes.code === 0 ? Number(String(sizeRes.stdout).trim()) : NaN;
      if (Number.isSafeInteger(blobSize) && blobSize > 0 && blobSize <= LFS_POINTER_MAX_BYTES) {
        const blobRes = await runGitRaw(['--git-dir', storePath, 'cat-file', 'blob', newSha], {
          binary: true,
          env: options.env,
          signal: options.signal,
        });
        if (blobRes.code === 0 && isLfsPointerBytes(blobRes.stdout)) {
          unsupportedPaths.push(relPath);
        }
      }
    }
  }

  return {
    entries,
    changedPaths,
    addedPaths,
    deletedPaths,
    sensitivePaths: [...new Set(sensitivePaths)].sort(),
    unsupportedPaths: [...new Set(unsupportedPaths)].sort(),
  };
}

/**
 * Measure a path's structured disk fingerprint `{ type, mode (POSIX only), sha256 }` (E25, E29, E35).
 * @param {string} rootReal - canonical directory root.
 * @param {string} relPath - normalized POSIX repo-relative path.
 * @param {boolean} useFileMode - true only when `core.filemode === true` (POSIX).
 * @returns {Promise<{ type: string, mode?: string, sha256?: string }>}
 */
export async function measureDiskFingerprint(rootReal, relPath, useFileMode) {
  const absPath = join(rootReal, ...relPath.split('/'));
  let info;
  try {
    info = await lstat(absPath);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { type: 'absent' };
    }
    throw error;
  }
  if (info.isSymbolicLink()) {
    const linkTarget = await readlink(absPath, { encoding: 'buffer' });
    return {
      type: 'symlink',
      sha256: createHash('sha256').update(linkTarget).digest('hex'),
    };
  }
  if (info.isDirectory()) {
    return { type: 'directory' };
  }
  if (info.isFile()) {
    const bytes = await readFile(absPath);
    return fileFingerprint(bytes, info.mode, useFileMode);
  }
  return { type: 'other' };
}

function fileFingerprint(bytes, mode, useFileMode) {
  const fp = { type: 'file', sha256: createHash('sha256').update(bytes).digest('hex') };
  if (useFileMode) fp.mode = (mode & 0o111) !== 0 ? '100755' : '100644';
  return fp;
}

/**
 * Compare two structured disk fingerprints according to platform `core.filemode` rules.
 * @param {object | null | undefined} a - first fingerprint.
 * @param {object | null | undefined} b - second fingerprint.
 * @param {boolean} useFileMode - true on POSIX `core.filemode=true`, false on Windows.
 * @returns {boolean}
 */
export function fingerprintsEqual(a, b, useFileMode) {
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === 'absent' || a.type === 'directory' || a.type === 'other') return true;
  if (a.type === 'symlink') return a.sha256 === b.sha256;
  if (a.type === 'file') {
    if (a.sha256 !== b.sha256) return false;
    if (useFileMode) {
      return (a.mode ?? '100644') === (b.mode ?? '100644');
    }
    return true;
  }
  return false;
}

/**
 * Migrate verified loose Git objects from disposable `tempObjDir` into permanent `<storePath>/objects`.
 * @param {string} tempObjDir - disposable object directory.
 * @param {string} storePath - permanent bare store `.git` directory.
 */
async function migrateLooseObjectsToStore(tempObjDir, storePath) {
  const destObjects = join(storePath, 'objects');
  const entries = await readdir(tempObjDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9a-f]{2}$/u.test(entry.name)) continue;
    const srcFanout = join(tempObjDir, entry.name);
    const destFanout = join(destObjects, entry.name);
    await mkdir(destFanout, { recursive: true });
    const objFiles = await readdir(srcFanout, { withFileTypes: true }).catch(() => []);
    for (const file of objFiles) {
      if (!file.isFile() || !/^[0-9a-f]{38}$/u.test(file.name)) continue;
      const srcObj = join(srcFanout, file.name);
      const destObj = join(destFanout, file.name);
      try {
        await stat(destObj);
        // Object already exists in permanent Store (content-addressed, immutable).
      } catch {
        const tmpDest = `${destObj}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        await copyFile(srcObj, tmpDest);
        try {
          await writeFileAtomicObjectMove(tmpDest, destObj);
        } catch {
          await rm(tmpDest, { force: true }).catch(() => {});
        }
      }
    }
  }
}

async function writeFileAtomicObjectMove(tmpPath, destPath) {
  const { rename } = await import('node:fs/promises');
  try {
    await rename(tmpPath, destPath);
  } catch (error) {
    // Another writer may have placed the same immutable object concurrently.
    try {
      await stat(destPath);
      await rm(tmpPath, { force: true }).catch(() => {});
      return;
    } catch {
      throw error;
    }
  }
}

/**
 * Check for deterministic working-tree path collisions before `git apply --check`:
 * e.g., an added path in `O..M` colliding with an existing `.gitignore`-ignored file
 * or empty directory on disk in `S` (Spec §7.4 step 7, E35, `T-COLLISION-IGNORED`).
 * @param {string} sourceReal - canonical source repo root.
 * @param {string[]} addedPaths - newly created paths in `O..M`.
 * @param {Set<string>} deletedSet - paths deleted in `O..M`.
 * @returns {Promise<string[]>} colliding paths.
 */
async function detectWorkingTreeCollisions(sourceReal, addedPaths, deletedSet) {
  const collisions = [];
  for (const relPath of addedPaths) {
    const segments = relPath.split('/');
    // Check if target path itself already exists on disk (ignored file, empty dir, etc.).
    const targetAbs = join(sourceReal, ...segments);
    try {
      await lstat(targetAbs);
      collisions.push(relPath);
      continue;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        collisions.push(relPath);
        continue;
      }
    }
    // Check if any ancestor is an existing non-directory file not being deleted.
    let prefix = '';
    for (let i = 0; i < segments.length - 1; i += 1) {
      prefix = prefix === '' ? segments[i] : `${prefix}/${segments[i]}`;
      if (deletedSet.has(prefix)) continue;
      const ancAbs = join(sourceReal, ...prefix.split('/'));
      try {
        const ancInfo = await lstat(ancAbs);
        if (!ancInfo.isDirectory()) {
          collisions.push(relPath);
          break;
        }
      } catch {
        break;
      }
    }
  }
  return [...new Set(collisions)].sort();
}

/**
 * Verify every target path in `S` still matches its entry in snapshot `O`
 * (type, POSIX mode, and §6 step 4c blob SHA) to catch concurrent edits including
 * edits outside patch context lines (Spec §7.4 step 7, E25, `T-RACE`).
 * @param {string} sourceReal - canonical source repo root.
 * @param {string} storePath - bare store path.
 * @param {string} originCommit - snapshot commit `O`.
 * @param {string[]} paths - target paths in `O..M`.
 * @param {object} gitConfig - `{ autocrlf, eol, useFileMode, attributesFile }`.
 * @param {object} [options] - `{ signal }`.
 * @returns {Promise<{ drifted: boolean, driftedPaths: string[], fingerprints: Record<string, object> }>}
 */
async function verifySourceMatchesOrigin(sourceReal, storePath, originCommit, paths, gitConfig, options = {}) {
  const oEntries = await readCommitTreeMap(storePath, originCommit, { signal: options.signal });
  await syncStoreInfoAttributes(sourceReal, storePath);
  const trackedPaths = paths.filter((p) => oEntries.has(p));
  const attrMap = await queryLineEndingAttributes(sourceReal, trackedPaths, { signal: options.signal });

  const driftedPaths = [];
  const fingerprints = Object.create(null);
  for (const relPath of paths) {
    const oEntry = oEntries.get(relPath);
    const safety = await inspectPathSafely(sourceReal, relPath);
    if (!oEntry) {
      fingerprints[relPath] = { type: 'absent' };
      if (!safety.safe || !safety.missing) {
        driftedPaths.push(relPath);
      }
      continue;
    }
    if (!safety.safe || safety.missing || !safety.leafStat?.isFile()) {
      driftedPaths.push(relPath);
      continue;
    }
    if (gitConfig.useFileMode) {
      const actualMode = resolveIndexFileMode(safety.leafStat.mode, true, oEntry);
      if (actualMode !== oEntry.mode) {
        driftedPaths.push(relPath);
        continue;
      }
    }
    const useNoFilters = await shouldPreserveHistoricalCrlf(storePath, relPath, oEntry, attrMap, {
      signal: options.signal,
    });
    const absPath = join(sourceReal, ...relPath.split('/'));
    const bytes = await readFile(absPath);
    fingerprints[relPath] = fileFingerprint(bytes, safety.leafStat.mode, gitConfig.useFileMode);
    const actualSha = await hashWorkingTreeBytes(sourceReal, storePath, relPath, bytes, {
      useNoFilters,
      autocrlf: gitConfig.autocrlf,
      eol: gitConfig.eol,
      attributesFile: gitConfig.attributesFile,
      writeObject: false,
      signal: options.signal,
    });
    if (actualSha !== oEntry.sha) {
      driftedPaths.push(relPath);
    }
  }
  return { drifted: driftedPaths.length > 0, driftedPaths, fingerprints };
}

/**
 * Compute expected post-apply disk fingerprints in a disposable sandbox that mirrors
 * the source repository's FULL attribute chain: all ancestor `.gitattributes`,
 * `<gitCommonDir>/info/attributes`, `core.attributesFile`, `core.autocrlf`, `core.eol`,
 * and `core.filemode` (Spec §7.4 step 7, E25, E29, E35).
 * @param {string} sourceReal - canonical source repo root.
 * @param {string[]} paths - target paths in `O..M`.
 * @param {Buffer} patchBuffer - binary patch `O..M`.
 * @param {object} backup - verified backup files and pre-apply disk fingerprints.
 * @param {object} gitConfig - `{ autocrlf, eol, useFileMode, attributesFile }`.
 * @param {object} [options] - `{ signal }`.
 * @returns {Promise<Record<string, object>>}
 */
async function computeExpectedPostDiskDigests(sourceReal, paths, patchBuffer, backup, gitConfig, options = {}) {
  const sandboxDir = join(tmpdir(), `tb-post-fp-${process.pid}-${randomBytes(8).toString('hex')}`);
  await mkdir(sandboxDir, { recursive: true });
  try {
    const initRes = await runGitRaw(['init', '-q', sandboxDir], { signal: options.signal });
    if (initRes.code !== 0) {
      throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'failed to initialize temporary fingerprint sandbox', {
        exitCode: initRes.code,
      });
    }

    // 1. Mirror `<gitCommonDir>/info/attributes` into sandbox `.git/info/attributes`.
    const dirs = await resolveSourceGitDirs(sourceReal);
    if (dirs) {
      const srcInfoAttr = join(dirs.gitCommonDir, 'info', 'attributes');
      try {
        const attrBytes = await readFile(srcInfoAttr);
        await mkdir(join(sandboxDir, '.git', 'info'), { recursive: true });
        await writeFile(join(sandboxDir, '.git', 'info', 'attributes'), attrBytes);
      } catch {
        // Absent info/attributes is normal.
      }
    }

    // 2. Mirror all ancestor `.gitattributes` files for every target path (from repo root down).
    const copiedAttrDirs = new Set();
    for (const relPath of paths) {
      const segments = relPath.split('/');
      let curRel = '';
      for (let i = 0; i < segments.length; i += 1) {
        if (!copiedAttrDirs.has(curRel)) {
          copiedAttrDirs.add(curRel);
          const attrRel = curRel === '' ? '.gitattributes' : `${curRel}/.gitattributes`;
          const srcAttrAbs = join(sourceReal, ...attrRel.split('/'));
          try {
            const info = await lstat(srcAttrAbs);
            if (info.isFile()) {
              const dstAttrAbs = join(sandboxDir, ...attrRel.split('/'));
              await mkdir(dirname(dstAttrAbs), { recursive: true });
              await copyFile(srcAttrAbs, dstAttrAbs);
            }
          } catch {
            // Ancestor has no .gitattributes.
          }
        }
        curRel = curRel === '' ? segments[i] : `${curRel}/${segments[i]}`;
      }
    }

    // 3. Seed sandbox with exact pre-apply working-tree bytes (and POSIX mode).
    for (const relPath of paths) {
      const pre = backup.preDiskDigests[relPath];
      if (!pre || pre.type === 'absent') continue;
      if (pre.type === 'file') {
        const srcAbs = join(backup.filesDir, backup.manifest[relPath].backupFile);
        const dstAbs = join(sandboxDir, ...relPath.split('/'));
        await mkdir(dirname(dstAbs), { recursive: true });
        await copyFile(srcAbs, dstAbs);
        if (gitConfig.useFileMode && pre.mode) {
          await chmod(dstAbs, pre.mode === '100755' ? 0o755 : 0o644).catch(() => {});
        }
      }
    }

    // 4. Apply the exact same patch inside the sandbox with mirrored Git config.
    const applyArgs = [
      '-C', sandboxDir,
      '-c', `core.filemode=${gitConfig.useFileMode ? 'true' : 'false'}`,
      ...(gitConfig.autocrlf !== null && gitConfig.autocrlf !== undefined ? ['-c', `core.autocrlf=${gitConfig.autocrlf}`] : []),
      ...(gitConfig.eol !== null && gitConfig.eol !== undefined ? ['-c', `core.eol=${gitConfig.eol}`] : []),
      ...(gitConfig.attributesFile !== null && gitConfig.attributesFile !== undefined
        ? ['-c', `core.attributesFile=${gitConfig.attributesFile}`]
        : []),
      ...APPLY_PATCH_ARGS,
    ];
    const applyRes = await runGitRaw(applyArgs, { stdin: patchBuffer, signal: options.signal });
    if (applyRes.code !== 0) {
      throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'failed to project post-apply fingerprints in sandbox', {
        exitCode: applyRes.code,
        stderr: applyRes.stderr.trim().slice(0, 300),
      });
    }

    // 5. Measure resulting disk fingerprints in sandbox.
    const sandboxReal = await realpath(sandboxDir);
    const expected = Object.create(null);
    for (const relPath of paths) {
      expected[relPath] = await measureDiskFingerprint(sandboxReal, relPath, gitConfig.useFileMode);
    }
    return expected;
  } finally {
    await rm(sandboxDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Backup original bytes of target paths into `<backupDir>/files/<idx>.bin` and save `manifest.json`.
 * @param {string} sourceReal - canonical source repo root.
 * @param {string} backupDir - `<repoDir>/promote-backup/<taskId>`.
 * @param {string[]} paths - target paths.
 * @param {boolean} useFileMode - POSIX mode flag.
 * @returns {Promise<{ preDiskDigests: Record<string, object>, manifest: Record<string, object>, filesDir: string }>}
 */
async function backupSourcePaths(sourceReal, backupDir, paths, useFileMode) {
  const filesDir = join(backupDir, 'files');
  await mkdir(filesDir, { recursive: true });
  const preDiskDigests = Object.create(null);
  const manifest = Object.create(null);

  for (let i = 0; i < paths.length; i += 1) {
    const relPath = paths[i];
    const check = await inspectPathSafely(sourceReal, relPath);
    if (check.safe && check.leafStat?.isFile()) {
      const backupName = `${i}.bin`;
      const srcAbs = join(sourceReal, ...relPath.split('/'));
      const bytes = await readFile(srcAbs);
      const fp = fileFingerprint(bytes, check.leafStat.mode, useFileMode);
      preDiskDigests[relPath] = fp;
      await writeFile(join(filesDir, backupName), bytes, { mode: 0o600 });
      manifest[relPath] = { existed: true, type: 'file', mode: fp.mode ?? null, backupFile: backupName };
    } else if (check.safe && check.missing) {
      preDiskDigests[relPath] = { type: 'absent' };
      manifest[relPath] = { existed: false, type: 'absent', backupFile: null };
    } else {
      throw new PlacementError(PLACEMENT_CODES.promotionRetry, 'source path changed before backup', { path: relPath });
    }
  }

  await writeFileAtomic(join(backupDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  return { preDiskDigests, manifest, filesDir };
}

/**
 * Prune empty parent directories created for a newly added path after removing it during rollback.
 * Never removes `sourceReal` itself or any non-empty directory.
 * @param {string} sourceReal - canonical repo root.
 * @param {string} relPath - removed file relative path.
 */
async function pruneEmptyParents(sourceReal, relPath) {
  let cur = dirname(join(sourceReal, ...relPath.split('/')));
  while (cur !== sourceReal && isInside(sourceReal, cur)) {
    try {
      await rmdir(cur);
      cur = dirname(cur);
    } catch {
      break;
    }
  }
}

// An unsafe path or a failed read cannot prove either transaction state.
async function transactionFingerprint(root, path, useFileMode) {
  try {
    if (path.includes('\\') || !(await inspectPathSafely(root, path, { requireDirectoryAncestors: true })).safe) return null;
    return await measureDiskFingerprint(root, path, useFileMode);
  } catch {
    return null;
  }
}

async function changedDiskPaths(root, paths, expected, useFileMode) {
  const changed = [];
  for (const path of paths) {
    const actual = await transactionFingerprint(root, path, useFileMode);
    if (!fingerprintsEqual(actual, expected[path], useFileMode)) changed.push(path);
  }
  return changed;
}

// Recheck immediately before each destructive operation. The initial recovery
// scan can be arbitrarily old by the time a given path is restored.
async function restoreSinglePathFromBackup(sourceReal, backupDir, manifest, relPath, useFileMode, tx) {
  const entry = manifest?.[relPath];
  const pre = tx.preDiskDigests?.[relPath];
  const post = tx.expectedPostDiskDigests?.[relPath];
  if (!entry || !pre || !post || entry.type !== pre.type) return false;
  const targetAbs = join(sourceReal, ...relPath.split('/'));
  const matches = async (fp) => fingerprintsEqual(await transactionFingerprint(sourceReal, relPath, useFileMode), fp, useFileMode);
  if (pre.type === 'absent' && entry.existed === false) {
    if (post.type !== 'file' || !(await matches(post))) return false;
    await unlink(targetAbs);
    await pruneEmptyParents(sourceReal, relPath);
    return await matches(pre);
  }
  if (pre.type !== 'file' || entry.existed !== true || !/^\d+\.bin$/u.test(entry.backupFile)
    || (useFileMode && pre.mode !== entry.mode) || !['file', 'absent'].includes(post.type)) return false;
  const backupPath = 'files/' + entry.backupFile;
  const check = await inspectPathSafely(backupDir, backupPath);
  if (!check.safe || !check.leafStat?.isFile()) return false;
  const bytes = await readFile(join(backupDir, backupPath));
  if (createHash('sha256').update(bytes).digest('hex') !== pre.sha256) return false;
  if (!(await matches(post))) return false;
  const mode = pre.mode === '100755' ? 0o755 : 0o644;
  if (post.type === 'absent') {
    // A concurrent creator wins even after the last check.
    await mkdir(dirname(targetAbs), { recursive: true });
    if (!(await matches(post))) return false;
    await writeFile(targetAbs, bytes, { flag: 'wx', mode });
  } else {
    const tmp = join(dirname(targetAbs), '.tb-restore-' + randomBytes(12).toString('hex'));
    try {
      await writeFile(tmp, bytes, { flag: 'wx', mode });
      if (!(await matches(post))) return false;
      await rename(tmp, targetAbs);
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }
  return await matches(pre);
}

/**
 * Safe fingerprint-guarded rollback on mid-apply failure (Spec §7.5, `T-BUSY`).
 * Restores ONLY paths matching `preDiskDigests` or `expectedPostDiskDigests`.
 * Any path in a third state (concurrent user save) is NEVER overwritten!
 * @param {string} sourceReal - canonical source repo root.
 * @param {string} backupDir - `<repoDir>/promote-backup/<taskId>`.
 * @param {object} tx - transaction object with `paths`, `preDiskDigests`, `expectedPostDiskDigests`.
 * @param {boolean} useFileMode - POSIX mode flag.
 * @returns {Promise<{ rolledBack: boolean, rollbackIncomplete: boolean, preservedUserPaths: string[] }>}
 */
async function safeRollbackFromBackup(sourceReal, backupDir, tx, useFileMode) {
  const manifest = await readFile(join(backupDir, MANIFEST_FILE), 'utf8')
    .then((raw) => JSON.parse(raw))
    .catch(() => null);
  const preservedUserPaths = [];
  let rollbackIncomplete = false;
  let restoredAny = false;

  for (const relPath of tx.paths ?? []) {
    const pre = tx.preDiskDigests?.[relPath];
    const post = tx.expectedPostDiskDigests?.[relPath];
    const cur = await transactionFingerprint(sourceReal, relPath, useFileMode);

    if (fingerprintsEqual(cur, pre, useFileMode)) {
      continue;
    }
    if (fingerprintsEqual(cur, post, useFileMode)) {
      const ok = await restoreSinglePathFromBackup(sourceReal, backupDir, manifest, relPath, useFileMode, tx)
        .catch(() => false);
      if (ok) {
        restoredAny = true;
      } else {
        rollbackIncomplete = true;
        preservedUserPaths.push(relPath);
      }
      continue;
    }
    // Third state detected: NEVER overwrite user edits!
    rollbackIncomplete = true;
    preservedUserPaths.push(relPath);
  }

  return {
    rolledBack: !rollbackIncomplete,
    rollbackIncomplete,
    preservedUserPaths: preservedUserPaths.sort(),
    restoredAny,
  };
}

function publicPromotionResult(tx, overrides = {}) {
  return {
    applied: tx.state === 'applied' || overrides.applied === true,
    mode: 'isolated',
    state: tx.state,
    ...(tx.intent ? { intent: tx.intent } : {}),
    reason: overrides.reason !== undefined ? overrides.reason : (tx.reason ?? null),
    changedFiles: (overrides.changedFiles ?? tx.changedFiles ?? []).slice(0, MAX_REPORTED_PATHS),
    conflictingPaths: (overrides.conflictingPaths ?? tx.conflictingPaths ?? []).slice(0, MAX_REPORTED_PATHS),
    sourceChangedSinceSnapshot: tx.sourceChangedSinceSnapshot === true,
    sourceHeadMoved: tx.sourceHeadMoved === true,
    alreadyPresent: tx.alreadyPresent === true,
    rolledBack: overrides.rolledBack ?? tx.rolledBack === true,
    ...(overrides.rollbackIncomplete || tx.rollbackIncomplete ? { rollbackIncomplete: true } : {}),
    ...((overrides.preservedUserPaths ?? tx.preservedUserPaths ?? []).length > 0
      ? { preservedUserPaths: (overrides.preservedUserPaths ?? tx.preservedUserPaths).slice(0, MAX_REPORTED_PATHS) }
      : {}),
    ...(tx.state === 'conflict' ? { resumable: tx.resumable === true } : {}),
    ...(tx.conflictO ? { conflictO: tx.conflictO } : {}),
    ...(tx.O ? { O: tx.O } : {}),
    ...(tx.M ? { M: tx.M } : {}),
    ...(tx.base ? { base: tx.base } : {}),
    ...(tx.T ? { T: tx.T } : {}),
    ...(tx.at ? { at: tx.at } : {}),
    ...(tx.appliedAt ? { appliedAt: tx.appliedAt } : {}),
  };
}

function buildCleanupFn(storePath, backupDir, taskId) {
  const refO = `refs/taskbridge/promote/${taskId}/o`;
  const refM = `refs/taskbridge/promote/${taskId}/m`;
  let done = false;
  return async function finalizePromotionCleanup() {
    if (done) return;
    done = true;
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    await deleteStoreRef(storePath, refO).catch(() => {});
    await deleteStoreRef(storePath, refM).catch(() => {});
  };
}

/**
 * Promote an isolated candidate commit `T` into source working tree `S` (Spec §7.4–§7.5).
 *
 * Caller must hold the short-lived path lock on `S` (or pass `acquireSourceLock` / `locks` so
 * this function acquires & releases `S`'s lock cleanly around the promotion critical section).
 *
 * Returns `{ promotion, finalizeCleanup }`. Caller MUST invoke `await finalizeCleanup()`
 * ONLY AFTER durable `hostAcceptance` persistence (`write()`) succeeds!
 *
 * @param {object} input - `{
 *   taskId, sourcePath, storePath, repoDir, placement,
 *   carryPaths?, limits?, signal?,
 *   onTransactionState?, beforeApply?, applyPatch?, afterOriginSnapshot?, beforeRecoveryRestore?,
 * }`.
 * @returns {Promise<{ promotion: object, finalizeCleanup: () => Promise<void> }>}
 */
export async function promoteCandidate(input) {
  const {
    taskId,
    sourcePath,
    storePath,
    repoDir,
    placement,
    signal,
    onTransactionState,
    beforeApply,
    applyPatch,
    afterOriginSnapshot,
  } = input;

  const sourceReal = await realpath(resolve(sourcePath));
  const backupDir = promotionBackupDir(repoDir, taskId);
  const txPath = join(backupDir, TX_FILE);
  const refO = `refs/taskbridge/promote/${taskId}/o`;
  const refM = `refs/taskbridge/promote/${taskId}/m`;
  const refConflict = `refs/taskbridge/conflict/${taskId}`;

  const sourceRealDigest = createHash('sha256').update(sourceReal).digest('hex');
  const persistTx = async (tx) => {
    tx.sourceDigest = sourceRealDigest;
    await writeFileAtomic(txPath, `${JSON.stringify(tx, null, 2)}\n`);
    await onTransactionState?.(structuredClone(tx));
  };

  const gitConfig = await readWorkingTreeGitConfig(sourceReal, { signal });
  const carryPaths = (input.carryPaths ?? []).map(normalizeRepoPath).filter(Boolean);
  const carrySet = new Set(carryPaths);

  // ---- Step 0: Transaction recovery & idempotent replay --------------------
  const existingTx = (await readPromotionTx(repoDir, taskId)) ?? placement?.promotion ?? null;
  // test1 transactions predate sourceDigest. Require the pre-existing Store ownership marker.
  const legacySource = existingTx && !existingTx.sourceDigest
    && (await readFile(join(repoDir, 'source-digest.txt'), 'utf8').catch(() => '')).trim() === repoKeyBaseFor(sourceReal).digest;
  if (['applied', 'applying', 'needs-attention'].includes(existingTx?.state)
    && (existingTx.taskId !== taskId || existingTx.intent !== 'accepted' || existingTx.base !== placement.base
      || existingTx.T !== placement.candidateCommit
      || (!legacySource && existingTx.sourceDigest !== sourceRealDigest))) {
    throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'promotion transaction identity mismatch, inspect backup', {});
  }
  if (existingTx?.state === 'applied') {
    return {
      promotion: publicPromotionResult(existingTx),
      finalizeCleanup: buildCleanupFn(storePath, backupDir, taskId),
    };
  }

  if (existingTx?.state === 'needs-attention') {
    const pub = publicPromotionResult(existingTx, { applied: false, reason: 'needs-attention' });
    throw new PlacementError(
      PLACEMENT_CODES.promotionFailed,
      'previous promotion requires manual inspection because user files changed concurrently',
      { promotion: pub, preservedUserPaths: pub.preservedUserPaths ?? [] },
    );
  }

  if (existingTx?.state === 'applying') {
    const recoveryPaths = Array.isArray(existingTx.paths) ? existingTx.paths : [];
    const preMap = existingTx.preDiskDigests ?? {};
    const postMap = existingTx.expectedPostDiskDigests ?? {};
    const preOnly = [];
    const postOnly = [];
    const thirdState = [];

    for (const relPath of recoveryPaths) {
      const cur = await transactionFingerprint(sourceReal, relPath, gitConfig.useFileMode);
      const isPre = fingerprintsEqual(cur, preMap[relPath], gitConfig.useFileMode);
      const isPost = fingerprintsEqual(cur, postMap[relPath], gitConfig.useFileMode);
      if (!isPre && !isPost) {
        thirdState.push(relPath);
      } else if (isPost && !isPre) {
        postOnly.push(relPath);
      } else if (isPre && !isPost) {
        preOnly.push(relPath);
      }
    }

    // Recovery Case ④: ANY third-state path -> NEVER overwrite, preserve on disk, mark needs-attention.
    if (thirdState.length > 0) {
      const nextTx = {
        ...existingTx,
        state: 'needs-attention',
        intent: 'accepted',
        reason: 'needs-attention',
        preservedUserPaths: thirdState.sort(),
        rolledBack: false,
      };
      await persistTx(nextTx);
      const pub = publicPromotionResult(nextTx, { applied: false, reason: 'needs-attention' });
      throw new PlacementError(
        PLACEMENT_CODES.promotionFailed,
        'crash recovery detected user modifications on promoted paths; preserving files on disk',
        { promotion: pub, preservedUserPaths: nextTx.preservedUserPaths },
      );
    }

    // Recovery Case ①: Every path already matches expectedPostDiskDigests -> mark applied & skip apply!
    if (preOnly.length === 0) {
      const appliedTx = {
        ...existingTx,
        state: 'applied',
        intent: 'accepted',
        applied: true,
        reason: null,
        changedFiles: recoveryPaths.slice(0, MAX_REPORTED_PATHS),
        appliedAt: Date.now(),
      };
      await persistTx(appliedTx);
      return {
        promotion: publicPromotionResult(appliedTx),
        finalizeCleanup: buildCleanupFn(storePath, backupDir, taskId),
      };
    }

    // Recovery Case ③: Mixed pre & expectedPost (zero third-state) -> safely restore postOnly paths to pre.
    if (postOnly.length > 0) {
      await input.beforeRecoveryRestore?.();
      const { preservedUserPaths: unrecoverable } = await safeRollbackFromBackup(
        sourceReal, backupDir, { ...existingTx, paths: postOnly }, gitConfig.useFileMode,
      );
      if (unrecoverable.length > 0) {
        const nextTx = {
          ...existingTx,
          state: 'needs-attention',
          intent: 'accepted',
          reason: 'needs-attention',
          preservedUserPaths: unrecoverable.sort(),
          rollbackIncomplete: true,
        };
        await persistTx(nextTx);
        const pub = publicPromotionResult(nextTx, { applied: false, reason: 'needs-attention' });
        throw new PlacementError(
          PLACEMENT_CODES.promotionFailed,
          'crash recovery preserved changed paths or could not verify a backup',
          { promotion: pub, preservedUserPaths: unrecoverable },
        );
      }
    }

    // Recovery Case ② & restored Case ③: reset tx state to pending and proceed to fresh promotion below.
    const pendingTx = {
      ...existingTx,
      state: 'pending',
      intent: 'accepted',
      reason: null,
    };
    await persistTx(pendingTx);
  }

  if (input.recoveryOnly) return null;

  // ---- Step 1: Verify Store object integrity (`base^{tree}` & `T^{tree}`) ---
  const baseCommit = placement?.base ?? null;
  const candidateCommit = placement?.candidateCommit ?? null;
  if (!(await hasTreeObject(storePath, baseCommit, { signal }))
    || !(await hasTreeObject(storePath, candidateCommit, { signal }))) {
    throw new PlacementError(
      PLACEMENT_CODES.promotionBaseLost,
      'required base or candidate objects are missing from the placement store',
      { base: baseCommit, candidateCommit },
    );
  }

  // ---- Step 2: Pre-promotion sensitive & unsupported checks (BEFORE empty short-circuit!) ---
  const sealedSensitive = Array.isArray(placement?.sensitiveTouched) ? placement.sensitiveTouched : [];
  const sealedUnsupported = Array.isArray(placement?.unsupportedPaths) ? placement.unsupportedPaths : [];

  if (sealedSensitive.length > 0) {
    throw new PlacementError(
      PLACEMENT_CODES.promotionSensitive,
      'candidate touched sensitive paths and cannot be automatically promoted',
      { sensitivePaths: sealedSensitive.slice(0, MAX_REPORTED_PATHS), reason: 'sensitive' },
    );
  }
  if (sealedUnsupported.length > 0) {
    throw new PlacementError(
      PLACEMENT_CODES.promotionUnsupported,
      'candidate contains unsupported path types (symlinks, submodules, nested repos, or unsafe links)',
      { unsupportedPaths: sealedUnsupported.slice(0, MAX_REPORTED_PATHS), reason: 'unsupported' },
    );
  }

  const baseToCandidate = await inspectTreeDelta(storePath, baseCommit, candidateCommit, {
    signal,
    carrySet,
  });
  if (baseToCandidate.sensitivePaths.length > 0) {
    throw new PlacementError(
      PLACEMENT_CODES.promotionSensitive,
      'candidate diff touches sensitive paths and cannot be automatically promoted',
      { sensitivePaths: baseToCandidate.sensitivePaths.slice(0, MAX_REPORTED_PATHS), reason: 'sensitive' },
    );
  }
  if (baseToCandidate.unsupportedPaths.length > 0) {
    throw new PlacementError(
      PLACEMENT_CODES.promotionUnsupported,
      'candidate diff contains gitlinks, symlinks, or Git LFS pointers',
      { unsupportedPaths: baseToCandidate.unsupportedPaths.slice(0, MAX_REPORTED_PATHS), reason: 'unsupported' },
    );
  }

  // ---- Step 3: Empty-candidate short-circuit -------------------------------
  if (baseToCandidate.entries.length === 0) {
    const emptyTx = {
      taskId,
      state: 'applied',
      intent: 'accepted',
      applied: true,
      mode: 'isolated',
      reason: null,
      base: baseCommit,
      T: candidateCommit,
      changedFiles: [],
      conflictingPaths: [],
      sourceChangedSinceSnapshot: false,
      sourceHeadMoved: false,
      alreadyPresent: false,
      rolledBack: false,
      appliedAt: Date.now(),
    };
    await persistTx(emptyTx);
    return {
      promotion: publicPromotionResult(emptyTx),
      finalizeCleanup: buildCleanupFn(storePath, backupDir, taskId),
    };
  }

  const baseTreeSha = await resolveTreeSha(storePath, baseCommit, { signal });

  // ---- Steps 4–7 with at most 1 automatic retry on genuine concurrent drift -
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // Step 4: Snapshot current source working tree `O` and keep alive via ref.
    const originSnap = await snapshotWorkingTree(sourceReal, storePath, {
      kind: 'origin',
      id: taskId,
      carryPaths,
      limits: input.limits,
      signal,
    });
    const originCommit = originSnap.commit;
    await writeStoreRef(storePath, refO, originCommit, { signal });

    const originTreeSha = await resolveTreeSha(storePath, originCommit, { signal });
    const sourceChangedSinceSnapshot = originTreeSha !== baseTreeSha;
    const sourceHeadMoved = Boolean(placement?.sourceHead && originSnap.head !== placement.sourceHead);

    // Optional test hook invoked immediately after O is captured (for deterministic T-RACE).
    if (typeof afterOriginSnapshot === 'function') {
      await afterOriginSnapshot({ attempt, originCommit, sourcePath: sourceReal });
    }

    // Step 5: Execute `merge-tree` inside a disposable `tempObjDir` (ZERO writes to Store on reject!).
    const tempObjDir = join(tmpdir(), `tb-merge-${process.pid}-${randomBytes(8).toString('hex')}`);
    let mergedTreeSha = null;
    let deltaOM = null;
    let patchBuffer;
    try {
      await mkdir(join(tempObjDir, 'info'), { recursive: true });
      await writeFile(
        join(tempObjDir, 'info', 'alternates'),
        Buffer.from(formatAlternatesLine(join(storePath, 'objects')), 'utf8'),
      );
      const mergeEnv = { GIT_OBJECT_DIRECTORY: tempObjDir };

      const mergeRes = await runGitRaw(
        [
          '--git-dir', storePath,
          '-c', 'core.quotepath=false',
          'merge-tree', '--write-tree', '--name-only', '-z',
          `--merge-base=${baseCommit}`,
          originCommit,
          candidateCommit,
        ],
        { env: mergeEnv, signal },
      );

      if (mergeRes.code === 1) {
        const parsed = parseMergeTreeZ(mergeRes.stdout);
        // Keep O alive under conflict ref; remove temp promote/o ref; discard tempObjDir in finally.
        await writeStoreRef(storePath, refConflict, originCommit, { signal });
        await deleteStoreRef(storePath, refO, { signal });
        const conflictPromo = {
          taskId,
          state: 'conflict',
          applied: false,
          mode: 'isolated',
          reason: 'conflict',
          base: baseCommit,
          T: candidateCommit,
          resumable: true,
          conflictO: originCommit,
          changedFiles: [],
          conflictingPaths: parsed.conflictingPaths.slice(0, MAX_REPORTED_PATHS),
          sourceChangedSinceSnapshot,
          sourceHeadMoved,
          alreadyPresent: false,
          rolledBack: false,
          at: Date.now(),
        };
        await onTransactionState?.(structuredClone(conflictPromo));
        throw new PlacementError(
          PLACEMENT_CODES.promotionConflict,
          'three-way merge conflict while promoting isolated changes; source repository left untouched',
          {
            resumable: true,
            promotion: publicPromotionResult(conflictPromo),
            conflictingPaths: conflictPromo.conflictingPaths,
            conflictO: originCommit,
          },
        );
      }

      if (mergeRes.code !== 0) {
        await deleteStoreRef(storePath, refO, { signal });
        const failedPromo = {
          state: 'failed',
          applied: false,
          mode: 'isolated',
          reason: 'apply-failed',
          changedFiles: [],
          conflictingPaths: [],
          sourceChangedSinceSnapshot,
          sourceHeadMoved,
          alreadyPresent: false,
          rolledBack: false,
        };
        throw new PlacementError(
          PLACEMENT_CODES.promotionFailed,
          'git merge-tree failed unexpectedly during promotion',
          {
            promotion: publicPromotionResult(failedPromo),
            exitCode: mergeRes.code,
            stderr: mergeRes.stderr.trim().slice(0, 300),
          },
        );
      }

      const parsed = parseMergeTreeZ(mergeRes.stdout);
      if (!parsed.tree) {
        await deleteStoreRef(storePath, refO, { signal });
        throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'git merge-tree returned no merged tree object', {});
      }
      mergedTreeSha = parsed.tree;

      // Step 6: Post-merge final audit of actual landing delta `O..M` STILL inside tempObjDir (E24, E30).
      deltaOM = await inspectTreeDelta(storePath, originCommit, mergedTreeSha, {
        env: mergeEnv,
        signal,
        carrySet,
      });

      if (deltaOM.entries.length === 0) {
        await deleteStoreRef(storePath, refO, { signal });
        const presentTx = {
          taskId,
          state: 'applied',
          intent: 'accepted',
          applied: true,
          mode: 'isolated',
          reason: null,
          base: baseCommit,
          O: originCommit,
          M: mergedTreeSha,
          T: candidateCommit,
          changedFiles: [],
          conflictingPaths: [],
          sourceChangedSinceSnapshot,
          sourceHeadMoved,
          alreadyPresent: true,
          rolledBack: false,
          appliedAt: Date.now(),
        };
        await persistTx(presentTx);
        return {
          promotion: publicPromotionResult(presentTx),
          finalizeCleanup: buildCleanupFn(storePath, backupDir, taskId),
        };
      }

      if (deltaOM.sensitivePaths.length > 0) {
        await deleteStoreRef(storePath, refO, { signal });
        throw new PlacementError(
          PLACEMENT_CODES.promotionSensitive,
          'merged result would write to sensitive paths and was blocked before touching the store or source',
          { sensitivePaths: deltaOM.sensitivePaths.slice(0, MAX_REPORTED_PATHS), reason: 'sensitive' },
        );
      }

      if (deltaOM.unsupportedPaths.length > 0) {
        await deleteStoreRef(storePath, refO, { signal });
        throw new PlacementError(
          PLACEMENT_CODES.promotionUnsupported,
          'merged result contains gitlinks, symlinks, or Git LFS pointers and was blocked',
          { unsupportedPaths: deltaOM.unsupportedPaths.slice(0, MAX_REPORTED_PATHS), reason: 'unsupported' },
        );
      }

      try {
        patchBuffer = await buildVerifiedPatch(storePath, originCommit, mergedTreeSha, tempObjDir, signal);
      } catch (error) {
        await deleteStoreRef(storePath, refO, { signal });
        throw error;
      }
      // All O..M checks passed: migrate verified objects into permanent Store & pin M with temp ref.
      await migrateLooseObjectsToStore(tempObjDir, storePath);
      await writeStoreRef(storePath, refM, mergedTreeSha, { signal });
    } finally {
      await rm(tempObjDir, { recursive: true, force: true }).catch(() => {});
    }

    // Optional Spec §7.6: reverify merged tree `M` in a slot when source drifted since snapshot.
    if (input.reverifyOnSourceDrift === true
      && sourceChangedSinceSnapshot
      && typeof input.reverifyMergedTree === 'function') {
      const reverify = await input.reverifyMergedTree({
        // Authorization failures must release transient references too.
        mergedTree: mergedTreeSha,
        baseCommit,
        originCommit,
        candidateCommit,
        storePath,
        repoDir,
        sourcePath: sourceReal,
        carryPaths,
        signal,
      }).catch(async (error) => {
        await deleteStoreRef(storePath, refO);
        await deleteStoreRef(storePath, refM);
        throw error;
      });
      if (!reverify || reverify.passed !== true) {
        await deleteStoreRef(storePath, refO, { signal });
        await deleteStoreRef(storePath, refM, { signal });
        const failedReverifyPromo = {
          taskId,
          state: 'failed',
          applied: false,
          mode: 'isolated',
          reason: 'reverify-failed',
          base: baseCommit,
          O: originCommit,
          M: mergedTreeSha,
          T: candidateCommit,
          changedFiles: [],
          conflictingPaths: [],
          sourceChangedSinceSnapshot,
          sourceHeadMoved,
          alreadyPresent: false,
          rolledBack: false,
          at: Date.now(),
        };
        await onTransactionState?.(structuredClone(failedReverifyPromo));
        throw new PlacementError(
          PLACEMENT_CODES.promotionReverifyFailed,
          reverify?.message ?? 'post-merge verification failed after source repository drift; source left untouched',
          {
            promotion: publicPromotionResult(failedReverifyPromo),
            verification: reverify?.verification ?? null,
            reason: 'reverify-failed',
          },
        );
      }
    }

    // Step 7: Check deterministic collisions and pre-apply drift for the verified O..M patch.
    const paths = deltaOM.changedPaths;
    const deletedSet = new Set(deltaOM.deletedPaths);

    // 7a. Deterministic collision pre-check (ignored file / empty dir colliding with added path, E35).
    const collisions = await detectWorkingTreeCollisions(sourceReal, deltaOM.addedPaths, deletedSet);
    if (collisions.length > 0) {
      await deleteStoreRef(storePath, refO, { signal });
      await deleteStoreRef(storePath, refM, { signal });
      const collisionPromo = {
        state: 'conflict',
        applied: false,
        mode: 'isolated',
        reason: 'conflict',
        changedFiles: [],
        conflictingPaths: collisions.slice(0, MAX_REPORTED_PATHS),
        sourceChangedSinceSnapshot,
        sourceHeadMoved,
        alreadyPresent: false,
        rolledBack: false,
      };
      collisionPromo.resumable = false;
      await deleteStoreRef(storePath, refConflict, { signal });
      await onTransactionState?.(structuredClone(collisionPromo));
      throw new PlacementError(
        PLACEMENT_CODES.promotionConflict,
        'target path already exists in source working directory (e.g. ignored file or empty directory)',
        {
          resumable: false,
          promotion: publicPromotionResult(collisionPromo),
          conflictingPaths: collisionPromo.conflictingPaths,
          cause: 'existing-untracked-or-ignored-path',
        },
      );
    }

    // 7b. Pre-apply drift recheck (catches concurrent user edits including outside patch context, E25).
    const currentGitConfig = await readWorkingTreeGitConfig(sourceReal, { signal });
    const drift = await verifySourceMatchesOrigin(sourceReal, storePath, originCommit, paths, currentGitConfig, { signal });
    if (drift.drifted) {
      await deleteStoreRef(storePath, refO, { signal });
      await deleteStoreRef(storePath, refM, { signal });
      if (attempt === 0) continue; // Auto-retry once from Step 4 (D4).
      throw new PlacementError(
        PLACEMENT_CODES.promotionRetry,
        'source repository changed concurrently while promoting; please retry acceptance',
        { reason: 'source-changed-during-promote', driftedPaths: drift.driftedPaths.slice(0, MAX_REPORTED_PATHS) },
      );
    }

    // 7c. `git -C S apply --check` (distinguish deterministic failure vs real concurrent edit, E35).
    const checkRes = await runGitRaw(['-C', sourceReal, ...APPLY_PATCH_ARGS, '--check'], { stdin: patchBuffer, signal });
    if (checkRes.code !== 0) {
      const retrySnap = await snapshotWorkingTree(sourceReal, storePath, {
        kind: 'origin',
        id: `${taskId}-recheck`,
        carryPaths,
        limits: input.limits,
        signal,
      });
      const retryTreeSha = await resolveTreeSha(storePath, retrySnap.commit, { signal });
      await deleteStoreRef(storePath, refO, { signal });
      await deleteStoreRef(storePath, refM, { signal });
      if (retryTreeSha === originTreeSha) {
        // O did not change -> deterministic landing conflict, NOT concurrent drift!
        const detPromo = {
          state: 'conflict',
          applied: false,
          mode: 'isolated',
          reason: 'conflict',
          changedFiles: [],
          conflictingPaths: paths.slice(0, MAX_REPORTED_PATHS),
          sourceChangedSinceSnapshot,
          sourceHeadMoved,
          alreadyPresent: false,
          rolledBack: false,
        };
        detPromo.resumable = false;
        await deleteStoreRef(storePath, refConflict, { signal });
        await onTransactionState?.(structuredClone(detPromo));
        throw new PlacementError(
          PLACEMENT_CODES.promotionConflict,
          'patch cannot be applied cleanly to source working tree',
          {
            resumable: false,
            promotion: publicPromotionResult(detPromo),
            conflictingPaths: detPromo.conflictingPaths,
            stderr: checkRes.stderr.trim().slice(0, 300),
          },
        );
      }
      if (attempt === 0) continue; // Real concurrent edit -> auto-retry once from Step 4.
      throw new PlacementError(
        PLACEMENT_CODES.promotionRetry,
        'source repository changed concurrently while promoting; please retry acceptance',
        { reason: 'source-changed-during-promote' },
      );
    }

    // 7d. Backup target paths & project full-attribute-chain post-apply disk fingerprints.
    const backup = await backupSourcePaths(sourceReal, backupDir, paths, currentGitConfig.useFileMode);
    const { preDiskDigests } = backup;
    if (paths.some((path) => !fingerprintsEqual(preDiskDigests[path], drift.fingerprints[path], currentGitConfig.useFileMode))) {
      await buildCleanupFn(storePath, backupDir, taskId)();
      if (attempt === 0) continue;
      throw new PlacementError(PLACEMENT_CODES.promotionRetry, 'source changed during backup', {});
    }
    const expectedPostDiskDigests = await computeExpectedPostDiskDigests(
      sourceReal,
      paths,
      patchBuffer,
      backup,
      currentGitConfig,
      { signal },
    );

    // Step 8: Atomically persist transaction log (`state: 'applying', intent: 'accepted'`).
    const applyingTx = {
      taskId,
      state: 'applying',
      intent: 'accepted',
      applied: false,
      mode: 'isolated',
      reason: null,
      base: baseCommit,
      O: originCommit,
      M: mergedTreeSha,
      T: candidateCommit,
      paths,
      changedFiles: paths.slice(0, MAX_REPORTED_PATHS),
      conflictingPaths: [],
      preDiskDigests,
      expectedPostDiskDigests,
      sourceChangedSinceSnapshot,
      sourceHeadMoved,
      alreadyPresent: false,
      rolledBack: false,
      at: Date.now(),
      appliedAt: null,
    };
    await persistTx(applyingTx);

    if (typeof beforeApply === 'function') {
      await beforeApply(structuredClone(applyingTx));
    }

    // The backup and projection can take much longer than the actual apply.
    // A late save invalidates the transaction before it can touch the source.
    const lateDrift = await changedDiskPaths(sourceReal, paths, preDiskDigests, currentGitConfig.useFileMode);
    if (lateDrift.length) {
      await persistTx({ ...applyingTx, state: 'pending', reason: 'source-changed-during-promote' });
      await buildCleanupFn(storePath, backupDir, taskId)();
      if (attempt === 0) continue;
      throw new PlacementError(PLACEMENT_CODES.promotionRetry, 'source changed before apply', { driftedPaths: lateDrift });
    }

    // Step 9: Apply patch strictly to working tree (NO `--index`, never touches `S/.git`).
    let applyFailed = false;
    let applyStderr = '';
    try {
      if (typeof applyPatch === 'function') {
        await applyPatch({ sourcePath: sourceReal, patchBuffer, tx: structuredClone(applyingTx), signal });
      } else {
        const applyRes = await runGitRaw(['-C', sourceReal, ...APPLY_PATCH_ARGS], { stdin: patchBuffer, signal });
        if (applyRes.code !== 0) {
          applyFailed = true;
          applyStderr = applyRes.stderr.trim().slice(0, 300);
        }
      }
    } catch (error) {
      applyFailed = true;
      applyStderr = String(error?.message ?? error).slice(0, 300);
    }

    if (applyFailed) {
      const rb = await safeRollbackFromBackup(sourceReal, backupDir, applyingTx, currentGitConfig.useFileMode);
      if (rb.rollbackIncomplete) {
        const attentionTx = {
          ...applyingTx,
          state: 'needs-attention',
          intent: 'accepted',
          reason: 'needs-attention',
          rolledBack: false,
          rollbackIncomplete: true,
          preservedUserPaths: rb.preservedUserPaths,
        };
        await persistTx(attentionTx);
        const pub = publicPromotionResult(attentionTx, { applied: false, reason: 'needs-attention' });
        throw new PlacementError(
          PLACEMENT_CODES.promotionFailed,
          'promotion apply failed and rollback preserved concurrently modified user files',
          {
            promotion: pub,
            rolledBack: false,
            rollbackIncomplete: true,
            preservedUserPaths: rb.preservedUserPaths,
            stderr: applyStderr,
          },
        );
      }

      // Clean rollback succeeded: remove backup & temp refs and clear tx.
      await buildCleanupFn(storePath, backupDir, taskId)();
      const failedPromo = {
        ...applyingTx,
        state: 'failed',
        applied: false,
        reason: 'apply-failed',
        rolledBack: true,
        rollbackIncomplete: false,
      };
      await onTransactionState?.(structuredClone(failedPromo));
      throw new PlacementError(
        PLACEMENT_CODES.promotionFailed,
        'git apply failed during promotion; source working tree rolled back cleanly',
        {
          promotion: publicPromotionResult(failedPromo),
          rolledBack: true,
          stderr: applyStderr,
        },
      );
    }

    // Git exit status alone cannot attest to the actual working-tree bytes.
    const mismatched = await changedDiskPaths(sourceReal, paths, expectedPostDiskDigests, currentGitConfig.useFileMode);
    if (mismatched.length > 0) {
      const tx = { ...applyingTx, state: 'needs-attention', reason: 'needs-attention', preservedUserPaths: mismatched };
      await persistTx(tx);
      throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'post-apply fingerprints differ from the verified patch', {
        promotion: publicPromotionResult(tx), preservedUserPaths: mismatched,
      });
    }

    // Step 10: Mark applied atomically (`tx.json` + task/history mirror).
    const appliedTx = {
      ...applyingTx,
      state: 'applied',
      intent: 'accepted',
      applied: true,
      reason: null,
      rolledBack: false,
      appliedAt: Date.now(),
    };
    await persistTx(appliedTx);

    return {
      promotion: publicPromotionResult(appliedTx),
      finalizeCleanup: buildCleanupFn(storePath, backupDir, taskId),
    };
  }

  throw new PlacementError(
    PLACEMENT_CODES.promotionRetry,
    'source repository changed concurrently while promoting; please retry acceptance',
    { reason: 'source-changed-during-promote' },
  );
}
