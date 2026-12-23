// Unified task lifecycle facts, stop-proof classification, recovery guidance,
// review eligibility gates, and pure value normalizers (L4).
//
// Zero dependency on `JobEngine`: all functions accept narrow task/row facts
// and explicit capability callbacks so live views, historical views, wait,
// reconcile, and review share ONE authoritative source of truth.

import { classifySlotRecord } from '../workspace/placement/slots.js';
export { classifySlotRecord };
import { dirname } from 'node:path';
import { DEFAULT_AGENT_TEAMS_FOR_NEW_TASKS, WORKSPACE_WRITE_SANDBOX_MODE } from '../config/defaults.js';
import { compactHostAcceptance } from '../config/protocol-rules.js';
import { redactDeep, redactText } from '../config/redact.js';
import { RunError, SessionPlacementRefusal, diagnostic } from '../runtime/agent-runner.js';
import { REVIEW_POLICIES, effectiveReviewPolicyOf } from '../runtime/sandbox.js';
import { PLACEMENT_CODES } from '../workspace/placement/index.js';
import { captureContentSnapshot } from '../workspace/audit.js';
import { TASK_SCOPE_CODES } from '../workspace/task-scope.js';
import { continuationIdentityOf, sameRecordedDirectory } from './continuation-identity.js';
import { executionIdentity } from './execution-control.js';
import {
  REVIEW_NOTE_MAX_CHARS,
  normalizeReviewNote,
  reviewNoteLength,
  reviewNoteOverflow,
} from './review-note.js';
import { TASK_DESCRIPTION_FIELDS, canonicalTaskDescription } from './task-descriptions.js';
import { connectedContinuationChainIds } from './task-tree.js';

export const TASK_STATES = Object.freeze({
  pending: 'pending',
  running: 'running',
  awaitingHostVerification: 'awaiting-host-verification',
  awaitingHostReview: 'awaiting-host-review',
  failed: 'failed',
  cancelled: 'cancelled',
});

export const TERMINAL = new Set([
  TASK_STATES.awaitingHostVerification,
  TASK_STATES.awaitingHostReview,
  TASK_STATES.failed,
  TASK_STATES.cancelled,
]);

export const LIVE = new Set([TASK_STATES.pending, TASK_STATES.running]);

export const JOB_CODES = Object.freeze({
  notAuthorized: 'JOB_NOT_AUTHORIZED',
  taskNotFound: 'JOB_TASK_NOT_FOUND',
  promptRequired: 'JOB_PROMPT_REQUIRED',
  promptTooLarge: 'JOB_PROMPT_TOO_LARGE',
  workspaceRequired: 'JOB_WORKSPACE_REQUIRED',
  noProviders: 'JOB_NO_PROVIDERS',
  providerRegistry: 'JOB_PROVIDER_REGISTRY_REQUIRED',
  auditUnavailable: 'JOB_AUDIT_UNAVAILABLE',
  routingRefused: 'JOB_ROUTING_REFUSED',
  busy: 'JOB_WORKSPACE_BUSY',
  concurrency: 'JOB_CONCURRENCY_LIMIT',
  cancelled: 'JOB_CANCELLED',
  disposed: 'JOB_DISPOSED',
  startFailed: 'JOB_START_FAILED',
  overrideInvalid: 'JOB_OVERRIDE_INVALID',
  internal: 'JOB_INTERNAL',
  timeout: 'JOB_TIMEOUT',
  executionFailed: 'JOB_EXECUTION_FAILED',
  localExecutionBlocked: 'JOB_LOCAL_EXECUTION_BLOCKED',
  noOutput: 'JOB_NO_OUTPUT',
  outputTruncated: 'JOB_OUTPUT_TRUNCATED',
  sessionBlocked: 'JOB_SESSION_BLOCKED',
  failed: 'JOB_FAILED',
  nativeNotStopped: 'JOB_NATIVE_NOT_STOPPED',
  historyFailed: 'JOB_HISTORY_FAILED',
  conversationUnavailable: 'JOB_CONVERSATION_UNAVAILABLE',
  continuationRefused: 'JOB_CONTINUATION_REFUSED',
  reviewNotReviewable: 'JOB_REVIEW_NOT_REVIEWABLE',
  verificationFailed: 'JOB_VERIFICATION_FAILED',
  reviewInvalid: 'JOB_REVIEW_INVALID',
  reviewNotPersisted: 'JOB_REVIEW_NOT_PERSISTED',
  descriptionInvalid: 'JOB_DESCRIPTION_INVALID',
  planRetired: 'JOB_PLAN_RETIRED',
  planRefInvalid: 'JOB_PLAN_REF_INVALID',
  planRefConflict: 'JOB_PLAN_REF_CONFLICT',
  planNodeNotFound: 'JOB_PLAN_NODE_NOT_FOUND',
  parentNodeNotFound: 'JOB_PARENT_NODE_NOT_FOUND',
  planSourceMismatch: 'JOB_PLAN_SOURCE_MISMATCH',
  planContinuationConflict: 'JOB_PLAN_CONTINUATION_CONFLICT',
  planDepthExceeded: 'JOB_PLAN_DEPTH_EXCEEDED',
  planCycleDetected: 'JOB_PLAN_CYCLE_DETECTED',
  planStoreUnavailable: 'JOB_PLAN_STORE_UNAVAILABLE',
  promotionConflict: PLACEMENT_CODES.promotionConflict,
  promotionRetry: PLACEMENT_CODES.promotionRetry,
  promotionUnsupported: PLACEMENT_CODES.promotionUnsupported,
  promotionSensitive: PLACEMENT_CODES.promotionSensitive,
  promotionBaseLost: PLACEMENT_CODES.promotionBaseLost,
  promotionReverifyFailed: PLACEMENT_CODES.promotionReverifyFailed,
  promotionFailed: PLACEMENT_CODES.promotionFailed,
  boundaryViolation: PLACEMENT_CODES.boundaryViolation,
  isolationRequiresFullAccess: PLACEMENT_CODES.isolationRequiresFullAccess,
  isolationMismatch: 'JOB_ISOLATION_MISMATCH',
  sharedChangeConfirmationStale: 'JOB_SHARED_CHANGE_CONFIRMATION_STALE',
  sharedChangeConfirmationInvalid: 'JOB_SHARED_CHANGE_CONFIRMATION_INVALID',
  slotUnavailable: PLACEMENT_CODES.slotUnavailable,
  decisionBlocking: 'JOB_DECISION_BLOCKING',
  taskScopeInvalid: TASK_SCOPE_CODES.invalid,
  taskScopeViolation: TASK_SCOPE_CODES.violation,
});

