// SharedPlacement: direct-checkout workspace strategy.
// Owns exclusive source-checkout leasing, in-lock baseline & dirty-confirmation
// verification, live diff evidence capture with preexisting-change attribution,
// and idempotent lease release. Deliberately has NO Store, NO seal, and NO promote
// (and never imports isolated placement modules).

import { captureBaseline, captureDiff } from '../audit.js';
import { checkoutPreflight, PREFLIGHT_REASONS, sharedChangeConfirmation } from '../preflight.js';

function sharedPlacementError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  return error;
}

export class SharedPlacement {
  /**
   * @param {object} deps - `{ locks, runGit }`.
   */
  constructor(deps = {}) {
    this.mode = 'shared';
    this.supportsSeal = false;
    this.supportsPromote = false;
    this.deps = deps;
  }

  /**
   * Acquire the exclusive source-checkout lease, run optional pre-baseline checks,
   * capture the pinned Git baseline inside the lock, and return shared placement facts.
   * Releases the newly acquired lease automatically if any step throws.
   * @param {object} task - task record (`taskId`, `sourcePath`, `leases`).
   * @param {object} [options] - `{ acquireLease, assertLive, assertSessionIdle, checkStatus }`.
   * @returns {Promise<{ executionPath: string, baseline: object, facts: object }>}
   */
  async prepare(task, options = {}) {
    const acquiredLease = typeof options.acquireLease === 'function'
      ? await options.acquireLease(task)
      : this.deps.locks?.acquire?.(task.sourcePath, { taskId: task.taskId, mode: 'shared' });

    if (acquiredLease && Array.isArray(task.leases) && !task.leases.includes(acquiredLease)) {
      task.leases.push(acquiredLease);
    }

    const rollbackLease = () => {
      if (!acquiredLease) return;
      try {
        acquiredLease.release?.();
      } catch {
        // Best-effort rollback on admission failure.
      }
      if (Array.isArray(task.leases)) {
        const idx = task.leases.indexOf(acquiredLease);
        if (idx >= 0) task.leases.splice(idx, 1);
      }
    };

    try {
      options.assertLive?.('lock');
      if (typeof options.assertSessionIdle === 'function') {
        await options.assertSessionIdle(task.sourcePath);
        options.assertLive?.('native-session-guard');
      }
      const suppliedSharedConfirm = typeof options.sharedChangeConfirmation === 'string'
        && options.sharedChangeConfirmation.trim() !== ''
        ? options.sharedChangeConfirmation.trim()
        : null;
      const isContinuation = options.isContinuation === true || Boolean(task.continueFromTaskId);
      const verifyInLockStatus = async (head, status) => {
        if (typeof options.checkStatus === 'function') {
          await options.checkStatus(head, status);
        }
        if (isContinuation) return;
        if (status.total === 0) {
          if (suppliedSharedConfirm !== null) {
            throw sharedPlacementError(
              'JOB_SHARED_CHANGE_CONFIRMATION_STALE',
              'sharedChangeConfirmation no longer matches the repository state (repository is now clean); re-run delegate_preflight',
              { reason: 'repo-now-clean', recoveryAction: 'rerun-preflight' },
            );
          }
          return;
        }
        const currentConfirm = await sharedChangeConfirmation(this.deps, task.sourcePath, task.connectionId, status, head);
        if (suppliedSharedConfirm === null) {
          const preflight = checkoutPreflight(task.sourcePath, head, status, Date.now(), 'shared');
          if (currentConfirm.token) {
            preflight.facts.sharedChangeConfirmation = currentConfirm.token;
          } else if (currentConfirm.unconfirmable) {
            preflight.facts.sharedChangeUnconfirmable = true;
            preflight.facts.sharedChangeUnconfirmableReason = currentConfirm.reason ?? 'unconfirmable';
          }
          if (options.autoPreflight === true) {
            throw sharedPlacementError('JOB_AUTO_PREFLIGHT_BLOCKED', 'workspace preflight blocked submission', { preflight });
          }
          throw sharedPlacementError(
            PREFLIGHT_REASONS.dirtyRepository,
            'the shared workspace has uncommitted changes that were not confirmed; inspect changes via delegate_preflight and resubmit with sharedChangeConfirmation',
            {
              reason: 'dirty-unconfirmed',
              preflight,
              recoveryAction: 'rerun-preflight',
            },
          );
        }
        if (currentConfirm.unconfirmable || currentConfirm.token !== suppliedSharedConfirm) {
          const refreshed = checkoutPreflight(task.sourcePath, head, status, Date.now(), 'shared');
          if (currentConfirm.token) {
            refreshed.facts.sharedChangeConfirmation = currentConfirm.token;
          } else if (currentConfirm.unconfirmable) {
            refreshed.facts.sharedChangeUnconfirmable = true;
            refreshed.facts.sharedChangeUnconfirmableReason = currentConfirm.reason ?? 'unconfirmable';
          }
          throw sharedPlacementError(
            'JOB_SHARED_CHANGE_CONFIRMATION_STALE',
            'the shared workspace changed after preflight confirmation; re-inspect uncommitted changes and confirm again',
            {
              reason: currentConfirm.unconfirmable ? (currentConfirm.reason ?? 'unconfirmable') : 'dirty-state-drifted',
              preflight: refreshed,
              recoveryAction: 'rerun-preflight',
            },
          );
        }
      };
      const baseline = await captureBaseline(
        this.deps,
        task.sourcePath,
        verifyInLockStatus,
      );
      options.assertLive?.('baseline');
      const preexistingPaths = Array.isArray(baseline?.preexistingPaths)
        ? baseline.preexistingPaths.map((entry) => (typeof entry === 'string' ? entry : entry?.path)).filter(Boolean)
        : [];
      const facts = {
        mode: 'shared',
        sourcePath: task.sourcePath,
        baselineHead: baseline.head,
        dirtyBaseline: baseline.dirtyBaseline === true,
        preexistingChanges: baseline.preexistingChanges ?? 0,
        preexistingPaths,
        confirmedDirty: Boolean(options.sharedChangeConfirmation),
        acquiredAt: Date.now(),
      };
      return {
        executionPath: task.sourcePath,
        baseline,
        facts,
      };
    } catch (error) {
      rollbackLease();
      throw error;
    }
  }

