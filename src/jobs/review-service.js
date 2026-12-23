// Unified review candidate promotion, verification delivery, host re-verification,
// and source-drift re-verification (L4).
//
// Zero dependency on `JobEngine`: receives narrow task/row records and explicit
// capability callbacks. Keeps `withReviewCandidateFlow` under 90 lines and
// deduplicates verification plan digest computation (2 -> 1).

import { dirname, resolve } from 'node:path';
import { FULL_WORKER_SANDBOX_MODE } from '../config/defaults.js';
import { redactDeep, redactText } from '../config/redact.js';
import { resolveWorkerSandboxMode } from '../config/settings.js';
import { diagnostic } from '../runtime/agent-runner.js';
import { sameSessionPath } from '../runtime/session-placement.js';
import { captureContentSnapshot, captureDiff, compareContentSnapshots } from '../workspace/audit.js';
import { LOCK_CODES, WorkspaceError, resolveWorkspacePath } from '../workspace/locks.js';
import { PlacementError } from '../workspace/placement/index.js';
import { captureBaselineConfigSnapshot } from '../runtime/verification-policy.js';
import {
  canVerifyOnHost,
  executeHostVerificationPlan,
  executeVerificationPlan,
  normalizeVerificationPlan,
} from '../runtime/verification.js';
import { recordedDirectoryIs, recordedPathIsMasked } from './continuation-identity.js';
import { executionIdentity, managedLeaseOwner } from './execution-control.js';
import { resolveVerifiedVerificationException } from './verification-observation.js';
import {
  HOST_REVIEW_STATES,
  JOB_CODES,
  JobError,
  REVIEW_OUTCOME_TIMEOUT,
  REVIEW_PERSISTENCE_STATES,
  REVIEW_WRITE_TIMEOUT_MS,
  TASK_STATES,
  assertReviewEligible,
  assertSealedBinding,
  assertVerifiedCandidate,
  attachContinuationProof,
  buildHostAcceptance,
  isAppliedAcceptedPromotion,
  raceOutcome,
  reviewNotPersistedError,
  reviewCandidateOf,
  reviewInput,
  reviewSummary,
  reviewWaitMs,
  sameConclusion,
  verificationCountError,
  verifyHistoricalStopProofForReview,
} from './lifecycle-facts.js';

function syncPromotionState(tx, record, current, liveTask) {
  for (const target of [record, current, liveTask]) {
    if (target && target.placement && typeof target.placement === 'object') {
      target.placement.promotion = structuredClone(tx);
    }
  }
}

async function verifyAcceptancePrerequisites(current, entry, isIsolated, recovered, caps) {
  let path = null;
  let lease = null;
  let environmentRecheck = null;

  try {
    if (!recovered && entry.candidate) {
      if (isIsolated) {
        const placement = caps.placementFor('isolated');
        const resolved = await caps.resolveIsolatedPaths(current);
        const { inPlace, storePath } = await placement.checkSlotInPlace(current, {
          sourcePath: resolved.sourcePath,
          slotPath: resolved.slotPath,
        });
        if (inPlace) {
          path = resolved.slotPath ?? await caps.candidateWorkspacePath(current);
          lease = caps.locks.acquire(path, { taskId: current.taskId, explicitRelease: true });
          try {
            await assertVerifiedCandidate(current, entry.candidate, path, caps.auditDeps);
          } finally {
            caps.locks.release(path, lease.nonce);
            lease = null;
          }
        } else {
          const verification = current?.execution?.verification;
          if (!storePath
            || !(await placement.verifyImmutableCandidateRef(storePath, current))
            || (verification?.status !== 'passed' && verification?.optionalOnlyFailure !== true)
            || verification.snapshot !== entry.candidate
            || current.diff?.candidate?.digest !== entry.candidate) {
            throw new JobError('JOB_CANDIDATE_DRIFT', 'the isolated candidate commit could not be verified in store');
          }
          environmentRecheck = 'skipped-slot-reused';
        }
      } else {
        path = await caps.candidateWorkspacePath(current);
        lease = caps.locks.acquire(path, { taskId: current.taskId, explicitRelease: true });
        await assertVerifiedCandidate(current, entry.candidate, path, caps.auditDeps);
      }
    }

    if (!recovered && await caps.isRetiredStage(current)) {
      throw new JobError('JOB_RUN_FINAL_REVIEW_REQUIRED', 'managed run final-review guardrail is unavailable');
    }
    if (!recovered && caps.decisions !== null) {
      const blocking = caps.decisions.blockingStatusForTask(current.taskId);
      if (blocking.blocked) {
        throw new JobError(
          JOB_CODES.decisionBlocking,
          `cannot accept task while unresolved host decisions remain: ${blocking.reasons.join('; ')}`,
          {
            taskId: current.taskId,
            corrupted: blocking.corrupted,
            openDecisions: blocking.openDecisions,
            unknownDecisions: blocking.unknownDecisions,
          },
        );
      }
    }
    if (!recovered && current?.scopeEvaluation?.blocking === true) {
      throw new JobError(
        JOB_CODES.taskScopeViolation,
        `task changes violate declared taskScope or require manual scope verification (${current.scopeEvaluation.status})`,
        { taskId: current.taskId, scopeEvaluation: current.scopeEvaluation },
      );
    }
    if (!recovered) {
      const decisionItems = caps.decisions !== null
        ? (caps.decisions.taskDecisionSummary(current.taskId)?.items ?? [])
        : (Array.isArray(current?.decisions?.items) ? current.decisions.items : []);
      const verifiedException = resolveVerifiedVerificationException(current, decisionItems);
      if (verifiedException !== null) {
        entry.verificationException = verifiedException;
      } else if (current?.execution?.verification?.status === 'failed') {
        const v = current.execution.verification;
        const exitCode = Number.isInteger(v.lastTestExitCode)
          ? v.lastTestExitCode
          : (Number.isInteger(v.lastExitCode) ? v.lastExitCode : null);
        throw new JobError(
          JOB_CODES.verificationFailed,
          'cannot accept or promote a delivery whose verification failed without a valid, pre-declared, candidate-bound optional-check exception',
          {
            taskId: current.taskId,
            verificationStatus: v.status,
            ...(exitCode !== null ? { lastExitCode: exitCode } : {}),
            recoveryAction: 'request-changes-and-fix-verification',
          },
        );
      }
    }
    if (isIsolated) {
      const hardViolations = Array.isArray(current?.placement?.boundaryViolations)
        ? current.placement.boundaryViolations
        : [];
      if (!recovered && hardViolations.length > 0 && entry.acknowledgeBoundaryViolation !== true) {
        throw new JobError(
          JOB_CODES.boundaryViolation,
          'isolated worker accessed paths outside its slot; reject or pass acknowledgeBoundaryViolation: true to accept',
          { taskId: current.taskId, boundaryViolations: hardViolations },
        );
      }
      if (hardViolations.length > 0 && entry.acknowledgeBoundaryViolation === true) {
        entry.boundaryViolationAcknowledged = true;
      }
    }
    return { path, lease, environmentRecheck };
  } catch (error) {
    if (lease) caps.locks.release(path, lease.nonce);
    throw error;
  }
}

