// Real-Git unit & component tests for isolated promotion, conflict handling,
// sensitive/rename interception, CRLF historical repos, crash recovery, idempotency,
// EBUSY rollback, and slot rebuild resilience.
//
// Coverage (Spec §12.1 / §13 M1):
//   T-SENSITIVE-ONLY, T-RENAME-SENSITIVE, T-SENSITIVE-T, T-MERGE, T-ADJ,
//   T-CONFLICT, T-EMPTY, T-QUOTE, T-RACE, T-COLLISION-IGNORED, T-OPS, T-CRLF,
//   T-CRASH, T-IDEM, T-BUSY, T-REBUILD

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deleteIsolatedSlot } from '../src/workspace/placement/carry-and-env.js';

import { WorkspaceLocks } from '../src/workspace/locks.js';
import { IsolatedPlacement } from '../src/workspace/placement/isolated.js';
import {
  fingerprintsEqual,
  measureDiskFingerprint,
  promoteCandidate,
  promotionBackupDir,
  readPromotionTx,
  readPromotionTxSync,
} from '../src/workspace/placement/promote.js';
import { SlotPool } from '../src/workspace/placement/slots.js';
import {
  ensureStore,
  PLACEMENT_CODES,
  readStoreRef,
  runGitRaw,
} from '../src/workspace/placement/store.js';
import {
  cleanupDirs,
  fingerprintTreeBytes,
  git,
  initRealRepo,
  listOwnLooseObjects,
  makeTempDir,
  pathExists,
  searchGitObjectsForBytes,
  searchOwnLooseBlobsForBytes,
  writeRepoFile,
} from './helpers/placement-git.js';

async function prepareTask(sourceDir, slotRoot, taskId = 'task-1', extraOpts = {}) {
  const slotPool = extraOpts.slotPool ?? new SlotPool();
  const locks = extraOpts.locks ?? new WorkspaceLocks();
  const placement = new IsolatedPlacement({
    locks,
    slotPool,
    placementOptions: { slotRoot, ...(extraOpts.placementOptions ?? {}) },
  });
  const task = {
    taskId,
    sourcePath: sourceDir,
    effective: { worker: { maxParallelism: 1, isolation: 'isolated' } },
  };
  const prep = await placement.prepare(task);
  task.executionPath = prep.executionPath;
  task.placement = prep.facts;
  return { placement, slotPool, locks, task, prep };
}

test('T-PREFIX: nested paths, additions, deletions and binary data survive diff.noprefix', async (t) => {
  const root = await makeTempDir('tb-prefix-');
  t.after(() => cleanupDirs(root));
  const src = join(root, 'src');
  await initRealRepo(src, {
    'src/lib/edit.txt': 'old\n', 'src/lib/delete.txt': 'remove\n', 'lib/edit.txt': 'unrelated\n',
  });
  const { placement, task, prep } = await prepareTask(src, join(root, 'slots'));
  const binary = Buffer.from([0, 1, 127, 128, 255]);
  await writeRepoFile(task.executionPath, 'src/lib/edit.txt', 'new\n');
  await rm(join(task.executionPath, 'src/lib/delete.txt'));
  await writeRepoFile(task.executionPath, 'src/lib/新增 file.bin', binary);
  await placement.seal(task);
  await git(task.placement.storePath, ['config', 'diff.noprefix', 'true']);
  await git(task.placement.storePath, ['config', 'color.diff', 'always']);
  const gitBefore = await fingerprintTreeBytes(join(src, '.git'));
  const { promotion, finalizeCleanup } = await placement.promote(task);
  assert.equal(promotion.applied, true);
  assert.deepEqual(await fingerprintTreeBytes(join(src, '.git')), gitBefore);
  assert.equal(await readFile(join(src, 'src/lib/edit.txt'), 'utf8'), 'new\n');
  assert.equal(await readFile(join(src, 'lib/edit.txt'), 'utf8'), 'unrelated\n');
  assert.equal(await pathExists(join(src, 'src/lib/delete.txt')), false);
  assert.equal(await pathExists(join(src, 'lib/新增 file.bin')), false);
  assert.deepEqual(await readFile(join(src, 'src/lib/新增 file.bin')), binary);
  const tx = await readPromotionTx(prep.storeInfo.repoDir, task.taskId);
  assert.deepEqual(tx.paths.sort(), ['src/lib/delete.txt', 'src/lib/edit.txt', 'src/lib/新增 file.bin']);
  assert.deepEqual(Object.keys(tx.preDiskDigests).sort(), tx.paths);
  assert.deepEqual(Object.keys(tx.expectedPostDiskDigests).sort(), tx.paths);
  await finalizeCleanup();
});

test('T-PREFIX: a successful apply with unexpected bytes cannot publish applied', async (t) => {
  const root = await makeTempDir('tb-post-check-');
  t.after(() => cleanupDirs(root));
  const src = join(root, 'src');
  await initRealRepo(src, { 'nested/file.txt': 'base\n' });
  const { placement, task, prep } = await prepareTask(src, join(root, 'slots'));
  await writeRepoFile(task.executionPath, 'nested/file.txt', 'expected\n');
  await placement.seal(task);
  await assert.rejects(
    placement.promote(task, { applyPatch: () => writeRepoFile(src, 'nested/file.txt', 'late save\n') }),
    (err) => err.code === PLACEMENT_CODES.promotionFailed && err.details.promotion.applied === false,
  );
  const tx = await readPromotionTx(prep.storeInfo.repoDir, task.taskId);
  assert.equal(tx.state, 'needs-attention');
  assert.deepEqual(tx.preservedUserPaths, ['nested/file.txt']);
  assert.equal(await readFile(join(src, 'nested/file.txt'), 'utf8'), 'late save\n');
});

test('T-LATE-SAVE: a save after backup invalidates the old transaction before apply', async (t) => {
  const root = await makeTempDir('tb-late-save-');
  t.after(() => cleanupDirs(root));
  const src = join(root, 'src');
  const body = 'unchanged\n'.repeat(12);
  await initRealRepo(src, { 'file.txt': 'user\n' + body + 'base\n' });
  const { placement, task } = await prepareTask(src, join(root, 'slots'));
  await writeRepoFile(task.executionPath, 'file.txt', 'user\n' + body + 'worker\n');
  await placement.seal(task);
  let saves = 0;
  let applies = 0;
  await assert.rejects(placement.promote(task, {
    beforeApply: async () => {
      saves++;
      await writeRepoFile(src, 'file.txt', 'save ' + saves + '\n' + body + 'base\n');
    },
    applyPatch: () => { applies++; },
  }), (err) => err.code === PLACEMENT_CODES.promotionRetry);
  assert.equal(saves, 2);
  assert.equal(applies, 0);
  assert.equal(await readFile(join(src, 'file.txt'), 'utf8'), 'save 2\n' + body + 'base\n');
});

