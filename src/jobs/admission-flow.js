// Task admission, continuation verification, provider routing and isolated/shared
// workspace placement flows (L4).
//
// Zero dependency on `JobEngine`: every function receives only the narrow state
// and explicit capability callbacks required by its phase.

import { readdir as readSlotRoot } from 'node:fs/promises';
import { resolve } from 'node:path';
import { FULL_WORKER_SANDBOX_MODE, WORKSPACE_WRITE_SANDBOX_MODE } from '../config/defaults.js';
import { redactDeep } from '../config/redact.js';
import { resolveEffectiveConfig } from '../config/settings.js';
import { resolveRoute } from '../model/routing.js';
import { diagnostic } from '../runtime/agent-runner.js';
import { NATIVE_RESUME_CODES } from '../runtime/native-resume-guard.js';
import { isTrustedFullAccessGateOpen, resolveTaskReviewPolicy } from '../runtime/sandbox.js';
import { sameSessionPath, SESSION_CODES } from '../runtime/session-placement.js';
import { validateVerificationPlanPolicy } from '../runtime/verification.js';
import { AUDIT_CODES, probeRepository } from '../workspace/audit.js';
import { LOCK_CODES, WorkspaceError, resolveWorkspacePath } from '../workspace/locks.js';
import { PlacementError } from '../workspace/placement/index.js';
import { managedStoreMetadata, collectExpiredCandidates } from '../workspace/placement/carry-and-env.js';
import { fallbackSlotRoot, locateRepoDir, windowsDriveSlotRoot } from '../workspace/placement/store.js';
import { checkoutConfirmation, PREFLIGHT_REASONS } from '../workspace/preflight.js';
import {
  isPathDigest,
  pathDigest,
  recordedDirectoryIs,
  recordedPathIsMasked,
  sameRecordedDirectory,
} from './continuation-identity.js';
import { executionIdentity } from './execution-control.js';
import {
  JOB_CODES,
  JobError,
  LIVE,
  TASK_STATES,
  TERMINAL,
  classifyHistoricalStopProof,
  operatorTeamDefault,
  sanitizeOverrides,
  teamFactsOf,
} from './lifecycle-facts.js';
import { connectedContinuationChainIds } from './task-tree.js';

function continuationRefusal(message, details = {}) {
  return new JobError(JOB_CODES.continuationRefused, message, redactDeep(details));
}

function absentContinuation(parentTaskId) {
  return new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { continueFromTaskId: parentTaskId });
}

async function assertNoUnsettledSiblingTaskFlow(task, sourcePath, { tasks, history, sessionStore }) {
  if (task.continueFromTaskId === null) return;
  const isLiveTaskUnsettled = (other) => {
    if (!other || other.taskId === task.taskId) return false;
    if (LIVE.has(other.state)) return true;
    if (other.finishing === true || other.settling === true || other.settlementAttempt != null) return true;
    if (other.terminalPersistenceFailed === true) return true;
    if (other.cleanupError?.code === JOB_CODES.nativeNotStopped) return true;
    return other.native?.started === true && (other.native.settled !== true || other.cleanupSettled !== true);
  };
  const raiseConflict = (conflictingTaskId, message, { detectionSource, recoveryAction }) => {
    throw new JobError(NATIVE_RESUME_CODES.sessionActive, message, {
      conflictingTaskId,
      nativeStopped: false,
      recoveryAction,
      detectionSource,
    });
  };

  let historyRows = [];
  if (history !== null && typeof history.load === 'function') {
    try {
      const loaded = await history.load();
      historyRows = Array.isArray(loaded) ? loaded : [];
    } catch {
      throw new JobError(
        JOB_CODES.historyFailed,
        'durable task history is unreadable; refusing continuation until chain settlement can be verified',
        { continueFromTaskId: task.continueFromTaskId, recoveryAction: 'inspect-or-stop-original-dsh-session' },
      );
    }
  }

  const liveTasks = [...tasks.values()].filter((entry) => entry && entry.taskId !== task.taskId);
  const liveById = new Map(liveTasks.map((entry) => [entry.taskId, entry]));
  const combined = new Map();
  for (const row of historyRows) {
    if (row && typeof row === 'object' && typeof row.taskId === 'string' && row.taskId !== task.taskId) {
      combined.set(row.taskId, row);
    }
  }
  for (const live of liveTasks) combined.set(live.taskId, live);

  const sessionRecord = typeof sessionStore?.get === 'function'
    ? await sessionStore.get(task.continueFromTaskId).catch(() => null)
    : null;
  const chainIds = connectedContinuationChainIds([...combined.values()], task.continueFromTaskId, {
    connectionId: task.connectionId,
    sourcePath,
    sourcePathDigest: pathDigest(sourcePath),
    sessionId: sessionRecord?.sessionId ?? null,
  });

  for (const memberId of chainIds) {
    if (memberId === task.taskId) continue;
    const live = liveById.get(memberId);
    if (live && isLiveTaskUnsettled(live)) {
      const isDirectParent = live.taskId === task.continueFromTaskId;
      raiseConflict(
        live.taskId,
        isDirectParent
          ? 'the original task has not confirmed native execution stop yet; wait or stop it before continuing'
          : `another round (${live.taskId}) in this continuation chain is still active or stop-unconfirmed; wait or stop it before continuing`,
        {
          detectionSource: isDirectParent ? 'engine-unsettled-parent' : 'engine-unsettled-chain-member',
          recoveryAction: 'wait-or-stop-original-task',
        },
      );
    }
  }

  for (const row of historyRows) {
    if (!row || typeof row !== 'object' || row.taskId === task.taskId || !chainIds.has(row.taskId)) continue;
    const liveTwin = liveById.get(row.taskId);
    if (liveTwin && !isLiveTaskUnsettled(liveTwin)) continue;
    if (classifyHistoricalStopProof(row) === 'unconfirmed') {
      const isDirectParent = row.taskId === task.continueFromTaskId;
      raiseConflict(
        row.taskId,
        isDirectParent
          ? 'the original task has an unconfirmed stop record; inspect and settle the original DSH session before continuing'
          : `another round (${row.taskId}) in this continuation chain has an unconfirmed stop record; settle it before continuing`,
        {
          detectionSource: isDirectParent ? 'history-stop-unconfirmed' : 'history-chain-stop-unconfirmed',
          recoveryAction: 'inspect-or-stop-original-dsh-session',
        },
      );
    }
  }
}

