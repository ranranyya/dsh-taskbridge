// Persistent isolated slot pool (Spec §5.3–§5.7, K2/K7/K8, E18/E33).
//
// Two-layer locking contract:
//  - SlotPool owns the *slot occupancy lease* (`state: 'leased', leasedBy`),
//    preventing other tasks from claiming or resetting a slot while a run is
//    active or paused in `awaiting-host-verification`.
//  - `WorkspaceLocks` remains the short-lived path operation mutex acquired
//    during execution, `#verifyPendingDelivery`, and review verification.

import { AsyncLocalStorage } from 'node:async_hooks';
import { tracingChannel } from 'node:diagnostics_channel';
import { spawn } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, rm, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { LOCK_CODES, WorkspaceError } from '../locks.js';
import { inspectPathSafely } from './tree-snapshot.js';
import {
  PLACEMENT_CODES,
  PlacementError,
  formatAlternatesLine,
  resolveSourceGitDirs,
  runGitRaw,
  writeFileAtomic,
} from './store.js';

const SLOTS_SCHEMA_VERSION = 1;
const SLOTS_FILE = 'slots.json';

// A live ChildProcess handle is the authority. Never signal a PID from a path scan.
const workerContext = new AsyncLocalStorage();
const children = new Map();
const spawnEvents = tracingChannel('child_process.spawn');
spawnEvents.start.subscribe(({ process: child, options }) => {
  const owner = workerContext.getStore();
  if (!owner || typeof options?.cwd !== 'string' || resolve(options.cwd) !== owner.slot) return;
  child.once('spawn', () => {
    children.set(child, owner);
    child.once('exit', () => children.delete(child));
  });
});

export function withWorkerProcessOwnership(task, fn) {
  if (task.placement?.mode !== 'isolated') return fn();
  return workerContext.run({ slot: resolve(task.executionPath), taskId: task.taskId }, fn);
}

export async function confirmSlotCleanup(slotPath, options) {
  const sweep = await reapSlotProcesses(slotPath, options);
  if (sweep.incomplete || sweep.matchedPids.some((pid) => !sweep.terminatedPids.includes(pid))) {
    throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'residual process cleanup unconfirmed', {
      reason: 'process-cleanup-incomplete',
    });
  }
}

/**
 * In-process + on-disk manager for isolated execution slots.
 * Serializes metadata mutations per repository directory so concurrent lease/release
 * calls never clobber each other.
 */
export class SlotPool {
  // A dead lease owner is necessary but not sufficient. A process may have
  // survived its owner, or the process survey may itself be unavailable.
  async recoverUnconfirmed(repoDir, entry, options = {}, startup = false) {
    const pid = entry.stopUnconfirmedPid;
    if (pid !== undefined) {
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      try { process.kill(pid, 0); return false; }
      catch (error) { if (error.code !== 'ESRCH') return false; }
    } else if (!startup) return false; // Legacy metadata without a PID.
    if (!/^slot-[1-4]$/u.test(entry.slotId) || entry.slotPath !== join(repoDir, entry.slotId)) return false;
    try {
      await this.withPaths([entry.slotPath], () => confirmSlotCleanup(entry.slotPath, options));
    } catch { return false; }
    entry.state = 'broken';
    entry.leasedBy = null;
    entry.lastSealedTaskId = null;
    entry.updatedAt = Date.now();
    delete entry.stopUnconfirmed;
    delete entry.stopUnconfirmedPid;
    delete entry.preparingPid;
    return true;
  }

  async withPaths(paths, fn) {
    const held = [];
    try {
      if (this.locks) {
        for (const path of paths) {
          const lease = this.locks.acquire(path, { taskId: 'isolated-maintenance', explicitRelease: true });
          held.push([path, lease.nonce]);
        }
      }
      for (const path of paths) await this.assertNativeIdle?.(path);
      return await fn();
    } finally {
      for (const [path, nonce] of held.reverse()) this.locks.release(path, nonce);
    }
  }

  constructor() {
    /** @type {Map<string, Promise<unknown>>} repoDir key -> serial queue tail */
    this.queues = new Map();
  }

  /**
   * Serialize one metadata operation for `repoDir`.
   * @template T
   * @param {string} repoDir - repository slot pool directory.
   * @param {() => Promise<T>} fn - operation.
   * @returns {Promise<T>}
   */
  serialize(repoDir, fn) {
    const key = process.platform === 'win32' ? resolve(repoDir).toLowerCase() : resolve(repoDir);
    const tail = this.queues.get(key) ?? Promise.resolve();
    const run = tail.then(fn, fn);
    this.queues.set(key, run.then(() => undefined, () => undefined));
    return run;
  }