export const HOST_REVIEW_STATES = Object.freeze({
  accepted: 'accepted',
  changesRequested: 'changes-requested',
});

export const HOST_REVIEW_BY = 'host-commander';

export const REVIEW_PERSISTENCE_STATES = Object.freeze({
  none: 'none',
  saving: 'saving',
  saved: 'saved',
  failed: 'failed',
  timedOut: 'timed-out',
});

export const OBSERVE_TASK_REASONS = Object.freeze({
  heartbeat: 'heartbeat',
  attention: 'attention',
  permission: 'permission',
  question: 'question',
  needsVerification: 'needs-verification',
  ready: 'ready',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
});

export const REVIEW_WRITE_TIMEOUT_MS = 25_000;
export const REVIEW_OUTCOME_TIMEOUT = Symbol('review-write-timeout');
export const OBSERVE_WAIT_MS = 25_000;

export class JobError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'JobError';
    this.code = code;
    this.details = details;
  }
}

export function projectTaskLifecycleFacts(task, { internal = false, committed = false } = {}) {
  const finishing = task.finishing === true;
  const settling = !committed && (finishing || task.settling === true || task.settlementAttempt !== null);
  const state = (finishing
    && (task.state === TASK_STATES.awaitingHostReview || task.state === TASK_STATES.failed)
    && internal !== true)
    ? TASK_STATES.running
    : task.state;
  const persistenceFailed = internal !== true && task.terminalPersistenceFailed === true;
  const showStopFacts = task.cancelRequested || task.cleanupSettled || task.capacityReleased || TERMINAL.has(task.state);
  const stopUnconfirmed = task.cleanupError?.code === JOB_CODES.nativeNotStopped
    || (task.native?.started === true && task.native.settled !== true && TERMINAL.has(task.state));
  const cleanupSettled = internal === true
    ? (task.capacityReleased === true || task.cleanupSettled === true)
    : (task.cleanupSettled === true && !settling && !persistenceFailed);
  const nativeStopped = showStopFacts
    ? ((!task.native.started || task.native.settled === true)
      && task.cleanupError?.code !== JOB_CODES.nativeNotStopped)
    : undefined;
  return {
    state,
    finishing,
    settling,
    showStopFacts,
    nativeStopped,
    cleanupSettled,
    stopUnconfirmed,
    persistenceFailed,
    historyError: persistenceFailed && task.historyError ? { ...task.historyError } : null,
  };
}

export function projectHistoricalLifecycleFacts(row) {
  if (!row || typeof row !== 'object') {
    return {
      state: 'interrupted',
      nativeStopped: null,
      cleanupSettled: null,
      stopUnconfirmed: false,
      persistenceFailed: false,
    };
  }
  const stopUnconfirmed = row.stopUnconfirmed === true
    || row.nativeStopped === false
    || row.cleanupError?.code === JOB_CODES.nativeNotStopped;
  const persistenceFailed = row.cleanupPersistenceFailed === true;
  let nativeStopped = null;
  if (stopUnconfirmed) nativeStopped = false;
  else if (typeof row.nativeStopped === 'boolean') nativeStopped = row.nativeStopped;
  let cleanupSettled = null;
  if (stopUnconfirmed || persistenceFailed || row.cleanupSettled === false) cleanupSettled = false;
  else if (typeof row.cleanupSettled === 'boolean') cleanupSettled = row.cleanupSettled;
  return {
    state: row.state ?? 'interrupted',
    nativeStopped,
    cleanupSettled,
    stopUnconfirmed,
    persistenceFailed,
  };
}

export function isHistoryRowStopUnconfirmed(row) {
  if (!row || typeof row !== 'object') return false;
  return row.stopUnconfirmed === true
    || row.nativeStopped === false
    || row.cleanupSettled === false
    || row.cleanupPersistenceFailed === true
    || row.cleanupError?.code === JOB_CODES.nativeNotStopped;
}

export function classifyHistoricalStopProof(record) {
  if (!record || typeof record !== 'object') return 'unknown';
  if (isHistoryRowStopUnconfirmed(record)) return 'unconfirmed';
  if (record.nativeStopped === true && record.cleanupSettled === true) return 'confirmed';
  return 'unknown';
}

export function isAppliedAcceptedPromotion(decision, promoState) {
  return decision === HOST_REVIEW_STATES.accepted
    && promoState?.state === 'applied'
    && promoState?.intent === 'accepted';
}

export function recoveryGuidanceOf(record) {
  const guide = (recoveryAction, resumable, reason) => ({ recoveryAction, resumable, reason });
  const state = record?.state ?? null;
  const stopUnconfirmed = record?.stopUnconfirmed === true
    || record?.cleanupError?.code === JOB_CODES.nativeNotStopped
    || record?.nativeStopped === false;
  if (stopUnconfirmed || record?.finishing === true || (TERMINAL.has(state) && record?.cleanupSettled === false)) {
    const reason = stopUnconfirmed
      ? 'native-stop-unconfirmed'
      : (record?.cleanupPersistenceFailed === true ? 'terminal-persistence-failed' : 'task-finalizing');
    return guide('wait-or-stop-original-task', false, reason);
  }
  if (LIVE.has(state)) return guide('wait-current-task', false, 'task-in-progress');
  const hasSession = Boolean(record?.execution?.sessionId ?? record?.conversation?.sessionId ?? record?.sessionId);
  if (state === TASK_STATES.awaitingHostReview) {
    const promo = record?.placement?.promotion ?? null;
    const rp = record?.reviewPersistence ?? null;
    const acc = record?.hostAcceptance ?? null;
    const rpPending = rp?.state === REVIEW_PERSISTENCE_STATES.saving
      || rp?.state === REVIEW_PERSISTENCE_STATES.timedOut;
    const acceptanceConfirmed = acc?.accepted === true
      && acc?.state === HOST_REVIEW_STATES.accepted
      && !rpPending
      && rp?.state !== REVIEW_PERSISTENCE_STATES.failed;
    if (promo?.state === 'needs-attention' || promo?.state === 'applying'
      || (promo?.state === 'applied' && !acceptanceConfirmed)) {
      return guide('recover-promotion-transaction', false, `promotion-${promo.state}`);
    }
    if (rpPending) return guide('wait-review-persistence', false, `review-${rp.state}`);
    if (acceptanceConfirmed) return guide('completed', false, 'delivery-accepted');
    if (acc?.state === HOST_REVIEW_STATES.changesRequested) {
      return guide(hasSession ? 'continue-with-changes' : 'redispatch-new-task', hasSession, 'changes-requested');
    }
    return guide('review-delivery', false, 'awaiting-host-review');
  }
  if (state === TASK_STATES.awaitingHostVerification) {
    return guide('verify-on-host', false, 'awaiting-host-verification');
  }
  const policyCode = record?.execution?.policyErrorCode ?? record?.error?.code ?? null;
  if (policyCode === 'AUTO_REVIEW_FAILED' || policyCode === 'AUTO_REVIEW_DRIFT' || policyCode === 'RUN_AUTO_REVIEW_UNAVAILABLE') {
    return guide('recheck-auto-review-then-redispatch', false, policyCode);
  }
  if (state === TASK_STATES.failed) {
    if (Boolean(record?.placement?.candidateCommit) && hasSession) {
      return guide('inspect-partial-or-continue', true, 'failed-with-candidate');
    }
    return guide(hasSession ? 'continue-or-redispatch' : 'redispatch-new-task', hasSession, 'failed-stopped');
  }
  if (state === TASK_STATES.cancelled) {
    return guide(hasSession ? 'continue-or-redispatch' : 'redispatch-new-task', hasSession, 'cancelled-stopped');
  }
  return guide('inspect-task-state', false, state ?? 'unknown');
}

