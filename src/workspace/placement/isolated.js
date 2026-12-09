// IsolatedPlacement: TaskBridge 2.0 isolated workspace lifecycle strategy
// (`prepare`, `seal`, `buildReviewDiff`, `promote`, `release`, plus slot/tx inspection).

import { isAbsolute, join } from 'node:path';

import { recordedPathIsMasked } from '../../jobs/continuation-identity.js';
import { LOCK_CODES, WorkspaceError } from '../locks.js';
import {
  PLACEMENT_CODES,
  PlacementError,
  ensureStore,
  locateRepoDir,
  readStoreRef,
  runGitRaw,
  writeStoreRef,
} from './store.js';
import { parsePorcelainPathsZ, snapshotWorkingTree } from './tree-snapshot.js';
import { SlotPool } from './slots.js';
import { buildStoreReviewDiff } from './review-diff.js';
import { promoteCandidate, readPromotionTx, readPromotionTxSync } from './promote.js';

export class IsolatedPlacement {
  /**
   * @param {object} deps - `{ locks, dataDir, slotPool, settings, placementOptions }`.
   */
  constructor(deps = {}) {
    this.mode = 'isolated';
    this.deps = deps;
    this.locks = deps.locks ?? null;
    this.slotPool = deps.slotPool instanceof SlotPool ? deps.slotPool : new SlotPool();
  }

  /**
   * Extract optional hidden isolation settings (slotRoot, limits, maxSlotsPerRepo).
   * @param {object} [task] - task record or override bag.
   * @returns {Promise<object>}
   */
  async resolveOptions(task = null) {
    const injected = this.deps?.placementOptions ?? {};
    let settingsIsolation = null;
    if (this.deps?.settings) {
      try {
        const snapshot = typeof this.deps.settings.read === 'function'
          ? await this.deps.settings.read()
          : this.deps.settings;
        settingsIsolation = snapshot?.isolation ?? null;
      } catch {
        settingsIsolation = null;
      }
    }
    const maxParallelism = task?.effective?.worker?.maxParallelism ?? 1;
    const configuredMaxSlots = injected.maxSlotsPerRepo ?? settingsIsolation?.maxSlotsPerRepo ?? 1;
    return {
      dataDir: injected.dataDir ?? this.deps?.dataDir ?? null,
      configuredSlotRoot: injected.slotRoot ?? settingsIsolation?.slotRoot ?? null,
      maxSlots: Math.max(1, Math.min(maxParallelism, configuredMaxSlots)),
      limits: {
        ...(settingsIsolation?.maxUntrackedFileBytes !== undefined
          ? { maxUntrackedFileBytes: settingsIsolation.maxUntrackedFileBytes }
          : {}),
        ...(settingsIsolation?.maxUntrackedTotalBytes !== undefined
          ? { maxUntrackedTotalBytes: settingsIsolation.maxUntrackedTotalBytes }
          : {}),
        ...(injected.limits ?? {}),
      },
      probeWritable: injected.probeWritable,
      baseKeyOverride: injected.baseKeyOverride,
      beforeApply: injected.beforeApply,
      applyPatch: injected.applyPatch,
      afterOriginSnapshot: injected.afterOriginSnapshot,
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
      signal,
    });

    let baseSnap;
    try {
      // Briefly acquire path mutex on S ONLY for baseline snapshot (+ optional expectedBaselineDigest check).
      const sourceLease = this.locks
        ? this.locks.acquire(storeInfo.sourcePath, { taskId: task.taskId, explicitRelease: true })
        : null;
      let sourceBaselineDigest = null;
      try {
        if (typeof options.beforeSourceSnapshot === 'function') {
          sourceBaselineDigest = await options.beforeSourceSnapshot(storeInfo.sourcePath);
        }
        baseSnap = await snapshotWorkingTree(storeInfo.sourcePath, storeInfo.storePath, {
          kind: 'base',
          id: task.taskId,
          carryPaths: options.carryPaths ?? [],
          limits: cfg.limits,
          signal,
        });
        await writeStoreRef(storeInfo.storePath, `refs/taskbridge/base/${task.taskId}`, baseSnap.commit, { signal });
      } finally {
        if (sourceLease) this.locks.release(storeInfo.sourcePath, sourceLease.nonce);
      }

      const reset = await this.slotPool.resetSlotToCommit(storeInfo, leased.slotId, baseSnap.commit, { signal });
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
        carriedDigests: {},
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

    const snap = await snapshotWorkingTree(slotPath, placement.storePath, {
      baseCommit: placement.base,
      kind: 'candidate',
      id: task.taskId,
      extraPaths,
      carryPaths: options.carryPaths ?? [],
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
    placement.sensitiveTouched = snap.sensitiveTouched;
    placement.carriedTouched = snap.carriedTouched;
    placement.snapshotSkipped = snap.snapshotSkipped;
    placement.unsupportedPaths = snap.unsupportedPaths;

    return {
      candidateCommit: snap.commit,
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
    return await buildStoreReviewDiff(storePath, base, candidateCommit, {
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

    let sourceLease = null;
    if (this.locks) {
      try {
        sourceLease = this.locks.acquire(sourcePath, { taskId: record.taskId, explicitRelease: true });
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === LOCK_CODES.busy) {
          throw error;
        }
        throw error;
      }
    }

    try {
      return await promoteCandidate({
        taskId: record.taskId,
        sourcePath,
        storePath,
        repoDir,
        placement,
        carryPaths: options.carryPaths ?? [],
        limits: cfg.limits,
        signal: options.signal,
        onTransactionState: options.onTransactionState,
        beforeApply: options.beforeApply ?? cfg.beforeApply,
        applyPatch: options.applyPatch ?? cfg.applyPatch,
        afterOriginSnapshot: options.afterOriginSnapshot ?? cfg.afterOriginSnapshot,
      });
    } finally {
      if (sourceLease) this.locks.release(sourcePath, sourceLease.nonce);
    }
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
  readPromotionStateSync(record, repoDirHint = null) {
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
    for (const dir of candidates) {
      const tx = readPromotionTxSync(dir, record?.taskId);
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