async function workerRoute(settings, ensureRoutes) {
  if (!ensureRoutes) {
    throw new JobError(JOB_CODES.providerRegistry, 'a DSH provider resolver is required');
  }
  let routes;
  try {
    routes = await ensureRoutes(settings);
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError(JOB_CODES.routingRefused, 'the provider routes could not be ensured', {
      cause: error?.code ?? null,
      detail: diagnostic(error?.message ?? error, 200),
    });
  }
  const { providerId } = settings.worker;
  const id = routes.get(providerId);
  if (!id) {
    throw new JobError(JOB_CODES.routingRefused, `provider ${providerId} was not registered with the harness`, {
      role: 'worker', providerId, registered: [...routes.keys()].slice(0, 32),
    });
  }
  return id;
}

async function durableParent(task, parentTaskId, caller, { history, guardPreflight }) {
  if (history === null || history === undefined || typeof history.load !== 'function') return null;
  let rows;
  try {
    rows = await guardPreflight(task, 'continuation-history', () => history.load());
  } catch (error) {
    if (error instanceof JobError) throw error;
    return null;
  }
  const row = Array.isArray(rows)
    ? rows.find((entry) => entry !== null && typeof entry === 'object' && entry.taskId === parentTaskId) ?? null
    : null;
  if (row === null || (row.truncation !== undefined && row.truncation !== null)) return null;
  if (typeof row.connectionId !== 'string' || row.connectionId === '' || row.connectionId !== caller) return null;
  return row;
}

async function readContinuationIdentity(task, { sessionStore, guardPreflight }) {
  if (sessionStore === null || typeof sessionStore.get !== 'function') {
    throw continuationRefusal('this deployment keeps no task-to-conversation identity, so the named task cannot be continued', {
      continueFromTaskId: task.continueFromTaskId,
      session: SESSION_CODES.continuationUnavailable,
      reason: 'no session identity store',
    });
  }
  try {
    return await guardPreflight(task, 'continuation-identity', () => sessionStore.get(task.continueFromTaskId));
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw continuationRefusal('the stored task-to-conversation identity could not be read, so the named task cannot be continued', {
      continueFromTaskId: task.continueFromTaskId,
      session: SESSION_CODES.continuationUnavailable,
      cause: typeof error?.code === 'string' ? error.code : null,
    });
  }
}