async function promoteIsolatedCandidate(record, current, entry, recovered, environmentRecheck, caps) {
  const placement = caps.placementFor('isolated');
  const resolved = await caps.resolveIsolatedPaths(current);
  const sourcePath = resolved.sourcePath ?? current.sourcePath;
  const liveTask = caps.getLiveTask(current.taskId);
  const storedPlan = liveTask?.verificationPlan
    ?? current?.placement?.verificationPlan
    ?? current?.execution?.verification?.hostVerification?.plan
    ?? null;
  const driftPlan = Array.isArray(storedPlan) && storedPlan.length > 0 ? storedPlan : null;
  const promoted = recovered ?? await placement.promote(current, {
    sourcePath,
    ...(driftPlan || current.placement.registeredPlanDigest ? {
      runVerificationPlan: (dir, options) => caps.verifySourceDrift(current, sourcePath, dir, driftPlan, options),
    } : {}),
    onTransactionState: async (tx) => { syncPromotionState(tx, record, current, caps.getLiveTask(current.taskId)); },
  });
  entry.promotion = environmentRecheck
    ? { ...promoted.promotion, environmentRecheck }
    : promoted.promotion;
  syncPromotionState(entry.promotion, record, current, caps.getLiveTask(current.taskId));
  return async () => {
    await promoted.finalizeCleanup();
    const parentConflictId = current?.placement?.conflictContext?.parentTaskId;
    if (parentConflictId) {
      const storePath = current?.placement?.storePath
        ?? (resolved.slotPath ? resolve(dirname(resolved.slotPath), 'store.git') : null);
      if (storePath && !recordedPathIsMasked(storePath)) {
        const context = current.placement.conflictContext;
        for (const id of context.conflictTaskIds ?? [parentConflictId]) {
          await placement.clearConflictRef(storePath, id);
        }
      }
    }
  };
}

/**
 * Single unified review-candidate transaction coordinator (<= 90 lines).
 * Handles applied-tx recovery, lock-inside eligibility & verification checks,
 * isolated three-way promotion, durable acceptance persistence, and post-commit cleanup.
 */
export async function withReviewCandidateFlow(record, entry, write, caps) {
  if (entry.decision !== HOST_REVIEW_STATES.accepted) return await write();
  let path = null;
  let lease = null;
  let current = record;
  let finalizeCleanup = null;
  try {
    try {
      if (entry.historical) {
        current = (await caps.storedTaskRow(record.taskId, record.connectionId)) ?? record;
      }
      const isIsolated = current?.isolation === 'isolated' || current?.placement?.mode === 'isolated';
      let recovered = null;
      if (isIsolated) {
        const isolated = caps.placementFor('isolated');
        const paths = await caps.resolveIsolatedPaths(current);
        const prior = await isolated.readPromotionState(current, paths);
        if (['applied', 'applying', 'needs-attention'].includes(prior?.state)) {
          recovered = await isolated.promote(current, {
            sourcePath: paths.sourcePath,
            recoveryOnly: true,
            onTransactionState: async (tx) => { current.placement.promotion = record.placement.promotion = tx; },
          });
        }
        if (!recovered) {
          const liveCheck = caps.getLiveTask(current.taskId);
          if (liveCheck) {
            assertReviewEligible(liveCheck, entry.decision, prior, { live: true });
          } else {
            assertReviewEligible(current, entry.decision, prior, { historical: true });
            await caps.verifyHistoricalStopProofForReview(current, entry.decision, prior);
          }
          assertSealedBinding(current);
          if (current.placement.registeredPlanDigest && (!entry.candidate
            || (current.execution?.verification?.status !== 'passed' && current.execution?.verification?.optionalOnlyFailure !== true))) {
            throw new JobError('JOB_CANDIDATE_DRIFT', 'registered verification has no confirmed passing candidate');
          }
          const { storePath } = await isolated.checkSlotInPlace(current, paths);
          if (!storePath || !(await isolated.verifyImmutableCandidateRef(storePath, current))) {
            throw new JobError('JOB_CANDIDATE_DRIFT', 'sealed candidate unavailable');
          }
        }
      }
      const pre = await verifyAcceptancePrerequisites(current, entry, isIsolated, recovered, caps);
      path = pre.path;
      lease = pre.lease;
      if (isIsolated) {
        finalizeCleanup = await promoteIsolatedCandidate(record, current, entry, recovered, pre.environmentRecheck, caps);
      }
    } catch (error) {
      const failedPromo = record?.placement?.promotion ?? current?.placement?.promotion ?? null;
      if (failedPromo && (failedPromo.state === 'conflict' || failedPromo.state === 'needs-attention')
        && caps.history && typeof caps.history.update === 'function') {
        await caps.history.update(current.taskId, (row) => (!row || !row.placement
          ? row
          : { ...row, placement: { ...row.placement, promotion: structuredClone(failedPromo) } })).catch(() => {});
      }
      entry.validationError = error instanceof WorkspaceError && error.code === LOCK_CODES.busy
        ? new JobError(JOB_CODES.busy, error.message, redactDeep(error.details ?? {}))
        : (error instanceof PlacementError ? new JobError(error.code, error.message, redactDeep(error.details ?? {})) : error);
      entry.state = REVIEW_PERSISTENCE_STATES.failed;
      throw entry.validationError;
    }
    const result = await write();
    if (typeof finalizeCleanup === 'function') await finalizeCleanup();
    return result;
  } finally {
    if (lease) caps.locks.release(path, lease.nonce);
  }
}

