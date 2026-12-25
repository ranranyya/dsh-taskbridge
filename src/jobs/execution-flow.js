// Task execution, delivery sealing, durable decision handling and bounded
// observation flows (L4).
//
// Zero dependency on `JobEngine`: receives only narrow explicit state & callbacks.

import { redactDeep } from '../config/redact.js';
import { RUN_OUTCOMES, diagnostic, runAgent } from '../runtime/agent-runner.js';
import { QuestionError, QUESTION_CODES } from '../runtime/questions.js';
import { REVIEW_POLICIES, isTrustedFullAccessGateOpen } from '../runtime/sandbox.js';
import { sessionPathKey } from '../runtime/session-placement.js';
import { buildWorkerPrompt } from '../runtime/worker-prompt.js';
import { compareContentSnapshots } from '../workspace/audit.js';
import { BoundaryObserver } from '../workspace/placement/index.js';
import { validateSealedVerificationBinding } from '../workspace/placement/review-diff.js';
import { withWorkerProcessOwnership } from '../workspace/placement/slots.js';
import { evaluateTaskScope } from '../workspace/task-scope.js';
import { CHECKPOINTS, isPublicReason, terminalReason } from './activity.js';
import { DECISION_CODES, DECISION_STATUSES, DecisionStoreError } from './decision-store.js';
import {
  JOB_CODES,
  JobError,
  LIVE,
  OBSERVE_TASK_REASONS,
  REVIEW_OUTCOME_TIMEOUT,
  REVIEW_PERSISTENCE_STATES,
  TASK_STATES,
  TERMINAL,
  boundedHistorySave,
  clampObserveWait,
  enrichUsageReceipt,
  lifecycleStopFields,
  observationRoute,
  projectTaskLifecycleFacts,
  raceOutcome,
  recoveryGuidanceOf,
  reviewPersistenceView,
  runErrorOf,
  summarizedAcceptance,
  summarizedTeam,
  teamOriginOf,
  verificationCountError,
} from './lifecycle-facts.js';
import { taskTitle } from './title.js';

const MAX_PLAUSIBLE_START_SKEW_MS = 24 * 60 * 60 * 1000;
const PHASE_BEFORE_CREATE = 'before-create';
const PHASE_AWAITING_QUESTION = 'awaiting-question';
const PHASE_EXECUTE = 'execute';
const SETTLE_TIMEOUT_MS = 7000;
const HISTORY_WRITE_TIMEOUT_MS = 5000;
const OBSERVE_REVIEW_SETTLE_MARGIN_MS = 250;

export function markTerminalState(task, state, phase = state) {
  task.finishing = true;
  task.state = state;
  task.phase = phase;
  task.endedAt = task.endedAt ?? Date.now();
}

function finishCancelled(task, fallback = null) {
  markTerminalState(task, TASK_STATES.cancelled, 'cancelled');
  task.cancelledBy = task.cancelledBy ?? fallback ?? (task.cancelRequested ? 'request' : 'agent');
}

export function stopForLocalBlock(task, message, details, { isCancelled, abortTask }) {
  if (task.state !== TASK_STATES.running || task.localBlock || isCancelled(task)) return;
  task.localBlock = { code: JOB_CODES.localExecutionBlocked, message, details };
  abortTask(task, 'local-execution-blocked');
}

function finishLocalBlock(task) {
  if (!task.localBlock) return false;
  markTerminalState(task, TASK_STATES.failed, 'failed');
  task.error = task.localBlock;
  return true;
}

export function toolActive(task) {
  const monitor = task?.monitor ?? null;
  if (monitor === null || monitor === undefined || monitor.disposed === true) return false;
  return LIVE.has(task.state) && monitor.activity.tool !== null;
}

export function releaseMonitor(task, clock) {
  const monitor = task?.monitor ?? null;
  if (monitor === null || monitor === undefined) return;
  try {
    monitor.dispose(Number.isFinite(task.endedAt) ? task.endedAt : clock());
  } catch { /* best effort */ }
}

export function activityViewOf(task, clock) {
  const monitor = task?.monitor ?? null;
  if (monitor === null || monitor === undefined) return null;
  try {
    const finalizedAt = monitor.activity?.final;
    const at = finalizedAt !== null && finalizedAt !== undefined && Number.isFinite(finalizedAt.endedAt)
      ? finalizedAt.endedAt
      : clock();
    return monitor.snapshot({ at, toolActive: toolActive(task) });
  } catch {
    return null;
  }
}

export function releaseQuestionBridge(task, cause = 'stop', logger = null) {
  const bridge = task.question?.bridge ?? null;
  if (bridge === null || bridge === undefined) return;
  try {
    if (cause === 'dispose') bridge.dispose?.();
    else bridge.stop?.();
  } catch (error) {
    logger?.warn?.('dsh-delegate: the question bridge could not be stopped', String(error?.code ?? ''));
  }
  if (task.question.pending !== null) task.question.pending = null;
  task.question.pausedAt = null;
  if (cause === 'dispose') task.question.bridge = null;
}

function checkpointHistory(task, { history, view, nextSeq }) {
  if (history === null || history === undefined || typeof history.save !== 'function') return;
  if (TERMINAL.has(task.state)) return;
  let snapshot;
  try { snapshot = view(task); } catch { return; }
  const seq = nextSeq();
  task.historyCheckpointSeq = seq;
  void boundedHistorySave(history, snapshot, HISTORY_WRITE_TIMEOUT_MS, 'the history checkpoint exceeded its time budget')
    .then(() => {
      if (task.historyCheckpointSeq !== seq || TERMINAL.has(task.state)) return;
      task.historyError = null;
      task.historySavedAt = Date.now();
    })
    .catch((error) => {
      task.historyError = {
        code: typeof error?.code === 'string' ? error.code : JOB_CODES.historyFailed,
        message: diagnostic(error?.message ?? error, 300),
      };
    });
}

