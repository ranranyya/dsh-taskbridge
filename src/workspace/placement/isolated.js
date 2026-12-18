// IsolatedPlacement: TaskBridge 2.0 isolated workspace lifecycle strategy
// (`prepare`, `seal`, `buildReviewDiff`, `promote`, `release`, plus slot/tx inspection).

import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { recordedPathIsMasked } from '../../jobs/continuation-identity.js';
import { resolveIsolationConfig } from '../../config/settings.js';
import { LOCK_CODES, WorkspaceError } from '../locks.js';
import {
  PLACEMENT_CODES,
  PlacementError,
  deleteStoreRef,
  ensureStore,
  formatAlternatesLine,
  hasTreeObject,
  locateRepoDir,
  readStoreRef,
  runGitRaw,
  withStoreAccess,
  writeStoreRef,
} from './store.js';
import { parsePorcelainPathsZ, snapshotWorkingTree } from './tree-snapshot.js';
import { SlotPool } from './slots.js';
import { buildStoreReviewDiff } from './review-diff.js';
import {
  APPLY_PATCH_ARGS, buildVerifiedPatch, parseMergeTreeZ, promoteCandidate, readPromotionTx, readPromotionTxSync,
} from './promote.js';
import {
  computeSlotLockDigests,
  copyCarryPathsToSlot,
  diffLockDigests,
  normalizeCarryPathsStrict,
  runSlotSetupCommand,
} from './carry-and-env.js';

const SOURCE_SNAPSHOT_QUEUES = new Map();

function serializeSourceSnapshot(sourcePath, fn) {
  const key = process.platform === 'win32' ? String(sourcePath).toLowerCase() : String(sourcePath);
  const tail = SOURCE_SNAPSHOT_QUEUES.get(key) ?? Promise.resolve();
  const run = tail.then(fn, fn);
  SOURCE_SNAPSHOT_QUEUES.set(key, run.then(() => undefined, () => undefined));
  return run;
}

export class IsolatedPlacement {
  /**
   * @param {object} deps - `{ locks, dataDir, slotPool, settings, placementOptions }`.
   */
  constructor(deps = {}) {
    this.mode = 'isolated';
    this.deps = deps;
    this.locks = deps.locks ?? null;
    this.slotPool = deps.slotPool instanceof SlotPool ? deps.slotPool : new SlotPool();
    if (this.locks) this.slotPool.locks = this.locks;
  }

  /**
   * Extract optional hidden isolation settings (slotRoot, limits, maxSlotsPerRepo).
   * @param {object} [task] - task record or override bag.
   * @returns {Promise<object>}
   */
  async resolveOptions(task = null) {
    const injected = this.deps?.placementOptions ?? {};
    let settingsSnapshot = null;
    if (this.deps?.settings) {
      try {
        settingsSnapshot = typeof this.deps.settings.read === 'function'
          ? await this.deps.settings.read()
          : this.deps.settings;
      } catch {
        settingsSnapshot = null;
      }
    }
    const iso = resolveIsolationConfig(settingsSnapshot, task?.sourcePath ?? null);
    const effectiveIso = task?.effective?.isolation ?? null;
    const maxParallelism = task?.effective?.worker?.maxParallelism ?? 1;
    const configuredMaxSlots = injected.maxSlotsPerRepo
      ?? effectiveIso?.maxSlotsPerRepo
      ?? iso.maxSlotsPerRepo
      ?? 1;
    const rawCarryPaths = injected.carryPaths ?? effectiveIso?.carryPaths ?? iso.carryPaths ?? [];
    const carryPaths = normalizeCarryPathsStrict(rawCarryPaths);
    const setupCommand = injected.setupCommand !== undefined
      ? injected.setupCommand
      : (effectiveIso?.setupCommand !== undefined ? effectiveIso.setupCommand : iso.setupCommand);
    const reverifyOnSourceDrift = injected.reverifyOnSourceDrift !== undefined
      ? injected.reverifyOnSourceDrift === true
      : (effectiveIso?.reverifyOnSourceDrift !== undefined
        ? effectiveIso.reverifyOnSourceDrift === true
        : iso.reverifyOnSourceDrift === true);
    return {
      dataDir: injected.dataDir ?? this.deps?.dataDir ?? null,
      configuredSlotRoot: injected.slotRoot ?? effectiveIso?.slotRoot ?? iso.slotRoot ?? null,
      maxSlots: Math.max(1, Math.min(maxParallelism, configuredMaxSlots)),
      carryPaths,
      setupCommand: typeof setupCommand === 'string' && setupCommand.trim() !== '' ? setupCommand.trim() : null,
      reverifyOnSourceDrift,
      limits: {
        maxUntrackedFileBytes: effectiveIso?.maxUntrackedFileBytes ?? iso.maxUntrackedFileBytes,
        maxUntrackedTotalBytes: effectiveIso?.maxUntrackedTotalBytes ?? iso.maxUntrackedTotalBytes,
        ...(injected.limits ?? {}),
      },
      probeWritable: injected.probeWritable,
      baseKeyOverride: injected.baseKeyOverride,
      beforeApply: injected.beforeApply,
      applyPatch: injected.applyPatch,
      afterOriginSnapshot: injected.afterOriginSnapshot,
      processReaper: injected.processReaper,
      setupCommandRunner: injected.setupCommandRunner,
    };
  }

  // Journal each validated destination before copying, including for drift
  // verification. A failed batch must not leak ignored files to the next job.
  async copySlotFiles(sourcePath, slotPath, paths, repoDir, slotId) {
    let started = false;
    try {
      return await copyCarryPathsToSlot(sourcePath, slotPath, paths, {
        beforeWrite: async (pending) => {
          await this.slotPool.recordCarriedPaths(repoDir, slotId, pending);
          started = true;
        },
      });
    } catch (error) {
      if (started) await this.slotPool.rollbackCarryCopy(repoDir, slotId);
      throw error;
    }
  }

