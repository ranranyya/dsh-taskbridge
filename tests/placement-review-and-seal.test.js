// M1 real-Git tests for K5 seal, unified Store review diff, and verification exclusion guards:
// T-DIFF-UNIFIED, T-VERIFY-EXCLUDED, T-SEAL.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { JOB_CODES, TASK_STATES } from '../src/jobs/engine.js';
import { IsolatedPlacement } from '../src/workspace/placement/isolated.js';
import { SlotPool } from '../src/workspace/placement/slots.js';
import { buildStoreReviewDiff } from '../src/workspace/placement/review-diff.js';
import { runGitRaw } from '../src/workspace/placement/store.js';
import { WorkspaceLocks } from '../src/workspace/locks.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import {
  cleanupDirs,
  git,
  initRealRepo,
  makeSizedBuffer,
  makeTempDir,
  pathExists,
  searchGitObjectsForBytes,
  searchOwnLooseBlobsForBytes,
  writeRepoFile,
} from './helpers/placement-git.js';

test('T-DIFF-UNIFIED: worker commits inside slot (including sensitive file) -> review diff comes from Store B..T without leaking secret', async () => {
  const secretToken = 'sk-proj-unified-diff-secret-99887766554433221100';
  let observedSlotPath = null;

  const h = await createRealEngineHarness({
    files: {
      'app.js': 'export const version = 1;\n',
      'README.md': 'project readme\n',
    },
    onFollowup: async ({ cwd }) => {
      observedSlotPath = cwd;
      // Modify ordinary file AND create a sensitive file, then git add && commit both
      // inside the isolated slot so the slot working tree is completely clean!
      await writeRepoFile(cwd, 'app.js', 'export const version = 2;\nexport const ok = true;\n');
      await writeRepoFile(cwd, 'secrets.json', JSON.stringify({ apiKey: secretToken }) + '\n');
      await git(cwd, ['add', 'app.js', 'secrets.json']);
      await git(cwd, ['commit', '-q', '-m', 'worker local commit']);

      const st = await git(cwd, ['status', '--porcelain=v1']);
      assert.equal(String(st.stdout).trim(), '', 'slot working tree must be clean after worker commit');
      return 'committed app.js and secrets.json in isolated slot';
    },
  });

  try {
    const started = await h.engine.start({
      connectionId: 'conn-unified',
      workspacePath: h.repoPath,
      prompt: 'Update app.js in isolated slot',
    });
    const settled = await h.waitForSettled(started.taskId);

    assert.equal(settled.state, TASK_STATES.awaitingHostReview);
    assert.equal(settled.isolation, 'isolated');
    assert.ok(observedSlotPath && observedSlotPath !== h.repoPath, 'worker must execute in isolated slot');
    assert.equal(settled.placement?.mode, 'isolated');
    assert.match(settled.placement?.base ?? '', /^[0-9a-f]{40}$/u);
    assert.match(settled.placement?.candidateCommit ?? '', /^[0-9a-f]{40}$/u);
    assert.notEqual(settled.placement.candidateCommit, settled.placement.base);

    // 1. Unified review diff comes strictly from Store base..T:
    //    contains app.js diff even though slot working tree was clean (`git status` empty).
    assert.ok(settled.diff, 'task.diff must be populated');
    assert.ok(settled.diff.files.some((f) => f.path === 'app.js'), 'review diff must include app.js');
    assert.match(settled.diff.patchText, /\+export const version = 2;/u);

    // 2. Sensitive file must be recorded as touched/excluded, never leaked into patchText or Store blobs.
    assert.ok(settled.diff.sensitiveTouchedCount >= 1, 'sensitiveTouchedCount must reflect secrets.json');
    assert.ok(settled.diff.sensitivePaths.includes('secrets.json'), 'sensitivePaths must include secrets.json');
    assert.ok(!settled.diff.patchText.includes(secretToken), 'patchText must never leak secret bytes');
    assert.ok(settled.placement.sensitiveTouched.includes('secrets.json'), 'placement.sensitiveTouched must record secrets.json');

    // 3. Verify immutable commit T in Store has no secrets.json and no blob contains the secret.
    const storePath = settled.placement.storePath;
    const treeList = await runGitRaw(['--git-dir', storePath, 'ls-tree', '-r', '--name-only', settled.placement.candidateCommit]);
    assert.equal(treeList.code, 0);
    const pathsInT = String(treeList.stdout).split(/\r?\n/u).filter(Boolean);
    assert.ok(pathsInT.includes('app.js'));
    assert.ok(!pathsInT.includes('secrets.json'), 'secrets.json must not exist in candidate tree T');

    const ownLeak = await searchOwnLooseBlobsForBytes(storePath, secretToken);
    assert.equal(ownLeak.found, false, 'Store own loose objects must contain zero bytes of secrets.json');
    const anyLeak = await searchGitObjectsForBytes(storePath, secretToken);
    assert.equal(anyLeak.found, false, 'Store object graph must not contain secrets.json');

    // 4. Source repository S remains untouched prior to host acceptance.
    assert.equal(await readFile(join(h.repoPath, 'app.js'), 'utf8'), 'export const version = 1;\n');
    assert.equal(await pathExists(join(h.repoPath, 'secrets.json')), false);

    // 5. Even after deleting the slot directory, Store base..T still reproduces the exact review diff.
    await rm(observedSlotPath, { recursive: true, force: true });
    const rebuiltDiff = await buildStoreReviewDiff(
      storePath,
      settled.placement.base,
      settled.placement.candidateCommit,
      { sensitiveTouched: settled.placement.sensitiveTouched },
    );
    assert.ok(rebuiltDiff.files.some((f) => f.path === 'app.js'));
    assert.match(rebuiltDiff.patchText, /\+export const version = 2;/u);
    assert.ok(rebuiltDiff.sensitivePaths.includes('secrets.json'));
    assert.ok(!rebuiltDiff.patchText.includes(secretToken));
  } finally {
    await h.close();
  }
});