export function createQuestionBridgeFlow(task, { questionBridge, decisions, history, view, nextCheckpointSeq, logger, abortTask }) {
  if (typeof questionBridge !== 'function') return null;
  const saveCheckpoint = () => checkpointHistory(task, { history, view, nextSeq: nextCheckpointSeq });
  let bridge;
  try {
    bridge = questionBridge({
      taskId: task.taskId,
      connectionId: task.connectionId,
      onBeforePending: async (qView) => {
        if (decisions === null) return null;
        const saved = await decisions.registerLiveDecision({
          taskId: task.taskId,
          connectionId: task.connectionId ?? 'local-mcp',
          runId: task.runId ?? null,
          nodeId: task.planNodeId ?? null,
          requestId: qView.requestId,
          sessionId: qView.sessionId ?? null,
          callId: qView.callId ?? null,
          repoId: task.placement?.repoId ?? null,
          scopeRevision: task.taskScope?.revision ?? null,
          questions: qView.questions,
          liveDeadlineAt: qView.deadlineAt ?? null,
        });
        return { decisionId: saved.decisionId, revision: saved.revision, category: saved.category };
      },
      onPending: (qView) => {
        if (TERMINAL.has(task.state)) return;
        task.question.pending = qView;
        task.question.pausedAt = Date.now();
        if (task.state === TASK_STATES.running) task.phase = PHASE_AWAITING_QUESTION;
        saveCheckpoint();
      },
      onSettled: (entry) => {
        if (task.question.pending !== null && entry?.requestId === task.question.pending.requestId) {
          task.question.pending = null;
        }
        if (task.question.pausedAt !== null) {
          task.question.pausedExecutionMs += Math.max(0, Date.now() - task.question.pausedAt);
          task.question.pausedAt = null;
        }
        if (entry !== null && entry !== undefined) {
          task.question.evidence.push(entry);
          if (task.question.evidence.length > 8) task.question.evidence.shift();
        }
        if (decisions !== null && entry && entry.state !== 'answered') {
          const explicitCancel = entry.state === 'cancelled'
            && (task.cancelRequested === true || task.cancelledBy === 'user' || task.cancelledBy === 'delegation-disabled');
          const targetStatus = explicitCancel ? DECISION_STATUSES.cancelled : DECISION_STATUSES.pendingOffline;
          const reason = entry.state === 'expired' ? 'live-timeout' : (entry.reason ?? entry.state);
          const transitionPromise = decisions.transitionLiveDecision({
            taskId: task.taskId,
            decisionId: entry.decisionId ?? undefined,
            requestId: entry.requestId ?? undefined,
            targetStatus,
            reason,
            resolvedBy: task.cancelledBy ?? 'system',
          }).catch((err) => {
            logger?.warn?.('dsh-delegate: failed to transition decision state', err?.code ?? '');
          });
          if (!Array.isArray(task.pendingDecisionOps)) task.pendingDecisionOps = [];
          task.pendingDecisionOps.push(transitionPromise);
          if (entry.state === 'expired' && !TERMINAL.has(task.state)) {
            abortTask(task, 'question-timeout');
          }
        }
        if (task.state === TASK_STATES.running && task.phase === PHASE_AWAITING_QUESTION) {
          task.phase = PHASE_EXECUTE;
        }
        saveCheckpoint();
      },
    });
  } catch (error) {
    logger?.warn?.('dsh-delegate: the question bridge could not be created', String(error?.code ?? ''));
    return null;
  }
  if (bridge === null || bridge === undefined || typeof bridge !== 'object'
    || typeof bridge.arm !== 'function' || typeof bridge.answer !== 'function') {
    return null;
  }
  return bridge;
}

async function applyDeliveryCandidateSnapshot(task, after, candidateCommit, { tasks, verifyCheckBindings }) {
  task.diff.incremental = compareContentSnapshots(task.baselineContent, after);
  const parent = tasks.get(task.continueFromTaskId);
  task.initialContent = task.continueFromTaskId ? parent?.initialContent ?? null : task.baselineContent;
  task.diff.cumulative = compareContentSnapshots(task.initialContent, after);
  if (task.diff.cumulative.status === 'unavailable' && !task.initialContent) {
    task.diff.cumulative.reason = 'initial-snapshot-not-retained';
  }
  task.baselineContent = null;
  if (after === null) {
    if (candidateCommit) task.diff.candidate = { commit: candidateCommit };
    return;
  }
  task.diff.candidate = { digest: after.digest, ...(candidateCommit ? { commit: candidateCommit } : {}) };
  if (task.execution.verification.snapshot && task.execution.verification.snapshot !== after.digest) {
    if (task.execution.verification.status === 'passed'
      && await verifyCheckBindings(task.executionPath, task.execution.verification)) {
      task.execution.verification.snapshot = after.digest;
    } else {
      task.execution.verification.status = 'stale';
    }
  }
}