export function lifecycleStopFields(task, facts, { truncateError = false } = {}) {
  return {
    ...(task.cancelRequested ? { stopRequested: true } : {}),
    ...(facts.showStopFacts ? {
      nativeStopped: facts.nativeStopped,
      cleanupSettled: facts.cleanupSettled,
    } : {}),
    ...(facts.persistenceFailed ? {
      cleanupPersistenceFailed: true,
      ...(facts.historyError ? { historyError: facts.historyError } : {}),
    } : {}),
    ...(typeof task.stopConfirmedAt === 'number' ? { stopConfirmedAt: task.stopConfirmedAt } : {}),
    ...(facts.stopUnconfirmed ? { stopUnconfirmed: true } : {}),
    ...(task.cleanupError ? {
      cleanupError: truncateError
        ? {
          code: task.cleanupError.code ?? null,
          ...(typeof task.cleanupError.message === 'string' ? { message: diagnostic(task.cleanupError.message, 240) } : {}),
        }
        : { ...task.cleanupError },
    } : {}),
  };
}

export function historyEvidenceOf(view) {
  const absent = [];
  if (view.diff === null || view.diff === undefined || (view.diff.files ?? []).length === 0) absent.push('diff');
  if (view.execution === null || view.execution === undefined || (view.execution.text ?? '') === '') absent.push('execution.text');
  const stored = view.truncation ?? null;
  return {
    source: 'history',
    restored: true,
    accepted: view.hostAcceptance?.accepted === true,
    absent,
    truncatedFields: Array.isArray(stored?.fields) ? stored.fields : [],
    droppedBlocks: Array.isArray(stored?.dropped) ? stored.dropped : [],
    note: 'this result was read from durable history: evidence the document no longer carries is listed here, and only the recorded review counts as acceptance',
  };
}

export function observationRoute(task) {
  if (task?.effective === null || task?.effective === undefined) return null;
  return {
    providerId: task.effective.worker?.providerId ?? null,
    providerRoute: task.route?.providerRoute ?? null,
    model: task.route?.model ?? task.effective.worker?.model ?? null,
    reasoningEffort: task.route?.reasoningEffort ?? task.effective.worker?.reasoningEffort ?? null,
    isolation: task.effective.worker?.isolation ?? null,
    monitoring: {
      selfCheckSeconds: task.effective.monitoring?.selfCheckSeconds ?? null,
      attentionSeconds: task.effective.monitoring?.attentionSeconds ?? null,
      repeatFailureThreshold: task.effective.monitoring?.repeatFailureThreshold ?? null,
    },
  };
}

export function reviewPersistenceView(reviewStateMap, task) {
  const entry = task?.taskId ? (reviewStateMap?.get(task.taskId) ?? null) : null;
  const recorded = task?.hostAcceptance ?? null;
  if (entry !== null) {
    const durable = entry.state === REVIEW_PERSISTENCE_STATES.saved;
    return {
      state: entry.state,
      decision: entry.decision,
      accepted: durable && recorded?.accepted === true && recorded?.state === entry.decision,
      durable,
      pending: entry.state === REVIEW_PERSISTENCE_STATES.saving || entry.state === REVIEW_PERSISTENCE_STATES.timedOut,
      startedAt: entry.startedAt ?? null,
      confirmedAt: entry.confirmedAt ?? null,
      retryable: entry.state === REVIEW_PERSISTENCE_STATES.failed,
      error: entry.error ?? null,
    };
  }
  if (recorded !== null && recorded !== undefined) {
    return {
      state: REVIEW_PERSISTENCE_STATES.saved,
      decision: recorded.state ?? null,
      accepted: recorded.accepted === true,
      durable: true,
      pending: false,
      startedAt: null,
      confirmedAt: recorded.acceptedAt ?? null,
      retryable: false,
      error: null,
    };
  }
  return {
    state: REVIEW_PERSISTENCE_STATES.none,
    decision: null,
    accepted: false,
    durable: false,
    pending: false,
    startedAt: null,
    confirmedAt: null,
    retryable: false,
    error: null,
  };
}

export function assertPromotionIntentAllows(record, decision, promoState) {
  if (!promoState || !['applying', 'applied', 'needs-attention'].includes(promoState.state)) return;
  const intent = promoState.intent;
  if (intent && intent !== decision) {
    throw new JobError(
      JOB_CODES.reviewNotReviewable,
      `promotion transaction is already ${promoState.state} for intent "${intent}"; cannot record conflicting "${decision}" decision`,
      {
        taskId: record.taskId,
        promotionState: promoState.state,
        promotionIntent: intent,
        requested: decision,
      },
    );
  }
  if (promoState.state === 'needs-attention') {
    throw new JobError(
      JOB_CODES.promotionFailed,
      'promotion transaction requires manual attention before recording a new review decision',
      {
        taskId: record.taskId,
        promotion: promoState,
      },
    );
  }
}