  /**
   * Capture live source-checkout diff relative to the task's pinned baseline,
   * preserving preexisting-change attribution metadata.
   * @param {object} record - task record (`executionPath`, `sourcePath`, `baseline`).
   * @returns {Promise<object>} bounded diff result.
   */
  async buildReviewDiff(record) {
    return await captureDiff(this.deps, record.executionPath ?? record.sourcePath, record.baseline);
  }

  /**
   * Release any source-checkout lease owned by `task` (idempotent, owner-fenced).
   * Retains mismatched leases without touching another task's lock (W3 / §4.5).
   * @param {object} task - task record (`leases`).
   * @returns {Promise<boolean>} true when every lease owned by `task` is released or absent.
   */
  async release(task) {
    if (!task || !Array.isArray(task.leases) || task.leases.length === 0) return true;
    const remaining = [];
    for (const lease of task.leases) {
      if (!lease) continue;
      try {
        if (typeof lease.release === 'function') {
          lease.release();
        } else if (typeof lease.path === 'string' && typeof this.deps.locks?.releaseWithStatus === 'function') {
          const outcome = this.deps.locks.releaseWithStatus(lease.path, lease.nonce);
          if (outcome === 'owner-mismatch') remaining.push(lease);
        } else if (typeof lease.path === 'string' && typeof this.deps.locks?.release === 'function') {
          this.deps.locks.release(lease.path, lease.nonce);
        }
      } catch {
        remaining.push(lease);
      }
    }
    task.leases = remaining;
    return remaining.length === 0;
  }
}