async function invokeNativeWorkerFlow(task, monitor, ops) {
  const workerSelection = {
    providerId: task.effective.worker.providerId,
    providerRoute: task.route.providerRoute,
    model: task.route.model,
    reasoningEffort: task.route.reasoningEffort,
  };
  if (task.placement?.mode === 'isolated') {
    task.inheritedViolations = task.placement.boundaryViolations ?? [];
    task.boundaryObserver = new BoundaryObserver({
      sourcePath: task.sourcePath,
      storePath: task.placement.storePath,
      executionPath: task.executionPath,
    });
  }
  const prompt = buildWorkerPrompt({
    taskId: task.taskId,
    title: task.title,
    prompt: task.prompt,
    workspacePath: task.executionPath,
    sourcePath: task.sourcePath,
    isolation: task.effective.worker.isolation,
    sandboxMode: task.effective.worker.sandboxMode,
    reviewPolicy: task.effective.worker.reviewPolicy,
    baseline: task.baseline,
    conflictContext: task.placement?.conflictContext ?? null,
    envSetupRequired: task.placement?.envSetupRequired === true,
    envSetupReason: task.placement?.envSetupReason ?? null,
    changedLockFiles: task.placement?.changedLockFiles ?? [],
    taskScope: task.taskScope,
    continuation: task.continueFromTaskId !== null,
    continueFromTaskId: task.continueFromTaskId,
  });

  if (task.effective.worker.reviewPolicy === REVIEW_POLICIES.full) {
    if (!isTrustedFullAccessGateOpen(ops.deps)) {
      throw new JobError('JOB_TRUSTED_FULL_ACCESS_REVOKED', 'trusted full-access gate is closed; refusing to launch worker');
    }
    if (task.effective.worker.isolation === 'shared') {
      if (!ops.runtimePolicy) {
        throw new JobError('JOB_TRUSTED_FULL_ACCESS_REVOKED', 'trusted full-access policy store is unavailable; refusing to launch worker');
      }
      const liveGrant = await ops.runtimePolicy.inspectProjectGrant(task.sourcePath, { runGit: ops.deps.runGit });
      if (liveGrant.trusted !== true || liveGrant.authRevision !== task.effective.worker.trustedAuthRevision) {
        throw new JobError('JOB_TRUSTED_FULL_ACCESS_REVOKED', 'trusted full-access authorization changed or was revoked before worker launch', {
          grantStatus: liveGrant.status,
          recoveryAction: 'start-new-task-under-current-policy',
        });
      }
    }
  }

  task.phase = PHASE_BEFORE_CREATE;
  ops.assertLive(task, 'before-create');

  const questionBridge = ops.createQuestionBridge(task);
  task.question.bridge = questionBridge;
  if (task.runId !== null) ops.assertKnownRunActive(task.connectionId, task.runId);
  task.native.started = true;
  const pending = withWorkerProcessOwnership(task, () => runAgent(ops.deps, {
    prompt,
    title: task.title,
    cwd: task.executionPath,
    selection: workerSelection,
    timeoutMs: Number.isFinite(task.effective.worker.executionTimeoutSeconds)
      ? task.effective.worker.executionTimeoutSeconds * 1000
      : null,
    signal: task.controller.signal,
    confirmNativeStop: true,
    onBeforePrompt: async (placement) => {
      await ops.rememberConversation(task, placement, { allowCredentialUpdate: true });
      if (task.requestKey) {
        if (task.conversationSaved === false) {
          throw new JobError('JOB_SUBMISSION_IDENTITY_UNCONFIRMED', 'the native session identity could not be persisted');
        }
        if (task.runId !== null) await ops.assertRunActive(task.connectionId, task.runId);
      }
    },
    ...(task.continueFromTaskId === null ? {} : { continueFromTaskId: task.continueFromTaskId }),
    taskId: task.taskId,
    connectionId: task.connectionId,
    sourcePath: task.sourcePath,
    isolation: task.effective?.worker?.isolation ?? null,
    slotId: task.placement?.slotId ?? null,
    sandboxMode: task.effective.worker.sandboxMode,
    reviewPolicy: task.effective.worker.reviewPolicy,
    placementMode: task.effective?.worker?.isolation ?? 'shared',
    ...(task.effective.worker.reviewPolicy === REVIEW_POLICIES.full && task.effective.worker.isolation === 'shared' ? {
      isAuthStillValid: () => task.fullAccessRevoked !== true
        && !ops.revokedFullAccessPaths.has(sessionPathKey(task.sourcePath)),
    } : {}),
    delegated: true,
    deferStopFenceRelease: true,
    ...(questionBridge === null ? {} : { questionBridge }),
    configureDelegatedSession: ops.deps.configureDelegatedSession,
    policyServices: ops.deps.policyServices,
    assertAdmissible: (parentTaskId) => ops.assertAdmissible(parentTaskId, {
      sourcePath: task.sourcePath,
      executionPath: task.executionPath,
      connectionId: task.connectionId,
      selfTaskId: task.taskId,
    }),
    onEvent: (event) => { ops.onExecutionEvent(task, event); },
    verificationGate: task.verificationPlan ? undefined : async () => {
      if (task.localBlock || ops.isCancelled(task)) return { allow: true };
      await monitor.reconcileWorkspaceEdits(task.baselineContent);
      return monitor.evaluateVerificationGate();
    },
    ...(task.verificationPlan ? { verifyDelivery: (options) => ops.verifyDelivery(task, options) } : {}),
    ...(task.agentTeams === null || task.agentTeams === undefined ? {} : {
      agentTeams: task.agentTeams,
      agentTeamsImplicit: task.agentTeamsFromDefault === true,
    }),
  }));
  task.native.promise = pending;
  try {
    const run = await pending;
    task.stopEvidence = run.stopEvidence ?? null;
    task.native.stopPromise = run.nativeStopPromise ?? null;
    task.native.recheckStop = typeof run.recheckNativeStop === 'function' ? run.recheckNativeStop : null;
    task.native.releaseStopFence = typeof run.releaseStopFence === 'function' ? run.releaseStopFence : null;
    task.native.settled = run.nativeStopped !== false;
    if (task.native.settled === true && task.stopConfirmedAt === null) {
      task.stopConfirmedAt = typeof run.stopConfirmedAt === 'number' ? run.stopConfirmedAt : Date.now();
    }
    return run;
  } catch (error) {
    if (error?.details?.stopEvidence) task.stopEvidence = error.details.stopEvidence;
    if (error?.nativeStopPromise) task.native.stopPromise = error.nativeStopPromise;
    if (typeof error?.recheckNativeStop === 'function') task.native.recheckStop = error.recheckNativeStop;
    if (typeof error?.releaseStopFence === 'function') task.native.releaseStopFence = error.releaseStopFence;
    task.native.settled = error?.details?.nativeStopped !== false;
    if (task.native.settled === true && task.stopConfirmedAt === null) {
      task.stopConfirmedAt = typeof error?.details?.stopConfirmedAt === 'number' ? error.details.stopConfirmedAt : Date.now();
    }
    throw error;
  }
}