/**
 * Delivery verification during worker execution.
 * Computes `planDigest` ONCE and reuses it for both `hostVerification` and `registeredPlanDigest` (§5.8).
 */
export async function verifyDeliveryFlow(task, { sessionId, attempt }, caps) {
  const monitor = caps.ensureMonitor(task);
  monitor.noteVerifiedProgress(`verify:${attempt}`);
  const before = await caps.captureCandidate(task);
  if (before === null) return { status: 'blocked', checks: [], gateRetries: attempt };
  const onHost = task.effective.worker.sandboxMode === FULL_WORKER_SANDBOX_MODE;
  const signal = task.controller.signal;
  const configurationDigest = () => executionIdentity(captureBaselineConfigSnapshot(task.executionPath)?.digests);
  const registeredConfig = onHost ? configurationDigest() : null;
  const candidateMatches = (snapshot) => {
    if (!snapshot) return false;
    if (snapshot.digest === before.digest) return true;
    const delta = compareContentSnapshots(before, snapshot);
    return !delta.headChanged && !delta.truncated && delta.files.every((p) =>
      task.verificationPlan.every((check) => check.unrelatedPaths?.includes(p)));
  };
  const assertBindings = onHost ? async () => {
    if (!candidateMatches(await caps.captureCandidate(task)) || configurationDigest() !== registeredConfig) {
      throw new JobError('JOB_CANDIDATE_DRIFT', 'the candidate or build configuration changed before the registered check');
    }
    await caps.assertStandingHostVerificationAccess(task, task.sourcePath, signal);
  } : undefined;
  const executeChecks = onHost ? executeHostVerificationPlan : executeVerificationPlan;
  const checks = await executeChecks(task.verificationPlan, {
    sandbox: caps.getSandbox?.(),
    workspacePath: task.executionPath,
    isolation: task.effective.worker.isolation,
    sessionId,
    signal,
    assertBindings,
    snapshotInputs: async (check) => (await captureContentSnapshot(caps.auditDeps, task.executionPath, check)).digest,
    onCheck: ({ index, timeoutSeconds, status }) => {
      if (timeoutSeconds !== undefined) {
        monitor.activeCheck = { callId: `verify-${attempt}-${index}`, deadlineAt: caps.clock() + timeoutSeconds * 1000 };
      } else {
        monitor.activeCheck = null;
        if (status === 'passed') monitor.noteVerifiedProgress(`verify:${attempt}:${index}`);
      }
    },
  });
  const after = await caps.captureCandidate(task);
  if (!candidateMatches(after) || (onHost && configurationDigest() !== registeredConfig)) {
    return { status: 'stale', checks, gateRetries: attempt };
  }
  const mandatoryChecks = checks.filter((check) => check.optional !== true);
  const optionalChecks = checks.filter((check) => check.optional === true);
  const blocked = checks.length !== task.verificationPlan.length
    || checks.some((check) => check.status === 'blocked' || check.status === 'timed-out')
    || (onHost && !(await caps.hasStandingHostVerificationAccess(task.sourcePath, signal)));
  const mandatoryFailed = mandatoryChecks.some((check) => check.status === 'failed');
  const optionalFailedChecks = optionalChecks.filter((check) => check.status === 'failed');
  const failed = mandatoryFailed || optionalFailedChecks.length > 0;
  const optionalOnlyFailure = !blocked && !mandatoryFailed && optionalFailedChecks.length > 0;
  const lastFailedExitCode = [...checks].reverse().find((check) => check.status === 'failed' && Number.isInteger(check.exitCode))?.exitCode ?? null;
  const planDigest = executionIdentity(task.verificationPlan);
  const hostVerification = !onHost && blocked && !failed && canVerifyOnHost(task.verificationPlan, checks)
    && typeof caps.history?.update === 'function'
    ? {
      plan: task.verificationPlan,
      planDigest,
      configurationDigest: executionIdentity(captureBaselineConfigSnapshot(task.executionPath)?.digests),
    }
    : null;
  return {
    status: failed ? 'failed' : blocked ? 'blocked' : 'passed',
    checks,
    gateRetries: attempt,
    snapshot: after.digest,
    ...(lastFailedExitCode !== null ? { lastTestExitCode: lastFailedExitCode } : {}),
    ...(optionalOnlyFailure ? { optionalOnlyFailure: true } : {}),
    repairable: failed && !blocked && attempt === 0 && !verificationCountError(checks),
    registeredPlanDigest: planDigest,
    ...(onHost ? { source: 'host' } : {}),
    ...(hostVerification ? { hostVerification } : {}),
  };
}

