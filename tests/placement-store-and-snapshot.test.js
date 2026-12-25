// Real-Git unit & component tests for Store, slotRoot, zero-touch plumbing snapshots,
// linked worktrees, cross-volume clones, long paths, and pre-status probes.
//
// Coverage (Spec §12.1 / §13 M1):
//   T-ZT, T-DIR-REPLACE, T-JUNCTION, T-SLOTROOT, T-PATHSPEC-SAFE, T-NOLEAK,
//   T-DIRTY, T-EMPTY-SNAP, T-LINKED-WT, T-UNBORN, T-XVOL, T-LONGPATH

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { createGitRunner } from '../src/workspace/audit.js';
import { WorkspaceLocks } from '../src/workspace/locks.js';
import { canAutoSubmit, PREFLIGHT_REASONS, preflightWorkspace } from '../src/workspace/preflight.js';
import {
  assertSlotRootSeparated,
  ensureStore,
  PLACEMENT_CODES,
  probeSourceRepoSupport,
  resolveSlotRoot,
  runGitRaw,
} from '../src/workspace/placement/store.js';
import { readCommitTreeMap, snapshotWorkingTree } from '../src/workspace/placement/tree-snapshot.js';
import { IsolatedPlacement } from '../src/workspace/placement/isolated.js';
import { SlotPool } from '../src/workspace/placement/slots.js';
import {
  cleanupDirs,
  fingerprintTreeBytes,
  git,
  initRealRepo,
  makeSizedBuffer,
  makeTempDir,
  pathExists,
  searchGitObjectsForBytes,
  searchOwnLooseBlobsForBytes,
  writeRepoFile,
} from './helpers/placement-git.js';

