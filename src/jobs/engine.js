// Job engine: the single authoritative state-machine coordinator that turns
// requests into delegated model work, manages slot/lease lifecycle, serializes
// durable terminal settlement and host reviews, and delegates cohesive sub-flows
// to `admission-flow.js`, `execution-flow.js`, `review-service.js` and
// `lifecycle-facts.js`.

import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import {
  defaultSettings,
  LIMITS,
  MONITORING_DEFAULTS,
} from '../config/defaults.js';
import { redactDeep, redactText } from '../config/redact.js';
import { RuntimePolicyStore } from '../config/runtime-policy.js';
import { resolveEffectiveConfig } from '../config/settings.js';
import { diagnostic } from '../runtime/agent-runner.js';
import { evaluateNativeQuiescenceProof, inspectWorkspaceNativeActivity } from '../runtime/native-resume-guard.js';
import { deferProviderProbe, isProviderBlocked } from '../runtime/provider-failure.js';
import { QuestionError, QUESTION_CODES } from '../runtime/questions.js';
import { REVIEW_POLICIES } from '../runtime/sandbox.js';
import { rememberSession, sessionPathKey } from '../runtime/session-placement.js';
import { normalizeVerificationPlan, verificationEnvironmentFor } from '../runtime/verification.js';
import { captureContentSnapshot } from '../workspace/audit.js';
import { LOCK_CODES, WorkspaceError } from '../workspace/locks.js';
import { SlotPool, createPlacement } from '../workspace/placement/index.js';
import { TaskScopeError, normalizeTaskScope } from '../workspace/task-scope.js';
import { TaskMonitor } from './activity.js';
import {
  admitTaskFlow,
  assertAdmissibleFlow,
  reconcileIsolatedSlotsFlow,
} from './admission-flow.js';
import {
  continuationIdentityOf,
  recordedPathIsMasked,
} from './continuation-identity.js';
import {
  DECISION_CODES,
  DecisionStore,
  DecisionStoreError,
} from './decision-store.js';
import {
  REQUEST_RETENTION_MS,
  VERIFIED_OWNER,
  executionIdentity,
  validExecutionId,
} from './execution-control.js';
import {
  activityViewOf,
  createQuestionBridgeFlow,
  decideQuestionDurableFlow,
  executeTaskFlow,
  markTerminalState,
  observeTaskFlow,
  observationSummaryFlow,
  releaseMonitor,
  releaseQuestionBridge,
  resolveDecisionFlow,
  stopForLocalBlock,
} from './execution-flow.js';
import {
  HOST_REVIEW_STATES,
  JOB_CODES,
  JobError,
  LIVE,
  OBSERVE_TASK_REASONS,
  REVIEW_OUTCOME_TIMEOUT,
  REVIEW_PERSISTENCE_STATES,
  TASK_STATES,
  TERMINAL,
  admissionError,
  assertSealedBinding,
  attachContinuationProof,
  boundedHistorySave,
  classifyHistoricalStopProof,
  errorOf,
  historyEvidenceOf,
  inspectHistoricalSlotSettlement,
  isHistoryRowStopUnconfirmed,
  lifecycleStopFields,
  permissionViewOf,
  preflightAbortError,
  projectHistoricalLifecycleFacts,
  projectTaskLifecycleFacts,
  raceOutcome,
  recoveryGuidanceOf,
  resolveHistoricalSessionEvidence,
  reviewPersistenceView,
  sanitizeOverrides,
  teamOriginOf,
} from './lifecycle-facts.js';
import {
  createReviewService,
  recordHistoricalReviewFlow,
  recordHostReviewFlow,
  resolveHistoricalSlotLeaseOwner,
  reverifyDeliveryFlow,
  verifyDeliveryFlow,
  verifyPendingDeliveryFlow,
} from './review-service.js';
import { TASK_DESCRIPTION_FIELDS, canonicalTaskDescription } from './task-descriptions.js';
import { taskTitle } from './title.js';
import { deriveVerificationConclusion } from './verification-observation.js';

export {
  HOST_REVIEW_STATES,
  JOB_CODES,
  JobError,
  OBSERVE_TASK_REASONS,
  REVIEW_PERSISTENCE_STATES,
  TASK_STATES,
  defaultSettings,
  sanitizeOverrides,
};

const DEFAULT_PREFLIGHT_TIMEOUT_MS = 30 * 60 * 1000;
const NATIVE_SETTLE_TIMEOUT_MS = 4000;
const SETTLE_TIMEOUT_MS = 7000;
const HISTORY_WRITE_TIMEOUT_MS = 5000;
const MAX_RETAINED_TASKS = 256;
const OBSERVE_SLICE_MS = 1000;
const PHASE_EXECUTE = 'execute';
const PHASE_BEFORE_CREATE = 'before-create';
const EXECUTION_EVIDENCE_EVENTS = Object.freeze(new Set(['turn/start', 'step/start', 'tool/call', 'tool/result']));

function legacyRunTaskIdSet(run) {
  return new Set([
    ...(typeof run?.taskId === 'string' ? [run.taskId] : []),
    ...(Array.isArray(run?.completed) ? run.completed.map((e) => e?.taskId).filter(Boolean) : []),
    ...(Array.isArray(run?.previousTasks) ? run.previousTasks.filter(Boolean) : []),
  ]);
}

export class JobEngine {
  constructor(deps) {
    this.deps = deps;
    this.settings = deps.settings;
    this.locks = deps.locks;
    this.slotPool = deps?.slotPool instanceof SlotPool ? deps.slotPool : new SlotPool();
    this.slotPool.locks = this.locks;
    this.slotPool.assertNativeIdle = (path, ownerId) => this.assertNoConflictingWorkspaceSession(path, ownerId ? { selfTaskId: ownerId } : {});
    this.history = deps?.history ?? null;
    this.decisions = deps?.decisions ?? (
      typeof deps?.dataDir === 'string' && deps.dataDir.trim() !== ''
        ? new DecisionStore(deps.dataDir, { now: () => this.clock(), logger: deps?.logger })
        : null
    );
    this.runtimePolicy = deps?.runtimePolicy ?? (
      typeof deps?.dataDir === 'string' && deps.dataDir.trim() !== ''
        ? new RuntimePolicyStore(deps.dataDir, { runGit: deps.runGit, now: () => this.clock() })
        : null
    );
    this.revokedFullAccessPaths = new Set();
    this.executionControl = deps?.executionControl ?? null;
    this.submissions = new Map();
    this.pausedRuns = new Map();
    this.providerBlocks = new Map();
    this.providerProbes = new Map();
    this.runPauseOperations = new Map();
    this.plans = deps?.plans ?? null;
    this.tasks = new Map();
    this.reconcilingStops = new Map();
    this.cleanupIds = new Set();
    this.hostVerificationExecutions = new Map();
    this.aborted = false;
    this.sequence = 0;
    this.delegationEnabled = deps?.delegationEnabled === true;
    const configuredPreflight = Number(deps?.preflightTimeoutMs);
    this.preflightTimeoutMs = Number.isFinite(configuredPreflight) && configuredPreflight > 0
      ? configuredPreflight
      : DEFAULT_PREFLIGHT_TIMEOUT_MS;
    this.clock = typeof deps?.now === 'function' ? deps.now : Date.now;
    this.observationWait = typeof deps?.wait === 'function' ? deps.wait : undefined;
    const timers = deps?.timers;
    this.timerSeam = timers !== null && typeof timers === 'object'
      && (typeof timers.setTimeout === 'function' || typeof timers.clearTimeout === 'function')
      ? {
        ...(typeof timers.setTimeout === 'function' ? { setTimeout: timers.setTimeout } : {}),
        ...(typeof timers.clearTimeout === 'function' ? { clearTimeout: timers.clearTimeout } : {}),
      }
      : undefined;
    const slice = Number(deps?.observeSliceMs);
    this.observeSliceMs = Number.isFinite(slice) && slice > 0 ? Math.trunc(slice) : OBSERVE_SLICE_MS;
    this.observers = new Set();
    this.reviewState = new Map();
  }

  posture() {
    if (this.aborted) return { authorized: false, reason: 'the plugin has been disposed' };
    return this.delegationEnabled === true
      ? { authorized: true, reason: null, mode: 'switch' }
      : { authorized: false, reason: 'delegation is disabled', mode: 'switch' };
  }

  setDelegationEnabled(enabled) {
    const next = enabled === true;
    const changed = this.delegationEnabled !== next;
    this.delegationEnabled = next;
    if (changed && next === false) {
      for (const verification of this.hostVerificationExecutions.values()) verification.controller.abort();
      for (const task of this.tasks.values()) {
        if (!TERMINAL.has(task.state)) this.abortTask(task, 'delegation-disabled');
      }
    }
    return this.posture();
  }

  async start(request) {
    const requestId = request?.requestId;
    const runId = request?.runId;
    const owner = request?.[VERIFIED_OWNER] ?? 'local-mcp';
    if (runId !== undefined && !validExecutionId(runId)
      || requestId !== undefined && !validExecutionId(requestId)) {
      throw new JobError('JOB_REQUEST_ID_INVALID', 'requestId and runId must be bounded execution identifiers');
    }
    if ((requestId !== undefined || runId !== undefined) && !this.executionControl) {
      throw new JobError('JOB_EXECUTION_CONTROL_UNAVAILABLE', 'durable execution control is unavailable');
    }
    if (request?.expectedIsolation !== undefined
      && request.expectedIsolation !== 'shared' && request.expectedIsolation !== 'isolated') {
      throw new JobError(JOB_CODES.overrideInvalid, 'expectedIsolation must be "shared" or "isolated"', {
        field: 'expectedIsolation',
      });
    }
    if (request?.sharedChangeConfirmation !== undefined
      && (typeof request.sharedChangeConfirmation !== 'string'
        || request.sharedChangeConfirmation.trim() === ''
        || request.sharedChangeConfirmation.length > 128)) {
      throw new JobError(
        JOB_CODES.sharedChangeConfirmationInvalid,
        'sharedChangeConfirmation must be a non-empty confirmation token string',
        { field: 'sharedChangeConfirmation' },
      );
    }
    if (request?.planNodeId !== undefined && request.planNodeId !== null && request.planNodeId !== '') {
      throw new JobError(
        JOB_CODES.planRetired,
        'active planNodeId management is retired in TaskBridge 2.0; manage plans in the host and use continueFromTaskId for follow-ups',
        { field: 'planNodeId', retired: true },
      );
    }
    if (request?.parentNodeId !== undefined && request.parentNodeId !== null && request.parentNodeId !== '') {
      throw new JobError(
        JOB_CODES.planRetired,
        'active parentNodeId hierarchy is retired in TaskBridge 2.0; manage plans in the host and use continueFromTaskId for follow-ups',
        { field: 'parentNodeId', retired: true },
      );
    }
    let verificationPlan;
    try {
      verificationPlan = normalizeVerificationPlan(request?.verificationPlan);
    } catch (error) {
      throw new JobError('JOB_VERIFICATION_PLAN_INVALID', error.message);
    }
    request = { ...request, verificationPlan };
    if (requestId === undefined) return await this.#startTask(request);

    const workspace = typeof request.workspacePath === 'string'
      ? sessionPathKey(resolve(request.workspacePath.trim())) : null;
    // Keep the two legacy `null` slots so requests without plan fields retain
    // byte-for-byte fingerprint compatibility with stored records.
    const identity = executionIdentity(workspace, request.prompt?.trim?.(),
      request.title?.trim?.() || null, request.goalDescription?.trim?.() || null,
      sanitizeOverrides(request.overrides), request.continueFromTaskId?.trim?.() || null,
      null, null, 'switch', runId, request.autoPreflight === true, verificationPlan,
      ...(request.checkoutConfirmation === undefined ? [] : [request.checkoutConfirmation]),
      ...(request.expectedIsolation === undefined ? [] : ['expectedIsolation', request.expectedIsolation]),
      ...(request.sharedChangeConfirmation === undefined ? [] : ['sharedChangeConfirmation', request.sharedChangeConfirmation]));
    const key = executionIdentity(owner, requestId);
    const pending = this.submissions.get(key);
    if (pending !== undefined) {
      if (pending.identity !== identity) {
        throw new JobError('JOB_REQUEST_ID_CONFLICT', 'requestId was already used with different execution parameters');
      }
      return await pending.result;
    }
    const result = this.#startKeyedTask(key, identity, owner, request);
    this.submissions.set(key, { identity, result });
    try {
      return await result;
    } finally {
      this.submissions.delete(key);
    }
  }