export function reviewNotPersistedError(message, task, cause) {
  const error = cause === null || cause === undefined
    ? null
    : {
      code: typeof cause.code === 'string' ? cause.code : JOB_CODES.historyFailed,
      message: diagnostic(cause.message ?? cause, 300),
    };
  return new JobError(JOB_CODES.reviewNotPersisted, message, {
    taskId: task.taskId,
    historyError: error,
  });
}

export function assertReviewEligible(record, decision, resolvedPromo = null, options = {}) {
  const isLive = options.live === true || (options.historical !== true && record?.native !== undefined);
  if (isLive && (record.finishing === true || record.settling === true || record.settlementAttempt != null)) {
    throw new JobError(
      JOB_CODES.reviewNotReviewable,
      'this task is still finalizing terminal persistence and capacity release; wait before reviewing',
      {
        taskId: record.taskId,
        state: record.finishing === true ? TASK_STATES.running : record.state,
        phase: record.phase,
        finishing: true,
      },
    );
  }
  if (record.state !== TASK_STATES.awaitingHostReview) {
    throw new JobError(
      JOB_CODES.reviewNotReviewable,
      isLive ? 'this task is not awaiting host review' : 'this stored task is not awaiting host review',
      {
        taskId: record.taskId,
        state: record.state,
        ...(isLive ? { phase: record.phase } : {}),
      },
    );
  }

  const promoState = resolvedPromo ?? record?.placement?.promotion ?? null;
  const isAppliedRecovery = isAppliedAcceptedPromotion(decision, promoState);

  if (!isAppliedRecovery) {
    if (isLive) {
      const confirmedStopError = record.cleanupError?.code === JOB_CODES.nativeNotStopped
        || (record.native?.started === true && record.native.settled !== true && record.cleanupSettled !== true);
      if (confirmedStopError) {
        throw new JobError(
          JOB_CODES.nativeNotStopped,
          'cannot record a review decision while native execution stop is still unconfirmed',
          {
            taskId: record.taskId,
            nativeStopped: false,
            stopUnconfirmed: true,
            recoveryAction: 'wait-or-stop-original-task',
          },
        );
      }
      if (record.native?.started === true && record.native.settled !== true) {
        throw new JobError(
          JOB_CODES.reviewNotReviewable,
          'this task is not awaiting host review',
          { taskId: record.taskId, state: record.state, phase: record.phase },
        );
      }
      if (record.terminalPersistenceFailed === true) {
        throw reviewNotPersistedError(
          'cannot record a review decision while terminal stop/cleanup facts failed to persist to durable history',
          record,
          record.historyError ?? null,
        );
      }
      if (record.cleanupSettled !== true) {
        throw new JobError(
          JOB_CODES.reviewNotReviewable,
          'this task has not finished terminal cleanup and capacity release yet',
          { taskId: record.taskId, state: record.state, cleanupSettled: false },
        );
      }
    } else {
      const stopUnconfirmed = record.stopUnconfirmed === true
        || record.nativeStopped === false
        || record.cleanupError?.code === JOB_CODES.nativeNotStopped;
      if (stopUnconfirmed) {
        throw new JobError(
          JOB_CODES.nativeNotStopped,
          'cannot record a review decision while native execution stop is still unconfirmed',
          {
            taskId: record.taskId,
            nativeStopped: false,
            stopUnconfirmed: true,
            recoveryAction: 'wait-or-stop-original-task',
          },
        );
      }
      if (record.cleanupSettled === false) {
        throw new JobError(
          JOB_CODES.reviewNotReviewable,
          'this stored task did not finish terminal cleanup/release; wait or reconcile stop before reviewing',
          { taskId: record.taskId, state: record.state, cleanupSettled: false },
        );
      }
    }
  }
  assertPromotionIntentAllows(record, decision, promoState);
}

export function extractRowSessionId(row) {
  return [row?.execution?.sessionId, row?.execution?.conversation?.sessionId, row?.conversation?.sessionId, row?.sessionId]
    .find(id => typeof id === 'string' && id.trim())?.trim() ?? null;
}

export function provenHistoricalNeverStarted(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.state !== TASK_STATES.failed && row.state !== TASK_STATES.cancelled) return false;
  if (row.startedAt != null || row.nativeStarted === true) return false;
  if (extractRowSessionId(row)) return false;
  if (row.execution?.outcome != null) return false;
  if (row.placement?.slotId != null || row.placement?.candidateCommit != null) return false;
  return true;
}