function admitContinuationFlow(task, row, sourcePath) {
  const parentId = task.continueFromTaskId;
  const refuse = (message, session, reason, extra = {}) => continuationRefusal(message, {
    continueFromTaskId: parentId, session, reason, ...extra,
  });
  const state = row.state;
  if (!TERMINAL.has(state)) {
    const message = state === TASK_STATES.pending || state === TASK_STATES.running
      ? 'the named task is still running, so its conversation cannot be continued yet'
      : 'the named task did not end, so its conversation cannot be continued';
    throw refuse(message, SESSION_CODES.continuationState,
      typeof state === 'string' ? state : 'no recorded end state');
  }
  const conversation = row.conversation;
  if (conversation === null || typeof conversation !== 'object'
    || !['new', 'continuation'].includes(conversation.kind)
    || typeof conversation.workspaceId !== 'string' || conversation.workspaceId.trim() === ''
    || typeof conversation.workspacePath !== 'string' || conversation.workspacePath.trim() === '') {
    throw refuse('the named task ended without driving a conversation, so there is nothing to continue',
      SESSION_CODES.continuationState, typeof state === 'string' ? state : 'no recorded end state');
  }
  for (const [field, digestField, session] of [
    ['sourcePath', 'sourcePathDigest', SESSION_CODES.continuationWorkspaceMismatch],
    ['executionWorkspacePath', 'executionPathDigest', SESSION_CODES.continuationUnavailable],
  ]) {
    const value = row[field];
    if (typeof value !== 'string' || value.trim() === ''
      || (recordedPathIsMasked(value) && !isPathDigest(row[digestField]))) {
      throw refuse('the named task has no reliably recorded path, so its conversation cannot be continued', session, `unusable recorded ${field}`);
    }
  }
  if (!recordedDirectoryIs({ path: row.sourcePath, digest: row.sourcePathDigest }, sourcePath)) {
    throw refuse('the named task belongs to another source repository, so its conversation was not continued',
      SESSION_CODES.continuationWorkspaceMismatch, 'different source repository');
  }
  if (!['isolated', 'shared', 'worktree'].includes(row.isolation)) {
    throw refuse('the named task has no recorded isolation, so its conversation cannot be continued',
      SESSION_CODES.continuationUnavailable, 'no recorded isolation');
  }

  const identity = task.continuationIdentity;
  if (identity === null || typeof identity !== 'object') {
    throw refuse('no conversation identity is recorded for the named task, so it cannot be continued',
      SESSION_CODES.continuationUnknown, 'unknown, pruned or started by another deployment');
  }
  if (typeof identity.sessionId !== 'string' || identity.sessionId.trim() === '') {
    throw refuse('the recorded conversation identity names no Session, so it cannot be continued',
      SESSION_CODES.continuationUnavailable, 'no recorded session');
  }
  if (typeof identity.executionPath !== 'string' || identity.executionPath.trim() === ''
    || (recordedPathIsMasked(identity.executionPath) && !isPathDigest(identity.executionPathDigest))) {
    throw refuse('the named task has no usable execution-path identity, so its conversation cannot be continued',
      SESSION_CODES.continuationUnavailable, 'unusable recorded execution path');
  }
  if (!recordedDirectoryIs({ path: identity.sourcePath, digest: identity.sourcePathDigest }, sourcePath)) {
    throw refuse('the named task belongs to another source repository, so its conversation was not continued',
      SESSION_CODES.continuationWorkspaceMismatch, 'identity source repository differs');
  }
  if (typeof identity.workspaceId !== 'string' || identity.workspaceId.trim() === ''
    || identity.workspaceId !== conversation.workspaceId) {
    throw refuse('the recorded conversation identity does not match the named task',
      SESSION_CODES.continuationUnavailable, 'identity workspace differs');
  }
  if (!recordedDirectoryIs({ path: conversation.workspacePath, digest: row.executionPathDigest }, identity.executionPath)) {
    throw refuse('the recorded conversation path does not match its execution directory',
      SESSION_CODES.continuationUnavailable, 'conversation workspace path differs');
  }
  if (!sameRecordedDirectory(
    { path: identity.executionPath, digest: identity.executionPathDigest },
    { path: row.executionWorkspacePath, digest: row.executionPathDigest },
  )) {
    throw refuse('the recorded conversation identity does not match the named task',
      SESSION_CODES.continuationUnavailable, 'identity execution path differs');
  }
  if (!['isolated', 'shared', 'worktree'].includes(identity.isolation) || identity.isolation !== row.isolation) {
    throw refuse('the recorded conversation identity does not match the named task',
      SESSION_CODES.continuationUnavailable, 'identity isolation differs');
  }
}

function parentContinuationRow(source, isLive) {
  const worker = source.effective?.worker;
  const authRevCandidates = [source.trustedAuthRevision, worker?.trustedAuthRevision, source.permission?.trustedAuthRevision];
  return {
    execution: source.execution,
    runId: source.runId,
    managedRun: source.managedRun,
    candidate: source.diff?.candidate?.digest,
    state: source.state ?? null,
    sourcePath: source.sourcePath ?? null,
    executionWorkspacePath: isLive ? source.executionPath : (source.executionWorkspacePath ?? null),
    sourcePathDigest: isLive ? pathDigest(source.sourcePath) : (source.sourcePathDigest ?? null),
    executionPathDigest: isLive ? pathDigest(source.executionPath) : (source.executionPathDigest ?? null),
    isolation: (isLive ? worker?.isolation : source.isolation) ?? null,
    sandboxMode: (isLive ? worker?.sandboxMode : source.permission?.standingSandboxMode) ?? null,
    reviewPolicy: source.reviewPolicy ?? worker?.reviewPolicy ?? source.permission?.reviewPolicy ?? null,
    trustedAuthRevision: authRevCandidates.find(Number.isSafeInteger) ?? null,
    placement: source.placement ?? null,
    conversation: source.execution?.conversation ?? null,
    planNodeId: source.planNodeId ?? null,
    parentNodeId: source.parentNodeId ?? null,
  };
}