  async #startKeyedTask(key, identity, owner, request) {
    const now = this.clock();
    const existing = await this.executionControl.read((state) => state.requests[key]);
    if (existing && existing.at + REQUEST_RETENTION_MS > now) {
      if (existing.identity !== identity) {
        throw new JobError('JOB_REQUEST_ID_CONFLICT', 'requestId was already used with different execution parameters');
      }
      if (existing.refusal) {
        throw new JobError(existing.refusal.code, existing.refusal.message, existing.refusal.details);
      }
      const live = this.tasks.get(existing.taskId);
      if (live !== undefined) return this.view(live);
      const stored = await this.storedTaskRow(existing.taskId, owner);
      if (stored !== null) return this.historyViewOf(stored);
      return {
        taskId: existing.taskId, state: 'interrupted', phase: 'submission-unconfirmed',
        ...(request.runId === undefined ? {} : { runId: request.runId }),
      };
    }

    const taskId = `task-${randomUUID()}`;
    let reserved = false;
    return await this.#startTask(request, taskId, async () => {
      await this.executionControl.update((state) => {
        state.requests[key] = { identity, owner, taskId, at: now };
      }, now);
      reserved = true;
    }, key).catch(async (error) => {
      if (reserved) {
        const refusal = admissionError(error);
        await this.executionControl.update((state) => {
          if (state.requests[key]?.taskId === taskId) {
            state.requests[key].refusal = {
              code: refusal.code, message: refusal.message, details: redactDeep(refusal.details ?? {}),
            };
          }
        }, this.clock());
      }
      throw error;
    });
  }

  async reconcileSubmission(owner, target, confirmation = undefined) {
    const lookupObj = target && typeof target === 'object' ? target : null;
    const rawTaskId = lookupObj ? lookupObj.taskId : target;
    const rawRequestId = lookupObj ? lookupObj.requestId : null;
    const taskIdArg = typeof rawTaskId === 'string' && rawTaskId.trim() !== '' ? rawTaskId.trim() : null;
    const requestIdArg = typeof rawRequestId === 'string' && rawRequestId.trim() !== '' ? rawRequestId.trim() : null;
    if (!this.executionControl || (taskIdArg === null && requestIdArg === null)) {
      throw new JobError('JOB_REQUEST_ID_INVALID', 'a TaskBridge taskId or requestId is required');
    }
    if (taskIdArg !== null && !validExecutionId(taskIdArg)) {
      throw new JobError('JOB_REQUEST_ID_INVALID', 'a valid TaskBridge taskId is required');
    }
    if (requestIdArg !== null && !validExecutionId(requestIdArg)) {
      throw new JobError('JOB_REQUEST_ID_INVALID', 'a valid TaskBridge requestId is required');
    }

    const now = this.clock();
    let matchedByRequestId = false;
    let key = null;
    let reservation = null;
    let expiredMatch = false;

    if (requestIdArg !== null) {
      const reqKey = executionIdentity(owner, requestIdArg);
      const entry = await this.executionControl.read((state) => state.requests[reqKey] ?? null);
      if (entry && entry.owner === owner) {
        if (entry.at + REQUEST_RETENTION_MS <= now) {
          expiredMatch = true;
        } else {
          key = reqKey;
          reservation = entry;
          matchedByRequestId = true;
        }
      }
    } else {
      const found = await this.executionControl.read((state) => {
        const byTask = Object.entries(state.requests).find(([, entry]) => entry.owner === owner && entry.taskId === taskIdArg);
        if (byTask) return { kind: 'task', entry: byTask };
        if (confirmation === undefined) {
          const reqKey = executionIdentity(owner, taskIdArg);
          const byReq = state.requests[reqKey];
          if (byReq && byReq.owner === owner) return { kind: 'request', entry: [reqKey, byReq] };
        }
        return null;
      });
      if (found) {
        const [foundKey, foundEntry] = found.entry;
        if (foundEntry.at + REQUEST_RETENTION_MS <= now) {
          expiredMatch = true;
        } else {
          key = foundKey;
          reservation = foundEntry;
          matchedByRequestId = found.kind === 'request';
        }
      }
    }

    if (expiredMatch) {
      throw new JobError(
        'JOB_REQUEST_ID_EXPIRED',
        'the stored submission reservation has expired past retention and cannot be reconciled automatically',
        { ...(requestIdArg ? { requestId: requestIdArg } : {}), ...(taskIdArg ? { taskId: taskIdArg } : {}), expired: true },
      );
    }
    if (!reservation) throw new JobError(JOB_CODES.taskNotFound, 'no such reserved task');

    const taskId = reservation.taskId;
    const live = this.tasks.get(taskId);
    let known = await this.storedTaskRow(taskId, owner);
    const session = await this.deps.sessionStore?.get(taskId);
    const phase = live?.phase ?? known?.phase ?? (reservation.refusal ? 'refused' : 'submission-unconfirmed');

    if (matchedByRequestId) {
      if (confirmation !== undefined) {
        throw new JobError(
          'JOB_SUBMISSION_RECONCILE_REFUSED',
          'reconciling by requestId is strictly read-only; pass the recovered taskId to confirm retirement',
          { taskId },
        );
      }
    } else if (confirmation !== undefined) {
      if (confirmation.nativeStopped !== true || typeof confirmation.note !== 'string' || !confirmation.note.trim()
        || (phase !== 'submission-unconfirmed' && phase !== 'submission-retired') || live) {
        throw new JobError('JOB_SUBMISSION_RECONCILE_REFUSED', 'retirement requires an unconfirmed submission and verified native stop');
      }
      await this.executionControl.update((state) => {
        const entry = state.requests[key];
        if (!entry || entry.taskId !== taskId || entry.receipt || entry.refusal) {
          throw new JobError('JOB_SUBMISSION_RECONCILE_REFUSED', 'reservation evidence changed');
        }
        entry.resolution ??= { at: this.clock(), note: diagnostic(confirmation.note, 250) };
      });
      return { taskId, phase: 'submission-retired', recorded: true };
    }

    if (!matchedByRequestId) {
      if (live && (live.finishing === true || live.settlementAttempt !== null)) {
        await this.#awaitBoundedSettlement(live);
      }
      const liveNeedsRecovery = Boolean(live && TERMINAL.has(live.state)
        && live.finishing !== true && live.settlementAttempt === null
        && (!live.cleanupSettled || live.cleanupError?.code === JOB_CODES.nativeNotStopped
          || (live.native?.started === true && live.native.settled !== true)
          || live.terminalPersistenceFailed === true));
      const knownNeedsRecovery = Boolean(!live && known && isHistoryRowStopUnconfirmed(known));
      if (liveNeedsRecovery || knownNeedsRecovery) {
        await this.reconcileTaskStop(taskId, { owner });
        if (!live) known = await this.storedTaskRow(taskId, owner);
      }
    }

    let nativeStopped = null;
    let cleanupSettled = null;
    let stopUnconfirmed = false;
    let cleanupPersistenceFailed = false;
    let stateOut = reservation.refusal ? 'refused' : (known?.state ?? reservation.receipt?.state ?? 'interrupted');
    if (live) {
      if (TERMINAL.has(live.state)) {
        const facts = projectTaskLifecycleFacts(live);
        stateOut = facts.state;
        nativeStopped = facts.nativeStopped === true;
        cleanupSettled = facts.cleanupSettled;
        stopUnconfirmed = facts.stopUnconfirmed;
        cleanupPersistenceFailed = facts.persistenceFailed;
      } else {
        stateOut = live.state;
        nativeStopped = false;
        cleanupSettled = false;
      }
    } else if (known) {
      const facts = projectHistoricalLifecycleFacts(known);
      stateOut = facts.state;
      nativeStopped = facts.nativeStopped;
      cleanupSettled = facts.cleanupSettled;
      stopUnconfirmed = facts.stopUnconfirmed;
      cleanupPersistenceFailed = facts.persistenceFailed;
    } else if (reservation.receipt) {
      nativeStopped = typeof reservation.receipt.nativeStopped === 'boolean' ? reservation.receipt.nativeStopped : null;
      cleanupSettled = typeof reservation.receipt.cleanupSettled === 'boolean' ? reservation.receipt.cleanupSettled : null;
      stopUnconfirmed = reservation.receipt.stopUnconfirmed === true;
      cleanupPersistenceFailed = reservation.receipt.cleanupPersistenceFailed === true;
    }

    return {
      taskId,
      ...(matchedByRequestId ? { requestId: requestIdArg ?? taskIdArg, readOnlyLookup: true } : {}),
      phase: live?.phase ?? known?.phase ?? phase,
      state: stateOut,
      nativeStopped,
      cleanupSettled,
      ...(stopUnconfirmed ? { stopUnconfirmed: true } : {}),
      ...(cleanupPersistenceFailed ? { cleanupPersistenceFailed: true } : {}),
      ...(reservation.refusal ? { refusal: structuredClone(reservation.refusal) } : {}),
      ...(reservation.receipt ? { receipt: structuredClone(reservation.receipt) } : {}),
      sessionId: session?.sessionId ?? known?.sessionId ?? null,
      workspaceId: session?.workspaceId ?? known?.workspaceId ?? null,
      reservedAt: reservation.at,
    };
  }

  async assertRunActive(owner, runId) {
    if (runId === undefined) return;
    await this.executionControl.read(() => undefined);
    this.assertKnownRunActive(owner, runId);
  }

  assertKnownRunActive(owner, runId) {
    const key = executionIdentity(owner, runId);
    const at = this.pausedRuns.get(key) ?? this.executionControl.pausedAt(key);
    if (at !== undefined) throw new JobError('JOB_RUN_PAUSED', 'this run has been paused', { runId });
  }

  async pauseRun(owner, runId) {
    if (!validExecutionId(runId)) throw new JobError('JOB_REQUEST_ID_INVALID', 'runId is invalid');
    if (!this.executionControl) throw new JobError('JOB_EXECUTION_CONTROL_UNAVAILABLE', 'execution control is unavailable');
    const key = executionIdentity(owner, runId);
    const existing = this.runPauseOperations.get(key);
    if (existing) return await existing;
    const at = this.clock();
    this.pausedRuns.set(key, at);
    const operation = this.#stopRun(owner, runId, key, at);
    this.runPauseOperations.set(key, operation);
    try {
      return await operation;
    } finally {
      this.runPauseOperations.delete(key);
    }
  }

  async #stopRun(owner, runId, key, at) {
    let pause;
    let verifications;
    try {
      const initialTasks = [...this.tasks.values()].filter((task) => task.connectionId === owner && task.runId === runId);
      verifications = [...this.hostVerificationExecutions.values()]
        .filter((verification) => verification.owner === owner && verification.runId === runId);
      for (const verification of verifications) verification.controller.abort();
      pause = await this.executionControl.update((state) => {
        const previous = state.pauses[key];
        if (typeof previous === 'number') return null;
        const legacyRun = state.runs[key] ?? null;
        const legacyTaskIds = legacyRunTaskIdSet(legacyRun);
        const ordinaryTasks = initialTasks.filter((task) => !legacyTaskIds.has(task.taskId));
        const activeTaskIds = initialTasks
          .filter((task) => !task.cleanupSettled || (task.native.started && !task.native.settled))
          .map((task) => task.taskId);
        const isOrdinaryBatch = !legacyRun
          || ordinaryTasks.length > 0
          || previous?.ordinaryBatch === true
          || Object.values(state.requests ?? {}).some((req) =>
            req?.owner === owner && req?.receipt?.runId === runId && !legacyTaskIds.has(req.taskId));
        let record;
        if (previous && previous.resumedAt === undefined) {
          record = previous;
          const mergedIds = new Set(Array.isArray(record.taskIds) ? record.taskIds : []);
          for (const id of activeTaskIds) mergedIds.add(id);
          record.taskIds = [...mergedIds];
          if (isOrdinaryBatch) record.ordinaryBatch = true;
        } else {
          record = (state.pauses[key] = {
            at,
            pauseId: randomUUID(),
            taskIds: activeTaskIds,
            ...(isOrdinaryBatch ? { ordinaryBatch: true } : {}),
          });
        }
        return record;
      }, at, { lifecycle: true });
    } finally {
      this.pausedRuns.delete(key);
    }
    if (pause === null) return { runId, pauseId: null, stopped: false, tasks: [], reason: 'legacy-stop-unconfirmed' };
    if (pause.receipt) return pause.receipt;
    const currentTasks = [...this.tasks.values()].filter((task) => task.connectionId === owner && task.runId === runId);
    const taskIdSet = new Set(Array.isArray(pause.taskIds) ? pause.taskIds : []);
    let addedLateTask = false;
    for (const task of currentTasks) {
      if ((!task.cleanupSettled || (task.native.started && !task.native.settled)) && !taskIdSet.has(task.taskId)) {
        taskIdSet.add(task.taskId);
        addedLateTask = true;
      }
    }
    const allTaskIds = [...taskIdSet];
    if (addedLateTask) {
      await this.executionControl.update((state) => {
        if (state.pauses[key]?.pauseId === pause.pauseId) state.pauses[key].taskIds = allTaskIds;
      }, this.clock(), { lifecycle: true });
    }
    const pending = allTaskIds.map((taskId) => this.tasks.get(taskId)).filter(Boolean);
    await Promise.allSettled(pending.map((task) => this.cancel(task.taskId, 'run-paused')));
    const settledTasks = [...this.tasks.values()].filter((task) => task.connectionId === owner && task.runId === runId);
    const verificationStopped = verifications.length === 0 || await raceOutcome(
      Promise.all(verifications.map((verification) => verification.done)), NATIVE_SETTLE_TIMEOUT_MS,
    ) !== REVIEW_OUTCOME_TIMEOUT;
    const known = new Map(settledTasks.map((task) => [task.taskId, {
      taskId: task.taskId,
      state: task.state,
      stopped: task.cleanupSettled === true && (!task.native.started || task.native.settled),
    }]));
    const receipt = {
      runId,
      pauseId: pause.pauseId,
      stopped: verificationStopped && allTaskIds.every((taskId) => known.get(taskId)?.stopped),
      tasks: [...known.values(), ...allTaskIds.filter((taskId) => !known.has(taskId))
        .map((taskId) => ({ taskId, state: 'unknown', stopped: false }))],
    };
    if (receipt.stopped) {
      await this.executionControl.update((state) => {
        if (state.pauses[key]?.pauseId === pause.pauseId) state.pauses[key].receipt = receipt;
      }, this.clock(), { lifecycle: true });
    }
    return receipt;
  }

  async isRetiredStage(record) {
    if (record?.managedRun === true) return true;
    if (!record?.runId || !this.executionControl) return false;
    const key = executionIdentity(record.connectionId, record.runId);
    return this.executionControl.read((state) => {
      const run = state.runs[key];
      const guard = state.retiredRunGuards?.[key];
      const { taskId, planNodeId } = record;
      return Boolean(
        (taskId && (run?.taskId === taskId
          || (Array.isArray(run?.completed) && run.completed.some((entry) => entry?.taskId === taskId))
          || (Array.isArray(run?.previousTasks) && run.previousTasks.includes(taskId))
          || (Array.isArray(guard?.taskIds) && guard.taskIds.includes(taskId))))
        || (planNodeId && ((Array.isArray(run?.stages) && run.stages.some((stage) => stage?.nodeId === planNodeId))
          || (Array.isArray(guard?.planNodeIds) && guard.planNodeIds.includes(planNodeId)))),
      );
    });
  }

  async resumeRun(owner, runId, pauseId) {
    if (!validExecutionId(runId) || !validExecutionId(pauseId)) {
      throw new JobError('JOB_REQUEST_ID_INVALID', 'runId and pauseId are required');
    }
    if (!this.executionControl) throw new JobError('JOB_EXECUTION_CONTROL_UNAVAILABLE', 'execution control is unavailable');
    const key = executionIdentity(owner, runId);
    const runState = await this.executionControl.read((state) => ({
      legacyRun: state.runs[key] ?? null,
      pause: state.pauses[key] ?? null,
    }));
    if (runState.legacyRun) {
      const legacyTaskIds = legacyRunTaskIdSet(runState.legacyRun);
      const pauseTasks = Array.isArray(runState.pause?.taskIds) ? runState.pause.taskIds : [];
      const isOrdinaryPause = runState.pause?.ordinaryBatch === true
        && pauseTasks.every((id) => !legacyTaskIds.has(id));
      if (!isOrdinaryPause) {
        throw new JobError('JOB_RUN_RETIRED', 'managed runs are read-only in this version');
      }
    }
    return await this.executionControl.update((state) => {
      const pause = state.pauses[key];
      if (this.runPauseOperations.has(key) || pause?.pauseId !== pauseId || pause.receipt?.stopped !== true) {
        throw new JobError('JOB_RUN_STOP_UNCONFIRMED', 'this pause has no confirmed native stop', { runId });
      }
      const repeated = pause.resumedAt !== undefined;
      pause.resumedAt ??= this.clock();
      return { runId, pauseId, resumed: true, ...(repeated ? { repeated: true } : {}) };
    }, this.clock(), { lifecycle: true });
  }

  async assertProviderAvailable(providerId, model, task = null) {
    const key = executionIdentity(providerId, model);
    const stored = await this.executionControl?.read((state) => state.routes[key]);
    const failure = this.providerBlocks.get(key) ?? stored;
    if (failure?.retryAllowedAt > this.clock() || this.providerProbes.has(key)) {
      throw new JobError('JOB_PROVIDER_BLOCKED', 'the configured provider and model are temporarily blocked', { providerFailure: failure });
    }
    if (task && failure) {
      this.providerProbes.set(key, task.taskId);
      task.providerProbe = { key, failure };
    }
  }

  async knownWorkerRoute() {
    if (!this.executionControl) return null;
    const { worker } = await this.settings.read();
    if (!worker?.providerId || !worker?.model) return null;
    const key = executionIdentity(worker.providerId, worker.model);
    const failure = this.providerBlocks.get(key) ?? await this.executionControl.read((state) => state.routes[key]);
    return {
      providerId: worker.providerId,
      model: worker.model,
      state: this.providerProbes.has(key) ? 'probe-running' : failure?.retryAllowedAt > this.clock() ? 'blocked' : 'unknown',
      ...(failure ? { providerFailure: failure } : {}),
    };
  }

  async rememberProviderBlock(task, failure) {
    if (!isProviderBlocked(failure)) return;
    const key = executionIdentity(task.effective.worker.providerId, task.route.model);
    this.providerBlocks.set(key, failure);
    try {
      await this.executionControl?.update((state) => { state.routes[key] = failure; }, this.clock());
    } catch (error) {
      this.deps.logger?.warn?.('dsh-delegate: provider block could not be persisted', diagnostic(error?.message ?? error, 200));
    }
  }

  async finishProviderProbe(task, successful, providerFailure = null) {
    const probe = task.providerProbe;
    if (!probe || this.providerProbes.get(probe.key) !== task.taskId) return;
    try {
      if (successful) {
        await this.executionControl?.update((state) => {
          if (state.routes[probe.key]?.retryAllowedAt === probe.failure.retryAllowedAt) delete state.routes[probe.key];
        }, this.clock());
        if (this.providerBlocks.get(probe.key) === probe.failure) this.providerBlocks.delete(probe.key);
      } else {
        const now = this.clock();
        const deferred = deferProviderProbe(probe.failure, providerFailure, now);
        const current = this.providerBlocks.get(probe.key);
        if (deferred && (current === undefined || current === probe.failure)) {
          this.providerBlocks.set(probe.key, deferred);
          await this.executionControl?.update((state) => {
            const stored = state.routes[probe.key];
            if (!stored || stored.retryAllowedAt === probe.failure.retryAllowedAt) state.routes[probe.key] = deferred;
          }, now);
        }
      }
    } catch (error) {
      this.deps.logger?.warn?.('dsh-delegate: provider recovery could not be persisted', diagnostic(error?.message ?? error, 200));
    } finally {
      this.providerProbes.delete(probe.key);
    }
  }

  async #startTask(request, taskId = undefined, reserve = undefined, requestKey = undefined) {
    const posture = this.posture();
    if (!posture.authorized) {
      throw new JobError(JOB_CODES.notAuthorized, posture.reason ?? 'delegation is not authorized', {});
    }
    const prompt = typeof request?.prompt === 'string' ? request.prompt.trim() : '';
    if (prompt === '') throw new JobError(JOB_CODES.promptRequired, 'a task prompt is required', {});
    if (prompt.length > LIMITS.promptChars) {
      throw new JobError(JOB_CODES.promptTooLarge, `the task prompt exceeds ${LIMITS.promptChars} characters`, {
        limit: LIMITS.promptChars,
      });
    }
    const rawContinuation = request?.continueFromTaskId;
    if (rawContinuation !== undefined && rawContinuation !== null && typeof rawContinuation !== 'string') {
      throw new JobError(JOB_CODES.continuationRefused, 'continueFromTaskId must be a task id string', {
        requestedType: typeof rawContinuation,
      });
    }
    const continueFromTaskId = typeof rawContinuation === 'string' ? rawContinuation.trim() : '';
    this.#assertRecordNotBeingRemoved(continueFromTaskId);
    const goal = canonicalTaskDescription(request?.goalDescription, TASK_DESCRIPTION_FIELDS.goal, redactText);
    if (goal.ok === false) {
      throw new JobError(JOB_CODES.descriptionInvalid, goal.refusal.message, {
        field: goal.refusal.field, limit: goal.refusal.limit, length: goal.refusal.length, unit: goal.refusal.unit,
      });
    }
    let taskScope = null;
    try {
      taskScope = normalizeTaskScope(request?.taskScope);
    } catch (error) {
      if (error instanceof TaskScopeError) throw new JobError(JOB_CODES.taskScopeInvalid, error.message, error.details);
      throw error;
    }

    const owner = request?.[VERIFIED_OWNER] ?? 'local-mcp';
    if (request?.runId !== undefined) await this.assertRunActive(owner, request.runId);
    if (typeof request?.prepareSubmission === 'function') request = await request.prepareSubmission(request);
    if (this.executionControl !== null && continueFromTaskId === ''
      && (this.providerBlocks.size > 0 || await this.executionControl.read((state) =>
        Object.values(state.routes).some((failure) => failure.retryAllowedAt > this.clock())))) {
      const settings = await this.settings.read();
      const { agentTeams: _teams, ...overrides } = sanitizeOverrides(request.overrides);
      const worker = resolveEffectiveConfig(settings, { projectPath: request.workspacePath, overrides }).worker;
      await this.assertProviderAvailable(worker.providerId, worker.model);
    }
    if (reserve !== undefined) await reserve();
    if (request?.runId !== undefined) this.assertKnownRunActive(owner, request.runId);
    const task = this.createTask(prompt, taskId);
    task.connectionId = owner;
    task.runId = request?.runId ?? null;
    task.requestKey = requestKey;
    task.verificationPlan = request?.verificationPlan ?? null;
    task.title = taskTitle(request?.title, prompt);
    task.continueFromTaskId = continueFromTaskId === '' ? null : continueFromTaskId;
    task.goalDescription = goal.value;
    task.taskScope = taskScope;
    task.scopeEvaluation = null;
    this.tasks.set(task.taskId, task);
    this.#prune();

    try {
      this.armPreflightDeadline(task, this.preflightTimeoutMs);
      if (reserve !== undefined && this.history !== null) {
        await this.guardPreflight(task, 'submission-checkpoint', () => this.history.save(this.view(task)));
      }
      await this.admit(task, request);
      if (task.placement?.mode === 'isolated') {
        await this.slotPool.confirmAdmission(dirname(task.placement.slotPath), task.placement.slotId);
      }
    } catch (error) {
      await this.#failAdmission(task, error);
      throw admissionError(error);
    } finally {
      this.#clearPreflightDeadline(task);
    }

    this.#drive(task);
    if (typeof this.settings?.consumeIsolationSwitchNotice === 'function') {
      const notices = await this.settings.consumeIsolationSwitchNotice().catch(() => []);
      if (Array.isArray(notices) && notices.length > 0) task.notices = notices;
    }
    return this.view(task, { includePrompt: true });
  }

  createTask(prompt, taskId = `task-${randomUUID()}`) {
    let settle;
    const settled = new Promise((resolvePromise) => { settle = resolvePromise; });
    this.sequence += 1;
    return {
      taskId,
      sequence: this.sequence,
      state: TASK_STATES.pending,
      phase: 'created',
      createdAt: Date.now(),
      startedAt: null,
      endedAt: null,
      prompt,
      continueFromTaskId: null,
      planNodeId: null,
      parentNodeId: null,
      goalDescription: null,
      taskScope: null,
      scopeEvaluation: null,
      connectionId: null,
      sourcePath: null,
      executionPath: null,
      placement: null,
      slotLeaseOwner: null,
      slotLeaseReleased: false,
      effective: null,
      route: null,
      baseline: null,
      leases: [],
      slotHeld: false,
      diff: null,
      execution: null,
      conversation: null,
      conversationSaved: null,
      conversationError: null,
      continuationParent: null,
      continuationRecord: null,
      continuationParentUsage: null,
      continuationTeam: null,
      agentTeams: null,
      agentTeamsOrigin: null,
      agentTeamsFromDefault: false,
      continuationIdentity: null,
      error: null,
      cancelRequested: false,
      cancelledBy: null,
      preflightTimer: null,
      preflightTimedOut: false,
      controller: new AbortController(),
      native: { started: false, settled: false, promise: null, recheckStop: null, releaseStopFence: null },
      stopConfirmedAt: null,
      question: { bridge: null, pending: null, evidence: [], pausedAt: null, pausedExecutionMs: 0 },
      monitor: null,
      finishing: false,
      settling: false,
      settlementAttempt: null,
      capacityReleased: false,
      preReleasePersisted: false,
      terminalPersistenceFailed: false,
      settledOnce: false,
      finalizing: null,
      finalizedAt: null,
      cleanupError: null,
      historyError: null,
      historySavedAt: null,
      hostAcceptance: null,
      settled,
      cleanupSettled: false,
      settle(cleanupSettled = true) {
        this.cleanupSettled = cleanupSettled === true;
        if (!this.settledOnce) {
          this.settledOnce = true;
          settle();
        }
      },
    };
  }

  async admit(task, request) {
    return await admitTaskFlow(task, request, {
      tasks: this.tasks,
      settings: this.settings,
      history: this.history,
      locks: this.locks,
      runtimePolicy: this.runtimePolicy,
      executionControl: this.executionControl,
      preflightTimeoutMs: this.preflightTimeoutMs,
      deps: this.deps,
      logger: this.logger,
      guardPreflight: (t, phase, start) => this.guardPreflight(t, phase, start),
      assertLive: (t, phase) => this.assertLive(t, phase),
      armPreflightDeadline: (t, ms) => this.armPreflightDeadline(t, ms),
      reserveSlot: (t, cap) => this.reserveSlot(t, cap),
      assertProviderAvailable: (pid, model, t) => this.assertProviderAvailable(pid, model, t),
      assertNoConflictingWorkspaceSession: (path, opts) => this.assertNoConflictingWorkspaceSession(path, opts),
      acquireSourceLock: (t) => this.acquireSourceLock(t),
      placementFor: (mode) => this.placementFor(mode),
      captureCandidate: (t) => this.captureCandidate(t),
      isRetiredStage: (r) => this.isRetiredStage(r),
    });
  }

  async guardPreflight(task, phase, start) {
    const signal = task.controller.signal;
    if (signal.aborted) throw preflightAbortError(this.aborted, task, phase);

    const promise = Promise.resolve().then(start);
    let onAbort;
    const aborted = new Promise((resolvePromise) => {
      onAbort = () => resolvePromise({ kind: 'aborted' });
      signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      const raced = await Promise.race([
        promise.then((value) => ({ kind: 'ok', value }), (error) => ({ kind: 'error', error })),
        aborted,
      ]);
      if (raced.kind === 'aborted') {
        if (phase === 'placement') {
          void promise.then(async (result) => {
            if (result?.facts?.mode !== 'isolated') return;
            await this.placementFor('isolated').release(result.facts, task.taskId, { sourcePath: task.sourcePath });
          }).catch(() => {});
        }
        throw preflightAbortError(this.aborted, task, phase);
      }
      if (raced.kind === 'error') throw raced.error;
      return raced.value;
    } finally {
      signal.removeEventListener?.('abort', onAbort);
    }
  }

  armPreflightDeadline(task, remainingMs) {
    this.#clearPreflightDeadline(task);
    const delay = Number.isFinite(remainingMs) ? Math.max(0, remainingMs) : this.preflightTimeoutMs;
    if (delay === 0) {
      task.preflightTimedOut = true;
      try { task.controller.abort(); } catch { /* noop */ }
      return;
    }
    const timer = setTimeout(() => {
      task.preflightTimer = null;
      task.preflightTimedOut = true;
      try { task.controller.abort(); } catch { /* noop */ }
    }, delay);
    timer.unref?.();
    task.preflightTimer = timer;
  }

  #clearPreflightDeadline(task) {
    if (task.preflightTimer !== null && task.preflightTimer !== undefined) {
      clearTimeout(task.preflightTimer);
      task.preflightTimer = null;
    }
  }

  reserveSlot(task, limit) {
    if (task.slotHeld === true) return;
    let ahead = 0;
    for (const other of this.tasks.values()) {
      if (other === task || other.sequence >= task.sequence) continue;
      if (other.slotHeld === true || LIVE.has(other.state)) ahead += 1;
    }
    if (ahead >= limit) {
      throw new JobError(JOB_CODES.concurrency, `at most ${limit} task(s) may run at once`, { limit, active: ahead });
    }
    task.slotHeld = true;
  }

  releaseSlot(task) {
    task.slotHeld = false;
  }

  finalize(task) {
    if (task.finalizedAt !== null) return Promise.resolve(true);
    if (task.finalizing !== null) return task.finalizing;
    const attempt = this.releaseCapacity(task).then(
      (released) => {
        task.capacityReleased = released === true;
        if (released !== true && task.finalizing === attempt) task.finalizing = null;
        return released;
      },
      (error) => {
        task.capacityReleased = false;
        if (task.finalizing === attempt) task.finalizing = null;
        throw error;
      },
    );
    task.finalizing = attempt;
    return attempt;
  }

  async #ensureNativeSettlement(task) {
    this.#clearPreflightDeadline(task);
    if (task.native.started === true && task.native.settled !== true) {
      await this.awaitNativeSettlement(task);
    }
    if (task.native.started === true && task.native.settled !== true) {
      if (task.placement?.mode === 'isolated' && task.placement.slotPath && task.placement.slotId) {
        await this.slotPool.markStopUnconfirmed(dirname(task.placement.slotPath), task.placement.slotId,
          task.slotLeaseOwner ?? task.taskId).catch(() => {});
      }
      this.#retryAfterNativeStop(task);
      task.cleanupError = {
        code: JOB_CODES.nativeNotStopped,
        message: 'the native executor did not confirm that it stopped; the workspace lease and slot stay held',
        ...(task.stopEvidence ? { details: task.stopEvidence } : {}),
      };
      return false;
    }
    return true;
  }

  async releaseCapacity(task) {
    if (!(await this.#ensureNativeSettlement(task))) return false;

    if (task.placement?.mode === 'isolated'
      && task.slotLeaseOwner
      && task.slotLeaseReleased !== true
      && task.state !== TASK_STATES.awaitingHostVerification) {
      let slotReleased = false;
      try {
        slotReleased = await this.placementFor('isolated').release(task.placement, task.slotLeaseOwner, {
          sourcePath: task.sourcePath,
        }) === true;
      } catch (error) {
        slotReleased = false;
        task.cleanupError = {
          code: JOB_CODES.nativeNotStopped,
          message: `isolated slot release failed (${diagnostic(error?.message ?? error, 160) ?? 'error'}); lease stays held`,
        };
      }
      if (!slotReleased) {
        task.cleanupError ??= {
          code: JOB_CODES.nativeNotStopped,
          message: 'the isolated slot could not be released because native session activity is still present; lease stays held',
        };
        if (task.placement.slotPath && task.placement.slotId) {
          await this.slotPool.markStopUnconfirmed(dirname(task.placement.slotPath), task.placement.slotId,
            task.slotLeaseOwner ?? task.taskId).catch(() => {});
        }
        return false;
      }
      task.slotLeaseReleased = true;
    } else if (task.placement?.mode !== 'isolated' && task.native.started === true) {
      let sharedStopUnconfirmed = false;
      if (typeof task.native.recheckStop === 'function') {
        const rechecked = await task.native.recheckStop().catch(() => ({ confirmed: false }));
        if (rechecked?.confirmed !== true) sharedStopUnconfirmed = true;
        else if (typeof rechecked.stopConfirmedAt === 'number' && task.stopConfirmedAt === null) {
          task.stopConfirmedAt = rechecked.stopConfirmedAt;
        }
      }
      const sessionId = task.execution?.sessionId ?? task.execution?.conversation?.sessionId ?? null;
      if (!sharedStopUnconfirmed && typeof sessionId === 'string' && sessionId !== '') {
        const quiescent = await this.isNativeSessionQuiescent(sessionId);
        if (!quiescent.ok) sharedStopUnconfirmed = true;
      }
      if (sharedStopUnconfirmed) {
        task.native.settled = false;
        task.cleanupError = {
          code: JOB_CODES.nativeNotStopped,
          message: 'the shared workspace native session or its subagents are still active; source lease stays held',
        };
        this.#retryAfterNativeStop(task);
        return false;
      }
    }

    task.cleanupError = null;
    const isShared = task.placement?.mode === 'shared';
    const leasesReleased = isShared
      ? await this.placementFor('shared').release(task)
      : this.#releaseLeases(task);
    if (!leasesReleased) {
      task.cleanupError = {
        code: JOB_CODES.nativeNotStopped,
        message: `${isShared ? 'shared ' : ''}workspace lease could not be released because lock ownership no longer matched this task`,
      };
      return false;
    }
    this.releaseSlot(task);
    if (typeof task.native.releaseStopFence === 'function') {
      const releaseFence = task.native.releaseStopFence;
      task.native.releaseStopFence = null;
      try { releaseFence(); } catch { /* best effort */ }
    }
    task.finalizedAt = task.finalizedAt ?? Date.now();
    if (task.native.started === true && task.native.settled === true && task.stopConfirmedAt === null) {
      task.stopConfirmedAt = task.finalizedAt;
    }
    return true;
  }

  async isNativeSessionQuiescent(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      return { ok: false, reason: 'missing-session-id' };
    }
    const proof = await evaluateNativeQuiescenceProof({
      rootSessionId: sessionId.trim(),
      agents: this.deps?.agents ?? null,
      sessionController: this.deps?.sessionController ?? null,
      sessionAutoResume: this.deps?.sessionAutoResume ?? null,
    });
    return proof.ok ? { ok: true } : { ok: false, reason: proof.reason };
  }

  async inspectHistoricalSlotSettlement(row, { allowRelease = false } = {}) {
    return await inspectHistoricalSlotSettlement(row, {
      allowRelease,
      resolveIsolatedPaths: (r) => this.resolveIsolatedPaths(r),
      resolveOwner: (r) => resolveHistoricalSlotLeaseOwner(r, (rec) => this.isRetiredStage(rec)),
      slotPool: this.slotPool,
      isolatedPlacement: () => this.placementFor('isolated'),
    });
  }

  projectTaskLifecycleFacts(task, options = {}) {
    return projectTaskLifecycleFacts(task, options);
  }

  async #findHistoryRow(taskId, owner = null) {
    if (typeof owner === 'string' && owner !== '') return await this.storedTaskRow(taskId, owner);
    if (this.history === null || typeof this.history.load !== 'function') return null;
    try {
      const rows = await this.history.load();
      return Array.isArray(rows) ? (rows.find((entry) => entry?.taskId === taskId) ?? null) : null;
    } catch {
      return null;
    }
  }

  async reconcileTaskStop(taskId, options = {}) {
    const existing = this.reconcilingStops.get(taskId);
    if (existing !== undefined) return await existing;
    const attempt = this.#reconcileTaskStopInternal(taskId, options).finally(() => {
      if (this.reconcilingStops.get(taskId) === attempt) this.reconcilingStops.delete(taskId);
    });
    this.reconcilingStops.set(taskId, attempt);
    return await attempt;
  }

  async #reconcileTaskStopInternal(taskId, { owner = null } = {}) {
    const task = this.tasks.get(taskId);
    if (task !== undefined) {
      if (task.finishing === true || task.settlementAttempt != null) {
        await this.#awaitBoundedSettlement(task);
      } else if (!LIVE.has(task.state)) {
        await this.#settleLiveTask(task, { initialExit: false });
      }
      const facts = projectTaskLifecycleFacts(task);
      return {
        found: true,
        settled: facts.cleanupSettled === true && !facts.persistenceFailed,
        cleanupSettled: facts.cleanupSettled === true,
        nativeStopped: facts.nativeStopped === true,
        stopConfirmedAt: task.stopConfirmedAt ?? null,
      };
    }

    const row = await this.#findHistoryRow(taskId, owner);
    if (!row) {
      return { found: false, settled: false, cleanupSettled: false, nativeStopped: false, stopConfirmedAt: null, row: null };
    }
    const stopProof = classifyHistoricalStopProof(row);
    if (stopProof === 'confirmed') {
      return {
        found: true, settled: true, cleanupSettled: true, nativeStopped: true,
        stopConfirmedAt: row.stopConfirmedAt ?? null, row,
      };
    }

    const sessionEvidence = await resolveHistoricalSessionEvidence(row, {
      sessionStore: this.deps?.sessionStore ?? null,
      history: this.history,
    });
    if (sessionEvidence.status === 'present' || sessionEvidence.status === 'recovered') {
      const quiescent = await this.isNativeSessionQuiescent(sessionEvidence.sessionId);
      if (!quiescent.ok) {
        return { found: true, settled: false, cleanupSettled: false, nativeStopped: false, stopConfirmedAt: null, row };
      }
    } else if (sessionEvidence.status !== 'never-started') {
      return { found: true, settled: false, cleanupSettled: false, nativeStopped: false, stopConfirmedAt: null, row };
    }
    if (row.isolation === 'isolated' || row.placement?.mode === 'isolated') {
      const slotCheck = await this.inspectHistoricalSlotSettlement(row, { allowRelease: true });
      if (!slotCheck.ok && !(stopProof === 'unknown' && slotCheck.state === 'metadata-missing')) {
        return { found: true, settled: false, cleanupSettled: false, nativeStopped: false, stopConfirmedAt: null, row };
      }
    }

    const confirmedAt = typeof row.stopConfirmedAt === 'number' ? row.stopConfirmedAt : this.clock();
    const buildRecoveredRow = (base) => {
      const next = {
        ...base, nativeStopped: true, cleanupSettled: true,
        stopConfirmedAt: base?.stopConfirmedAt ?? confirmedAt,
      };
      delete next.stopUnconfirmed;
      delete next.cleanupPersistenceFailed;
      delete next.cleanupError;
      return next;
    };
    let updatedRow = buildRecoveredRow(row);
    if (this.history !== null && typeof this.history.update === 'function') {
      try {
        await this.history.update(taskId, (existing) => {
          updatedRow = buildRecoveredRow(existing ?? row);
          return updatedRow;
        });
      } catch {
        return { found: true, settled: false, cleanupSettled: false, nativeStopped: false, stopConfirmedAt: null, row };
      }
    }
    if (this.executionControl) {
      await this.executionControl.update((state) => {
        for (const entry of Object.values(state.requests)) {
          if (entry?.taskId === taskId && entry.receipt) {
            entry.receipt.nativeStopped = true;
            entry.receipt.cleanupSettled = true;
            delete entry.receipt.stopUnconfirmed;
            delete entry.receipt.cleanupPersistenceFailed;
            delete entry.receipt.cleanupErrorCode;
          }
        }
      }, this.clock()).catch(() => {});
    }
    return {
      found: true, settled: true, cleanupSettled: true, nativeStopped: true,
      stopConfirmedAt: confirmedAt, row: updatedRow,
    };
  }

  #applyStopProofOutcome(task, outcome) {
    if (outcome?.confirmed === true) {
      task.native.settled = true;
      if (task.stopConfirmedAt === null) {
        task.stopConfirmedAt = typeof outcome.stopConfirmedAt === 'number' ? outcome.stopConfirmedAt : Date.now();
      }
      if (outcome.stopEvidence) task.stopEvidence = outcome.stopEvidence;
      return true;
    }
    task.native.settled = false;
    if (outcome?.stopEvidence) task.stopEvidence = outcome.stopEvidence;
    return false;
  }

  #retryAfterNativeStop(task) {
    const pending = task.native.stopPromise ?? task.native.promise;
    if (!pending || task.waitingForNativeStop === pending) return;
    task.waitingForNativeStop = pending;
    const retry = async (outcome) => {
      if ((task.native.stopPromise ?? task.native.promise) !== pending) return;
      if (task.native.stopPromise === pending && outcome?.confirmed === true) {
        this.#applyStopProofOutcome(task, outcome);
      }
      await task.settled;
      if (!task.native.settled || (task.native.stopPromise ?? task.native.promise) !== pending || LIVE.has(task.state)) return;
      await this.reconcileTaskStop(task.taskId);
    };
    pending.then(retry, () => retry({ confirmed: false }))
      .catch((error) => this.deps.logger?.warn?.('late slot release deferred', error?.code));
  }

  async awaitNativeSettlement(task) {
    const pending = task.native.stopPromise ?? task.native.promise;
    if (pending === null || typeof pending.then !== 'function') return;
    await Promise.race([
      pending.then((outcome) => {
        if (task.native.stopPromise === pending && outcome?.confirmed === true) {
          this.#applyStopProofOutcome(task, outcome);
        }
      }, () => {}),
      new Promise((resolvePromise) => { setTimeout(resolvePromise, NATIVE_SETTLE_TIMEOUT_MS).unref?.(); }),
    ]);
  }

  placementFor(mode) {
    return createPlacement(mode, {
      locks: this.locks,
      runGit: this.deps?.runGit,
      dataDir: this.deps?.dataDir,
      slotPool: this.slotPool,
      settings: this.settings,
      placementOptions: this.deps?.placementOptions,
    });
  }

  async reconcileIsolatedSlots(options = {}) {
    return await reconcileIsolatedSlotsFlow(options, {
      placementFor: (mode) => this.placementFor(mode),
      history: this.history,
      settings: this.settings,
      resolveIsolatedPaths: (r) => this.resolveIsolatedPaths(r),
      slotPool: this.slotPool,
      clock: () => this.clock(),
      logger: this.deps?.logger,
    });
  }

  async resolveIsolatedPaths(record) {
    let sourcePath = typeof record?.sourcePath === 'string' && !recordedPathIsMasked(record.sourcePath)
      ? record.sourcePath : null;
    let slotPath = typeof record?.executionPath === 'string' && !recordedPathIsMasked(record.executionPath)
      ? record.executionPath
      : (typeof record?.executionWorkspacePath === 'string' && !recordedPathIsMasked(record.executionWorkspacePath)
        ? record.executionWorkspacePath
        : (typeof record?.placement?.slotPath === 'string' && !recordedPathIsMasked(record.placement.slotPath)
          ? record.placement.slotPath : null));
    if ((sourcePath === null || slotPath === null)
      && typeof record?.taskId === 'string' && typeof this.deps?.sessionStore?.get === 'function') {
      const identity = await this.deps.sessionStore.get(record.taskId).catch(() => null);
      if (sourcePath === null && typeof identity?.sourcePath === 'string' && !recordedPathIsMasked(identity.sourcePath)) {
        sourcePath = identity.sourcePath;
      }
      if (slotPath === null && typeof identity?.executionPath === 'string' && !recordedPathIsMasked(identity.executionPath)) {
        slotPath = identity.executionPath;
      }
    }
    return { sourcePath, slotPath };
  }

  acquireSourceLock(task) {
    try {
      const lease = this.locks.acquire(task.sourcePath, { taskId: task.taskId, explicitRelease: true });
      task.leases.push({ path: task.sourcePath, nonce: lease.nonce });
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === LOCK_CODES.busy) {
        throw new JobError(JOB_CODES.busy, error.message, { purpose: 'source', ...redactDeep(error.details ?? {}) });
      }
      throw error;
    }
  }

  async assertNoConflictingWorkspaceSession(sourcePath, options = {}) {
    const verdict = await inspectWorkspaceNativeActivity(this.deps, { sourcePath, ...options });
    if (verdict.ok !== true) throw new JobError(verdict.code, verdict.message, redactDeep(verdict.details ?? {}));
  }

  assertAdmissible(parentTaskId, facts = {}) {
    return assertAdmissibleFlow(this.tasks, parentTaskId, facts);
  }

  assertLive(task, phase) {
    if (this.aborted) {
      throw new JobError(JOB_CODES.disposed, 'the plugin was disposed while the task was starting', { phase });
    }
    if (task.cancelRequested || task.controller.signal.aborted) {
      throw new JobError(JOB_CODES.cancelled, `the task was cancelled during ${phase}`, {
        phase, reason: task.cancelledBy ?? 'request',
      });
    }
    if (this.delegationEnabled !== true) {
      throw new JobError(JOB_CODES.notAuthorized, 'delegation is disabled', { phase });
    }
  }

  isCancelled(task) {
    return task.cancelRequested === true || task.controller.signal.aborted === true;
  }

  createQuestionBridge(task) {
    return createQuestionBridgeFlow(task, {
      questionBridge: this.deps?.questionBridge,
      decisions: this.decisions,
      history: this.history,
      view: (t) => this.view(t),
      nextCheckpointSeq: () => {
        this.historyCheckpointSeq = (this.historyCheckpointSeq ?? 0) + 1;
        return this.historyCheckpointSeq;
      },
      logger: this.deps?.logger,
      abortTask: (t, reason) => this.abortTask(t, reason),
    });
  }

  decideQuestion(request) {
    const connectionId = typeof request?.connectionId === 'string' ? request.connectionId : null;
    if (connectionId === null) throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', {});
    const taskId = typeof request?.taskId === 'string' ? request.taskId.trim() : '';
    if (taskId === '') throw new JobError(QUESTION_CODES.questionNotFound, 'taskId is required', { field: 'taskId' });
    const task = this.tasks.get(taskId);
    if (task === undefined || task.connectionId !== connectionId) {
      throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId });
    }
    this.#assertRecordNotBeingRemoved(taskId);
    if (this.decisions !== null) {
      return decideQuestionDurableFlow(task, request, {
        decisions: this.decisions,
        isAuthorized: () => this.posture().authorized === true,
        assertLive: (t, phase) => this.assertLive(t, phase),
        view: (t) => this.view(t),
        questionView: (t) => this.questionView(t),
      });
    }
    if (TERMINAL.has(task.state)) {
      throw new JobError(QUESTION_CODES.questionSettled,
        'this task has already ended; its pending question is history only', { taskId, state: task.state });
    }
    if (this.posture().authorized !== true) {
      throw new JobError(JOB_CODES.notAuthorized, 'delegation is no longer authorized, so no answer may be applied', {});
    }
    this.assertLive(task, 'question-decide');
    const bridge = task.question?.bridge ?? null;
    if (bridge === null || bridge === undefined || typeof bridge.decide !== 'function') {
      throw new JobError(QUESTION_CODES.notPending, 'this task has no pending question', { taskId });
    }
    let receipt;
    try {
      receipt = bridge.decide({ requestId: request?.requestId, answers: request?.answers });
    } catch (error) {
      if (error instanceof QuestionError) throw new JobError(error.code, error.message, error.details);
      throw error;
    }
    return {
      task: this.view(task),
      question: task.question.pending === null ? this.questionView(task) : redactDeep(task.question.pending),
      answer: { ...receipt, applied: true },
      hostAcceptance: null,
    };
  }

  listDecisions(connectionId, options = {}) {
    if (typeof connectionId !== 'string' || connectionId.trim() === '' || this.decisions === null) return [];
    return this.decisions.listForConnection(connectionId, options);
  }

  openDecisionCount(connectionId) {
    if (typeof connectionId !== 'string' || connectionId.trim() === '' || this.decisions === null) return 0;
    return this.decisions.countOpenForConnection(connectionId);
  }

  getDecision(connectionId, taskId, options = {}) {
    if (typeof connectionId !== 'string' || connectionId.trim() === '') {
      throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', {});
    }
    const cleanTaskId = typeof taskId === 'string' ? taskId.trim() : '';
    if (cleanTaskId === '') throw new JobError(DECISION_CODES.invalid, 'taskId is required', { field: 'taskId' });
    if (this.decisions === null) {
      throw new JobError(DECISION_CODES.notFound, 'decision store is unavailable', { taskId: cleanTaskId });
    }
    try {
      const result = this.decisions.getForTask(connectionId, cleanTaskId, options);
      if (result === null) {
        throw new JobError(JOB_CODES.taskNotFound, 'no such task or decision for this connection', { taskId: cleanTaskId });
      }
      return result;
    } catch (error) {
      if (error instanceof DecisionStoreError) throw new JobError(error.code, error.message, error.details);
      throw error;
    }
  }

  #reviewCaps() {
    return createReviewService({
      auditDeps: this.deps,
      locks: this.locks,
      history: this.history,
      settings: this.settings,
      decisions: this.decisions,
      executionControl: this.executionControl,
      reviewState: this.reviewState,
      hostVerificationExecutions: this.hostVerificationExecutions,
      clock: () => this.clock(),
      isAuthorized: () => this.posture().authorized === true,
      getSandbox: () => this.deps.getSandbox?.(),
      getLiveTask: (taskId) => this.tasks.get(taskId),
      storedTaskRow: (taskId, owner) => this.storedTaskRow(taskId, owner),
      view: (t) => this.view(t),
      historyViewOf: (row) => this.historyViewOf(row),
      placementFor: (mode) => this.placementFor(mode),
      resolveIsolatedPaths: (record) => this.resolveIsolatedPaths(record),
      isRetiredStage: (record) => this.isRetiredStage(record),
      assertRunActive: (owner, runId) => this.assertRunActive(owner, runId),
      assertRecordNotBeingRemoved: (taskId) => this.#assertRecordNotBeingRemoved(taskId),
      ensureMonitor: (task) => this.ensureMonitor(task),
      captureCandidate: (task) => this.captureCandidate(task),
      verifyCheckBindings: (path, verification) => this.verifyCheckBindings(path, verification),
      isNativeSessionQuiescent: (sessionId) => this.isNativeSessionQuiescent(sessionId),
      inspectHistoricalSlotSettlement: (r, opts) => this.inspectHistoricalSlotSettlement(r, opts),
      awaitBoundedSettlement: (t) => this.#awaitBoundedSettlement(t),
      settleLiveTask: (t, opts) => this.#settleLiveTask(t, opts),
    });
  }

  async resolveDecision(request) {
    return await resolveDecisionFlow(request, {
      decisions: this.decisions,
      tasks: this.tasks,
      abortTask: (t, reason) => this.abortTask(t, reason),
      view: (t) => this.view(t),
    });
  }

  async recordHostReview(request) {
    return await recordHostReviewFlow(request, this.#reviewCaps());
  }

  reviewWriteDone(taskId) {
    const entry = this.reviewState.get(taskId) ?? null;
    if (entry === null || typeof entry.done?.then !== 'function') return null;
    if (entry.state !== REVIEW_PERSISTENCE_STATES.saving && entry.state !== REVIEW_PERSISTENCE_STATES.timedOut) return null;
    return entry.done;
  }

  questionView(task) {
    const pending = task.question?.pending ?? null;
    return {
      bridged: task.question?.bridge !== null && task.question?.bridge !== undefined,
      waiting: pending !== null,
      pending: pending === null ? null : redactDeep(pending),
      evidence: (task.question?.evidence ?? []).map((entry) => redactDeep(entry)),
      pausedExecutionMs: task.question?.pausedExecutionMs ?? 0,
      grantsAccess: false,
    };
  }

  async revokeProjectFullAccess(sourcePath, options = {}) {
    if (!this.runtimePolicy) throw new JobError(JOB_CODES.internal, 'runtime policy store is unavailable');
    const result = await this.runtimePolicy.revokeProject(sourcePath, options);
    const key = sessionPathKey(result.sourcePath);
    this.revokedFullAccessPaths.add(key);
    const affected = [];
    for (const task of this.tasks.values()) {
      if (TERMINAL.has(task.state)
        || task.effective?.worker?.isolation !== 'shared'
        || task.effective?.worker?.reviewPolicy !== REVIEW_POLICIES.full) continue;
      if (!task.sourcePath || sessionPathKey(task.sourcePath) !== key) continue;
      task.fullAccessRevoked = true;
      this.abortTask(task, 'trusted-full-access-revoked');
      affected.push(task);
    }
    if (affected.length > 0) {
      await Promise.allSettled(affected.map((task) => Promise.race([
        task.settled ?? Promise.resolve(),
        new Promise((r) => { setTimeout(r, SETTLE_TIMEOUT_MS).unref?.(); }),
      ])));
    }
    this.revokedFullAccessPaths.delete(key);
    return {
      ...result,
      abortedTaskIds: affected.map((t) => t.taskId),
      allStopped: affected.every((t) => !t.native.started || t.native.settled === true),
    };
  }

  recoveryGuidanceOf(record) {
    return recoveryGuidanceOf(record);
  }

  abortTask(task, reason) {
    if (TERMINAL.has(task.state)) return;
    releaseQuestionBridge(task, reason === 'dispose' ? 'dispose' : 'stop', this.deps?.logger);
    task.cancelRequested = true;
    task.cancelledBy = task.cancelledBy ?? reason;
    try { task.controller.abort(); } catch { /* noop */ }
  }

  #drive(task) {
    void this.execute(task)
      .catch((error) => {
        if (task.state === TASK_STATES.running || task.state === TASK_STATES.pending) {
          markTerminalState(task, TASK_STATES.failed, 'failed');
          task.error = task.error ?? { code: JOB_CODES.internal, message: diagnostic(error?.message ?? error) };
        }
      })
      .finally(() => {
        task.finishing = false;
        task.settle(task.cleanupSettled === true);
      });
  }

  async #awaitBoundedSettlement(task, timeoutMs = SETTLE_TIMEOUT_MS) {
    const pending = task?.settlementAttempt ?? (task?.finishing === true ? task.settled : null);
    if (!pending) return;
    let timer = null;
    try {
      await Promise.race([
        pending.catch(() => {}),
        new Promise((resolvePromise) => {
          timer = setTimeout(resolvePromise, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async #failAdmission(task, error) {
    this.#clearPreflightDeadline(task);
    releaseQuestionBridge(task, 'dispose', this.deps?.logger);
    if (Array.isArray(task.pendingDecisionOps) && task.pendingDecisionOps.length > 0) {
      await Promise.allSettled(task.pendingDecisionOps);
    }
    task.endedAt = task.endedAt ?? Date.now();
    const timedOut = error?.code === JOB_CODES.timeout || (task.preflightTimedOut === true && this.isCancelled(task));
    const cancelled = !timedOut
      && (this.aborted || this.isCancelled(task)
        || error?.code === JOB_CODES.cancelled || error?.code === JOB_CODES.disposed);
    if (!TERMINAL.has(task.state)) {
      markTerminalState(task, cancelled ? TASK_STATES.cancelled : TASK_STATES.failed, cancelled ? 'cancelled' : 'failed');
      if (cancelled) {
        task.cancelledBy = task.cancelledBy ?? (this.aborted ? 'dispose' : 'request');
        task.error = null;
      } else {
        task.error = errorOf(error, task);
      }
    } else {
      task.finishing = true;
    }
    try {
      const released = await this.finalize(task);
      task.capacityReleased = released === true;
      const persisted = await this.persistHistory(task);
      task.preReleasePersisted = persisted === true;
      task.terminalPersistenceFailed = persisted !== true;
      task.cleanupSettled = task.capacityReleased === true && persisted === true;
    } finally {
      task.finishing = false;
      task.settle(task.cleanupSettled === true);
      releaseMonitor(task, () => this.clock());
    }
  }

  #releaseLeases(task) {
    if (!Array.isArray(task.leases) || task.leases.length === 0) return true;
    const remaining = [];
    for (let i = task.leases.length - 1; i >= 0; i -= 1) {
      const lease = task.leases[i];
      if (!lease) continue;
      try {
        if (typeof this.locks?.releaseWithStatus === 'function') {
          if (this.locks.releaseWithStatus(lease.path, lease.nonce) === 'owner-mismatch') remaining.unshift(lease);
        } else {
          this.locks.release(lease.path, lease.nonce);
        }
      } catch {
        remaining.unshift(lease);
      }
    }
    task.leases = remaining;
    return remaining.length === 0;
  }

  async execute(task) {
    return await executeTaskFlow(task, {
      tasks: this.tasks,
      decisions: this.decisions,
      runtimePolicy: this.runtimePolicy,
      executionControl: this.executionControl,
      revokedFullAccessPaths: this.revokedFullAccessPaths,
      deps: this.deps,
      clock: () => this.clock(),
      isCancelled: (t) => this.isCancelled(t),
      assertLive: (t, phase) => this.assertLive(t, phase),
      assertRunActive: (owner, runId) => this.assertRunActive(owner, runId),
      assertKnownRunActive: (owner, runId) => this.assertKnownRunActive(owner, runId),
      assertProviderAvailable: (pid, model, t) => this.assertProviderAvailable(pid, model, t),
      rememberProviderBlock: (t, f) => this.rememberProviderBlock(t, f),
      finishProviderProbe: (t, ok, f) => this.finishProviderProbe(t, ok, f),
      ensureMonitor: (t) => this.ensureMonitor(t),
      createQuestionBridge: (t) => this.createQuestionBridge(t),
      rememberConversation: (t, p, opts) => this.rememberConversation(t, p, opts),
      assertAdmissible: (pid, facts) => this.assertAdmissible(pid, facts),
      onExecutionEvent: (t, ev) => this.onExecutionEvent(t, ev),
      verifyDelivery: (t, opts) => this.verifyDelivery(t, opts),
      placementFor: (mode) => this.placementFor(mode),
      captureCandidate: (t) => this.captureCandidate(t),
      verifyCheckBindings: (path, v) => this.verifyCheckBindings(path, v),
      finishTask: (t) => this.finishTask(t),
    });
  }

  async captureCandidate(task) {
    try {
      return await captureContentSnapshot(this.deps, task.executionPath);
    } catch (error) {
      this.deps.logger?.warn?.('dsh-delegate: content snapshot unavailable', diagnostic(error?.message ?? error, 150));
      return null;
    }
  }

  async sealedPatchPage(taskId, owner, patchPage, patchDigest, patchPaths = undefined) {
    const row = await this.storedTaskRow(taskId, owner);
    if (!row) throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection');
    if (row.isolation !== 'isolated') throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'isolated task required');
    assertSealedBinding(row);
    const diff = await this.placementFor('isolated').buildReviewDiff(row, {
      patchPage,
      ...(patchPaths !== undefined ? { patchPaths } : {}),
    });
    if (!diff.page || (patchDigest !== undefined && patchDigest !== diff.page.patchDigest)) {
      throw new JobError('JOB_CANDIDATE_DRIFT', 'sealed patch unavailable or changed');
    }
    if (patchPage > 0 && !diff.page.patchText) throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'page out of range');
    return {
      taskId, ...diff.page, base: diff.baseHead, commit: diff.candidateCommit,
      candidate: row.diff.candidate.digest, withheld: diff.sensitiveTouchedCount,
      incompleteReasons: diff.patchIncompleteReasons ?? [],
    };
  }

  async reverifyDelivery(request) {
    return await reverifyDeliveryFlow(request, this.#reviewCaps());
  }

  async operatorTaskOwner(taskId) {
    return this.tasks.get(taskId)?.connectionId
      ?? (await this.history?.load())?.find((row) => row.taskId === taskId)?.connectionId;
  }

  async verifyOnHost(request) {
    return await verifyPendingDeliveryFlow(request, 'host', this.#reviewCaps());
  }

  async verifyDelivery(task, options) {
    return await verifyDeliveryFlow(task, options, this.#reviewCaps());
  }

  async verifyCheckBindings(workspacePath, verification) {
    try {
      for (const check of verification.checks ?? []) {
        if (!check.inputsDigest || !check.environmentDigest || !Array.isArray(check.argv)) return false;
        const [snapshot, environment] = await Promise.all([
          captureContentSnapshot(this.deps, workspacePath, check),
          verificationEnvironmentFor(check, workspacePath),
        ]);
        if (snapshot.digest !== check.inputsDigest || environment !== check.environmentDigest) return false;
      }
      return (verification.checks?.length ?? 0) > 0;
    } catch {
      return false;
    }
  }

  createMonitor(task) {
    const monitoring = task.effective?.monitoring ?? null;
    return new TaskMonitor(task, {
      now: () => this.clock(),
      ...(task.verificationPlan ? {} : { captureVerificationSnapshot: () => this.captureCandidate(task) }),
      ...(this.observationWait === undefined ? {} : { wait: this.observationWait }),
      waitSliceMs: this.observeSliceMs,
      ...(this.timerSeam === undefined ? {} : {
        setTimeout: this.timerSeam.setTimeout, clearTimeout: this.timerSeam.clearTimeout,
      }),
      selfCheckSeconds: monitoring?.selfCheckSeconds ?? MONITORING_DEFAULTS.selfCheckSeconds,
      attentionSeconds: monitoring?.attentionSeconds ?? MONITORING_DEFAULTS.attentionSeconds,
      repeatFailureThreshold: monitoring?.repeatFailureThreshold ?? MONITORING_DEFAULTS.repeatFailureThreshold,
      onTestStall: (stage, facts) => {
        if (stage === 'stop') {
          stopForLocalBlock(task, 'The same pytest failures reached the repeat limit. The workspace is available for diagnosis and continuation.', facts, {
            isCancelled: (t) => this.isCancelled(t),
            abortTask: (t, reason) => this.abortTask(t, reason),
          });
        }
      },
      log: (message, detail) => this.deps?.logger?.warn?.(message, detail),
    });
  }

  ensureMonitor(task) {
    if (task.monitor === null || task.monitor === undefined) task.monitor = this.createMonitor(task);
    return task.monitor;
  }

  onExecutionEvent(task, event) {
    task.monitor?.onEvent(event, this.clock());
    if (task.boundaryObserver && task.placement?.mode === 'isolated') {
      task.boundaryObserver.observe(event, this.clock());
      const snap = task.boundaryObserver.snapshot();
      task.placement.boundaryViolations = [...task.inheritedViolations,
        ...snap.violations.map((item) => ({ ...item, taskId: task.taskId }))];
      task.placement.boundaryWarnings = snap.warnings;
    }
    if (task.state === TASK_STATES.running
      && task.phase === PHASE_BEFORE_CREATE
      && EXECUTION_EVIDENCE_EVENTS.has(event?.type)) {
      task.phase = PHASE_EXECUTE;
    }
  }

  async observeTask(taskId, options = {}) {
    return await observeTaskFlow(taskId, options, {
      tasks: this.tasks,
      observers: this.observers,
      reviewState: this.reviewState,
      decisions: this.decisions,
      isAborted: () => this.aborted,
      clock: () => this.clock(),
      ensureMonitor: (t) => this.ensureMonitor(t),
    });
  }

  observationSummary(task, at = this.clock()) {
    return observationSummaryFlow(task, at, this.reviewState);
  }

  async #syncTerminalExecutionReceipt(task) {
    if (!task.requestKey || !this.executionControl) return;
    const facts = projectTaskLifecycleFacts(task, { committed: true });
    const nativeStopped = facts.nativeStopped === true;
    const cleanupSettled = facts.cleanupSettled === true;
    await this.executionControl.update((state) => {
      const request = state.requests[task.requestKey];
      if (request?.taskId === task.taskId) {
        request.receipt = {
          state: task.state,
          runId: task.runId,
          endedAt: task.endedAt,
          nativeStopped,
          cleanupSettled,
          ...(facts.stopUnconfirmed ? { stopUnconfirmed: true } : {}),
          ...(facts.persistenceFailed ? { cleanupPersistenceFailed: true } : {}),
          ...(task.cleanupError ? { cleanupErrorCode: task.cleanupError.code } : {}),
        };
      }
    }, this.clock()).catch((cause) => this.deps.logger?.warn?.('TaskBridge could not retain the keyed terminal receipt',
      diagnostic(cause?.message, 160)));
  }

  async #settleLiveTask(task, { initialExit = false } = {}) {
    if (task.settlementAttempt != null) return await task.settlementAttempt;
    if (!initialExit
      && task.cleanupSettled === true
      && task.capacityReleased === true
      && task.finalizedAt !== null
      && (!task.native.started || task.native.settled === true)
      && task.cleanupError?.code !== JOB_CODES.nativeNotStopped
      && task.terminalPersistenceFailed !== true) {
      return true;
    }
    if (initialExit) task.finishing = true;
    task.settling = true;
    let attempt = null;
    attempt = (async () => {
      await Promise.resolve();
      try {
        if (initialExit) {
          this.#clearPreflightDeadline(task);
          releaseQuestionBridge(task, 'dispose', this.deps?.logger);
          if (Array.isArray(task.pendingDecisionOps) && task.pendingDecisionOps.length > 0) {
            await Promise.allSettled(task.pendingDecisionOps);
          }
        } else if (task.native.started === true && !task.capacityReleased && typeof task.native.recheckStop === 'function') {
          let rechecked = { confirmed: false };
          try {
            rechecked = await task.native.recheckStop();
          } catch {
            rechecked = { confirmed: false };
          }
          this.#applyStopProofOutcome(task, rechecked);
        }

        const wasCapacityReleased = task.capacityReleased === true && task.finalizedAt !== null;
        let released = wasCapacityReleased;
        const nativeSettled = initialExit
          ? await this.#ensureNativeSettlement(task)
          : (!task.native.started || task.native.settled === true);

        if (!wasCapacityReleased && (initialExit || !task.preReleasePersisted)) {
          const prePersisted = await this.persistTerminalRecord(task);
          if (prePersisted) {
            task.preReleasePersisted = true;
          } else {
            task.terminalPersistenceFailed = true;
            task.cleanupSettled = false;
            if (!task.cleanupError) {
              task.cleanupError = {
                code: task.historyError?.code ?? JOB_CODES.historyFailed,
                message: 'the pre-release terminal record could not be persisted; workspace lease stays held until persistence recovers',
              };
            }
            await this.#syncTerminalExecutionReceipt(task);
            return false;
          }
          await this.#syncTerminalExecutionReceipt(task);
        }

        if (!wasCapacityReleased && nativeSettled && task.preReleasePersisted) {
          released = await this.finalize(task) === true;
          task.capacityReleased = released;
          if (released) task.cleanupError = null;
          else task.cleanupSettled = false;
        }

        if (initialExit || !wasCapacityReleased || task.terminalPersistenceFailed === true || !task.cleanupSettled) {
          const persisted = await this.persistTerminalRecord(task);
          task.terminalPersistenceFailed = persisted !== true;
          task.cleanupSettled = persisted === true && task.capacityReleased === true;
          await this.#syncTerminalExecutionReceipt(task);
        }
        return task.cleanupSettled === true;
      } finally {
        task.settling = false;
        if (task.settlementAttempt === attempt) task.settlementAttempt = null;
        if (initialExit) {
          task.finishing = false;
          task.settle(task.cleanupSettled === true);
          releaseMonitor(task, () => this.clock());
        }
      }
    })();
    task.settlementAttempt = attempt;
    return await attempt;
  }

  async finishTask(task) {
    await this.#settleLiveTask(task, { initialExit: true });
  }

  async persistTerminalRecord(task) {
    const entry = this.reviewState.get(task.taskId) ?? null;
    if (entry !== null && (entry.state === REVIEW_PERSISTENCE_STATES.saving || entry.state === REVIEW_PERSISTENCE_STATES.timedOut)) {
      await raceOutcome(entry.done, HISTORY_WRITE_TIMEOUT_MS);
    }
    const current = this.reviewState.get(task.taskId) ?? null;
    const stored = await this.#confirmedAcceptanceOnDisk(task.taskId).catch(() => null);
    const preserveAcceptance = (current !== null && current.state === REVIEW_PERSISTENCE_STATES.saved)
      || stored !== null
      || task.hostAcceptance !== null;
    if (preserveAcceptance) {
      const view = this.view(task, { internal: true });
      attachContinuationProof(view, task);
      if (this.history !== null && typeof this.history.update === 'function') {
        try {
          await this.history.update(task.taskId, (row) => {
            const next = { ...view };
            next.hostAcceptance = row?.hostAcceptance ?? task.hostAcceptance ?? stored;
            if (row?.placement?.promotion && next.placement && !next.placement.promotion) {
              next.placement = { ...next.placement, promotion: row.placement.promotion };
            }
            return next;
          });
          task.historyError = null;
          task.historySavedAt = Date.now();
          return true;
        } catch { /* fall through */ }
      }
      if (task.hostAcceptance === null && stored !== null) task.hostAcceptance = stored;
    }
    return await this.persistHistory(task);
  }

  async #confirmedAcceptanceOnDisk(taskId) {
    const history = this.history;
    if (history === null || typeof history.load !== 'function') return null;
    const rows = await history.load();
    const row = Array.isArray(rows) ? rows.find((entry) => entry?.taskId === taskId) : undefined;
    return row?.hostAcceptance ?? null;
  }

  async persistHistory(task) {
    const history = this.history;
    if (history === null || history === undefined || typeof history.save !== 'function') return true;
    try {
      const view = this.view(task, { internal: true });
      if (task.state === TASK_STATES.awaitingHostVerification && task.finalizedAt !== null && task.native.settled) {
        view.nativeStopped = true;
      }
      attachContinuationProof(view, task);
      await boundedHistorySave(history, view, HISTORY_WRITE_TIMEOUT_MS);
      task.historyError = null;
      task.historySavedAt = Date.now();
      return true;
    } catch (error) {
      task.historyError = {
        code: typeof error?.code === 'string' ? error.code : JOB_CODES.historyFailed,
        message: diagnostic(error?.message ?? error, 300),
      };
      task.historySavedAt = null;
      return false;
    }
  }

  async storedTaskRow(taskId, connectionId) {
    const history = this.history;
    if (history === null || history === undefined || typeof history.load !== 'function') return null;
    const requested = typeof taskId === 'string' ? taskId.trim() : '';
    const caller = typeof connectionId === 'string' && connectionId !== '' ? connectionId : null;
    if (requested === '' || caller === null) return null;
    let rows;
    try {
      rows = await history.load();
    } catch (error) {
      throw new JobError(JOB_CODES.historyFailed, 'the stored task history could not be read', {
        code: typeof error?.code === 'string' ? error.code : 'HISTORY_UNREADABLE',
      });
    }
    const row = Array.isArray(rows) ? rows.find((entry) => entry?.taskId === requested) : undefined;
    if (row === undefined && this.executionControl !== null) {
      const start = await this.executionControl.read((state) => Object.values(state.requests)
        .find((entry) => entry.taskId === requested && entry.owner === caller
          && entry.at + REQUEST_RETENTION_MS > this.clock()));
      if (start && !start.refusal) {
        return {
          taskId: requested, connectionId: caller, createdAt: start.at,
          ...(start.receipt ? { ...start.receipt, phase: 'submission-receipt-only' }
            : start.resolution ? { state: 'cancelled', phase: 'submission-retired', nativeStopped: true, cleanupSettled: true, endedAt: start.resolution.at }
              : { state: 'interrupted', phase: 'submission-unconfirmed' }),
        };
      }
    }
    if (row === undefined || typeof row.connectionId !== 'string' || row.connectionId === ''
      || row.connectionId !== caller) return null;
    return row;
  }

  historyViewOf(row) {
    const view = structuredClone(row);
    delete view.prompt;
    view.hostAcceptance = row.hostAcceptance ?? null;
    view.reviewPersistence = reviewPersistenceView(this.reviewState, row);
    view.source = 'history';
    view.selfApproved = false;
    view.reviewPolicy = view.reviewPolicy ?? view.effective?.worker?.reviewPolicy ?? null;
    const historicalFacts = projectHistoricalLifecycleFacts(view);
    if (historicalFacts.nativeStopped !== null) view.nativeStopped = historicalFacts.nativeStopped;
    if (historicalFacts.cleanupSettled !== null) view.cleanupSettled = historicalFacts.cleanupSettled;
    if (historicalFacts.stopUnconfirmed) view.stopUnconfirmed = true;
    if (historicalFacts.persistenceFailed) view.cleanupPersistenceFailed = true;
    view.recovery = recoveryGuidanceOf(view);
    view.verificationConclusion = deriveVerificationConclusion(view);
    view.evidence = historyEvidenceOf(view);
    return redactDeep(view);
  }

  async recordHistoricalReview(target, decision, note, waitMs, completionSummary = undefined, options = undefined) {
    return await recordHistoricalReviewFlow(target, decision, note, waitMs, completionSummary, options, this.#reviewCaps());
  }

  async rememberConversation(task, placement = task.execution?.conversation ?? null, options = {}) {
    const store = this.deps?.sessionStore ?? null;
    if (store === null || store === undefined || placement === null) return;
    const isolation = task.effective?.worker?.isolation ?? null;
    const identity = continuationIdentityOf(task, placement, isolation);
    task.continuationIdentityWritten = identity;
    const allowCredentialUpdate = options.allowCredentialUpdate === true;
    try {
      const saved = await rememberSession(store, {
        workspaceId: placement.workspaceId,
        workspaceCreated: allowCredentialUpdate && placement.workspaceCreated === true,
        sessionId: placement.sessionId,
      }, {
        taskId: task.taskId,
        sourcePath: task.sourcePath,
        executionPath: task.executionPath,
        isolation,
        slotId: task.placement?.slotId ?? null,
        agentTeams: task.agentTeams ?? null,
        ...(task.effective?.worker?.reviewPolicy ? { reviewPolicy: task.effective.worker.reviewPolicy } : {}),
        ...(Number.isSafeInteger(task.effective?.worker?.trustedAuthRevision)
          ? { trustedAuthRevision: task.effective.worker.trustedAuthRevision } : {}),
      });
      task.conversationSaved = saved;
      task.conversationError = null;
    } catch (error) {
      task.conversationSaved = false;
      task.conversationError = {
        code: typeof error?.code === 'string' ? error.code : 'CONVERSATION_SAVE_FAILED',
        message: diagnostic(error?.message ?? error, 300),
      };
    }
  }

  async cancel(taskId, reason = 'request', options = {}) {
    const task = this.tasks.get(taskId);
    if (task === undefined) {
      const owner = typeof options?.connectionId === 'string' && options.connectionId !== '' ? options.connectionId : null;
      const row = await this.#findHistoryRow(taskId, owner);
      if (row && isHistoryRowStopUnconfirmed(row)) {
        const reconciled = await this.reconcileTaskStop(taskId, { owner: owner ?? row.connectionId });
        return this.historyViewOf(reconciled.row ?? row);
      }
      throw new JobError(JOB_CODES.taskNotFound, 'no such task', { taskId });
    }
    if (TERMINAL.has(task.state)) {
      if (task.finishing === true || task.settlementAttempt != null) {
        task.cancelRequested = true;
        task.cancelledBy = task.cancelledBy ?? reason;
        await this.#awaitBoundedSettlement(task);
      }
      if (task.finishing !== true && task.settlementAttempt == null
        && (!task.cleanupSettled
          || task.cleanupError?.code === JOB_CODES.nativeNotStopped
          || (task.native.started === true && task.native.settled !== true)
          || task.terminalPersistenceFailed === true)) {
        await this.reconcileTaskStop(taskId, { owner: task.connectionId });
      }
      return this.view(task);
    }
    this.abortTask(task, reason);
    await Promise.race([
      task.settled ?? Promise.resolve(),
      new Promise((resolvePromise) => { setTimeout(resolvePromise, SETTLE_TIMEOUT_MS).unref?.(); }),
    ]);
    return this.view(task);
  }

  #assertRecordNotBeingRemoved(taskId) {
    if (this.cleanupIds.has(taskId)) {
      throw new JobError(JOB_CODES.taskNotFound, 'task record is being removed; refresh and retry', { taskId });
    }
  }

  cleanupPromotionState(row, repoDir) {
    return this.placementFor('isolated').readPromotionStateSync(row, repoDir, true);
  }

  isTaskSettledForCleanup(taskId) {
    return this.tasks.get(taskId)?.cleanupSettled === true;
  }

  reserveCleanupIds(taskIds) {
    for (const id of taskIds) this.cleanupIds.add(id);
    return () => { for (const id of taskIds) this.cleanupIds.delete(id); };
  }

  forgetCleanedRecords(taskIds) {
    for (const id of taskIds) {
      this.tasks.delete(id);
      this.reviewState.delete(id);
    }
  }

  get(taskId, options = {}) {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new JobError(JOB_CODES.taskNotFound, 'no such task', { taskId });
    return this.view(task, options);
  }

  list(options = {}) {
    const out = [];
    for (const task of this.tasks.values()) {
      if (options.connectionId !== undefined && task.connectionId !== options.connectionId) continue;
      out.push(this.view(task));
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  view(task, options = {}) {
    const effective = task.effective === null ? null : {
      worker: { ...task.effective.worker },
      conversation: { ...task.effective.conversation },
      monitoring: { ...(task.effective.monitoring ?? MONITORING_DEFAULTS) },
      ...(task.effective.isolation ? { isolation: structuredClone(task.effective.isolation) } : {}),
      provenance: task.effective.provenance,
    };
    const lifecycle = projectTaskLifecycleFacts(task, { internal: options.internal === true });
    const view = {
      taskId: task.taskId,
      ...(task.runId ? { runId: task.runId } : {}),
      ...(task.managedRun === true ? { managedRun: true } : {}),
      ...(Array.isArray(task.notices) && task.notices.length > 0 ? { notices: [...task.notices] } : {}),
      state: lifecycle.state,
      title: task.title ?? taskTitle(null, task.prompt),
      phase: task.phase,
      createdAt: task.createdAt,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      sourcePath: task.sourcePath,
      workspacePath: task.executionPath ?? task.sourcePath,
      executionWorkspacePath: task.executionPath,
      isolation: effective === null ? null : effective.worker.isolation,
      reviewPolicy: effective === null ? null : (effective.worker.reviewPolicy ?? null),
      ...(Number.isSafeInteger(effective?.worker?.trustedAuthRevision)
        ? { trustedAuthRevision: effective.worker.trustedAuthRevision } : {}),
      ...(task.redispatchFromTaskId ? { redispatchFromTaskId: task.redispatchFromTaskId } : {}),
      ...(task.placement?.mode === 'isolated' ? { placement: structuredClone(task.placement) } : {}),
      connectionId: task.connectionId,
      grantId: null,
      authorization: 'switch',
      effective,
      route: task.route === null ? null : {
        providerId: effective === null ? null : effective.worker.providerId,
        providerRoute: task.route.providerRoute,
        model: task.route.model,
        reasoningEffort: task.route.reasoningEffort,
      },
      baseline: task.baseline,
      diff: task.diff,
      execution: task.execution === null ? null : {
        workspacePath: task.execution.workspacePath ?? task.executionPath,
        outcome: task.execution.outcome,
        text: task.execution.text,
        ...(typeof task.execution.finalText === 'string' && task.execution.finalText !== '' ? { finalText: task.execution.finalText } : {}),
        reasoningOnly: task.execution.reasoningOnly,
        usage: task.execution.usage,
        turnEnd: task.execution.turnEnd,
        agentId: task.execution.agentId,
        sessionId: task.execution.sessionId,
        selection: task.execution.selection ?? null,
        maxTokens: task.execution.maxTokens ?? null,
        ...(task.execution.outputBudget ? { outputBudget: task.execution.outputBudget } : {}),
        conversation: task.execution.conversation ?? null,
        ...(task.execution.verification === undefined ? {} : { verification: task.execution.verification }),
        ...(task.execution.handoff === undefined ? {} : { handoff: task.execution.handoff }),
        ...(Array.isArray(task.execution.observedFailures) && task.execution.observedFailures.length > 0
          ? { observedFailures: task.execution.observedFailures } : {}),
        cancelCause: task.execution.cancelCause,
        error: task.execution.error,
        ...(task.execution.nativeReview ? { nativeReview: task.execution.nativeReview } : {}),
        ...(task.execution.policyErrorCode ? { policyErrorCode: task.execution.policyErrorCode } : {}),
        ...(task.execution.policyFailure ? { policyFailure: task.execution.policyFailure } : {}),
        team: task.execution.team ?? null,
      },
      conversation: task.execution?.conversation ?? null,
      continueFromTaskId: task.continueFromTaskId ?? null,
      ...(typeof task.planNodeId === 'string' && task.planNodeId !== '' ? { planNodeId: task.planNodeId } : {}),
      ...(typeof task.parentNodeId === 'string' && task.parentNodeId !== '' ? { parentNodeId: task.parentNodeId } : {}),
      ...(typeof task.goalDescription === 'string' && task.goalDescription !== '' ? { goalDescription: task.goalDescription } : {}),
      conversationSaved: task.conversationSaved,
      conversationError: task.conversationError,
      error: task.error,
      cancelledBy: task.cancelledBy,
      ...lifecycleStopFields(task, lifecycle),
      ...(task.stopEvidence && task.stopEvidence.confirmed === false ? { stopEvidence: { ...task.stopEvidence } } : {}),
      permission: permissionViewOf(task),
      question: this.questionView(task),
      approval: task.execution?.approval ?? null,
      agentTeams: task.agentTeams ?? null,
      agentTeamsOrigin: teamOriginOf(task),
      team: task.execution?.team ?? null,
      activity: activityViewOf(task, () => this.clock()),
      ...(task.taskScope ? { taskScope: task.taskScope } : {}),
      ...(task.scopeEvaluation ? { scopeEvaluation: task.scopeEvaluation } : {}),
      ...(this.decisions !== null ? { decisions: this.decisions.taskDecisionSummary(task.taskId) } : {}),
      hostAcceptance: task.hostAcceptance,
      reviewPersistence: reviewPersistenceView(this.reviewState, task),
      selfApproved: false,
    };
    view.recovery = recoveryGuidanceOf(view);
    view.verificationConclusion = deriveVerificationConclusion(view);
    if (options.includePrompt === true) view.prompt = redactText(task.prompt);
    return redactDeep(view);
  }

  #prune() {
    if (this.tasks.size <= MAX_RETAINED_TASKS) return;
    const terminal = [...this.tasks.values()]
      .filter((task) => TERMINAL.has(task.state) && task.cleanupSettled)
      .sort((a, b) => (a.endedAt ?? a.createdAt) - (b.endedAt ?? b.createdAt));
    for (const task of terminal) {
      if (this.tasks.size <= MAX_RETAINED_TASKS) break;
      this.tasks.delete(task.taskId);
    }
  }

  async dispose() {
    this.aborted = true;
    for (const verification of this.hostVerificationExecutions.values()) verification.controller.abort();
    for (const registration of [...this.observers]) {
      try { registration.controller.abort(); } catch { /* noop */ }
    }
    this.observers.clear();
    let count = 0;
    for (const task of this.tasks.values()) {
      releaseMonitor(task, () => this.clock());
      if (TERMINAL.has(task.state)) {
        releaseQuestionBridge(task, 'dispose', this.deps?.logger);
        continue;
      }
      this.abortTask(task, 'dispose');
      releaseQuestionBridge(task, 'dispose', this.deps?.logger);
      count += 1;
    }
    await Promise.race([
      Promise.allSettled([...this.tasks.values()].map((task) => task.settled)),
      new Promise((resolvePromise) => { setTimeout(resolvePromise, SETTLE_TIMEOUT_MS).unref?.(); }),
    ]);
    if ([...this.tasks.values()].every((task) => !task.native.started || task.native.settled)) {
      this.locks.releaseAll();
    }
    this.aborted = true;
    return count;
  }
}
