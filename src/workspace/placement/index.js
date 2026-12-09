// Strategy factory for TaskBridge workspace placement (Spec §4.1–§4.2).

import { SharedPlacement } from './shared.js';
import { IsolatedPlacement } from './isolated.js';
import { SlotPool, reapSlotProcesses } from './slots.js';
import { BoundaryObserver, inspectToolCallForBoundary } from './boundary.js';
import { PLACEMENT_CODES, PlacementError } from './store.js';
import {
  computeSlotLockDigests,
  copyCarryPathsToSlot,
  deleteIsolatedRepoStore,
  deleteIsolatedSlot,
  diffLockDigests,
  inspectIsolatedStorage,
  normalizeCarryPathsStrict,
  runSlotSetupCommand,
} from './carry-and-env.js';

/**
 * Create a placement strategy instance for the resolved isolation mode.
 * @param {'shared' | 'isolated'} mode - effective isolation mode.
 * @param {object} [deps] - `{ locks, runGit, dataDir, slotPool, settings, placementOptions }`.
 * @returns {SharedPlacement | IsolatedPlacement}
 */
export function createPlacement(mode, deps = {}) {
  if (mode === 'isolated') {
    return new IsolatedPlacement(deps);
  }
  return new SharedPlacement(deps);
}

export {
  BoundaryObserver,
  IsolatedPlacement,
  PLACEMENT_CODES,
  PlacementError,
  SharedPlacement,
  SlotPool,
  computeSlotLockDigests,
  copyCarryPathsToSlot,
  deleteIsolatedRepoStore,
  deleteIsolatedSlot,
  diffLockDigests,
  inspectIsolatedStorage,
  inspectToolCallForBoundary,
  normalizeCarryPathsStrict,
  reapSlotProcesses,
  runSlotSetupCommand,
};