async function assertContinuationFlow(task, sourcePath, ops) {
  const parentId = task.continueFromTaskId;
  const caller = typeof task.connectionId === 'string' && task.connectionId !== '' ? task.connectionId : null;
  if (caller === null) throw absentContinuation(parentId);

  const parent = ops.tasks.get(parentId) ?? null;
  let source = parent;
  if (parent !== null) {
    if (parent.connectionId !== caller) throw absentContinuation(parentId);
  } else {
    source = await durableParent(task, parentId, caller, ops);
    if (source === null) throw absentContinuation(parentId);
  }
  const row = parentContinuationRow(source, parent !== null);
  const parentWorker = parent !== null
    ? (parent.route?.model && parent.effective?.worker?.providerId ? { ...parent.route, providerId: parent.effective.worker.providerId } : null)
    : source.route;

  if (row.state === TASK_STATES.awaitingHostVerification) {
    throw new JobError('JOB_HOST_VERIFICATION_REQUIRED', 'the upstream delivery is waiting for host verification');
  }

  task.continuationIdentity = await readContinuationIdentity(task, {
    sessionStore: ops.deps?.sessionStore ?? null,
    guardPreflight: ops.guardPreflight,
  });
  admitContinuationFlow(task, row, sourcePath);

  const parentPlanId = row.planNodeId ?? null;
  const parentTreeId = row.parentNodeId ?? null;
  if (task.planNodeId !== null && task.planNodeId !== parentPlanId) {
    throw new JobError(JOB_CODES.planContinuationConflict,
      'continueFromTaskId continues the same work item and cannot switch planNodeId; omit continueFromTaskId to start a separate subtask',
      { continueFromTaskId: parentId, requestedPlanNodeId: task.planNodeId, parentPlanNodeId: parentPlanId });
  }
  if (task.parentNodeId !== null && task.parentNodeId !== parentTreeId) {
    throw new JobError(JOB_CODES.planContinuationConflict,
      'continueFromTaskId continues the same work item and cannot switch parentNodeId; omit continueFromTaskId to start a separate child subtask',
      { continueFromTaskId: parentId, requestedParentNodeId: task.parentNodeId, parentParentNodeId: parentTreeId });
  }
  task.planNodeId = parentPlanId;
  task.parentNodeId = parentTreeId;

  if (await ops.isRetiredStage({ ...row, connectionId: caller, taskId: parentId })) {
    throw continuationRefusal('managed runs are read-only in this version', { parentId });
  }
  task.continuationParent = parent;
  task.continuationParentPlacement = row.placement ?? null;
  task.continuationSandboxMode = row.sandboxMode;
  task.continuationParentReviewPolicy = row.reviewPolicy ?? null;
  task.continuationParentAuthRevision = Number.isSafeInteger(row.trustedAuthRevision) ? row.trustedAuthRevision : null;
  task.continuationRecord = task.continuationIdentity;
  task.continuationParentUsage = source.execution?.usage ?? null;
  task.continuationWorker = parentWorker?.providerId && parentWorker?.model ? parentWorker : null;
  task.continuationTeam = teamFactsOf(source.agentTeams, source.agentTeamsOrigin, parent !== null ? parent.execution?.team : source.team);
}

export function assertAdmissibleFlow(tasks, parentTaskId, facts = {}) {
  const parent = tasks.get(parentTaskId);
  if (parent === undefined) return undefined;
  const refuse = (msg, session, extra = {}) => continuationRefusal(msg, { continueFromTaskId: parentTaskId, session, ...extra });
  if (facts.selfTaskId !== undefined && parent.taskId === facts.selfTaskId) {
    throw refuse('a task cannot continue its own conversation', SESSION_CODES.continuationState);
  }
  const owner = typeof parent.connectionId === 'string' && parent.connectionId !== '' ? parent.connectionId : null;
  const caller = typeof facts.connectionId === 'string' && facts.connectionId !== '' ? facts.connectionId : null;
  if (owner === null || caller === null || owner !== caller) throw absentContinuation(parentTaskId);
  if (!TERMINAL.has(parent.state)) {
    throw refuse('the named task is still running, so its conversation cannot be continued yet', SESSION_CODES.continuationState, {
      state: typeof parent.state === 'string' ? parent.state : 'no recorded end state',
    });
  }
  const conversation = parent.execution?.conversation ?? null;
  if (conversation === null || typeof conversation !== 'object') {
    throw refuse('the named task ended without driving a conversation, so there is nothing to continue', SESSION_CODES.continuationState, {
      state: parent.state,
    });
  }
  if (typeof parent.sourcePath !== 'string' || parent.sourcePath === ''
    || typeof facts.sourcePath !== 'string' || facts.sourcePath === ''
    || !sameSessionPath(parent.sourcePath, facts.sourcePath)) {
    throw refuse('the named task belongs to another source repository, so its conversation was not continued',
      SESSION_CODES.continuationWorkspaceMismatch, { reason: 'different source repository' });
  }
  const recordedExecution = parent.executionPath;
  const execution = facts.executionPath;
  if (recordedExecution !== undefined && recordedExecution !== null) {
    if (typeof recordedExecution !== 'string' || recordedExecution.trim() === ''
      || typeof execution !== 'string' || execution.trim() === ''
      || recordedPathIsMasked(recordedExecution) || recordedPathIsMasked(execution)) {
      throw refuse('the named task has no reliably recorded execution path, so its conversation cannot be continued',
        SESSION_CODES.continuationUnavailable, { reason: 'unusable recorded execution path' });
    }
    if (!sameSessionPath(recordedExecution, execution)) {
      throw refuse('the named task ran in another execution directory, so its conversation was not continued',
        SESSION_CODES.continuationPathMismatch, { reason: 'different execution directory' });
    }
  }
  return parent;
}