async function sealAndCaptureDeliveryFlow(task, ops) {
  let excludedVerification = null;
  if (task.native.started === true && task.native.settled !== true) {
    if (task.placement?.mode === 'isolated') task.placement.candidateCommit = null;
    task.diff = {
      error: {
        code: JOB_CODES.nativeNotStopped,
        message: 'native execution stop was not confirmed; delivery snapshot withheld until execution is quiescent',
      },
      files: [], fileCount: 0, patchText: '', patchTruncated: false,
    };
    return excludedVerification;
  }
  if (task.placement?.mode === 'isolated') {
    const placement = ops.placementFor('isolated');
    const captureSlotSnapshot = ops.executionControl !== null || task.verificationPlan !== null;
    const afterSnapshot = captureSlotSnapshot ? await ops.captureCandidate(task) : null;
    let sealResult = null;
    try {
      if (task.verificationPlan && !afterSnapshot) throw new Error('candidate snapshot unavailable');
      sealResult = await placement.seal(task, { contentSnapshot: afterSnapshot });
      if (!sealResult?.candidateCommit || (afterSnapshot && (await ops.captureCandidate(task))?.digest !== afterSnapshot.digest)) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'candidate changed during sealing');
      }
    } catch (error) {
      sealResult = null;
      task.placement.candidateCommit = null;
      task.diff = {
        error: { code: error?.code ?? 'AUDIT_FAILED', message: diagnostic(error?.message ?? error, 300) },
        files: [], fileCount: 0, patchText: '', patchTruncated: false,
      };
    }
    if (sealResult !== null) {
      const bindingCheck = validateSealedVerificationBinding(sealResult, task.verificationPlan);
      if (task.verificationPlan && task.execution.verification?.status === 'passed'
        && !(await ops.verifyCheckBindings(task.executionPath, task.execution.verification))) {
        task.execution.verification.status = 'stale';
      }
      if (!bindingCheck.ok) {
        excludedVerification = bindingCheck;
        task.execution.verification = {
          ...task.execution.verification,
          status: 'stale',
          excludedPaths: bindingCheck.excludedPaths,
          snapshotSkipped: bindingCheck.snapshotSkipped,
        };
      }
      task.diff = await placement.buildReviewDiff(task, {
        base: task.placement.base, candidateCommit: sealResult.candidateCommit,
      }).catch((error) => ({
        error: { code: error?.code ?? 'AUDIT_FAILED', message: diagnostic(error?.message ?? error, 300) },
        files: [], fileCount: 0, patchText: '', patchTruncated: false,
      }));
      if (task.diff && !task.diff.error && captureSlotSnapshot) {
        await applyDeliveryCandidateSnapshot(task, afterSnapshot, sealResult.candidateCommit, ops);
      } else if (task.diff && !task.diff.error) {
        task.diff.candidate = { commit: sealResult.candidateCommit };
      }
    }
    return excludedVerification;
  }
  task.diff = await ops.placementFor('shared').buildReviewDiff(task).catch((error) => ({
    error: { code: error?.code ?? 'AUDIT_FAILED', message: diagnostic(error?.message ?? error, 300) },
    files: [], fileCount: 0, patchText: '', patchTruncated: false,
  }));
  if (ops.executionControl !== null || task.verificationPlan !== null) {
    const after = await ops.captureCandidate(task);
    await applyDeliveryCandidateSnapshot(task, after, null, ops);
  }
  return excludedVerification;
}

function failNonCompletedRun(task, run) {
  markTerminalState(task, TASK_STATES.failed, 'failed');
  const sessionBlocked = !run.policyErrorCode && run.turnEnd?.reason === 'blocked';
  const budgetExhausted = !sessionBlocked && run.turnEnd?.reason === 'max-tokens';
  const reported = run.error !== null && run.error !== undefined;
  if (sessionBlocked) {
    const archived = run.blockedInfo?.archived === true;
    task.error = {
      code: JOB_CODES.sessionBlocked,
      message: typeof run.error === 'string' && run.error !== ''
        ? run.error
        : (archived
          ? 'the DSH session is archived and blocked execution; unarchive the original session in DSH Desktop and retry'
          : 'the DSH session blocked execution before the turn could complete'),
      details: {
        turnEnd: run.turnEnd ?? null,
        archived,
        snapshotChecked: run.blockedInfo?.snapshotChecked === true,
        ...(run.blockedInfo?.reason ? { reason: run.blockedInfo.reason } : {}),
        recoveryAction: run.blockedInfo?.recoveryAction
          ?? (archived ? 'unarchive-original-session-in-dsh' : 'inspect-dsh-session-gate'),
      },
    };
    return;
  }
  const code = run.policyErrorCode
    ? run.policyErrorCode
    : (budgetExhausted ? JOB_CODES.outputTruncated : (reported ? JOB_CODES.executionFailed : JOB_CODES.noOutput));
  task.error = {
    code,
    message: budgetExhausted
      ? 'the delegated run stopped at its output token budget before producing an answer'
      : (reported ? run.error : 'the delegated run produced no output'),
    ...(budgetExhausted
      ? { details: { turnEnd: run.turnEnd ?? null, usage: run.usage ?? null } }
      : (run.providerFailure ? { details: { providerFailure: run.providerFailure } } : {})),
  };
}

async function recordPostDeliveryArtifactsFlow(task, { placementFor, decisions, logger }) {
  if (task.placement?.mode === 'isolated') {
    await placementFor('isolated').markEnvReadyAfterDelivery(task).catch(() => {});
  }
  const hasReliableBaseline = !task.diff?.error && (
    (task.placement?.mode === 'isolated' && Boolean(task.placement?.base))
    || (task.baseline !== null && task.baseline !== undefined)
  );
  task.scopeEvaluation = evaluateTaskScope({
    taskScope: task.taskScope,
    executionPath: task.executionPath,
    changedFiles: Array.isArray(task.diff?.files) ? task.diff.files : [],
    changes: Array.isArray(task.diff?.changes) ? task.diff.changes : [],
    untrackedFiles: Array.isArray(task.diff?.untrackedFiles) ? task.diff.untrackedFiles : [],
    hasReliableBaseline,
    truncated: task.diff?.filesTruncated === true || task.diff?.truncated === true,
    placementMode: task.placement?.mode ?? task.effective?.worker?.isolation ?? 'shared',
    preexistingDirtyPaths: Array.isArray(task.baseline?.preexistingPaths) ? task.baseline.preexistingPaths : [],
  });
  if (decisions !== null && Array.isArray(task.execution?.handoff?.needsHostDecision)
    && task.execution.handoff.needsHostDecision.length > 0) {
    const handoffSource = task.execution.handoff.source === 'tool' ? 'delivery-handoff' : 'delivery-text';
    for (const item of task.execution.handoff.needsHostDecision) {
      const text = typeof item === 'string' ? item.trim() : '';
      await decisions.registerOfflineDecision({
        taskId: task.taskId,
        connectionId: task.connectionId ?? 'local-mcp',
        runId: task.runId ?? null,
        nodeId: task.planNodeId ?? null,
        source: handoffSource,
        repoId: task.placement?.repoId ?? null,
        scopeRevision: task.taskScope?.revision ?? null,
        candidateDigest: task.diff?.candidate?.digest ?? null,
        summary: text || null,
        verificationRequired: text === '' || text.includes('[redacted]') || text.endsWith('…'),
        offlineReason: handoffSource,
      }).catch((err) => {
        logger?.warn?.('dsh-delegate: failed to persist delivery handoff decision', err?.code ?? '');
      });
    }
  }
}