  /**
   * Prepare carried files and evaluate/run D3 environment setup on a leased slot.
   * @param {object} storeInfo
   * @param {string} slotId
   * @param {string} slotPath
   * @param {object} cfg
   * @param {object} [options]
   */
  async prepareCarryAndEnvironment(storeInfo, slotId, slotPath, cfg, options = {}) {
    const carryList = normalizeCarryPathsStrict(options.carryPaths ?? cfg.carryPaths ?? []);
    const carried = await this.copySlotFiles(storeInfo.sourcePath, slotPath, carryList, storeInfo.repoDir, slotId);

    const slotEntry = await this.slotPool.getSlot(storeInfo.repoDir, slotId);
    const currentLockDigests = await computeSlotLockDigests(slotPath);
    const lockDiff = diffLockDigests(slotEntry?.lockDigests ?? null, currentLockDigests);
    const firstUse = slotEntry?.envReady !== true;
    const envSetupNeeded = firstUse || lockDiff.changed;
    const envSetupReason = firstUse ? 'first-use' : (lockDiff.changed ? 'lockfiles-changed' : null);

    let envSetupRequired = false;
    let envSetupStatus = 'ready';
    let envSetupNote = null;
    let pendingLockDigests = null;

    if (envSetupNeeded) {
      if (cfg.setupCommand) {
        envSetupStatus = 'running-setup-command';
        envSetupNote = '正在隔离区建立环境（仅首次）';
        await options.onEnvSetupStart?.({
          slotId,
          slotPath,
          reason: envSetupReason,
          changedLockFiles: lockDiff.changedFiles,
          mode: 'setup-command',
          note: envSetupNote,
        });
        const runner = typeof cfg.setupCommandRunner === 'function' ? cfg.setupCommandRunner : runSlotSetupCommand;
        await runner(slotPath, cfg.setupCommand, { signal: options.signal });
        await this.slotPool.updateSlotEnvironment(storeInfo.repoDir, slotId, {
          envReady: true,
          lockDigests: currentLockDigests,
        });
        envSetupStatus = 'ready';
        envSetupRequired = false;
      } else {
        envSetupRequired = true;
        envSetupStatus = 'worker-managed';
        envSetupNote = firstUse ? '正在隔离区建立环境（仅首次）' : '依赖锁文件已变化，正在隔离区更新环境';
        pendingLockDigests = currentLockDigests;
      }
    }

    return {
      carryPaths: carryList,
      carriedDigests: carried.carriedDigests,
      carriedMissing: carried.missingPaths,
      envSetupRequired,
      envSetupReason,
      envSetupStatus,
      envSetupNote,
      changedLockFiles: lockDiff.changedFiles,
      pendingLockDigests,
    };
  }

  /**
   * Prepare an isolated slot for a new task (Spec §5.5, K1/K2):
   *  1. Ensure Store (pure-file LFS/shallow/partial probe + slotRoot separation + linked worktree objects).
   *  2. Lease an idle slot (raises `WORKSPACE_BUSY` if occupied).
   *  3. Briefly lock source `S` to snapshot `B` (zero-touch plumbing) and pin `refs/taskbridge/base/<taskId>`, then release `S` lock.
   *  4. Reset slot to `B` (`checkout -f --detach B` + `clean -fd`).
   * @param {object} task - pending task record (`taskId`, `sourcePath`, `effective`).
   * @param {object} [options] - `{ signal, beforeSourceSnapshot }`.
   * @returns {Promise<{ executionPath: string, facts: object, storeInfo: object }>}
   */
  async prepare(task, options = {}) {
    const source = options.sourcePath ?? task.sourcePath;
    const work = () => this.prepareInStore(task, options);
    return source && !recordedPathIsMasked(source) ? withStoreAccess(source, false, work) : work();
  }

  async prepareInStore(task, options = {}) {
    const signal = options.signal;
    const cfg = await this.resolveOptions(task);
    const storeInfo = await ensureStore(task.sourcePath, {
      dataDir: cfg.dataDir,
      configuredSlotRoot: cfg.configuredSlotRoot,
      probeWritable: cfg.probeWritable,
      baseKeyOverride: cfg.baseKeyOverride,
      signal,
    });

    const leaseOwner = options.leaseOwner ?? task.taskId;
    const leased = await this.slotPool.leaseSlot(storeInfo, leaseOwner, {
      maxSlots: cfg.maxSlots,
      preferredSlotId: options.preferredSlotId ?? null,
      processReaper: options.processReaper ?? cfg.processReaper,
      signal,
    });

    let baseSnap;
    const carryList = normalizeCarryPathsStrict(options.carryPaths ?? cfg.carryPaths ?? []);
    try {
      // Briefly acquire path mutex on S ONLY for baseline snapshot (+ optional expectedBaselineDigest check).
      // Serialize concurrent isolated snapshot entries on the same repo so dual-slot submissions never
      // collide on the transient ~50ms snapshot mutex while still refusing when an external shared job holds S.
      let sourceBaselineDigest = null;
      await serializeSourceSnapshot(storeInfo.sourcePath, async () => {
        const sourceLease = this.locks
          ? this.locks.acquire(storeInfo.sourcePath, { taskId: task.taskId, explicitRelease: true })
          : null;
        try {
          if (typeof options.beforeSourceSnapshot === 'function') {
            sourceBaselineDigest = await options.beforeSourceSnapshot(storeInfo.sourcePath);
          }
          baseSnap = await snapshotWorkingTree(storeInfo.sourcePath, storeInfo.storePath, {
            kind: 'base',
            id: task.taskId,
            carryPaths: carryList,
            limits: cfg.limits,
            signal,
          });
          await writeStoreRef(storeInfo.storePath, `refs/taskbridge/base/${task.taskId}`, baseSnap.commit, { signal });
        } finally {
          if (sourceLease) this.locks.release(storeInfo.sourcePath, sourceLease.nonce);
        }
      });

      const reset = await this.slotPool.resetSlotToCommit(storeInfo, leased.slotId, baseSnap.commit, {
        processReaper: options.processReaper ?? cfg.processReaper,
        signal,
      });
      const envAndCarry = await this.prepareCarryAndEnvironment(
        storeInfo,
        leased.slotId,
        leased.slotPath,
        cfg,
        { ...options, carryPaths: carryList },
      );
      const facts = {
        mode: 'isolated',
        repoKey: storeInfo.repoKey,
        storePath: storeInfo.storePath,
        slotId: leased.slotId,
        slotPath: leased.slotPath,
        slotGeneration: reset.slotGeneration,
        base: baseSnap.commit,
        sourceHead: baseSnap.head,
        sourceBaselineDigest,
        candidateCommit: null,
        sensitiveTouched: [],
        unsupportedPaths: [],
        snapshotSkipped: baseSnap.snapshotSkipped,
        carriedTouched: [],
        carryPaths: envAndCarry.carryPaths,
        reverifyOnSourceDrift: cfg.reverifyOnSourceDrift,
        carriedDigests: envAndCarry.carriedDigests,
        envSetupRequired: envAndCarry.envSetupRequired,
        envSetupReason: envAndCarry.envSetupReason,
        envSetupStatus: envAndCarry.envSetupStatus,
        envSetupNote: envAndCarry.envSetupNote,
        changedLockFiles: envAndCarry.changedLockFiles,
        pendingLockDigests: envAndCarry.pendingLockDigests,
        boundaryViolations: [],
        boundaryWarnings: [],
        promotion: null,
      };

      return {
        executionPath: leased.slotPath,
        facts,
        storeInfo,
      };
    } catch (error) {
      await this.slotPool.releaseSlot(storeInfo.repoDir, leased.slotId, leaseOwner).catch(() => {});
      throw error;
    }
  }