export async function verifySourceDriftFlow(record, sourcePath, workDir, rawPlan, { signal } = {}, caps) {
  const facts = record.placement;
  const plan = normalizeVerificationPlan(rawPlan);
  const ceiling = record.effective?.worker?.sandboxMode ?? record.permission?.standingSandboxMode;
  const controller = new AbortController();
  const runSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const workspacePath = await resolveWorkspacePath(workDir);
  const planDigest = plan ? executionIdentity(plan) : null;
  const assertBindings = async () => {
    if (ceiling !== FULL_WORKER_SANDBOX_MODE || !plan || !Array.isArray(facts.carryPaths)
      || typeof facts.reverifyOnSourceDrift !== 'boolean'
      || planDigest !== facts.registeredPlanDigest
      || facts.registeredPlanDigest !== record.execution?.verification?.registeredPlanDigest) {
      throw new JobError('JOB_HOST_VERIFICATION_UNAVAILABLE', 'original verification inputs or authorization missing, submit a new task');
    }
    await caps.assertStandingHostVerificationAccess(record, sourcePath, runSignal);
    if (await caps.isRetiredStage(record)) throw new JobError('JOB_RUN_RETIRED', 'managed runs are read-only in this version');
    runSignal.throwIfAborted();
  };
  if (caps.hostVerificationExecutions.has(record.taskId)) throw new JobError('JOB_HOST_VERIFICATION_BUSY', 'verification already active');
  const completed = Promise.withResolvers();
  caps.hostVerificationExecutions.set(record.taskId, {
    owner: record.connectionId, runId: record.runId, controller, done: completed.promise,
  });
  try {
    await assertBindings();
    const checks = await executeHostVerificationPlan(plan, {
      workspacePath,
      isolation: 'isolated',
      signal: runSignal,
      assertBindings,
      snapshotInputs: async (check) => (await captureContentSnapshot(caps.auditDeps, workspacePath, check)).digest,
    });
    await assertBindings();
    const passed = checks.length === plan.length && checks.every((check) => check.status === 'passed');
    return { status: passed ? 'passed' : 'failed', checks };
  } finally {
    caps.hostVerificationExecutions.delete(record.taskId);
    completed.resolve();
  }
}

export async function reverifyDeliveryFlow({ taskId, connectionId, candidate, verificationPlan, signal }, caps) {
  if (candidate !== undefined) {
    if (verificationPlan !== undefined) {
      throw new JobError('JOB_VERIFICATION_PLAN_INVALID', 'a candidate retry uses its registered verification plan');
    }
    return await caps.verifyPendingDelivery({ taskId, connectionId, candidate, signal }, 'native');
  }
  let plan;
  try {
    plan = normalizeVerificationPlan(verificationPlan);
  } catch (cause) {
    throw new JobError('JOB_VERIFICATION_PLAN_INVALID', cause.message);
  }
  if (!plan) throw new JobError('JOB_VERIFICATION_PLAN_INVALID', 'verificationPlan is required');
  const row = await caps.storedTaskRow(taskId, connectionId);
  const live = caps.getLiveTask(taskId);
  if (row?.isolation === 'isolated' || live?.placement?.mode === 'isolated') {
    throw new JobError(
      JOB_CODES.reviewNotReviewable,
      'isolated deliveries seal an immutable candidate commit and do not support in-place reverifyDelivery without a candidate; use continueFromTaskId for follow-up edits or pass candidate to retry pending verification',
      { taskId, isolation: 'isolated' },
    );
  }
  if (row?.state !== TASK_STATES.awaitingHostReview || row.isolation !== 'shared' || row.hostAcceptance
    || (live && (!live.cleanupSettled || !live.native.settled))) {
    throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'a settled shared-workspace delivery awaiting a decision is required');
  }
  if (await caps.isRetiredStage(row)) {
    throw new JobError('JOB_RUN_FINAL_REVIEW_REQUIRED', 'managed run final-review guardrail is unavailable');
  }
  const placement = await caps.verificationPlacement(row, signal);
  if (!placement?.sessionId) {
    throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'the original native session is unavailable');
  }
  const path = placement.path;
  const baseHead = row.baseline?.head ?? row.diff?.baseHead ?? null;
  const lease = caps.locks.acquire(path, { taskId, explicitRelease: true });
  try {
    const before = await captureContentSnapshot(caps.auditDeps, path);
    const planDigest = executionIdentity(plan);
    const previous = row.execution?.verification;
    const hostAccessStillAllowed = () => caps.hasStandingHostVerificationAccess(row.sourcePath, signal);
    if (previous?.reverifyPlan === planDigest && previous.snapshot === before.digest
      && (previous.source !== 'host' || await hostAccessStillAllowed())
      && await caps.verifyCheckBindings(path, previous)) {
      return { taskId, candidate: before.digest, status: 'passed', repeated: true };
    }
    if (baseHead && before.head !== baseHead) throw new JobError('JOB_CANDIDATE_DRIFT', 'the original workspace HEAD changed');
    const registeredPlanDigest = previous?.registeredPlanDigest;
    const matchesRegisteredPlan = registeredPlanDigest === planDigest;
    const onHost = row.permission?.standingSandboxMode === FULL_WORKER_SANDBOX_MODE
      && matchesRegisteredPlan && await hostAccessStillAllowed();
    const executeChecks = onHost ? executeHostVerificationPlan : executeVerificationPlan;
    const checks = await executeChecks(plan, {
      sandbox: caps.getSandbox?.(),
      workspacePath: path,
      isolation: 'shared',
      signal,
      sessionId: placement.sessionId,
      assertBindings: onHost ? async () => {
        await caps.assertStandingHostVerificationAccess(row, row.sourcePath, signal);
        if ((await captureContentSnapshot(caps.auditDeps, path)).digest !== before.digest) {
          throw new JobError('JOB_CANDIDATE_DRIFT', 'the candidate changed before the registered check');
        }
      } : undefined,
      snapshotInputs: async (check) => (await captureContentSnapshot(caps.auditDeps, path, check)).digest,
    });
    const after = await captureContentSnapshot(caps.auditDeps, path);
    if (signal?.aborted || before.digest !== after.digest) return { taskId, status: 'stale', checks };
    if (checks.some((check) => check.status === 'failed')) return { taskId, status: 'failed', checks };
    if (checks.length !== plan.length || checks.some((check) => check.status !== 'passed')) {
      return { taskId, status: 'blocked', checks };
    }
    const diff = await captureDiff(caps.auditDeps, path, { head: baseHead ?? before.head });
    const current = await captureContentSnapshot(caps.auditDeps, path);
    if (current.digest !== after.digest || signal?.aborted) return { taskId, status: 'stale', checks };
    if (onHost && !(await hostAccessStillAllowed())) return { taskId, status: 'blocked', checks };
    const nextCandidate = { digest: current.digest };
    const verification = {
      status: 'passed',
      snapshot: current.digest,
      checks,
      reverifyPlan: planDigest,
      ...(registeredPlanDigest ? { registeredPlanDigest } : {}),
      ...(onHost ? { source: 'host' } : {}),
    };
    await caps.history.update(taskId, (latest) => {
      if (latest.state !== TASK_STATES.awaitingHostReview || latest.hostAcceptance) {
        throw new JobError(JOB_CODES.reviewNotReviewable, 'the delivery is no longer awaiting a decision');
      }
      return { ...latest, diff: { ...latest.diff, ...diff, candidate: nextCandidate }, execution: { ...latest.execution, verification } };
    });
    if (live) {
      live.diff = { ...live.diff, ...diff, candidate: nextCandidate };
      live.execution.verification = verification;
    }
    return { taskId, candidate: current.digest, status: 'passed', checks };
  } finally {
    caps.locks.release(path, lease.nonce);
  }
}