/**
 * Execute one admitted task end to end (narrow explicit ops, zero JobEngine reference).
 */
export async function executeTaskFlow(task, ops) {
  if (!ops.isCancelled(task)) {
    task.state = TASK_STATES.running;
    task.phase = 'execute';
    task.startedAt = Date.now();
    const clockNow = ops.clock();
    const plausible = Number.isFinite(task.startedAt) && task.startedAt > 0
      && task.startedAt <= clockNow && clockNow - task.startedAt <= MAX_PLAUSIBLE_START_SKEW_MS;
    task.runStartedAt = plausible ? task.startedAt : clockNow;
  }
  const monitor = ops.ensureMonitor(task);
  try { monitor.scheduleSelfCheck?.(); } catch { /* scheduling never blocks run start */ }
  try {
    await ops.assertProviderAvailable(task.effective.worker.providerId, task.route.model, task);
    if (task.runId !== null) await ops.assertRunActive(task.connectionId, task.runId);
    if (ops.isCancelled(task)) { finishCancelled(task); return; }

    const run = await invokeNativeWorkerFlow(task, monitor, ops);
    const usage = enrichUsageReceipt(run.usage, task.continuationParentUsage, task.continueFromTaskId !== null);
    await ops.rememberProviderBlock(task, run.providerFailure);
    await ops.finishProviderProbe(task, run.outcome === RUN_OUTCOMES.completed && !run.providerFailure, run.providerFailure);
    const observedFailures = monitor.observedFailures();
    task.execution = {
      workspacePath: task.executionPath,
      outcome: run.outcome,
      text: run.text,
      ...(typeof run.finalText === 'string' && run.finalText !== '' ? { finalText: run.finalText } : {}),
      ...(run.handoff !== null && run.handoff !== undefined ? { handoff: run.handoff } : {}),
      ...(observedFailures.length > 0 ? { observedFailures } : {}),
      reasoningOnly: run.reasoningOnly,
      usage,
      turnEnd: run.turnEnd,
      agentId: run.agentId,
      sessionId: run.sessionId,
      selection: run.selection ?? null,
      maxTokens: run.maxTokens ?? null,
      ...(run.outputBudget ? { outputBudget: run.outputBudget } : {}),
      approval: run.approval ?? null,
      ...(run.nativeReview ? { nativeReview: run.nativeReview } : {}),
      ...(run.policyErrorCode ? { policyErrorCode: run.policyErrorCode } : {}),
      ...(run.policyFailure ? { policyFailure: run.policyFailure } : {}),
      team: run.team ?? null,
      ...(run.toolIsolation ? { toolIsolation: run.toolIsolation } : {}),
      conversation: run.conversation ?? null,
      verification: { ...monitor.verificationSummary(), ...(run.verification ?? {}) },
      cancelCause: run.cancelCause,
      error: run.error,
    };
    await ops.rememberConversation(task, task.execution?.conversation ?? null, { allowCredentialUpdate: false });

    const excludedVerification = await sealAndCaptureDeliveryFlow(task, ops);
    if (finishLocalBlock(task)) return;
    if (run.outcome === RUN_OUTCOMES.cancelled || ops.isCancelled(task)) { finishCancelled(task); return; }
    if (run.outcome === RUN_OUTCOMES.timedOut) {
      markTerminalState(task, TASK_STATES.failed, 'failed');
      task.error = { code: JOB_CODES.timeout, message: 'the task exceeded its time budget' };
      return;
    }
    const verification = task.execution.verification;
    if (run.outcome === RUN_OUTCOMES.completed && verification.status === 'blocked'
      && verification.hostVerification && task.diff.candidate?.digest === verification.snapshot) {
      markTerminalState(task, TASK_STATES.awaitingHostVerification, TASK_STATES.awaitingHostVerification);
      return;
    }
    if (task.placement?.mode === 'isolated' && (!task.placement.candidateCommit || task.diff?.error
      || !Array.isArray(task.diff?.files) || task.diff.candidate?.commit !== task.placement.candidateCommit
      || task.diff.candidateCommit !== task.placement.candidateCommit)) {
      markTerminalState(task, TASK_STATES.failed, 'failed');
      task.error = task.diff?.error ?? { code: 'AUDIT_FAILED', message: 'sealed review material unavailable' };
      return;
    }
    const optionalOnlyAllowed = verification.optionalOnlyFailure === true
      && ops.decisions !== null && task.diff.candidate?.digest === verification.snapshot;
    if (task.verificationPlan && run.verification
      && ((!optionalOnlyAllowed && verification.status !== 'passed') || task.diff.candidate?.digest !== verification.snapshot)) {
      markTerminalState(task, TASK_STATES.failed, 'failed');
      const countError = verification.status === 'failed' ? verificationCountError(verification.checks) : null;
      task.error = countError ?? {
        code: 'JOB_VERIFICATION_BLOCKED',
        message: excludedVerification
          ? 'sealed candidate excluded working-tree files that were present during verification'
          : 'registered checks did not confirm the final delivery',
        details: {
          status: task.execution.verification.status,
          ...(excludedVerification ? {
            snapshotSkipped: excludedVerification.snapshotSkipped,
            excludedPaths: excludedVerification.excludedPaths,
          } : {}),
        },
      };
      return;
    }
    if (optionalOnlyAllowed && Array.isArray(verification.checks)) {
      const failedOptional = verification.checks.filter((c) => c?.optional === true && c?.status === 'failed' && typeof c?.checkId === 'string' && c.checkId !== '');
      for (const optCheck of failedOptional) {
        await ops.decisions.registerOfflineDecision({
          taskId: task.taskId,
          connectionId: task.connectionId ?? 'local-mcp',
          runId: task.runId ?? null,
          nodeId: task.planNodeId ?? null,
          source: 'optional-verification',
          repoId: task.placement?.repoId ?? null,
          scopeRevision: task.taskScope?.revision ?? null,
          candidateDigest: task.diff?.candidate?.digest ?? null,
          optionalCheck: true,
          checkId: optCheck.checkId,
          summary: `Optional verification check "${optCheck.checkId}" failed (exit code ${optCheck.exitCode ?? 'unknown'}): ${diagnostic(optCheck.diagnostic ?? optCheck.command ?? '', 180)}`,
          verificationRequired: false,
          offlineReason: 'optional-verification-failed',
        }).catch((err) => {
          ops.deps?.logger?.warn?.('dsh-delegate: failed to persist optional verification decision', err?.code ?? '');
        });
      }
    }
    if (run.outcome !== RUN_OUTCOMES.completed) { failNonCompletedRun(task, run); return; }
    await recordPostDeliveryArtifactsFlow(task, {
      placementFor: ops.placementFor,
      decisions: ops.decisions,
      logger: ops.deps?.logger,
    });
    markTerminalState(task, TASK_STATES.awaitingHostReview, 'awaiting-host-review');
  } catch (error) {
    if (finishLocalBlock(task)) return;
    if (ops.isCancelled(task)) { finishCancelled(task); return; }
    markTerminalState(task, TASK_STATES.failed, 'failed');
    task.error = runErrorOf(error, task);
  } finally {
    await ops.finishProviderProbe(task, false);
    await ops.finishTask(task);
  }
}