  /**
   * Continue in-place inside a managed multi-stage run's leased slot without resetting it (Spec §4.2, K10).
   * Preserves `runPlacement.base` (B₀) so final review and final promotion cover all stages `B₀..T_N`.
   * @param {object} task - pending stage task record.
   * @param {object} runPlacement - `{ repoKey, storePath, slotId, slotPath, slotGeneration, base, sourceHead, leaseOwner }`.
   * @param {{ taskId?: string, candidate?: string } | null} previousStage - immediately preceding stage receipt.
   * @param {object} [options] - `{ signal }`.
   * @returns {Promise<{ executionPath: string, facts: object, storeInfo: object }>}
   */
  async continueInPlace(task, runPlacement, previousStage = null, options = {}) {
    const signal = options.signal;
    if (!runPlacement || runPlacement.mode !== 'isolated' || !runPlacement.slotId || !runPlacement.base) {
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'managed run isolated placement is incomplete', {});
    }
    const cfg = await this.resolveOptions(task);
    const storeInfo = await ensureStore(task.sourcePath, {
      dataDir: cfg.dataDir,
      configuredSlotRoot: cfg.configuredSlotRoot,
      probeWritable: cfg.probeWritable,
      baseKeyOverride: cfg.baseKeyOverride,
      signal,
    });
    const leaseOwner = runPlacement.leaseOwner ?? task.runId ?? task.taskId;
    const ownsLease = await this.slotPool.isSlotLeasedBy(storeInfo.repoDir, runPlacement.slotId, leaseOwner);
    if (!ownsLease) {
      throw new PlacementError(
        PLACEMENT_CODES.slotUnavailable,
        `managed run no longer holds occupancy lease on isolated slot ${runPlacement.slotId}`,
        { slotId: runPlacement.slotId, leaseOwner },
      );
    }
    const slotEntry = await this.slotPool.getSlot(storeInfo.repoDir, runPlacement.slotId);
    if (!slotEntry || slotEntry.state !== 'leased' || slotEntry.slotGeneration !== runPlacement.slotGeneration) {
      throw new PlacementError(
        PLACEMENT_CODES.slotUnavailable,
        `isolated slot ${runPlacement.slotId} was rebuilt or drifted since the run started`,
        {
          slotId: runPlacement.slotId,
          expectedGeneration: runPlacement.slotGeneration,
          actualGeneration: slotEntry?.slotGeneration ?? null,
        },
      );
    }
    if (previousStage?.taskId && slotEntry.lastSealedTaskId !== previousStage.taskId) {
      throw new PlacementError(
        PLACEMENT_CODES.slotUnavailable,
        'isolated slot does not match the immediately preceding sealed stage',
        {
          slotId: runPlacement.slotId,
          expectedSealedTaskId: previousStage.taskId,
          actualSealedTaskId: slotEntry.lastSealedTaskId ?? null,
        },
      );
    }
    const slotPath = slotEntry.slotPath ?? runPlacement.slotPath ?? join(storeInfo.repoDir, runPlacement.slotId);
    const facts = {
      mode: 'isolated',
      repoKey: storeInfo.repoKey,
      storePath: storeInfo.storePath,
      slotId: runPlacement.slotId,
      slotPath,
      slotGeneration: slotEntry.slotGeneration,
      base: runPlacement.base,
      sourceHead: runPlacement.sourceHead ?? null,
      sourceBaselineDigest: runPlacement.sourceBaselineDigest ?? null,
      candidateCommit: null,
      sensitiveTouched: [],
      unsupportedPaths: [],
      snapshotSkipped: [],
      carriedTouched: [],
      carryPaths: runPlacement.carryPaths ?? cfg.carryPaths,
      reverifyOnSourceDrift: runPlacement.reverifyOnSourceDrift ?? cfg.reverifyOnSourceDrift,
      carriedDigests: runPlacement.carriedDigests ? { ...runPlacement.carriedDigests } : {},
      boundaryViolations: runPlacement.boundaryViolations ?? [],
      boundaryWarnings: [],
      promotion: null,
    };
    return { executionPath: slotPath, facts, storeInfo };
  }

  /**
   * Resolve whether a parent isolated task is stalled on `JOB_PROMOTION_CONFLICT` with a pinned `conflictO`
   * (reads both `parentPlacement.promotion` and Store's `refs/taskbridge/conflict/<parentTaskId>`).
   * @param {string} parentTaskId - parent task id.
   * @param {object | null} parentPlacement - parent placement metadata.
   * @param {{ sourcePath?: string, slotPath?: string, signal?: AbortSignal }} [context]
   * @returns {Promise<{ conflictBase: string | null, conflictingPaths: string[], storePath: string | null }>}
   */
  async resolveConflictBase(parentTaskId, parentPlacement, context = {}) {
    const cfg = await this.resolveOptions(null);
    const repoDir = await locateRepoDir({
      storePath: parentPlacement?.storePath,
      slotPath: context.slotPath ?? parentPlacement?.slotPath,
      sourcePath: context.sourcePath,
      repoKey: parentPlacement?.repoKey,
      dataDir: cfg.dataDir,
      configuredSlotRoot: cfg.configuredSlotRoot,
    });
    const storePath = repoDir ? join(repoDir, 'store.git') : null;
    const promo = parentPlacement?.promotion ?? null;
    if (promo?.state === 'conflict' && promo.resumable === false) {
      throw new PlacementError(PLACEMENT_CODES.promotionConflict, 'resolve the landing collision in the source and retry acceptance', { resumable: false });
    }
    const conflictingPaths = Array.isArray(promo?.conflictingPaths) ? [...promo.conflictingPaths] : [];
    if (promo?.state === 'conflict' && typeof promo.conflictO === 'string' && /^[0-9a-f]{40}$/u.test(promo.conflictO)) {
      const pinned = storePath && await readStoreRef(storePath, 'refs/taskbridge/conflict/' + parentTaskId, { signal: context.signal });
      if (pinned !== promo.conflictO) {
        throw new PlacementError(PLACEMENT_CODES.promotionBaseLost, 'conflict base missing or superseded, retry review', { resumable: false });
      }
      return { conflictBase: promo.conflictO, conflictingPaths, storePath };
    }
    if (storePath && typeof parentTaskId === 'string' && parentTaskId !== '') {
      const refSha = await readStoreRef(storePath, `refs/taskbridge/conflict/${parentTaskId}`, { signal: context.signal });
      if (refSha) {
        return { conflictBase: refSha, conflictingPaths, storePath };
      }
    }
    return { conflictBase: null, conflictingPaths: [], storePath };
  }

  /**
   * Resume a parent isolated task in its original slot (`continueFromTaskId`, Spec §4.2, K1, §7.5 E27/E32).
   *  - Normal continuation: leases the parent slot, preserves in-place working tree if still matching
   *    `lastSealedTaskId === parentTaskId` and generation, otherwise restores from Store `parentFacts.candidateCommit`;
   *    keeps `base = options.baseOverride ?? parentFacts.base`.
   *  - Conflict continuation (`options.conflictBase` = `conflictO`): checks out `conflictO` as the slot starting point
   *    (preserving user-added files like `user-only.txt`), three-way merges Worker non-conflicting edits + conflict
   *    markers via a disposable `tempObjDir` (zero Store pollution), and sets `facts.base = conflictBase`!
   * @param {object} task - pending follow-up task record.
   * @param {object | null} parentFacts - parent task's placement metadata.
   * @param {object} [options] - `{ signal, leaseOwner, conflictBase, conflictingPaths, baseOverride, processReaper }`.
   * @returns {Promise<{ executionPath: string, facts: object, storeInfo: object }>}
   */
  async resume(task, parentFacts, options = {}) {
    const source = options.sourcePath ?? task.sourcePath;
    const work = () => this.resumeInStore(task, parentFacts, options);
    return source && !recordedPathIsMasked(source) ? withStoreAccess(source, false, work) : work();
  }

  async resumeInStore(task, parentFacts, options = {}) {
    if (!parentFacts?.candidateCommit) {
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'parent has no sealed candidate, submit a new task', {});
    }
    const signal = options.signal;
    const cfg = await this.resolveOptions(task);
    const storeInfo = await ensureStore(task.sourcePath, {
      dataDir: cfg.dataDir,
      configuredSlotRoot: cfg.configuredSlotRoot,
      probeWritable: cfg.probeWritable,
      baseKeyOverride: cfg.baseKeyOverride,
      signal,
    });
    const preferredSlotId = parentFacts?.slotId ?? 'slot-1';
    const leaseOwner = options.leaseOwner ?? task.taskId;
    const alreadyOwned = await this.slotPool.isSlotLeasedBy(storeInfo.repoDir, preferredSlotId, leaseOwner);
    const leased = await this.slotPool.leaseSlot(storeInfo, leaseOwner, {
      maxSlots: cfg.maxSlots,
      preferredSlotId,
      processReaper: options.processReaper ?? cfg.processReaper,
      signal,
    });

    try {
      let slotGeneration = leased.slotGeneration;
      const conflictBase = typeof options.conflictBase === 'string' && /^[0-9a-f]{40}$/u.test(options.conflictBase)
        ? options.conflictBase
        : null;
      let effectiveBase = options.baseOverride ?? parentFacts?.base ?? null;
      const previous = parentFacts?.conflictContext;
      const parentTaskId = task.continueFromTaskId;
      const chain = {
        rootFinalTaskId: previous?.rootFinalTaskId ?? previous?.parentTaskId ?? parentTaskId,
        parentTaskId,
        conflictTaskIds: previous?.conflictTaskIds ?? (previous?.parentTaskId ? [previous.parentTaskId] : []),
      };
      // Ordinary changes-requested rework retains the original final-review
      // anchor but has no new merge markers or conflict ref of its own.
      let conflictContext = previous && task.finalConflictResume
        ? { ...chain, parentCandidate: parentFacts.candidateCommit, conflictingPaths: [] }
        : null;
      let needsResetForResume = false;

      if (conflictBase !== null) {
        // Conflict continuation (Spec §7.5, E27, E32):
        // 1. Validate parentBase, conflictO, and parentT exist in Store.
        const parentBase = parentFacts?.base;
        const parentCandidate = parentFacts?.candidateCommit;
        const [hasBase, hasConflictO, hasParentT] = await Promise.all([
          hasTreeObject(storeInfo.storePath, parentBase, { signal }),
          hasTreeObject(storeInfo.storePath, conflictBase, { signal }),
          hasTreeObject(storeInfo.storePath, parentCandidate, { signal }),
        ]);
        if (!hasBase || !hasConflictO || !hasParentT) {
          throw new PlacementError(
            PLACEMENT_CODES.promotionBaseLost,
            'required Store objects for conflict continuation are missing',
            { hasBase, hasConflictO, hasParentT },
          );
        }

        // 2. Check out `conflictO` into the slot first so every user-added file (e.g. `user-only.txt`)
        //    and non-conflicting user edit is preserved intact in the slot working tree.
        const reset = await this.slotPool.resetSlotToCommit(storeInfo, leased.slotId, conflictBase, {
          processReaper: options.processReaper ?? cfg.processReaper,
          signal,
        });
        slotGeneration = reset.slotGeneration;

        // 3. Three-way merge `parentBase -> conflictO` and `parentBase -> parentT` inside a disposable
        //    `tempObjDir` (zero conflict-tree pollution in permanent Store), then apply the `conflictO..mergedTree`
        //    delta onto the slot working tree to bring in Worker non-conflicting changes + conflict markers!
        const tempObjDir = join(tmpdir(), `tb-cresume-${process.pid}-${randomBytes(8).toString('hex')}`);
        let reportedConflicts = Array.isArray(options.conflictingPaths) ? [...options.conflictingPaths] : [];
        try {
          await mkdir(join(tempObjDir, 'info'), { recursive: true });
          await writeFile(
            join(tempObjDir, 'info', 'alternates'),
            Buffer.from(formatAlternatesLine(join(storeInfo.storePath, 'objects')), 'utf8'),
          );
          const mergeEnv = { GIT_OBJECT_DIRECTORY: tempObjDir };
          const mergeRes = await runGitRaw(
            [
              '--git-dir', storeInfo.storePath,
              '-c', 'core.quotepath=false',
              'merge-tree', '--write-tree', '--name-only', '-z',
              `--merge-base=${parentBase}`,
              conflictBase,
              parentCandidate,
            ],
            { env: mergeEnv, signal },
          );
          if (mergeRes.code !== 0 && mergeRes.code !== 1) {
            throw new PlacementError(
              PLACEMENT_CODES.promotionFailed,
              'git merge-tree failed while preparing conflict continuation slot',
              { exitCode: mergeRes.code, stderr: String(mergeRes.stderr ?? '').trim().slice(0, 300) },
            );
          }
          const parsed = parseMergeTreeZ(mergeRes.stdout);
          if (parsed.conflictingPaths.length > 0) {
            reportedConflicts = parsed.conflictingPaths;
          }
          const mergedTreeSha = parsed.tree;
          if (!mergedTreeSha || !/^[0-9a-f]{40}$/u.test(mergedTreeSha)) {
            throw new PlacementError(
              PLACEMENT_CODES.promotionFailed,
              'merge-tree produced no valid tree while preparing conflict continuation slot',
              {},
            );
          }
          const patch = await buildVerifiedPatch(storeInfo.storePath, conflictBase, mergedTreeSha, tempObjDir, signal);
          if (patch.length > 0) {
            const applyRes = await runGitRaw(
              ['-C', leased.slotPath, ...APPLY_PATCH_ARGS],
              { stdin: patch, signal },
            );
            if (applyRes.code !== 0) {
              throw new PlacementError(
                PLACEMENT_CODES.promotionFailed,
                'failed to apply conflict continuation overlay onto slot',
                { exitCode: applyRes.code, stderr: String(applyRes.stderr ?? '').trim().slice(0, 300) },
              );
            }
          }
        } finally {
          await rm(tempObjDir, { recursive: true, force: true }).catch(() => {});
        }

        // 4. Pin the new task's base to `conflictO` so diff & next promote anchor on `conflictO`.
        effectiveBase = conflictBase;
        await writeStoreRef(storeInfo.storePath, `refs/taskbridge/base/${task.taskId}`, conflictBase, { signal });
        conflictContext = {
          ...chain,
          conflictBase,
          conflictTaskIds: [...chain.conflictTaskIds, parentTaskId],
          parentCandidate,
          conflictingPaths: reportedConflicts.slice(0, 100),
        };
      } else {
        // Ordinary continuation (or managed rework stage): keep in-place if slot still matches parent seal,
        // otherwise restore slot working tree from immutable Store commit `parentFacts.candidateCommit`.
        needsResetForResume = Boolean(
          parentFacts?.candidateCommit
          && (leased.slotGeneration !== parentFacts.slotGeneration
            || leased.slot.lastSealedTaskId !== task.continueFromTaskId),
        );
        if (needsResetForResume) {
          const reset = await this.slotPool.resetSlotToCommit(storeInfo, leased.slotId, parentFacts.candidateCommit, {
            processReaper: options.processReaper ?? cfg.processReaper,
            signal,
          });
          slotGeneration = reset.slotGeneration;
        }
        if (effectiveBase) {
          await writeStoreRef(storeInfo.storePath, `refs/taskbridge/base/${task.taskId}`, effectiveBase, { signal });
        }
      }

      const carryList = normalizeCarryPathsStrict(options.carryPaths ?? cfg.carryPaths ?? parentFacts?.carryPaths ?? []);
      let carriedDigests = parentFacts?.carriedDigests ? { ...parentFacts.carriedDigests } : {};
      let envAndCarry = {
        carryPaths: carryList,
        carriedDigests,
        envSetupRequired: false,
        envSetupReason: null,
        envSetupStatus: 'ready',
        envSetupNote: null,
        changedLockFiles: [],
        pendingLockDigests: null,
      };
      if (conflictBase !== null || needsResetForResume) {
        envAndCarry = await this.prepareCarryAndEnvironment(
          storeInfo,
          leased.slotId,
          leased.slotPath,
          cfg,
          { ...options, carryPaths: carryList },
        );
        carriedDigests = envAndCarry.carriedDigests;
      } else {
        // Slot kept in-place: still verify whether envReady became false (e.g. after rebuild) or lockfiles drifted.
        const slotEntry = await this.slotPool.getSlot(storeInfo.repoDir, leased.slotId);
        const currentLockDigests = await computeSlotLockDigests(leased.slotPath);
        const lockDiff = diffLockDigests(slotEntry?.lockDigests ?? null, currentLockDigests);
        if (slotEntry?.envReady !== true || lockDiff.changed) {
          if (cfg.setupCommand) {
            const runner = typeof cfg.setupCommandRunner === 'function' ? cfg.setupCommandRunner : runSlotSetupCommand;
            await runner(leased.slotPath, cfg.setupCommand, { signal });
            await this.slotPool.updateSlotEnvironment(storeInfo.repoDir, leased.slotId, {
              envReady: true,
              lockDigests: currentLockDigests,
            });
          } else {
            envAndCarry.envSetupRequired = true;
            envAndCarry.envSetupReason = slotEntry?.envReady !== true ? 'first-use' : 'lockfiles-changed';
            envAndCarry.envSetupStatus = 'worker-managed';
            envAndCarry.envSetupNote = slotEntry?.envReady !== true
              ? '正在隔离区建立环境（仅首次）'
              : '依赖锁文件已变化，正在隔离区更新环境';
            envAndCarry.changedLockFiles = lockDiff.changedFiles;
            envAndCarry.pendingLockDigests = currentLockDigests;
          }
        }
      }

      const facts = {
        mode: 'isolated',
        repoKey: storeInfo.repoKey,
        storePath: storeInfo.storePath,
        slotId: leased.slotId,
        slotPath: leased.slotPath,
        slotGeneration,
        base: effectiveBase,
        sourceHead: parentFacts?.sourceHead ?? null,
        sourceBaselineDigest: parentFacts?.sourceBaselineDigest ?? null,
        candidateCommit: null,
        sensitiveTouched: [],
        unsupportedPaths: [],
        snapshotSkipped: [],
        carriedTouched: [],
        carryPaths: envAndCarry.carryPaths,
        reverifyOnSourceDrift: cfg.reverifyOnSourceDrift,
        carriedDigests,
        envSetupRequired: envAndCarry.envSetupRequired,
        envSetupReason: envAndCarry.envSetupReason,
        envSetupStatus: envAndCarry.envSetupStatus,
        envSetupNote: envAndCarry.envSetupNote,
        changedLockFiles: envAndCarry.changedLockFiles,
        pendingLockDigests: envAndCarry.pendingLockDigests,
        boundaryViolations: parentFacts?.boundaryViolations ?? [],
        boundaryWarnings: [],
        ...(conflictContext ? { conflictContext } : {}),
        promotion: null,
      };
      return {
        executionPath: leased.slotPath,
        facts,
        storeInfo,
      };
    } catch (error) {
      if (!alreadyOwned) {
        await this.slotPool.releaseSlot(storeInfo.repoDir, leased.slotId, leaseOwner).catch(() => {});
      }
      throw error;
    }
  }

  /**
   * Best-effort cleanup of a resolved parent conflict ref after a conflict-continuation task promotes cleanly.
   * @param {string} storePath - bare Store path.
   * @param {string} parentTaskId - parent task id whose conflict was resolved.
   */
  async clearConflictRef(storePath, parentTaskId) {
    if (!storePath || !parentTaskId) return;
    await deleteStoreRef(storePath, `refs/taskbridge/conflict/${parentTaskId}`).catch(() => {});
  }

  /**
   * Seal the slot's final state into an immutable candidate commit `T` in Store (Spec §7.1, K5 step 1).
   * Always starts from `placement.base` (NEVER slot `HEAD`) and captures files committed by the Worker
   * into the slot via `diff --name-only -z --no-renames <base> HEAD`.
   * @param {object} task - task record with `placement`.
   * @param {object} [options] - `{ signal }`.
   * @returns {Promise<{
   *   candidateCommit: string,
   *   sensitiveTouched: string[],
   *   carriedTouched: string[],
   *   snapshotSkipped: string[],
   *   unsupportedPaths: string[],
   * }>}
   */
  async seal(task, options = {}) {
    const source = options.sourcePath ?? task.sourcePath;
    const work = () => this.sealInStore(task, options);
    return source && !recordedPathIsMasked(source) ? withStoreAccess(source, false, work) : work();
  }

  async sealInStore(task, options = {}) {
    const signal = options.signal;
    const placement = task?.placement;
    if (!placement || placement.mode !== 'isolated' || !placement.storePath || !placement.base) {
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'isolated placement facts are missing for seal', {});
    }
    const slotPath = task.executionPath ?? placement.slotPath;
    const cfg = await this.resolveOptions(task);

    // Enumerate paths committed by the Worker into the slot relative to `base` (E20, E23).
    // Fail closed if Git cannot compare `<base>..HEAD` rather than silently dropping committed edits.
    const committedDiffRes = await runGitRaw(
      [
        '-C', slotPath,
        '-c', 'core.quotepath=false',
        'diff', '--name-only', '-z', '--no-renames',
        placement.base, 'HEAD',
      ],
      { signal },
    );
    if (committedDiffRes.code !== 0) {
      throw new PlacementError(
        PLACEMENT_CODES.slotUnavailable,
        'failed to enumerate committed slot changes relative to base',
        {
          exitCode: committedDiffRes.code,
          stderr: String(committedDiffRes.stderr ?? '').trim().slice(0, 300),
        },
      );
    }
    const extraPaths = String(committedDiffRes.stdout ?? '').split('\0').filter(Boolean);

    const mergedCarry = [
      ...(Array.isArray(options.carryPaths) ? options.carryPaths : []),
      ...(Array.isArray(cfg.carryPaths) ? cfg.carryPaths : []),
      ...(Array.isArray(placement.carryPaths) ? placement.carryPaths : []),
      ...Object.keys(placement.carriedDigests ?? {}),
    ];
    const snap = await snapshotWorkingTree(slotPath, placement.storePath, {
      baseCommit: placement.base,
      kind: 'candidate',
      contentSnapshot: options.contentSnapshot,
      id: task.taskId,
      extraPaths,
      carryPaths: [...new Set(mergedCarry)],
      carriedDigests: placement.carriedDigests ?? {},
      probeSource: false,
      limits: cfg.limits,
      signal,
    });

    await writeStoreRef(placement.storePath, `refs/taskbridge/cand/${task.taskId}`, snap.commit, { signal });

    // Record `lastSealedTaskId` in slots.json for in-place verification check (Spec §7.3).
    const repoDir = await locateRepoDir({
      storePath: placement.storePath,
      slotPath,
      sourcePath: task.sourcePath,
      repoKey: placement.repoKey,
      dataDir: cfg.dataDir,
      configuredSlotRoot: cfg.configuredSlotRoot,
    });
    if (repoDir && placement.slotId) {
      await this.slotPool.recordSealedTask(repoDir, placement.slotId, task.taskId).catch(() => {});
    }

    placement.candidateCommit = snap.commit;
    placement.candidateDigest = options.contentSnapshot?.digest ?? null;
    placement.sensitiveTouched = snap.sensitiveTouched;
    placement.carriedTouched = snap.carriedTouched;
    placement.snapshotSkipped = snap.snapshotSkipped;
    placement.unsupportedPaths = snap.unsupportedPaths;

    return {
      candidateCommit: snap.commit,
      candidateDigest: options.contentSnapshot?.digest ?? null,
      sensitiveTouched: snap.sensitiveTouched,
      carriedTouched: snap.carriedTouched,
      snapshotSkipped: snap.snapshotSkipped,
      unsupportedPaths: snap.unsupportedPaths,
    };
  }

  /**
   * Build the unified review diff strictly from Store `base..candidateCommit` (Spec §7.2, K5 step 2).
   * @param {object} record - task record or historical row.
   * @param {object} [options] - `{ base, candidateCommit, signal }`.
   * @returns {Promise<object>}
   */
  async buildReviewDiff(record, options = {}) {
    const source = options.sourcePath ?? record.sourcePath;
    const work = () => this.buildReviewDiffInStore(record, options);
    return source && !recordedPathIsMasked(source) ? withStoreAccess(source, false, work) : work();
  }

  async buildReviewDiffInStore(record, options = {}) {
    const placement = record?.placement;
    const base = options.base ?? placement?.base;
    const candidateCommit = options.candidateCommit ?? placement?.candidateCommit;
    const cfg = await this.resolveOptions(record);
    const repoDir = await locateRepoDir({
      storePath: placement?.storePath,
      slotPath: record?.executionPath ?? record?.executionWorkspacePath ?? placement?.slotPath,
      sourcePath: record?.sourcePath,
      repoKey: placement?.repoKey,
      dataDir: cfg.dataDir,
      configuredSlotRoot: cfg.configuredSlotRoot,
    });
    const storePath = repoDir ? join(repoDir, 'store.git') : placement?.storePath;
    if (!storePath || !base || !candidateCommit) {
      throw new PlacementError(PLACEMENT_CODES.promotionBaseLost, 'isolated store commits are unavailable for review diff', {});
    }
    if ((options.patchPage !== undefined || options.patchPaths !== undefined) && (!repoDir || !(await this.verifyImmutableCandidateRef(storePath, record)))) {
      throw new PlacementError(PLACEMENT_CODES.promotionBaseLost, 'sealed Store candidate no longer available', {});
    }
    return await buildStoreReviewDiff(storePath, base, candidateCommit, {
      patchPage: options.patchPage,
      ...(options.patchPaths !== undefined ? { patchPaths: options.patchPaths } : {}),
      owner: record.connectionId, taskId: record.taskId,
      baseline: record?.baseline,
      sensitiveTouched: placement?.sensitiveTouched ?? [],
      unsupportedPaths: placement?.unsupportedPaths ?? [],
      snapshotSkipped: placement?.snapshotSkipped ?? [],
      carriedTouched: placement?.carriedTouched ?? [],
      signal: options.signal,
    });
  }

  /**
   * Promote sealed candidate `T` to source working tree `S` on `accepted` (Spec §7.4–§7.5, K6).
   * Acquires `S`'s short-lived path mutex around the entire promotion critical section.
   * @param {object} record - live task or historical row.
   * @param {object} [options] - `{ sourcePath, signal, onTransactionState }`.
   * @returns {Promise<{ promotion: object, finalizeCleanup: () => Promise<void> }>}
   */
  async promote(record, options = {}) {
    const source = options.sourcePath ?? record.sourcePath;
    const work = () => this.promoteInStore(record, options);
    return source && !recordedPathIsMasked(source) ? withStoreAccess(source, false, work) : work();
  }

  async promoteInStore(record, options = {}) {
    const placement = record?.placement;
    if (!placement || placement.mode !== 'isolated') {
      return { promotion: null, finalizeCleanup: async () => {} };
    }
    const cfg = await this.resolveOptions(record);
    const sourcePath = options.sourcePath ?? record.sourcePath;
    const repoDir = await locateRepoDir({
      storePath: placement.storePath,
      slotPath: record.executionPath ?? record.executionWorkspacePath ?? placement.slotPath,
      sourcePath,
      repoKey: placement.repoKey,
      dataDir: cfg.dataDir,
      configuredSlotRoot: cfg.configuredSlotRoot,
    });
    if (!repoDir) {
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'unable to locate isolated repository store for promotion', {});
    }
    const storePath = join(repoDir, 'store.git');

    const carryList = options.recoveryOnly ? []
      : normalizeCarryPathsStrict(options.carryPaths ?? placement.carryPaths ?? cfg.carryPaths ?? []);
    const sourceLease = this.locks?.acquire(sourcePath, { taskId: record.taskId, explicitRelease: true });
    const reverifyOnSourceDrift = options.reverifyOnSourceDrift !== undefined
      ? options.reverifyOnSourceDrift === true
      : (placement.reverifyOnSourceDrift ?? cfg.reverifyOnSourceDrift) === true;
    const runVerificationPlan = typeof options.runVerificationPlan === 'function' ? options.runVerificationPlan : null;

    const reverifyMergedTree = reverifyOnSourceDrift && runVerificationPlan
      ? async ({ mergedTree, originCommit, storePath: activeStore, repoDir: activeRepoDir, carryPaths: activeCarry, signal: revSignal }) => {
        // Materialize merged tree `M` into a temporary commit inside Store and run verificationPlan in a slot.
        const commitRes = await runGitRaw(
          [
            '--git-dir', activeStore,
            'commit-tree', mergedTree,
            '-p', originCommit,
            '-m', `taskbridge reverify ${record.taskId}`,
          ],
          {
            env: {
              GIT_AUTHOR_NAME: 'TaskBridge',
              GIT_AUTHOR_EMAIL: 'taskbridge@localhost',
              GIT_COMMITTER_NAME: 'TaskBridge',
              GIT_COMMITTER_EMAIL: 'taskbridge@localhost',
            },
            signal: revSignal,
          },
        );
        if (commitRes.code !== 0 || !/^[0-9a-f]{40}$/u.test(String(commitRes.stdout ?? '').trim())) {
          return { passed: false, message: 'failed to materialize merged tree commit for drift re-verification' };
        }
        const mergedCommitSha = String(commitRes.stdout).trim();
        const reverifyOwner = `reverify:${record.taskId}:${randomBytes(4).toString('hex')}`;
        const storeInfoStub = {
          sourcePath,
          repoDir: activeRepoDir,
          storePath: activeStore,
          repoKey: placement.repoKey,
        };
        let leasedReverify = null;
        let tempCloneDir = null;
        try {
          let workDir = null;
          try {
            leasedReverify = await this.slotPool.leaseSlot(storeInfoStub, reverifyOwner, {
              maxSlots: cfg.maxSlots,
              preferredSlotId: placement.slotId ?? null,
              processReaper: options.processReaper ?? cfg.processReaper,
              signal: revSignal,
            });
            await this.slotPool.resetSlotToCommit(storeInfoStub, leasedReverify.slotId, mergedCommitSha, {
              processReaper: options.processReaper ?? cfg.processReaper,
              signal: revSignal,
            });
            workDir = leasedReverify.slotPath;
          } catch (error) {
            if (!(error instanceof WorkspaceError && error.code === LOCK_CODES.busy)) throw error;
            // All repo slots are busy with other concurrent tasks: fall back to a disposable shared clone.
            tempCloneDir = join(tmpdir(), `tb-reverify-${process.pid}-${randomBytes(6).toString('hex')}`);
            const cloneRes = await runGitRaw(
              ['clone', '--shared', '--no-checkout', activeStore, tempCloneDir],
              { signal: revSignal },
            );
            if (cloneRes.code !== 0) {
              return { passed: false, message: 'failed to create temporary drift re-verification checkout' };
            }
            const coRes = await runGitRaw(
              ['-C', tempCloneDir, 'checkout', '-f', '--detach', mergedCommitSha],
              { signal: revSignal },
            );
            if (coRes.code !== 0) {
              return { passed: false, message: 'failed to checkout merged tree for drift re-verification' };
            }
            workDir = tempCloneDir;
          }
          if (activeCarry.length > 0) {
            if (leasedReverify) {
              await this.copySlotFiles(sourcePath, workDir, activeCarry, activeRepoDir, leasedReverify.slotId);
            } else {
              await copyCarryPathsToSlot(sourcePath, workDir, activeCarry);
            }
          }
          const verification = await runVerificationPlan(workDir, { signal: revSignal });
          const passed = verification?.status === 'passed';
          return {
            passed,
            verification,
            message: passed ? null : 'post-merge verification failed after source repository drift; source left untouched',
          };
        } finally {
          if (leasedReverify) {
            await this.slotPool.releaseSlot(activeRepoDir, leasedReverify.slotId, reverifyOwner).catch(() => {});
          }
          if (tempCloneDir) {
            await rm(tempCloneDir, { recursive: true, force: true }).catch(() => {});
          }
        }
      }
      : null;

    try {
      return await promoteCandidate({
        taskId: record.taskId,
        sourcePath,
        storePath,
        repoDir,
        placement,
        carryPaths: carryList,
        recoveryOnly: options.recoveryOnly,
        limits: cfg.limits,
        signal: options.signal,
        onTransactionState: options.onTransactionState,
        beforeApply: options.beforeApply ?? cfg.beforeApply,
        applyPatch: options.applyPatch ?? cfg.applyPatch,
        afterOriginSnapshot: options.afterOriginSnapshot ?? cfg.afterOriginSnapshot,
        reverifyOnSourceDrift,
        reverifyMergedTree,
      });
    } finally {
      if (sourceLease) this.locks.release(sourcePath, sourceLease.nonce);
    }
  }

  /**
   * Mark slot environment ready and persist current lockfile digests after successful delivery (Spec §5.6, D3).
   * @param {object} task - delivered isolated task record.
   */
  async markEnvReadyAfterDelivery(task) {
    const placement = task?.placement;
    if (!placement || placement.mode !== 'isolated' || !placement.slotId) return;
    const slotPath = task.executionPath ?? placement.slotPath;
    if (!slotPath) return;
    const cfg = await this.resolveOptions(task);
    const repoDir = await locateRepoDir({
      storePath: placement.storePath,
      slotPath,
      sourcePath: task.sourcePath,
      repoKey: placement.repoKey,
      dataDir: cfg.dataDir,
      configuredSlotRoot: cfg.configuredSlotRoot,
    });
    if (!repoDir) return;
    const lockDigests = await computeSlotLockDigests(slotPath);
    await this.slotPool.updateSlotEnvironment(repoDir, placement.slotId, {
      envReady: true,
      lockDigests,
    }).catch(() => {});
    placement.envSetupStatus = 'ready';
    placement.envSetupRequired = false;
  }

  /**
   * Release the slot occupancy lease for `leaseOwner` (Spec §4.3 K8).
   * Must ONLY be called after `releaseCapacity()` confirms `task.native.settled === true`.
   * @param {object} placement - `task.placement`.
   * @param {string} leaseOwner - taskId or runId.
   * @param {object} [context] - `{ sourcePath }`.
   */
  async release(placement, leaseOwner, context = {}) {
    if (!placement || placement.mode !== 'isolated' || !placement.slotId) return;
    const cfg = await this.resolveOptions();
    const repoDir = await locateRepoDir({
      storePath: placement.storePath,
      slotPath: placement.slotPath,
      sourcePath: context.sourcePath,
      repoKey: placement.repoKey,
      dataDir: cfg.dataDir,
      configuredSlotRoot: cfg.configuredSlotRoot,
    });
    if (!repoDir) return;
    await this.slotPool.releaseSlot(repoDir, placement.slotId, leaseOwner);
  }

  /**
   * Check whether a slot is still untouched in place for `record` (Spec §7.3, K7).
   * @param {object} record - task record or historical row.
   * @param {object} [context] - `{ sourcePath, slotPath }`.
   * @returns {Promise<{ inPlace: boolean, repoDir: string | null, storePath: string | null }>}
   */
  async checkSlotInPlace(record, context = {}) {
    const placement = record?.placement;
    if (!placement || placement.mode !== 'isolated') {
      return { inPlace: false, repoDir: null, storePath: null };
    }
    const cfg = await this.resolveOptions(record);
    const repoDir = await locateRepoDir({
      storePath: placement.storePath,
      slotPath: context.slotPath ?? record.executionPath ?? record.executionWorkspacePath ?? placement.slotPath,
      sourcePath: context.sourcePath ?? record.sourcePath,
      repoKey: placement.repoKey,
      dataDir: cfg.dataDir,
      configuredSlotRoot: cfg.configuredSlotRoot,
    });
    if (!repoDir) return { inPlace: false, repoDir: null, storePath: null };
    const storePath = join(repoDir, 'store.git');
    const inPlace = await this.slotPool.isSlotInPlaceForTask(
      repoDir,
      placement.slotId,
      record.taskId,
      placement.slotGeneration,
    );
    return { inPlace, repoDir, storePath };
  }

  /**
   * Verify the Store's immutable candidate ref matches `record.placement.candidateCommit` (Spec §7.3).
   * @param {string} storePath - bare store path.
   * @param {object} record - task record or historical row.
   * @returns {Promise<boolean>}
   */
  async verifyImmutableCandidateRef(storePath, record) {
    const expected = record?.placement?.candidateCommit;
    if (typeof expected !== 'string' || !/^[0-9a-f]{40}$/u.test(expected)) return false;
    const refSha = await readStoreRef(storePath, `refs/taskbridge/cand/${record.taskId}`);
    return refSha === expected;
  }

  /**
   * Verify slot occupancy lease ownership for `#verifyPendingDelivery` (Spec §7.3, K7).
   * @param {object} record - task record or historical row.
   * @param {string} ownerId - taskId or runId.
   * @param {object} [context] - `{ sourcePath, slotPath }`.
   * @returns {Promise<boolean>}
   */
  async verifySlotLeaseOwner(record, ownerId, context = {}) {
    const placement = record?.placement;
    if (!placement || placement.mode !== 'isolated' || !placement.slotId) return false;
    const cfg = await this.resolveOptions(record);
    const repoDir = await locateRepoDir({
      storePath: placement.storePath,
      slotPath: context.slotPath ?? record.executionPath ?? record.executionWorkspacePath ?? placement.slotPath,
      sourcePath: context.sourcePath ?? record.sourcePath,
      repoKey: placement.repoKey,
      dataDir: cfg.dataDir,
      configuredSlotRoot: cfg.configuredSlotRoot,
    });
    if (!repoDir) return false;
    return await this.slotPool.isSlotLeasedBy(repoDir, placement.slotId, ownerId);
  }

  /**
   * Read promotion transaction state synchronously from `record.placement.promotion` AND
   * on-disk `promote-backup/<taskId>/tx.json` (used by synchronous review-intent lock).
   * @param {object} record - task record or historical row.
   * @param {string | null} [repoDirHint] - optional unmasked repoDir.
   * @returns {object | null}
   */
  readPromotionStateSync(record, repoDirHint = null, forCleanup = false) {
    const fromRecord = record?.placement?.promotion ?? null;
    const candidates = [];
    if (typeof repoDirHint === 'string' && repoDirHint.trim() !== '') {
      candidates.push(repoDirHint);
    }
    const storePath = record?.placement?.storePath;
    if (typeof storePath === 'string' && storePath.trim() !== ''
      && isAbsolute(storePath) && !recordedPathIsMasked(storePath)) {
      candidates.push(join(storePath, '..'));
    }
    const slotPath = record?.executionPath ?? record?.executionWorkspacePath ?? record?.placement?.slotPath;
    if (typeof slotPath === 'string' && slotPath.trim() !== ''
      && isAbsolute(slotPath) && !recordedPathIsMasked(slotPath)) {
      candidates.push(join(slotPath, '..'));
    }
    for (const dir of new Set(candidates)) {
      const tx = readPromotionTxSync(dir, record?.taskId, forCleanup);
      if (tx !== null) return tx;
    }
    return fromRecord;
  }

  /**
   * Asynchronous version that also derives `repoDir` from `sourcePath` + `slotRoot` + `repoKey`
   * when persisted paths were redacted in `history.json`.
   * @param {object} record - task record or historical row.
   * @param {object} [context] - `{ sourcePath, slotPath }`.
   * @returns {Promise<object | null>}
   */
  async readPromotionState(record, context = {}) {
    const cfg = await this.resolveOptions(record);
    const repoDir = await locateRepoDir({
      storePath: record?.placement?.storePath,
      slotPath: context.slotPath ?? record?.executionPath ?? record?.executionWorkspacePath ?? record?.placement?.slotPath,
      sourcePath: context.sourcePath ?? record?.sourcePath,
      repoKey: record?.placement?.repoKey,
      dataDir: cfg.dataDir,
      configuredSlotRoot: cfg.configuredSlotRoot,
    });
    if (repoDir) {
      const tx = await readPromotionTx(repoDir, record?.taskId);
      if (tx !== null) return tx;
    }
    return record?.placement?.promotion ?? null;
  }
}

export { parsePorcelainPathsZ };