test('promotion accepts credential-related source code and env templates byte for byte', async t => {
  const root = await makeTempDir('tb-public-source-');
  t.after(() => cleanupDirs(root));
  const src = join(root, 'source');
  await initRealRepo(src, { 'app.txt': 'ok\n' });
  const { placement, task } = await prepareTask(src, join(root, 'slots'));
  const files = {
    'src/credentials/oauth.ts': 'const token = req.headers.authorization;\n',
    'secrets.js': 'export const secret = process.env.SECRET;\n',
    '.env.example': 'API_KEY=\n',
  };
  for (const [path, content] of Object.entries(files)) await writeRepoFile(task.executionPath, path, content);
  const seal = await placement.seal(task);
  assert.deepEqual(seal.sensitiveTouched, []);
  const { promotion, finalizeCleanup } = await placement.promote(task);
  assert.equal(promotion.applied, true);
  for (const [path, content] of Object.entries(files)) assert.equal(await readFile(join(src, path), 'utf8'), content);
  await finalizeCleanup();
});

test('T-SENSITIVE-ONLY: modifying only a sensitive file (T == B) returns JOB_PROMOTION_SENSITIVE before empty short-circuit', async () => {
  const root = await makeTempDir('tb-sens-only-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  try {
    await initRealRepo(sourceDir, { 'app.txt': 'ok\n' });
    const { placement, task } = await prepareTask(sourceDir, slotRoot, 'task-sens-only');
    await writeRepoFile(task.executionPath, '.env', 'SECRET_ONLY=12345\n');
    const seal = await placement.seal(task);

    assert.equal(seal.candidateCommit, task.placement.base, 'T equals B when only sensitive file changed');
    assert.deepEqual(seal.sensitiveTouched, ['.env']);

    await assert.rejects(
      () => placement.promote(task),
      (error) => error.code === PLACEMENT_CODES.promotionSensitive,
    );
    assert.equal(await pathExists(join(sourceDir, '.env')), false);
    assert.equal((await searchGitObjectsForBytes(task.placement.storePath, 'SECRET_ONLY=12345')).found, false);
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-RENAME-SENSITIVE: Worker edits config.txt while user renames config.txt -> .env & edits another line
// ---------------------------------------------------------------------------
test('T-RENAME-SENSITIVE: O..M post-check in disposable tempObjDir blocks rename-into-.env with zero writes to S and zero .env blob in permanent Store', async () => {
  const root = await makeTempDir('tb-rename-sens-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  const workerMarker = 'WORKER_CONFIG_EDIT_8822';
  const userSecretMarker = 'USER_RENAMED_ENV_SECRET_4499';
  try {
    await initRealRepo(sourceDir, {
      'config.txt': 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n',
    });
    const { placement, task } = await prepareTask(sourceDir, slotRoot, 'task-rename-sens');

    // Worker edits line 8 of non-sensitive config.txt.
    await writeRepoFile(
      task.executionPath,
      'config.txt',
      `line1\nline2\nline3\nline4\nline5\nline6\nline7\n${workerMarker}\n`,
    );
    await placement.seal(task);

    // Concurrently, user renames config.txt -> .env, edits line 1 with a secret, and commits in S.
    await git(sourceDir, ['mv', 'config.txt', '.env']);
    await writeRepoFile(
      sourceDir,
      '.env',
      `${userSecretMarker}\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n`,
    );
    await git(sourceDir, ['add', '-A']);
    await git(sourceDir, ['commit', '-q', '-m', 'rename config to .env']);

    const storeObjectsBefore = await listOwnLooseObjects(task.placement.storePath);
    const envBefore = await readFile(join(sourceDir, '.env'), 'utf8');

    await assert.rejects(
      () => placement.promote(task),
      (error) => error.code === PLACEMENT_CODES.promotionSensitive,
    );

    // Zero writes to S.
    assert.equal(await readFile(join(sourceDir, '.env'), 'utf8'), envBefore);
    assert.equal(await pathExists(join(sourceDir, 'config.txt')), false);

    // Permanent Store must NOT contain the merged .env blob combining user + worker lines!
    const storeOwnAfter = await listOwnLooseObjects(task.placement.storePath);
    assert.deepEqual(storeOwnAfter, storeObjectsBefore, 'permanent Store must receive ZERO objects from rejected merge');
    assert.equal(
      (await searchOwnLooseBlobsForBytes(task.placement.storePath, userSecretMarker)).found,
      false,
      'permanent Store must not hold any merged .env secret blob',
    );
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-SENSITIVE-T: Worker edits tracked .env, creates id_rsa, commits secrets.json
// ---------------------------------------------------------------------------
test('T-SENSITIVE-T: catches modified tracked .env, untracked id_rsa, and committed secrets.json with zero Store secret blobs', async () => {
  const root = await makeTempDir('tb-sens-t-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  try {
    await initRealRepo(sourceDir, { '.env': 'OLD_ENV=1\n', 'code.js': 'export const a = 1;\n' });
    const { placement, task } = await prepareTask(sourceDir, slotRoot, 'task-sens-t');

    await writeRepoFile(task.executionPath, 'code.js', 'export const a = 2;\n');
    await writeRepoFile(task.executionPath, '.env', 'NEW_TRACKED_ENV_SECRET_11\n');
    await writeRepoFile(task.executionPath, 'id_rsa', 'NEW_UNTRACKED_RSA_SECRET_22\n');
    await writeRepoFile(task.executionPath, 'secrets.json', '{"k":"COMMITTED_SECRET_33"}\n');
    await git(task.executionPath, ['add', 'secrets.json']);
    await git(task.executionPath, ['commit', '-q', '-m', 'worker committed secrets']);

    const seal = await placement.seal(task);
    assert.deepEqual(seal.sensitiveTouched, ['.env', 'id_rsa', 'secrets.json']);

    for (const secret of ['NEW_TRACKED_ENV_SECRET_11', 'NEW_UNTRACKED_RSA_SECRET_22', 'COMMITTED_SECRET_33']) {
      assert.equal(
        (await searchGitObjectsForBytes(task.placement.storePath, secret)).found,
        false,
        `Store must not contain ${secret}`,
      );
    }

    await assert.rejects(
      () => placement.promote(task),
      (error) => error.code === PLACEMENT_CODES.promotionSensitive,
    );
    assert.equal(await readFile(join(sourceDir, 'code.js'), 'utf8'), 'export const a = 1;\n');
    assert.equal(await readFile(join(sourceDir, '.env'), 'utf8'), 'OLD_ENV=1\n');
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-MERGE & T-ADJ: 3-way merge with pre-launch user edit, post-launch user edit, and adjacent lines 6 & 9
// ---------------------------------------------------------------------------
test('T-MERGE & T-ADJ: merges pre-launch dirty edits, post-launch user edits, and adjacent Worker edits (lines 6 & 9) cleanly without touching S index', async () => {
  const root = await makeTempDir('tb-merge-adj-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  const initialLines = Array.from({ length: 12 }, (_, i) => `line-${i + 1}`);
  try {
    await initRealRepo(sourceDir, {
      'a.txt': `${initialLines.join('\n')}\n`,
      'remove-me.txt': 'obsolete\n',
    });

    // Pre-launch dirty user edit on line 2 + untracked user draft.
    const preLaunch = [...initialLines];
    preLaunch[1] = 'line-2-prelaunch-user';
    await writeRepoFile(sourceDir, 'a.txt', `${preLaunch.join('\n')}\n`);
    await writeRepoFile(sourceDir, 'user-draft.txt', 'keep my draft\n');

    const gitBefore = await fingerprintTreeBytes(join(sourceDir, '.git'));
    const { placement, task } = await prepareTask(sourceDir, slotRoot, 'task-merge-adj');

    // Worker sees pre-launch edit + draft, edits line 9 (adjacent to user's future line 6!), adds file, deletes file.
    const slotContent = await readFile(join(task.executionPath, 'a.txt'), 'utf8');
    assert.ok(slotContent.includes('line-2-prelaunch-user'));
    const workerLines = slotContent.trimEnd().split('\n');
    workerLines[8] = 'line-9-worker';
    await writeRepoFile(task.executionPath, 'a.txt', `${workerLines.join('\n')}\n`);
    await writeRepoFile(task.executionPath, 'worker-added.txt', 'created by worker\n');
    await rm(join(task.executionPath, 'remove-me.txt'));
    await placement.seal(task);

    // Post-launch user edit on line 6 (only 3 lines away from line 9 — would fail direct `git apply`!).
    const postLaunch = [...preLaunch];
    postLaunch[5] = 'line-6-postlaunch-user';
    await writeRepoFile(sourceDir, 'a.txt', `${postLaunch.join('\n')}\n`);

    const { promotion, finalizeCleanup } = await placement.promote(task);
    await finalizeCleanup();

    assert.equal(promotion.applied, true);
    assert.equal(promotion.sourceChangedSinceSnapshot, true);
    const merged = (await readFile(join(sourceDir, 'a.txt'), 'utf8')).trimEnd().split('\n');
    assert.equal(merged[1], 'line-2-prelaunch-user');
    assert.equal(merged[5], 'line-6-postlaunch-user');
    assert.equal(merged[8], 'line-9-worker');
    assert.equal(await readFile(join(sourceDir, 'worker-added.txt'), 'utf8'), 'created by worker\n');
    assert.equal(await readFile(join(sourceDir, 'user-draft.txt'), 'utf8'), 'keep my draft\n');
    assert.equal(await pathExists(join(sourceDir, 'remove-me.txt')), false);
    assert.deepEqual(await fingerprintTreeBytes(join(sourceDir, '.git')), gitBefore, 'S/.git index must be untouched');
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-CONFLICT: Same-line conflict -> zero writes, no conflict tree in Store, conflictO pinned
// ---------------------------------------------------------------------------
test('T-CONFLICT: same-region conflict leaves S untouched, discards tempObjDir, pins refs/taskbridge/conflict/<taskId>', async () => {
  const root = await makeTempDir('tb-conflict-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  try {
    await initRealRepo(sourceDir, { 'shared.txt': 'alpha\nbeta\ngamma\n' });
    const { placement, task } = await prepareTask(sourceDir, slotRoot, 'task-conflict-1');

    await writeRepoFile(task.executionPath, 'shared.txt', 'alpha\nbeta-worker\ngamma\n');
    await placement.seal(task);

    // User modifies the exact same line in S.
    await writeRepoFile(sourceDir, 'shared.txt', 'alpha\nbeta-user\ngamma\n');

    let caught = null;
    try {
      await placement.promote(task);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught);
    assert.equal(caught.code, PLACEMENT_CODES.promotionConflict);
    assert.deepEqual(caught.details.conflictingPaths, ['shared.txt']);
    assert.equal(typeof caught.details.conflictO, 'string');

    // Source unchanged (no conflict markers written).
    assert.equal(await readFile(join(sourceDir, 'shared.txt'), 'utf8'), 'alpha\nbeta-user\ngamma\n');
    // Conflict O ref is pinned in Store; temp promote/o ref is cleaned up.
    const conflictRef = await readStoreRef(task.placement.storePath, 'refs/taskbridge/conflict/task-conflict-1');
    assert.equal(conflictRef, caught.details.conflictO);
    assert.equal(await readStoreRef(task.placement.storePath, 'refs/taskbridge/promote/task-conflict-1/o'), null);
    // Permanent Store must not contain conflict markers from discarded merge-tree.
    assert.equal((await searchOwnLooseBlobsForBytes(task.placement.storePath, '<<<<<<<')).found, false);
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-EMPTY: No edits and no sensitive edits -> applied: true, changedFiles: [], apply never called
// ---------------------------------------------------------------------------
test('T-EMPTY: empty candidate with no sensitive edits short-circuits to applied: true without invoking apply', async () => {
  const root = await makeTempDir('tb-empty-promo-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  let applyCalled = false;
  try {
    await initRealRepo(sourceDir, { 'a.txt': 'same\n' });
    const { placement, task } = await prepareTask(sourceDir, slotRoot, 'task-empty-1', {
      placementOptions: {
        applyPatch: async () => { applyCalled = true; },
      },
    });
    await placement.seal(task);
    const { promotion, finalizeCleanup } = await placement.promote(task);
    await finalizeCleanup();
    assert.equal(promotion.applied, true);
    assert.deepEqual(promotion.changedFiles, []);
    assert.equal(applyCalled, false);
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-QUOTE: Chinese / space / quote filenames parsed verbatim via `merge-tree -z`
// ---------------------------------------------------------------------------
test('T-QUOTE: conflict on Chinese, space, and quote path parses exact verbatim conflictingPaths via -z', async () => {
  const root = await makeTempDir('tb-quote-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  const trickyPath = "中文 目录/冲突 'quoted' file.txt";
  try {
    await initRealRepo(sourceDir, { [trickyPath]: 'line1\norig\nline3\n' });
    const { placement, task } = await prepareTask(sourceDir, slotRoot, 'task-quote-1');

    await writeRepoFile(task.executionPath, trickyPath, 'line1\nworker\nline3\n');
    await placement.seal(task);

    await writeRepoFile(sourceDir, trickyPath, 'line1\nuser\nline3\n');

    let caught = null;
    try {
      await placement.promote(task);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught);
    assert.equal(caught.code, PLACEMENT_CODES.promotionConflict);
    assert.deepEqual(caught.details.conflictingPaths, [trickyPath]);
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-RACE: Concurrent user edit after O (including outside patch context!) retries once then JOB_PROMOTION_RETRY
// ---------------------------------------------------------------------------
test('T-RACE: concurrent edit outside patch context after O triggers pre-apply drift recheck + 1 auto-retry, and persistent edits fail with JOB_PROMOTION_RETRY', async () => {
  const root = await makeTempDir('tb-race-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  const baseLines = Array.from({ length: 30 }, (_, i) => `row-${i + 1}`);
  try {
    await initRealRepo(sourceDir, { 'long.txt': `${baseLines.join('\n')}\n` });

    // Scenario A: single concurrent edit outside patch context on attempt 0 -> auto-retry succeeds!
    const { placement: placement1, task: task1 } = await prepareTask(sourceDir, slotRoot, 'task-race-retry-ok');
    const workerLines = [...baseLines];
    workerLines[28] = 'row-29-worker';
    await writeRepoFile(task1.executionPath, 'long.txt', `${workerLines.join('\n')}\n`);
    await placement1.seal(task1);

    let hookCalls = 0;
    const { promotion, finalizeCleanup } = await placement1.promote(task1, {
      afterOriginSnapshot: async ({ attempt }) => {
        hookCalls += 1;
        if (attempt === 0) {
          // User edits row 1 (far outside patch context of row 29!) right after O snapshot.
          const raceLines = [...baseLines];
          raceLines[0] = 'row-1-concurrent-user';
          await writeRepoFile(sourceDir, 'long.txt', `${raceLines.join('\n')}\n`);
        }
      },
    });
    await finalizeCleanup();
    await placement1.release(task1.placement, task1.taskId, { sourcePath: sourceDir });
    assert.equal(hookCalls, 2, 'must auto-retry exactly once after detecting drift outside patch context');
    assert.equal(promotion.applied, true);
    const merged = (await readFile(join(sourceDir, 'long.txt'), 'utf8')).trimEnd().split('\n');
    assert.equal(merged[0], 'row-1-concurrent-user', 'concurrent user edit must be preserved after retry');
    assert.equal(merged[28], 'row-29-worker');

    // Scenario B: persistent concurrent edits on BOTH attempts -> JOB_PROMOTION_RETRY with zero writes.
    const { placement: placement2, task: task2 } = await prepareTask(sourceDir, slotRoot, 'task-race-persist');
    const workerLines2 = [...merged];
    workerLines2[25] = 'row-26-worker2';
    await writeRepoFile(task2.executionPath, 'long.txt', `${workerLines2.join('\n')}\n`);
    await placement2.seal(task2);

    let persistCalls = 0;
    await assert.rejects(
      () => placement2.promote(task2, {
        afterOriginSnapshot: async ({ attempt }) => {
          persistCalls += 1;
          const next = [...merged];
          next[0] = `row-1-persistent-edit-${attempt}`;
          await writeRepoFile(sourceDir, 'long.txt', `${next.join('\n')}\n`);
        },
      }),
      (error) => error.code === PLACEMENT_CODES.promotionRetry,
    );
    assert.equal(persistCalls, 2);
    // Worker edit must NOT have landed on S.
    assert.equal((await readFile(join(sourceDir, 'long.txt'), 'utf8')).includes('row-26-worker2'), false);
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-COLLISION-IGNORED: Existing .gitignore-ignored file or empty dir collides with Worker-added path
// ---------------------------------------------------------------------------
test('T-COLLISION-IGNORED: colliding with an existing .gitignore-ignored file or empty dir returns deterministic JOB_PROMOTION_CONFLICT (not RETRY)', async () => {
  const root = await makeTempDir('tb-collision-ign-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  try {
    await initRealRepo(sourceDir, { '.gitignore': 'local-cache.txt\nempty-slot/\n', 'a.txt': 'ok\n' });

    // Case 1: existing ignored file in S collides with Worker-added file.
    const { placement: p1, task: t1 } = await prepareTask(sourceDir, slotRoot, 'task-col-file');
    await writeRepoFile(t1.executionPath, '.gitignore', 'empty-slot/\n');
    await writeRepoFile(t1.executionPath, 'local-cache.txt', 'worker-wants-this-file\n');
    await p1.seal(t1);

    await writeRepoFile(sourceDir, 'local-cache.txt', 'user-ignored-file-do-not-overwrite\n');

    let err1 = null;
    try {
      await p1.promote(t1);
    } catch (error) {
      err1 = error;
    }
    assert.ok(err1);
    assert.equal(err1.code, PLACEMENT_CODES.promotionConflict, 'must report deterministic CONFLICT, not RETRY');
    assert.equal(err1.details.resumable, false);
    assert.ok(err1.details.conflictingPaths.includes('local-cache.txt'));
    assert.equal(await readFile(join(sourceDir, 'local-cache.txt'), 'utf8'), 'user-ignored-file-do-not-overwrite\n');
    await p1.release(t1.placement, t1.taskId, { sourcePath: sourceDir });

    // Case 2: existing empty directory in S collides with Worker-added file of the same name.
    await rm(join(sourceDir, 'local-cache.txt'));
    const { placement: p2, task: t2 } = await prepareTask(sourceDir, slotRoot, 'task-col-dir');
    await writeRepoFile(t2.executionPath, 'empty-dir-collision', 'worker file\n');
    await p2.seal(t2);
    await mkdir(join(sourceDir, 'empty-dir-collision'), { recursive: true });

    let err2 = null;
    try {
      await p2.promote(t2);
    } catch (error) {
      err2 = error;
    }
    assert.ok(err2);
    assert.equal(err2.details.resumable, false);
    assert.equal(err2.code, PLACEMENT_CODES.promotionConflict);
    assert.ok(err2.details.conflictingPaths.includes('empty-dir-collision'));
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-OPS & T-CRLF: Add/delete/rename/binary/exec-bit + autocrlf + attributes + historical CRLF repo (E34)
// ---------------------------------------------------------------------------
test('T-OPS & T-CRLF: supports add/delete/rename/binary/100755 preservation and historical CRLF repos under core.autocrlf=true + .gitattributes + info/attributes', async () => {
  const root = await makeTempDir('tb-ops-crlf-');
  const opsRepo = join(root, 'ops');
  const crlfRepo = join(root, 'crlf');
  const slotRoot = join(root, 'slots');
  try {
    // Part 1 (T-OPS): add, delete, rename, binary, and executable bit preservation (100755 on Windows!).
    await initRealRepo(opsRepo, {
      'old-name.txt': 'move me\n',
      'delete-me.txt': 'bye\n',
      'run.sh': '#!/bin/sh\necho v1\n',
      'bin.dat': Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]),
    });
    await git(opsRepo, ['update-index', '--chmod=+x', 'run.sh']);
    if (process.platform !== 'win32') {
      // `git update-index --chmod=+x` updates only the index; on POSIX (`core.filemode=true`),
      // keep the working-tree mode aligned so snapshot creation does not record a 0644 mode change.
      await chmod(join(opsRepo, 'run.sh'), 0o755);
    }
    await git(opsRepo, ['commit', '-q', '-m', 'set exec mode']);

    const { placement: pOps, task: tOps } = await prepareTask(opsRepo, slotRoot, 'task-ops-1');
    await writeRepoFile(tOps.executionPath, 'added.txt', 'new\n');
    await rm(join(tOps.executionPath, 'delete-me.txt'));
    await rm(join(tOps.executionPath, 'old-name.txt'));
    await writeRepoFile(tOps.executionPath, 'new-name.txt', 'move me\n');
    await writeRepoFile(tOps.executionPath, 'run.sh', '#!/bin/sh\necho v2\n');
    const newBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x10, 0x20, 0xab]);
    await writeRepoFile(tOps.executionPath, 'bin.dat', newBin);
    await placementSealAndCheck(pOps, tOps, '100755');

    const { promotion: opsPromo, finalizeCleanup: opsCleanup } = await pOps.promote(tOps);
    await opsCleanup();
    assert.equal(opsPromo.applied, true);
    assert.equal(await readFile(join(opsRepo, 'added.txt'), 'utf8'), 'new\n');
    assert.equal(await pathExists(join(opsRepo, 'delete-me.txt')), false);
    assert.equal(await pathExists(join(opsRepo, 'old-name.txt')), false);
    assert.equal(await readFile(join(opsRepo, 'new-name.txt'), 'utf8'), 'move me\n');
    assert.equal(await readFile(join(opsRepo, 'run.sh'), 'utf8'), '#!/bin/sh\necho v2\n');
    assert.equal((await readFile(join(opsRepo, 'bin.dat'))).equals(newBin), true);

    // Part 2 (T-CRLF): Historical CRLF commit under `core.autocrlf=true` + root/subdir `.gitattributes` + `info/attributes`.
    // Reproduces E34 (like `croner`): commit raw CRLF bytes directly into history while autocrlf=false,
    // then switch repo to `core.autocrlf=true` and verify user + worker editing different lines merge cleanly!
    await initRealRepo(
      crlfRepo,
      {
        '.gitattributes': 'lf-forced.txt text eol=lf\n',
        'sub/.gitattributes': '*.crlf text eol=crlf\n',
        'legacy.js': Buffer.from('l1\r\nl2\r\nl3\r\nl4\r\nl5\r\nl6\r\nl7\r\nl8\r\nl9\r\n', 'utf8'),
        'lf-forced.txt': 'a\nb\nc\n',
        'sub/win.crlf': Buffer.from('w1\r\nw2\r\nw3\r\n', 'utf8'),
        'info-rule.txt': 'i1\ni2\ni3\n',
      },
      { 'core.autocrlf': 'false' },
    );
    await mkdir(join(crlfRepo, '.git', 'info'), { recursive: true });
    await writeFile(join(crlfRepo, '.git', 'info', 'attributes'), 'info-rule.txt text eol=lf\n', 'utf8');
    // Now turn on core.autocrlf=true (typical Windows user configuration).
    await git(crlfRepo, ['config', 'core.autocrlf', 'true']);

    const { placement: pCrlf, task: tCrlf } = await prepareTask(crlfRepo, slotRoot, 'task-crlf-1');
    // Worker edits only line 8 of legacy.js (in CRLF) + sub/win.crlf + lf-forced.txt + info-rule.txt.
    await writeRepoFile(
      tCrlf.executionPath,
      'legacy.js',
      Buffer.from('l1\r\nl2\r\nl3\r\nl4\r\nl5\r\nl6\r\nl7\r\nl8-worker\r\nl9\r\n', 'utf8'),
    );
    await writeRepoFile(tCrlf.executionPath, 'lf-forced.txt', Buffer.from('a\r\nb-worker\r\nc\r\n', 'utf8'));
    await writeRepoFile(tCrlf.executionPath, 'sub/win.crlf', Buffer.from('w1\r\nw2-worker\r\nw3\r\n', 'utf8'));
    await writeRepoFile(tCrlf.executionPath, 'info-rule.txt', Buffer.from('i1\r\ni2-worker\r\ni3\r\n', 'utf8'));

    const sealCrlf = await pCrlf.seal(tCrlf);
    // Verify B..T numstat for legacy.js is 1 added / 1 removed (NOT 9/9 whole-file LF rewrite, E34!).
    const numstatRes = await runGitRaw([
      '--git-dir', tCrlf.placement.storePath,
      'diff', '--numstat', tCrlf.placement.base, sealCrlf.candidateCommit, '--', 'legacy.js',
    ]);
    assert.match(String(numstatRes.stdout).trim(), /^1\t1\tlegacy\.js$/u, 'historical CRLF edit must stay 1/1, not full-file rewrite');

    // Concurrently, user edits line 2 of legacy.js in S (also CRLF).
    await writeRepoFile(
      crlfRepo,
      'legacy.js',
      Buffer.from('l1\r\nl2-user\r\nl3\r\nl4\r\nl5\r\nl6\r\nl7\r\nl8\r\nl9\r\n', 'utf8'),
    );

    const { promotion: crlfPromo, finalizeCleanup: crlfCleanup } = await pCrlf.promote(tCrlf);
    await crlfCleanup();
    assert.equal(crlfPromo.applied, true);

    const mergedLegacy = await readFile(join(crlfRepo, 'legacy.js'), 'utf8');
    assert.ok(mergedLegacy.includes('l2-user'), 'user CRLF edit preserved');
    assert.ok(mergedLegacy.includes('l8-worker'), 'worker CRLF edit preserved');
    assert.ok(mergedLegacy.includes('\r\n'), 'historical CRLF line endings preserved');
    assert.equal((await readFile(join(crlfRepo, 'lf-forced.txt'))).includes(0x0d), false, '.gitattributes eol=lf respected');
    assert.equal((await readFile(join(crlfRepo, 'info-rule.txt'))).includes(0x0d), false, 'info/attributes eol=lf respected');
    assert.equal((await readFile(join(crlfRepo, 'sub/win.crlf'))).includes(0x0d), true, 'subdir .gitattributes eol=crlf respected');
  } finally {
    await cleanupDirs(root);
  }
});

async function placementSealAndCheck(placement, task, expectedMode) {
  const seal = await placement.seal(task);
  const lsRes = await runGitRaw(['--git-dir', task.placement.storePath, 'ls-tree', seal.candidateCommit, '--', 'run.sh']);
  assert.ok(String(lsRes.stdout).startsWith(`${expectedMode} `), `run.sh must preserve mode ${expectedMode} even on Windows`);
}

// ---------------------------------------------------------------------------
// T-ROLLBACK-SAVE and T-CRASH: recovery under concurrent saves, CRLF and mode changes
// ---------------------------------------------------------------------------
test('T-ROLLBACK-SAVE: mixed recovery protects late edits, replacement directories, and corrupt backups', async (t) => {
  const root = await makeTempDir('tb-rollback-save-');
  t.after(() => cleanupDirs(root));
  const src = join(root, 'repo');
  await initRealRepo(src, { a: 'base\n', b: 'base\n', d: 'base\n', removed: 'base\n', pending: 'base\n' });
  const { placement, task, prep } = await prepareTask(src, join(root, 'slots'));
  for (const path of ['a', 'b', 'c', 'pending']) await writeRepoFile(task.executionPath, path, 'worker\n');
  await rm(join(task.executionPath, 'd'));
  await rm(join(task.executionPath, 'removed'));
  await writeRepoFile(task.executionPath, 'added', 'worker\n');
  await placement.seal(task);
  await assert.rejects(placement.promote(task, {
    beforeApply() { throw new Error('crash before apply'); },
  }), /crash before apply/u);
  const { repoDir, storePath } = prep.storeInfo;
  const backup = promotionBackupDir(repoDir, task.taskId);
  const manifest = JSON.parse(await readFile(join(backup, 'manifest.json'), 'utf8'));
  for (const path of ['a', 'b', 'c']) await writeRepoFile(src, path, 'worker\n');
  await rm(join(src, 'd'));
  await rm(join(src, 'removed'));
  await writeRepoFile(src, 'added', 'worker\n');
  // "pending" remains at pre. Every other path matches expectedPost during the initial scan.
  await assert.rejects(promoteCandidate({
    taskId: task.taskId, sourcePath: src, storePath, repoDir, placement: task.placement,
    async beforeRecoveryRestore() {
      await writeRepoFile(src, 'a', 'user save\n');
      await writeFile(join(backup, 'files', manifest.b.backupFile), 'invalid backup\n');
      await rm(join(src, 'c'));
      await writeRepoFile(src, 'c/keep.txt', 'new directory\n');
      await writeRepoFile(src, 'd', 'recreated\n');
    },
  }), (err) => err.code === PLACEMENT_CODES.promotionFailed && err.details.promotion.rollbackIncomplete);
  const tx = await readPromotionTx(repoDir, task.taskId);
  assert.equal(tx.state, 'needs-attention');
  assert.deepEqual(tx.preservedUserPaths, ['a', 'b', 'c', 'd']);
  assert.equal(await readFile(join(src, 'a'), 'utf8'), 'user save\n');
  assert.equal(await readFile(join(src, 'b'), 'utf8'), 'worker\n');
  assert.equal(await readFile(join(src, 'c/keep.txt'), 'utf8'), 'new directory\n');
  assert.equal(await readFile(join(src, 'd'), 'utf8'), 'recreated\n');
  assert.equal(await readFile(join(src, 'removed'), 'utf8'), 'base\n');
  assert.equal(await pathExists(join(src, 'added')), false);
  assert.equal(await readFile(join(src, 'pending'), 'utf8'), 'base\n');
});

test('T-CRASH: recovers all 4 applying crash states with full attribute chain, POSIX mode awareness, and third-state preservation', async () => {
  const root = await makeTempDir('tb-crash-');
  const slotRoot = join(root, 'slots');
  try {
    // Verify POSIX mode-only fingerprint semantics directly (E29, E35):
    // POSIX (useFileMode=true) distinguishes 100644 vs 100755 even when sha256 matches;
    // Windows (useFileMode=false) omits mode comparison.
    const preModeFp = { type: 'file', mode: '100644', sha256: 'a'.repeat(64) };
    const postModeFp = { type: 'file', mode: '100755', sha256: 'a'.repeat(64) };
    assert.equal(fingerprintsEqual(preModeFp, postModeFp, true), false, 'POSIX must NOT misclassify unapplied mode-only change as applied');
    assert.equal(fingerprintsEqual({ type: 'file', sha256: 'a'.repeat(64) }, { type: 'file', sha256: 'a'.repeat(64) }, false), true);

    // Helper to build a real CRLF + subdir .gitattributes repo and crash right after Step 8 (`applying` persisted).
    const setupCrashedPromo = async (name) => {
      const src = join(root, `src-${name}`);
      await initRealRepo(
        src,
        {
          '.gitattributes': '* text=auto\n',
          'sub/.gitattributes': '*.win text eol=crlf\n',
          'sub/one.win': 'one-v1\n',
          'two.txt': 'two-v1\n',
        },
        { 'core.autocrlf': 'true' },
      );
      await mkdir(join(src, '.git', 'info'), { recursive: true });
      await writeFile(join(src, '.git', 'info', 'attributes'), 'two.txt text eol=lf\n', 'utf8');

      const { placement, task } = await prepareTask(src, slotRoot, `task-crash-${name}`);
      await writeRepoFile(task.executionPath, 'sub/one.win', 'one-v2\n');
      await writeRepoFile(task.executionPath, 'two.txt', 'two-v2\n');
      await placement.seal(task);

      let capturedTx = null;
      await assert.rejects(
        () => placement.promote(task, {
          beforeApply: async (tx) => {
            capturedTx = tx;
            throw new Error('SIMULATED_CRASH_BEFORE_APPLY');
          },
        }),
        /SIMULATED_CRASH_BEFORE_APPLY/u,
      );
      // Wait: beforeApply throws before Step 9; since beforeApply is outside applyPatch's try/catch,
      // `tx.json` remains in `state: 'applying', intent: 'accepted'` exactly as if the process crashed!
      const storeInfo = await ensureStore(src, { configuredSlotRoot: slotRoot });
      const diskTx = await readPromotionTx(storeInfo.repoDir, task.taskId);
      assert.equal(diskTx.state, 'applying');
      assert.equal(diskTx.intent, 'accepted');
      return { src, placement, task, storeInfo, tx: capturedTx };
    };

    // Case ①: All paths ALREADY match expectedPostDiskDigests (applied right before crash, including CRLF on disk vs LF in Store!).
    {
      const { src, placement, task } = await setupCrashedPromo('case1');
      // Apply the exact expected post content on disk (sub/one.win has CRLF, two.txt has LF).
      await writeRepoFile(src, 'sub/one.win', Buffer.from('one-v2\r\n', 'utf8'));
      await writeRepoFile(src, 'two.txt', Buffer.from('two-v2\n', 'utf8'));

      let applyCalled = false;
      const { promotion, finalizeCleanup } = await placement.promote(task, {
        applyPatch: async () => { applyCalled = true; },
      });
      await finalizeCleanup();
      assert.equal(promotion.applied, true);
      assert.equal(promotion.state, 'applied');
      assert.equal(applyCalled, false, 'Case 1 must recognize disk matches expectedPostDiskDigests and skip apply');
    }

    // Case ②: All paths still match preDiskDigests -> transitions to pending and applies cleanly!
    {
      const { src, placement, task } = await setupCrashedPromo('case2');
      // Verify on-disk tx.json reports applying + intent: accepted before recovery.
      const syncTx = placement.readPromotionStateSync(task);
      assert.equal(syncTx.state, 'applying');
      assert.equal(syncTx.intent, 'accepted');

      const { promotion, finalizeCleanup } = await placement.promote(task);
      await finalizeCleanup();
      assert.equal(promotion.applied, true);
      assert.equal(await readFile(join(src, 'sub/one.win'), 'utf8'), 'one-v2\r\n');
      assert.equal(await readFile(join(src, 'two.txt'), 'utf8'), 'two-v2\n');
    }

    // Case ③: Mixed pre & expectedPost (zero third-state) -> safely restores from backup then re-applies cleanly!
    {
      const { src, placement, task } = await setupCrashedPromo('case3');
      // Only sub/one.win landed before crash; two.txt is still at preDiskDigests.
      await writeRepoFile(src, 'sub/one.win', Buffer.from('one-v2\r\n', 'utf8'));

      const { promotion, finalizeCleanup } = await placement.promote(task);
      await finalizeCleanup();
      assert.equal(promotion.applied, true);
      assert.equal(await readFile(join(src, 'sub/one.win'), 'utf8'), 'one-v2\r\n');
      assert.equal(await readFile(join(src, 'two.txt'), 'utf8'), 'two-v2\n');
    }

    // Case ④: Third state (user modified a file after crash) -> NEVER overwrite, preserve user edit, mark needs-attention!
    {
      const { src, placement, task, storeInfo } = await setupCrashedPromo('case4');
      await writeRepoFile(src, 'two.txt', 'USER_NEW_UNSAVED_WORK_THIRD_STATE\n');

      let err = null;
      try {
        await placement.promote(task);
      } catch (error) {
        err = error;
      }
      assert.ok(err);
      assert.equal(err.code, PLACEMENT_CODES.promotionFailed);
      assert.deepEqual(err.details.preservedUserPaths, ['two.txt']);
      assert.equal(
        await readFile(join(src, 'two.txt'), 'utf8'),
        'USER_NEW_UNSAVED_WORK_THIRD_STATE\n',
        'third-state user file MUST be preserved verbatim',
      );
      const txAfter = await readPromotionTx(storeInfo.repoDir, task.taskId);
      assert.equal(txAfter.state, 'needs-attention');
    }
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-IDEM & T-BUSY: Idempotent replay after history save failure + mid-apply EBUSY safe rollback
// ---------------------------------------------------------------------------
test('T-IDEM & T-BUSY: idempotent replay skips duplicate apply until cleanup after write(); mid-apply failure safely rolls back without overwriting third-state user edits', async () => {
  const root = await makeTempDir('tb-idem-busy-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  try {
    await initRealRepo(sourceDir, { 'f1.txt': 'f1-v1\n', 'f2.txt': 'f2-v1\n' });

    // T-IDEM: promote applies cleanly, simulated history write fails BEFORE finalizeCleanup ->
    // retry promote skips apply completely, then finalizeCleanup removes backup + temp refs!
    const { placement, task } = await prepareTask(sourceDir, slotRoot, 'task-idem-1');
    await writeRepoFile(task.executionPath, 'f1.txt', 'f1-v2\n');
    await placement.seal(task);

    const first = await placement.promote(task);
    assert.equal(first.promotion.applied, true);
    assert.equal(await readFile(join(sourceDir, 'f1.txt'), 'utf8'), 'f1-v2\n');

    // Simulate history.save() throwing before finalizeCleanup ran: backup & temp refs still exist!
    const storeInfo = await ensureStore(sourceDir, { configuredSlotRoot: slotRoot });
    const backupDir = promotionBackupDir(storeInfo.repoDir, task.taskId);
    assert.equal(await pathExists(backupDir), true, 'promote-backup must remain until durable write() confirms');
    assert.notEqual(await readStoreRef(task.placement.storePath, `refs/taskbridge/promote/${task.taskId}/o`), null);
    assert.notEqual(await readStoreRef(task.placement.storePath, `refs/taskbridge/promote/${task.taskId}/m`), null);
    assert.equal(readPromotionTxSync(storeInfo.repoDir, task.taskId)?.state, 'applied');

    // Retry accepted: must NOT invoke apply again!
    let duplicateApply = false;
    const second = await placement.promote(task, {
      applyPatch: async () => { duplicateApply = true; },
    });
    assert.equal(second.promotion.applied, true);
    assert.equal(duplicateApply, false, 'idempotent retry must skip duplicate git apply');

    // Now write() succeeds and invokes finalizeCleanup() -> backup & temp refs are removed.
    await second.finalizeCleanup();
    await placement.release(task.placement, task.taskId, { sourcePath: sourceDir });
    assert.equal(await pathExists(backupDir), false);
    assert.equal(await readStoreRef(task.placement.storePath, `refs/taskbridge/promote/${task.taskId}/o`), null);
    assert.equal(await readStoreRef(task.placement.storePath, `refs/taskbridge/promote/${task.taskId}/m`), null);

    // T-BUSY: mid-apply EBUSY failure -> rolls back applied f1.txt while preserving third-state f2.txt!
    const { placement: pBusy, task: tBusy } = await prepareTask(sourceDir, slotRoot, 'task-busy-1');
    await writeRepoFile(tBusy.executionPath, 'f1.txt', 'f1-v3\n');
    await writeRepoFile(tBusy.executionPath, 'f2.txt', 'f2-v3\n');
    await pBusy.seal(tBusy);

    let busyErr = null;
    try {
      await pBusy.promote(tBusy, {
        applyPatch: async ({ sourcePath }) => {
          // Simulate partial apply: f1.txt landed expectedPost, f2.txt was concurrently edited by user, then EBUSY!
          await writeRepoFile(sourcePath, 'f1.txt', 'f1-v3\n');
          await writeRepoFile(sourcePath, 'f2.txt', 'USER_CONCURRENT_EDIT_DURING_BUSY\n');
          const err = new Error('EBUSY: resource busy or locked');
          err.code = 'EBUSY';
          throw err;
        },
      });
    } catch (error) {
      busyErr = error;
    }
    assert.ok(busyErr);
    assert.equal(busyErr.code, PLACEMENT_CODES.promotionFailed);
    assert.equal(busyErr.details.rollbackIncomplete, true);
    assert.deepEqual(busyErr.details.preservedUserPaths, ['f2.txt']);
    assert.equal(await readFile(join(sourceDir, 'f1.txt'), 'utf8'), 'f1-v2\n', 'expectedPost file rolled back to pre');
    assert.equal(
      await readFile(join(sourceDir, 'f2.txt'), 'utf8'),
      'USER_CONCURRENT_EDIT_DURING_BUSY\n',
      'third-state user file preserved during EBUSY rollback',
    );
  } finally {
    await cleanupDirs(root);
  }
});

// ---------------------------------------------------------------------------
// T-REBUILD: Deleting & rebuilding slot after delivery does NOT break Store promotion; resets slot state
// ---------------------------------------------------------------------------
test('T-REBUILD: deleting and rebuilding slot after seal still promotes from Store, resets envReady/lockDigests/lastSealedTaskId, and increments slotGeneration', async () => {
  const root = await makeTempDir('tb-rebuild-');
  const sourceDir = join(root, 'source');
  const slotRoot = join(root, 'slots');
  try {
    await initRealRepo(sourceDir, { 'main.js': 'export const v = 1;\n' });
    const slotPool = new SlotPool();
    const { placement, task } = await prepareTask(sourceDir, slotRoot, 'task-rebuild-1', { slotPool });

    const storeInfo = await ensureStore(sourceDir, { configuredSlotRoot: slotRoot });
    const genBefore = task.placement.slotGeneration;
    await slotPool.updateSlotEnvironment(storeInfo.repoDir, 'slot-1', {
      envReady: true,
      lockDigests: { 'package-lock.json': 'abc123' },
    });

    await writeRepoFile(task.executionPath, 'main.js', 'export const v = 99;\n');
    await placement.seal(task);
    await placement.release(task.placement, task.taskId, { sourcePath: sourceDir });

    // Confirm slot was marked sealed for task-rebuild-1, then destroy & rebuild it.
    const slotBefore = await slotPool.getSlot(storeInfo.repoDir, 'slot-1');
    assert.equal(slotBefore.lastSealedTaskId, 'task-rebuild-1');
    assert.equal(slotBefore.envReady, true);

    await deleteIsolatedSlot(slotPool, storeInfo.repoDir, 'slot-1');
    const { slot: rebuilt } = await slotPool.leaseSlot(storeInfo, 'next');
    assert.ok(rebuilt.slotGeneration > genBefore);
    await slotPool.releaseSlot(storeInfo.repoDir, 'slot-1', 'next');
    assert.equal(rebuilt.envReady, false);
    assert.equal(rebuilt.lockDigests, null);
    assert.equal(rebuilt.lastSealedTaskId, null);

    // Promote MUST still succeed strictly from Store!
    const { promotion, finalizeCleanup } = await placement.promote(task);
    await finalizeCleanup();
    assert.equal(promotion.applied, true);
    assert.equal(await readFile(join(sourceDir, 'main.js'), 'utf8'), 'export const v = 99;\n');
  } finally {
    await cleanupDirs(root);
  }
});