test('T-VERIFY-EXCLUDED: passing checks in slot are refused from binding to T when seal excludes >20MiB untracked file', async () => {
  const h = await createRealEngineHarness({
    files: {
      'app.js': 'export const value = 1;\n',
      'smoke.test.js': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { existsSync } from 'node:fs';",
        "test('smoke passes in slot with big-data.bin present', () => {",
        "  assert.equal(existsSync('big-data.bin'), true);",
        '});',
        '',
      ].join('\n'),
    },
    onFollowup: async ({ cwd }) => {
      await writeRepoFile(cwd, 'app.js', 'export const value = 42;\n');
      // Create a 21 MiB untracked file that exceeds the 20 MiB snapshot cap -> excluded in snapshotSkipped.
      await writeRepoFile(cwd, 'big-data.bin', makeSizedBuffer(21 * 1024 * 1024, 'HUGE_TEST_FIXTURE_'));
      return 'updated app.js and wrote 21MiB fixture';
    },
  });

  try {
    const started = await h.engine.start({
      connectionId: 'conn-verify-excluded',
      workspacePath: h.repoPath,
      prompt: 'Update app.js and run smoke test',
      verificationPlan: [{ argv: ['node', '--test', 'smoke.test.js'] }],
    });
    const settled = await h.waitForSettled(started.taskId);

    // Checks ran and passed inside the slot, yet K5 MUST refuse binding `passed` to T because
    // `big-data.bin` was excluded during `seal`.
    assert.equal(settled.state, TASK_STATES.failed, 'task must fail rather than enter awaiting-host-review');
    assert.equal(settled.error?.code, 'JOB_VERIFICATION_BLOCKED');
    assert.equal(settled.execution?.verification?.status, 'stale');
    assert.ok(
      Array.isArray(settled.error?.details?.snapshotSkipped)
        && settled.error.details.snapshotSkipped.includes('big-data.bin'),
      `error.details.snapshotSkipped must name big-data.bin, got ${JSON.stringify(settled.error?.details)}`,
    );
    assert.ok(
      Array.isArray(settled.execution?.verification?.excludedPaths)
        && settled.execution.verification.excludedPaths.includes('big-data.bin'),
      'verification.excludedPaths must record big-data.bin',
    );
    assert.ok(settled.placement?.snapshotSkipped?.includes('big-data.bin'));

    // Failed delivery cannot be accepted and source repository stays untouched.
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: settled.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'should be refused',
      }),
      (err) => err.code === JOB_CODES.reviewNotReviewable,
    );
    assert.equal(await readFile(join(h.repoPath, 'app.js'), 'utf8'), 'export const value = 1;\n');
    assert.equal(await pathExists(join(h.repoPath, 'big-data.bin')), false);
  } finally {
    await h.close();
  }
});