export async function decideQuestionDurableFlow(task, request, { decisions, isAuthorized, assertLive, view, questionView }) {
  const connectionId = request.connectionId;
  const taskId = task.taskId;
  const requestId = typeof request?.requestId === 'string' ? request.requestId.trim() : '';
  const decisionId = typeof request?.decisionId === 'string' ? request.decisionId.trim() : '';
  const expectedRevision = request?.revision ?? request?.expectedRevision;
  const idempotencyKey = typeof request?.idempotencyKey === 'string' ? request.idempotencyKey.trim() : undefined;

  const idempotentResponse = (record) => ({
    task: view(task),
    question: task.question.pending === null ? questionView(task) : redactDeep(task.question.pending),
    decision: record,
    answer: {
      requestId: record.requestId,
      decisionId: record.decisionId,
      revision: record.revision,
      taskId,
      callId: record.callId,
      applied: record.receipt?.nativeEvidence?.applied === true,
      idempotent: true,
    },
    hostAcceptance: null,
  });

  if (TERMINAL.has(task.state)) {
    if (idempotencyKey) {
      try {
        const check = await decisions.beginLiveAnswer({
          taskId, connectionId, decisionId: decisionId || undefined, requestId: requestId || undefined,
          expectedRevision, idempotencyKey, answers: request?.answers,
        });
        if (check.idempotent === true) return idempotentResponse(check.record);
      } catch (err) {
        if (err instanceof DecisionStoreError && (err.code === DECISION_CODES.offlineOnly || err.code === DECISION_CODES.stateUnknown)) {
          throw new JobError(err.code, err.message, err.details);
        }
      }
    }
    throw new JobError(QUESTION_CODES.questionSettled,
      'this task has already ended; its pending question is history only', { taskId, state: task.state });
  }
  if (!isAuthorized()) {
    throw new JobError(JOB_CODES.notAuthorized, 'delegation is no longer authorized, so no answer may be applied', {});
  }
  assertLive(task, 'question-decide');

  const answerSummary = Array.isArray(request?.answers)
    ? request.answers.map((a) => [a?.id, ...(Array.isArray(a?.selected) ? a.selected : []), a?.custom].filter(Boolean).join(':')).join('; ')
    : '';
  let locked = null;
  try {
    locked = await decisions.beginLiveAnswer({
      taskId, connectionId, decisionId: decisionId || undefined, requestId: requestId || undefined,
      expectedRevision, idempotencyKey, answers: request?.answers, answerSummary,
    });
  } catch (error) {
    if (error instanceof DecisionStoreError) {
      if (error.code === DECISION_CODES.notFound) locked = null;
      else throw new JobError(error.code, error.message, error.details);
    } else throw error;
  }
  if (locked?.idempotent === true) return idempotentResponse(locked.record);

  const bridge = task.question?.bridge ?? null;
  if (bridge === null || bridge === undefined || typeof bridge.decide !== 'function') {
    if (locked?.record) {
      await decisions.commitLiveAnswer({
        taskId, decisionId: locked.record.decisionId, outcome: 'offline', reason: 'question-bridge-unavailable',
      }).catch(() => {});
    }
    throw new JobError(QUESTION_CODES.notPending, 'this task has no pending question', { taskId });
  }

  let receipt;
  try {
    receipt = bridge.decide({ requestId: requestId || locked?.record?.requestId, answers: request?.answers });
  } catch (error) {
    if (locked?.record) {
      const outcome = error instanceof QuestionError && error.code === QUESTION_CODES.answerInvalid
        ? 'reopen_pending_live'
        : (error instanceof QuestionError && (error.code === QUESTION_CODES.callGone || error.code === QUESTION_CODES.expired)
          ? 'offline' : 'unknown');
      await decisions.commitLiveAnswer({
        taskId, decisionId: locked.record.decisionId, outcome, reason: error?.code ?? 'bridge-error',
      }).catch(() => {});
    }
    if (error instanceof QuestionError) throw new JobError(error.code, error.message, error.details);
    throw error;
  }

  let committed = locked?.record ?? null;
  if (locked?.record) {
    committed = await decisions.commitLiveAnswer({
      taskId,
      decisionId: locked.record.decisionId,
      outcome: 'applied',
      callId: receipt.callId,
      nativeEvidence: { applied: true, answeredAt: receipt.answeredAt },
    });
  }
  return {
    task: view(task),
    question: task.question.pending === null ? questionView(task) : redactDeep(task.question.pending),
    ...(committed ? { decision: committed } : {}),
    answer: {
      ...receipt,
      ...(committed ? { decisionId: committed.decisionId, revision: committed.revision } : {}),
      applied: true,
    },
    hostAcceptance: null,
  };
}