export async function verifyPendingDeliveryFlow({ taskId, connectionId, candidate, signal }, source, caps) {
  if (!/^[0-9a-f]{64}$/u.test(candidate ?? '')) {
    throw new JobError('JOB_REVIEW_CANDIDATE_REQUIRED', 'verification requires the approved candidate digest');
  }
  const row = await caps.storedTaskRow(taskId, connectionId);
  if (!row) throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId });
  const live = caps.getLiveTask(taskId);
  if (await caps.isRetiredStage(row)) {
    throw new JobError('JOB_RUN_RETIRED', 'managed runs are read-only in this version');
  }
  await caps.assertHostVerificationActive(row, signal);
  const verification = row.execution?.verification;
  if (row.state === TASK_STATES.awaitingHostReview && verification?.source === source) {
    const placement = await caps.verificationPlacement(row, signal);
    await assertVerifiedCandidate(row, candidate, placement.path, caps.auditDeps);
    return { taskId: row.taskId, candidate, status: 'passed', repeated: true };
  }
  const pending = verification?.hostVerification;
  if (row.state !== TASK_STATES.awaitingHostVerification || row.nativeStopped !== true || !pending
    || (live && (!live.cleanupSettled || !live.native.settled))) {
    throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'a settled delivery waiting for registered checks is required');
  }
  if (!candidate || candidate !== row.diff?.candidate?.digest || candidate !== verification.snapshot) {
    throw new JobError('JOB_CANDIDATE_DRIFT', 'retrying registered checks requires the original candidate digest');
  }
  const { plan, planDigest, configurationDigest } = pending;
  const nativeChecks = verification.nativeChecks ?? verification.checks;
  if (executionIdentity(plan) !== planDigest || !canVerifyOnHost(plan, nativeChecks)) {
    throw new JobError('JOB_HOST_VERIFICATION_UNAVAILABLE', 'the original registered checks are unavailable');
  }

  const controller = new AbortController();
  const runSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  if (caps.hostVerificationExecutions.has(row.taskId)) {
    throw new JobError('JOB_HOST_VERIFICATION_BUSY', 'host verification is already running for this task');
  }
  const completed = Promise.withResolvers();
  caps.hostVerificationExecutions.set(row.taskId, {
    owner: row.connectionId, runId: row.runId, controller, done: completed.promise,
  });
  let path;
  let lease;
  let result;
  try {
    const placement = await caps.verificationPlacement(row, runSignal);
    path = placement.path;
    if (source === 'native' && !placement.sessionId) {
      throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'the original native session is unavailable');
    }
    let isolatedLeaseOwner = null;
    if (row.isolation === 'isolated') {
      assertSealedBinding(row);
      isolatedLeaseOwner = await caps.resolveHistoricalSlotLeaseOwner(row);
      const ownsSlot = await caps.placementFor('isolated').verifySlotLeaseOwner(row, isolatedLeaseOwner, {
        sourcePath: placement.source ?? row.sourcePath,
        slotPath: path,
      });
      if (!ownsSlot) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the isolated slot lease is no longer held for pending verification');
      }
    }
    lease = caps.locks.acquire(path, { taskId: row.taskId, explicitRelease: true });
    const current = await caps.storedTaskRow(row.taskId, connectionId);
    if (current?.state === TASK_STATES.awaitingHostReview && current.execution?.verification?.source === source) {
      await assertVerifiedCandidate(current, candidate, path, caps.auditDeps);
      return { taskId: row.taskId, candidate, status: 'passed', repeated: true };
    }
    if (current?.state !== TASK_STATES.awaitingHostVerification) {
      throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'the pending verification changed');
    }
    const capture = () => captureContentSnapshot(caps.auditDeps, path);
    const config = () => captureBaselineConfigSnapshot(path);
    const before = await capture();
    const baselineConfig = config();
    const inputDigests = new Map(plan.map((check, index) => [check, nativeChecks[index].inputsDigest]));
    const snapshotInputs = async (check) => {
      await caps.assertHostVerificationActive(row, runSignal);
      const snapshot = await captureContentSnapshot(caps.auditDeps, path, check);
      if (snapshot.digest !== inputDigests.get(check)) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the original check inputs changed');
      }
      return snapshot.digest;
    };
    if (before.digest !== candidate || executionIdentity(baselineConfig?.digests) !== configurationDigest) {
      throw new JobError('JOB_CANDIDATE_DRIFT', 'the original candidate or build configuration changed');
    }
    await Promise.all(plan.map(snapshotInputs));
    await caps.assertHostVerificationActive(row, runSignal);
    const assertBindings = async () => {
      await caps.assertHostVerificationActive(row, runSignal);
      if ((await capture()).digest !== candidate || executionIdentity(config()?.digests) !== configurationDigest) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the original candidate or build configuration changed');
      }
    };
    const context = { workspacePath: path, isolation: row.isolation, signal: runSignal, snapshotInputs, assertBindings };
    const checks = source === 'host'
      ? await executeHostVerificationPlan(plan, context)
      : await executeVerificationPlan(plan, { ...context, sandbox: caps.getSandbox?.(), sessionId: placement.sessionId });
    const after = await capture();
    const inputsUnchanged = await Promise.all(plan.map(snapshotInputs)).then(() => true, () => false);
    const stale = before.digest !== after.digest || !inputsUnchanged
      || executionIdentity(config()?.digests) !== configurationDigest;
    const status = stale ? 'stale' : checks.some((check) => check.status === 'failed') ? 'failed'
      : checks.length === plan.length && checks.every((check) => check.status === 'passed') ? 'passed' : 'blocked';
    const retryable = status === 'stale' || (status === 'blocked' && (source === 'host' || canVerifyOnHost(plan, checks)));
    const state = status === 'passed' ? TASK_STATES.awaitingHostReview
      : retryable ? TASK_STATES.awaitingHostVerification : TASK_STATES.failed;
    const { hostVerification: _, ...previousVerification } = verification;
    const nextVerification = {
      ...previousVerification,
      status,
      checks,
      nativeChecks,
      source,
      ...(status === 'passed' ? { reverifyPlan: planDigest } : {}),
      ...(state === TASK_STATES.awaitingHostVerification ? { hostVerification: pending } : {}),
    };
    const error = state === TASK_STATES.failed
      ? (status === 'failed'
        ? verificationCountError(checks) ?? { code: 'JOB_VERIFICATION_FAILED', message: 'registered checks failed during verification retry' }
        : { code: 'JOB_VERIFICATION_UNCONFIRMED', message: 'registered checks could not be confirmed in the native sandbox' })
      : null;
    await caps.assertHostVerificationActive(row, runSignal);
    caps.assertRecordNotBeingRemoved(row.taskId);
    await caps.history.update(row.taskId, (latest) => {
      if (latest.state !== TASK_STATES.awaitingHostVerification || latest.diff?.candidate?.digest !== candidate
        || latest.execution?.verification?.hostVerification?.planDigest !== planDigest) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the pending verification changed');
      }
      return { ...latest, state, phase: state, error, execution: { ...latest.execution, verification: nextVerification } };
    });
    if (live) {
      live.state = state;
      live.phase = state;
      live.error = error;
      live.execution.verification = nextVerification;
      live.historySavedAt = caps.clock();
    }
    result = { taskId: row.taskId, candidate, status, state, checks };
    if (row.isolation === 'isolated' && state !== TASK_STATES.awaitingHostVerification && isolatedLeaseOwner !== null) {
      let released = false;
      try {
        released = await caps.placementFor('isolated').release(row.placement ?? live?.placement, isolatedLeaseOwner, {
          sourcePath: placement.source ?? row.sourcePath,
        }) === true;
      } catch {
        released = false;
      }
      if (live) {
        live.slotLeaseReleased = released;
        if (!released) {
          live.cleanupSettled = false;
          live.capacityReleased = false;
          live.cleanupError = {
            code: JOB_CODES.nativeNotStopped,
            message: 'isolated slot lease could not be released after verification; lease stays held',
          };
        }
      }
    }
  } finally {
    if (lease) caps.locks.release(path, lease.nonce);
    caps.hostVerificationExecutions.delete(row.taskId);
    completed.resolve();
  }
  return result;
}