  /**
   * Read `slots.json` from `repoDir`, initializing an empty document when absent.
   * @param {string} repoDir - repository slot directory.
   * @param {{ sourcePath?: string, sourcePathDigest?: string, repoKey?: string }} [seed] - initial metadata.
   * @returns {Promise<object>}
   */
  async readDocument(repoDir, seed = {}) {
    const metaPath = join(repoDir, SLOTS_FILE);
    try {
      const raw = await readFile(metaPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed?.schemaVersion === SLOTS_SCHEMA_VERSION && parsed.slots && typeof parsed.slots === 'object' && !Array.isArray(parsed.slots)) {
        return parsed;
      }
      throw new Error('invalid slots document');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'slot metadata unreadable, inspect before reuse', {});
      }
    }
    return {
      schemaVersion: SLOTS_SCHEMA_VERSION,
      sourcePath: seed.sourcePath ?? null,
      sourcePathDigest: seed.sourcePathDigest ?? null,
      repoKey: seed.repoKey ?? null,
      slots: {},
    };
  }

  /**
   * Atomically persist `slots.json`.
   * @param {string} repoDir - repository slot directory.
   * @param {object} doc - slot pool state document.
   */
  async writeDocument(repoDir, doc) {
    await mkdir(repoDir, { recursive: true });
    await writeFileAtomic(join(repoDir, SLOTS_FILE), `${JSON.stringify(doc, null, 2)}\n`);
  }

  /**
   * Lease a slot for `ownerId` (single slot in M1, up to `maxSlots` when configured).
   * Provisions the slot via `git clone --shared` on first use or rebuilds if `broken`.
   * @param {object} storeInfo - output of `ensureStore`.
   * @param {string} ownerId - taskId or runId owning the lease.
   * @param {object} [options] - `{ maxSlots, preferredSlotId, signal }`.
   * @returns {Promise<{ slotId: string, slotPath: string, slotGeneration: number, slot: object }>}
   */
  async leaseSlot(storeInfo, ownerId, options = {}) {
    const maxSlots = Number.isInteger(options.maxSlots) && options.maxSlots >= 1
      ? Math.min(options.maxSlots, 4)
      : 1;
    const preferredSlotId = typeof options.preferredSlotId === 'string' && options.preferredSlotId.trim() !== ''
      ? options.preferredSlotId.trim()
      : null;

    return await this.serialize(storeInfo.repoDir, async () => {
      const doc = await this.readDocument(storeInfo.repoDir, storeInfo);
      if (typeof storeInfo.sourcePath === 'string' && storeInfo.sourcePath !== '') {
        doc.sourcePath = storeInfo.sourcePath;
      }
      if (typeof storeInfo.sourcePathDigest === 'string' && storeInfo.sourcePathDigest !== '') {
        doc.sourcePathDigest = storeInfo.sourcePathDigest;
      }
      if (typeof storeInfo.repoKey === 'string' && storeInfo.repoKey !== '') {
        doc.repoKey = storeInfo.repoKey;
      }

      // The first admission may crash before writing history. Only reclaim
      // a preparation lease if its originating process has actually exited.
      for (const entry of Object.values(doc.slots)) {
        if (entry.stopUnconfirmed) {
          if (await this.recoverUnconfirmed(storeInfo.repoDir, entry, options)) {
            await this.writeDocument(storeInfo.repoDir, doc);
          }
          continue;
        }
        if (entry.nativePending) {
          try { await this.assertNativeIdle?.(entry.slotPath); }
          catch { continue; }
          delete entry.nativePending;
          entry.state = 'idle';
          entry.leasedBy = null;
        }
        if (!entry.preparingPid) continue;
        try { process.kill(entry.preparingPid, 0); }
        catch (error) {
          if (error.code !== 'ESRCH') continue;
          entry.state = 'broken';
          entry.leasedBy = null;
          delete entry.preparingPid;
        }
      }
      let chosenId = null;
      let blocked = null;
      if (preferredSlotId !== null) {
        const existing = doc.slots[preferredSlotId];
        if (existing && (existing.stopUnconfirmed || (existing.state === 'leased' && existing.leasedBy !== ownerId))) {
          throw new WorkspaceError(LOCK_CODES.busy, 'the requested isolated slot is currently in use by another task', {
            slotId: preferredSlotId,
            leasedBy: existing.leasedBy,
          });
        }
        chosenId = preferredSlotId;
      } else {
        // Reuse an idle or broken slot first; otherwise allocate a new one up to maxSlots.
        for (let i = 1; i <= maxSlots; i += 1) {
          const id = `slot-${i}`;
          const entry = doc.slots[id];
          if (entry?.stopUnconfirmed) continue;
          if (!entry || entry.state === 'idle' || entry.state === 'absent' || entry.state === 'broken') {
            // Screen reusable candidates before taking the lease. Reset still
            // performs its own sweep immediately before touching carried files.
            if (maxSlots > 1 && entry && (entry.state !== 'absent' || entry.lastCarriedPaths?.length)) {
              const path = join(storeInfo.repoDir, id);
              try {
                await this.withPaths([path], () => confirmSlotCleanup(path, options));
              } catch (error) {
                options.signal?.throwIfAborted();
                if (error.details?.reason !== 'process-cleanup-incomplete' && error.code !== LOCK_CODES.busy
                  && !['JOB_NATIVE_SESSION_ACTIVE', 'JOB_INTERRUPTED_STATE_UNKNOWN'].includes(error.code)) throw error;
                blocked ??= error;
                continue;
              }
            }
            chosenId = id;
            break;
          }
          if (entry.state === 'leased' && !entry.stopUnconfirmed && entry.leasedBy === ownerId) {
            chosenId = id;
            break;
          }
        }
      }

      if (chosenId === null) {
        if (blocked) throw blocked;
        const activeOwners = Object.values(doc.slots)
          .filter((entry) => entry?.state === 'leased')
          .map((entry) => entry.leasedBy);
        throw new WorkspaceError(LOCK_CODES.busy, 'another job is already running in this isolated workspace', {
          taskId: activeOwners[0] ?? null,
          mode: 'isolated-slot-lease',
        });
      }

      if (!/^slot-\d+$/u.test(chosenId)) {
        throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'invalid slot id', { slotId: chosenId });
      }
      const slotPath = join(storeInfo.repoDir, chosenId);
      return this.withPaths([slotPath], async () => {
        const prev = doc.slots[chosenId] ?? {
          slotId: chosenId,
          slotPath,
          state: 'absent',
          leasedBy: null,
          slotGeneration: 0,
          lastSealedTaskId: null,
          lastCarriedPaths: [],
          envReady: false,
          lockDigests: null,
          updatedAt: Date.now(),
        };

        const needsProvision = prev.state === 'absent' || prev.state === 'broken' || !(await slotDirValid(slotPath));
        if (needsProvision) {
          // Retrying a quarantined slot must not bypass a failed process sweep.
          if (prev.state !== 'absent' || prev.lastCarriedPaths?.length) await confirmSlotCleanup(slotPath, options);
          prev.preparingPid = process.pid;
          prev.state = 'provisioning';
          prev.leasedBy = ownerId;
          prev.updatedAt = Date.now();
          doc.slots[chosenId] = prev;
          await this.writeDocument(storeInfo.repoDir, doc);

          try {
            await provisionSlotDirectory(storeInfo.storePath, slotPath, { signal: options.signal });
          } catch (error) {
            prev.state = 'broken';
            prev.leasedBy = null;
            prev.updatedAt = Date.now();
            doc.slots[chosenId] = prev;
            await this.writeDocument(storeInfo.repoDir, doc);
            throw error;
          }
          prev.slotGeneration = (Number.isSafeInteger(prev.slotGeneration) ? prev.slotGeneration : 0) + 1;
          prev.envReady = false;
          prev.lockDigests = null;
          prev.lastSealedTaskId = null;
          prev.lastCarriedPaths = [];
        }

        prev.slotPath = slotPath;
        prev.preparingPid = process.pid;
        prev.state = 'leased';
        prev.leasedBy = ownerId;
        prev.updatedAt = Date.now();
        doc.slots[chosenId] = prev;
        await this.writeDocument(storeInfo.repoDir, doc);

        return {
          slotId: chosenId,
          slotPath,
          slotGeneration: prev.slotGeneration,
          slot: structuredClone(prev),
        };
      });
    });
  }

  /**
   * Reset a leased slot to `baseCommit` (`checkout -f --detach` + `clean -fd`, preserving ignored deps).
   * If reset hits `EBUSY`/`EPERM` or corruption, retries once, then self-heals by rebuilding the slot
   * (incrementing `slotGeneration` and resetting `envReady`/`lockDigests`/`lastSealedTaskId`) without
   * ever touching Store (Spec §5.5, §5.7).
   * @param {object} storeInfo - Store metadata.
   * @param {string} slotId - slot identifier.
   * @param {string} baseCommit - 40-hex commit SHA in Store.
   * @param {object} [options] - `{ signal }`.
   * @returns {Promise<{ slotGeneration: number, rebuilt: boolean }>}
   */
  async resetSlotToCommit(storeInfo, slotId, baseCommit, options = {}) {
    if (!/^slot-\d+$/u.test(slotId)) throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'invalid slot id');
    return this.serialize(storeInfo.repoDir, () => this.withPaths([join(storeInfo.repoDir, slotId)], async () => {
      const doc = await this.readDocument(storeInfo.repoDir, storeInfo);
      const entry = doc.slots[slotId];
      if (!entry) {
        throw new PlacementError(PLACEMENT_CODES.slotUnavailable, `isolated slot ${slotId} is not registered`, { slotId });
      }
      const slotPath = join(storeInfo.repoDir, slotId);

      await this.clearSlotCopies(storeInfo.repoDir, doc, slotId, options);

      // Mirror source repo's local line-ending config (`core.autocrlf`, `core.eol`) read-only
      // into the slot so Windows checkouts match S even when system `/etc/gitconfig` differs.
      await syncSlotLineEndingConfig(storeInfo.sourcePath, slotPath, { signal: options.signal });

      // Attempt checkout + clean (retry once on transient failure after sweeping residual processes).
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await checkoutAndClean(slotPath, baseCommit, { signal: options.signal });
          return { slotGeneration: entry.slotGeneration, rebuilt: false };
        } catch (error) {
          lastError = error;
          if (options.signal?.aborted) throw error;
          if (attempt === 0) {
            await confirmSlotCleanup(slotPath, options);
            await new Promise((r) => { setTimeout(r, 100); });
          }
        }
      }

      // Layer 4 final fallback: mark broken, reap residual processes, delete slot directory,
      // re-clone --shared, increment generation (Store untouched).
      entry.state = 'broken';
      entry.updatedAt = Date.now();
      await this.writeDocument(storeInfo.repoDir, doc);

      try {
        await confirmSlotCleanup(slotPath, options);
        await provisionSlotDirectory(storeInfo.storePath, slotPath, { signal: options.signal });
        await syncSlotLineEndingConfig(storeInfo.sourcePath, slotPath, { signal: options.signal });
        await checkoutAndClean(slotPath, baseCommit, { signal: options.signal });
      } catch (rebuildError) {
        entry.state = 'broken';
        entry.leasedBy = null;
        entry.updatedAt = Date.now();
        await this.writeDocument(storeInfo.repoDir, doc);
        throw new PlacementError(
          PLACEMENT_CODES.slotUnavailable,
          `failed to reset or rebuild isolated slot ${slotId}`,
          {
            slotId,
            cause: lastError?.message ?? rebuildError?.message ?? null,
          },
        );
      }

      entry.slotGeneration = (Number.isSafeInteger(entry.slotGeneration) ? entry.slotGeneration : 0) + 1;
      entry.envReady = false;
      entry.lockDigests = null;
      entry.lastSealedTaskId = null;
      entry.lastCarriedPaths = [];
      entry.state = 'leased';
      entry.updatedAt = Date.now();
      await this.writeDocument(storeInfo.repoDir, doc);

      return { slotGeneration: entry.slotGeneration, rebuilt: true };
    }));
  }

  /**
   * Explicitly destroy and rebuild a slot from Store (Spec §5.4, §5.7, `T-REBUILD`).
   * Store objects (`B`, `T`, refs) are never affected.
   * @param {object} storeInfo - Store metadata.
   * @param {string} slotId - slot identifier.
   * @param {object} [options] - `{ signal }`.
   * @returns {Promise<object>} updated slot record.
   */
  async rebuildSlot(storeInfo, slotId = 'slot-1', options = {}) {
    if (!/^slot-\d+$/u.test(slotId)) throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'invalid slot id');
    return this.serialize(storeInfo.repoDir, () => this.withPaths([join(storeInfo.repoDir, slotId)], async () => {
      const doc = await this.readDocument(storeInfo.repoDir, storeInfo);
      const slotPath = join(storeInfo.repoDir, slotId);
      const prev = doc.slots[slotId] ?? {
        slotId,
        slotPath,
        state: 'absent',
        leasedBy: null,
        slotGeneration: 0,
      };
      if (prev.state === 'leased' && prev.leasedBy !== null) {
        throw new WorkspaceError(LOCK_CODES.busy, `slot ${slotId} is currently leased and cannot be rebuilt`, {
          slotId,
          leasedBy: prev.leasedBy,
        });
      }
      prev.state = 'provisioning';
      prev.updatedAt = Date.now();
      doc.slots[slotId] = prev;
      await this.writeDocument(storeInfo.repoDir, doc);

      try {
        if (prev.state !== 'absent' || prev.lastCarriedPaths?.length) await confirmSlotCleanup(slotPath, options);
        await provisionSlotDirectory(storeInfo.storePath, slotPath, { signal: options.signal });
      } catch (error) {
        prev.state = 'broken';
        prev.updatedAt = Date.now();
        doc.slots[slotId] = prev;
        await this.writeDocument(storeInfo.repoDir, doc);
        throw error;
      }

      const next = {
        slotId,
        slotPath,
        state: 'idle',
        leasedBy: null,
        slotGeneration: (Number.isSafeInteger(prev.slotGeneration) ? prev.slotGeneration : 0) + 1,
        lastSealedTaskId: null,
        lastCarriedPaths: [],
        envReady: false,
        lockDigests: null,
        updatedAt: Date.now(),
      };
      doc.slots[slotId] = next;
      await this.writeDocument(storeInfo.repoDir, doc);
      return structuredClone(next);
    }));
  }

  /**
   * Record `lastSealedTaskId` on a slot after `seal()` succeeds (Spec §7.1, §7.3).
   * @param {string} repoDir - repository slot directory.
   * @param {string} slotId - slot id.
   * @param {string} taskId - task id whose candidate `T` was sealed.
   */
  async recordSealedTask(repoDir, slotId, taskId) {
    return await this.serialize(repoDir, async () => {
      const doc = await this.readDocument(repoDir);
      const entry = doc.slots[slotId];
      if (!entry) return;
      entry.lastSealedTaskId = taskId;
      entry.updatedAt = Date.now();
      await this.writeDocument(repoDir, doc);
    });
  }

  // Called inside the repository queue. Never let checkout or recursive
  // self-healing run after a failed cleanup in the same reset.
  async clearSlotCopies(repoDir, doc, slotId, resetOptions = null) {
    const entry = doc.slots[slotId];
    const slotPath = join(repoDir, slotId);
    const paths = entry.lastCarriedPaths ?? [];
    const shouldReap = resetOptions && (entry.lastSealedTaskId != null || paths.length > 0
      || resetOptions.forceReap === true || typeof resetOptions.processReaper === 'function');
    entry.lastSealedTaskId = null;
    try {
      if (!/^slot-\d+$/u.test(slotId) || !(await lstat(slotPath)).isDirectory() || !Array.isArray(paths)) {
        throw new Error('invalid slot or carry metadata');
      }
      if (shouldReap) {
        await confirmSlotCleanup(slotPath, resetOptions);
      }
      const root = await realpath(repoDir);
      for (const path of paths) {
        resetOptions?.signal?.throwIfAborted();
        if (typeof path !== 'string' || path.includes('\\') || (process.platform === 'win32' && path.includes(':'))
          || path.split('/').some((p) => p.toLowerCase() === '.git')) {
          throw new Error('invalid carry path');
        }
        // Include the slot itself in the ancestor walk, even if it changed
        // after the process sweep. Only unlink a verified regular file.
        const relative = slotId + '/' + path;
        const check = await inspectPathSafely(root, relative, { requireDirectoryAncestors: true });
        if (!check.safe || (!check.missing && !check.leafStat?.isFile())) {
          throw new Error(check.reason ?? 'carry target is not a regular file');
        }
        if (!check.missing) await unlink(join(root, relative));
      }
      entry.lastCarriedPaths = [];
    } catch (error) {
      entry.state = 'broken';
      entry.leasedBy = null;
      entry.updatedAt = Date.now();
      await this.writeDocument(repoDir, doc);
      throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'cannot safely clean isolated slot', {
        slotId, reason: 'carry-cleanup-failed', cause: error.message,
      });
    }
    entry.updatedAt = Date.now();
    await this.writeDocument(repoDir, doc);
  }

  async rollbackCarryCopy(repoDir, slotId) {
    return await this.serialize(repoDir, async () => {
      const doc = await this.readDocument(repoDir);
      // No worker or setup command has started yet.
      await this.clearSlotCopies(repoDir, doc, slotId);
    });
  }

  /**
   * Persist `lastCarriedPaths` on a slot so the next reset explicitly deletes
   * previous carried copies (which `git clean -fd` without `-x` would otherwise keep).
   * @param {string} repoDir - repository slot directory.
   * @param {string} slotId - slot id.
   * @param {string[]} carriedPaths - relative paths copied into the slot.
   */
  async recordCarriedPaths(repoDir, slotId, carriedPaths) {
    return await this.serialize(repoDir, async () => {
      const doc = await this.readDocument(repoDir);
      const entry = doc.slots[slotId];
      if (entry?.state !== 'leased') {
        throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'cannot record carry paths without a lease', { slotId });
      }
      entry.lastCarriedPaths = [...carriedPaths];
      entry.updatedAt = Date.now();
      await this.writeDocument(repoDir, doc);
    });
  }

  /**
   * Record `envReady` and `lockDigests` after successful delivery (Spec §5.6).
   * @param {string} repoDir - repository slot directory.
   * @param {string} slotId - slot id.
   * @param {{ envReady?: boolean, lockDigests?: Record<string, string> | null }} patch - fields to update.
   */
  async updateSlotEnvironment(repoDir, slotId, patch) {
    return await this.serialize(repoDir, async () => {
      const doc = await this.readDocument(repoDir);
      const entry = doc.slots[slotId];
      if (!entry) return;
      if (typeof patch.envReady === 'boolean') entry.envReady = patch.envReady;
      if (patch.lockDigests !== undefined) entry.lockDigests = patch.lockDigests;
      entry.updatedAt = Date.now();
      await this.writeDocument(repoDir, doc);
    });
  }

  /**
   * Release a slot occupancy lease if held by `ownerId` (idempotent, owner-fenced).
   * @param {string} repoDir - repository slot directory.
   * @param {string} slotId - slot id.
   * @param {string} ownerId - taskId or runId.
   * @returns {Promise<boolean>} true when released.
   */
  async confirmAdmission(repoDir, slotId) {
    await this.serialize(repoDir, async () => {
      const doc = await this.readDocument(repoDir);
      const slot = doc.slots[slotId];
      if (!slot || slot.state !== 'leased' || slot.stopUnconfirmed) throw new WorkspaceError(LOCK_CODES.busy, 'slot was not safely admitted');
      delete slot.preparingPid;
      await this.writeDocument(repoDir, doc);
    });
  }

  async markStopUnconfirmed(repoDir, slotId, ownerId = null) {
    await this.serialize(repoDir, async () => {
      const doc = await this.readDocument(repoDir);
      if (doc.slots[slotId]?.state !== 'leased') return;
      if (ownerId && doc.slots[slotId].leasedBy !== ownerId) return;
      doc.slots[slotId].stopUnconfirmedPid = process.pid;
      doc.slots[slotId].stopUnconfirmed = true;
      await this.writeDocument(repoDir, doc);
    });
  }

  async releaseSlot(repoDir, slotId, ownerId) {
    return await this.serialize(repoDir, async () => {
      const doc = await this.readDocument(repoDir);
      const entry = doc.slots[slotId];
      if (!entry || entry.leasedBy !== ownerId) return false;
      try { await this.assertNativeIdle?.(entry.slotPath); }
      catch {
        // Keep the owner until the next admission confirms quiescence.
        entry.nativePending = true;
        await this.writeDocument(repoDir, doc);
        return false;
      }
      delete entry.nativePending;
      entry.leasedBy = null;
      delete entry.stopUnconfirmed;
      delete entry.stopUnconfirmedPid;
      delete entry.preparingPid;
      if (entry.state === 'leased') entry.state = 'idle';
      entry.updatedAt = Date.now();
      await this.writeDocument(repoDir, doc);
      return true;
    });
  }

  /**
   * Read the current slot state snapshot (read-only).
   * @param {string} repoDir - repository slot directory.
   * @param {string} slotId - slot id.
   * @returns {Promise<object | null>}
   */
  async getSlot(repoDir, slotId) {
    const doc = await this.readDocument(repoDir);
    return doc.slots[slotId] ? structuredClone(doc.slots[slotId]) : null;
  }

  /**
   * Determine whether a slot still holds the exact sealed delivery of `taskId`
   * untouched by subsequent reuse or rebuild (Spec §7.3, K7).
   * @param {string} repoDir - repository slot directory.
   * @param {string} slotId - slot id.
   * @param {string} taskId - task id.
   * @param {number} slotGeneration - recorded slot generation at delivery time.
   * @returns {Promise<boolean>}
   */
  async isSlotInPlaceForTask(repoDir, slotId, taskId, slotGeneration) {
    const entry = await this.getSlot(repoDir, slotId);
    if (!entry) return false;
    if (entry.state === 'broken' || entry.state === 'absent' || entry.state === 'provisioning') return false;
    if (entry.lastSealedTaskId !== taskId) return false;
    if (entry.slotGeneration !== slotGeneration) return false;
    const slotPath = entry.slotPath ?? join(repoDir, slotId);
    return await slotDirValid(slotPath);
  }

  /**
   * Verify whether `ownerId` currently holds the occupancy lease on `slotId`.
   * @param {string} repoDir - repository slot directory.
   * @param {string} slotId - slot id.
   * @param {string} ownerId - taskId or runId.
   * @returns {Promise<boolean>}
   */
  async isSlotLeasedBy(repoDir, slotId, ownerId) {
    const entry = await this.getSlot(repoDir, slotId);
    return entry !== null && entry.state === 'leased' && entry.leasedBy === ownerId;
  }

  /**
   * Reconcile `slots.json` on startup after a restart (Spec §7.3, §9.2):
   *  - Retains occupancy leases owned by active managed runs;
   *  - Retains/restores occupancy leases for `awaiting-host-verification` tasks whose
   *    slot is intact and matches `lastSealedTaskId` + `slotGeneration`;
   *  - Marks missing/corrupt leased slots as `broken` and frees stale/orphan leases to `idle`.
   * @param {string} repoDir - repository slot pool directory.
   * @param {{ activeRunIds?: Set<string>, pendingVerificationByTaskId?: Map<string, object> }} [context]
   * @returns {Promise<{ retained: string[], released: string[], broken: string[] }>}
   */
  async reconcileRepoSlots(repoDir, context = {}) {
    const activeRunIds = context.activeRunIds instanceof Set ? context.activeRunIds : new Set();
    const pendingByTask = context.pendingVerificationByTaskId instanceof Map
      ? context.pendingVerificationByTaskId
      : new Map();

    return await this.serialize(repoDir, async () => {
      const metaPath = join(repoDir, SLOTS_FILE);
      try {
        await stat(metaPath);
      } catch {
        return { retained: [], released: [], broken: [] };
      }

      const doc = await this.readDocument(repoDir);
      let dirty = false;
      const retained = [];
      const released = [];
      const broken = [];

      for (const [slotId, entry] of Object.entries(doc.slots ?? {})) {
        if (!entry || typeof entry !== 'object') continue;
        const slotPath = entry.slotPath ?? join(repoDir, slotId);
        try { await this.assertNativeIdle?.(slotPath); }
        catch { retained.push(slotId); continue; }
        const valid = await slotDirValid(slotPath);

        if (entry.stopUnconfirmed) {
          if (!activeRunIds.has(entry.leasedBy) && !pendingByTask.has(entry.leasedBy)
            && !pendingByTask.has(entry.lastSealedTaskId)
            && await this.recoverUnconfirmed(repoDir, entry, context, true)) {
            dirty = true;
            broken.push(slotId);
            continue;
          }
          retained.push(slotId);
          continue;
        }
        let matchedPendingTask = null;
        for (const [taskId, taskRow] of pendingByTask.entries()) {
          const p = taskRow?.placement;
          if (!p || p.slotId !== slotId) continue;
          if (entry.leasedBy === taskId
            || (entry.lastSealedTaskId === taskId
              && (p.slotGeneration === undefined || p.slotGeneration === null || entry.slotGeneration === p.slotGeneration))) {
            matchedPendingTask = { taskId, taskRow };
            break;
          }
        }

        if (entry.state === 'leased' && typeof entry.leasedBy === 'string' && activeRunIds.has(entry.leasedBy)) {
          if (valid) {
            retained.push(slotId);
          } else {
            entry.state = 'broken';
            entry.leasedBy = null;
            entry.updatedAt = Date.now();
            dirty = true;
            broken.push(slotId);
          }
          continue;
        }

        if (matchedPendingTask !== null) {
          const { taskId, taskRow } = matchedPendingTask;
          const expectedGen = taskRow?.placement?.slotGeneration;
          const intactForTask = valid
            && entry.lastSealedTaskId === taskId
            && (expectedGen === undefined || expectedGen === null || entry.slotGeneration === expectedGen);
          if (intactForTask) {
            if (entry.state !== 'leased' || entry.leasedBy !== taskId) {
              entry.state = 'leased';
              entry.leasedBy = taskId;
              entry.updatedAt = Date.now();
              dirty = true;
            }
            retained.push(slotId);
          } else {
            entry.state = valid ? 'idle' : 'broken';
            entry.leasedBy = null;
            entry.updatedAt = Date.now();
            dirty = true;
            (valid ? released : broken).push(slotId);
          }
          continue;
        }

        if (entry.state === 'leased' || entry.state === 'provisioning') {
          entry.state = valid ? 'idle' : 'broken';
          entry.leasedBy = null;
          entry.updatedAt = Date.now();
          dirty = true;
          (valid ? released : broken).push(slotId);
        }
      }

      if (dirty) {
        await this.writeDocument(repoDir, doc);
      }
      return { retained, released, broken };
    });
  }
}