export async function resolveDecisionFlow(request, { decisions, tasks, abortTask, view }) {
  const connectionId = typeof request?.connectionId === 'string' ? request.connectionId : null;
  if (connectionId === null) throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', {});
  const taskId = typeof request?.taskId === 'string' ? request.taskId.trim() : '';
  const decisionId = typeof request?.decisionId === 'string' ? request.decisionId.trim() : '';
  const action = typeof request?.action === 'string' ? request.action.trim() : '';
  if (!taskId || !decisionId || !action) {
    throw new JobError(DECISION_CODES.invalid, 'taskId, decisionId, and action are required');
  }
  if (decisions === null) {
    throw new JobError(DECISION_CODES.notFound, 'decision store is unavailable', { taskId });
  }
  const liveTask = tasks.get(taskId);
  if (liveTask !== undefined && liveTask.connectionId !== connectionId) {
    throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId });
  }

  let stoppedLiveRound = false;
  if (liveTask !== undefined && !TERMINAL.has(liveTask.state)
    && (action === 'stop_for_redispatch' || action === 'terminate')) {
    abortTask(liveTask, action === 'terminate' ? 'decision-terminate' : 'decision-redispatch');
    await Promise.race([
      liveTask.settled,
      new Promise((resolvePromise) => { setTimeout(resolvePromise, SETTLE_TIMEOUT_MS).unref?.(); }),
    ]);
    stoppedLiveRound = !liveTask.native.started || liveTask.native.settled === true;
  }

  let settled;
  try {
    settled = await decisions.resolveDecision({
      taskId,
      connectionId,
      decisionId,
      action,
      expectedRevision: request?.revision ?? request?.expectedRevision,
      note: request?.note,
      nonBlockingReason: request?.nonBlockingReason,
      residualRisk: request?.residualRisk,
      idempotencyKey: request?.idempotencyKey,
      followUpTaskId: request?.followUpTaskId,
      keepOffline: request?.keepOffline === true,
    });
  } catch (error) {
    if (error instanceof DecisionStoreError) throw new JobError(error.code, error.message, error.details);
    throw error;
  }

  return {
    decision: settled.record,
    idempotent: settled.idempotent === true,
    ...(stoppedLiveRound ? { stoppedLiveRound: true } : {}),
    ...(liveTask ? { task: view(liveTask) } : {}),
    hostAcceptance: null,
  };
}

function settleReason(task) {
  if (task?.finishing === true || task?.settling === true || task?.settlementAttempt != null) {
    return null;
  }
  const terminal = terminalReason(task);
  if (terminal !== null) return terminal;
  if (task?.question?.pending !== null && task?.question?.pending !== undefined) {
    return OBSERVE_TASK_REASONS.question;
  }
  return null;
}

function taskForObservation(tasks, taskId, connectionId) {
  const requested = typeof taskId === 'string' ? taskId.trim() : '';
  const caller = typeof connectionId === 'string' && connectionId !== '' ? connectionId : null;
  const task = requested === '' || caller === null ? undefined : tasks.get(requested);
  const owner = task !== null && task !== undefined && typeof task.connectionId === 'string' && task.connectionId !== ''
    ? task.connectionId : null;
  if (task === undefined || owner === null || owner !== caller) {
    throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId: requested });
  }
  return task;
}

function ackObservedFailure(task, ackFailureEventId, ensureMonitor) {
  if (ackFailureEventId === undefined || ackFailureEventId === null) return null;
  if (typeof ackFailureEventId !== 'string' || ackFailureEventId === '') {
    return { acknowledged: false, eventId: typeof ackFailureEventId === 'string' ? ackFailureEventId : null, reason: 'event-id-required' };
  }
  const monitorForAck = ensureMonitor(task);
  try { return monitorForAck.ackFailureReport(ackFailureEventId); } catch {
    return { acknowledged: false, eventId: ackFailureEventId, reason: 'ack-failed' };
  }
}

async function waitForTaskReportFlow(observers, monitor, { waitMs, signal, progressAware }) {
  const registration = { controller: new AbortController() };
  observers.add(registration);
  const forwarded = new AbortController();
  const forward = () => {
    try { forwarded.abort(); registration.controller.abort(); } catch { /* idempotent */ }
  };
  if (signal !== null) signal.addEventListener?.('abort', forward, { once: true });
  try {
    return await monitor.observe({ waitMs, signal: forwarded.signal, progressAware });
  } finally {
    observers.delete(registration);
    if (signal !== null) signal.removeEventListener?.('abort', forward);
  }
}

export function observationSummaryFlow(task, at, reviewState) {
  const monitor = task?.monitor ?? null;
  const activity = monitor === null || monitor === undefined
    ? null
    : monitor.snapshot({ at, toolActive: toolActive(task) });
  const startedAt = Number.isFinite(task.startedAt) ? task.startedAt : task.createdAt;
  const endedAt = Number.isFinite(task.endedAt) ? task.endedAt : null;
  const facts = projectTaskLifecycleFacts(task);
  const reviewPersistence = reviewPersistenceView(reviewState, task);
  const stopFields = lifecycleStopFields(task, facts, { truncateError: true });
  const recovery = recoveryGuidanceOf({
    state: facts.state,
    finishing: facts.finishing,
    ...stopFields,
    cleanupSettled: facts.cleanupSettled,
    hostAcceptance: task.hostAcceptance ?? null,
    reviewPersistence,
    placement: task.placement ?? null,
    execution: task.execution ?? null,
    error: task.error ?? null,
  });
  return {
    taskId: task.taskId,
    state: facts.state,
    title: task.title ?? taskTitle(null, task.prompt),
    phase: task.phase,
    ...stopFields,
    recovery,
    createdAt: task.createdAt ?? null,
    startedAt: task.startedAt ?? null,
    endedAt,
    elapsedMs: Math.max(0, (endedAt ?? at) - (Number.isFinite(startedAt) ? startedAt : at)),
    lastActivityAt: activity === null ? null : activity.lastActivityAt,
    currentTool: activity === null ? null : activity.currentTool,
    idleForMs: activity === null ? null : activity.idleForMs,
    waitingOn: activity === null ? null : activity.waitingOn,
    activity,
    selfCheck: monitor === null || monitor === undefined
      ? null
      : { episode: monitor.selfCheck.episode, checkedAt: monitor.selfCheck.checkedAt, verdict: monitor.selfCheck.verdict },
    returnState: monitor === null || monitor === undefined || typeof monitor.delivery !== 'function'
      ? null
      : (() => { try { return monitor.delivery({ at }); } catch { return null; } })(),
    route: observationRoute(task),
    connectionId: task.connectionId ?? null,
    selfApproved: false,
    hostAcceptance: summarizedAcceptance(task.hostAcceptance ?? null),
    reviewPersistence,
    agentTeams: task.agentTeams ?? null,
    agentTeamsOrigin: teamOriginOf(task),
    team: summarizedTeam(task.execution?.team ?? null),
  };
}

