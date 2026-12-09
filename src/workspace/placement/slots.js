// Persistent isolated slot pool (Spec §5.3–§5.7, K2/K7/K8, E18/E33).
//
// Two-layer locking contract:
//  - SlotPool owns the *slot occupancy lease* (`state: 'leased', leasedBy`),
//    preventing other tasks from claiming or resetting a slot while a run is
//    active or paused in `awaiting-host-verification`.
//  - `WorkspaceLocks` remains the short-lived path operation mutex acquired
//    during execution, `#verifyPendingDelivery`, and review verification.

import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { LOCK_CODES, WorkspaceError, isInside } from '../locks.js';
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

/**
 * In-process + on-disk manager for isolated execution slots.
 * Serializes metadata mutations per repository directory so concurrent lease/release
 * calls never clobber each other.
 */
export class SlotPool {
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
      if (parsed && typeof parsed === 'object' && parsed.slots && typeof parsed.slots === 'object') {
        return parsed;
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // Corrupt metadata: recreate cleanly without touching Store.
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

      let chosenId = null;
      if (preferredSlotId !== null) {
        const existing = doc.slots[preferredSlotId];
        if (existing && existing.state === 'leased' && existing.leasedBy !== ownerId) {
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
          if (!entry || entry.state === 'idle' || entry.state === 'absent' || entry.state === 'broken') {
            chosenId = id;
            break;
          }
          if (entry.state === 'leased' && entry.leasedBy === ownerId) {
            chosenId = id;
            break;
          }
        }
      }

      if (chosenId === null) {
        const activeOwners = Object.values(doc.slots)
          .filter((entry) => entry?.state === 'leased')
          .map((entry) => entry.leasedBy);
        throw new WorkspaceError(LOCK_CODES.busy, 'another job is already running in this isolated workspace', {
          taskId: activeOwners[0] ?? null,
          mode: 'isolated-slot-lease',
        });
      }

      const slotPath = join(storeInfo.repoDir, chosenId);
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
    return await this.serialize(storeInfo.repoDir, async () => {
      const doc = await this.readDocument(storeInfo.repoDir, storeInfo);
      const entry = doc.slots[slotId];
      if (!entry) {
        throw new PlacementError(PLACEMENT_CODES.slotUnavailable, `isolated slot ${slotId} is not registered`, { slotId });
      }
      const slotPath = entry.slotPath ?? join(storeInfo.repoDir, slotId);

      // Clear previous task's sealed marker and carried copies before checkout.
      entry.lastSealedTaskId = null;
      const prevCarried = Array.isArray(entry.lastCarriedPaths) ? entry.lastCarriedPaths : [];
      for (const relPath of prevCarried) {
        const target = resolve(slotPath, ...String(relPath).split('/'));
        if (isInside(slotPath, target) && target !== slotPath) {
          await rm(target, { recursive: true, force: true }).catch(() => {});
        }
      }
      entry.lastCarriedPaths = [];
      entry.updatedAt = Date.now();
      await this.writeDocument(storeInfo.repoDir, doc);

      // Mirror source repo's local line-ending config (`core.autocrlf`, `core.eol`) read-only
      // into the slot so Windows checkouts match S even when system `/etc/gitconfig` differs.
      await syncSlotLineEndingConfig(storeInfo.sourcePath, slotPath, { signal: options.signal });

      // Attempt checkout + clean (retry once on transient failure).
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await checkoutAndClean(slotPath, baseCommit, { signal: options.signal });
          return { slotGeneration: entry.slotGeneration, rebuilt: false };
        } catch (error) {
          lastError = error;
          if (options.signal?.aborted) throw error;
          if (attempt === 0) {
            await new Promise((r) => { setTimeout(r, 100); });
          }
        }
      }

      // Self-heal: mark broken, delete slot directory, re-clone --shared, increment generation.
      entry.state = 'broken';
      entry.updatedAt = Date.now();
      await this.writeDocument(storeInfo.repoDir, doc);

      try {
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
    });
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
    return await this.serialize(storeInfo.repoDir, async () => {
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
    });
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
  async releaseSlot(repoDir, slotId, ownerId) {
    return await this.serialize(repoDir, async () => {
      const doc = await this.readDocument(repoDir);
      const entry = doc.slots[slotId];
      if (!entry || entry.leasedBy !== ownerId) return false;
      entry.leasedBy = null;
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
