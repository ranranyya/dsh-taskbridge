// M3 real-Git integration tests:
//  - T-CARRY (full carryPaths lifecycle, sensitive opt-in, B/O/T exclusion, reuse cleanup, escape refusal)
//  - D3 env setup auto-injection in worker-prompt.js & isolation.setupCommand
//  - Dual-slot parallelism on a single repository (maxSlotsPerRepo: 2, maxParallelism: 2)
//  - Optional isolation.reverifyOnSourceDrift (Spec §7.6)
//  - D7 one-time upgrade migration & workspace-write ceiling preservation (Spec §10.4, §14-D7)
//  - User-plane isolation storage cleanup routes & client UI projections

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  DEFAULT_ISOLATION,
  FULL_WORKER_SANDBOX_MODE,
  WORKSPACE_WRITE_SANDBOX_MODE,
  defaultSettings,
} from '../src/config/defaults.js';
import { SettingsService, resolveEffectiveConfig, resolveWorkerIsolation } from '../src/config/settings.js';
import { preflightWorkspace } from '../src/workspace/preflight.js';
import { IsolatedPlacement } from '../src/workspace/placement/isolated.js';
import { deleteIsolatedSlot } from '../src/workspace/placement/carry-and-env.js';
import { SlotPool } from '../src/workspace/placement/slots.js';
import { ensureStore } from '../src/workspace/placement/store.js';
import { validateSettings } from '../src/config/validate.js';
import { JOB_CODES, TASK_STATES } from '../src/jobs/engine.js';
import {
  PLACEMENT_CODES,
  copyCarryPathsToSlot,
} from '../src/workspace/placement/index.js';
import { wrapUserPlaneRoutes } from '../src/http/user-plane.js';
import {
  ISOLATION_LABELS,
  defaultDraft,
  precheckDraft,
  previewEffective,
  taskProgress,
} from '../src/client/api.js';

import { createRealEngineHarness } from './helpers/placement-engine.js';
import {
  cleanupDirs,
  initRealRepo,
  makeTempDir,
  searchGitObjectsForBytes,
  writeRepoFile,
} from './helpers/placement-git.js';
import { validSettings } from './helpers/fakes.js';

function promptTextOf(message) {
  if (typeof message === 'string') return message;
  if (message && typeof message === 'object') {
    if (typeof message.text === 'string') return message.text;
    if (typeof message.content === 'string') return message.content;
    if (Array.isArray(message.content)) {
      return message.content.map((part) => (typeof part === 'string' ? part : String(part?.text ?? ''))).join('\n');
    }
  }
  return JSON.stringify(message ?? '');
}