function observationOfFlow(task, reason, monitor, waitMs, waitedMs, activitySinceWait, {
  clock, reviewState, decisions, failure = null, failureAck = null, reminder = null,
}) {
  const at = clock();
  const summary = observationSummaryFlow(task, at, reviewState);
  const live = monitor ?? task?.monitor ?? null;
  const selfCheck = live === null || live === undefined ? null : live.snapshot({ at }).selfCheck;
  const isAttention = reason === OBSERVE_TASK_REASONS.attention;
  const checkpoint = isAttention && typeof reminder?.checkpoint === 'string' ? reminder.checkpoint : null;
  const progress = checkpoint === CHECKPOINTS.progress && reminder?.progress !== null && typeof reminder?.progress === 'object'
    ? reminder.progress : null;
  let delivery = null;
  try {
    delivery = live === null || live === undefined || typeof live.delivery !== 'function'
      ? null
      : live.delivery({ at, delivered: terminalReason(task) !== null });
  } catch { delivery = null; }

  const decisionMeta = (() => {
    if (decisions === null || !task?.taskId) return {};
    const blocking = decisions.blockingStatusForTask(task.taskId);
    if (!blocking.blocked) return {};
    const top = blocking.openDecisions[0] ?? null;
    if (reason === OBSERVE_TASK_REASONS.question && top?.status === DECISION_STATUSES.pendingLive) {
      return { decisionRequired: true, decisionId: top.decisionId, decisionRevision: top.revision, answerable: top.answerable === true };
    }
    if (terminalReason(task) !== null || reason === OBSERVE_TASK_REASONS.attention) {
      return {
        decisionRequired: true,
        ...(top ? { decisionId: top.decisionId, decisionRevision: top.revision } : {}),
        answerable: false,
        ...(blocking.corrupted ? { decisionCorrupted: true } : {}),
      };
    }
    return {};
  })();

  return {
    task: summary,
    reason,
    permission: null,
    question: reason === OBSERVE_TASK_REASONS.question
      ? (task?.question?.pending === null || task?.question?.pending === undefined ? null : redactDeep(task.question.pending))
      : null,
    ...decisionMeta,
    failure: isAttention && failure !== null ? failure : null,
    ...(checkpoint === null ? {} : { checkpoint }),
    ...(progress === null ? {} : { progress }),
    ...(failureAck === null ? {} : { failureAck }),
    activity: summary.activity,
    selfCheck,
    ...(delivery === null ? {} : {
      returnState: {
        ...delivery,
        returned: delivery.counted === true,
        returnedReason: delivery.counted === true ? reason : null,
      },
    }),
    wait: { waitMs, waitedMs: Math.max(0, Math.trunc(waitedMs)), activitySinceWait: activitySinceWait === true },
  };
}

export async function observeTaskFlow(taskId, options = {}, {
  tasks,
  observers,
  reviewState,
  decisions,
  isAborted,
  clock,
  ensureMonitor,
}) {
  const task = taskForObservation(tasks, taskId, options?.connectionId);
  const waitMs = clampObserveWait(options?.waitMs);
  const signal = options?.signal ?? null;
  const failureAck = ackObservedFailure(task, options?.ackFailureEventId, ensureMonitor);
  const obsMeta = { clock, reviewState, decisions, failureAck };

  if (isAborted() || signal?.aborted === true) {
    return observationOfFlow(task, OBSERVE_TASK_REASONS.interrupted, null, waitMs, 0, false, obsMeta);
  }
  const monitor = ensureMonitor(task);
  const immediate = settleReason(task);
  if (immediate === null && monitor.disposed === true && task.settlementAttempt != null) {
    const started = clock();
    await raceOutcome(task.settlementAttempt, waitMs, signal);
    if (signal?.aborted === true) {
      return observationOfFlow(task, OBSERVE_TASK_REASONS.interrupted, monitor, waitMs, Math.max(0, clock() - started), false, obsMeta);
    }
    const afterSettle = settleReason(task);
    const reasonAfter = afterSettle ?? OBSERVE_TASK_REASONS.heartbeat;
    return observationOfFlow(task, reasonAfter, monitor, waitMs, Math.max(0, clock() - started), afterSettle !== null, obsMeta);
  }
  if (immediate !== null) {
    const entry = reviewState.get(task.taskId) ?? null;
    if (entry !== null && (entry.state === REVIEW_PERSISTENCE_STATES.saving || entry.state === REVIEW_PERSISTENCE_STATES.timedOut) && entry.done !== undefined) {
      const bound = Math.max(0, waitMs - OBSERVE_REVIEW_SETTLE_MARGIN_MS);
      if (bound > 0) {
        const started = clock();
        const race = await raceOutcome(entry.done, bound, signal);
        if (race !== REVIEW_OUTCOME_TIMEOUT && signal?.aborted !== true) {
          const r = settleReason(task) ?? OBSERVE_TASK_REASONS.attention;
          return observationOfFlow(task, r, monitor, waitMs, Math.max(0, clock() - started), true, obsMeta);
        }
      }
    }
    return observationOfFlow(task, immediate, monitor, waitMs, 0, false, obsMeta);
  }

  const progressAware = options.progressAware === true;
  const outcome = await waitForTaskReportFlow(observers, monitor, { waitMs, signal, progressAware });
  let reason = isPublicReason(outcome.reason) ? outcome.reason : OBSERVE_TASK_REASONS.heartbeat;
  const settled = settleReason(task);
  if (settled !== null) reason = settled;
  const failure = reason === OBSERVE_TASK_REASONS.attention ? (outcome.failure ?? null) : null;
  const reminder = reason === OBSERVE_TASK_REASONS.attention
    ? { checkpoint: outcome.checkpoint ?? null, progress: outcome.progress ?? null }
    : null;
  const observation = observationOfFlow(
    task, reason, monitor, waitMs, outcome.waitedMs, outcome.activitySinceWait, { ...obsMeta, failure, reminder },
  );
  if (progressAware && (reason === OBSERVE_TASK_REASONS.heartbeat || reminder?.checkpoint === CHECKPOINTS.progress)) {
    observation.workerProgress = monitor.shortProgress();
  }
  return observation;
}