export async function resolveHistoricalSessionEvidence(row, { sessionStore = null, history = null } = {}) {
  const direct = extractRowSessionId(row);
  if (direct !== null) return { status: 'present', sessionId: direct };
  if (provenHistoricalNeverStarted(row)) return { status: 'never-started', sessionId: null };
  if (!sessionStore || typeof sessionStore.get !== 'function') {
    return { status: 'missing', reason: 'missing-session-id' };
  }
  let rec;
  try {
    rec = await sessionStore.get(row.taskId);
  } catch {
    return { status: 'unreadable', reason: 'session-store-read-failed' };
  }
  if (!rec || typeof rec !== 'object' || typeof rec.sessionId !== 'string' || rec.sessionId.trim() === '') {
    return { status: 'missing', reason: 'missing-session-id' };
  }
  if (rec.taskId !== row.taskId) {
    return { status: 'mismatch', reason: 'session-record-task-mismatch' };
  }
  const rowSource = { path: row.sourcePath, digest: row.sourcePathDigest ?? row.placement?.sourcePathDigest };
  const recSource = { path: rec.sourcePath, digest: rec.sourcePathDigest };
  if (!sameRecordedDirectory(recSource, rowSource)) {
    return { status: 'mismatch', reason: 'session-record-source-mismatch' };
  }
  const rowExecPath = row.executionPath ?? row.executionWorkspacePath ?? row.placement?.slotPath ?? null;
  const rowExecDigest = row.executionPathDigest ?? null;
  if (rowExecPath == null && rowExecDigest == null && (row.isolation === 'isolated' || row.placement?.mode === 'isolated')) {
    return { status: 'missing', reason: 'missing-isolated-execution-path' };
  }
  if (rowExecPath != null || rowExecDigest != null) {
    if (!sameRecordedDirectory({ path: rec.executionPath, digest: rec.executionPathDigest }, { path: rowExecPath, digest: rowExecDigest })) {
      return { status: 'mismatch', reason: 'session-record-execution-mismatch' };
    }
  }
  let allRows = null;
  if (history && typeof history.load === 'function') {
    try {
      allRows = await history.load();
    } catch {
      return { status: 'unreadable', reason: 'history-read-failed-for-session-check' };
    }
  }
  const chainIds = connectedContinuationChainIds(allRows ?? [], row.taskId, {
    connectionId: row.connectionId,
    sourcePath: rowSource.path,
    sourcePathDigest: rowSource.digest,
  });
  const candidateSessionId = rec.sessionId.trim();
  if (Array.isArray(allRows)) {
    for (const other of allRows) {
      if (!other || other.taskId === row.taskId) continue;
      if (extractRowSessionId(other) !== candidateSessionId) continue;
      const otherSource = { path: other.sourcePath, digest: other.sourcePathDigest ?? other.placement?.sourcePathDigest };
      if (other.connectionId !== row.connectionId || !chainIds.has(other.taskId) || !sameRecordedDirectory(otherSource, rowSource)) {
        return { status: 'conflicting', reason: 'session-id-reused-outside-chain' };
      }
    }
  }
  if (typeof sessionStore.list === 'function') {
    let entries;
    try {
      entries = await sessionStore.list();
    } catch {
      return { status: 'unreadable', reason: 'session-store-list-failed' };
    }
    if (Array.isArray(entries)) {
      for (const other of entries) {
        if (!other || other.taskId === row.taskId) continue;
        if (typeof other.sessionId !== 'string' || other.sessionId.trim() !== candidateSessionId) continue;
        if (!chainIds.has(other.taskId)
          || !sameRecordedDirectory({ path: other.sourcePath, digest: other.sourcePathDigest }, rowSource)) {
          return { status: 'conflicting', reason: 'session-id-reused-outside-chain' };
        }
      }
    }
  }
  return { status: 'recovered', sessionId: candidateSessionId };
}

export async function inspectHistoricalSlotSettlement(row, {
  allowRelease = false,
  resolveIsolatedPaths,
  resolveOwner,
  slotPool,
  isolatedPlacement,
}) {
  const resolved = await resolveIsolatedPaths(row).catch(() => ({
    sourcePath: row.sourcePath,
    slotPath: row.placement?.slotPath ?? null,
  }));
  const slotPath = resolved?.slotPath ?? row.placement?.slotPath ?? null;
  const slotId = row.placement?.slotId ?? null;
  if (!slotPath || !slotId) {
    return { ok: false, state: 'metadata-missing', reason: 'missing-isolated-slot-metadata' };
  }
  const expectedOwner = await resolveOwner(row);
  let slot;
  try {
    slot = await slotPool.getSlot(dirname(slotPath), slotId);
  } catch (error) {
    return {
      ok: false,
      state: 'read-error',
      reason: `slot-read-failed:${diagnostic(error?.message ?? error, 120) ?? 'error'}`,
    };
  }
  if (!slot) {
    return { ok: false, state: 'metadata-missing', reason: 'isolated-slot-metadata-missing' };
  }
  const classified = classifySlotRecord(slot, expectedOwner);
  if (classified.kind === 'corrupted') {
    return { ok: false, state: 'corrupted', reason: classified.reason };
  }
  if (classified.kind === 'leased-by-owner') {
    if (!allowRelease || slot.state !== 'leased') {
      return { ok: false, state: 'leased-by-owner', reason: classified.reason };
    }
    let released = false;
    try {
      released = await isolatedPlacement().release(row.placement, expectedOwner, {
        sourcePath: resolved?.sourcePath ?? row.sourcePath,
      }) === true;
    } catch {
      released = false;
    }
    return released
      ? { ok: true, state: 'released' }
      : { ok: false, state: 'leased-by-owner', reason: 'slot-release-refused' };
  }
  if (classified.kind === 'leased-by-other') {
    if (!allowRelease && slot.state === 'leased' && slot.stopUnconfirmed !== true && slot.nativePending !== true) {
      return { ok: true, state: 'reused-by-other' };
    }
    return { ok: false, state: 'leased-by-other', reason: classified.reason };
  }
  try {
    await slotPool.assertNativeIdle?.(slotPath, expectedOwner);
  } catch {
    return { ok: false, state: 'native-active', reason: 'slot-native-activity-present' };
  }
  return { ok: true, state: 'released' };
}