test('T-CARRY: carryPaths validates sensitive opt-in, excludes B/O/T, detects edits, cleans old copies, and blocks escapes', async () => {
  // 1. Settings validation MUST refuse unapproved sensitive path string in carryPaths & `..` traversal.
  assert.throws(
    () => validateSettings({ ...defaultSettings(), isolation: { carryPaths: ['.env'] } }),
    (err) => err?.code === 'ISOLATION_CARRY_SENSITIVE_REQUIRED',
  );
  assert.throws(
    () => validateSettings({ ...defaultSettings(), isolation: { carryPaths: ['../outside.txt'] } }),
    (err) => err?.code === 'ISOLATION_SETTINGS_INVALID',
  );

  const secretPayload = 'CARRY_SECRET_TOKEN_XYZ_999999';
  let step = 0;
  let seenSlotEnv = null;
  let oldCarriedExistedOnReuse = null;

  const h = await createRealEngineHarness({
    files: {
      'src.txt': 'v1\n',
      '.gitignore': 'ignored-carry.bin\n',
    },
    isolationSettings: {
      carryPaths: [
        { path: '.env', allowSensitive: true },
        'local.dat',
        'ignored-carry.bin',
      ],
    },
    onFollowup: async ({ cwd }) => {
      step += 1;
      if (step === 1) {
        seenSlotEnv = await readFile(join(cwd, '.env'), 'utf8');
        const localDat = await readFile(join(cwd, 'local.dat'), 'utf8');
        assert.equal(localDat, 'initial-local-data\n');
        await writeRepoFile(cwd, 'src.txt', 'v1\nworker-change-1\n');
        return 'round 1: untouched carried files';
      }
      if (step === 2) {
        await writeRepoFile(cwd, '.env', 'TOKEN=MUTATED_SECRET\n');
        await writeRepoFile(cwd, 'src.txt', 'v1\nworker-change-2\n');
        return 'round 2: mutated carried .env';
      }
      if (step === 3) {
        await writeRepoFile(cwd, 'local.dat', 'slot-mutated-data\n');
        await writeRepoFile(cwd, 'src.txt', 'v1\nworker-change-3\n');
        return 'round 3: mutated carried local.dat';
      }
      oldCarriedExistedOnReuse = await stat(join(cwd, 'ignored-carry.bin')).then(() => true).catch(() => false);
      return 'round 4: checked old carried cleanup';
    },
  });

  try {
    // Write unignored `.env`, unignored `local.dat`, and gitignored `ignored-carry.bin` in S.
    await writeFile(join(h.repoPath, '.env'), `TOKEN=${secretPayload}\n`);
    await writeFile(join(h.repoPath, 'local.dat'), 'initial-local-data\n');
    await writeFile(join(h.repoPath, 'ignored-carry.bin'), 'ignored-binary-payload\n');

    // Run 1: untouched carried files -> excluded from B/O/T, zero secret blobs in Store, promotes cleanly.
    const t1 = await h.engine.start({
      workspacePath: h.repoPath,
      title: 'carry untouched',
      prompt: 'edit src.txt only',
    });
    const r1 = await h.waitForSettled(t1.taskId);
    assert.equal(r1.state, TASK_STATES.awaitingHostReview);
    assert.equal(seenSlotEnv, `TOKEN=${secretPayload}\n`);
    assert.deepEqual(r1.placement.sensitiveTouched, []);
    assert.deepEqual(r1.placement.carriedTouched, []);
    assert.equal((await searchGitObjectsForBytes(r1.placement.storePath, secretPayload)).found, false);
    assert.equal((await searchGitObjectsForBytes(r1.placement.storePath, 'initial-local-data')).found, false);

    const rev1 = await h.engine.recordHostReview({
      connectionId: 'local-mcp',
      taskId: t1.taskId,
      decision: 'accepted',
      note: 'clean carry',
    });
    assert.equal(rev1.promotion.applied, true);
    assert.equal(await readFile(join(h.repoPath, 'src.txt'), 'utf8'), 'v1\nworker-change-1\n');

    // Run 2: Worker modifies carried `.env` -> flagged in sensitiveTouched, refused with JOB_PROMOTION_SENSITIVE.
    const t2 = await h.engine.start({
      workspacePath: h.repoPath,
      title: 'carry env modified',
      prompt: 'modify env',
    });
    const r2 = await h.waitForSettled(t2.taskId);
    assert.ok(r2.placement.sensitiveTouched.includes('.env'));
    await assert.rejects(
      () => h.engine.recordHostReview({
        connectionId: 'local-mcp',
        taskId: t2.taskId,
        decision: 'accepted',
        note: 'should block sensitive',
      }),
      (err) => err?.code === JOB_CODES.promotionSensitive,
    );
    assert.equal(await readFile(join(h.repoPath, 'src.txt'), 'utf8'), 'v1\nworker-change-1\n');

    // Run 3: Worker modifies non-sensitive carried `local.dat` -> recorded in carriedTouched, does NOT overwrite S.
    const t3 = await h.engine.start({
      workspacePath: h.repoPath,
      title: 'carry normal modified',
      prompt: 'modify local.dat',
    });
    const r3 = await h.waitForSettled(t3.taskId);
    assert.ok(r3.placement.carriedTouched.includes('local.dat'));
    const rev3 = await h.engine.recordHostReview({
      connectionId: 'local-mcp',
      taskId: t3.taskId,
      decision: 'accepted',
      note: 'accept without overwriting local.dat',
    });
    assert.equal(rev3.promotion.applied, true);
    assert.equal(await readFile(join(h.repoPath, 'local.dat'), 'utf8'), 'initial-local-data\n');
    assert.equal(await readFile(join(h.repoPath, 'src.txt'), 'utf8'), 'v1\nworker-change-3\n');

    // Run 4: Clear carryPaths & reuse slot -> resetSlotToCommit MUST delete previous ignored-carry.bin!
    const currentSettings = await h.settings.read();
    await h.settings.replaceConfiguration({
      ...currentSettings,
      isolation: { ...currentSettings.isolation, slotRoot: h.slotRoot, carryPaths: [] },
    });
    const t4 = await h.engine.start({
      workspacePath: h.repoPath,
      title: 'reuse cleanup check',
      prompt: 'verify old carry cleaned',
    });
    const r4 = await h.waitForSettled(t4.taskId);
    assert.equal(oldCarriedExistedOnReuse, false, 'resetSlotToCommit must delete lastCarriedPaths even when .gitignored');

    // 5. Escape defense: `..` and symlink/junction pointing outside S are rejected by copyCarryPathsToSlot.
    await writeFile(join(h.root, 'outside-secret.txt'), 'outside\n');
    const escapeLinkTarget = join(h.root, 'outside-dir');
    await mkdir(escapeLinkTarget, { recursive: true });
    await writeFile(join(escapeLinkTarget, 'leak.txt'), 'leak\n');
    let linkCreated = false;
    try {
      await symlink(escapeLinkTarget, join(h.repoPath, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir');
      linkCreated = true;
    } catch {
      linkCreated = false;
    }
    await assert.rejects(
      () => copyCarryPathsToSlot(h.repoPath, r4.executionWorkspacePath, ['../outside-secret.txt']),
      (err) => err?.code === PLACEMENT_CODES.slotUnavailable,
    );
    if (linkCreated) {
      await assert.rejects(
        () => copyCarryPathsToSlot(h.repoPath, r4.executionWorkspacePath, ['escape-dir/leak.txt']),
        (err) => err?.code === PLACEMENT_CODES.slotUnavailable,
      );
    }
  } finally {
    await h.close();
  }
});

test('T-CARRY-RESET: reap before cleanup, preserve junction targets and replacement directories', async (t) => {
  const root = await makeTempDir('tb-carry-reset-');
  t.after(() => cleanupDirs(root));
  const { repoPath } = await initRealRepo(join(root, 'repo'), { '.gitignore': 'local/\n' });
  const path = 'local/preferences.txt';
  await writeRepoFile(repoPath, path, 'source sentinel');
  const pool = new SlotPool();
  const placement = new IsolatedPlacement({
    slotPool: pool,
    placementOptions: { slotRoot: join(root, 'slots'), carryPaths: [path] },
  });
  for (const kind of ['junction', 'directory', 'still-running']) {
    const { storeInfo, executionPath, facts } = await placement.prepare({ taskId: kind, sourcePath: repoPath });
    const target = join(executionPath, path);
    let reaped = false;
    const processReaper = async () => {
      assert.equal(await readFile(target, 'utf8'), 'source sentinel');
      reaped = true;
      if (kind === 'junction') {
        await rename(join(executionPath, 'local'), join(executionPath, 'old'));
        await symlink(join(repoPath, 'local'), join(executionPath, 'local'), process.platform === 'win32' ? 'junction' : 'dir');
      } else if (kind === 'directory') {
        await rename(target, target + '.old');
        await writeRepoFile(target, 'keep.txt', 'directory sentinel');
      } else {
        return { matchedPids: [123], terminatedPids: [] };
      }
    };
    await assert.rejects(
      pool.resetSlotToCommit(storeInfo, facts.slotId, facts.base, { processReaper }),
      (err) => err.code === PLACEMENT_CODES.slotUnavailable && err.details.reason === 'carry-cleanup-failed',
    );
    assert.equal(reaped, true);
    const entry = await pool.getSlot(storeInfo.repoDir, facts.slotId);
    assert.equal(entry.state, 'broken');
    assert.equal(entry.preparingPid, undefined);
    assert.equal(entry.leasePid, undefined);
    assert.deepEqual(entry.lastCarriedPaths, [path]);
    assert.equal(await readFile(join(repoPath, path), 'utf8'), 'source sentinel');
    if (kind === 'directory') assert.equal(await readFile(join(target, 'keep.txt'), 'utf8'), 'directory sentinel');
    if (kind === 'still-running') {
      await assert.rejects(pool.leaseSlot(storeInfo, 'next', { processReaper }), /cleanup unconfirmed/u);
      assert.equal(await readFile(target, 'utf8'), 'source sentinel');
    }
  }
});

test('T-CARRY-PARTIAL: journal before writing and undo ignored files when a later copy fails', async (t) => {
  const root = await makeTempDir('tb-carry-partial-');
  t.after(() => cleanupDirs(root));
  const { repoPath } = await initRealRepo(join(root, 'repo'), { '.gitignore': 'local/\n' });
  const slotRoot = join(root, 'slots');
  const store = await ensureStore(repoPath, { configuredSlotRoot: slotRoot });
  await writeRepoFile(repoPath, 'local/one', 'private');
  await mkdir(join(repoPath, 'local', 'two'));
  const pool = new SlotPool();
  const placement = new IsolatedPlacement({
    slotPool: pool, placementOptions: { slotRoot, carryPaths: ['local/one', 'local/two'] },
  });
  const rollback = t.mock.method(pool, 'rollbackCarryCopy', async (repoDir, slotId) => {
    const entry = await pool.getSlot(repoDir, slotId);
    assert.deepEqual(entry.lastCarriedPaths, ['local/one']);
    assert.equal(await readFile(join(entry.slotPath, 'local/one'), 'utf8'), 'private');
    await SlotPool.prototype.rollbackCarryCopy.call(pool, repoDir, slotId);
  });
  await assert.rejects(placement.prepare({ taskId: 'partial', sourcePath: repoPath }), /regular file/u);
  assert.equal(rollback.mock.callCount(), 1);
  const entry = await pool.getSlot(store.repoDir, 'slot-1');
  assert.equal(entry.state, 'idle');
  assert.deepEqual(entry.lastCarriedPaths, []);
  await assert.rejects(stat(join(entry.slotPath, 'local/one')), { code: 'ENOENT' });
});

test('D3 env setup: auto-injects prompt on first run, lockfile change, and slot rebuild; runs setupCommand when configured', async () => {
  const prompts = [];
  const h = await createRealEngineHarness({
    files: {
      'package-lock.json': '{"lockfileVersion":3,"name":"demo"}\n',
      'index.js': 'export const x = 1;\n',
    },
    onFollowup: async ({ message }) => {
      prompts.push(promptTextOf(message));
      return 'ok';
    },
  });

  try {
    // Run 1: First use -> envReady is false -> D3 env setup instruction MUST be injected!
    const t1 = await h.engine.start({
      workspacePath: h.repoPath,
      title: 'first cold run',
      prompt: 'check env',
    });
    const r1 = await h.waitForSettled(t1.taskId);
    assert.equal(r1.state, TASK_STATES.awaitingHostReview);
    assert.match(prompts[0], /Isolated environment setup:.*first time/u);
    assert.equal(r1.placement.envSetupStatus, 'ready');

    // Run 2: Warm slot with unchanged lockfile -> NO env setup instruction injected.
    const t2 = await h.engine.start({
      workspacePath: h.repoPath,
      title: 'second warm run',
      prompt: 'check warm',
    });
    await h.waitForSettled(t2.taskId);
    assert.doesNotMatch(prompts[1], /Isolated environment setup:/u);

    // Run 3: Lockfile changed in S -> D3 env setup instruction MUST be injected naming package-lock.json!
    await writeRepoFile(h.repoPath, 'package-lock.json', '{"lockfileVersion":3,"name":"demo","v":2}\n');
    const t3 = await h.engine.start({
      workspacePath: h.repoPath,
      title: 'lockfile changed run',
      prompt: 'check lock change',
    });
    const r3 = await h.waitForSettled(t3.taskId);
    assert.match(prompts[2], /Isolated environment setup:.*package-lock\.json/u);

    // Run 4: Slot rebuilt -> envReady resets to false -> D3 env setup instruction injected again!
    const repoDir = join(r3.placement.storePath, '..');
    await deleteIsolatedSlot(h.engine.slotPool, repoDir, r3.placement.slotId);
    const t4 = await h.engine.start({
      workspacePath: h.repoPath,
      title: 'post-rebuild run',
      prompt: 'check after rebuild',
    });
    await h.waitForSettled(t4.taskId);
    assert.match(prompts[3], /Isolated environment setup:.*first time/u);
  } finally {
    await h.close();
  }

  // Run 5: Configured isolation.setupCommand executes during prepare and skips Worker self-setup prompt!
  const setupPrompts = [];
  let markerSeenInSlot = null;
  const hSetup = await createRealEngineHarness({
    files: { 'package-lock.json': '{"lockfileVersion":3}\n' },
    isolationSettings: {
      setupCommand: 'node -e "require(\'node:fs\').writeFileSync(\'.setup-ran\', \'yes\')"',
    },
    onFollowup: async ({ cwd, message }) => {
      setupPrompts.push(promptTextOf(message));
      markerSeenInSlot = await readFile(join(cwd, '.setup-ran'), 'utf8');
      return 'setup done';
    },
  });
  try {
    const t5 = await hSetup.engine.start({
      workspacePath: hSetup.repoPath,
      title: 'setupCommand run',
      prompt: 'verify setup marker',
    });
    const r5 = await hSetup.waitForSettled(t5.taskId);
    assert.equal(r5.state, TASK_STATES.awaitingHostReview);
    assert.equal(markerSeenInSlot, 'yes');
    assert.doesNotMatch(setupPrompts[0], /Isolated environment setup:/u);
  } finally {
    await hSetup.close();
  }
});

test('Dual-slot parallelism: two concurrent tasks on one source repo run in slot-1 & slot-2 and promote independently', async () => {
  const gates = new Map();
  const h = await createRealEngineHarness({
    files: { 'base.txt': 'base\n' },
    maxParallelism: 2,
    isolationSettings: { maxSlotsPerRepo: 2 },
    onFollowup: async ({ cwd, message }) => {
      const isA = promptTextOf(message).includes('TASK_A');
      const key = isA ? 'A' : 'B';
      await new Promise((resolveGate) => {
        gates.set(key, resolveGate);
        if (gates.size === 2) {
          for (const fn of gates.values()) fn();
        }
      });
      await writeRepoFile(cwd, isA ? 'a.txt' : 'b.txt', `from-${key}\n`);
      return `done-${key}`;
    },
  });

  try {
    const [tA, tB] = await Promise.all([
      h.engine.start({ workspacePath: h.repoPath, title: 'A', prompt: 'TASK_A' }),
      h.engine.start({ workspacePath: h.repoPath, title: 'B', prompt: 'TASK_B' }),
    ]);

    const [rA, rB] = await Promise.all([
      h.waitForSettled(tA.taskId),
      h.waitForSettled(tB.taskId),
    ]);
    assert.equal(rA.state, TASK_STATES.awaitingHostReview);
    assert.equal(rB.state, TASK_STATES.awaitingHostReview);
    assert.notEqual(rA.placement.slotId, rB.placement.slotId);
    assert.deepEqual([rA.placement.slotId, rB.placement.slotId].sort(), ['slot-1', 'slot-2']);
    assert.notEqual(rA.executionWorkspacePath, rB.executionWorkspacePath);

    // Project-based workspace titles (`[TB] repo` + `（重名 2）`), no slot numbers.
    const titles = [...h.workspaces.workspaces.values()].map((ws) => ws.title).sort();
    assert.deepEqual(titles, ['[TB] repo', '[TB] repo（重名 2）']);

    // Independent promotions onto S both succeed.
    const revA = await h.engine.recordHostReview({
      connectionId: 'local-mcp',
      taskId: tA.taskId,
      decision: 'accepted',
      note: 'accept A',
    });
    const revB = await h.engine.recordHostReview({
      connectionId: 'local-mcp',
      taskId: tB.taskId,
      decision: 'accepted',
      note: 'accept B',
    });
    assert.equal(revA.promotion.applied, true);
    assert.equal(revB.promotion.applied, true);
    assert.equal(await readFile(join(h.repoPath, 'a.txt'), 'utf8'), 'from-A\n');
    assert.equal(await readFile(join(h.repoPath, 'b.txt'), 'utf8'), 'from-B\n');
  } finally {
    await h.close();
  }
});

test('reverifyOnSourceDrift: verifies merged tree M when S drifted, rejecting failures with JOB_PROMOTION_REVERIFY_FAILED', async () => {
  const h = await createRealEngineHarness({
    files: {
      'a.js': 'export const A = 1;\n',
      'b.js': 'export const B = 1;\n',
      'check.mjs': [
        "import { A } from './a.js';",
        "import { B } from './b.js';",
        'if (A + B !== 3) { console.error(`sum=${A + B}`); process.exit(1); }',
        "console.log('1 passed');",
      ].join('\n') + '\n',
    },
    isolationSettings: { reverifyOnSourceDrift: true },
    onFollowup: async ({ cwd }) => {
      await writeRepoFile(cwd, 'a.js', 'export const A = 2;\n');
      return 'updated A=2';
    },
  });

  try {
    const plan = [{ argv: [process.execPath, 'check.mjs'], cwd: '.' }];
    const t1 = await h.engine.start({
      workspacePath: h.repoPath,
      title: 'drift reverify test',
      prompt: 'set A to 2',
      verificationPlan: plan,
    });
    const r1 = await h.waitForSettled(t1.taskId);
    assert.equal(r1.state, TASK_STATES.awaitingHostReview);

    // Case 1: User edits b.js -> B = 99 (no textual merge conflict, but breaks A + B === 3 on merged tree M!).
    await writeRepoFile(h.repoPath, 'b.js', 'export const B = 99;\n');
    await assert.rejects(
      () => h.engine.recordHostReview({
        connectionId: 'local-mcp',
        taskId: t1.taskId,
        decision: 'accepted',
        note: 'accept after breaking drift',
        candidate: r1.diff?.candidate?.digest,
      }),
      (err) => err?.code === JOB_CODES.promotionReverifyFailed,
    );
    // Source repo a.js MUST remain untouched (zero writes).
    assert.equal(await readFile(join(h.repoPath, 'a.js'), 'utf8'), 'export const A = 1;\n');

    // Case 2: User restores b.js = 1 and adds unrelated file (drifted, but M passes check.mjs!).
    await writeRepoFile(h.repoPath, 'b.js', 'export const B = 1;\n');
    await writeRepoFile(h.repoPath, 'notes.txt', 'harmless drift\n');
    const revOk = await h.engine.recordHostReview({
      connectionId: 'local-mcp',
      taskId: t1.taskId,
      decision: 'accepted',
      note: 'accept after safe drift',
      candidate: r1.diff?.candidate?.digest,
    });
    assert.equal(revOk.promotion.applied, true);
    assert.equal(revOk.promotion.sourceChangedSinceSnapshot, true);
    assert.equal(await readFile(join(h.repoPath, 'a.js'), 'utf8'), 'export const A = 2;\n');
    assert.equal(await readFile(join(h.repoPath, 'notes.txt'), 'utf8'), 'harmless drift\n');
  } finally {
    await h.close();
  }
});

test('T-MIGRATE-WORKER: legacy project Worker defaults never override the isolation selector', async () => {
  const h = await createRealEngineHarness({ files: { 'f.txt': 'source\n' }, onFollowup: async () => 'ok' });
  const data = await makeTempDir('tb-project-worker-');
  try {
    const projectPath = h.repoPath;
    const legacy = validSettings({ execution: { sandboxMode: FULL_WORKER_SANDBOX_MODE } });
    // A 1.9.7 Worker-only project override had this field even with no project mode selector.
    const worker = { ...legacy.worker, reasoningEffort: 'low', isolation: 'shared' };
    legacy.projectOverrides = { [projectPath]: { worker } };
    await writeFile(join(data, 'settings.json'), JSON.stringify(legacy));
    const service = new SettingsService(data);
    const migrated = await service.read();
    const assertMode = async (snapshot, mode) => {
      assert.equal(resolveWorkerIsolation(snapshot, projectPath), mode);
      assert.equal(resolveEffectiveConfig(snapshot, { projectPath }).worker.isolation, mode);
      assert.equal(previewEffective(snapshot, projectPath).worker.isolation, mode);
      assert.equal((await preflightWorkspace({ settings: snapshot }, { workspacePath: projectPath })).isolation, mode);
    };
    const block = Object.values(migrated.projectOverrides)[0];
    assert.equal(block.worker.reasoningEffort, 'low');
    assert.equal(Object.hasOwn(block.worker, 'isolation'), false);
    assert.equal(Object.hasOwn(block, 'isolation'), false);
    await assertMode(migrated, 'isolated');
    await assertMode({ ...migrated, projectOverrides: legacy.projectOverrides }, 'isolated');
    await assertMode(await new SettingsService(data).read(), 'isolated');
    h.engine.settings = service;
    const job = await h.engine.start({ workspacePath: projectPath, prompt: 'inspect the slot' });
    const result = await h.waitForSettled(job.taskId);
    assert.equal(result.isolation, 'isolated');
    assert.notEqual(result.executionWorkspacePath, projectPath);
    await service.applyIsolationMigrationAction('revert-shared');
    await assertMode(await new SettingsService(data).read(), 'shared');
    const freshWorker = { ...worker };
    delete freshWorker.isolation;
    const setOverride = async (override) => {
      const current = await service.read();
      return await service.replaceConfiguration({
        ...current,
        projectOverrides: { ...current.projectOverrides, [projectPath]: override },
      });
    };
    await assertMode(await setOverride({ worker: freshWorker }), 'shared');
    await assertMode(await setOverride({ worker, isolation: 'isolated' }), 'isolated');
    await assertMode(await setOverride({ worker, isolation: 'shared' }), 'shared');
  } finally {
    await h.close();
    await cleanupDirs(data);
  }
});

test('D7 upgrade migration: switches unrestricted 1.9.6 shared once with banner & notice, preserves workspace-write ceilings without escalation', async () => {
  const root = await makeTempDir('tb-m3-d7-');
  try {
    const repoRestricted = join(root, 'repo-restricted');
    const repoOpen = join(root, 'repo-open');
    await initRealRepo(repoRestricted, { 'f.txt': 'r\n' });
    await initRealRepo(repoOpen, { 'f.txt': 'o\n' });

    // Case A: 1.9.6 document with global danger-full-access + worker.isolation='shared' + one restricted project override.
    const dataA = join(root, 'data-a');
    await mkdir(dataA, { recursive: true });
    const base196 = validSettings({
      delegationEnabled: true,
      worker: { isolation: 'shared' },
      execution: { sandboxMode: FULL_WORKER_SANDBOX_MODE },
      projectOverrides: {
        [repoRestricted]: { sandboxMode: WORKSPACE_WRITE_SANDBOX_MODE, worker: validSettings().worker },
      },
    });
    // Strip 2.0 fields to simulate a genuine 1.9.6 settings.json on disk.
    delete base196.isolation;
    delete base196.isolationMigratedAt;
    delete base196.isolationMigration;
    await writeFile(join(dataA, 'settings.json'), JSON.stringify(base196, null, 2));

    const svcA = new SettingsService(dataA);
    const migratedA = await svcA.read();
    assert.equal(migratedA.worker.isolation, 'isolated');
    assert.ok(typeof migratedA.isolationMigratedAt === 'string' && migratedA.isolationMigratedAt.length > 0);
    assert.equal(migratedA.isolationMigration.outcome, 'switched-to-isolated');
    assert.equal(migratedA.isolationMigration.bannerDismissed, false);
    assert.equal(migratedA.isolationMigration.noticePending, true);
    // Restricted project MUST be pinned to 'shared' (no silent escalation, no surprise refusal).
    assert.equal(resolveWorkerIsolation(migratedA, repoRestricted), 'shared');
    assert.equal(resolveWorkerIsolation(migratedA, repoOpen), 'isolated');

    // First dispatch consumes `notices: ['isolation-default-switched']` ONCE; second dispatch gets none.
    const h = await createRealEngineHarness({
      files: { 'a.txt': 'hello\n' },
      onFollowup: async () => 'ok',
    });
    try {
      // Point harness engine settings at svcA so start() consumes the one-time notice.
      h.engine.settings = svcA;
      const first = await h.engine.start({
        workspacePath: h.repoPath,
        title: 'first post-migration',
        prompt: 'hi',
      });
      await h.waitForSettled(first.taskId);
      assert.deepEqual(first.notices, ['isolation-default-switched']);

      const second = await h.engine.start({
        workspacePath: h.repoPath,
        title: 'second post-migration',
        prompt: 'hi again',
      });
      await h.waitForSettled(second.taskId);
      assert.equal(second.notices, undefined);

      // One-click revert to shared via user-plane route -> survives restart and NEVER re-migrates!
      const routesA = wrapUserPlaneRoutes({ settings: svcA, engine: h.engine, dataDir: dataA });
      const migRoute = routesA.find((r) => r.path === '/api/dsh-delegate/isolation/migration-action');
      const revertResp = await migRoute.fetch(new Request('http://localhost/api/dsh-delegate/isolation/migration-action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'revert-shared' }),
      }));
      assert.equal(revertResp.status, 200);
      const revertBody = await revertResp.json();
      assert.equal(revertBody.settings.worker.isolation, 'shared');
      assert.equal(revertBody.settings.isolationMigration.bannerDismissed, true);

      // Reload from disk in a brand-new SettingsService -> stays `shared` forever!
      const reloadedA = await new SettingsService(dataA).read();
      assert.equal(reloadedA.worker.isolation, 'shared');
      assert.equal(reloadedA.isolationMigration.bannerDismissed, true);
    } finally {
      await h.close();
    }

    // Case B: 1.9.6 document with global `execution.sandboxMode === 'workspace-write'` -> MUST stay `shared`!
    const dataB = join(root, 'data-b');
    await mkdir(dataB, { recursive: true });
    await writeFile(join(dataB, 'settings.json'), JSON.stringify({
      ...base196,
      execution: { ...base196.execution, sandboxMode: WORKSPACE_WRITE_SANDBOX_MODE },
      projectOverrides: { [repoOpen]: { worker: validSettings().worker } },
    }, null, 2));
    const migratedB = await new SettingsService(dataB).read();
    assert.equal(resolveWorkerIsolation(migratedB, repoOpen), 'shared');
    assert.equal(migratedB.worker.isolation, 'shared');
    assert.equal(migratedB.execution.sandboxMode, WORKSPACE_WRITE_SANDBOX_MODE);
    assert.equal(migratedB.isolationMigration.outcome, 'kept-shared-restricted');
    assert.equal(migratedB.isolationMigration.bannerDismissed, false);
    assert.equal(migratedB.isolationMigration.noticePending, false);
  } finally {
    await cleanupDirs(root);
  }
});

test('User-plane isolation cleanup routes & M3 client projections work end-to-end', async () => {
  const h = await createRealEngineHarness({
    files: { 'a.txt': 'hello\n' },
    onFollowup: async ({ cwd }) => {
      await writeRepoFile(cwd, 'a.txt', 'hello world\n');
      return 'done';
    },
  });
  try {
    const t = await h.engine.start({
      workspacePath: h.repoPath,
      title: 'cleanup test',
      prompt: 'edit a.txt',
    });
    const view = await h.waitForSettled(t.taskId);
    assert.equal(view.state, TASK_STATES.awaitingHostReview);

    const routes = wrapUserPlaneRoutes({
      settings: h.settings,
      engine: h.engine,
      history: h.history,
      dataDir: h.dataDir,
    });
    const getSlotsRoute = routes.find((r) => r.path === '/api/dsh-delegate/isolation/slots');
    const delSlotRoute = routes.find((r) => r.path === '/api/dsh-delegate/isolation/slots/delete');
    const delStoreRoute = routes.find((r) => r.path === '/api/dsh-delegate/isolation/store/delete');

    const listedResp = await getSlotsRoute.fetch(new Request('http://localhost/api/dsh-delegate/isolation/slots'));
    assert.equal(listedResp.status, 200);
    const listed = await listedResp.json();
    assert.equal(listed.repositories.length, 1);
    const repoEntry = listed.repositories[0];
    assert.equal(repoEntry.storeExists, true);
    assert.equal(repoEntry.slots.length, 1);
    assert.equal(repoEntry.slots[0].slotId, 'slot-1');

    // Delete idle slot -> slot removed, Store still exists!
    const delSlotResp = await delSlotRoute.fetch(new Request('http://localhost/api/dsh-delegate/isolation/slots/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoDir: repoEntry.repoDir, slotId: 'slot-1' }),
    }));
    assert.equal(delSlotResp.status, 200);
    assert.equal(await stat(view.executionWorkspacePath).then(() => true).catch(() => false), false);
    assert.equal(await stat(view.placement.storePath).then(() => true).catch(() => false), true);

    // Deleting Store without `confirm: true` is rejected with 400.
    const noConfirmResp = await delStoreRoute.fetch(new Request('http://localhost/api/dsh-delegate/isolation/store/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoDir: repoEntry.repoDir }),
    }));
    assert.equal(noConfirmResp.status, 400);

    // S3 guardrail: deleting Store while an unreviewed sealed candidate exists is refused (409).
    const blockedStoreResp = await delStoreRoute.fetch(new Request('http://localhost/api/dsh-delegate/isolation/store/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoDir: repoEntry.repoDir, confirm: true }),
    }));
    assert.equal(blockedStoreResp.status, 409);

    // After the delivery is reviewed/settled, deleting Store with `confirm: true` removes the whole repo directory.
    await h.engine.recordHostReview({
      connectionId: 'local-mcp',
      taskId: t.taskId,
      decision: 'changes-requested',
      note: 'dismissed before store cleanup',
    });
    const delStoreResp = await delStoreRoute.fetch(new Request('http://localhost/api/dsh-delegate/isolation/store/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repoDir: repoEntry.repoDir, confirm: true }),
    }));
    assert.equal(delStoreResp.status, 200);
    assert.equal(await stat(repoEntry.repoDir).then(() => true).catch(() => false), false);

    // Client projections & defaults checks.
    assert.equal(DEFAULT_ISOLATION, 'isolated');
    assert.equal(ISOLATION_LABELS.isolated, '隔离工作区（审查后并入）');
    assert.equal(defaultDraft().worker.isolation, 'isolated');
    const draftProblems = precheckDraft({
      ...defaultDraft(),
      isolation: { ...defaultDraft().isolation, carryPaths: ['.env'] },
    });
    assert.ok(draftProblems.some((p) => p.includes('.env')));
    const progress = taskProgress({
      state: 'running',
      phase: 'isolation-env-setup',
      placement: { envSetupRequired: true, envSetupNote: '正在隔离区建立环境（仅首次）' },
    });
    assert.match(progress.headline, /正在隔离区建立环境（仅首次）/u);
  } finally {
    await h.close();
  }
});