export async function resolveHistoricalSlotLeaseOwner(row, isRetiredStage) {
  if (row?.placement?.conflictContext) return row.taskId;
  if (await isRetiredStage(row)) {
    return managedLeaseOwner(row.connectionId, row.runId) ?? row.taskId;
  }
  return row.taskId;
}

async function candidateWorkspacePath(record, sessionStore) {
  if (typeof record.executionPath === 'string' && !recordedPathIsMasked(record.executionPath)) {
    return record.executionPath;
  }
  const candidate = record.executionWorkspacePath ?? record.sourcePath;
  if (typeof candidate === 'string' && !recordedPathIsMasked(candidate)) return candidate;
  const identity = await sessionStore?.get(record.taskId);
  const path = identity?.executionPath;
  if (typeof path === 'string' && recordedDirectoryIs({ path: candidate, digest: record.executionPathDigest }, path)) {
    return path;
  }
  throw new JobError('JOB_CANDIDATE_DRIFT', 'the original workspace path cannot be confirmed');
}

async function assertHostVerificationActive(record, signal, { isAuthorized, executionControl, assertRunActive }) {
  if (signal?.aborted || !isAuthorized()) {
    throw new JobError('JOB_HOST_VERIFICATION_UNAVAILABLE', 'the host verification authorization is no longer active');
  }
  if (record.runId && executionControl) await assertRunActive(record.connectionId, record.runId);
}

async function hasStandingHostVerificationAccess(path, signal, { isAuthorized, settings }) {
  if (signal?.aborted || !isAuthorized()) return false;
  const mode = resolveWorkerSandboxMode(await settings.read(), path);
  return mode === FULL_WORKER_SANDBOX_MODE && !signal?.aborted && isAuthorized();
}

async function verificationPlacement(row, sessionStore) {
  const identity = await sessionStore?.get(row.taskId);
  if (!identity || identity.isolation !== row.isolation) {
    throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'the original execution placement is unavailable');
  }
  const [source, path] = await Promise.all([
    resolveWorkspacePath(identity.sourcePath).catch(() => null),
    resolveWorkspacePath(identity.executionPath).catch(() => null),
  ]);
  if (!source || !path
    || !recordedDirectoryIs({ path: row.sourcePath, digest: row.sourcePathDigest }, source)
    || !recordedDirectoryIs({ path: row.executionWorkspacePath, digest: row.executionPathDigest }, path)) {
    throw new JobError('JOB_CANDIDATE_DRIFT', 'the original execution directory is missing or changed');
  }
  if (row.isolation === 'shared' && sameSessionPath(path, source)) return { path, source, sessionId: identity.sessionId };
  if (row.isolation === 'isolated') return { path, source, sessionId: identity.sessionId };
  throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'the original workspace placement is unavailable');
}