export async function verifyHistoricalStopProofForReview(row, decision, resolvedPromo, {
  isNativeSessionQuiescent,
  inspectSlot,
  locks,
  history,
  sessionStore = null,
  clock = Date.now,
}) {
  const promoState = resolvedPromo ?? row?.placement?.promotion ?? null;
  if (isAppliedAcceptedPromotion(decision, promoState)) return;

  const status = classifyHistoricalStopProof(row);
  const isIsolated = row.isolation === 'isolated' || row.placement?.mode === 'isolated';
  if (status === 'confirmed') {
    if (isIsolated && row.placement?.slotPath && row.placement?.slotId) {
      const slotCheck = await inspectSlot(row, { allowRelease: false });
      if (!slotCheck.ok && slotCheck.state !== 'metadata-missing') {
        throw new JobError(
          JOB_CODES.nativeNotStopped,
          `isolated historical record conflicts with live slot state (${slotCheck.reason ?? slotCheck.state})`,
          {
            taskId: row.taskId,
            stopProofStatus: 'confirmed',
            nativeStopped: false,
            ...(slotCheck.state === 'leased-by-owner' ? { stopUnconfirmed: true } : {}),
            reason: slotCheck.reason ?? slotCheck.state,
            recoveryAction: 'wait-or-stop-original-task',
          },
        );
      }
    }
    return;
  }
  if (status === 'unconfirmed') {
    const facts = projectHistoricalLifecycleFacts(row);
    if (facts.stopUnconfirmed) {
      throw new JobError(
        JOB_CODES.nativeNotStopped,
        'cannot record a review decision while native execution stop is still unconfirmed',
        {
          taskId: row.taskId,
          nativeStopped: false,
          stopUnconfirmed: true,
          stopProofStatus: 'unconfirmed',
          recoveryAction: 'wait-or-stop-original-task',
        },
      );
    }
    throw new JobError(
      JOB_CODES.reviewNotReviewable,
      'this stored task did not finish terminal cleanup/release; wait or reconcile stop before reviewing',
      { taskId: row.taskId, state: row.state, cleanupSettled: false, stopProofStatus: 'unconfirmed' },
    );
  }

  const sessionEvidence = await resolveHistoricalSessionEvidence(row, { sessionStore, history });
  if (sessionEvidence.status === 'present' || sessionEvidence.status === 'recovered') {
    const quiescent = await isNativeSessionQuiescent(sessionEvidence.sessionId);
    if (!quiescent.ok) {
      throw new JobError(
        JOB_CODES.nativeNotStopped,
        'cannot accept legacy/unknown history record while native session activity is active or unreadable',
        { taskId: row.taskId, stopProofStatus: 'unknown', reason: quiescent.reason, recoveryAction: 'wait-or-stop-original-task' },
      );
    }
  } else if (sessionEvidence.status !== 'never-started') {
    throw new JobError(
      JOB_CODES.nativeNotStopped,
      'cannot accept legacy/unknown history record without verifiable native session identity',
      { taskId: row.taskId, stopProofStatus: 'unknown', reason: sessionEvidence.reason, recoveryAction: 'wait-or-stop-original-task' },
    );
  }

  const hasBasicClosure = typeof row.endedAt === 'number'
    && row.interruptedFrom == null
    && row.execution?.outcome === 'completed';
  if (!hasBasicClosure) {
    throw new JobError(
      JOB_CODES.nativeNotStopped,
      'stored task lacks stop proof and trustworthy completion closure evidence',
      { taskId: row.taskId, stopProofStatus: 'unknown', recoveryAction: 'wait-or-stop-original-task' },
    );
  }

  if (isIsolated) {
    if (!row.placement?.candidateCommit) {
      throw new JobError(
        JOB_CODES.nativeNotStopped,
        'isolated historical record lacks stop proof and verifiable sealed candidate',
        { taskId: row.taskId, stopProofStatus: 'unknown', reason: 'missing-isolated-closure-evidence', recoveryAction: 'wait-or-stop-original-task' },
      );
    }
    const slotCheck = await inspectSlot(row, { allowRelease: false });
    if (!slotCheck.ok) {
      throw new JobError(
        JOB_CODES.nativeNotStopped,
        `isolated historical record lacks stop proof (${slotCheck.reason ?? slotCheck.state})`,
        {
          taskId: row.taskId,
          stopProofStatus: 'unknown',
          nativeStopped: false,
          ...(slotCheck.state === 'leased-by-owner' ? { stopUnconfirmed: true } : {}),
          reason: slotCheck.reason ?? slotCheck.state,
          recoveryAction: 'wait-or-stop-original-task',
        },
      );
    }
  } else if (typeof row.sourcePath === 'string' && row.sourcePath !== '' && typeof locks?.isLocked === 'function') {
    if (locks.isLocked(row.sourcePath)) {
      throw new JobError(
        JOB_CODES.nativeNotStopped,
        'shared historical record lacks stop proof while workspace lock is still held',
        { taskId: row.taskId, stopProofStatus: 'unknown', recoveryAction: 'wait-or-stop-original-task' },
      );
    }
  }

  if (history !== null && typeof history.update === 'function') {
    try {
      await history.update(row.taskId, (existing) => {
        if (!existing || classifyHistoricalStopProof(existing) !== 'unknown') return existing ?? row;
        return {
          ...existing,
          nativeStopped: true,
          cleanupSettled: true,
          stopConfirmedAt: existing.stopConfirmedAt ?? existing.endedAt ?? clock(),
        };
      });
    } catch (error) {
      throw new JobError(
        JOB_CODES.historyFailed,
        'failed to persist repaired stop/cleanup facts for legacy record before acceptance',
        { taskId: row.taskId, cause: diagnostic(error?.message ?? error, 160) },
      );
    }
  }
}

export function buildHostAcceptance(entry) {
  return {
    accepted: entry.decision === HOST_REVIEW_STATES.accepted,
    state: entry.decision,
    acceptedAt: entry.startedAt,
    by: HOST_REVIEW_BY,
    note: entry.note,
    ...(typeof entry.completionSummary === 'string' ? { completionSummary: entry.completionSummary } : {}),
    ...(entry.boundaryViolationAcknowledged === true ? { boundaryViolationAcknowledged: true } : {}),
    ...(entry.verificationException ? { verificationException: structuredClone(entry.verificationException) } : {}),
  };
}

export function reviewCandidateOf(record, decision, requested) {
  if (decision !== HOST_REVIEW_STATES.accepted || record.hostAcceptance) return null;
  if (record.isolation === 'worktree') {
    throw new JobError(JOB_CODES.reviewNotReviewable,
      'this legacy delivery is in a separate checkout; finish it in a compatible version or export its changes manually');
  }
  const verification = record.execution?.verification;
  if (!verification?.snapshot && !verification?.reverifyPlan) return null;
  const candidate = requested ?? (verification.reverifyPlan ? null : record.diff?.candidate?.digest);
  if (!candidate || candidate !== record.diff?.candidate?.digest || candidate !== verification.snapshot) {
    throw new JobError('JOB_REVIEW_CANDIDATE_REQUIRED', 'acceptance requires the digest of the verified candidate');
  }
  return candidate;
}

export function assertSealedBinding(record) {
  const facts = record?.placement;
  const candidate = record?.diff?.candidate;
  const planDigest = record?.execution?.verification?.registeredPlanDigest;
  if (!facts?.candidateCommit || facts.candidateCommit !== candidate?.commit
    || (facts.candidateDigest ?? null) !== (candidate?.digest ?? null)
    || (planDigest ?? null) !== (facts.registeredPlanDigest ?? null)
    || (planDigest && (!facts.verificationPlan || executionIdentity(facts.verificationPlan) !== planDigest))) {
    throw new JobError('JOB_CANDIDATE_DRIFT', 'sealed candidate or registered verification binding is missing', {
      taskId: record?.taskId,
    });
  }
}

