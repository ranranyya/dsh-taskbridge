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
import { readFileSync } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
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
export function readPromotionTxSync(repoDir, taskId) {
  if (typeof repoDir !== 'string' || repoDir.trim() === '' || typeof taskId !== 'string' || taskId.trim() === '') {
    return null;
  }
  try {
    const raw = readFileSync(join(promotionBackupDir(repoDir, taskId), TX_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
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
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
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
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (useFileMode) {
      const mode = (info.mode & 0o111) !== 0 ? '100755' : '100644';
      return { type: 'file', mode, sha256 };
    }
    return { type: 'file', sha256 };
  }
  return { type: 'other' };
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
 * @returns {Promise<{ drifted: boolean, driftedPaths: string[] }>}
 */
async function verifySourceMatchesOrigin(sourceReal, storePath, originCommit, paths, gitConfig, options = {}) {
  const oEntries = await readCommitTreeMap(storePath, originCommit, { signal: options.signal });
  await syncStoreInfoAttributes(sourceReal, storePath);
  const trackedPaths = paths.filter((p) => oEntries.has(p));
  const attrMap = await queryLineEndingAttributes(sourceReal, trackedPaths, { signal: options.signal });

  const driftedPaths = [];
  for (const relPath of paths) {
    const oEntry = oEntries.get(relPath);
    const safety = await inspectPathSafely(sourceReal, relPath);
    if (!oEntry) {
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
  return { drifted: driftedPaths.length > 0, driftedPaths };
}

/**
 * Compute expected post-apply disk fingerprints in a disposable sandbox that mirrors
 * the source repository's FULL attribute chain: all ancestor `.gitattributes`,
 * `<gitCommonDir>/info/attributes`, `core.attributesFile`, `core.autocrlf`, `core.eol`,
 * and `core.filemode` (Spec §7.4 step 7, E25, E29, E35).
 * @param {string} sourceReal - canonical source repo root.
 * @param {string[]} paths - target paths in `O..M`.
 * @param {Buffer} patchBuffer - binary patch `O..M`.
 * @param {Record<string, object>} preDiskDigests - pre-apply disk fingerprints.
 * @param {object} gitConfig - `{ autocrlf, eol, useFileMode, attributesFile }`.
 * @param {object} [options] - `{ signal }`.
 * @returns {Promise<Record<string, object>>}
 */
async function computeExpectedPostDiskDigests(sourceReal, paths, patchBuffer, preDiskDigests, gitConfig, options = {}) {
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
      const pre = preDiskDigests[relPath];
      if (!pre || pre.type === 'absent') continue;
      if (pre.type === 'file') {
        const srcAbs = join(sourceReal, ...relPath.split('/'));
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
      'apply',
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
    const expected = {};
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
 * @returns {Promise<{ preDiskDigests: Record<string, object>, manifest: Record<string, object> }>}
 */
async function backupSourcePaths(sourceReal, backupDir, paths, useFileMode) {
  const filesDir = join(backupDir, 'files');
  await mkdir(filesDir, { recursive: true });
  const preDiskDigests = {};
  const manifest = {};

  for (let i = 0; i < paths.length; i += 1) {
    const relPath = paths[i];
    const fp = await measureDiskFingerprint(sourceReal, relPath, useFileMode);
    preDiskDigests[relPath] = fp;
    if (fp.type === 'file') {
      const backupName = `${i}.bin`;
      const srcAbs = join(sourceReal, ...relPath.split('/'));
      await copyFile(srcAbs, join(filesDir, backupName));
      manifest[relPath] = { existed: true, type: 'file', mode: fp.mode ?? null, backupFile: backupName };
    } else if (fp.type === 'absent') {
      manifest[relPath] = { existed: false, type: 'absent', backupFile: null };
    } else {
      manifest[relPath] = { existed: true, type: fp.type, backupFile: null };
    }
  }

  await writeFileAtomic(join(backupDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  return { preDiskDigests, manifest };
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
      const entries = await readdir(cur);
      if (entries.length > 0) break;
      await rm(cur, { recursive: false });
      cur = dirname(cur);
    } catch {
      break;
    }
  }
}

/**
 * Restore a single path from backup back to its `preDiskDigests` state.
 * @param {string} sourceReal - canonical source repo root.
 * @param {string} backupDir - `<repoDir>/promote-backup/<taskId>`.
 * @param {object} manifest - backup manifest map.
 * @param {string} relPath - repo-relative path.
 * @param {boolean} useFileMode - POSIX mode flag.
 * @returns {Promise<boolean>} true if restored, false if backup was unavailable.
 */
async function restoreSinglePathFromBackup(sourceReal, backupDir, manifest, relPath, useFileMode) {
  const entry = manifest?.[relPath];
  const targetAbs = join(sourceReal, ...relPath.split('/'));
  if (!entry) return false;
  if (!entry.existed) {
    await rm(targetAbs, { recursive: true, force: true });
    await pruneEmptyParents(sourceReal, relPath);
    return true;
  }
  if (entry.type === 'file' && entry.backupFile) {
    const srcBackup = join(backupDir, 'files', entry.backupFile);
    try {
      await stat(srcBackup);
    } catch {
      return false;
    }
    await mkdir(dirname(targetAbs), { recursive: true });
    await copyFile(srcBackup, targetAbs);
    if (useFileMode && entry.mode) {
      await chmod(targetAbs, entry.mode === '100755' ? 0o755 : 0o644).catch(() => {});
    }
    return true;
  }
  return false;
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
    const cur = await measureDiskFingerprint(sourceReal, relPath, useFileMode);

    if (fingerprintsEqual(cur, pre, useFileMode)) {
      continue;
    }
    if (fingerprintsEqual(cur, post, useFileMode)) {
      const ok = await restoreSinglePathFromBackup(sourceReal, backupDir, manifest, relPath, useFileMode);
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
 *   onTransactionState?, beforeApply?, applyPatch?, afterOriginSnapshot?,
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

  const persistTx = async (tx) => {
    await writeFileAtomic(txPath, `${JSON.stringify(tx, null, 2)}\n`);
    await onTransactionState?.(structuredClone(tx));
  };

  const gitConfig = await readWorkingTreeGitConfig(sourceReal, { signal });
  const carryPaths = (input.carryPaths ?? []).map(normalizeRepoPath).filter(Boolean);
  const carrySet = new Set(carryPaths);

  // ---- Step 0: Transaction recovery & idempotent replay --------------------
  const existingTx = (await readPromotionTx(repoDir, taskId)) ?? placement?.promotion ?? null;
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
      const cur = await measureDiskFingerprint(sourceReal, relPath, gitConfig.useFileMode);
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
      const manifest = await readFile(join(backupDir, MANIFEST_FILE), 'utf8')
        .then((raw) => JSON.parse(raw))
        .catch(() => null);
      const unrecoverable = [];
      for (const relPath of postOnly) {
        const ok = await restoreSinglePathFromBackup(sourceReal, backupDir, manifest, relPath, gitConfig.useFileMode);
        if (!ok) unrecoverable.push(relPath);
      }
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
          'crash recovery could not restore partial apply because backup files are missing',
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
    await onTransactionState?.(structuredClone(emptyTx));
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
        await onTransactionState?.(structuredClone(presentTx));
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
        mergedTree: mergedTreeSha,
        baseCommit,
        originCommit,
        candidateCommit,
        storePath,
        repoDir,
        sourcePath: sourceReal,
        carryPaths,
        signal,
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

    // Step 7: Build binary patch O..M, check deterministic collisions, verify pre-apply drift, apply --check.
    const patchRes = await runGitRaw(
      ['--git-dir', storePath, '-c', 'core.quotepath=false', 'diff', '--binary', '--full-index', originCommit, mergedTreeSha],
      { binary: true, signal },
    );
    if (patchRes.code !== 0) {
      await deleteStoreRef(storePath, refO, { signal });
      await deleteStoreRef(storePath, refM, { signal });
      throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'failed to generate O..M binary patch', {
        exitCode: patchRes.code,
        stderr: patchRes.stderr.trim().slice(0, 300),
      });
    }
    const patchBuffer = Buffer.isBuffer(patchRes.stdout) ? patchRes.stdout : Buffer.from(String(patchRes.stdout), 'utf8');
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
      throw new PlacementError(
        PLACEMENT_CODES.promotionConflict,
        'target path already exists in source working directory (e.g. ignored file or empty directory)',
        {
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
    const checkRes = await runGitRaw(['-C', sourceReal, 'apply', '--check'], { stdin: patchBuffer, signal });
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
        throw new PlacementError(
          PLACEMENT_CODES.promotionConflict,
          'patch cannot be applied cleanly to source working tree',
          {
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
    const { preDiskDigests } = await backupSourcePaths(sourceReal, backupDir, paths, currentGitConfig.useFileMode);
    const expectedPostDiskDigests = await computeExpectedPostDiskDigests(
      sourceReal,
      paths,
      patchBuffer,
      preDiskDigests,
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

    // Step 9: Apply patch strictly to working tree (NO `--index`, never touches `S/.git`).
    let applyFailed = false;
    let applyStderr = '';
    try {
      if (typeof applyPatch === 'function') {
        await applyPatch({ sourcePath: sourceReal, patchBuffer, tx: structuredClone(applyingTx), signal });
      } else {
        const applyRes = await runGitRaw(['-C', sourceReal, 'apply'], { stdin: patchBuffer, signal });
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