export function createReviewService(ports) {
  const sessionStore = () => ports.auditDeps?.sessionStore ?? null;
  const caps = {
    ...ports,
    resolveHistoricalSlotLeaseOwner: (row) => resolveHistoricalSlotLeaseOwner(row, ports.isRetiredStage),
    candidateWorkspacePath: (record) => candidateWorkspacePath(record, sessionStore()),
    verificationPlacement: (row) => verificationPlacement(row, sessionStore()),
    assertHostVerificationActive: (record, signal) => assertHostVerificationActive(record, signal, ports),
    hasStandingHostVerificationAccess: (path, signal) => hasStandingHostVerificationAccess(path, signal, ports),
    assertStandingHostVerificationAccess: async (record, path, signal) => {
      await assertHostVerificationActive(record, signal, ports);
      if (!(await hasStandingHostVerificationAccess(path, signal, ports))) {
        throw new JobError('JOB_HOST_VERIFICATION_UNAVAILABLE', 'the workspace full-access authorization is no longer active');
      }
    },
    verifyHistoricalStopProofForReview: (row, decision, promo) => verifyHistoricalStopProofForReview(row, decision, promo, {
      isNativeSessionQuiescent: ports.isNativeSessionQuiescent,
      inspectSlot: ports.inspectHistoricalSlotSettlement,
      locks: ports.locks,
      history: ports.history,
      sessionStore: sessionStore(),
      clock: ports.clock,
    }),
  };
  caps.verifySourceDrift = (record, sourcePath, workDir, plan, opts) =>
    verifySourceDriftFlow(record, sourcePath, workDir, plan, opts, caps);
  caps.verifyPendingDelivery = (req, source) => verifyPendingDeliveryFlow(req, source, caps);
  return caps;
}

function replayOrRefuse(task, recorded, decision, note, completionSummary = null) {
  if (recorded !== null && recorded !== undefined
    && sameConclusion(recorded, decision, note, completionSummary)) {
    return {
      state: REVIEW_PERSISTENCE_STATES.saved,
      decision,
      note,
      completionSummary: typeof recorded.completionSummary === 'string' ? recorded.completionSummary : null,
      done: Promise.resolve(true),
    };
  }
  throw new JobError(JOB_CODES.reviewNotReviewable,
    'this task already has a recorded review; send a follow-up task to record a correction', {
      taskId: task.taskId, state: task.state, recorded: recorded?.state ?? null, requested: decision,
    });
}

function settleReviewWrite(caps, task, entry, ok, error) {
  if (caps.reviewState.get(task.taskId) !== entry) return;
  if (entry.state === REVIEW_PERSISTENCE_STATES.saved) return;
  if (ok) {
    if (!entry.historical) {
      task.hostAcceptance = buildHostAcceptance(entry);
      task.historyError = null;
      task.historySavedAt = caps.clock();
    }
    entry.state = REVIEW_PERSISTENCE_STATES.saved;
    entry.confirmedAt = caps.clock();
    entry.error = null;
    return;
  }
  if (!entry.historical) {
    task.hostAcceptance = null;
    task.historyError = error;
    task.historySavedAt = null;
  }
  entry.state = REVIEW_PERSISTENCE_STATES.failed;
  entry.error = error;
}

async function runReviewWrite(record, entry, caps, persist) {
  try {
    await withReviewCandidateFlow(record, entry, persist, caps);
  } catch (error) {
    if (entry.validationError) return false;
    settleReviewWrite(caps, record, entry, false, {
      code: typeof error?.code === 'string' ? error.code : JOB_CODES.historyFailed,
      message: diagnostic(error?.message ?? error, 300),
    });
    return false;
  }
  settleReviewWrite(caps, record, entry, true, null);
  return true;
}

async function writeReviewFlow(task, entry, caps) {
  return await runReviewWrite(task, entry, caps, () => {
    const view = caps.view(task);
    attachContinuationProof(view, task);
    if (entry.promotion && view.placement && typeof view.placement === 'object') {
      view.placement = { ...view.placement, promotion: structuredClone(entry.promotion) };
    }
    view.hostAcceptance = buildHostAcceptance(entry);
    return caps.history.save(view);
  });
}

async function writeHistoryReviewFlow(record, entry, caps) {
  const { taskId } = record;
  return await runReviewWrite(record, entry, caps, () => caps.history.update(taskId, (row) => {
    if (row?.connectionId !== entry.connectionId) {
      throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId });
    }
    assertReviewEligible(row, entry.decision, entry.promotion ?? row?.placement?.promotion ?? null, { historical: true });
    if (row.hostAcceptance !== null && row.hostAcceptance !== undefined) {
      if (sameConclusion(row.hostAcceptance, entry.decision, entry.note, entry.completionSummary)) return row;
      throw new JobError(JOB_CODES.reviewNotReviewable,
        'this task already has a recorded review; send a follow-up task to record a correction', { taskId });
    }
    row.hostAcceptance = buildHostAcceptance(entry);
    const nextPromo = entry.promotion ?? record.placement?.promotion ?? null;
    if (nextPromo && (row.placement || record.placement)) {
      row.placement = { ...(row.placement ?? record.placement), promotion: structuredClone(nextPromo) };
    }
    return row;
  }));
}

function beginReviewPersistence(caps, record, decision, note, completionSummary = null, candidate = null, resolvedPromo = null, acknowledgeBoundaryViolation = false, { historical = false } = {}) {
  const key = record.taskId;
  caps.assertRecordNotBeingRemoved(key);
  assertReviewEligible(record, decision, resolvedPromo, historical ? { historical: true } : { live: true });
  const requiredMethod = historical ? 'update' : 'save';
  if (caps.history === null || caps.history === undefined || typeof caps.history[requiredMethod] !== 'function') {
    throw reviewNotPersistedError(
      'no durable history store is configured, so the review decision was not recorded', record, null,
    );
  }
  const current = caps.reviewState.get(key) ?? null;
  const recorded = record.hostAcceptance ?? null;

  if (current !== null) {
    if (!historical && current.state === REVIEW_PERSISTENCE_STATES.saved) {
      return replayOrRefuse(record, recorded, decision, note, completionSummary);
    }
    if (current.state === REVIEW_PERSISTENCE_STATES.saving
      || current.state === REVIEW_PERSISTENCE_STATES.timedOut) {
      if (sameConclusion(current, decision, note, completionSummary)) return current;
      throw new JobError(JOB_CODES.reviewNotReviewable,
        'a different review decision is being recorded for this task; wait for it or send a follow-up task', {
          taskId: key,
          ...(historical ? {} : { state: record.state, persistence: current.state }),
          recorded: current.decision,
          requested: decision,
        });
    }
  }
  if (recorded !== null && recorded !== undefined) {
    return replayOrRefuse(record, recorded, decision, note, completionSummary);
  }

  const entry = {
    state: REVIEW_PERSISTENCE_STATES.saving,
    decision,
    note,
    completionSummary,
    candidate,
    acknowledgeBoundaryViolation: acknowledgeBoundaryViolation === true,
    startedAt: caps.clock(),
    confirmedAt: null,
    error: null,
    ...(historical ? { historical: true, connectionId: record.connectionId } : {}),
  };
  caps.reviewState.set(key, entry);
  entry.done = historical ? writeHistoryReviewFlow(record, entry, caps) : writeReviewFlow(record, entry, caps);
  entry.done.catch(() => undefined);
  return entry;
}