test('T-SEAL: seal leaves slot .git/index and HEAD byte-unchanged, and K5/K6 seal+promote work with verificationPlan:null & executionControl:null', async () => {
  // Part A: Low-level invariant — seal() never mutates slot .git/index or slot HEAD.
  const scratchRoot = await makeTempDir('tb-t-seal-');
  try {
    const { repoPath } = await initRealRepo(join(scratchRoot, 'source'), {
      'src/a.js': 'export const a = 1;\n',
      'src/b.js': 'export const b = 1;\n',
    });
    const slotRoot = join(scratchRoot, 'slots');
    const dataDir = join(scratchRoot, 'data');
    const placement = new IsolatedPlacement({
      locks: new WorkspaceLocks(),
      slotPool: new SlotPool(),
      dataDir,
      placementOptions: { slotRoot },
    });

    const prepared = await placement.prepare({
      taskId: 'task-seal-lowlevel',
      sourcePath: repoPath,
    });
    const slotPath = prepared.executionPath;

    // Create staged, unstaged, and untracked changes inside the slot.
    await writeRepoFile(slotPath, 'src/a.js', 'export const a = 2;\n');
    await git(slotPath, ['add', 'src/a.js']);
    await writeRepoFile(slotPath, 'src/b.js', 'export const b = 2;\n');
    await writeRepoFile(slotPath, 'src/c.js', 'export const c = 3;\n');

    const indexBefore = await readFile(join(slotPath, '.git', 'index'));
    const headBefore = await readFile(join(slotPath, '.git', 'HEAD'));

    const fakeTask = {
      taskId: 'task-seal-lowlevel',
      sourcePath: repoPath,
      executionPath: slotPath,
      placement: { ...prepared.facts },
    };
    const sealed = await placement.seal(fakeTask);
    assert.match(sealed.candidateCommit, /^[0-9a-f]{40}$/u);

    const indexAfter = await readFile(join(slotPath, '.git', 'index'));
    const headAfter = await readFile(join(slotPath, '.git', 'HEAD'));
    assert.equal(Buffer.compare(indexBefore, indexAfter), 0, 'slot .git/index must be byte-for-byte unchanged');
    assert.equal(Buffer.compare(headBefore, headAfter), 0, 'slot .git/HEAD must be byte-for-byte unchanged');

    const treeList = await runGitRaw(['--git-dir', prepared.facts.storePath, 'ls-tree', '-r', '--name-only', sealed.candidateCommit]);
    assert.equal(treeList.code, 0);
    const names = String(treeList.stdout).split(/\r?\n/u).filter(Boolean);
    assert.ok(names.includes('src/a.js') && names.includes('src/b.js') && names.includes('src/c.js'));

    await placement.release(fakeTask.placement, 'task-seal-lowlevel', { sourcePath: repoPath });
  } finally {
    await cleanupDirs(scratchRoot);
  }

  // Part B: End-to-end JobEngine with verificationPlan: null AND executionControl: null (K5 & K6).
  const h = await createRealEngineHarness({
    executionControl: null,
    files: {
      'src/feature.js': 'export const enabled = false;\n',
    },
    onFollowup: async ({ cwd }) => {
      await writeRepoFile(cwd, 'src/feature.js', 'export const enabled = true;\n');
      await writeRepoFile(cwd, 'src/new-helper.js', 'export const helper = () => 123;\n');
      return 'implemented feature without verificationPlan';
    },
  });

  try {
    assert.equal(h.engine.executionControl, null, 'executionControl must be null for this test');
    const started = await h.engine.start({
      connectionId: 'conn-seal-e2e',
      workspacePath: h.repoPath,
      prompt: 'Enable feature',
    });
    const settled = await h.waitForSettled(started.taskId);

    assert.equal(settled.state, TASK_STATES.awaitingHostReview);
    assert.match(settled.placement?.candidateCommit ?? '', /^[0-9a-f]{40}$/u);
    assert.equal(settled.diff?.candidate?.commit, settled.placement.candidateCommit);
    assert.match(settled.diff?.patchText ?? '', /\+export const enabled = true;/u);

    // Before acceptance, source repo S is untouched.
    assert.equal(await readFile(join(h.repoPath, 'src', 'feature.js'), 'utf8'), 'export const enabled = false;\n');
    assert.equal(await pathExists(join(h.repoPath, 'src', 'new-helper.js')), false);

    // Host acceptance triggers K6 promote even when entry.candidate is null (no verificationPlan)!
    const reviewed = await h.engine.recordHostReview({
      taskId: settled.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'Verified diff from Store; merge into source.',
    });
    assert.equal(reviewed.hostAcceptance?.accepted, true);
    assert.equal(reviewed.promotion?.applied, true);
    assert.equal(reviewed.promotion?.state, 'applied');
    assert.equal(reviewed.task?.placement?.promotion?.state, 'applied');

    // Source repository S now reflects the promoted files.
    assert.equal(await readFile(join(h.repoPath, 'src', 'feature.js'), 'utf8'), 'export const enabled = true;\n');
    assert.equal(await readFile(join(h.repoPath, 'src', 'new-helper.js'), 'utf8'), 'export const helper = () => 123;\n');

    // Step 11 cleanup: promote-backup directory must have been removed after durable history write.
    const backupDir = join(dirname(settled.placement.storePath), 'promote-backup', settled.taskId);
    assert.equal(await pathExists(backupDir), false, 'promote-backup must be cleaned up after write() succeeds');
  } finally {
    await h.close();
  }
});