function runCommandWithTimeout(command, args, timeoutMs = 4000, signal = null) {
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolvePromise({ code: -1, stdout: '', stderr: String(error?.message ?? error) });
      return;
    }
    const done = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolvePromise({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      done(-1);
    }, timeoutMs);
    timer.unref?.();
    const onAbort = signal ? () => {
      try { child.kill('SIGKILL'); } catch {}
      done(-1);
    } : null;
    if (signal) {
      if (signal.aborted) {
        try { child.kill('SIGKILL'); } catch {}
        done(-1);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', () => done(-1));
    child.on('close', (code) => done(typeof code === 'number' ? code : -1));
  });
}

function ancestorPidsFromTable(rows, startPid) {
  const parentOf = new Map();
  for (const row of rows) {
    if (Number.isInteger(row.pid) && Number.isInteger(row.ppid)) {
      parentOf.set(row.pid, row.ppid);
    }
  }
  const protectedPids = new Set([startPid]);
  let cur = startPid;
  for (let i = 0; i < 32; i += 1) {
    const parent = parentOf.get(cur);
    if (!Number.isInteger(parent) || parent <= 0 || protectedPids.has(parent)) break;
    protectedPids.add(parent);
    cur = parent;
  }
  return protectedPids;
}

function pathMatchesSlot(text, slotNorm) {
  if (typeof text !== 'string' || text === '') return false;
  const hay = process.platform === 'win32'
    ? text.replace(/\//gu, '\\').toLowerCase()
    : text;
  const idx = hay.indexOf(slotNorm);
  if (idx < 0) return false;
  const after = hay[idx + slotNorm.length];
  return after === undefined || after === '\\' || after === '/' || /[\s"'`;|&)]/u.test(after);
}

/**
 * Layer 3 residual process reaper for an isolated slot directory (Spec §5.5, E19, T-REAP).
 * Unowned matches block reuse. Only directly observed Worker child handles
 * are eligible for shutdown. Descendants and processes from prior sessions
 * without matching handles require operator intervention.
 * @param {string} slotPath - canonical isolated slot directory.
 * @param {object} [options] - `{ processReaper, signal }`.
 * @returns {Promise<{ matchedPids: number[], terminatedPids: number[], incomplete?: boolean }>}
 */
export async function reapSlotProcesses(slotPath, options = {}) {
  if (typeof slotPath !== 'string' || slotPath.trim() === '') {
    return { matchedPids: [], terminatedPids: [] };
  }
  if (typeof options.processReaper === 'function') {
    const custom = await options.processReaper(slotPath, options);
    return custom && typeof custom === 'object'
      ? {
        matchedPids: Array.isArray(custom.matchedPids) ? custom.matchedPids : [],
        terminatedPids: Array.isArray(custom.terminatedPids) ? custom.terminatedPids : [],
        ...(custom.incomplete ? { incomplete: true } : {}),
      }
      : { matchedPids: [], terminatedPids: [] };
  }
  const resolvedSlot = resolve(slotPath).replace(/[\\/]+$/u, '');
  const slotNorm = process.platform === 'win32'
    ? resolvedSlot.replace(/\//gu, '\\').toLowerCase()
    : resolvedSlot;

  const matchedPids = [];
  const terminatedPids = [];

  try {
    if (process.platform === 'win32') {
      const psScript = [
        '$ErrorActionPreference="SilentlyContinue";',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress',
      ].join(' ');
      const res = await runCommandWithTimeout(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        4000,
        options.signal,
      );
      if (res.code !== 0 || !res.stdout.trim()) return { matchedPids, terminatedPids, incomplete: true };
      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch {
        return { matchedPids, terminatedPids, incomplete: true };
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const rows = list
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({
          pid: Number(item.ProcessId),
          ppid: Number(item.ParentProcessId),
          exe: typeof item.ExecutablePath === 'string' ? item.ExecutablePath : '',
          cmd: typeof item.CommandLine === 'string' ? item.CommandLine : '',
        }))
        .filter((row) => Number.isInteger(row.pid) && row.pid > 0);
      const protectedPids = ancestorPidsFromTable(rows, process.pid);
      for (const row of rows) {
        if (protectedPids.has(row.pid)) continue;
        if (pathMatchesSlot(row.exe, slotNorm) || pathMatchesSlot(row.cmd, slotNorm)) {
          matchedPids.push(row.pid);
        }
      }
    } else {
      const res = await runCommandWithTimeout('ps', ['-eo', 'pid=,ppid=,args='], 3000, options.signal);
      if (res.code !== 0 || !res.stdout.trim()) return { matchedPids, terminatedPids, incomplete: true };
      const rows = [];
      for (const line of res.stdout.split(/\r?\n/u)) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
        if (!m) continue;
        rows.push({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] ?? '' });
      }
      const protectedPids = ancestorPidsFromTable(rows, process.pid);
      for (const row of rows) {
        if (protectedPids.has(row.pid)) continue;
        if (pathMatchesSlot(row.cmd, slotNorm)) {
          matchedPids.push(row.pid);
        }
      }
    }
    for (const [child, owner] of children) {
      if (owner.slot !== resolvedSlot || child.exitCode !== null || child.signalCode !== null) continue;
      const pid = child.pid;
      if (!matchedPids.includes(pid)) matchedPids.push(pid);
      const exited = new Promise((done) => child.once('exit', () => done(true)));
      if (!child.kill('SIGTERM')) continue;
      if (await Promise.race([exited, new Promise((done) => setTimeout(done, 1500, false).unref())])) {
        terminatedPids.push(pid);
      }
    }
  } catch {
    return { matchedPids, terminatedPids, incomplete: true };
  }
  return { matchedPids, terminatedPids };
}

async function slotDirValid(slotPath) {
  try {
    const gitDir = await stat(join(slotPath, '.git'));
    if (!gitDir.isDirectory()) return false;
    const alternates = await stat(join(slotPath, '.git', 'objects', 'info', 'alternates'));
    return alternates.isFile();
  } catch {
    return false;
  }
}

async function provisionSlotDirectory(storePath, slotPath, options = {}) {
  await rm(slotPath, { recursive: true, force: true });
  const cloneRes = await runGitRaw(['clone', '--shared', '--no-checkout', storePath, slotPath], {
    signal: options.signal,
  });
  if (cloneRes.code !== 0) {
    throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'git clone --shared failed while provisioning slot', {
      exitCode: cloneRes.code,
      stderr: cloneRes.stderr.trim().slice(0, 300),
    });
  }
  // Ensure LF-only, BOM-free alternates pointing at Store's objects dir (E11).
  const alternatesPath = join(slotPath, '.git', 'objects', 'info', 'alternates');
  const desired = formatAlternatesLine(join(storePath, 'objects'));
  await writeFileAtomic(alternatesPath, Buffer.from(desired, 'utf8'));
}