async function awaitReviewPersistence(caps, record, entry, timeoutMs, { historical = false } = {}) {
  if (entry.state !== REVIEW_PERSISTENCE_STATES.saved) {
    const bound = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : REVIEW_WRITE_TIMEOUT_MS;
    const outcome = await raceOutcome(entry.done, bound);
    if (outcome === REVIEW_OUTCOME_TIMEOUT
      && caps.reviewState.get(record.taskId) === entry
      && entry.state === REVIEW_PERSISTENCE_STATES.saving) {
      entry.state = REVIEW_PERSISTENCE_STATES.timedOut;
    }
  }
  if (entry.state === REVIEW_PERSISTENCE_STATES.failed) {
    if (entry.validationError) throw entry.validationError;
    throw reviewNotPersistedError(
      'the review decision could not be written to history, so it was not recorded',
      record, entry.error ?? record.historyError ?? null,
    );
  }
  let view;
  if (historical) {
    const stored = await caps.storedTaskRow(record.taskId, record.connectionId);
    if (stored === null) {
      throw new JobError(JOB_CODES.historyFailed,
        'the stored record is no longer available, so the review outcome cannot be confirmed from history',
        { taskId: record.taskId, missingRecord: true });
    }
    view = caps.historyViewOf(stored);
  } else {
    view = caps.view(record);
  }
  const promotion = entry.promotion ?? (view.placement?.mode === 'isolated' ? view.placement?.promotion ?? null : null);
  return {
    task: view,
    hostAcceptance: view.hostAcceptance,
    reviewPersistence: view.reviewPersistence,
    ...(promotion ? { promotion } : {}),
  };
}

export async function recordHostReviewFlow(request, caps) {
  const connectionId = typeof request?.connectionId === 'string' ? request.connectionId : null;
  if (connectionId === null) throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', {});
  const taskId = typeof request?.taskId === 'string' ? request.taskId.trim() : '';
  if (taskId === '') throw new JobError(JOB_CODES.reviewInvalid, 'taskId is required', { field: 'taskId' });
  const { decision, note: rawNote } = reviewInput(request);
  const task = caps.getLiveTask(taskId);
  if (task === undefined || task.connectionId !== connectionId) {
    throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId });
  }
  caps.assertRecordNotBeingRemoved(taskId);
  const note = redactText(rawNote);
  const summary = reviewSummary(request?.completionSummary);
  const acknowledgeBoundaryViolation = request?.acknowledgeBoundaryViolation === true;
  let resolvedPromo = null;
  if (task.placement?.mode === 'isolated') {
    resolvedPromo = await caps.placementFor('isolated')
      .readPromotionState(task, { sourcePath: task.sourcePath, slotPath: task.executionPath })
      .catch(() => null);
  }
  const isAppliedRecovery = isAppliedAcceptedPromotion(decision, resolvedPromo);
  if (!isAppliedRecovery) {
    if (task.finishing === true || task.settling === true || task.settlementAttempt !== null) {
      await caps.awaitBoundedSettlement(task);
    } else if (task.terminalPersistenceFailed === true
      && task.capacityReleased === true
      && (!task.native.started || task.native.settled === true)
      && task.cleanupError?.code !== JOB_CODES.nativeNotStopped) {
      await caps.settleLiveTask(task, { initialExit: false });
    }
  }
  assertReviewEligible(task, decision, resolvedPromo, { live: true });
  const candidate = reviewCandidateOf(task, decision, request.candidate);
  const entry = beginReviewPersistence(caps, task, decision, note, summary, candidate, resolvedPromo, acknowledgeBoundaryViolation, { historical: false });
  return await awaitReviewPersistence(caps, task, entry, reviewWaitMs(request), { historical: false });
}

export async function recordHistoricalReviewFlow({ taskId, connectionId }, decision, note, waitMs, completionSummary = undefined, options = undefined, caps) {
  const input = reviewInput({ decision, note });
  decision = input.decision;
  note = redactText(input.note);
  const summary = reviewSummary(completionSummary);
  caps.assertRecordNotBeingRemoved(taskId);
  const row = await caps.storedTaskRow(taskId, connectionId);
  if (row === null) throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId });
  let resolvedPromo = null;
  if (row.isolation === 'isolated' || row.placement?.mode === 'isolated') {
    const resolved = await caps.resolveIsolatedPaths(row);
    resolvedPromo = await caps.placementFor('isolated')
      .readPromotionState(row, { sourcePath: resolved.sourcePath, slotPath: resolved.slotPath })
      .catch(() => null);
  }
  assertReviewEligible(row, decision, resolvedPromo, { historical: true });
  await caps.verifyHistoricalStopProofForReview(row, decision, resolvedPromo);
  const candidate = reviewCandidateOf(row, decision, options?.candidate);
  const acknowledgeBoundaryViolation = options?.acknowledgeBoundaryViolation === true;
  const entry = beginReviewPersistence(caps, row, decision, note, summary, candidate, resolvedPromo, acknowledgeBoundaryViolation, { historical: true });
  return await awaitReviewPersistence(caps, row, entry, waitMs, { historical: true });
}