async function resolveEffectiveTaskPolicy(task, request, settings, sourcePath, ops) {
  const overrides = sanitizeOverrides(request?.overrides);
  let teamChoiceOrigin = typeof overrides.agentTeams === 'boolean' ? 'request' : null;
  let teamChoiceFromDefault = false;
  if (task.continuationRecord !== null) {
    const parentIsolation = task.continuationRecord.isolation;
    if (parentIsolation === 'worktree') {
      throw continuationRefusal('the named task ran in a legacy worktree and cannot be continued', {
        continueFromTaskId: task.continueFromTaskId,
        parentIsolation,
        session: SESSION_CODES.continuationUnavailable,
      });
    }
    if (task.continuationWorker) {
      const { providerId, model, reasoningEffort } = task.continuationWorker;
      if (overrides.providerId && overrides.providerId !== providerId || overrides.model && overrides.model !== model) {
        throw continuationRefusal('a managed follow-up must keep its parent provider and model', {
          continueFromTaskId: task.continueFromTaskId, session: SESSION_CODES.continuationUnavailable,
        });
      }
      overrides.providerId = providerId;
      overrides.model = model;
      overrides.reasoningEffort = reasoningEffort ?? null;
    }
    const inheritedTeam = task.continuationTeam ?? teamFactsOf(task.continuationRecord.agentTeams, null, null);
    if (overrides.agentTeams === undefined && inheritedTeam.inheritable === true) {
      overrides.agentTeams = inheritedTeam.value;
      teamChoiceOrigin = 'continuation';
    }
  }
  if (typeof overrides.agentTeams !== 'boolean' && task.continuationRecord === null) {
    overrides.agentTeams = operatorTeamDefault(settings);
    teamChoiceOrigin = 'settings-default';
    teamChoiceFromDefault = true;
  }
  let effective;
  try {
    const { agentTeams: teamChoice, ...settingsOverrides } = overrides;
    effective = resolveEffectiveConfig(settings, {
      projectPath: sourcePath, overrides: settingsOverrides, continuationWorker: task.continuationWorker,
    });
    task.agentTeams = typeof teamChoice === 'boolean' ? teamChoice : null;
    task.agentTeamsOrigin = task.agentTeams === null ? null : teamChoiceOrigin;
    task.agentTeamsFromDefault = task.agentTeams !== null && teamChoiceFromDefault === true;
  } catch (error) {
    throw new JobError(JOB_CODES.routingRefused, error?.message ?? 'the effective configuration was refused', {
      cause: error?.code ?? null,
      details: redactDeep(error?.details ?? null),
    });
  }
  const restricted = (task.continueFromTaskId !== null && task.continuationSandboxMode !== FULL_WORKER_SANDBOX_MODE);
  const sandboxMode = restricted ? WORKSPACE_WRITE_SANDBOX_MODE : effective.worker.sandboxMode;
  const parentIsolation = task.continuationRecord?.isolation;
  if (parentIsolation === 'shared' && effective.worker.isolation !== 'shared') {
    throw continuationRefusal('This session edits the source checkout directly. Select shared explicitly to resume it, or submit a new isolated task.', {
      parentIsolation, sourcePath: task.sourcePath, session: SESSION_CODES.continuationUnavailable,
    });
  }
  const resolvedIsolation = parentIsolation === 'isolated' ? 'isolated' : effective.worker.isolation;
  if (sandboxMode !== effective.worker.sandboxMode || resolvedIsolation !== effective.worker.isolation) {
    effective = Object.freeze({
      ...effective,
      worker: Object.freeze({ ...effective.worker, sandboxMode, isolation: resolvedIsolation }),
    });
  }
  const isContinuation = task.continueFromTaskId !== null;
  const parentLive = isContinuation ? ops.tasks.get(task.continueFromTaskId) : null;
  const historyPolicy = parentLive?.effective?.worker?.reviewPolicy ?? task.continuationParentReviewPolicy ?? null;
  const sessionPolicy = task.continuationRecord?.reviewPolicy ?? null;
  const historyAuthRev = Number.isSafeInteger(parentLive?.effective?.worker?.trustedAuthRevision)
    ? parentLive.effective.worker.trustedAuthRevision
    : (Number.isSafeInteger(task.continuationParentAuthRevision) ? task.continuationParentAuthRevision : null);
  const sessionAuthRev = Number.isSafeInteger(task.continuationRecord?.trustedAuthRevision)
    ? task.continuationRecord.trustedAuthRevision : null;
  const continuationPolicyConflict = isContinuation && (
    (historyPolicy !== null && sessionPolicy !== null && historyPolicy !== sessionPolicy)
    || (historyAuthRev !== null && sessionAuthRev !== null && historyAuthRev !== sessionAuthRev)
  );
  let projectGrant = null;
  if (effective.worker.isolation === 'shared' && sandboxMode === FULL_WORKER_SANDBOX_MODE && ops.runtimePolicy !== null) {
    projectGrant = await ops.guardPreflight(task, 'runtime-policy', () =>
      ops.runtimePolicy.inspectProjectGrant(sourcePath, { runGit: ops.deps.runGit }));
    ops.assertLive(task, 'runtime-policy');
  }
  const policyDecision = resolveTaskReviewPolicy({
    isolation: effective.worker.isolation,
    sandboxMode,
    projectGrant,
    isContinuation,
    continuationPolicyConflict,
    continuationReviewPolicy: historyPolicy ?? sessionPolicy ?? null,
    continuationAuthRevision: historyAuthRev ?? sessionAuthRev ?? null,
    trustedFullAccessAllowed: isTrustedFullAccessGateOpen(ops.deps),
  });
  if (!policyDecision.ok) {
    throw new JobError(policyDecision.code, policyDecision.message, { ...policyDecision.details, sourcePath });
  }
  return Object.freeze({
    ...effective,
    worker: Object.freeze({
      ...effective.worker,
      reviewPolicy: policyDecision.reviewPolicy,
      ...(policyDecision.authRevision !== null ? { trustedAuthRevision: policyDecision.authRevision } : {}),
    }),
  });
}