async function syncSlotLineEndingConfig(sourcePath, slotPath, options = {}) {
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') return;
  for (const key of ['core.autocrlf', 'core.eol']) {
    const readRes = await runGitRaw(['-C', sourcePath, 'config', '--local', '--get', key], {
      signal: options.signal,
    });
    if (readRes.code === 0) {
      const value = String(readRes.stdout ?? '').trim();
      if (value !== '') {
        await runGitRaw(['-C', slotPath, 'config', '--local', key, value], {
          signal: options.signal,
        });
      }
    } else {
      await runGitRaw(['-C', slotPath, 'config', '--local', '--unset-all', key], {
        signal: options.signal,
      });
    }
  }
  // Mirror source `<gitCommonDir>/info/attributes` into `<slot>/.git/info/attributes` read-only
  // so slot `check-attr` and `seal()` -> `syncStoreInfoAttributes(slotPath, storePath)` stay consistent.
  const dirs = await resolveSourceGitDirs(sourcePath);
  const slotAttrsPath = join(slotPath, '.git', 'info', 'attributes');
  if (dirs) {
    const srcAttrsPath = join(dirs.gitCommonDir, 'info', 'attributes');
    try {
      const bytes = await readFile(srcAttrsPath);
      await mkdir(join(slotPath, '.git', 'info'), { recursive: true });
      await writeFileAtomic(slotAttrsPath, bytes);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        await rm(slotAttrsPath, { force: true }).catch(() => {});
      }
    }
  }
}

async function checkoutAndClean(slotPath, baseCommit, options = {}) {
  // Slot reads Store objects directly via alternates without fetch (E18).
  const checkoutRes = await runGitRaw(['-C', slotPath, 'checkout', '-f', '--detach', baseCommit], {
    signal: options.signal,
  });
  if (checkoutRes.code !== 0) {
    throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'git checkout failed while resetting slot', {
      exitCode: checkoutRes.code,
      stderr: checkoutRes.stderr.trim().slice(0, 300),
    });
  }
  // Clean untracked files/directories WITHOUT `-x` so ignored deps (.venv, node_modules) survive.
  const cleanRes = await runGitRaw(['-C', slotPath, 'clean', '-fd'], {
    signal: options.signal,
  });
  if (cleanRes.code !== 0) {
    throw new PlacementError(PLACEMENT_CODES.slotUnavailable, 'git clean failed while resetting slot', {
      exitCode: cleanRes.code,
      stderr: cleanRes.stderr.trim().slice(0, 300),
    });
  }
}