export async function assertVerifiedCandidate(record, candidate, path, deps) {
  const verification = record.execution?.verification;
  if (verification?.status !== 'passed' && verification?.optionalOnlyFailure !== true) {
    throw new JobError('JOB_CANDIDATE_DRIFT', 'the task does not have a passing verified candidate');
  }
  if (verification.snapshot !== candidate || record.diff?.candidate?.digest !== candidate) {
    throw new JobError('JOB_CANDIDATE_DRIFT', 'candidate does not match the verified task candidate');
  }
  if (record.diff?.candidate?.syncDigest) {
    throw new JobError('JOB_CANDIDATE_DRIFT', 'the candidate already synced under a different digest');
  }
  const current = await captureContentSnapshot(deps, path);
  if (current.digest !== candidate) {
    throw new JobError('JOB_CANDIDATE_DRIFT', 'the workspace changed after the candidate was verified');
  }
}

export function clampObserveWait(waitMs) {
  if (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs <= 0) return OBSERVE_WAIT_MS;
  return Math.min(OBSERVE_WAIT_MS, Math.max(1, Math.trunc(waitMs)));
}

export function sanitizeOverrides(value) {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new JobError(JOB_CODES.overrideInvalid, 'overrides must be an object', {});
  }
  const workerKeys = ['providerId', 'model', 'reasoningEffort', 'timeoutSeconds'];
  if (value.isolation !== undefined) {
    throw new JobError(JOB_CODES.overrideInvalid, 'overrides.isolation is not supported; workspace isolation is controlled by TaskBridge project/global settings (use expectedIsolation to assert the mode)', {
      field: 'isolation',
    });
  }
  const out = {};
  for (const key of workerKeys) {
    if (value[key] !== undefined) out[key] = value[key];
  }
  if (value.agentTeams !== undefined) {
    if (typeof value.agentTeams !== 'boolean') {
      throw new JobError(JOB_CODES.overrideInvalid, 'overrides.agentTeams must be a boolean', {
        field: 'agentTeams',
        requestedType: typeof value.agentTeams,
      });
    }
    out.agentTeams = value.agentTeams;
  }
  return out;
}

export function teamFactsOf(value, origin, team) {
  const decision = typeof value === 'boolean' ? value : null;
  const kind = origin === 'request' || origin === 'continuation' || origin === 'settings-default' ? origin : null;
  const receipt = team !== null && typeof team === 'object' && !Array.isArray(team) ? team : null;
  const applied = receipt !== null && typeof receipt.applied === 'boolean' ? receipt.applied : null;
  const supported = receipt !== null && typeof receipt.supported === 'boolean' ? receipt.supported : null;
  const neverAppliedDefault = decision === false && kind === 'settings-default' && supported === false && applied === false;
  return { value: decision, inheritable: decision !== null && !neverAppliedDefault, neverAppliedDefault, origin: kind, applied, supported };
}

export function operatorTeamDefault(settings) {
  const value = settings?.execution?.agentTeamsDefault;
  return typeof value === 'boolean' ? value : DEFAULT_AGENT_TEAMS_FOR_NEW_TASKS;
}

export function teamOriginOf(task) {
  if (typeof task?.agentTeams !== 'boolean') return null;
  const origin = task.agentTeamsOrigin;
  return origin === 'request' || origin === 'continuation' || origin === 'settings-default' ? origin : null;
}

export function reviewInput(request) {
  const decision = request?.decision;
  if (decision !== HOST_REVIEW_STATES.accepted && decision !== HOST_REVIEW_STATES.changesRequested) {
    throw new JobError(JOB_CODES.reviewInvalid,
      `decision must be ${HOST_REVIEW_STATES.accepted} or ${HOST_REVIEW_STATES.changesRequested}`,
      { field: 'decision' });
  }
  const note = normalizeReviewNote(request?.note);
  if (note === '') {
    throw new JobError(JOB_CODES.reviewInvalid, 'note must be a non-empty string', { field: 'note' });
  }
  if (reviewNoteLength(note) > REVIEW_NOTE_MAX_CHARS) {
    const overflow = reviewNoteOverflow(note);
    throw new JobError(JOB_CODES.reviewInvalid, overflow.message, {
      field: 'note', limit: overflow.limit, length: overflow.length, unit: 'unicode-code-points',
    });
  }
  return { decision, note };
}

export function reviewWaitMs(request) {
  const value = request?.waitMs;
  if (!Number.isSafeInteger(value) || value < 0) return 0;
  return Math.min(value, REVIEW_WRITE_TIMEOUT_MS);
}

export async function raceOutcome(promise, ms, signal = null) {
  if (signal?.aborted === true) return REVIEW_OUTCOME_TIMEOUT;
  let onAbort = null;
  let timer = null;
  try {
    return await new Promise((resolvePromise) => {
      timer = setTimeout(() => { resolvePromise(REVIEW_OUTCOME_TIMEOUT); }, ms);
      timer.unref?.();
      if (signal !== null) {
        onAbort = () => { resolvePromise(REVIEW_OUTCOME_TIMEOUT); };
        signal.addEventListener?.('abort', onAbort, { once: true });
      }
      Promise.resolve(promise).then(
        (value) => { resolvePromise(value); },
        () => { resolvePromise(REVIEW_OUTCOME_TIMEOUT); },
      );
    });
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (onAbort !== null) signal.removeEventListener?.('abort', onAbort);
  }
}

export function verificationCountError(checks) {
  const failures = checks?.filter((check) => check.status === 'failed') ?? [];
  if (failures.length === 0 || failures.some((check) => check.failureReason !== 'test-count-mismatch')) return null;
  return {
    code: 'JOB_VERIFICATION_COUNT_MISMATCH',
    message: `Registered test count requirement was not met. ${failures[0].diagnostic}`,
  };
}