async function prepareSharedPlacementFlow(task, request, ops) {
  task.phase = 'source-lock';
  const sharedPlacement = ops.placementFor('shared');
  const suppliedSharedConfirm = typeof request.sharedChangeConfirmation === 'string'
    ? request.sharedChangeConfirmation.trim() : null;
  let prepared;
  try {
    prepared = await ops.guardPreflight(task, 'baseline', () => sharedPlacement.prepare(task, {
      acquireLease: () => { ops.acquireSourceLock(task); return null; },
      assertLive: (phase) => ops.assertLive(task, phase),
      assertSessionIdle: (path) => ops.assertNoConflictingWorkspaceSession(path, {
        selfTaskId: task.taskId,
        targetContinuationSessionId: task.continuationRecord?.sessionId ?? null,
        targetContinuationTaskId: task.continueFromTaskId,
      }),
      autoPreflight: request.autoPreflight === true,
      sharedChangeConfirmation: suppliedSharedConfirm,
      isContinuation: task.continueFromTaskId !== null,
    }));
  } catch (error) {
    if (error instanceof JobError) throw error;
    if (error?.code === 'JOB_AUTO_PREFLIGHT_BLOCKED'
      || error?.code === PREFLIGHT_REASONS.dirtyRepository
      || error?.code === JOB_CODES.sharedChangeConfirmationStale) {
      throw new JobError(error.code, error.message, redactDeep(error.details ?? {}));
    }
    if (error?.code === AUDIT_CODES.notRepositoryRoot) {
      throw new JobError(JOB_CODES.workspaceRequired, error.message, redactDeep(error.details));
    }
    throw new JobError(JOB_CODES.auditUnavailable, error?.message ?? 'the workspace could not be audited', {
      cause: error?.code ?? null,
    });
  }
  ops.assertLive(task, 'baseline');
  task.baseline = prepared.baseline;
  task.placement = prepared.facts;
  if (task.verificationPlan !== null) {
    const policy = await ops.guardPreflight(task, 'verification-policy', () =>
      validateVerificationPlanPolicy(task.verificationPlan, { workspacePath: task.executionPath }));
    if (!policy.ok) throw new JobError('JOB_VERIFICATION_POLICY_REJECTED', policy.reason, redactDeep(policy));
  }
  if (ops.executionControl !== null || task.verificationPlan !== null) {
    task.baselineContent = await ops.guardPreflight(task, 'content-snapshot', () => ops.captureCandidate(task));
    if (task.baseline && task.baselineContent?.digest) task.baseline.contentDigest = task.baselineContent.digest;
  }
}

async function admitIsolatedWorkspaceFlow(task, ops) {
  const placement = ops.placementFor('isolated');
  const sourcePath = task.sourcePath;
  const signal = task.controller.signal;

  task.phase = 'baseline';
  let repoFacts;
  try {
    repoFacts = await ops.guardPreflight(task, 'baseline', () => probeRepository(ops.deps.runGit, sourcePath));
  } catch (error) {
    throw new JobError(JOB_CODES.auditUnavailable, error?.message ?? 'the workspace could not be audited', {
      cause: error?.code ?? null,
    });
  }
  if (!repoFacts?.git) throw new JobError(JOB_CODES.auditUnavailable, 'git is not executable in this environment', { cause: AUDIT_CODES.gitUnavailable });
  if (!repoFacts.repository) throw new JobError(JOB_CODES.auditUnavailable, 'the workspace is not a git repository', { cause: AUDIT_CODES.notRepository });
  if (!repoFacts.workTreeRoot) throw new JobError(JOB_CODES.workspaceRequired, 'the workspace must be the root of its git checkout', { topLevel: repoFacts.topLevel ?? null });
  if (!repoFacts.hasCommits) throw new JobError('PREFLIGHT_NO_COMMITS', 'the repository has no commit yet', { cause: AUDIT_CODES.noCommits, reason: 'PREFLIGHT_NO_COMMITS' });
  ops.assertLive(task, 'baseline');

  const mapPlacementError = (error) => {
    if (error instanceof JobError) return error;
    if (error instanceof WorkspaceError && error.code === LOCK_CODES.busy) {
      return new JobError(JOB_CODES.busy, error.message, { purpose: 'slot', ...redactDeep(error.details ?? {}) });
    }
    if (error instanceof PlacementError) return new JobError(error.code, error.message, redactDeep(error.details ?? {}));
    return error;
  };

  task.phase = 'placement';
  let prepared;
  try {
    if (task.continueFromTaskId !== null && task.continuationRecord?.isolation === 'isolated') {
      const parentPlacement = task.continuationParentPlacement ?? null;
      prepared = await ops.guardPreflight(task, 'placement', async () => {
        const conflictInfo = await placement.resolveConflictBase(task.continueFromTaskId, parentPlacement, {
          sourcePath,
          slotPath: task.continuationRecord?.executionPath ?? parentPlacement?.slotPath,
          signal,
        });
        return await placement.resume(task, parentPlacement, {
          signal,
          leaseOwner: task.taskId,
          conflictBase: conflictInfo.conflictBase,
          conflictingPaths: conflictInfo.conflictingPaths,
        });
      });
    } else {
      prepared = await ops.guardPreflight(task, 'placement', () => placement.prepare(task, {
        signal,
        onEnvSetupStart: () => { task.phase = 'isolation-env-setup'; },
      }));
    }
  } catch (error) {
    throw mapPlacementError(error);
  }
  task.executionPath = prepared.executionPath;
  task.placement = prepared.facts;
  task.slotLeaseOwner = task.taskId;
  ops.assertLive(task, 'placement');

  task.phase = 'source-lock';
  try {
    const slotLease = ops.locks.acquire(task.executionPath, { taskId: task.taskId, explicitRelease: true });
    task.leases.push({ path: task.executionPath, nonce: slotLease.nonce });
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === LOCK_CODES.busy) {
      throw new JobError(JOB_CODES.busy, error.message, { purpose: 'slot', ...redactDeep(error.details ?? {}) });
    }
    throw error;
  }

  task.baseline = {
    head: task.placement.base,
    dirtyBaseline: task.placement.base !== task.placement.sourceHead,
    preexistingChanges: 0,
    preexistingPaths: [],
    statusTruncated: false,
    statusFormat: 'porcelain-v1-z',
    capturedAt: Date.now(),
  };

  if (task.verificationPlan !== null) {
    const policy = await ops.guardPreflight(task, 'verification-policy', () =>
      validateVerificationPlanPolicy(task.verificationPlan, { workspacePath: task.executionPath }));
    if (!policy.ok) throw new JobError('JOB_VERIFICATION_POLICY_REJECTED', policy.reason, redactDeep(policy));
    if (task.placement && typeof task.placement === 'object') {
      task.placement.verificationPlan = structuredClone(task.verificationPlan);
      task.placement.registeredPlanDigest = executionIdentity(task.verificationPlan);
    }
  }
  if (ops.executionControl !== null || task.verificationPlan !== null) {
    task.baselineContent = await ops.guardPreflight(task, 'content-snapshot', () => ops.captureCandidate(task));
    if (task.baseline && task.baselineContent?.digest) task.baseline.contentDigest = task.baselineContent.digest;
  }
}