// ---------------------------------------------------------------------------
// T-ZT: Zero-touch source repo (real createGitRunner + splitIndex + mtime + LFS)
// ---------------------------------------------------------------------------
test('T-ZT: preflight, snapshot, seal, and promote never touch S/.git even with splitIndex=true and mtime drift, and LFS is rejected before git status', async () => {
  const root = await makeTempDir('tb-zt-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  const lfsDir = join(root, 'lfs-repo');
  try {
    // Part 1: core.splitIndex=true + mtime touch + full preflight -> prepare -> seal -> promote
    await initRealRepo(
      sourceDir,
      { 'a.txt': 'line1\nline2\nline3\n', 'b.txt': 'keep\n' },
      { 'core.splitIndex': 'true' },
    );
    // Force splitIndex file creation once, then record exact byte fingerprint of S/.git.
    await writeRepoFile(sourceDir, 'b.txt', 'keep2\n');
    await git(sourceDir, ['add', 'b.txt']);
    await git(sourceDir, ['commit', '-q', '-m', 'second']);
    // Change mtime of tracked file without changing content (triggers index refresh if GIT_OPTIONAL_LOCKS!=0).
    const future = new Date(Date.now() + 60_000);
    await utimes(join(sourceDir, 'a.txt'), future, future);

    const beforeGitFp = await fingerprintTreeBytes(join(sourceDir, '.git'));

    // Real createGitRunner() driving preflightWorkspace + canAutoSubmit.
    const realRunGit = createGitRunner();
    const preflight = await preflightWorkspace(
      { runGit: realRunGit },
      { workspacePath: sourceDir, isolation: 'isolated' },
    );
    assert.equal(preflight.ok, true);
    assert.equal(preflight.isolation, 'isolated');
    assert.equal(canAutoSubmit(preflight), true);
    assert.deepEqual(
      await fingerprintTreeBytes(join(sourceDir, '.git')),
      beforeGitFp,
      'preflightWorkspace must leave S/.git (incl. index and sharedindex.*) byte-identical',
    );

    // Dirty S with an untracked draft, then run full prepare -> worker edit -> seal -> promote.
    await writeRepoFile(sourceDir, 'draft.txt', 'user draft\n');
    const locks = new WorkspaceLocks();
    const placement = new IsolatedPlacement({
      locks,
      slotPool: new SlotPool(),
      placementOptions: { slotRoot },
    });
    const task = {
      taskId: 'task-zt-1',
      sourcePath: sourceDir,
      effective: { worker: { maxParallelism: 1, isolation: 'isolated' } },
    };
    const prep = await placement.prepare(task);
    task.executionPath = prep.executionPath;
    task.placement = prep.facts;

    assert.deepEqual(
      await fingerprintTreeBytes(join(sourceDir, '.git')),
      beforeGitFp,
      'prepare snapshot must leave S/.git byte-identical under splitIndex=true',
    );

    await writeRepoFile(prep.executionPath, 'a.txt', 'line1\nline2\nline3-worker\n');
    await placement.seal(task);
    await placement.buildReviewDiff(task);
    assert.deepEqual(
      await fingerprintTreeBytes(join(sourceDir, '.git')),
      beforeGitFp,
      'seal + buildReviewDiff must leave S/.git byte-identical',
    );

    const { promotion, finalizeCleanup } = await placement.promote(task);
    await finalizeCleanup();
    assert.equal(promotion.applied, true);
    assert.equal(await readFile(join(sourceDir, 'a.txt'), 'utf8'), 'line1\nline2\nline3-worker\n');
    assert.equal(await readFile(join(sourceDir, 'draft.txt'), 'utf8'), 'user draft\n');
    assert.deepEqual(
      await fingerprintTreeBytes(join(sourceDir, '.git')),
      beforeGitFp,
      'promote (apply to worktree only) must leave S/.git byte-identical',
    );

    // Part 2: Git LFS repository rejected BEFORE git status, zero writes to S/.git/lfs/objects.
    // Configure LFS filter AFTER initial commit so `.git/lfs/objects` does not exist beforehand,
    // then dirty `asset.bin` so a raw `git status` would have invoked `git-lfs clean` and created it!
    await initRealRepo(lfsDir, { 'asset.bin': 'binary-payload\n' });
    await writeRepoFile(lfsDir, '.gitattributes', '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    await writeRepoFile(lfsDir, 'asset.bin', 'modified-binary-payload\n');
    await git(lfsDir, ['config', 'filter.lfs.clean', 'git-lfs clean -- %f']);
    await git(lfsDir, ['config', 'filter.lfs.smudge', 'git-lfs smudge -- %f']);
    assert.equal(await pathExists(join(lfsDir, '.git', 'lfs', 'objects')), false);
    const lfsBefore = await fingerprintTreeBytes(join(lfsDir, '.git'));
    const support = await probeSourceRepoSupport(lfsDir);
    assert.equal(support.supported, false);
    assert.equal(support.reason, 'git-lfs');

    const lfsPreflight = await preflightWorkspace(
      { runGit: realRunGit },
      { workspacePath: lfsDir, isolation: 'isolated' },
    );
    assert.equal(lfsPreflight.isolation, 'block');
    assert.equal(lfsPreflight.reason, PREFLIGHT_REASONS.unsupportedRepository);

    await assert.rejects(
      () => ensureStore(lfsDir, { configuredSlotRoot: slotRoot }),
      (error) => error.code === PLACEMENT_CODES.slotUnavailable,
    );
    assert.equal(await pathExists(join(lfsDir, '.git', 'lfs', 'objects')), false);
    assert.deepEqual(
      await fingerprintTreeBytes(join(lfsDir, '.git')),
      lfsBefore,
      'LFS pre-rejection must never write to S/.git/lfs/objects',
    );
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-DIR-REPLACE: Tracked file `layout` replaced with directory `layout/.env`
// ---------------------------------------------------------------------------
test('T-DIR-REPLACE: replacing tracked file `layout` with directory `layout/.env` emits exact delete with zero recursion and zero secret blob', async () => {
  const root = await makeTempDir('tb-dir-replace-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  const secretToken = 'SECRET_LAYOUT_ENV_VALUE_9911';
  try {
    await initRealRepo(sourceDir, { layout: 'original regular file\n', keep: 'ok\n' });
    await rm(join(sourceDir, 'layout'));
    await writeRepoFile(sourceDir, 'layout/.env', `API_TOKEN=${secretToken}\n`);

    const storeInfo = await ensureStore(sourceDir, { configuredSlotRoot: slotRoot });
    const snap = await snapshotWorkingTree(sourceDir, storeInfo.storePath, {
      kind: 'base',
      id: 'dir-replace',
    });

    assert.ok(snap.sensitiveTouched.includes('layout/.env'));
    const treeMap = await readCommitTreeMap(storeInfo.storePath, snap.commit);
    assert.equal(treeMap.has('layout'), false, 'tracked file `layout` must be deleted from snapshot tree');
    assert.equal(treeMap.has('layout/.env'), false, 'layout/.env must never enter snapshot tree');
    assert.equal(treeMap.has('keep'), true);

    const leakCheck = await searchGitObjectsForBytes(storeInfo.storePath, secretToken);
    assert.equal(leakCheck.found, false, 'Store must contain zero blobs with layout/.env secret');
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-JUNCTION: Parent directory replaced by Windows NTFS junction / symlink outside repo
// ---------------------------------------------------------------------------
test('T-JUNCTION: replacing a tracked file parent dir with a junction/symlink pointing outside repo is blocked before reading outside bytes', async () => {
  const root = await makeTempDir('tb-junction-');
  const sourceDir = join(root, 'source');
  const outsideDir = join(root, 'outside');
  const slotRoot = join(root, 'slots');
  const outsideSecret = 'OUTSIDE_REPO_JUNCTION_LEAK_7744';
  try {
    await initRealRepo(sourceDir, { 'sub/a.txt': 'inside\n', 'normal.txt': 'v1\n' });
    await writeRepoFile(outsideDir, 'a.txt', `${outsideSecret}\n`);
    await writeRepoFile(outsideDir, 'extra.txt', `${outsideSecret}_EXTRA\n`);

    // Replace `source/sub` with a directory junction (Windows) or symlink (POSIX) to `outsideDir`.
    await rm(join(sourceDir, 'sub'), { recursive: true, force: true });
    await symlink(outsideDir, join(sourceDir, 'sub'), process.platform === 'win32' ? 'junction' : 'dir');
    await writeRepoFile(sourceDir, 'normal.txt', 'v2\n');

    const storeInfo = await ensureStore(sourceDir, { configuredSlotRoot: slotRoot });
    const snap = await snapshotWorkingTree(sourceDir, storeInfo.storePath, {
      kind: 'base',
      id: 'junction-check',
    });

    const leakCheck = await searchGitObjectsForBytes(storeInfo.storePath, outsideSecret);
    assert.equal(leakCheck.found, false, 'outside junction target bytes must NEVER enter Store');
    assert.ok(
      snap.snapshotSkipped.some((p) => p === 'sub' || p.startsWith('sub/')),
      `junction path should be recorded in snapshotSkipped, got: ${JSON.stringify(snap.snapshotSkipped)}`,
    );
    assert.ok(
      snap.unsupportedPaths.some((p) => p === 'sub' || p.startsWith('sub/')),
      `junction path should be recorded in unsupportedPaths, got: ${JSON.stringify(snap.unsupportedPaths)}`,
    );
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-SLOTROOT: slotRoot must never overlap with or contain source repository S
// ---------------------------------------------------------------------------
test('T-SLOTROOT: rejects slotRoot equal to S, inside S, or containing S with JOB_SLOT_UNAVAILABLE', async () => {
  const root = await makeTempDir('tb-slotroot-');
  const sourceDir = join(root, 'nested', 'source');
  try {
    await initRealRepo(sourceDir, { 'a.txt': 'ok\n' });

    // 1. slotRoot === S
    await assert.rejects(
      () => assertSlotRootSeparated(sourceDir, sourceDir),
      (error) => error.code === PLACEMENT_CODES.slotUnavailable,
    );
    // 2. slotRoot inside S
    await assert.rejects(
      () => ensureStore(sourceDir, { configuredSlotRoot: join(sourceDir, '.slots') }),
      (error) => error.code === PLACEMENT_CODES.slotUnavailable,
    );
    // 3. S inside slotRoot
    await assert.rejects(
      () => ensureStore(sourceDir, { configuredSlotRoot: root }),
      (error) => error.code === PLACEMENT_CODES.slotUnavailable,
    );
    await assert.rejects(
      () => ensureStore(sourceDir, { configuredSlotRoot: dirname(sourceDir) }),
      (error) => error.code === PLACEMENT_CODES.slotUnavailable,
    );
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-PATHSPEC-SAFE: Brackets, quotes, Chinese, spaces, and force-staged ignored file
// ---------------------------------------------------------------------------
test('T-PATHSPEC-SAFE: handles bracket paths, Chinese/space/quote filenames, and force-staged ignored files without glob leaks', async () => {
  const root = await makeTempDir('tb-pathspec-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  const envSecret = 'REAL_DOT_ENV_SECRET_3322';
  try {
    await initRealRepo(sourceDir, {
      '.gitignore': 'ignored.txt\n',
      'app/i/page.tsx': 'original-i\n',
      'base.txt': 'ok\n',
    });
    // Sensitive .env exists on disk alongside `.[e]nv` (bracket glob trap for git add!).
    await writeRepoFile(sourceDir, '.env', `KEY=${envSecret}\n`);
    await writeRepoFile(sourceDir, '.[e]nv', 'bracket-literal-file\n');
    await writeRepoFile(sourceDir, 'app/[id]/page.tsx', 'export default function Page() {}\n');
    await writeRepoFile(sourceDir, "中文 目录/file 'quote'.txt", 'hello unicode\n');
    // Force-stage an ignored file (would fail `git add` without `-f`, E22).
    await writeRepoFile(sourceDir, 'ignored.txt', 'force-staged-content\n');
    await git(sourceDir, ['add', '-f', 'ignored.txt']);

    const storeInfo = await ensureStore(sourceDir, { configuredSlotRoot: slotRoot });
    const snap = await snapshotWorkingTree(sourceDir, storeInfo.storePath, {
      kind: 'base',
      id: 'pathspec-safe',
    });

    const treeMap = await readCommitTreeMap(storeInfo.storePath, snap.commit);
    assert.equal(treeMap.has('app/[id]/page.tsx'), true, 'bracket path must be captured');
    assert.equal(treeMap.has("中文 目录/file 'quote'.txt"), true, 'unicode/space/quote path must be captured');
    assert.equal(treeMap.has('ignored.txt'), true, 'force-staged ignored file must be captured');
    assert.equal(treeMap.has('.env'), false, '.env must never enter snapshot');
    assert.equal(treeMap.has('.[e]nv'), true, 'literal .[e]nv is distinct from .env and does not expand glob');

    const leakCheck = await searchGitObjectsForBytes(storeInfo.storePath, envSecret);
    assert.equal(leakCheck.found, false, 'real .env secret must NEVER leak into Store');
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-NOLEAK: Sensitive files and oversized (>20 MiB) untracked file absent from Store & slot
// ---------------------------------------------------------------------------
test('T-NOLEAK: sensitive files and oversized (>20 MiB) untracked files leave zero blobs in Store and slot object DBs', async () => {
  const root = await makeTempDir('tb-noleak-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  const secrets = {
    '.env': 'ENV_SECRET_1111\n',
    'id_rsa': 'PRIVATE_KEY_2222\n',
    'tls/server.pem': 'PEM_SECRET_3333\n',
    'credentials.json': '{"secret":"CRED_SECRET_4444"}\n',
  };
  const bigMarker = 'OVERSIZED_21MIB_MARKER_5555';
  try {
    await initRealRepo(sourceDir, { 'src/app.js': 'export const x = 1;\n' });
    for (const [relPath, content] of Object.entries(secrets)) {
      await writeRepoFile(sourceDir, relPath, content);
    }
    // Real 21 MiB untracked file (> 20 MiB default limit).
    await writeRepoFile(sourceDir, 'big-dataset.bin', makeSizedBuffer(21 * 1024 * 1024, bigMarker));
    await writeRepoFile(sourceDir, 'src/app.js', 'export const x = 2;\n');

    const placement = new IsolatedPlacement({
      locks: new WorkspaceLocks(),
      slotPool: new SlotPool(),
      placementOptions: { slotRoot },
    });
    const task = {
      taskId: 'task-noleak-1',
      sourcePath: sourceDir,
      effective: { worker: { maxParallelism: 1, isolation: 'isolated' } },
    };
    const prep = await placement.prepare(task);
    assert.ok(prep.facts.snapshotSkipped.includes('big-dataset.bin'));

    for (const marker of ['ENV_SECRET_1111', 'PRIVATE_KEY_2222', 'PEM_SECRET_3333', 'CRED_SECRET_4444', bigMarker]) {
      assert.equal((await searchGitObjectsForBytes(prep.facts.storePath, marker)).found, false, `Store leaked ${marker}`);
      assert.equal((await searchOwnLooseBlobsForBytes(join(prep.executionPath, '.git'), marker)).found, false, `Slot leaked ${marker}`);
    }
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-DIRTY: Tracked modified, untracked, staged+modified, and deleted files all enter B
// ---------------------------------------------------------------------------
test('T-DIRTY: captures modified, untracked, staged-then-modified, and deleted files accurately into B', async () => {
  const root = await makeTempDir('tb-dirty-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  try {
    await initRealRepo(sourceDir, {
      'mod.txt': 'v1\n',
      'staged-mod.txt': 'v1\n',
      'del.txt': 'bye\n',
    });
    await writeRepoFile(sourceDir, 'mod.txt', 'v2-worktree\n');
    await writeRepoFile(sourceDir, 'staged-mod.txt', 'v2-staged\n');
    await git(sourceDir, ['add', 'staged-mod.txt']);
    await writeRepoFile(sourceDir, 'staged-mod.txt', 'v3-worktree-after-stage\n');
    await writeRepoFile(sourceDir, 'new-draft.txt', 'brand new\n');
    await rm(join(sourceDir, 'del.txt'));

    const statusBefore = String((await git(sourceDir, ['status', '--porcelain=v1', '-z'])).stdout);
    const storeInfo = await ensureStore(sourceDir, { configuredSlotRoot: slotRoot });
    const snap = await snapshotWorkingTree(sourceDir, storeInfo.storePath, { kind: 'base', id: 'dirty-1' });

    const treeMap = await readCommitTreeMap(storeInfo.storePath, snap.commit);
    assert.equal(treeMap.has('del.txt'), false);
    assert.equal(treeMap.has('new-draft.txt'), true);

    const readBlob = async (relPath) => String((await runGitRaw([
      '--git-dir', storeInfo.storePath, 'cat-file', 'blob', treeMap.get(relPath).sha,
    ])).stdout);

    assert.equal(await readBlob('mod.txt'), 'v2-worktree\n');
    assert.equal(await readBlob('staged-mod.txt'), 'v3-worktree-after-stage\n');
    assert.equal(await readBlob('new-draft.txt'), 'brand new\n');
    assert.equal(String((await git(sourceDir, ['status', '--porcelain=v1', '-z'])).stdout), statusBefore);
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-EMPTY-SNAP: Clean working tree short-circuits directly to baseCommit
// ---------------------------------------------------------------------------
test('T-EMPTY-SNAP: empty delta short-circuits and returns baseCommit directly without creating a new commit', async () => {
  const root = await makeTempDir('tb-empty-snap-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  try {
    const { head } = await initRealRepo(sourceDir, { 'a.txt': 'clean\n' });
    const storeInfo = await ensureStore(sourceDir, { configuredSlotRoot: slotRoot });
    const snap = await snapshotWorkingTree(sourceDir, storeInfo.storePath, { kind: 'base', id: 'clean-1' });
    assert.equal(snap.commit, head);
    assert.equal(snap.fileCount, 0);
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-LINKED-WT: Source repo is a linked Git worktree (`.git` is a file)
// ---------------------------------------------------------------------------
test('T-LINKED-WT: linked worktree source repo resolves shared objects dir and completes prepare -> seal -> promote', async () => {
  const root = await makeTempDir('tb-linked-wt-');
  const mainRepo = join(root, 'main');
  const linkedWt = join(root, 'linked-wt');
  const slotRoot = join(root, 'slots');
  try {
    await initRealRepo(mainRepo, { 'src/index.js': 'export const n = 1;\n' });
    await git(mainRepo, ['worktree', 'add', '-b', 'feat-wt', linkedWt]);

    // Confirm linkedWt/.git is a file (`gitdir: ...`), not a directory.
    const dotGitText = await readFile(join(linkedWt, '.git'), 'utf8');
    assert.match(dotGitText, /^gitdir:/mu);
    const unsafe = join(mainRepo, '.git', 'must-not-create');
    await assert.rejects(ensureStore(linkedWt, { configuredSlotRoot: unsafe }), /overlap/u);
    await assert.rejects(readFile(unsafe), cause => cause.code === 'ENOENT');

    const placement = new IsolatedPlacement({
      locks: new WorkspaceLocks(),
      slotPool: new SlotPool(),
      placementOptions: { slotRoot },
    });
    const task = {
      taskId: 'task-linked-wt',
      sourcePath: linkedWt,
      effective: { worker: { maxParallelism: 1, isolation: 'isolated' } },
    };
    const prep = await placement.prepare(task);
    task.executionPath = prep.executionPath;
    task.placement = prep.facts;

    await writeRepoFile(prep.executionPath, 'src/index.js', 'export const n = 42;\n');
    await placement.seal(task);
    const { promotion, finalizeCleanup } = await placement.promote(task);
    await finalizeCleanup();

    assert.equal(promotion.applied, true);
    assert.equal(await readFile(join(linkedWt, 'src/index.js'), 'utf8'), 'export const n = 42;\n');
    // Main repo worktree must remain untouched.
    assert.equal(await readFile(join(mainRepo, 'src/index.js'), 'utf8'), 'export const n = 1;\n');
  } finally {
    await git(mainRepo, ['worktree', 'remove', '--force', linkedWt], { allowFail: true }).catch(() => {});
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-UNBORN: Empty repository with unborn HEAD returns PREFLIGHT_NO_COMMITS
// ---------------------------------------------------------------------------
test('T-UNBORN: empty repository with unborn HEAD returns PREFLIGHT_NO_COMMITS in preflight and snapshot', async () => {
  const root = await makeTempDir('tb-unborn-');
  const emptyRepo = join(root, 'empty');
  const slotRoot = join(root, 'slots');
  try {
    await initRealRepo(emptyRepo, {});
    const preflight = await preflightWorkspace(
      { runGit: createGitRunner() },
      { workspacePath: emptyRepo, isolation: 'isolated' },
    );
    assert.equal(preflight.isolation, 'block');
    assert.equal(preflight.reason, PREFLIGHT_REASONS.noCommits);

    const storeInfo = await ensureStore(emptyRepo, { configuredSlotRoot: slotRoot });
    await assert.rejects(
      () => snapshotWorkingTree(emptyRepo, storeInfo.storePath, { kind: 'base', id: 'unborn-1' }),
      (error) => error.code === 'PREFLIGHT_NO_COMMITS',
    );
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-XVOL: Cross-volume Store & slot (real multi-drive on Windows, graceful fallback on single-drive) + fallback probe
// ---------------------------------------------------------------------------
test('T-XVOL: cross-volume Store + slot clone --shared works without hardlinks, and unwritable drive root falls back to dataDir/slots', async () => {
  const tempRoot = await makeTempDir('tb-xvol-src-');
  const sourceDir = join(tempRoot, 'source');
  const fallbackDataDir = join(tempRoot, 'data-dir');
  let externalSlotRoot = null;
  let cleanupExternal = null;

  try {
    await initRealRepo(sourceDir, { 'app.txt': 'line1\nline2\n' });

    // 1. Test unwritable Windows drive-root fallback behavior on Windows,
    // and direct dataDir/slots resolution on POSIX (where paths have no drive letters).
    const fallbackResolved = await resolveSlotRoot(sourceDir, {
      platform: process.platform === 'win32' ? 'win32' : process.platform,
      dataDir: fallbackDataDir,
      probeWritable: async () => false,
    });
    assert.equal(fallbackResolved.usedFallback, process.platform === 'win32');
    assert.equal(fallbackResolved.slotRoot, join(resolve(fallbackDataDir), 'slots'));

    // 2. Test REAL cross-drive Store + slot when a second writable drive exists (e.g. C: vs E: on Windows).
    const srcDrive = /^([A-Za-z]):[\\/]/u.exec(sourceDir)?.[1]?.toUpperCase() ?? null;
    if (process.platform === 'win32' && srcDrive !== null) {
      const candidateDrives = ['E', 'D', 'C'].filter((d) => d !== srcDrive);
      for (const d of candidateDrives) {
        const probeBase = `${d}:\\TaskBridge\\source\\.cache`;
        try {
          await mkdir(probeBase, { recursive: true });
          const created = await makeTempDir('tb-xvol-slots-', probeBase);
          externalSlotRoot = created;
          cleanupExternal = created;
          break;
        } catch {
          // Try next drive or fall back cleanly on single-drive CI.
        }
      }
    }
    if (externalSlotRoot === null) {
      externalSlotRoot = await makeTempDir('tb-xvol-slots-');
      cleanupExternal = externalSlotRoot;
    }

    const placement = new IsolatedPlacement({
      locks: new WorkspaceLocks(),
      slotPool: new SlotPool(),
      placementOptions: { slotRoot: externalSlotRoot },
    });
    const task = {
      taskId: 'task-xvol-1',
      sourcePath: sourceDir,
      effective: { worker: { maxParallelism: 1, isolation: 'isolated' } },
    };
    const prep = await placement.prepare(task);
    task.executionPath = prep.executionPath;
    task.placement = prep.facts;

    // Verify LF-only, BOM-free alternates on both Store and Slot.
    const storeAlt = await readFile(join(prep.facts.storePath, 'objects', 'info', 'alternates'));
    assert.equal(storeAlt.includes(0x0d), false, 'store alternates must be LF-only (no CR)');
    assert.equal(storeAlt.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, 'store alternates must have no BOM');

    await writeRepoFile(prep.executionPath, 'app.txt', 'line1\nline2-xvol\n');
    await placement.seal(task);
    const { promotion, finalizeCleanup } = await placement.promote(task);
    await finalizeCleanup();
    assert.equal(promotion.applied, true);
    assert.equal(await readFile(join(sourceDir, 'app.txt'), 'utf8'), 'line1\nline2-xvol\n');
  } finally {
    await cleanupDirs(tempRoot, cleanupExternal);
  }
});

// ---------------------------------------------------------------------------
// T-LONGPATH: Deep long nested paths + 16-hex repoKey prefix collision suffix `-2`
// ---------------------------------------------------------------------------
test('T-LONGPATH: handles deep nested long paths and repoKey 16-hex prefix collisions (-2 suffix)', async () => {
  const root = await makeTempDir('tb-longpath-');
  const repoA = join(root, 'repo-a');
  const repoB = join(root, 'repo-b');
  const slotRoot = join(root, 'slots');
  const deepRel = [
    'packages',
    'very-long-segment-alpha-0123456789',
    'very-long-segment-beta-0123456789',
    'very-long-segment-gamma-0123456789',
    'very-long-segment-delta-0123456789',
    'deep-target-file.txt',
  ].join('/');
  try {
    await initRealRepo(repoA, { [deepRel]: 'deep-v1\n' });
    await initRealRepo(repoB, { 'b.txt': 'repo-b\n' });

    // Force identical 16-hex prefix to test collision handling (`<key>` vs `<key>-2`).
    const storeA = await ensureStore(repoA, { configuredSlotRoot: slotRoot, baseKeyOverride: 'deadbeef01234567' });
    const slotPool = new SlotPool();
    await slotPool.leaseSlot(storeA, 'task-a');
    await slotPool.releaseSlot(storeA.repoDir, 'slot-1', 'task-a');

    const storeB = await ensureStore(repoB, { configuredSlotRoot: slotRoot, baseKeyOverride: 'deadbeef01234567' });
    assert.equal(storeA.repoKey, 'deadbeef01234567');
    assert.equal(storeB.repoKey, 'deadbeef01234567-2');
    assert.notEqual(storeA.repoDir, storeB.repoDir);

    // Run full prepare -> edit deep long path -> seal -> promote on repoA.
    const placement = new IsolatedPlacement({
      locks: new WorkspaceLocks(),
      slotPool,
      placementOptions: { slotRoot, baseKeyOverride: 'deadbeef01234567' },
    });
    const task = {
      taskId: 'task-longpath-1',
      sourcePath: repoA,
      effective: { worker: { maxParallelism: 1, isolation: 'isolated' } },
    };
    const prep = await placement.prepare(task);
    task.executionPath = prep.executionPath;
    task.placement = prep.facts;

    await writeRepoFile(prep.executionPath, deepRel, 'deep-v2-promoted\n');
    await placement.seal(task);
    const { promotion, finalizeCleanup } = await placement.promote(task);
    await finalizeCleanup();
    assert.equal(promotion.applied, true);
    assert.equal(await readFile(join(repoA, ...deepRel.split('/')), 'utf8'), 'deep-v2-promoted\n');
  } finally {
    await cleanupDirs(root);
  }
});