export async function boundedHistorySave(history, view, timeoutMs, message = 'the job history write exceeded its time budget') {
  let timer = null;
  try {
    await new Promise((resolvePromise, rejectPromise) => {
      timer = setTimeout(() => {
        rejectPromise(new JobError(JOB_CODES.historyFailed, message, {
          code: 'HISTORY_WRITE_TIMEOUT', timeoutMs,
        }));
      }, timeoutMs);
      timer.unref?.();
      Promise.resolve(history.save(view)).then(resolvePromise, rejectPromise);
    });
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function summarizedAcceptance(acceptance) {
  return compactHostAcceptance(acceptance) ?? null;
}

export function reviewSummary(value, field = TASK_DESCRIPTION_FIELDS.summary) {
  const read = canonicalTaskDescription(value, field, redactText);
  if (read.ok === false) {
    throw new JobError(JOB_CODES.reviewInvalid, read.refusal.message, {
      field: read.refusal.field, limit: read.refusal.limit, length: read.refusal.length, unit: read.refusal.unit,
    });
  }
  return read.value;
}

export function summaryIdentity(value) {
  const source = value?.completionSummary;
  return typeof source === 'string' && source !== '' ? source : null;
}

export function sameConclusion(recorded, decision, note, completionSummary) {
  if (recorded === null || recorded === undefined) return false;
  const recordedDecision = typeof recorded.decision === 'string' ? recorded.decision : recorded.state;
  if (recordedDecision !== decision || recorded.note !== note) return false;
  return summaryIdentity(recorded) === summaryIdentity({ completionSummary });
}

export function summarizedTeam(team) {
  if (team === null || typeof team !== 'object') return null;
  return {
    requested: typeof team.requested === 'boolean' ? team.requested : null,
    supported: team.supported === true,
    applied: team.applied === true,
    enabled: typeof team.enabled === 'boolean' ? team.enabled : null,
    reason: typeof team.reason === 'string' ? diagnostic(team.reason, 200) : null,
  };
}

export function enrichUsageReceipt(rawUsage, previousUsage, continued) {
  if (rawUsage == null) return null;
  const { complete, ...delta } = rawUsage;
  const cumulative = { ...delta };
  if (previousUsage?.cumulativeComplete === true) {
    for (const [key, value] of Object.entries(previousUsage.cumulative ?? {})) {
      if (Number.isSafeInteger(value) && value >= 0) cumulative[key] = (cumulative[key] ?? 0) + value;
    }
  }
  return {
    ...delta,
    delta,
    cumulative,
    cumulativeComplete: complete === true && (!continued || previousUsage?.cumulativeComplete === true),
  };
}

const EMPTY_PERMISSION_SUMMARY = Object.freeze({
  readAllowed: 0,
  policyAllowed: 0,
  policyRejected: 0,
  taskCommandReused: 0,
  commanderDecided: 0,
  activeTaskCommandGrants: 0,
});

export function permissionViewOf(task) {
  const standingSandboxMode = task.effective?.worker?.sandboxMode ?? WORKSPACE_WRITE_SANDBOX_MODE;
  const reviewPolicy = effectiveReviewPolicyOf(task.effective?.worker);
  const isolation = task.effective?.worker?.isolation ?? task.placement?.mode ?? null;
  const grantScope = reviewPolicy === REVIEW_POLICIES.full
    ? (isolation === 'shared' ? 'trusted-shared-full-access' : 'isolated-full-access')
    : (reviewPolicy === REVIEW_POLICIES.restricted ? 'workspace-write-restricted' : 'dsh-native-auto-review');
  return {
    bridged: false,
    waiting: false,
    pending: null,
    evidence: [],
    summary: { ...EMPTY_PERMISSION_SUMMARY },
    ...(task.execution?.nativeReview ? { nativeReview: task.execution.nativeReview } : {}),
    ...(task.execution?.policyFailure ? { policyFailure: task.execution.policyFailure } : {}),
    pausedExecutionMs: 0,
    standingSandboxMode,
    reviewPolicy,
    ...(Number.isSafeInteger(task.effective?.worker?.trustedAuthRevision)
      ? { trustedAuthRevision: task.effective.worker.trustedAuthRevision } : {}),
    grantScope,
  };
}

export function attachContinuationProof(view, task) {
  if (view === null || typeof view !== 'object') return;
  const placement = task.execution?.conversation ?? null;
  const written = task.continuationIdentityWritten ?? null;
  const usable = written !== null && placement !== null
    && written.workspaceId === (placement.workspaceId ?? '')
    && written.sessionId === (placement.sessionId ?? '');
  const identity = usable ? written : continuationIdentityOf(task, placement, task.effective?.worker?.isolation ?? null);
  if (identity === null) return;
  view.sourcePathDigest = identity.sourcePathDigest;
  view.executionPathDigest = identity.executionPathDigest;
  view.workspaceId = identity.workspaceId;
  view.sessionId = identity.sessionId;
}

export function conversationErrorOf(error, task) {
  const continuation = task?.continueFromTaskId ?? null;
  return {
    code: continuation === null ? JOB_CODES.conversationUnavailable : JOB_CODES.continuationRefused,
    message: error.message,
    details: {
      session: error.code,
      ...(continuation === null ? {} : { continueFromTaskId: continuation }),
      ...redactDeep(error.details ?? {}),
    },
  };
}

export function errorOf(error, task = null) {
  if (error instanceof SessionPlacementRefusal && task !== null) return conversationErrorOf(error, task);
  return {
    code: typeof error?.code === 'string' ? error.code : JOB_CODES.failed,
    message: diagnostic(error?.message ?? String(error), 400) ?? 'the task could not start',
    details: redactDeep(error?.details ?? {}),
  };
}

export function admissionError(error) {
  if (error instanceof JobError) return error;
  const code = typeof error?.code === 'string' ? error.code : null;
  if (code !== null) {
    return new JobError(code, diagnostic(error?.message ?? 'the task could not start', 300)
      ?? 'the task could not start', redactDeep(error?.details ?? {}));
  }
  return new JobError(JOB_CODES.startFailed, diagnostic(error?.message ?? 'the task could not start', 300)
    ?? 'the task could not start', {});
}

export function runErrorOf(error, task = null) {
  if (error instanceof SessionPlacementRefusal) return conversationErrorOf(error, task ?? {});
  if (error instanceof RunError) {
    return { code: error.code, message: error.message, details: redactDeep(error.details ?? null) };
  }
  if (error instanceof JobError) return errorOf(error, task);
  return {
    code: typeof error?.code === 'string' ? error.code : JOB_CODES.internal,
    message: diagnostic(error?.message ?? error, 300),
  };
}

export function preflightAbortError(aborted, task, phase) {
  if (aborted) {
    return new JobError(JOB_CODES.disposed, 'the plugin was disposed while the task was starting', { phase });
  }
  if (task.preflightTimedOut === true) {
    return new JobError(JOB_CODES.timeout, `the task exceeded its time budget during ${phase}`, { phase });
  }
  return new JobError(JOB_CODES.cancelled, `the task was cancelled during ${phase}`, {
    phase, reason: task.cancelledBy ?? 'request',
  });
}