/**
 * Full admission pipeline for one pending task (narrow explicit ops, zero JobEngine reference).
 */
export async function admitTaskFlow(task, request, ops) {
  task.phase = 'workspace';
  const sourcePath = await ops.guardPreflight(task, 'workspace', () => resolveWorkspacePath(request?.workspacePath))
    .catch((error) => {
      if (error instanceof WorkspaceError) {
        throw new JobError(JOB_CODES.workspaceRequired, error.message, redactDeep(error.details ?? {}));
      }
      throw error;
    });
  task.sourcePath = sourcePath;
  task.executionPath = sourcePath;
  ops.assertLive(task, 'workspace');

  task.phase = 'authorization';
  ops.assertLive(task, 'authorization');

  if (task.continueFromTaskId !== null) {
    task.phase = 'continuation';
    await assertContinuationFlow(task, sourcePath, ops);
    ops.assertLive(task, 'continuation');
  }
  await assertNoUnsettledSiblingTaskFlow(task, sourcePath, {
    tasks: ops.tasks,
    history: ops.history,
    sessionStore: ops.deps?.sessionStore ?? null,
  });
  ops.assertLive(task, 'sibling-stop-check');

  task.phase = 'settings';
  const settings = await ops.guardPreflight(task, 'settings', () => ops.settings.read());
  ops.assertLive(task, 'settings');
  if (!Array.isArray(settings?.providers) || settings.providers.length === 0) {
    throw new JobError(JOB_CODES.noProviders, 'no provider profile is configured', {});
  }

  task.phase = 'effective';
  const effective = await resolveEffectiveTaskPolicy(task, request, settings, sourcePath, ops);
  if (typeof request?.redispatchFromTaskId === 'string' && request.redispatchFromTaskId.trim() !== '') {
    task.redispatchFromTaskId = request.redispatchFromTaskId.trim();
  }
  if (request?.expectedIsolation !== undefined && request.expectedIsolation !== effective.worker.isolation) {
    throw new JobError(
      JOB_CODES.isolationMismatch,
      `expected workspace isolation "${request.expectedIsolation}", but the effective policy for this repository is "${effective.worker.isolation}"`,
      {
        expectedIsolation: request.expectedIsolation,
        actualIsolation: effective.worker.isolation,
        sourcePath,
        recoveryAction: 'recheck-workspace-mode',
      },
    );
  }
  task.effective = effective;
  const executionSeconds = effective.worker.executionTimeoutSeconds;
  if (Number.isFinite(executionSeconds) && executionSeconds > 0) {
    task.deadlineAt = task.createdAt + executionSeconds * 1000;
    ops.armPreflightDeadline(task, task.deadlineAt - Date.now());
  } else {
    task.deadlineAt = null;
    ops.armPreflightDeadline(task, ops.preflightTimeoutMs);
  }
  ops.assertLive(task, 'effective');
  await ops.guardPreflight(task, 'native-resume-precheck', () =>
    ops.assertNoConflictingWorkspaceSession(sourcePath, {
      selfTaskId: task.taskId,
      targetContinuationSessionId: task.continuationRecord?.sessionId ?? null,
      targetContinuationTaskId: task.continueFromTaskId,
    }));
  ops.assertLive(task, 'native-resume-precheck');
  ops.reserveSlot(task, effective.worker.maxParallelism);

  task.phase = 'providers';
  const workerRouteId = await ops.guardPreflight(task, 'providers', () =>
    workerRoute({ ...settings, worker: effective.worker }, ops.deps.ensureRoutes));
  ops.assertLive(task, 'providers');
  await ops.guardPreflight(task, 'provider-block', () =>
    ops.assertProviderAvailable(effective.worker.providerId, effective.worker.model));

  if (!task.continueFromTaskId) {
    const expected = await checkoutConfirmation(sourcePath, task.connectionId);
    if (expected !== (request.checkoutConfirmation ?? null) || (expected && request.autoPreflight)) {
      throw new JobError('JOB_CHECKOUT_CONFIRMATION_REQUIRED',
        'Confirm this linked checkout via delegate_preflight and repeat with checkoutConfirmation.');
    }
  }
  if (effective.worker.isolation === 'isolated') {
    await admitIsolatedWorkspaceFlow(task, ops);
    await ops.guardPreflight(task, 'native-resume-locked', () =>
      ops.assertNoConflictingWorkspaceSession(task.executionPath, { selfTaskId: task.taskId }));
    ops.assertLive(task, 'native-resume-locked');
  } else {
    await prepareSharedPlacementFlow(task, request, ops);
  }

  const ensureAcl = ops.deps.ensureWorkspaceAcl;
  if (effective.worker.sandboxMode === WORKSPACE_WRITE_SANDBOX_MODE && typeof ensureAcl === 'function') {
    task.phase = 'workspace-acl';
    await ops.guardPreflight(task, 'workspace-acl', () =>
      Promise.resolve(ensureAcl(task.executionPath, { logger: ops.logger, signal: task.controller.signal }))
        .catch((error) => { if (task.controller.signal.aborted) throw error; return undefined; }));
    ops.assertLive(task, 'workspace-acl');
  }

  task.phase = 'worker-route';
  try {
    task.route = await ops.guardPreflight(task, 'worker-route', () => resolveRoute(ops.deps, {
      providerId: effective.worker.providerId,
      providerRoute: workerRouteId,
      model: effective.worker.model,
      reasoningEffort: effective.worker.reasoningEffort,
    }, { signal: task.controller.signal }));
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError(JOB_CODES.routingRefused, error?.message ?? 'the route could not be confirmed', {
      cause: error?.code ?? null, details: redactDeep(error?.details ?? null),
    });
  }
  ops.assertLive(task, 'worker-route');
  task.phase = 'admitted';
  ops.assertLive(task, 'admitted');
}

export async function reconcileIsolatedSlotsFlow(options = {}, {
  placementFor,
  history,
  settings,
  resolveIsolatedPaths,
  slotPool,
  clock,
  logger,
}) {
  const activeRunIds = options.activeRunIds instanceof Set ? options.activeRunIds : new Set();
  const repoDirs = new Set(Array.isArray(options.extraRepoDirs) ? options.extraRepoDirs.filter(Boolean) : []);
  let retainedHistory = null;
  const pendingVerificationByTaskId = new Map();
  const placement = placementFor('isolated');
  const cfg = await placement.resolveOptions(null).catch(() => ({}));

  const slotRoots = new Set();
  const primaryRoot = cfg.configuredSlotRoot ?? (cfg.dataDir ? fallbackSlotRoot(cfg.dataDir) : null);
  if (primaryRoot) slotRoots.add(resolve(primaryRoot));
  if (process.platform === 'win32' && !cfg.configuredSlotRoot && typeof settings?.read === 'function') {
    const snap = await settings.read().catch(() => null);
    if (snap?.projectOverrides && typeof snap.projectOverrides === 'object') {
      for (const projectPath of Object.keys(snap.projectOverrides)) {
        const driveRoot = windowsDriveSlotRoot(projectPath);
        if (driveRoot) slotRoots.add(resolve(driveRoot));
      }
    }
  }
  if (history && typeof history.load === 'function') {
    // A failed read cannot distinguish orphan leases from pending verification.
    const rows = await history.load();
    retainedHistory = Array.isArray(rows) ? rows : null;
    for (const row of retainedHistory ?? []) {
      if (row?.isolation !== 'isolated' && row?.placement?.mode !== 'isolated') continue;
      const resolved = await resolveIsolatedPaths(row).catch(() => ({ sourcePath: null, slotPath: null }));
      const sourcePath = resolved.sourcePath ?? row?.sourcePath;
      if (process.platform === 'win32' && !cfg.configuredSlotRoot && typeof sourcePath === 'string' && !recordedPathIsMasked(sourcePath)) {
        const driveRoot = windowsDriveSlotRoot(sourcePath);
        if (driveRoot) slotRoots.add(resolve(driveRoot));
      }
      const repoDir = await locateRepoDir({
        storePath: row?.placement?.storePath,
        slotPath: resolved.slotPath ?? row?.placement?.slotPath,
        sourcePath,
        repoKey: row?.placement?.repoKey,
        dataDir: cfg.dataDir,
        configuredSlotRoot: cfg.configuredSlotRoot,
      }).catch(() => null);
      if (repoDir) repoDirs.add(repoDir);
      if (row.state === TASK_STATES.awaitingHostVerification && typeof row.taskId === 'string') {
        pendingVerificationByTaskId.set(row.taskId, row);
      }
    }
  }
  for (const root of slotRoots) {
    for (const item of await readSlotRoot(root, { withFileTypes: true }).catch(() => [])) {
      if (item.isDirectory() && !item.isSymbolicLink()) repoDirs.add(resolve(root, item.name));
    }
  }

  let retained = 0;
  let released = 0;
  let broken = 0;
  for (const repoDir of repoDirs) {
    if (!await managedStoreMetadata(repoDir)) continue;
    const res = await slotPool.reconcileRepoSlots(repoDir, {
      activeRunIds, pendingVerificationByTaskId,
    }).catch(() => ({ retained: [], released: [], broken: [] }));
    retained += res.retained.length;
    released += res.released.length;
    broken += res.broken.length;
    if (retainedHistory) {
      await collectExpiredCandidates(slotPool, repoDir, retainedHistory, clock())
        .catch((cause) => logger?.warn?.('isolated Store GC deferred', cause?.code));
    }
  }
  return { repoCount: repoDirs.size, retained, released, broken };
}
