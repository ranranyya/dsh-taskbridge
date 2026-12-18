// Job engine: the only component that can turn a request into model work.
//
// The local delegation switch gates admission. The engine resolves the source
// and effective settings, reserves a concurrency slot, and locks and audits the
// source checkout before confirming the worker route and starting the agent.
//
// A job that completes is NOT accepted. It becomes `awaiting-host-review`, and
// the host decides. Nothing in this module can mark a job approved.
//
// Race discipline. A start is not atomic: it awaits path resolution, settings,
// the provider registry, the audit and routing. Two rules
// apply to every one of those awaits.
//
//  1. They are *guarded*: raced against the task's own abort signal and against
//     its deadline, so a native service that never settles cannot hold a start,
//     its concurrency slot or its leases forever.
//  2. They are followed by `assertLive`, which re-checks three independent
//     facts: the plugin is not disposed, the task's controller is not aborted,
//     and delegation is still enabled.
//
// The task record (with its controller and its creation sequence) exists before
// the first await and counts towards `maxParallelism` from that moment. The slot
// decision is ordered by that sequence, so two concurrent starts cannot both
// believe they hold the free slot: the older one is admitted, the newer one is
// refused. Admission failures release the slot and the workspace lease.
//
// Terminal states. Exactly one terminal state is recorded per task, and the first
// one wins: {@link markTerminal} is the only writer, so a late promise, a late
// review result or a second failure can never revive or overwrite a task that has
// already ended. Cancellation is checked before a deadline for the same reason —
// an operator who cancelled did ask to stop, and reporting a timeout instead
// would misattribute the outcome.
//
// Phases. A phase is what the task is doing now, and every terminal branch publishes
// the phase matching the state it recorded (`failed`, `cancelled`,
// `awaiting-host-review`). `execute` is published only from the executor's own
// recognised event ({@link onExecutionEvent}): a pending native create is not
// execution, and no late event overwrites `awaiting-permission` or a terminal phase.
//
// Cleanup. The workspace lease and concurrency slot are released in
// {@link finalize}, which is idempotent and runs on
// every exit path — successful completion, cancellation, timeout, failure and an
// admission refusal alike. The one thing it refuses to do is release the workspace
// (or the slot) of a task whose native executor has not yet confirmed that it
// stopped: freeing a workspace that is still being mutated would hand it to the
// next job while the previous one is writing. When that happens the leases stay
// held, the slot stays occupied and the refusal is recorded as `cleanupError` on
// the task record, so it is visible rather than silent. The task's settlement
// promise resolves only once finalize has finished, so `cancel()` returning means
// the capacity it described has actually been returned (or the refusal has been
// recorded), not merely that the state was written.

import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { DEFAULT_AGENT_TEAMS_FOR_NEW_TASKS, defaultSettings, FULL_WORKER_SANDBOX_MODE, LIMITS, MONITORING_DEFAULTS, WORKSPACE_WRITE_SANDBOX_MODE } from '../config/defaults.js';
import { redactDeep, redactText } from '../config/redact.js';
import { resolveEffectiveConfig, resolveWorkerSandboxMode } from '../config/settings.js';
import { CHECKPOINTS, TaskMonitor, isPublicReason, terminalReason } from './activity.js';
import { resolveRoute } from '../model/routing.js';
import { PROVIDER_SET_CODES, managedProvidersOf } from '../model/providers.js';
import { RUN_OUTCOMES, RunError, SessionPlacementRefusal, diagnostic, runAgent } from '../runtime/agent-runner.js';
import { inspectWorkspaceNativeActivity } from '../runtime/native-resume-guard.js';
// Legacy per-call permission approval is retired in TaskBridge 2.0; native DSH Auto Review
// handles routine tool risk without host wakeups.
const PERMISSION_CHANNEL_RETIRED = 'PERMISSION_CHANNEL_RETIRED';
import { QuestionBridge, QuestionError, QUESTION_CODES } from '../runtime/questions.js';
import { rememberSession, SESSION_CODES } from '../runtime/session-placement.js';
import {
  continuationIdentityOf,
  isPathDigest,
  pathDigest,
  recordedDirectoryIs,
  recordedPathIsMasked,
  sameRecordedDirectory,
} from './continuation-identity.js';
import { taskTitle } from './title.js';
import { MAX_PLAN_DEPTH } from './plan-store.js';
import { buildWorkerPrompt } from '../runtime/worker-prompt.js';
import { AUDIT_CODES, captureBaseline, captureContentSnapshot, captureDiff, compareContentSnapshots, probeRepository } from '../workspace/audit.js';
import { LOCK_CODES, WorkspaceError, resolveWorkspacePath } from '../workspace/locks.js';
import { checkoutConfirmation, checkoutPreflight } from '../workspace/preflight.js';
import { BoundaryObserver, PLACEMENT_CODES, PlacementError, SlotPool, createPlacement } from '../workspace/placement/index.js';
import { validateSealedVerificationBinding } from '../workspace/placement/review-diff.js';
import { readdir as readSlotRoot } from 'node:fs/promises';
import { managedStoreMetadata, collectExpiredCandidates } from '../workspace/placement/carry-and-env.js';
import { fallbackSlotRoot } from '../workspace/placement/store.js';
import { withWorkerProcessOwnership } from '../workspace/placement/slots.js';
import { ensureStore, locateRepoDir } from '../workspace/placement/store.js';
import { tryArchiveHostSession } from './record-cleanup.js';
import {
  REVIEW_NOTE_MAX_CHARS,
  normalizeReviewNote,
  reviewNoteLength,
  reviewNoteOverflow,
} from './review-note.js';
import { TASK_DESCRIPTION_FIELDS, canonicalTaskDescription } from './task-descriptions.js';
import { executionIdentity, managedLeaseOwner, VERIFIED_OWNER, REQUEST_RETENTION_MS, validExecutionId } from './execution-control.js';
import { deferProviderProbe, isProviderBlocked } from '../runtime/provider-failure.js';
import { captureBaselineConfigSnapshot } from '../runtime/verification-policy.js';
import {
  canVerifyOnHost, executeHostVerificationPlan, executeVerificationPlan, normalizeVerificationPlan,
  validateVerificationPlanPolicy, verificationEnvironmentFor,
} from '../runtime/verification.js';
import {
  DecisionStore,
  DecisionStoreError,
  DECISION_CODES,
  DECISION_STATUSES,
} from './decision-store.js';
import {
  normalizeTaskScope,
  evaluateTaskScope,
  TaskScopeError,
  TASK_SCOPE_CODES,
} from '../workspace/task-scope.js';

/** Task lifecycle states. `awaiting-host-review` is terminal for this plugin. */
/** Server-internal marker proving a task was submitted by RunCoordinator, not an external caller. */
export const MANAGED_RUN_MARKER = Symbol('taskbridge.managedRun');
export const MANAGED_RUN_SANDBOX_CEILING = Symbol('taskbridge.managedRunSandboxCeiling');
export const MANAGED_RUN_PLACEMENT = Symbol('taskbridge.managedRunPlacement');

export const TASK_STATES = Object.freeze({
  pending: 'pending',
  running: 'running',
  awaitingHostVerification: 'awaiting-host-verification',
  awaitingHostReview: 'awaiting-host-review',
  failed: 'failed',
  cancelled: 'cancelled',
});

/** Terminal states: a task in one of these may not be driven again. */
const TERMINAL = new Set([TASK_STATES.awaitingHostVerification, TASK_STATES.awaitingHostReview, TASK_STATES.failed, TASK_STATES.cancelled]);

/** States that occupy a concurrency slot. */
const LIVE = new Set([TASK_STATES.pending, TASK_STATES.running]);

/** Job-level refusal codes. */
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
  // The checkout is held by another task, review or verification.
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
  // Distinct from `noOutput`: the model was asked and stopped because it ran out
  // of its own output budget. The task may still have produced a change, so the
  // budget is reported instead of being dressed up as a provider error.
  outputTruncated: 'JOB_OUTPUT_TRUNCATED',
  // Native session gate blocked execution (e.g. archived session or another pre-step gate).
  sessionBlocked: 'JOB_SESSION_BLOCKED',
  failed: 'JOB_FAILED',
  nativeNotStopped: 'JOB_NATIVE_NOT_STOPPED',
  historyFailed: 'JOB_HISTORY_FAILED',
  // Session placement refused: this harness cannot group the run into a DSH
  // Workspace, or could not create/resume the Workspace's session. A specific
  // `SESSION_*` code is carried in `details.session`.
  conversationUnavailable: 'JOB_CONVERSATION_UNAVAILABLE',
  // A `continueFromTaskId` follow-up was requested and cannot be honoured. Always
  // fail-closed: the run is refused rather than turned into a new conversation the
  // caller did not ask for. `details.session` carries the specific `SESSION_*` code.
  continuationRefused: 'JOB_CONTINUATION_REFUSED',
  // Host review (delivery acceptance). These are refusals of the REVIEW verb, not new
  // task states: the task keeps `awaiting-host-review` and its underlying outcome.
  //  * notReviewable: the task is not waiting for review (still running, failed,
  //    cancelled, interrupted, or already has a DIFFERENT recorded decision);
  //  * invalid: the decision/note did not pass the closed vocabulary or the bound;
  //  * notPersisted: the decision was made but could not be written to history, so the
  //    caller is TOLD it was not saved instead of being told it succeeded.
  reviewNotReviewable: 'JOB_REVIEW_NOT_REVIEWABLE',
  reviewInvalid: 'JOB_REVIEW_INVALID',
  reviewNotPersisted: 'JOB_REVIEW_NOT_PERSISTED',
  descriptionInvalid: 'JOB_DESCRIPTION_INVALID',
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
  slotUnavailable: PLACEMENT_CODES.slotUnavailable,
  decisionBlocking: 'JOB_DECISION_BLOCKING',
  taskScopeInvalid: TASK_SCOPE_CODES.invalid,
  taskScopeViolation: TASK_SCOPE_CODES.violation,
});

/**
 * Bound on preflight before a task's own execution budget is known.
 *
 * Preflight is admission work: path resolution, routing, the source lock and
 * provider leases. It must be bounded, or a hung native
 * service would hold a concurrency slot and a workspace lease forever. This is a
 * FIXED internal bound and deliberately not the operator's old `worker.timeoutSeconds`:
 * that field no longer limits a run, so it must not quietly limit admission either.
 *
 * Once the effective snapshot is resolved, {@link JobEngine#start} re-arms the
 * deadline from `executionTimeoutSeconds` — `null` by default, in which case there is
 * NO deadline at all for the run itself. An admission that never reaches that point
 * keeps this bound.
 */
const DEFAULT_PREFLIGHT_TIMEOUT_MS = 30 * 60 * 1000;

/** How long cancel/dispose wait for a task to observe its cancellation. */
const SETTLE_TIMEOUT_MS = 5000;

/**
 * How far a task's recorded start may be from the engine's own clock and still be used.
 *
 * A task record can come from a different time base than the engine's `now` seam (a
 * restored record, or a test with an injected clock). Beyond this distance the recorded
 * start is not an elapsed time but two clocks that disagree, so the engine stamps its
 * OWN instant when the run really starts — the same rule the monitor applies to silence.
 */
const MAX_PLAUSIBLE_START_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * Bound on waiting for a native executor to confirm that it stopped.
 *
 * {@link finalize} will not hand back a concurrency slot or a workspace lease
 * while the executor this task started may still be writing, so the wait has to
 * be bounded: an executor that never settles must cost a recorded refusal
 * (`cleanupError`), not a slot retained forever with no evidence. The bound
 * matches the window `cancel()` and `dispose()` use, so a caller that observed
 * either of those already waited at least as long as this gate can take.
 */
const NATIVE_SETTLE_TIMEOUT_MS = SETTLE_TIMEOUT_MS;

/**
 * Bound on one durable history write.
 *
 * The history document is written atomically, but it is still file I/O on a
 * borrowed directory: a wedged filesystem must not keep a terminal task's
 * cleanup (and therefore its workspace lease) pending forever. Exceeding this
 * bound is recorded on the task as `historyError` rather than silently dropped.
 */
const HISTORY_WRITE_TIMEOUT_MS = 5000;

/** Upper bound on retained task records; oldest terminal records go first. */
const MAX_RETAINED_TASKS = 256;

/**
 * The closed vocabulary of host-review decisions.
 *
 * `accepted` is the host saying "I reviewed the delivered evidence and it is right".
 * `changes-requested` is the same review with a different conclusion. Neither is a task
 * state: the run stays `awaiting-host-review`, which is what keeps older clients and a
 * later `continueFromTaskId` follow-up compatible.
 */
export const HOST_REVIEW_STATES = Object.freeze({
  accepted: 'accepted',
  changesRequested: 'changes-requested',
});

/** Bounds on a review note: non-empty for a decision, and never unbounded. */
const REVIEW_NOTE_MAX = REVIEW_NOTE_MAX_CHARS;

/**
 * Where a review decision is in its journey to durable storage.
 *
 * `saving` means "accepted for writing, durability not yet confirmed" — deliberately NOT
 * acceptance: `hostAcceptance` stays null until the store has answered. `failed` is a
 * settled failure a retry may leave. `timed-out` is UNCONFIRMED: the write is still in
 * flight and may yet land, so it is neither failure nor success. A process restart holds
 * no saving state; the disk is the only fact that outlives the process.
 */
export const REVIEW_PERSISTENCE_STATES = Object.freeze({
  none: 'none',
  saving: 'saving',
  saved: 'saved',
  failed: 'failed',
  timedOut: 'timed-out',
});

/**
 * How long ONE review request waits for its durable write.
 *
 * A bound on the REQUEST, never on the write: exceeding it answers "still saving" and
 * leaves the write running, so a slow disk costs a deferred answer instead of a fabricated
 * failure — and the late outcome is what the engine publishes afterwards.
 */
const REVIEW_WRITE_TIMEOUT_MS = HISTORY_WRITE_TIMEOUT_MS;

/** Returned by `raceOutcome` when its bound expired first. */
const REVIEW_OUTCOME_TIMEOUT = Symbol('review-write-timeout');

/** The fixed marker recorded as the reviewer, so a stored decision is not a free name. */
const HOST_REVIEW_BY = 'host-commander';

/**
 * The phase a running task reports while a permission request is outstanding.
 *
 * It is a PHASE, not a state, on purpose: the worker is still running and its
 * workspace slot, lock and execution budget are still its own. Reporting a new
 * `waiting` state would have changed every state contract downstream (terminal
 * sets, cancel rules, history rehydration) to describe something that is not a
 * new lifecycle.
 */
const PHASE_AWAITING_PERMISSION = 'awaiting-permission';
// A distinct phase for a waiting QUESTION, because the two waits need different
// answers and only one of them can grant anything. The task state stays `running`
// either way, so no existing reader has to learn a new lifecycle value.
const PHASE_AWAITING_QUESTION = 'awaiting-question';
const PHASE_EXECUTE = 'execute';

/**
 * The phase a running task reports until its executor demonstrably does work.
 *
 * Every admission step has finished and the runner has been called, but a native
 * create may still be pending (a placement is resolved through the controllers
 * first), so this phase claims only "submitted", never "executing".
 */
const PHASE_BEFORE_CREATE = 'before-create';

/**
 * Session event types that prove the executor itself is working.
 *
 * The durable lifecycle types only: an opened turn, an opened model step and a
 * native tool call/result cannot be produced by a pending create, whereas a
 * streaming delta can arrive empty while a provider is still connecting.
 * @type {ReadonlySet<string>}
 */
const EXECUTION_EVIDENCE_EVENTS = Object.freeze(new Set(['turn/start', 'step/start', 'tool/call', 'tool/result']));

/**
 * The closed vocabulary of reasons one observation may report to a caller.
 *
 * `heartbeat` is in it because the adapter contract names it, but
 * {@link JobEngine#observeTask} never RETURNS it: it means "the internal wait
 * expired with nothing to say", and the documented behaviour is to re-wait once
 * rather than hand the caller a report that carries no information.
 */
export const OBSERVE_TASK_REASONS = Object.freeze({
  heartbeat: 'heartbeat',
  attention: 'attention',
  permission: 'permission',
  // The worker asked a human a question through the native question channel. It is a
  // distinct reason from `permission` because answering it grants NOTHING: the
  // commander answers, and any widening still needs its own approval request.
  question: 'question',
  needsVerification: 'needs-verification',
  ready: 'ready',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
});

/**
 * How long one observation may wait inside the engine, and the internal slice it
 * polls on. The outer bound is a hard part of the contract (an adapter must never
 * hold a request open indefinitely); the slice is an implementation detail that a
 * test narrows to simulate time.
 */
const OBSERVE_WAIT_MS = 25_000;
const OBSERVE_SLICE_MS = 1000;

/**
 * How much of an observation's own bound is kept back when it waits for a review write.
 *
 * An observation must be answerable WITHIN the bound the caller asked for, so the wait for
 * a still-running review write stops this much short of it and leaves room to build and
 * return the answer. Without the margin a wait that used the whole budget would answer
 * after its own deadline, which is exactly the kind of overrun the bounded observation was
 * introduced to remove.
 */
const OBSERVE_REVIEW_SETTLE_MARGIN_MS = 250;

/** Raised for job-level refusals. */
export class JobError extends Error {
  /**
   * @param {string} code - stable machine code.
   * @param {string} message - human-readable explanation.
   * @param {object} [details] - bounded, redacted details.
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'JobError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Task engine. Holds at most a bounded number of live tasks in memory. Terminal
 * records are persisted to an optional `HistoryStore` for review and explicit
 * continuations.
 */
export class JobEngine {
  /**
   * @param {object} deps - native services and plugin components:
   *   `agents`, `agentPresets`, `sessions`, `llm`, `settings`, `locks`,
   *   `runGit`, optional `ensureRoutes` (the entry point's full-snapshot seam:
   *   `(settings) => Promise<Map<publicId, nativeRoute>>`, which publishes the
   *   adapter snapshot *and* registers the native routes in one transaction),
   *   optional `providerRegistry` (`{ ensure(providers) }`, the route-only
   *   registration used as the fallback seam), optional `history` (a
   *   `HistoryStore`), optional `preflightTimeoutMs` (a bound for preflight
   *   steps that run before the worker timeout is known),
   *   `allowLegacyProviderRoutes` (tests only: use the profile id as the native
   *   route when neither seam is present), and the optional observation seams
   *   `now` (a clock returning epoch milliseconds) and `wait(ms, { signal })`
   *   (a bounded sleep), plus `observeSliceMs` (test-only polling slice).
   */
  constructor(deps) {
    this.deps = deps;
    this.settings = deps.settings;
    this.locks = deps.locks;
    this.slotPool = deps?.slotPool instanceof SlotPool ? deps.slotPool : new SlotPool();
    this.slotPool.locks = this.locks;
    this.slotPool.assertNativeIdle = path => this.assertNoConflictingWorkspaceSession(path);
    // The history store projects durable task evidence and marks interrupted
    // records on startup.
    this.history = deps?.history ?? null;
    this.decisions = deps?.decisions ?? (
      typeof deps?.dataDir === 'string' && deps.dataDir.trim() !== ''
        ? new DecisionStore(deps.dataDir, { now: () => this.clock(), logger: deps?.logger })
        : null
    );
    this.executionControl = deps?.executionControl ?? null;
    this.submissions = new Map();
    this.pausedRuns = new Map();
    this.providerBlocks = new Map();
    this.providerProbes = new Map();
    this.runPauseOperations = new Map();
    this.plans = deps?.plans ?? null;
    this.tasks = new Map();
    this.cleanupIds = new Set();
    this.hostVerificationExecutions = new Map();
    this.aborted = false;
    this.sequence = 0;
    this.delegationEnabled = deps?.delegationEnabled === true;
    const configuredPreflight = Number(deps?.preflightTimeoutMs);
    this.preflightTimeoutMs = Number.isFinite(configuredPreflight) && configuredPreflight > 0
      ? configuredPreflight
      : DEFAULT_PREFLIGHT_TIMEOUT_MS;
    // Observation seams. Production leaves both absent and gets the real clock and
    // a real unref'd wait; a test injects a clock and a wait it can advance, so
    // "twenty minutes of silent waiting" costs no wall time and cannot flake. They
    // live on the engine, not on the monitor, because every monitor of every task
    // must read the same time source.
    this.clock = typeof deps?.now === 'function' ? deps.now : Date.now;
    this.observationWait = typeof deps?.wait === 'function' ? deps.wait : undefined;
    // The scheduler seam for the monitors' own self-check timer. Absent in production
    // (the monitor uses the real, unref'd `setTimeout`); a test injects one so the
    // scheduled inspection can be fired deterministically.
    const timers = deps?.timers;
    this.timerSeam = timers !== null && typeof timers === 'object'
      && (typeof timers.setTimeout === 'function' || typeof timers.clearTimeout === 'function')
      ? {
        // EACH seam is passed only when it is a function. A host that injects the scheduler
        // for its own bookkeeping (a recording `setTimeout` with the platform's own
        // `clearTimeout`, or the reverse) must never make one of the two `undefined`: the
        // monitor would then call `undefined` and silently lose the inspection.
        ...(typeof timers.setTimeout === 'function' ? { setTimeout: timers.setTimeout } : {}),
        ...(typeof timers.clearTimeout === 'function' ? { clearTimeout: timers.clearTimeout } : {}),
      }
      : undefined;
    const slice = Number(deps?.observeSliceMs);
    this.observeSliceMs = Number.isFinite(slice) && slice > 0 ? Math.trunc(slice) : OBSERVE_SLICE_MS;
    // Observers currently waiting, so disposal can release them without touching
    // the workers they were only watching.
    this.observers = new Set();
    // One in-flight host-review write per task, plus the state of the last one, so two
    // concurrent identical requests cannot both claim success before the durable write has
    // landed — and so a write that outlived its request can still publish its outcome.
    // Keyed by task id; see {@link beginReviewWrite} for the acceptance rule.
    this.reviewState = new Map();
    // Monotonic token for review writes. Not per task: a token is compared against the
    // entry it belongs to, so a global counter is enough and cannot wrap into confusion
    // with a task's own numbering.
    this.reviewSeq = 0;
  }

  /**
   * Report whether delegation may run at all right now.
   * @returns {{ authorized: boolean, reason: string | null, mode?: 'switch' }} current posture.
   */
  posture() {
    if (this.aborted) return { authorized: false, reason: 'the plugin has been disposed' };
    return this.delegationEnabled === true
      ? { authorized: true, reason: null, mode: 'switch' }
      : { authorized: false, reason: 'delegation is disabled', mode: 'switch' };
  }

  /** Toggle the DSH-side master switch and stop live work when it is disabled. */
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

  /**
   * Start one delegated task.
   *
   * The task record (and its controller) is created before the first await, so
   * the request occupies a concurrency slot from the moment it is accepted and a
   * cancellation can reach it while it is still resolving paths.
   * A preflight deadline is armed at the same moment and cleared on every exit,
   * so a native service that never settles costs a bounded wait instead of a
   * permanent slot.
   *
   * @param {object} request - `workspacePath`, `prompt`, `overrides`,
   *   and optional `continueFromTaskId` (this submission is a follow-up to that named
   *   delegated task and must continue exactly its DSH thread) plus optional
   *   `goalDescription` (<= 2000 Unicode code points, trimmed; refused before side effects).
   * @returns {Promise<object>} the created task view.
   */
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
    let verificationPlan;
    try {
      verificationPlan = normalizeVerificationPlan(request?.verificationPlan);
    } catch (error) {
      throw new JobError('JOB_VERIFICATION_PLAN_INVALID', error.message);
    }
    request = { ...request, verificationPlan };
    if (requestId === undefined) return await this.startTask(request);

    const workspace = typeof request.workspacePath === 'string'
      ? lockKeyOf(resolve(request.workspacePath.trim())) : null;
    const identity = executionIdentity(workspace, request.prompt?.trim?.(),
      request.title?.trim?.() || null, request.goalDescription?.trim?.() || null,
      sanitizeOverrides(request.overrides), request.continueFromTaskId?.trim?.() || null,
      request.planNodeId?.trim?.() || null,
      request.parentNodeId?.trim?.() || null, 'switch',
      runId, request.autoPreflight === true, verificationPlan,
      ...(request.checkoutConfirmation === undefined ? [] : [request.checkoutConfirmation]),
      ...(request.previousStage ? [request.previousStage] : []));
    const key = executionIdentity(owner, requestId);
    const pending = this.submissions.get(key);
    if (pending !== undefined) {
      this.assertSubmissionIdentity(pending, identity);
      return await pending.result;
    }
    const result = this.startKeyedTask(key, identity, owner, request);
    this.submissions.set(key, { identity, result });
    try {
      return await result;
    } finally {
      this.submissions.delete(key);
    }
  }

  assertSubmissionIdentity(record, identity) {
    if (record.identity !== identity) {
      throw new JobError('JOB_REQUEST_ID_CONFLICT', 'requestId was already used with different execution parameters');
    }
  }

  async startKeyedTask(key, identity, owner, request) {
    const now = this.clock();
    const existing = await this.executionControl.read((state) => state.requests[key]);
    if (existing && existing.at + REQUEST_RETENTION_MS > now) {
      this.assertSubmissionIdentity(existing, identity);
      if (existing.refusal) {
        throw new JobError(existing.refusal.code, existing.refusal.message, existing.refusal.details);
      }
      const live = this.tasks.get(existing.taskId);
      if (live !== undefined) return this.view(live);
      const stored = await this.storedTaskRow(existing.taskId, owner);
      if (stored !== null) return this.historyViewOf(stored);
      return { taskId: existing.taskId, state: 'interrupted', phase: 'submission-unconfirmed',
        ...(request.runId === undefined ? {} : { runId: request.runId }) };
    }

    const taskId = `task-${randomUUID()}`;
    let reserved = false;
    return await this.startTask(request, taskId, async () => {
      await this.executionControl.update((state) => {
        state.requests[key] = { identity, owner, taskId, at: now };
      }, now);
      reserved = true;
    }, key).catch(async (error) => {
      // Admission refusals are replayable even after display history is rotated.
      if (reserved) {
        const refusal = this.admissionError(error);
        await this.executionControl.update((state) => {
          if (state.requests[key]?.taskId === taskId) {
            state.requests[key].refusal = { code: refusal.code, message: refusal.message,
              details: redactDeep(refusal.details ?? {}) };
          }
        }, this.clock());
      }
      throw error;
    });
  }

  async reconcileSubmission(owner, taskId, confirmation = undefined) {
    if (!this.executionControl || !validExecutionId(taskId)) {
      throw new JobError('JOB_REQUEST_ID_INVALID', 'a TaskBridge taskId is required');
    }
    const match = await this.executionControl.read((state) => Object.entries(state.requests).find(([, entry]) =>
      entry.owner === owner && entry.taskId === taskId && entry.at + REQUEST_RETENTION_MS > this.clock()));
    if (!match) throw new JobError(JOB_CODES.taskNotFound, 'no such reserved task');
    const [key, reservation] = match;
    const live = this.tasks.get(taskId);
    const known = await this.storedTaskRow(taskId, owner);
    const session = await this.deps.sessionStore?.get(taskId);
    const phase = live?.phase ?? known?.phase ?? 'submission-unconfirmed';
    if (confirmation !== undefined) {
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
    return { taskId, phase, state: live?.state ?? known?.state ?? 'interrupted',
      nativeStopped: live?.native?.settled === true || known?.nativeStopped === true ? true : null,
      sessionId: session?.sessionId ?? known?.sessionId ?? null,
      workspaceId: session?.workspaceId ?? known?.workspaceId ?? null,
      reservedAt: reservation.at };
  }

  async assertRunActive(owner, runId) {
    if (runId === undefined) return;
    await this.executionControl.read(() => undefined);
    this.assertKnownRunActive(owner, runId);
  }

  assertKnownRunActive(owner, runId) {
    const key = executionIdentity(owner, runId);
    const at = this.pausedRuns.get(key) ?? this.executionControl.pausedAt(key);
    if (at !== undefined) {
      throw new JobError('JOB_RUN_PAUSED', 'this run has been paused', { runId });
    }
  }

  async pauseRun(owner, runId) {
    if (!validExecutionId(runId)) throw new JobError('JOB_REQUEST_ID_INVALID', 'runId is invalid');
    if (!this.executionControl) throw new JobError('JOB_EXECUTION_CONTROL_UNAVAILABLE', 'execution control is unavailable');
    const key = executionIdentity(owner, runId);
    const existing = this.runPauseOperations.get(key);
    if (existing) return await existing;
    const at = this.clock();
    this.pausedRuns.set(key, at);
    const operation = this.stopRun(owner, runId, key, at);
    this.runPauseOperations.set(key, operation);
    try {
      return await operation;
    } finally {
      this.runPauseOperations.delete(key);
    }
  }

  isRunPausing(key) {
    return this.runPauseOperations.has(key);
  }

  async captureWorkspaceSnapshot(workspacePath) {
    return await captureContentSnapshot(this.deps, workspacePath);
  }

  async stopRun(owner, runId, key, at) {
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
        const activeTaskIds = initialTasks
          .filter((task) => !task.cleanupSettled || (task.native.started && !task.native.settled))
          .map((task) => task.taskId);
        let record;
        if (previous && previous.resumedAt === undefined) {
          record = previous;
          const mergedIds = new Set(Array.isArray(record.taskIds) ? record.taskIds : []);
          for (const id of activeTaskIds) mergedIds.add(id);
          record.taskIds = [...mergedIds];
        } else {
          record = (state.pauses[key] = {
            at,
            pauseId: randomUUID(),
            taskIds: activeTaskIds,
          });
        }
        const managed = state.runs[key];
        if (managed && managed.status !== 'paused' && managed.status !== 'blocked') {
          managed.pausedFrom = managed.status;
          managed.status = 'paused';
          managed.pauseId = record.pauseId;
          managed.version = (managed.version ?? 1) + 1;
          managed.updatedAt = at;
        }
        return record;
      }, at, { lifecycle: true });
    } finally {
      this.pausedRuns.delete(key);
    }
    this.deps.runCoordinator?.notifyChange?.(key);
    if (pause === null) return { runId, pauseId: null, stopped: false, tasks: [], reason: 'legacy-stop-unconfirmed' };
    if (pause.receipt) return pause.receipt;
    // Re-scan live tasks after persisting the pause so any task that registered right as pause
    // began is also captured and cancelled before declaring native stop confirmed.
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
    const receipt = { runId, pauseId: pause.pauseId,
      stopped: verificationStopped && allTaskIds.every((taskId) => known.get(taskId)?.stopped),
      tasks: [...known.values(), ...allTaskIds.filter((taskId) => !known.has(taskId))
        .map((taskId) => ({ taskId, state: 'unknown', stopped: false }))] };
    if (receipt.stopped) {
      await this.executionControl.update((state) => {
        if (state.pauses[key]?.pauseId === pause.pauseId) state.pauses[key].receipt = receipt;
      }, this.clock(), { lifecycle: true });
      this.deps.runCoordinator?.notifyChange?.(key);
    }
    return receipt;
  }

  hasPendingSubmission(owner, requestId) {
    if (!requestId) return false;
    return this.submissions.has(executionIdentity(owner, requestId));
  }

  liveTask(taskId) {
    return this.tasks.get(taskId) ?? null;
  }

  liveTasksForRun(owner, runId) {
    return [...this.tasks.values()]
      .filter((task) => task.connectionId === owner && task.runId === runId)
      .map((task) => ({
        taskId: task.taskId,
        state: task.state,
        stopped: task.cleanupSettled === true && (!task.native.started || task.native.settled),
      }));
  }

  async markHistoryManagedRun(taskId, owner) {
    if (!this.history || typeof this.history.update !== 'function') return false;
    const row = await this.storedTaskRow(taskId, owner).catch(() => null);
    if (!row || row.managedRun === true) return false;
    await this.history.update(taskId, (latest) => (
      latest.managedRun === true ? latest : { ...latest, managedRun: true }
    )).catch(() => {});
    return true;
  }

  async resumeRun(owner, runId, pauseId) {
    if (!validExecutionId(runId) || !validExecutionId(pauseId)) {
      throw new JobError('JOB_REQUEST_ID_INVALID', 'runId and pauseId are required');
    }
    if (!this.executionControl) throw new JobError('JOB_EXECUTION_CONTROL_UNAVAILABLE', 'execution control is unavailable');
    const key = executionIdentity(owner, runId);
    const hasManagedRun = await this.executionControl.read((state) => Boolean(state.runs[key]));
    if (hasManagedRun && typeof this.deps.runCoordinator?.resume === 'function') {
      return await this.deps.runCoordinator.resume(owner, runId, pauseId);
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
    return { providerId: worker.providerId, model: worker.model,
      state: this.providerProbes.has(key) ? 'probe-running' : failure?.retryAllowedAt > this.clock() ? 'blocked' : 'unknown',
      ...(failure ? { providerFailure: failure } : {}) };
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

  async startTask(request, taskId = undefined, reserve = undefined, requestKey = undefined) {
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
    // A continuation identity that is not a string is a caller bug, refused here
    // rather than coerced: coercing would either name some other task (`String(42)`)
    // or silently drop the request and start a new conversation.
    const rawContinuation = request?.continueFromTaskId;
    if (rawContinuation !== undefined && rawContinuation !== null && typeof rawContinuation !== 'string') {
      throw new JobError(JOB_CODES.continuationRefused, 'continueFromTaskId must be a task id string', {
        requestedType: typeof rawContinuation,
      });
    }
    const continueFromTaskId = typeof rawContinuation === 'string' ? rawContinuation.trim() : '';
    const rawPlanNodeId = request?.planNodeId;
    if (rawPlanNodeId !== undefined && typeof rawPlanNodeId !== 'string') {
      throw new JobError(JOB_CODES.planRefInvalid, 'planNodeId must be a string', {
        field: 'planNodeId',
        requestedType: rawPlanNodeId === null ? 'null' : typeof rawPlanNodeId,
      });
    }
    const planNodeId = typeof rawPlanNodeId === 'string' ? rawPlanNodeId.trim() : '';
    const rawParentNodeId = request?.parentNodeId;
    if (rawParentNodeId !== undefined && typeof rawParentNodeId !== 'string') {
      throw new JobError(JOB_CODES.planRefInvalid, 'parentNodeId must be a string', {
        field: 'parentNodeId',
        requestedType: rawParentNodeId === null ? 'null' : typeof rawParentNodeId,
      });
    }
    const parentNodeId = typeof rawParentNodeId === 'string' ? rawParentNodeId.trim() : '';
    this.assertRecordNotBeingRemoved(continueFromTaskId);
    this.assertRecordNotBeingRemoved(parentNodeId);
    const goal = canonicalTaskDescription(request?.goalDescription, TASK_DESCRIPTION_FIELDS.goal, redactText);
    if (goal.ok === false) {
      throw new JobError(JOB_CODES.descriptionInvalid, goal.refusal.message, {
        field: goal.refusal.field,
        limit: goal.refusal.limit,
        length: goal.refusal.length,
        unit: goal.refusal.unit,
      });
    }
    let taskScope = null;
    try {
      taskScope = normalizeTaskScope(request?.taskScope);
    } catch (error) {
      if (error instanceof TaskScopeError) {
        throw new JobError(JOB_CODES.taskScopeInvalid, error.message, error.details);
      }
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
    task.managedRun = request?.[MANAGED_RUN_MARKER] === true;
    // Kept separate from the submitted prompt so a pending stage can replay the
    // same request identity across an upgrade.
    task.stageAcceptanceCriteria = task.managedRun ? request.stageAcceptanceCriteria : undefined;
    task.requestKey = requestKey;
    task.verificationPlan = request?.verificationPlan ?? null;
    task.title = taskTitle(request?.title, prompt);
    // Frozen before the first await so the task record states, from the moment it
    // exists, whether it starts a conversation or continues one.
    task.continueFromTaskId = continueFromTaskId === '' ? null : continueFromTaskId;
    task.planNodeId = planNodeId === '' ? null : planNodeId;
    task.parentNodeId = parentNodeId === '' ? null : parentNodeId;
    task.goalDescription = goal.value;
    task.taskScope = taskScope;
    task.scopeEvaluation = null;
    this.tasks.set(task.taskId, task);
    this.prune();

    try {
      this.armPreflightDeadline(task, this.preflightTimeoutMs);
      if (reserve !== undefined && this.history !== null) {
        await this.guardPreflight(task, 'submission-checkpoint', () => this.history.save(this.view(task)));
      }
      await this.admit(task, request);
      const handoff = request[MANAGED_RUN_PLACEMENT]?.takeLease;
      if (handoff && task.placement?.mode === 'isolated') {
        await handoff(task.taskId, task.placement);
      }
      if (task.placement?.mode === 'isolated') {
        await this.slotPool.confirmAdmission(dirname(task.placement.slotPath), task.placement.slotId);
        if (handoff) task.slotLeaseOwner = null;
      }
    } catch (error) {
      await this.failAdmission(task, error);
      throw this.admissionError(error);
    } finally {
      this.clearPreflightDeadline(task);
    }

    this.drive(task);
    if (typeof this.settings?.consumeIsolationSwitchNotice === 'function') {
      const notices = await this.settings.consumeIsolationSwitchNotice().catch(() => []);
      if (Array.isArray(notices) && notices.length > 0) {
        task.notices = notices;
      }
    }
    return this.view(task, { includePrompt: true });
  }

  /**
   * Build the pending record. Synchronous on purpose: nothing may await between
   * the caller's request and the existence of a cancellation target.
   * @param {string} prompt - validated prompt text.
   * @param {string} [taskId] - reserved task identity, when present.
   * @returns {object} task record.
   */
  createTask(prompt, taskId = `task-${randomUUID()}`) {
    let settle;
    const settled = new Promise((resolvePromise) => { settle = resolvePromise; });
    this.sequence += 1;
    return {
      taskId,
      // Admission order. The concurrency slot is decided by this number, not by
      // whichever start happens to finish its awaits first.
      sequence: this.sequence,
      state: TASK_STATES.pending,
      phase: 'created',
      createdAt: Date.now(),
      startedAt: null,
      endedAt: null,
      prompt,
      // The task whose DSH thread this submission continues, or null for a new
      // conversation. Frozen at creation: it is what the run does with its session,
      // and it must not be re-read after the first await.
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
      routes: null,
      route: null,
      baseline: null,
      // Exclusive workspace lease held while this task runs, released by {@link releaseLeases}.
      leases: [],
      // The process-local provider-definition lease this task holds, taken before
      // it awaited the route ensure and given back only by {@link finalize}: it is
      // what keeps the served provider set identical for every native model
      // operation of this task, not only the first one.
      providerLease: null,
      providerLeaseReleased: false,
      // Whether this task currently owns a concurrency slot. Set synchronously
      // during admission and cleared only once the slot may legally be reused.
      slotHeld: false,
      diff: null,
      execution: null,
      // Session placement facts for this task: which DSH Workspace group it ran in,
      // whether it started a new conversation or continued the task it named, and
      // whether the identity was saved so a later follow-up can continue it.
      // `conversationError` is recorded rather than thrown, because failing to save
      // a continuation handle must not change the run's outcome.
      conversation: null,
      conversationSaved: null,
      conversationError: null,
      // Admission-only facts for continuing the parent task's native session.
      continuationParent: null,
      continuationRecord: null,
      continuationParentUsage: null,
      // The parent's Agent Teams facts (`teamFactsOf`), read once during continuation
      // admission from the same documents whose ownership was just proven. Admission's
      // effective step decides what may be inherited from them; nothing re-reads history
      // for it. `null` for a task that is not a continuation.
      continuationTeam: null,
      // The frozen Agent Teams decision (`null` when none is applied), WHERE it came from
      // (`request` / `continuation` / `settings-default`) and whether it is the operator's
      // DEFAULT filling an absent choice. The three are kept apart so a record never
      // presents a default as a request, and so the runner can refuse an explicit or
      // inherited choice it cannot apply while still letting the documented OFF default
      // through on an older host.
      agentTeams: null,
      agentTeamsOrigin: null,
      agentTeamsFromDefault: false,
      // The identity map row, read exactly once, and the single durable snapshot the
      // continuation is judged by. Both are admission-only facts; the public task view
      // exposes the resulting execution path and conversation, never the internals.
      continuationIdentity: null,
      error: null,
      cancelRequested: false,
      cancelledBy: null,
      // The preflight deadline: set before the first await so a hung native
      // service cannot retain this task, and re-armed from the effective
      // worker timeout once that is known.
      preflightTimer: null,
      preflightTimedOut: false,
      controller: new AbortController(),
      // Native execution bookkeeping. `started` flips immediately before the
      // runner is called; `settled` flips when the runner's promise resolves,
      // which is where the runner has disposed the handle it knew about. The
      // promise is what {@link finalize} waits on, boundedly, before it releases
      // the leases: a workspace must not be handed to the next job while the
      // previous executor may still be writing to it.
      native: { started: false, settled: false, promise: null },
      // The per-call permission surface of this run. `bridge` is the answerer the
      // runner arms for this task's own Agent (null when the run was not offered
      // one), `pending` is the one request the worker is waiting on (null when
      // nothing is outstanding), and `evidence` is the bounded settled trail the
      // task view and the durable history carry. `pausedExecutionMs` is how much
      // of the execution budget was spent WAITING: it is given back to the run's
      // timer when the request settles, so an approval wait can never be charged
      // to the execution timeout.
      permission: { bridge: null, pending: null, evidence: [], pausedAt: null, pausedExecutionMs: 0 },
      // The ordinary-question surface of this run, deliberately SEPARATE from the
      // permission block: a question can never grant access, so it must not be readable
      // as an approval. `pending` is the one question set the worker is waiting on,
      // `evidence` is the bounded settled trail, and `pausedExecutionMs` is the same
      // account the approval wait keeps: time spent waiting for a human is not work.
      question: { bridge: null, pending: null, evidence: [], pausedAt: null, pausedExecutionMs: 0 },
      // The activity monitor for this run. Created with the task, fed from the
      // runner's `onEvent` hook, and disposed with the task: its counters describe
      // THIS run and must not outlive it. It holds metadata only (counts,
      // timestamps, a tool name and call id), never model text or tool arguments.
      monitor: null,
      // Idempotence latch for {@link finalize}: one promise per task, ever.
      finalizing: null,
      finalizedAt: null,
      // Cleanup that could not be performed, and durable-history outcomes. Both
      // are recorded on the task so a failure is visible instead of swallowed.
      cleanupError: null,
      historyError: null,
      historySavedAt: null,
      // Host acceptance is never granted here; it is the host's own record, and it is
      // published only once the durable write has CONFIRMED it (see `recordHostReview`).
      hostAcceptance: null,
      settled,
      cleanupSettled: false,
      settle(cleanupSettled = true) {
        this.cleanupSettled = cleanupSettled === true;
        settle();
      },
    };
  }

  /**
   * Admit one task: every preflight step, in the fixed order, with a liveness and
   * authorization recheck after each await.
   *
   * Every await goes through {@link guardPreflight}, which races the native call
   * against the task's own cancellation and preflight deadline. That is what
   * makes a hung `settings.read()`, `providerRegistry.ensure()` or
   * a Git audit cost a bounded wait instead of a permanent slot, a
   * permanent lease, or a start that never returns.
   * @param {object} task - pending record.
   * @param {object} request - the start request.
   * @returns {Promise<void>} resolves when the task is fully prepared.
   */
  async admit(task, request) {
    // ---- 1. source workspace -------------------------------------------------
    task.phase = 'workspace';
    const sourcePath = await this.guardPreflight(task, 'workspace', () => resolveWorkspacePath(request?.workspacePath))
      .catch((error) => {
        if (error instanceof WorkspaceError) {
          throw new JobError(JOB_CODES.workspaceRequired, error.message, redactDeep(error.details ?? {}));
        }
        throw error;
      });
    task.sourcePath = sourcePath;
    task.executionPath = sourcePath;
    this.assertLive(task, 'workspace');

    // ---- 2. authorization (local switch) ------------------------------------
    task.phase = 'authorization';
    this.assertLive(task, 'authorization');

    // ---- 2b. a follow-up must be owned by this caller, fail-closed -----------
    // Proven here, where the caller's verified connection identity is known, and
    // before anything about the parent can be described. One call decides the whole
    // chain — ownership, outcome, paths, isolation and the identity map — from a
    // single durable snapshot, so nothing about the parent can reach a caller who has
    // not proven ownership and no later step reads history or the identity map again.
    // Running it here, before settings and the concurrency slot, is what makes a
    // refusal stable: a still-running parent is refused for its own state rather than
    // for a slot it was never entitled to, and the parent's isolation mode is known
    // before any mode is resolved.
    if (task.continueFromTaskId !== null) {
      task.phase = 'continuation';
      await this.assertContinuation(task, sourcePath);
      this.assertLive(task, 'continuation');
    } else if (task.planNodeId !== null || task.parentNodeId !== null) {
      task.phase = 'plan-hierarchy';
      await this.assertPlanHierarchy(task, sourcePath);
      this.assertLive(task, 'plan-hierarchy');
    }

    // ---- 3. one immutable settings snapshot ----------------------------------
    task.phase = 'settings';
    const settings = await this.guardPreflight(task, 'settings', () => this.settings.read());
    this.assertLive(task, 'settings');
    if (!Array.isArray(settings?.providers) || settings.providers.length === 0) {
      throw new JobError(JOB_CODES.noProviders, 'no provider profile is configured', {});
    }

    // ---- 4. effective configuration and the concurrency slot -----------------
    task.phase = 'effective';
    const overrides = sanitizeOverrides(request?.overrides);
    // WHERE the frozen team choice came from: the dispatcher's own per-task value, the
    // chain a follow-up continues, or the operator's new-task default. Recorded so a
    // reader can tell "you asked for this" from "the setting decided this".
    let teamChoiceOrigin = typeof overrides.agentTeams === 'boolean' ? 'request' : null;
    // Whether the frozen choice is the OPERATOR'S DEFAULT filling an absent one. Only that
    // kind may proceed when the host has no agent-teams service: an explicit choice — and
    // a choice inherited from a chain, which the dispatcher did make at some point — is
    // refused instead of silently running under the Session's own mode.
    let teamChoiceFromDefault = false;
    if (task.continuationRecord !== null) {
      const parentIsolation = task.continuationRecord.isolation;
      if (parentIsolation === 'worktree') {
        throw this.continuationRefusal('the named task ran in a legacy isolated worktree and cannot be continued in shared-only mode', {
          continueFromTaskId: task.continueFromTaskId,
          parentIsolation,
          session: SESSION_CODES.continuationUnavailable,
        });
      }
      if (task.continuationWorker) {
        const { providerId, model, reasoningEffort } = task.continuationWorker;
        if (overrides.providerId && overrides.providerId !== providerId || overrides.model && overrides.model !== model) {
          throw this.continuationRefusal('a managed follow-up must keep its parent provider and model', {
            continueFromTaskId: task.continueFromTaskId, session: SESSION_CODES.continuationUnavailable,
          });
        }
        overrides.providerId = providerId;
        overrides.model = model;
        overrides.reasoningEffort = reasoningEffort ?? null;
      }
      const inheritedTeam = task.continuationTeam ?? teamFactsOf(
        task.continuationRecord.agentTeams, null, null,
      );
      if (overrides.agentTeams === undefined && inheritedTeam.inheritable === true) {
        overrides.agentTeams = inheritedTeam.value;
        teamChoiceOrigin = 'continuation';
      }
    }
    // The operator's NEW-TASK default fills an absent choice for a NEW task only.
    //
    // It deliberately does NOT fill a continuation: a follow-up belongs to an existing
    // conversation whose mode the operator may have set in DSH itself, and inventing a
    // choice there would overwrite a live Session's selection with a setting that was
    // never about it. So a continuation with no provable parent decision and no explicit
    // choice stays ABSENT (`null`): no `agentTeams` is sent, the native Session keeps its
    // current value, and the record says the mode was not decided here rather than
    // claiming it was turned off.
    if (typeof overrides.agentTeams !== 'boolean' && task.continuationRecord === null) {
      overrides.agentTeams = operatorTeamDefault(settings);
      teamChoiceOrigin = 'settings-default';
      teamChoiceFromDefault = true;
    }
    let effective;
    try {
      // `agentTeams` is a per-run DSH Session choice, not a settings field: it is frozen
      // on the task below and handed to the runner, and the settings validator must
      // never see it.
      const { agentTeams: teamChoice, ...settingsOverrides } = overrides;
      effective = resolveEffectiveConfig(settings, { projectPath: sourcePath, overrides: settingsOverrides, continuationWorker: task.continuationWorker });
      // Frozen on the task so the view, the run and a later continuation all state the
      // SAME explicit decision. `null` = no choice applied, which the runner reports as
      // "no choice" rather than guessing one.
      task.agentTeams = typeof teamChoice === 'boolean' ? teamChoice : null;
      task.agentTeamsOrigin = task.agentTeams === null ? null : teamChoiceOrigin;
      // Whether that frozen choice is the operator's default rather than something a
      // person decided. The runner needs it to tell "the setting asked for this" (which
      // may proceed unpublished on an older host) from "somebody asked for this" (which
      // must be refused rather than silently ignored).
      task.agentTeamsFromDefault = task.agentTeams !== null && teamChoiceFromDefault === true;
    } catch (error) {
      throw new JobError(JOB_CODES.routingRefused, error?.message ?? 'the effective configuration was refused', {
        cause: error?.code ?? null,
        details: redactDeep(error?.details ?? null),
      });
    }
    const restricted = (task.continueFromTaskId !== null && task.continuationSandboxMode !== FULL_WORKER_SANDBOX_MODE)
      || (task.managedRun && !task.finalConflictResume && request[MANAGED_RUN_SANDBOX_CEILING] !== FULL_WORKER_SANDBOX_MODE);
    const sandboxMode = restricted ? WORKSPACE_WRITE_SANDBOX_MODE : effective.worker.sandboxMode;
    // Continuations preserve the parent's isolation mode rather than switching directories mid-thread.
    const parentIsolation = task.continuationRecord?.isolation;
    if (parentIsolation === 'shared' && effective.worker.isolation !== 'shared') {
      throw this.continuationRefusal('This session edits the source checkout directly. Select shared explicitly to resume it, or submit a new isolated task.', {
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
    // K4 (Spec §8.1): isolated mode requires danger-full-access under unified sourcePath + ceiling resolution.
    // Never silently escalate an explicit global, project, continuation, or managed-run workspace-write cap.
    if (effective.worker.isolation === 'isolated' && sandboxMode !== FULL_WORKER_SANDBOX_MODE) {
      throw new JobError(
        JOB_CODES.isolationRequiresFullAccess,
        'isolated workspace mode requires danger-full-access; update sandbox settings or use shared mode for this repository',
        { isolation: 'isolated', sandboxMode, sourcePath },
      );
    }
    task.effective = effective;
    // The execution budget the RUN gets. `executionTimeoutSeconds === null` is the
    // documented default: an ordinary delegated task has NO total execution
    // deadline, so silence is reported by the monitoring block and never turned
    // into a failure. A number here means the dispatcher explicitly asked for a
    // per-job cap (`overrides.timeoutSeconds`) — the one retained compatibility
    // path — and it is measured from creation, preflight included, exactly as
    // before. `deadlineAt: null` is the explicit "no deadline" fact the view and
    // the preflight gate both read.
    const executionSeconds = effective.worker.executionTimeoutSeconds;
    if (Number.isFinite(executionSeconds) && executionSeconds > 0) {
      task.deadlineAt = task.createdAt + executionSeconds * 1000;
      this.armPreflightDeadline(task, task.deadlineAt - Date.now());
    } else {
      task.deadlineAt = null;
      // Admission still needs a bound of its own (see DEFAULT_PREFLIGHT_TIMEOUT_MS);
      // it bounds STARTUP only and is cleared on every exit from admission.
      this.armPreflightDeadline(task, this.preflightTimeoutMs);
    }
    this.assertLive(task, 'effective');
    await this.guardPreflight(task, 'native-resume-precheck', () =>
      this.assertNoConflictingWorkspaceSession(sourcePath, {
        selfTaskId: task.taskId,
        targetContinuationSessionId: task.continuationRecord?.sessionId ?? null,
        targetContinuationTaskId: task.continueFromTaskId,
      }));
    this.assertLive(task, 'native-resume-precheck');
    // The slot claim and the count happen in one synchronous step, ordered by
    // admission sequence, so two concurrent starts cannot both take the slot.
    // From here the slot is held until {@link finalize} returns it, and finalize
    // does that only after the native executor is confirmed stopped.
    this.reserveSlot(task, effective.worker.maxParallelism);

    // ---- 5. provider routes for the worker, from one snapshot ---------
    task.phase = 'providers';
    // The provider-definition lease is taken *before* the first await of this
    // step, in this same synchronous section. The native adapter serves the latest
    // generation the registry committed for every model operation, so without a
    // hold a settings edit (or another job's catalog read) could swap the served
    // definition between two turns of this task while `task.effective` still names
    // the old one. The hold is released only by {@link finalize}, after the native
    // executor has confirmed it stopped.
    this.leaseProviders(task, settings);
    task.routes = await this.guardPreflight(task, 'providers', () => this.ensureRoutes(
      task.continuationWorker ? { ...settings, worker: effective.worker } : settings));
    this.assertLive(task, 'providers');
    const workerRouteId = this.routeFor(task.routes, effective.worker.providerId, 'worker');
    await this.guardPreflight(task, 'provider-block', () =>
      this.assertProviderAvailable(effective.worker.providerId, effective.worker.model));

    if (!task.continueFromTaskId) {
      const expected = await checkoutConfirmation(sourcePath, task.connectionId);
      if (expected !== (request.checkoutConfirmation ?? null) || (expected && request.autoPreflight)) {
        throw new JobError('JOB_CHECKOUT_CONFIRMATION_REQUIRED',
          'Confirm this linked checkout via delegate_preflight and repeat with checkoutConfirmation.');
      }
    }
    // ---- 6 & 7. workspace placement, locking, and baseline -------------------
    if (effective.worker.isolation === 'isolated') {
      await this.admitIsolatedWorkspace(task, request);
      await this.guardPreflight(task, 'native-resume-locked', () =>
        this.assertNoConflictingWorkspaceSession(task.executionPath, { selfTaskId: task.taskId }));
      this.assertLive(task, 'native-resume-locked');
    } else {
      // Every shared run executes directly in the authorized source workspace (`shared`),
      // held exclusively for the run's duration so two runs in the same directory
      // never collide.
      task.phase = 'source-lock';
      this.acquireSourceLock(task);
      await this.guardPreflight(task, 'native-resume-locked', () =>
        this.assertNoConflictingWorkspaceSession(task.sourcePath, {
          selfTaskId: task.taskId,
          targetContinuationSessionId: task.continuationRecord?.sessionId ?? null,
          targetContinuationTaskId: task.continueFromTaskId,
        }));
      this.assertLive(task, 'native-resume-locked');

      task.phase = 'baseline';
      const checkStatus = request.autoPreflight === true && task.continueFromTaskId === null ? (head, status) => {
        if (status.total === 0) return;
        const preflight = checkoutPreflight(task.executionPath, head, status);
        throw new JobError('JOB_AUTO_PREFLIGHT_BLOCKED', 'workspace preflight blocked submission', { preflight });
      } : undefined;
      let baseline;
      try {
        baseline = await this.guardPreflight(task, 'baseline', () => captureBaseline(this.deps, task.executionPath, checkStatus));
      } catch (error) {
        if (error instanceof JobError) throw error;
        if (error?.code === AUDIT_CODES.notRepositoryRoot) {
          throw new JobError(JOB_CODES.workspaceRequired, error.message, redactDeep(error.details));
        }
        throw new JobError(JOB_CODES.auditUnavailable, error?.message ?? 'the workspace could not be audited', {
          cause: error?.code ?? null,
        });
      }
      this.assertLive(task, 'baseline');
      task.baseline = baseline;
      if (task.verificationPlan !== null) {
        const policy = await this.guardPreflight(task, 'verification-policy', () =>
          validateVerificationPlanPolicy(task.verificationPlan, { workspacePath: task.executionPath }));
        if (!policy.ok) {
          throw new JobError('JOB_VERIFICATION_POLICY_REJECTED', policy.reason, redactDeep(policy));
        }
      }
      if (this.executionControl !== null || task.verificationPlan !== null) {
        task.baselineContent = request.previousStage
          ? await this.guardPreflight(task, 'previous-stage', () => this.assertPreviousStage(task, request.previousStage))
          : await this.guardPreflight(task, 'content-snapshot', () => this.captureCandidate(task));
        if (request[MANAGED_RUN_MARKER] === true && !request.previousStage
          && typeof request.expectedBaselineDigest === 'string' && request.expectedBaselineDigest !== ''
          && task.baselineContent?.digest !== request.expectedBaselineDigest) {
          throw new JobError('JOB_CANDIDATE_DRIFT', 'workspace content drifted from the expected stage baseline before launch', {
            expectedBaseline: request.expectedBaselineDigest,
            currentSnapshot: task.baselineContent?.digest ?? null,
          });
        }
        if (task.baseline && task.baselineContent?.digest) {
          task.baseline.contentDigest = task.baselineContent.digest;
        }
      }
    }

    const ensureAcl = this.deps.ensureWorkspaceAcl;
    if (sandboxMode === WORKSPACE_WRITE_SANDBOX_MODE && typeof ensureAcl === 'function') {
      task.phase = 'workspace-acl';
      await this.guardPreflight(task, 'workspace-acl', () =>
        Promise.resolve(ensureAcl(task.executionPath, {
          logger: this.logger,
          signal: task.controller.signal,
        })).catch((error) => {
          if (task.controller.signal.aborted) throw error;
          return undefined;
        }));
      this.assertLive(task, 'workspace-acl');
    }

    // ---- 8. worker route, frozen on the task ---------------------------------
    task.phase = 'worker-route';
    let route;
    try {
      route = await this.guardPreflight(task, 'worker-route', () => resolveRoute(this.deps, {
        providerId: effective.worker.providerId,
        providerRoute: workerRouteId,
        model: effective.worker.model,
        reasoningEffort: effective.worker.reasoningEffort,
      }, { signal: task.controller.signal }));
    } catch (error) {
      if (error instanceof JobError) throw error;
      throw new JobError(JOB_CODES.routingRefused, error?.message ?? 'the route could not be confirmed', {
        cause: error?.code ?? null,
        details: redactDeep(error?.details ?? null),
      });
    }
    this.assertLive(task, 'worker-route');
    task.route = route;

    // ---- 9. last preflight gate before any native create ---------------------
    task.phase = 'admitted';
    this.assertLive(task, 'admitted');
  }

  /**
   * Await one preflight step under cancellation and the preflight deadline.
   *
   * The await is what a native service can hang on, so it is the await that gets
   * a bound. When the race loses, its result is discarded.
   * @param {object} task - pending record.
   * @param {string} phase - the step being awaited.
   * @param {() => Promise<unknown>} start - thunk producing the native call.
   * @returns {Promise<unknown>} the native call's value.
   */
  async guardPreflight(task, phase, start) {
    const signal = task.controller.signal;
    if (signal.aborted) throw this.preflightAbort(task, phase);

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
        // A slow prepare can win a lease after the outer admission deadline.
        if (phase === 'placement') {
          void promise.then(async (result) => {
            if (result?.facts?.mode !== 'isolated' || task.reusingRunSlot) return;
            await this.placementFor('isolated').release(result.facts, task.pendingLeaseOwner ?? task.taskId, {
              sourcePath: task.sourcePath,
            });
          }).catch(() => {});
        }
        throw this.preflightAbort(task, phase);
      }
      if (raced.kind === 'error') throw raced.error;
      return raced.value;
    } finally {
      signal.removeEventListener?.('abort', onAbort);
    }
  }

  /**
   * Map a preflight race loss onto the reason it was lost.
   * @param {object} task - pending record.
   * @param {string} phase - the step that was abandoned.
   * @returns {JobError} refusal to throw.
   */
  preflightAbort(task, phase) {
    if (this.aborted) {
      return new JobError(JOB_CODES.disposed, 'the plugin was disposed while the task was starting', { phase });
    }
    if (task.preflightTimedOut === true) {
      return new JobError(JOB_CODES.timeout, `the task exceeded its time budget during ${phase}`, { phase });
    }
    return new JobError(JOB_CODES.cancelled, `the task was cancelled during ${phase}`, {
      phase,
      reason: task.cancelledBy ?? 'request',
    });
  }

  /**
   * Arm (or re-arm) the preflight deadline that bounds a pending start.
   * @param {object} task - pending record.
   * @param {number} remainingMs - milliseconds left in the task's budget.
   * @returns {void}
   */
  armPreflightDeadline(task, remainingMs) {
    this.clearPreflightDeadline(task);
    const delay = Number.isFinite(remainingMs)
      ? Math.max(0, remainingMs)
      : this.preflightTimeoutMs;
    if (delay === 0) {
      // The budget was already spent before this step began.
      task.preflightTimedOut = true;
      try {
        task.controller.abort();
      } catch {
        // AbortController.abort() does not throw; kept for defence in depth.
      }
      return;
    }
    const timer = setTimeout(() => {
      task.preflightTimer = null;
      task.preflightTimedOut = true;
      try {
        task.controller.abort();
      } catch {
        // As above: abort is not expected to throw.
      }
    }, delay);
    timer.unref?.();
    task.preflightTimer = timer;
  }

  /**
   * Disarm the preflight deadline. Idempotent, and safe after it already fired.
   * @param {object} task - task record.
   * @returns {void}
   */
  clearPreflightDeadline(task) {
    if (task.preflightTimer !== null && task.preflightTimer !== undefined) {
      clearTimeout(task.preflightTimer);
      task.preflightTimer = null;
    }
  }

  /**
   * Whether a task still occupies a concurrency slot.
   *
   * Two independent reasons, and a task may have both: it is live, or it is
   * terminal but its native executor has not been confirmed stopped and its
   * leases therefore have not been released. The second case is what stops a
   * finished-but-still-cleaning task from being counted as free capacity — the
   * next job would then admit against a workspace that is still being written to.
   * @param {object} task - task record.
   * @returns {boolean} true when the slot is still taken.
   */
  occupiesSlot(task) {
    if (task.slotHeld === true) return true;
    return LIVE.has(task.state);
  }

  /**
   * Record the one terminal state a task may have. The first writer wins, so a
   * late promise or a second failure can never revive or
   * overwrite a task that has already ended.
   * @param {object} task - task record.
   * @param {string} state - terminal state to record.
   * @returns {boolean} true when this call recorded the state.
   */
  markTerminal(task, state) {
    if (TERMINAL.has(task.state)) return false;
    task.state = state;
    task.endedAt = task.endedAt ?? Date.now();
    return true;
  }

  /**
   * Claim the concurrency slot for one task, or refuse.
   *
   * The count and the claim happen in one synchronous step, so two concurrent
   * starts cannot both observe the same free slot: whichever claims second sees
   * the first claim. Ordering is by admission sequence, so a pending start
   * competes only with the requests accepted before it. A later request is behind
   * it in the queue and counting it would refuse both starts of a
   * `maxParallelism: 1` pair, dropping work the operator asked for instead of
   * admitting exactly one.
   * @param {object} task - the pending task asking for a slot.
   * @param {number} limit - `worker.maxParallelism`.
   * @returns {void}
   * @throws {JobError} when every slot is already taken.
   */
  reserveSlot(task, limit) {
    if (task.slotHeld === true) return;
    let ahead = 0;
    for (const other of this.tasks.values()) {
      if (other === task) continue;
      if (other.sequence >= task.sequence) continue;
      if (!this.occupiesSlot(other)) continue;
      ahead += 1;
    }
    if (ahead >= limit) {
      throw new JobError(JOB_CODES.concurrency, `at most ${limit} task(s) may run at once`, {
        limit,
        active: ahead,
      });
    }
    // Claimed, not merely counted: from this statement the slot is this task's
    // until {@link releaseSlot} returns it inside {@link finalize}.
    task.slotHeld = true;
  }

  /**
   * Return the concurrency slot. Idempotent, and never called before the native
   * executor is confirmed stopped.
   * @param {object} task - task record.
   * @returns {void}
   */
  releaseSlot(task) {
    task.slotHeld = false;
  }

  /**
   * Return this task's capacity exactly once: the concurrency slot, every
   * workspace lease, and the provider-definition lease.
   *
   * Idempotent by latch. A task keeps its record after it is terminal, so every
   * terminal path — success, failure, cancellation, timeout, admission refusal,
   * dispose — has to come through here, and a second path that races the first
   * (`cancel()` after `dispose()`) awaits the same
   * promise instead of releasing twice.
   *
   * It refuses to hand anything back while the native executor this task started
   * may still be writing. The wait for that executor is bounded (see
   * {@link NATIVE_SETTLE_TIMEOUT_MS}); when the bound is exceeded the release is
   * declined and recorded as `cleanupError`, so an executor that never confirms
   * it stopped costs a visible refusal rather than a silent double-write. A
   * declined release is not latched as final: a later caller retries it, and
   * succeeds if the executor has settled by then. Only a *completed* release is
   * terminal, and only one attempt runs at a time.
   * @param {object} task - task record.
   * @returns {Promise<boolean>} true when the capacity was actually returned.
   */
  finalize(task) {
    if (task.finalizedAt !== null) return Promise.resolve(true);
    if (task.finalizing !== null) return task.finalizing;
    const attempt = this.releaseCapacity(task).then(
      (released) => {
        // A refusal stays retryable; the next terminal path may find the
        // executor stopped. A release that happened is never repeated.
        if (released !== true && task.finalizing === attempt) task.finalizing = null;
        return released;
      },
      (error) => {
        if (task.finalizing === attempt) task.finalizing = null;
        throw error;
      },
    );
    task.finalizing = attempt;
    return attempt;
  }

  /**
   * Take the process-local provider-definition lease for one task.
   *
   * This is the second half of the immutability of `task.effective`. The effective
   * configuration snapshot freezes what the task *asked for*; the native adapter,
   * however, serves whatever generation the registry committed last, and every
   * model operation re-reads it. A multi-turn run would therefore follow a settings
   * change onto its next turn, on a route whose endpoint and models the task never
   * agreed to. Holding the provider set for the task's whole life — from the step
   * before the route ensure runs until {@link finalize} confirms the native
   * executor stopped — makes the served set a fact the task controls, and makes a
   * different set a refusal the other caller can see (see `PROVIDER_SET_CODES`).
   *
   * Called synchronously, before the ensure await, so the hold exists before any
   * other start can observe a window without it. Idempotent: a task takes at most
   * one lease.
   *
   * The lease covers the *plugin-managed* providers only — the same subset
   * `ensureRoutes` registers — so the two are two readings of one list rather than
   * two filters that can disagree. Native DSH profiles are references to routes
   * this plugin never registers: leasing them used to fingerprint the settings list
   * (`[workbuddy]`) while the route ensure registered the custom subset (`[]`), and
   * the task's own ensure was then refused, unanswered by any second task, with
   * `PROVIDER_SET_BUSY` and `routeCount` 0.
   *
   * The lease is best-effort by design, and its absence is never silent: an
   * injected registry that predates this contract (no `lease`) is used exactly as
   * before, and a registry whose `lease` throws is treated as "no hold" rather than
   * as an admission failure — the engine cannot invent a lease a registry does not
   * implement, and refusing every job on an older seam would be worse than the
   * status quo. The one exception is the registry's own busy refusal: a caller that
   * asked for a different provider set while another is pinned must be told, and
   * the refusal carries `PROVIDER_SET_CODES.busy` straight through to the job.
   * @param {object} task - pending record with `effective` resolved.
   * @param {object} settings - the validated settings snapshot the task read.
   * @returns {void}
   * @throws {JobError} `PROVIDER_SET_BUSY` when another provider set is pinned.
   */
  leaseProviders(task, settings) {
    if (task.providerLease !== null || task.providerLeaseReleased === true) return;
    const registry = this.deps?.providerRegistry;
    if (registry === undefined || registry === null || typeof registry.lease !== 'function') return;
    // The canonical set, shared with `ensureRoutes` by construction. A native-only
    // configuration therefore leases the empty set, which is exactly what its route
    // registration applies — the two agree, and the refusal only ever comes from a
    // genuinely different custom set.
    const managed = managedProvidersOf(settings?.providers);
    try {
      task.providerLease = registry.lease(managed, task.taskId);
      return;
    } catch (error) {
      if (error?.code === PROVIDER_SET_CODES.busy) {
        throw new JobError(PROVIDER_SET_CODES.busy, diagnostic(error?.message ?? 'the provider configuration is pinned', 300)
          ?? 'the provider configuration is pinned', { phase: 'providers', ...redactDeep(error?.details ?? {}) });
      }
      task.providerLease = null;
    }
  }

  /**
   * Give back the provider-definition lease, if this task holds one.
   *
   * Idempotent by latch, and never called before the native executor is confirmed
   * stopped: the executor is the only party that performs native model operations
   * after preflight, so releasing any earlier would reopen the window this lease
   * exists to close. A refusal thrown by the registry is swallowed: the lease is
   * process-local, the task is already terminal, and the next task's release would
   * hit the same registry state. The latch is still set, so a late cleanup can
   * never release twice.
   * @param {object} task - task record.
   * @returns {void}
   */
  releaseProviderLease(task) {
    if (task.providerLeaseReleased === true) return;
    task.providerLeaseReleased = true;
    const held = task.providerLease;
    task.providerLease = null;
    if (held === null || held === undefined) return;
    try {
      this.deps?.providerRegistry?.release?.(held);
    } catch {
      // A registry that cannot release is a registry defect, not a task outcome;
      // the task is terminal and this cannot be reported anywhere useful.
    }
  }

  /**
   * Perform one release attempt, gated on the native executor's settlement.
   * @param {object} task - task record.
   * @returns {Promise<boolean>} true when the slot and the leases were returned.
   */
  async releaseCapacity(task) {
    this.clearPreflightDeadline(task);
    if (task.native.started === true && task.native.settled !== true) {
      await this.awaitNativeSettlement(task);
    }
    if (task.native.started === true && task.native.settled !== true) {
      if (task.placement?.mode === 'isolated') {
        await this.slotPool.markStopUnconfirmed(dirname(task.placement.slotPath), task.placement.slotId,
          task.slotLeaseOwner ?? managedLeaseOwner(task.connectionId, task.runId));
        this.retryAfterNativeStop(task);
      }
      task.cleanupError = {
        code: JOB_CODES.nativeNotStopped,
        message: 'the native executor did not confirm that it stopped; the workspace lease and slot stay held',
      };
      return false;
    }
    task.cleanupError = null;
    this.releaseLeases(task);
    // K8 (Spec §4.3, E33): release the SlotPool occupancy lease ONLY after `native.settled === true`.
    // Tasks paused in `awaiting-host-verification` release `WorkspaceLocks` above so `#verifyPendingDelivery`
    // can acquire it without `WORKSPACE_BUSY`, while keeping the slot occupancy lease until verification ends.
    if (task.placement?.mode === 'isolated'
      && task.slotLeaseOwner
      && task.slotLeaseReleased !== true
      && task.state !== TASK_STATES.awaitingHostVerification) {
      task.slotLeaseReleased = true;
      await this.placementFor('isolated').release(task.placement, task.slotLeaseOwner, {
        sourcePath: task.sourcePath,
      }).catch(() => {});
    }
    // The provider set is given back on the same terms as the workspace: only
    // once the executor that reads it has confirmed it stopped. After this line a
    // saved, different configuration applies to the next task.
    this.releaseProviderLease(task);
    this.releaseSlot(task);
    task.finalizedAt = task.finalizedAt ?? Date.now();
    return true;
  }

  retryAfterNativeStop(task) {
    const pending = task.native.promise;
    if (!pending || task.waitingForNativeStop === pending) return;
    task.waitingForNativeStop = pending;
    const retry = async () => {
      // A rejected promise can explicitly report nativeStopped:false.
      // Never release on promise settlement alone.
      await task.settled;
      if (!task.native.settled || task.native.promise !== pending || LIVE.has(task.state)) return;
      if (!task.cleanupSettled && await this.finalize(task)) task.settle(true);
      if (task.pendingRunRelease) {
        const { placement, owner, source } = task.pendingRunRelease;
        await this.releaseManagedRunSlot(placement, owner, source);
      }
    };
    pending.then(retry, retry).catch(error => this.deps.logger?.warn?.('late slot release deferred', error?.code));
  }

  /**
   * Wait, boundedly, for the native executor's own promise to settle.
   * @param {object} task - task record holding a started executor.
   * @returns {Promise<void>} resolves when it settled, or when the bound expires.
   */
  async awaitNativeSettlement(task) {
    const pending = task.native.promise;
    if (pending === null || typeof pending.then !== 'function') return;
    await Promise.race([
      pending.then(() => {}, () => {}),
      new Promise((resolvePromise) => { setTimeout(resolvePromise, NATIVE_SETTLE_TIMEOUT_MS).unref?.(); }),
    ]);
  }

  /**
   * Ensure the native provider routes for one settings snapshot.
   *
   * One call per snapshot, before the worker route is
   * resolved, so both selections come from the same mapping. Previously ensured
   * routes stay with the registry until plugin dispose; the engine never narrows
   * the set it passes in.
   *
   * Which seam is used matters, and is not an implementation detail. Native route
   * registration has two halves that must move together: the adapter's served
   * snapshot (which is what `LlmRuntime.registerAdapter()` reads synchronously
   * through `providerInfo(route)`) and the core's route table. The entry point's
   * `deps.ensureRoutes(settings)` seam performs both in one synchronous,
   * rollback-protected transaction, and every other caller (`/models`,
   * `/catalog`, connectivity) already goes through it.
   *
   * Registering through `providerRegistry.ensure()` alone only touches the core's
   * route table: the adapter keeps serving whatever generation it was last given
   * — often the empty one — and the first job on a freshly loaded plugin then
   * fails with `ROUTING_MODEL_UNRESOLVED` for a model that is configured and
   * plain resolvable. So the full-snapshot seam is preferred whenever it was
   * injected, and the registry is only the fallback when it was not.
   * @param {object} settings - immutable settings snapshot.
   * @returns {Promise<Map<string, string> | null>} public provider id -> native route, or null on the legacy test path.
   */
  async ensureRoutes(settings) {
    const seam = this.deps?.ensureRoutes;
    if (seam !== undefined && seam !== null && typeof seam === 'function') {
      return await this.ensureRoutesThroughSeam(seam, settings);
    }
    const registry = this.deps?.providerRegistry;
    if (registry === undefined || registry === null) {
      // Production entry points always inject one of the two seams (src/index.js
      // injects both). The profile-id fallback exists only for tests that fake the
      // native routes directly, and must be requested explicitly.
      if (this.deps?.allowLegacyProviderRoutes === true) return null;
      throw new JobError(
        JOB_CODES.providerRegistry,
        'the native provider registry is required to route a delegated run',
        {},
      );
    }
    if (typeof registry.ensure !== 'function') {
      throw new JobError(JOB_CODES.providerRegistry, 'the injected provider registry cannot ensure routes', {});
    }
    let ensured;
    try {
      ensured = await registry.ensure(settings.providers);
    } catch (error) {
      throw this.routeEnsureRefusal(error);
    }
    return this.readRouteMapping(ensured, 'the provider registry');
  }

  /**
   * Ensure routes through the entry point's full-snapshot seam.
   *
   * The seam is handed the *whole* settings snapshot rather than a provider list,
   * because publishing the adapter snapshot needs the provider profiles (display
   * names, models, effort axes) and not only the ids the core registers. It
   * returns the mapping directly; the shape is validated here anyway so a seam
   * that changes shape is a refusal instead of a `undefined.get()` later.
   * @param {Function} seam - `deps.ensureRoutes(settings) -> Promise<Map|{routes}>`.
   * @param {object} settings - immutable settings snapshot.
   * @returns {Promise<Map<string, string>>} public provider id -> native route.
   */
  async ensureRoutesThroughSeam(seam, settings) {
    let ensured;
    try {
      ensured = await seam(settings);
    } catch (error) {
      throw this.routeEnsureRefusal(error);
    }
    return this.readRouteMapping(ensured, 'the provider route seam');
  }

  /**
   * Turn a failed route ensure into a bounded job refusal.
   * @param {unknown} error - thrown by the registry or the seam.
   * @returns {JobError} routing refusal.
   */
  routeEnsureRefusal(error) {
    if (error instanceof JobError) return error;
    return new JobError(JOB_CODES.routingRefused, 'the provider routes could not be ensured', {
      cause: typeof error?.code === 'string' ? error.code : null,
      detail: diagnostic(error?.message ?? error, 200),
    });
  }

  /**
   * Accept either shape a route ensure produces: a `Map` of public id -> native
   * route, or a record carrying one as `routes`.
   * @param {unknown} ensured - value returned by a route ensure seam.
   * @param {string} source - seam name for diagnostics.
   * @returns {Map<string, string>} the route mapping.
   */
  readRouteMapping(ensured, source) {
    if (ensured === null || typeof ensured !== 'object') {
      throw new JobError(JOB_CODES.routingRefused, `${source} returned no route mapping`, {});
    }
    const routes = ensured instanceof Map ? ensured : ensured.routes;
    if (routes instanceof Map) {
      if (routes.size > 0) return routes;
    } else if (routes !== null && typeof routes === 'object') {
      const mapped = new Map();
      for (const [key, value] of Object.entries(routes)) {
        const id = nativeRouteId(value);
        if (id !== null) mapped.set(key, id);
      }
      if (mapped.size > 0) return mapped;
    }
    throw new JobError(JOB_CODES.routingRefused, `${source} returned no usable route mapping`, {});
  }

  /**
   * Resolve the native route for one public provider profile id.
   *
   * A mapping that exists but does not cover the selected provider is a refusal,
   * never a fallback to the profile id: the profile id is not a native route, and
   * resolving one produced the field failure this module exists to prevent.
   * @param {Map<string, string> | null} routes - route mapping, or null for the legacy path.
   * @param {string | null} providerId - operator-facing profile id.
   * @param {string} role - route role for diagnostics.
   * @returns {string} native route id.
   */
  routeFor(routes, providerId, role) {
    if (routes === null) return providerId;
    if (typeof providerId !== 'string' || providerId === '') {
      throw new JobError(JOB_CODES.routingRefused, 'no provider was selected', { role });
    }
    if (!(routes instanceof Map)) {
      throw new JobError(JOB_CODES.routingRefused, 'the provider route mapping is unusable', { role });
    }
    if (!routes.has(providerId)) {
      throw new JobError(JOB_CODES.routingRefused, `provider ${providerId} was not registered with the harness`, {
        role,
        providerId,
        registered: [...routes.keys()].slice(0, 32),
      });
    }
    const route = routes.get(providerId);
    const id = nativeRouteId(route);
    if (id === null) {
      throw new JobError(JOB_CODES.routingRefused, `provider ${providerId} has no native route`, {
        role,
        providerId,
      });
    }
    return id;
  }

  /**
   * Build the placement strategy for a task's resolved isolation mode.
   * @param {'isolated' | 'shared'} mode - isolation mode.
   * @returns {import('../workspace/placement/index.js').IsolatedPlacement | import('../workspace/placement/index.js').SharedPlacement}
   */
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

  /**
   * Admit an isolated workspace task (K1, K2, K3):
   *  - Verifies source repository root + commits (`PREFLIGHT_NO_COMMITS`), pure-file LFS/shallow/partial
   *    compatibility, and slotRoot separation;
   *  - Leases an isolated slot (SlotPool occupancy lease) while briefly locking `S` only for
   *    source drift check (`expectedBaselineDigest`) + zero-touch snapshot `B`;
   *  - Locks ONLY the slot execution directory in `WorkspaceLocks` during active execution;
   *  - Allows dirty source checkouts even when `autoPreflight: true` (K3).
   * @param {object} task - pending task record.
   * @param {object} request - submission request.
   */
  async admitIsolatedWorkspace(task, request) {
    const placement = this.placementFor('isolated');
    const sourcePath = task.sourcePath;
    const signal = task.controller.signal;

    // Validate source repository root and non-empty commits (PREFLIGHT_NO_COMMITS) before Store/slot work.
    task.phase = 'baseline';
    let repoFacts;
    try {
      repoFacts = await this.guardPreflight(task, 'baseline', () => probeRepository(this.deps.runGit, sourcePath));
    } catch (error) {
      throw new JobError(JOB_CODES.auditUnavailable, error?.message ?? 'the workspace could not be audited', {
        cause: error?.code ?? null,
      });
    }
    if (!repoFacts?.git) {
      throw new JobError(JOB_CODES.auditUnavailable, 'git is not executable in this environment', {
        cause: AUDIT_CODES.gitUnavailable,
      });
    }
    if (!repoFacts.repository) {
      throw new JobError(JOB_CODES.auditUnavailable, 'the workspace is not a git repository', {
        cause: AUDIT_CODES.notRepository,
      });
    }
    if (!repoFacts.workTreeRoot) {
      throw new JobError(JOB_CODES.workspaceRequired, 'the workspace must be the root of its git checkout', {
        topLevel: repoFacts.topLevel ?? null,
      });
    }
    if (!repoFacts.hasCommits) {
      throw new JobError('PREFLIGHT_NO_COMMITS', 'the repository has no commit yet', {
        cause: AUDIT_CODES.noCommits,
        reason: 'PREFLIGHT_NO_COMMITS',
      });
    }
    this.assertLive(task, 'baseline');

    const mapPlacementError = (error) => {
      if (error instanceof JobError) return error;
      if (error instanceof WorkspaceError && error.code === LOCK_CODES.busy) {
        return new JobError(JOB_CODES.busy, error.message, { purpose: 'slot', ...redactDeep(error.details ?? {}) });
      }
      if (error instanceof PlacementError) {
        return new JobError(error.code, error.message, redactDeep(error.details ?? {}));
      }
      return error;
    };

    // Branch A (K10): Managed multi-stage follow-up or rework stage reuses the run's leased slot
    // without resetting or releasing the run-level occupancy lease; keeps `base = B₀`.
    const managedPlacement = request?.[MANAGED_RUN_PLACEMENT] ?? null;
    task.reusingRunSlot = !!managedPlacement && managedPlacement.isFirstStage !== true;
    task.pendingLeaseOwner = managedPlacement?.leaseOwner ?? task.taskId;
    if (managedPlacement && managedPlacement.isFirstStage !== true) {
      task.phase = 'placement';
      let prepared;
      try {
        prepared = await this.guardPreflight(task, 'placement', async () => {
          if (task.continueFromTaskId !== null) {
            return await placement.resume(
              task,
              task.continuationParentPlacement ?? managedPlacement,
              {
                signal,
                leaseOwner: managedPlacement.leaseOwner ?? task.runId ?? task.taskId,
                baseOverride: managedPlacement.base,
              },
            );
          }
          return await placement.continueInPlace(task, managedPlacement, request.previousStage ?? null, { signal });
        });
      } catch (error) {
        throw mapPlacementError(error);
      }
      task.executionPath = prepared.executionPath;
      task.placement = prepared.facts;
      // RunCoordinator owns the run-level occupancy lease and releases it at run terminal state.
      task.slotLeaseOwner = null;
    } else if (task.continueFromTaskId !== null && task.continuationRecord?.isolation === 'isolated') {
      // Branch B (K1, §7.5 E27/E32): Continuation on an isolated parent — either ordinary resume
      // (restore to parent T if needed, keep parent base) or conflict continuation (checkout conflictO,
      // three-way overlay Worker non-conflicting edits + conflict markers, anchor base = conflictO).
      task.phase = 'placement';
      const parentPlacement = task.continuationParentPlacement ?? null;
      let prepared;
      try {
        prepared = await this.guardPreflight(task, 'placement', async () => {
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
      } catch (error) {
        throw mapPlacementError(error);
      }
      task.executionPath = prepared.executionPath;
      task.placement = prepared.facts;
      task.slotLeaseOwner = task.taskId;
    } else {
      // Branch C: Fresh isolated task or first stage of a managed isolated run.
      task.phase = 'placement';
      const runLeaseOwner = managedPlacement?.leaseOwner ?? null;
      let prepared;
      try {
        prepared = await this.guardPreflight(task, 'placement', () => placement.prepare(task, {
          signal,
          ...(runLeaseOwner ? { leaseOwner: runLeaseOwner } : {}),
          onEnvSetupStart: () => {
            task.phase = 'isolation-env-setup';
          },
          beforeSourceSnapshot: async (srcPath) => {
            if (request[MANAGED_RUN_MARKER] === true && !request.previousStage
              && typeof request.expectedBaselineDigest === 'string' && request.expectedBaselineDigest !== '') {
              const sourceSnap = await captureContentSnapshot(this.deps, srcPath).catch(() => null);
              if (sourceSnap?.digest !== request.expectedBaselineDigest) {
                throw new JobError('JOB_CANDIDATE_DRIFT', 'workspace content drifted from the expected stage baseline before launch', {
                  expectedBaseline: request.expectedBaselineDigest,
                  currentSnapshot: sourceSnap?.digest ?? null,
                });
              }
              return sourceSnap.digest;
            }
            return null;
          },
        }));
      } catch (error) {
        throw mapPlacementError(error);
      }
      task.executionPath = prepared.executionPath;
      task.placement = prepared.facts;
      task.slotLeaseOwner = runLeaseOwner ?? task.taskId;
    }
    this.assertLive(task, 'placement');

    // Acquire path operation mutex ONLY on the slot path (S is already unlocked).
    task.phase = 'source-lock';
    try {
      const slotLease = this.locks.acquire(task.executionPath, {
        taskId: task.taskId,
        explicitRelease: true,
      });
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
      const policy = await this.guardPreflight(task, 'verification-policy', () =>
        validateVerificationPlanPolicy(task.verificationPlan, { workspacePath: task.executionPath }));
      if (!policy.ok) {
        throw new JobError('JOB_VERIFICATION_POLICY_REJECTED', policy.reason, redactDeep(policy));
      }
      if (task.placement && typeof task.placement === 'object') {
        task.placement.verificationPlan = structuredClone(task.verificationPlan);
        task.placement.registeredPlanDigest = executionIdentity(task.verificationPlan);
      }
    }

    if (this.executionControl !== null || task.verificationPlan !== null) {
      task.baselineContent = request.previousStage
        ? await this.guardPreflight(task, 'previous-stage', () => this.assertPreviousStage(task, request.previousStage))
        : await this.guardPreflight(task, 'content-snapshot', () => this.captureCandidate(task));
      if (task.baseline && task.baselineContent?.digest) {
        task.baseline.contentDigest = task.baselineContent.digest;
      }
    }
  }

  /**
   * Reconcile persisted `slots.json` leases after a restart (Spec §7.3, §9.2):
   * retains occupancy leases for active managed runs and intact `awaiting-host-verification`
   * tasks; frees stale leases back to `idle` (or marks missing directories `broken`).
   * @param {{ activeRunIds?: Set<string>, extraRepoDirs?: string[] }} [options]
   * @returns {Promise<{ repoCount: number, retained: number, released: number, broken: number }>}
   */
  async reconcileIsolatedSlots(options = {}) {
    const activeRunIds = options.activeRunIds instanceof Set ? options.activeRunIds : new Set();
    const repoDirs = new Set(Array.isArray(options.extraRepoDirs) ? options.extraRepoDirs.filter(Boolean) : []);
    let retainedHistory = null;
    const pendingVerificationByTaskId = new Map();
    const placement = this.placementFor('isolated');
    const cfg = await placement.resolveOptions(null).catch(() => ({}));

    const root = cfg.configuredSlotRoot ?? (cfg.dataDir ? fallbackSlotRoot(cfg.dataDir) : null);
    if (root) {
      for (const item of await readSlotRoot(root, { withFileTypes: true }).catch(() => [])) {
        if (item.isDirectory() && !item.isSymbolicLink()) repoDirs.add(resolve(root, item.name));
      }
    }
    if (this.history && typeof this.history.load === 'function') {
      const rows = await this.history.load().catch(() => null);
      retainedHistory = Array.isArray(rows) ? rows : null;
      for (const row of retainedHistory ?? []) {
        if (row?.isolation !== 'isolated' && row?.placement?.mode !== 'isolated') continue;
        const resolved = await this.resolveIsolatedPaths(row).catch(() => ({ sourcePath: null, slotPath: null }));
        const repoDir = await locateRepoDir({
          storePath: row?.placement?.storePath,
          slotPath: resolved.slotPath ?? row?.placement?.slotPath,
          sourcePath: resolved.sourcePath ?? row?.sourcePath,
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

    let retained = 0;
    let released = 0;
    let broken = 0;
    for (const repoDir of repoDirs) {
      if (!await managedStoreMetadata(repoDir)) continue;
      const res = await this.slotPool.reconcileRepoSlots(repoDir, {
        activeRunIds,
        pendingVerificationByTaskId,
      }).catch(() => ({ retained: [], released: [], broken: [] }));
      retained += res.retained.length;
      released += res.released.length;
      broken += res.broken.length;
      if (retainedHistory) await collectExpiredCandidates(this.slotPool, repoDir, retainedHistory, this.clock())
        .catch(cause => this.deps.logger?.warn?.('isolated Store GC deferred', cause?.code));
    }
    return { repoCount: repoDirs.size, retained, released, broken };
  }

  /**
   * Release a managed run's isolated slot occupancy lease (called by RunCoordinator on terminal state).
   * @param {object} runPlacement - `{ storePath, slotId, slotPath, repoKey }`.
   * @param {string} leaseOwner - runId.
   * @param {string | null} [sourcePath] - source repository path.
   */
  async releaseManagedRunSlot(runPlacement, leaseOwner, sourcePath = null) {
    if (!runPlacement || runPlacement.mode !== 'isolated' || !leaseOwner) return;
    let confirmed = false;
    for (const task of this.tasks.values()) {
      if (managedLeaseOwner(task.connectionId, task.runId) !== leaseOwner || task.placement?.slotPath !== runPlacement.slotPath) continue;
      if (task.native.started && !task.native.settled) {
        task.pendingRunRelease = { placement: runPlacement, owner: leaseOwner, source: sourcePath };
        this.retryAfterNativeStop(task);
        return false;
      }
      if (LIVE.has(task.state)) return false;
      if (!task.cleanupSettled && !(await this.finalize(task))) return false;
      if (task.native.started && task.native.settled) confirmed = true;
    }
    if (!confirmed && runPlacement.slotPath && (await this.slotPool.getSlot(
      dirname(runPlacement.slotPath), runPlacement.slotId))?.stopUnconfirmed) return false;
    await this.placementFor('isolated').release(runPlacement, leaseOwner, { sourcePath });
    return true;
  }

  /**
   * Resolve unmasked `sourcePath` and `slotPath` for an isolated record (resilient to redaction
   * in `history.json` by falling back to `sessionStore` when paths are masked).
   * @param {object} record - live task or historical row.
   * @returns {Promise<{ sourcePath: string | null, slotPath: string | null }>}
   */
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

  /**
   * Enforce K6 transaction-intent lock: once promotion enters `applying` or `applied`
   * with `intent: 'accepted'`, submitting `changes-requested` is forbidden (checks both
   * `record.placement.promotion` and on-disk `promote-backup/<taskId>/tx.json`).
   * @param {object} record - live task or historical row.
   * @param {string} decision - requested review decision.
   * @param {object | null} [resolvedPromo] - pre-resolved async promotion state from `tx.json`.
   */
  assertPromotionIntentAllows(record, decision, resolvedPromo = null) {
    if (decision === HOST_REVIEW_STATES.accepted) return;
    const isIsolated = record?.isolation === 'isolated' || record?.placement?.mode === 'isolated';
    if (!isIsolated) return;
    const syncPromo = this.placementFor('isolated').readPromotionStateSync(record);
    for (const promo of [resolvedPromo, syncPromo, record?.placement?.promotion]) {
      if (promo && (promo.state === 'applying' || promo.state === 'applied' || promo.state === 'needs-attention') && promo.intent === 'accepted') {
        throw new JobError(
          JOB_CODES.reviewNotReviewable,
          'promotion has already entered applying/applied for accepted intent; changes-requested is not allowed',
          {
            taskId: record.taskId,
            promotionState: promo.state,
            intent: promo.intent,
            requested: decision,
          },
        );
      }
    }
  }

  /**
   * Acquire the EXCLUSIVE lease on the source workspace.
   *
   * The run writes directly to the source checkout, so nothing else may touch
   * it for as long as the run lives.
   * @param {object} task - pending record.
   * @returns {void}
   */
  acquireSourceLock(task) {
    try {
      // `explicitRelease`: a shared run may legitimately last hours (a delegated run
      // has no total time limit by default), so the source stays this run's until
      // {@link finalize} returns it — never until a wall-clock bound expires.
      const lease = this.locks.acquire(task.sourcePath, {
        taskId: task.taskId,
        explicitRelease: true,
      });
      task.leases.push({ path: task.sourcePath, nonce: lease.nonce });
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === LOCK_CODES.busy) {
        throw new JobError(JOB_CODES.busy, error.message, { purpose: 'source', ...redactDeep(error.details ?? {}) });
      }
      throw error;
    }
  }

  async assertNoConflictingWorkspaceSession(sourcePath, options = {}) {
    const verdict = await inspectWorkspaceNativeActivity(this.deps, {
      sourcePath,
      ...options,
    });
    if (verdict.ok !== true) {
      throw new JobError(verdict.code, verdict.message, redactDeep(verdict.details ?? {}));
    }
  }

  /**
   * Shape a continuation refusal as the job error that carries its `SESSION_*` cause.
   *
   * The specific placement code travels in `details.session` so a caller can tell a
   * stale identity from a live one from an unreadable store, exactly as a
   * conversation-placement refusal does.
   * @param {string} message - operator-readable explanation.
   * @param {object} [details] - bounded context; never a credential or a transcript.
   * @returns {JobError} refusal to throw.
   */
  continuationRefusal(message, details = {}) {
    return new JobError(JOB_CODES.continuationRefused, message, redactDeep(details));
  }

  /**
   * Prove that this caller owns the named parent thread, then judge whether the chain
   * may be joined — in one method, from one snapshot, with no branch that skips a check.
   *
   * Admission calls this once, before settings are read and before a concurrency slot
   * is claimed, so everything a continuation needs is decided in one order:
   *
   *  1. **Ownership.** The caller must state a verified connection id (the empty side is
   *     never a wildcard). A live parent record is proven by its own exact
   *     `connectionId`; a record that states none is unprovable rather than ownerless.
   *     A parent this process does not hold is proven by its durable history row, whose
   *     exact `connectionId` must equal the caller's. A deployment without durable
   *     history, an unreadable or malformed document, a pruned or missing record, a
   *     truncated record and a record with no owner all fail closed the same way, because
   *     each of them would otherwise confirm that some task exists. Every ownership
   *     failure is the same `JOB_TASK_NOT_FOUND`, reported as absent rather than
   *     forbidden, so the answer cannot enumerate another connection's tasks.
   *  2. **The durable snapshot.** History is read exactly once here and the row is
   *     reduced to one standard shape: `state`, `sourcePath`, `executionWorkspacePath`,
   *     `isolation` and `conversation`. A parent that is live in this process supplies
   *     that shape from its own record; a parent from a previous process supplies it from
   *     the durable row, with `conversation` taken from `row.execution?.conversation`.
   *     There is no "row was null, so skip the checks" path: a failed read is a refusal,
   *     never a pass.
   *  3. **The identity map**, read exactly once, and **the outcome**: {@link admitContinuation}
   *     judges state, paths, isolation and Session from that snapshot and this identity.
   *
   * The verified result is recorded on the task, because steps 4 and 7 of admission
   * (effective isolation, and reusing the parent's tree instead of preparing a new one)
   * read `task.continuationRecord`. Nothing below re-reads history or the identity map.
   * @param {object} task - pending record with `continueFromTaskId` and a verified `connectionId`.
   * @param {string} sourcePath - this submission's resolved source workspace.
   * @returns {Promise<void>} resolves once the chain is proven continuable.
   * @throws {JobError} `JOB_TASK_NOT_FOUND` when ownership is unprovable, a `SESSION_*`
   *   refusal when a proven parent cannot be joined.
   */
  async assertContinuation(task, sourcePath) {
    const parentId = task.continueFromTaskId;
    const caller = typeof task.connectionId === 'string' && task.connectionId !== '' ? task.connectionId : null;
    if (caller === null) throw this.absentContinuation(parentId);

    // One snapshot of the parent, in one standard shape. A live record is authoritative
    // for its own outcome and paths; otherwise the durable row must supply them, and a
    // row that cannot be found or read is a refusal, never a skip.
    const parent = this.tasks.get(parentId) ?? null;
    let row;
    // The parent's recorded team receipt, kept beside the snapshot so the decision below
    // reads facts from the SAME documents that were just proven rather than re-reading
    // history later. A live record is authoritative; a row from a previous process
    // supplies its stored `team`/`agentTeamsOrigin`, and the identity map (read once,
    // below) supplies the chain's decision when an older row predates those fields.
    let durableTeamRecord = {};
    let parentUsage = null;
    let parentWorker = null;
    if (parent !== null) {
      if (parent.connectionId !== caller) throw this.absentContinuation(parentId);
      parentUsage = parent.execution?.usage ?? null;
      if (parent.route?.model && parent.effective?.worker?.providerId) {
        parentWorker = { ...parent.route, providerId: parent.effective.worker.providerId };
      }
      row = {
        execution: parent.execution,
        runId: parent.runId, managedRun: parent.managedRun, candidate: parent.diff?.candidate?.digest,
        state: parent.state,
        sourcePath: parent.sourcePath,
        executionWorkspacePath: parent.executionPath,
        // A live record keeps its own exact paths and their digests, so the same
        // proof a durable row carries is available without a projection.
        sourcePathDigest: pathDigest(parent.sourcePath),
        executionPathDigest: pathDigest(parent.executionPath),
        isolation: parent.effective?.worker?.isolation ?? null,
        sandboxMode: parent.effective?.worker?.sandboxMode ?? null,
        placement: parent.placement ?? null,
        conversation: parent.execution?.conversation ?? null,
        planNodeId: parent.planNodeId ?? null,
        parentNodeId: parent.parentNodeId ?? null,
      };
    } else {
      const durable = await this.durableParent(task, parentId, caller);
      if (durable === null) throw this.absentContinuation(parentId);
      parentUsage = durable.execution?.usage ?? null;
      parentWorker = durable.route;
      row = {
        execution: durable.execution,
        runId: durable.runId, managedRun: durable.managedRun, candidate: durable.diff?.candidate?.digest,
        state: durable.state ?? null,
        sourcePath: durable.sourcePath ?? null,
        executionWorkspacePath: durable.executionWorkspacePath ?? null,
        sourcePathDigest: durable.sourcePathDigest ?? null,
        executionPathDigest: durable.executionPathDigest ?? null,
        isolation: durable.isolation ?? null,
        sandboxMode: durable.permission?.standingSandboxMode ?? null,
        placement: durable.placement ?? null,
        conversation: durable.execution?.conversation ?? null,
        planNodeId: durable.planNodeId ?? null,
        parentNodeId: durable.parentNodeId ?? null,
      };
      durableTeamRecord = {
        agentTeams: durable.agentTeams,
        agentTeamsOrigin: durable.agentTeamsOrigin,
        team: durable.team,
      };
    }

    if (row.state === TASK_STATES.awaitingHostVerification) {
      throw new JobError('JOB_HOST_VERIFICATION_REQUIRED', 'the upstream delivery is waiting for host verification');
    }

    // The identity map is the only document carrying the exact execution directory and
    // the Session; it is read once, here, and judged together with the snapshot above.
    task.continuationIdentity = await this.readContinuationIdentity(task);
    this.admitContinuation(task, row, sourcePath);

    // `continueFromTaskId` connects rectification rounds of the SAME node: a follow-up
    // inherits its parent's hierarchy and refuses conflicting hierarchy overrides.
    const parentPlanId = row.planNodeId ?? null;
    const parentTreeId = row.parentNodeId ?? null;
    if (task.planNodeId !== null && task.planNodeId !== parentPlanId) {
      throw new JobError(
        JOB_CODES.planContinuationConflict,
        'continueFromTaskId continues the same work item and cannot switch planNodeId; omit continueFromTaskId to start a separate subtask',
        {
          continueFromTaskId: parentId,
          requestedPlanNodeId: task.planNodeId,
          parentPlanNodeId: parentPlanId,
        },
      );
    }
    if (task.parentNodeId !== null && task.parentNodeId !== parentTreeId) {
      throw new JobError(
        JOB_CODES.planContinuationConflict,
        'continueFromTaskId continues the same work item and cannot switch parentNodeId; omit continueFromTaskId to start a separate child subtask',
        {
          continueFromTaskId: parentId,
          requestedParentNodeId: task.parentNodeId,
          parentParentNodeId: parentTreeId,
        },
      );
    }
    task.planNodeId = parentPlanId;
    task.parentNodeId = parentTreeId;

    // Recorded only after every check passed: these two facts are what admission
    // reads to resume the parent instead of starting over.
    if (row.managedRun && row.isolation === 'isolated' && !task.managedRun) {
      const coordinator = this.deps.runCoordinator;
      const promo = row.placement?.promotion;
      const conflicted = promo?.state === 'conflict' && promo.resumable !== false && promo.conflictO;
      const rework = !conflicted && row.placement?.conflictContext
        && (await this.storedTaskRow(parentId, caller))?.hostAcceptance?.state === HOST_REVIEW_STATES.changesRequested;
      if (!coordinator || !row.runId || (task.runId && task.runId !== row.runId) || (!conflicted && !rework)) {
        throw this.continuationRefusal('only a conflicted managed final candidate can resume outside its run', { parentId });
      }
      const checks = await coordinator.assertReviewAllowed({
        runId: row.runId, managedRun: true, connectionId: caller, taskId: parentId,
        placement: row.placement, execution: row.execution, diff: { candidate: { digest: row.candidate } },
      });
      const required = normalizeVerificationPlan(checks);
      if (!required || row.placement.registeredPlanDigest !== executionIdentity(required)) {
        throw this.continuationRefusal('managed final conflict requires the original registered checks', { parentId });
      }
      task.runId = row.runId;
      task.managedRun = true;
      task.finalConflictResume = true;
      task.verificationPlan = required;
    }
    task.continuationParent = parent;
    task.continuationParentPlacement = row.placement ?? null;
    task.continuationSandboxMode = row.sandboxMode;
    task.continuationRecord = task.continuationIdentity;
    task.continuationParentUsage = parentUsage;
    task.continuationWorker = parentWorker?.providerId && parentWorker?.model ? parentWorker : null;
    // The parent's Agent Teams facts, taken from the same two documents that were just
    // proven. Admission reads them once here, so a later step never re-reads history or
    // the identity map for a decision it must not re-derive.
    task.continuationTeam = parent !== null
      ? teamFactsOf(parent.agentTeams, parent.agentTeamsOrigin, parent.execution?.team)
      : teamFactsOf(durableTeamRecord.agentTeams, durableTeamRecord.agentTeamsOrigin, durableTeamRecord.team);
  }

  async assertPlanHierarchy(task, sourcePath) {
    const caller = typeof task.connectionId === 'string' && task.connectionId !== '' ? task.connectionId : null;
    if (caller === null) {
      throw new JobError(JOB_CODES.planNodeNotFound, 'no such plan node for this connection', {});
    }
    if (task.planNodeId !== null) {
      if (this.plans === null || typeof this.plans.get !== 'function') {
        throw new JobError(JOB_CODES.planStoreUnavailable, 'the plan store is unavailable in this deployment', {
          planNodeId: task.planNodeId,
        });
      }
      const planNode = await this.guardPreflight(task, 'plan-lookup', () => this.plans.get(task.planNodeId, caller));
      if (planNode === null) {
        throw new JobError(JOB_CODES.planNodeNotFound, 'no such plan node for this connection', {
          planNodeId: task.planNodeId,
        });
      }
      const expectedParent = planNode.parentNodeId ?? null;
      if (task.parentNodeId !== null && task.parentNodeId !== expectedParent) {
        throw new JobError(
          JOB_CODES.planRefConflict,
          'parentNodeId conflicts with the named planNodeId\'s recorded parentNodeId',
          {
            planNodeId: task.planNodeId,
            parentNodeId: task.parentNodeId,
            expectedParentNodeId: expectedParent,
          },
        );
      }
      if (planNode.sourcePath !== null || planNode.sourcePathDigest !== null) {
        if (!recordedDirectoryIs({ path: planNode.sourcePath, digest: planNode.sourcePathDigest }, sourcePath)) {
          throw new JobError(JOB_CODES.planSourceMismatch, 'the named plan node belongs to another source repository', {
            planNodeId: task.planNodeId,
          });
        }
      }
      // Canonicalize: `planNodeId` already owns the parent link via `plan.json`.
      task.parentNodeId = null;
      return;
    }

    // `task.parentNodeId !== null` (child subtask directly under a plan node or an earlier task).
    if (task.parentNodeId === task.taskId) {
      throw new JobError(JOB_CODES.planCycleDetected, 'a task cannot be its own parentNodeId', {
        parentNodeId: task.parentNodeId,
      });
    }
    const parentFacts = await this.guardPreflight(task, 'parent-lookup', () => (
      this.resolveHierarchyParentFacts(task.parentNodeId, caller)
    ));
    if (parentFacts === null) {
      throw new JobError(JOB_CODES.parentNodeNotFound, 'no such parent node for this connection', {
        parentNodeId: task.parentNodeId,
      });
    }
    if (parentFacts.sourcePath !== null || parentFacts.sourcePathDigest !== null) {
      if (!recordedDirectoryIs({ path: parentFacts.sourcePath, digest: parentFacts.sourcePathDigest }, sourcePath)) {
        throw new JobError(JOB_CODES.planSourceMismatch, 'the named parent node belongs to another source repository', {
          parentNodeId: task.parentNodeId,
        });
      }
    }
    const nextDepth = parentFacts.depth + 1;
    if (nextDepth > MAX_PLAN_DEPTH) {
      throw new JobError(
        JOB_CODES.planDepthExceeded,
        `task hierarchy depth ${nextDepth} exceeds the maximum of ${MAX_PLAN_DEPTH}`,
        { parentNodeId: task.parentNodeId, depth: nextDepth, maxDepth: MAX_PLAN_DEPTH },
      );
    }
  }

  async resolveHierarchyParentFacts(targetId, connectionId, planCache = null) {
    const planMap = planCache instanceof Map
      ? planCache
      : (this.plans && typeof this.plans.load === 'function'
        ? new Map((await this.plans.load({ connectionId })).map((n) => [n.nodeId, n]))
        : new Map());
    const historyRows = this.history && typeof this.history.load === 'function'
      ? await this.history.load()
      : [];
    const historyById = new Map();
    for (const row of Array.isArray(historyRows) ? historyRows : []) {
      if (row && typeof row.taskId === 'string' && row.connectionId === connectionId) {
        historyById.set(row.taskId, row);
      }
    }

    const readNode = (id) => {
      const plan = planMap.get(id) ?? null;
      if (plan !== null && plan.connectionId === connectionId) {
        return {
          kind: 'plan',
          id: plan.nodeId,
          nextId: plan.parentNodeId ?? null,
          sourcePath: plan.sourcePath ?? null,
          sourcePathDigest: plan.sourcePathDigest ?? null,
        };
      }
      const live = this.tasks.get(id) ?? null;
      if (live !== null && live.connectionId === connectionId) {
        return {
          kind: 'task',
          id: live.taskId,
          nextId: live.planNodeId ?? live.parentNodeId ?? live.continueFromTaskId ?? null,
          countsDepth: live.planNodeId === null && live.continueFromTaskId === null,
          sourcePath: live.sourcePath ?? null,
          sourcePathDigest: pathDigest(live.sourcePath),
        };
      }
      const stored = historyById.get(id) ?? null;
      if (stored !== null) {
        return {
          kind: 'task',
          id: stored.taskId,
          nextId: stored.planNodeId ?? stored.parentNodeId ?? stored.continueFromTaskId ?? null,
          countsDepth: (stored.planNodeId ?? null) === null && (stored.continueFromTaskId ?? null) === null,
          sourcePath: stored.sourcePath ?? null,
          sourcePathDigest: stored.sourcePathDigest ?? null,
        };
      }
      return null;
    };

    const first = readNode(targetId);
    if (first === null) return null;

    const visited = new Set();
    let cur = first;
    let depth = 0;
    while (cur !== null) {
      if (visited.has(cur.id)) {
        throw new JobError(JOB_CODES.planCycleDetected, 'parent ancestry contains a cycle', {
          parentNodeId: targetId,
        });
      }
      visited.add(cur.id);
      if (cur.kind === 'plan' || cur.countsDepth !== false) depth += 1;
      cur = cur.nextId !== null ? readNode(cur.nextId) : null;
    }

    return {
      found: true,
      kind: first.kind,
      depth: Math.max(1, depth),
      sourcePath: first.sourcePath,
      sourcePathDigest: first.sourcePathDigest,
    };
  }

  /**
   * The one refusal an unprovable owner gets.
   *
   * Unknown, ownerless and another connection's parent are indistinguishable on
   * purpose: the details carry the id the caller itself supplied and nothing else,
   * so the answer cannot confirm that any other task exists.
   * @param {string} parentTaskId - the id the caller named.
   * @returns {JobError} refusal to throw.
   */
  absentContinuation(parentTaskId) {
    return new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { continueFromTaskId: parentTaskId });
  }

  /**
   * Read the durable record of a parent this process does not hold, and decide
   * whether it proves this caller's ownership.
   *
   * Fail-closed by construction: a deployment without durable history, an
   * unreadable or malformed document, a missing (pruned, never written) record, a
   * truncated record and a record that states no owner all answer `null`, which the
   * caller turns into the same `JOB_TASK_NOT_FOUND` an unknown id gets.
   * @param {object} task - pending record (for the guarded await).
   * @param {string} parentTaskId - the id the caller named.
   * @param {string} caller - this submission's verified connection id.
   * @returns {Promise<object | null>} the proven row, or null.
   */
  async durableParent(task, parentTaskId, caller) {
    const history = this.history;
    if (history === null || history === undefined || typeof history.load !== 'function') return null;
    let rows;
    try {
      rows = await this.guardPreflight(task, 'continuation-history', () => history.load());
    } catch (error) {
      if (error instanceof JobError) throw error;
      return null;
    }
    // Read once. The document is newest-first, so the first match is recent.
    const row = Array.isArray(rows)
      ? rows.find((entry) => entry !== null && typeof entry === 'object' && entry.taskId === parentTaskId) ?? null
      : null;
    if (row === null) return null;
    // A record that had to be cut to fit its byte budget is not complete evidence of
    // either ownership or outcome.
    if (row.truncation !== undefined && row.truncation !== null) return null;
    if (typeof row.connectionId !== 'string' || row.connectionId === '' || row.connectionId !== caller) return null;
    return row;
  }

  /**
   * Decide whether a proven parent may be joined, and record what joining it needs.
   *
   * Ownership is already proven, so every refusal here may name its reason. They are
   * all `SESSION_*` codes carried in `details.session`, and none of them falls back to
   * a new conversation.
   *
   *  1. **The snapshot decides the outcome.** It must be terminal — `pending`,
   *     `running`, `interrupted` (live when a previous process stopped) and anything
   *     this build does not know are refused — and it must name a conversation that
   *     really drove a Session: a placement of kind `new` or `continuation` with a
   *     non-empty Workspace id and Workspace path. A run that failed before it reached
   *     one has no thread, and continuing it would silently start a new one.
   *  2. **Its paths must be usable proof.** Both the source repository and the
   *     execution directory must be stated, unmasked and non-empty. A masked path was
   *     rewritten by redaction and cannot prove which directory it names, so it is
   *     refused exactly like a missing one — a mask is never a wildcard and never equals
   *     anything.
   *  3. **The identity map supplies the thread and must agree.** It is the only
   *     document carrying the exact execution directory and Session, so it must state
   *     one, its source repository must be this submission's, and its Workspace id,
   *     execution directory and isolation must be the ones the snapshot names. The
   *     native Session and its Agent are then verified by placement.
   * @param {object} task - pending record carrying the once-read `continuationIdentity`.
   * @param {object} row - the single parent snapshot, already in the standard shape.
   * @param {string} sourcePath - this submission's resolved source workspace.
   * @returns {void}
   * @throws {JobError} a `SESSION_*` refusal naming the reason.
   */
  admitContinuation(task, row, sourcePath) {
    const parentId = task.continueFromTaskId;
    const refuse = (message, session, reason, extra = {}) => this.continuationRefusal(message, {
      continueFromTaskId: parentId,
      session,
      reason,
      ...extra,
    });
    const state = row.state;
    if (!TERMINAL.has(state)) {
      // A parent that is merely unfinished (`pending`/`running`) is the one refusal an
      // operator retries, and says so in the same words the live re-check uses. A run
      // that stopped without ending (`interrupted`, or a state this build does not
      // know) is not "still running" and keeps the message that does not promise a retry.
      const message = state === TASK_STATES.pending || state === TASK_STATES.running
        ? 'the named task is still running, so its conversation cannot be continued yet'
        : 'the named task did not end, so its conversation cannot be continued';
      throw refuse(message, SESSION_CODES.continuationState,
        typeof state === 'string' ? state : 'no recorded end state');
    }
    const conversation = row.conversation;
    // A conversation is proof only when it names a placement that reached a Session in a
    // named Workspace. An absent one, an unknown kind or an empty Workspace id is a run
    // that never drove a thread, whichever terminal state it ended in.
    if (conversation === null || typeof conversation !== 'object'
      || !['new', 'continuation'].includes(conversation.kind)
      || typeof conversation.workspaceId !== 'string' || conversation.workspaceId.trim() === ''
      || typeof conversation.workspacePath !== 'string' || conversation.workspacePath.trim() === '') {
      throw refuse('the named task ended without driving a conversation, so there is nothing to continue',
        SESSION_CODES.continuationState, typeof state === 'string' ? state : 'no recorded end state');
    }
    // Paths are proof, not a hint: a value written through a projection that rewrote it
    // (a mask) can no longer say which directory it named, so it has to be backed by the
    // digest the same row recorded. Neither a path nor a digest is ever a wildcard, and a
    // row that proves neither is refused exactly like one with no path at all. This is
    // only reached for a path that REALLY was shortened: the redaction pattern itself is
    // narrow (see `config/redact.js`), so an ordinary checkout such as this one keeps its
    // readable path and is compared directly.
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

    // The identity map supplies the thread itself, and must agree with the snapshot it
    // belongs to. It is the only document that carries the exact execution directory and
    // the Session, so a missing one is refused like a missing path.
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
    // The conversation names the directory it was recorded against. A record whose path
    // is masked cannot say which directory that was, and one that names a different
    // execution directory than the identity resolves is another directory's thread —
    // the Workspace id alone is not proof, so the Session is never resolved for either.
    //
    // The conversation lives in the ROW, so the digest it may fall back on is the row's
    // own execution digest: that digest is the digest of the same directory this path
    // was written for, so agreement here is a comparison of one fact recorded twice, not
    // a borrowed proof.
    const recordedConversation = {
      path: conversation.workspacePath,
      digest: row.executionPathDigest,
    };
    if (!recordedDirectoryIs(recordedConversation, identity.executionPath)) {
      throw refuse('the recorded conversation path does not match its execution directory',
        SESSION_CODES.continuationUnavailable, 'conversation workspace path differs');
    }
    // The identity's execution directory and the snapshot's must be one directory. The
    // two documents are written from the same live value, so their digests are the
    // second proof for a path either projection may have shortened — and two digests
    // that disagree are a real disagreement, refused like two readable paths that differ.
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

  /**
   * Read the persisted identity of the named parent task, or refuse.
   *
   * This is the only read of the identity map in a submission. A missing store, an
   * unreadable document and a document with no row for the task are each a refusal,
   * because without them no Session can be reached and the follow-up would silently
   * become a new conversation. The row's own facts are judged in
   * {@link admitContinuation}, once ownership and outcome are known.
   * @param {object} task - pending record with `continueFromTaskId`.
   * @returns {Promise<object | null>} the stored row, or null when there is none.
   * @throws {JobError} when the map cannot be read at all.
   */
  async readContinuationIdentity(task) {
    const store = this.deps?.sessionStore ?? null;
    if (store === null || typeof store.get !== 'function') {
      throw this.continuationRefusal('this deployment keeps no task-to-conversation identity, so the named task cannot be continued', {
        continueFromTaskId: task.continueFromTaskId,
        session: SESSION_CODES.continuationUnavailable,
        reason: 'no session identity store',
      });
    }
    try {
      return await this.guardPreflight(task, 'continuation-identity', () => store.get(task.continueFromTaskId));
    } catch (error) {
      if (error instanceof JobError) throw error;
      throw this.continuationRefusal('the stored task-to-conversation identity could not be read, so the named task cannot be continued', {
        continueFromTaskId: task.continueFromTaskId,
        session: SESSION_CODES.continuationUnavailable,
        cause: typeof error?.code === 'string' ? error.code : null,
      });
    }
  }

  /**
   * Decide whether a named task thread may be joined, from the live facts of one parent.
   *
   * This is the engine's own answer for a parent still in memory, used by placement
   * (`deps.assertAdmissible`) as a synchronous re-check of a chain admission has already
   * proven; a parent this process does not hold is not its business and answers
   * `undefined`, because {@link assertContinuation} already judged such a parent from its
   * durable snapshot. It is purely synchronous and never reads history or the identity
   * map back.
   *
   * The ownership, terminal-state, conversation and path rules are the same ones
   * {@link admitContinuation} applies to a snapshot, expressed for a live record: a
   * caller with no verified connection identity and a parent record that states no owner
   * are both unprovable, a parent that has not ended, or ended without a conversation,
   * is refused with the `SESSION_*` code that says why, and a parent that ran in another
   * directory (or records a masked one) cannot be joined merely because its Workspace id
   * looks familiar.
   * @param {string} parentTaskId - the task id the caller named.
   * @param {object} facts - `sourcePath` (this submission's source workspace),
   *   `executionPath` (the directory this submission runs in — the parent's tree when it
   *   continues an isolated chain), optional `connectionId` (this submission's verified
   *   connection, or null), and optional `selfTaskId` (the submitting task, for the
   *   self-continuation guard). A missing or masked path on either side is never a
   *   wildcard.
   * @returns {object | undefined} the live parent record when this process has one.
   * @throws {JobError} when the chain cannot be joined.
   */
  assertAdmissible(parentTaskId, facts = {}) {
    const parent = this.tasks.get(parentTaskId);
    if (parent === undefined) return undefined;
    if (facts.selfTaskId !== undefined && parent.taskId === facts.selfTaskId) {
      throw this.continuationRefusal('a task cannot continue its own conversation', {
        continueFromTaskId: parentTaskId,
        session: SESSION_CODES.continuationState,
      });
    }
    // An id is proven by comparing two ids, so a caller that states nothing and a
    // parent record that states no owner are both unprovable: the empty side is
    // never a wildcard. Reported as absent rather than forbidden, the same way a
    // cross-connection task read is — a distinct code would confirm the id exists.
    const owner = typeof parent.connectionId === 'string' && parent.connectionId !== '' ? parent.connectionId : null;
    const caller = typeof facts.connectionId === 'string' && facts.connectionId !== '' ? facts.connectionId : null;
    if (owner === null || caller === null || owner !== caller) throw this.absentContinuation(parentTaskId);
    if (!TERMINAL.has(parent.state)) {
      throw this.continuationRefusal('the named task is still running, so its conversation cannot be continued yet', {
        continueFromTaskId: parentTaskId,
        state: typeof parent.state === 'string' ? parent.state : 'no recorded end state',
        session: SESSION_CODES.continuationState,
      });
    }
    const conversation = parent.execution?.conversation ?? null;
    if (conversation === null || typeof conversation !== 'object') {
      // A run that ended without ever driving a session (an admission refusal, a
      // policy failure) has no thread; continuing it would silently start a new one.
      throw this.continuationRefusal('the named task ended without driving a conversation, so there is nothing to continue', {
        continueFromTaskId: parentTaskId,
        state: parent.state,
        session: SESSION_CODES.continuationState,
      });
    }
    if (typeof parent.sourcePath !== 'string' || parent.sourcePath === ''
      || typeof facts.sourcePath !== 'string' || facts.sourcePath === ''
      || !samePath(parent.sourcePath, facts.sourcePath)) {
      throw this.continuationRefusal('the named task belongs to another source repository, so its conversation was not continued', {
        continueFromTaskId: parentTaskId,
        reason: 'different source repository',
        session: SESSION_CODES.continuationWorkspaceMismatch,
      });
    }
    // The execution directory is the other half of a chain's identity: the parent's
    // conversation lives in the Workspace of the directory it ran in. Equal Workspace
    // ids are not enough — the same id two coordinates apart is a workspace the
    // follow-up did not inherit — and a masked directory cannot prove which one it names.
    const recordedExecution = parent.executionPath;
    const execution = facts.executionPath;
    if (recordedExecution !== undefined && recordedExecution !== null) {
      if (typeof recordedExecution !== 'string' || recordedExecution.trim() === ''
        || typeof execution !== 'string' || execution.trim() === ''
        || recordedPathIsMasked(recordedExecution) || recordedPathIsMasked(execution)) {
        throw this.continuationRefusal('the named task has no reliably recorded execution path, so its conversation cannot be continued', {
          continueFromTaskId: parentTaskId,
          reason: 'unusable recorded execution path',
          session: SESSION_CODES.continuationUnavailable,
        });
      }
      if (!samePath(recordedExecution, execution)) {
        throw this.continuationRefusal('the named task ran in another execution directory, so its conversation was not continued', {
          continueFromTaskId: parentTaskId,
          reason: 'different execution directory',
          session: SESSION_CODES.continuationPathMismatch,
        });
      }
    }
    return parent;
  }

  /**
   * Re-check the three facts that make a preflight step legal: not disposed, not
   * cancelled, and still authorized for exactly this task and source workspace.
   * @param {object} task - pending record.
   * @param {string} phase - the step that just completed.
   * @returns {void}
   */
  assertLive(task, phase) {
    if (this.aborted) {
      throw new JobError(JOB_CODES.disposed, 'the plugin was disposed while the task was starting', { phase });
    }
    if (task.cancelRequested || task.controller.signal.aborted) {
      throw new JobError(JOB_CODES.cancelled, `the task was cancelled during ${phase}`, {
        phase,
        reason: task.cancelledBy ?? 'request',
      });
    }
    if (this.delegationEnabled !== true) {
      throw new JobError(JOB_CODES.notAuthorized, 'delegation is disabled', { phase });
    }
  }

  /**
   * Whether the task has been asked to stop.
   * @param {object} task - task record.
   * @returns {boolean} true when cancellation was requested.
   */
  isCancelled(task) {
    return task.cancelRequested === true || task.controller.signal.aborted === true;
  }

  /**
   * Whether a delegated run may be offered a per-call permission bridge.
   *
   * The question is capability, not configuration, and it is answered by the
   * deployment: a bridge is offered only when the entry point says it can surface
   * pending requests and accept a decision from a commander (`deps.permissionBridge`
   * is a function returning a bridge). A deployment without that seam keeps the
   * original fail-closed behaviour for every run, and nothing in this module
   * invents a second way to grant anything.
   * @returns {boolean} true when a bridge may be created for a run.
   */
  permissionBridgeAvailable() {
    return typeof this.deps?.permissionBridge === 'function' && this.aborted !== true;
  }

  /**
   * Create the permission bridge for one task, or `null`.
   *
   * The bridge belongs to the task and to the run inside it. Its observers are
   * wired here rather than in the runtime so the task record — not the runner —
   * owns the phase, the execution-time accounting and the evidence trail: those
   * are task lifecycle facts, and the runner has no authority over the budget.
   *
   * The factory is called with the exact facts the commander is later asked to
   * recognise: the task and the connection that owns it.
   * @param {object} task - the running task.
   * @returns {object | null} a bridge to arm, or null when unavailable.
   */
  createPermissionBridge(task) {
    if (!this.permissionBridgeAvailable()) return null;
    let bridge;
    try {
      bridge = this.deps.permissionBridge({
        taskId: task.taskId,
        connectionId: task.connectionId,
        workspacePath: task.executionPath ?? null,
        standingSandboxMode: task.effective.worker.sandboxMode,
        snapshotInputs: async () => (await this.captureCandidate(task))?.digest ?? null,
        isolation: task.effective?.worker?.isolation ?? null,
        onPending: (view) => this.onPermissionPending(task, view),
        onSettled: (entry) => this.onPermissionSettled(task, entry),
        onBlocked: (facts) => this.stopForLocalBlock(task, 'The worker repeatedly requested the same operation after local permission refusal.', facts),
      });
    } catch (error) {
      // A factory that cannot produce a bridge is the same operator situation as a
      // deployment without the seam: the run keeps `never` and is not failed for
      // it. The refusal is logged rather than surfaced as a task error, because
      // "approvals are not bridged here" is a property of the deployment.
      this.deps?.logger?.warn?.('dsh-delegate: the per-call permission bridge could not be created', String(error?.code ?? ''));
      return null;
    }
    if (bridge === null || bridge === undefined || typeof bridge !== 'object' || typeof bridge.arm !== 'function') {
      return null;
    }
    return bridge;
  }

  /**
   * Create the ordinary-question bridge for one task, or null when the deployment
   * cannot offer one.
   *
   * The factory is the same shape as the permission factory: the engine owns the task
   * lifecycle, so it hands the bridge the two observer hooks that keep the task view and
   * the durable record honest. A deployment without the factory simply cannot surface
   * questions, which is the safe default.
   * @param {object} task - the running task.
   * @returns {object | null} a bridge to arm, or null when unavailable.
   */
  createQuestionBridge(task) {
    const factory = this.deps?.questionBridge;
    if (typeof factory !== 'function') return null;
    let bridge;
    try {
      bridge = factory({
        taskId: task.taskId,
        connectionId: task.connectionId,
        onBeforePending: async (view) => {
          if (this.decisions === null) return null;
          const saved = await this.decisions.registerLiveDecision({
            taskId: task.taskId,
            connectionId: task.connectionId ?? 'local-mcp',
            runId: task.runId ?? null,
            nodeId: task.planNodeId ?? null,
            requestId: view.requestId,
            sessionId: view.sessionId ?? null,
            callId: view.callId ?? null,
            repoId: task.placement?.repoId ?? null,
            scopeRevision: task.taskScope?.revision ?? null,
            questions: view.questions,
            liveDeadlineAt: view.deadlineAt ?? null,
          });
          return {
            decisionId: saved.decisionId,
            revision: saved.revision,
            category: saved.category,
          };
        },
        onPending: (view) => this.onQuestionPending(task, view),
        onSettled: (entry) => this.onQuestionSettled(task, entry),
      });
    } catch (error) {
      this.deps?.logger?.warn?.('dsh-delegate: the question bridge could not be created', String(error?.code ?? ''));
      return null;
    }
    if (bridge === null || bridge === undefined || typeof bridge !== 'object'
      || typeof bridge.arm !== 'function' || typeof bridge.answer !== 'function') {
      return null;
    }
    return bridge;
  }

  /**
   * Record one question set the worker is now waiting on.
   *
   * The task stays `running` and only its PHASE changes to `awaiting-question`, so
   * nothing that reads the state contract learns a new lifecycle value. The reason an
   * observation reports is `question` — immediately, not after a silence threshold.
   * @param {object} task - the running task.
   * @param {object} view - the bridge's bounded pending view.
   * @returns {void}
   */
  onQuestionPending(task, view) {
    if (TERMINAL.has(task.state)) return;
    task.question.pending = view;
    task.question.pausedAt = Date.now();
    if (task.state === TASK_STATES.running) task.phase = PHASE_AWAITING_QUESTION;
    this.checkpointHistory(task);
  }

  /**
   * Record one settled question set and account for the time spent waiting.
   * When a live question expires, it transitions to `pending_offline` and stops
   * the active round so execution slots are released without losing the decision.
   * @param {object} task - the task the question belonged to.
   * @param {object} entry - the bridge's bounded settled view.
   * @returns {void}
   */
  onQuestionSettled(task, entry) {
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
    if (this.decisions !== null && entry && entry.state !== 'answered') {
      const explicitCancel = entry.state === 'cancelled'
        && (task.cancelRequested === true || task.cancelledBy === 'user' || task.cancelledBy === 'delegation-disabled');
      const targetStatus = explicitCancel ? DECISION_STATUSES.cancelled : DECISION_STATUSES.pendingOffline;
      const reason = entry.state === 'expired'
        ? 'live-timeout'
        : (entry.reason ?? entry.state);
      const transitionPromise = this.decisions.transitionLiveDecision({
        taskId: task.taskId,
        decisionId: entry.decisionId ?? undefined,
        requestId: entry.requestId ?? undefined,
        targetStatus,
        reason,
        resolvedBy: task.cancelledBy ?? 'system',
      }).catch((err) => {
        this.deps?.logger?.warn?.('dsh-delegate: failed to transition decision state', err?.code ?? '');
      });
      if (!Array.isArray(task.pendingDecisionOps)) task.pendingDecisionOps = [];
      task.pendingDecisionOps.push(transitionPromise);
      if (entry.state === 'expired' && !TERMINAL.has(task.state)) {
        // Timeout preserves the question offline, stops the old round, and releases
        // the active worker slot instead of continuing or auto-approving.
        this.abortTask(task, 'question-timeout');
      }
    }
    // Back to execution, never to a new state: an answered question and an abandoned one
    // both leave the task `running` until the run itself reaches an outcome.
    if (task.state === TASK_STATES.running && task.phase === PHASE_AWAITING_QUESTION) {
      task.phase = PHASE_EXECUTE;
    }
    this.checkpointHistory(task);
  }

  /**
   * Record one request the worker is now waiting on.
   *
   * The task state stays `running` and only its PHASE changes, so nothing that
   * reads the state contract has to learn a new lifecycle value: a task waiting for
   * a decision is neither failed nor execution-complete, and its workspace lock,
   * concurrency slot and provider lease remain its own.
   *
   * The wait is NOT charged to the execution budget. The runner's own timer does
   * not observe it (the native tool call is paused, not the run), and the request
   * carries a separate bounded deadline of its own, so a paused call can never
   * turn into a timeout of the work.
   * @param {object} task - the running task.
   * @param {object} view - the bridge's redacted request view.
   * @returns {void}
   */
  onPermissionPending(task, view) {
    if (TERMINAL.has(task.state)) return;
    task.permission.pending = view;
    task.permission.pausedAt = Date.now();
    if (task.state === TASK_STATES.running) task.phase = PHASE_AWAITING_PERMISSION;
    // Durable checkpoint: a crash while the worker is PAUSED is exactly the case the
    // in-memory record cannot describe after a restart, so the pending request is
    // written now rather than only at terminal time.
    this.checkpointHistory(task);
  }

  /**
   * Record one settled request and account for the time spent waiting.
   * @param {object} task - the task the request belonged to.
   * @param {object} entry - the bridge's redacted settled view.
   * @returns {void}
   */
  onPermissionSettled(task, entry) {
    if (task.permission.pending !== null && entry?.requestId === task.permission.pending.requestId) {
      task.permission.pending = null;
    }
    if (task.permission.pausedAt !== null) {
      task.permission.pausedExecutionMs += Math.max(0, Date.now() - task.permission.pausedAt);
      task.permission.pausedAt = null;
    }
    if (entry !== null && entry !== undefined) {
      task.permission.evidence.push(entry);
      if (task.permission.evidence.length > 8) task.permission.evidence.shift();
    }
    if (typeof task.permission?.bridge?.summaryView === 'function') {
      task.permission.summary = task.permission.bridge.summaryView();
    }
    // Back to the execution phase, never to a new state: a settled request that was
    // allowed and one that was rejected both leave the task `running` until the run
    // itself reaches an outcome.
    if (task.state === TASK_STATES.running && task.phase === PHASE_AWAITING_PERMISSION) {
      task.phase = PHASE_EXECUTE;
    }
    this.checkpointHistory(task);
  }

  /**
   * Write a bounded, fire-and-forget history checkpoint for a LIVE task.
   *
   * Three deliberate properties:
   *
   *  * it is **serialized by the store**, so a pending checkpoint cannot interleave
   *    with the terminal write — the documents are whole-file atomic writes and one
   *    save runs at a time;
   *  * it **cannot resurrect a terminal task**: `HistoryStore` refuses to overwrite a
   *    terminal record with a live one, and this method re-checks the task's own state
   *    before the write lands, so a slow checkpoint that finishes after the run ended
   *    is dropped instead of rolling the record back to `running`;
   *  * it is **bounded and silent**. It shares `HISTORY_WRITE_TIMEOUT_MS`, records a
   *    failure as `historyError` and never rejects upward: a checkpoint is evidence,
   *    not a step the run depends on.
   * @param {object} task - live task record.
   * @returns {void}
   */
  checkpointHistory(task) {
    const history = this.history;
    if (history === null || history === undefined || typeof history.save !== 'function') return;
    if (TERMINAL.has(task.state)) return;
    let view;
    try {
      view = this.view(task);
    } catch {
      return;
    }
    // A save that is already queued for a NEWER snapshot wins; an older one is
    // discarded rather than allowed to publish a stale phase.
    this.historyCheckpointSeq = (this.historyCheckpointSeq ?? 0) + 1;
    task.historyCheckpointSeq = this.historyCheckpointSeq;
    const seq = this.historyCheckpointSeq;
    let timer = null;
    const bounded = new Promise((resolvePromise, rejectPromise) => {
      timer = setTimeout(() => {
        rejectPromise(new JobError(JOB_CODES.historyFailed, 'the history checkpoint exceeded its time budget', {
          code: 'HISTORY_WRITE_TIMEOUT',
          timeoutMs: HISTORY_WRITE_TIMEOUT_MS,
        }));
      }, HISTORY_WRITE_TIMEOUT_MS);
      timer.unref?.();
      Promise.resolve(history.save(view)).then(resolvePromise, rejectPromise);
    });
    void bounded
      .then(() => {
        // A LATER snapshot OF THIS SAME TASK has superseded this one. The counter is
        // global, so `this.historyCheckpointSeq` would let a concurrent task's
        // checkpoint discard this task's own successful write (and leave the
        // bookkeeping fields stale); the comparison is per task, against the
        // sequence this task last claimed.
        if (task.historyCheckpointSeq !== seq) return;
        // The run ended while this write was in flight: the terminal record is the
        // truth, and a live snapshot must never overwrite it.
        if (TERMINAL.has(task.state)) return;
        task.historyError = null;
        task.historySavedAt = Date.now();
      })
      .catch((error) => {
        task.historyError = {
          code: typeof error?.code === 'string' ? error.code : JOB_CODES.historyFailed,
          message: diagnostic(error?.message ?? error, 300),
        };
      })
      .finally(() => {
        if (timer !== null) clearTimeout(timer);
      });
  }

  /**
   * Decide one pending permission request for one task.
   *
   * This is the commander's only way to answer, and it is shaped like every other
   * refusal in this class: the identity comes from the authenticated caller, the
   * task owner is checked before anything is read, and an id this deployment cannot
   * prove belongs to the caller is answered as absent so the reply cannot be used
   * to discover other tasks.
   *
   * The chain of checks, all refusals:
   *
   *  1. the task exists and belongs to the deciding connection (a foreign task is
   *     `JOB_TASK_NOT_FOUND`, identical to an unknown one);
   *  2. delegation is still authorized and this task's own authorization is still
   *     valid (a switch turned off or a revoked grant stops the decision);
   *  3. the task is live and has a bridge with an outstanding request;
   *  4. the bridge decides the request — still pending, not past its deadline, and
   *     the fingerprint (when supplied) matching the bound operation exactly;
   *  5. only then does the outcome travel to the paused native tool call.
   *
   * The decision is NOT acceptance and NOT a standing grant: the task keeps
   * running afterwards, `selfApproved` stays false, and the Session's sandbox mode
   * is untouched.
   * @param {object} request - `taskId`, `requestId`, `decision`, optional `reason`,
   *   optional `fingerprint`, and the authenticated `connectionId` (supplied by the
   *   plane, never by the caller's body).
   * @returns {object} bounded result: `{ task, permission, hostAcceptance: null }`.
   * @throws {JobError} on any refusal.
   */
  decidePermission(_request) {
    throw new JobError(
      PERMISSION_CHANNEL_RETIRED,
      'per-call host permission approval has been retired in TaskBridge 2.0; routine tool risk is handled natively by DSH Auto Review, and host decisions use delegate_question_answer or delegate_decision',
      { retired: true, grantsAccess: false },
    );
  }

  /**
   * Answer one pending QUESTION for one task.
   *
   * The checks are the permission decision's, in the same order, because the identity
   * rule is the same: a task this caller cannot prove is answered as absent, a sentinel
   * task has no pending question, and the authorization is re-checked at the answer so
   * a switch turned off or a revoked grant cannot be bypassed by answering late.
   *
   * What is DIFFERENT is what the answer can do: nothing here grants access. The bridge
   * validates the batch against the questions the worker actually asked and settles the
   * paused tool call with the native answer shape. Any widening the worker then wants
   * still goes through {@link decidePermission}.
   * @param {object} request - `taskId`, `requestId`, `answers`, and the authenticated
   *   `connectionId` (supplied by the plane, never by the caller's body).
   * @returns {object} bounded result: `{ task, question, answer: receipt, hostAcceptance: null }`.
   * @throws {JobError} on any refusal.
   */
  decideQuestion(request) {
    const connectionId = typeof request?.connectionId === 'string' ? request.connectionId : null;
    if (connectionId === null) {
      throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', {});
    }
    const taskId = typeof request?.taskId === 'string' ? request.taskId.trim() : '';
    if (taskId === '') {
      throw new JobError(QUESTION_CODES.questionNotFound, 'taskId is required', { field: 'taskId' });
    }
    const task = this.tasks.get(taskId);
    if (task === undefined || task.connectionId !== connectionId) {
      throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId });
    }
    if (this.decisions !== null) {
      return this.decideQuestionDurable(task, request);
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
      if (error instanceof QuestionError) {
        throw new JobError(error.code, error.message, error.details);
      }
      throw error;
    }
    return {
      task: this.view(task),
      question: task.question.pending === null ? this.questionView(task) : redactDeep(task.question.pending),
      answer: { ...receipt, applied: true },
      // Explicit: answering a question is never an approval of anything.
      hostAcceptance: null,
    };
  }

  async decideQuestionDurable(task, request) {
    const connectionId = request.connectionId;
    const taskId = task.taskId;
    const requestId = typeof request?.requestId === 'string' ? request.requestId.trim() : '';
    const decisionId = typeof request?.decisionId === 'string' ? request.decisionId.trim() : '';
    const expectedRevision = request?.revision ?? request?.expectedRevision;
    const idempotencyKey = typeof request?.idempotencyKey === 'string' ? request.idempotencyKey.trim() : undefined;

    if (TERMINAL.has(task.state)) {
      // Allow idempotent replay even if task has already ended after a previously applied answer.
      if (idempotencyKey) {
        try {
          const check = await this.decisions.beginLiveAnswer({
            taskId,
            connectionId,
            decisionId: decisionId || undefined,
            requestId: requestId || undefined,
            expectedRevision,
            idempotencyKey,
            answers: request?.answers,
          });
          if (check.idempotent === true) {
            return {
              task: this.view(task),
              question: this.questionView(task),
              decision: check.record,
              answer: {
                requestId: check.record.requestId,
                decisionId: check.record.decisionId,
                revision: check.record.revision,
                taskId,
                callId: check.record.callId,
                applied: check.record.receipt?.nativeEvidence?.applied === true,
                idempotent: true,
              },
              hostAcceptance: null,
            };
          }
        } catch (err) {
          if (err instanceof DecisionStoreError && (err.code === DECISION_CODES.offlineOnly || err.code === DECISION_CODES.stateUnknown)) {
            throw new JobError(err.code, err.message, err.details);
          }
        }
      }
      throw new JobError(QUESTION_CODES.questionSettled,
        'this task has already ended; its pending question is history only', { taskId, state: task.state });
    }
    if (this.posture().authorized !== true) {
      throw new JobError(JOB_CODES.notAuthorized, 'delegation is no longer authorized, so no answer may be applied', {});
    }
    this.assertLive(task, 'question-decide');

    const answerSummary = Array.isArray(request?.answers)
      ? request.answers.map((a) => [a?.id, ...(Array.isArray(a?.selected) ? a.selected : []), a?.custom].filter(Boolean).join(':')).join('; ')
      : '';

    let locked = null;
    try {
      locked = await this.decisions.beginLiveAnswer({
        taskId,
        connectionId,
        decisionId: decisionId || undefined,
        requestId: requestId || undefined,
        expectedRevision,
        idempotencyKey,
        answers: request?.answers,
        answerSummary,
      });
    } catch (error) {
      if (error instanceof DecisionStoreError) {
        if (error.code === DECISION_CODES.notFound) {
          // Fall back to direct bridge check if no persisted decision exists (legacy in-flight case).
          locked = null;
        } else {
          throw new JobError(error.code, error.message, error.details);
        }
      } else {
        throw error;
      }
    }

    if (locked?.idempotent === true) {
      return {
        task: this.view(task),
        question: task.question.pending === null ? this.questionView(task) : redactDeep(task.question.pending),
        decision: locked.record,
        answer: {
          requestId: locked.record.requestId,
          decisionId: locked.record.decisionId,
          revision: locked.record.revision,
          taskId,
          callId: locked.record.callId,
          applied: locked.record.receipt?.nativeEvidence?.applied === true,
          idempotent: true,
        },
        hostAcceptance: null,
      };
    }

    const bridge = task.question?.bridge ?? null;
    if (bridge === null || bridge === undefined || typeof bridge.decide !== 'function') {
      if (locked?.record) {
        await this.decisions.commitLiveAnswer({
          taskId,
          decisionId: locked.record.decisionId,
          outcome: 'offline',
          reason: 'question-bridge-unavailable',
        }).catch(() => {});
      }
      throw new JobError(QUESTION_CODES.notPending, 'this task has no pending question', { taskId });
    }

    let receipt;
    try {
      receipt = bridge.decide({
        requestId: requestId || locked?.record?.requestId,
        answers: request?.answers,
      });
    } catch (error) {
      if (locked?.record) {
        const outcome = error instanceof QuestionError && error.code === QUESTION_CODES.answerInvalid
          ? 'reopen_pending_live'
          : (error instanceof QuestionError && (error.code === QUESTION_CODES.callGone || error.code === QUESTION_CODES.expired)
            ? 'offline'
            : 'unknown');
        await this.decisions.commitLiveAnswer({
          taskId,
          decisionId: locked.record.decisionId,
          outcome,
          reason: error?.code ?? 'bridge-error',
        }).catch(() => {});
      }
      if (error instanceof QuestionError) {
        throw new JobError(error.code, error.message, error.details);
      }
      throw error;
    }

    let committed = locked?.record ?? null;
    if (locked?.record) {
      committed = await this.decisions.commitLiveAnswer({
        taskId,
        decisionId: locked.record.decisionId,
        outcome: 'applied',
        callId: receipt.callId,
        nativeEvidence: { applied: true, answeredAt: receipt.answeredAt },
      });
    }
    return {
      task: this.view(task),
      question: task.question.pending === null ? this.questionView(task) : redactDeep(task.question.pending),
      ...(committed ? { decision: committed } : {}),
      answer: {
        ...receipt,
        ...(committed ? { decisionId: committed.decisionId, revision: committed.revision } : {}),
        applied: true,
      },
      hostAcceptance: null,
    };
  }

  /**
   * List open (or all) durable host decisions visible to one authenticated connection.
   */
  listDecisions(connectionId, options = {}) {
    if (typeof connectionId !== 'string' || connectionId.trim() === '') return [];
    if (this.decisions === null) return [];
    return this.decisions.listForConnection(connectionId, options);
  }

  /**
   * Count open durable host decisions for one authenticated connection.
   */
  openDecisionCount(connectionId) {
    if (typeof connectionId !== 'string' || connectionId.trim() === '') return 0;
    if (this.decisions === null) return 0;
    return this.decisions.countOpenForConnection(connectionId);
  }

  /**
   * Read full decision details for one task owned by `connectionId`.
   */
  getDecision(connectionId, taskId, options = {}) {
    if (typeof connectionId !== 'string' || connectionId.trim() === '') {
      throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', {});
    }
    const cleanTaskId = typeof taskId === 'string' ? taskId.trim() : '';
    if (cleanTaskId === '') {
      throw new JobError(DECISION_CODES.invalid, 'taskId is required', { field: 'taskId' });
    }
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
      if (error instanceof DecisionStoreError) {
        throw new JobError(error.code, error.message, error.details);
      }
      throw error;
    }
  }

  /**
   * Resolve an offline decision, or stop an active round before redispatch/termination.
   * Never executes shell commands, modifies project authorization, or triggers promotion.
   */
  async resolveDecision(request) {
    const connectionId = typeof request?.connectionId === 'string' ? request.connectionId : null;
    if (connectionId === null) {
      throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', {});
    }
    const taskId = typeof request?.taskId === 'string' ? request.taskId.trim() : '';
    const decisionId = typeof request?.decisionId === 'string' ? request.decisionId.trim() : '';
    const action = typeof request?.action === 'string' ? request.action.trim() : '';
    if (!taskId || !decisionId || !action) {
      throw new JobError(DECISION_CODES.invalid, 'taskId, decisionId, and action are required');
    }
    if (this.decisions === null) {
      throw new JobError(DECISION_CODES.notFound, 'decision store is unavailable', { taskId });
    }

    const liveTask = this.tasks.get(taskId);
    if (liveTask !== undefined && liveTask.connectionId !== connectionId) {
      throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId });
    }

    // For stop_for_redispatch / terminate on a live task: stop the old round FIRST and
    // wait for native execution to settle before settling the decision record.
    let stoppedLiveRound = false;
    if (liveTask !== undefined && !TERMINAL.has(liveTask.state)
      && (action === 'stop_for_redispatch' || action === 'terminate')) {
      this.abortTask(liveTask, action === 'terminate' ? 'decision-terminate' : 'decision-redispatch');
      await Promise.race([
        liveTask.settled,
        new Promise((resolvePromise) => { setTimeout(resolvePromise, SETTLE_TIMEOUT_MS).unref?.(); }),
      ]);
      stoppedLiveRound = !liveTask.native.started || liveTask.native.settled === true;
    }

    let settled;
    try {
      settled = await this.decisions.resolveDecision({
        taskId,
        connectionId,
        decisionId,
        action,
        expectedRevision: request?.revision ?? request?.expectedRevision,
        note: request?.note,
        nonBlockingReason: request?.nonBlockingReason,
        idempotencyKey: request?.idempotencyKey,
        followUpTaskId: request?.followUpTaskId,
        keepOffline: request?.keepOffline === true,
      });
    } catch (error) {
      if (error instanceof DecisionStoreError) {
        throw new JobError(error.code, error.message, error.details);
      }
      throw error;
    }

    return {
      decision: settled.record,
      idempotent: settled.idempotent === true,
      ...(stoppedLiveRound ? { stoppedLiveRound: true } : {}),
      ...(liveTask ? { task: this.view(liveTask) } : {}),
      hostAcceptance: null,
    };
  }

  /**
   * Record the commander's delivery review for one finished task.
   *
   * This is the ONLY writer of a task's `hostAcceptance`, and it is deliberately the
   * narrowest write in the plugin. It does not decide a permission, change the switch,
   * a provider, a model, the isolation or a credential, merge a file, or create work:
   * it records "the host looked at what was delivered and concluded X" on a task whose
   * execution has already ended.
   *
   * The run's STATE is left `awaiting-host-review`. That is the compatibility anchor: an
   * older client keeps reading the same state, and `continueFromTaskId` keeps working.
   * The review conclusion lives in its own field.
   *
   * The chain of checks, all refusals:
   *  1. the task exists and belongs to the deciding connection (a foreign task answers
   *     exactly like an unknown one);
   *  2. the decision and note pass the closed vocabulary and the bound;
   *  3. closing the delegation switch does not prevent reviewing an existing result;
   *  4. the task is actually waiting for review AND its native executor has settled, so
   *     "still running" can never be recorded as reviewed;
   *  5. an existing decision is final: the SAME conclusion with the SAME note is an
   *     idempotent no-op, and a DIFFERENT one is refused (a correction is a follow-up
   *     task, not a rewrite of the record);
   *  6. only then is it stored — and the conclusion becomes visible ONLY once the durable
   *     write has confirmed it.
   *
   * Step 6 is the persistence contract: the decision is NOT put in
   * `task.hostAcceptance` before the store answers, so an ordinary read never shows a
   * conclusion the disk does not have. The request waits at most
   * {@link REVIEW_WRITE_TIMEOUT_MS}; exceeding it is UNCONFIRMED, not failed — the write
   * keeps running, the answer reports `reviewPersistence.state === 'timed-out'` with no
   * decision, and the late outcome updates memory either way. Writes are serialized per
   * task, and every attempt carries a token so a stale write cannot land on a newer
   * conclusion.
   * @param {object} request - `taskId`, `decision`, `note`, and the authenticated
   *   `connectionId` (from the plane, never from the caller's body). An optional integer
   *   `waitMs` bounds how long THIS CALL waits for durability (0 = the engine default).
   * @returns {Promise<object>} `{ task, hostAcceptance, reviewPersistence }` where `task`
   *   is the public view. `hostAcceptance` is non-null only for a confirmed decision.
   * @throws {JobError} on any refusal, and with `JOB_REVIEW_NOT_PERSISTED` once the write
   *   has genuinely FAILED (a timeout throws nothing).
   */
  async recordHostReview(request) {
    const connectionId = typeof request?.connectionId === 'string' ? request.connectionId : null;
    if (connectionId === null) {
      // No verified identity means no ownership proof: the same answer an unknown task gets.
      throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', {});
    }
    const taskId = typeof request?.taskId === 'string' ? request.taskId.trim() : '';
    if (taskId === '') {
      throw new JobError(JOB_CODES.reviewInvalid, 'taskId is required', { field: 'taskId' });
    }
    const { decision, note: rawNote } = reviewInput(request);
    const task = this.tasks.get(taskId);
    if (task === undefined || task.connectionId !== connectionId) {
      throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId });
    }
    // Recording a decision and replaying an applied transaction remain available
    // after switch-off. Starting new drift checks is separately authorized.
    // Only a finished execution can be reviewed. `awaiting-host-review` is the state the
    // engine records after a completed run, and `native.settled` is the second,
    // independent proof that the executor is gone: neither can be inferred by the caller.
    if (task.state !== TASK_STATES.awaitingHostReview || task.native?.settled !== true) {
      throw new JobError(JOB_CODES.reviewNotReviewable, 'this task is not awaiting host review', {
        taskId,
        state: task.state,
        phase: task.phase,
      });
    }

    // The note is redacted through the same bounded redaction the rest of the projection
    // uses, so a stored conclusion cannot smuggle a credential into history or a view. It
    // is NOT cut here: the bound was already enforced above.
    const note = redactText(rawNote);
    const summary = reviewSummary(request?.completionSummary);
    const acknowledgeBoundaryViolation = request?.acknowledgeBoundaryViolation === true;
    const candidate = this.reviewCandidateOf(task, decision, request.candidate);
    let resolvedPromo = null;
    if (task.placement?.mode === 'isolated') {
      resolvedPromo = await this.placementFor('isolated')
        .readPromotionState(task, { sourcePath: task.sourcePath, slotPath: task.executionPath })
        .catch(() => null);
    }
    const entry = this.beginReviewWrite(task, decision, note, summary, candidate, resolvedPromo, acknowledgeBoundaryViolation);
    return await this.awaitReviewWrite(task, entry, reviewWaitMs(request));
  }

  /**
   * Begin (or join) the durable write of one review decision. Only a write that is
   * genuinely IN FLIGHT locks the conclusion: `saving`/`timed-out` join the same
   * conclusion and refuse a different one; `failed` with no confirmed record frees the
   * conclusion for a new attempt; `saved` replays idempotently or refuses a conflict.
   * Decision, note and canonical `completionSummary` together form the review identity.
   * @param {object} task - task record (already proven reviewable and owned).
   * @param {string} decision - validated decision.
   * @param {string} note - normalized, redacted note.
   * @param {string | null} [completionSummary] - canonical, already-redacted summary.
   * @returns {object} the persistence entry this request must wait on.
   * @throws {JobError} when a different conclusion is recorded or already in flight.
   */
  beginReviewWrite(task, decision, note, completionSummary = null, candidate = null, resolvedPromo = null, acknowledgeBoundaryViolation = false) {
    this.assertRecordNotBeingRemoved(task.taskId);
    // K6: lock accepted transaction intent (checks both in-memory placement.promotion and disk tx.json).
    this.assertPromotionIntentAllows(task, decision, resolvedPromo);
    if (this.history === null || this.history === undefined || typeof this.history.save !== 'function') {
      // `persistHistory` answers success for the missing-store posture, which would let a
      // review be claimed as saved when nothing was written, so this is refused up front.
      throw this.reviewNotPersisted(
        'no durable history store is configured, so the review decision was not recorded', task, null,
      );
    }
    const current = this.reviewState.get(task.taskId) ?? null;
    const recorded = task.hostAcceptance ?? null;

    if (current !== null) {
      if (current.state === REVIEW_PERSISTENCE_STATES.saved) {
        return this.replayOrRefuse(task, recorded, decision, note, completionSummary);
      }
      if (current.state === REVIEW_PERSISTENCE_STATES.saving
        || current.state === REVIEW_PERSISTENCE_STATES.timedOut) {
        if (sameConclusion(current, decision, note, completionSummary)) return current;
        throw new JobError(JOB_CODES.reviewNotReviewable,
          'a different review decision is being recorded for this task; wait for it or send a follow-up task', {
            taskId: task.taskId,
            state: task.state,
            recorded: current.decision,
            requested: decision,
            persistence: current.state,
          });
      }
      // `failed`: nothing was recorded, so this is a genuine new attempt.
    }

    if (recorded !== null && recorded !== undefined) {
      return this.replayOrRefuse(task, recorded, decision, note, completionSummary);
    }

    const entry = {
      state: REVIEW_PERSISTENCE_STATES.saving,
      decision,
      note,
      completionSummary,
      candidate,
      acknowledgeBoundaryViolation: acknowledgeBoundaryViolation === true,
      token: (this.reviewSeq ?? 0) + 1,
      startedAt: this.clock(),
      confirmedAt: null,
      error: null,
    };
    this.reviewSeq = entry.token;
    this.reviewState.set(task.taskId, entry);
    // Started, deliberately not awaited: the request bounds how long IT waits, not how
    // long the write may take. A write still running when the request stops waiting must
    // be allowed to finish and publish its outcome.
    entry.done = this.writeReview(task, entry);
    entry.done.catch(() => undefined);
    return entry;
  }

  /**
   * Answer a request whose conclusion is already the recorded one, or refuse a conflict.
   * @param {object} task - task record.
   * @param {object} recorded - the recorded `hostAcceptance`.
   * @param {string} decision - requested decision.
   * @param {string} note - requested note.
   * @param {string | null} [completionSummary] - canonical summary this request states.
   * @returns {object} the saved persistence entry.
   * @throws {JobError} on a different conclusion.
   */
  replayOrRefuse(task, recorded, decision, note, completionSummary = null) {
    if (recorded !== null && recorded !== undefined
      && sameConclusion(recorded, decision, note, completionSummary)) {
      return {
        state: REVIEW_PERSISTENCE_STATES.saved,
        decision,
        note,
        completionSummary: typeof recorded.completionSummary === 'string' ? recorded.completionSummary : null,
        token: -1,
        done: Promise.resolve(true),
      };
    }
    throw new JobError(JOB_CODES.reviewNotReviewable,
      'this task already has a recorded review; send a follow-up task to record a correction', {
        taskId: task.taskId,
        state: task.state,
        recorded: recorded?.state ?? null,
        requested: decision,
      });
  }

  /**
   * Write one review decision to the durable store and publish its real outcome.
   *
   * Success publishes `task.hostAcceptance` and marks `saved` — this is the only place a
   * review becomes visible. Failure marks `failed`, records `historyError` and leaves
   * `hostAcceptance` null so a retry is legal. An outcome whose token is no longer current
   * is discarded: a stale write must never overwrite a newer conclusion.
   *
   * The view is snapshotted here WITH the decision, because the decision is not in memory
   * until the write lands: the durable record says exactly what the request said.
   * @param {object} task - task record.
   * @param {object} entry - the persistence entry being written.
   * @returns {Promise<boolean>} true when the decision is durable.
   */
  async writeReview(task, entry) {
    try {
      await this.withReviewCandidate(task, entry, () => this.history.save(this.viewForReviewWrite(task, entry)));
    } catch (error) {
      if (entry.validationError) return false;
      this.settleReviewWrite(task, entry, false, {
        code: typeof error?.code === 'string' ? error.code : JOB_CODES.historyFailed,
        message: diagnostic(error?.message ?? error, 300),
      });
      return false;
    }
    this.settleReviewWrite(task, entry, true, null);
    if (entry.decision === HOST_REVIEW_STATES.accepted) {
      await this.archiveAcceptedSession(task);
    }
    return true;
  }

  /**
   * Best-effort auto-archive of the DSH session after a task is durably accepted.
   * Never throws and never delays review confirmation beyond a tight bound.
   * @param {object} taskOrRecord - live task or historical task row.
   * @returns {Promise<boolean>} true when a host archive call succeeded.
   */
  async archiveAcceptedSession(taskOrRecord) {
    if (this.deps?.autoArchiveAcceptedSessions === false) return false;
    const firstId = (...values) => {
      for (const value of values) {
        if (typeof value === 'string' && value.trim() !== '') return value.trim();
      }
      return null;
    };
    let sessionId = firstId(
      taskOrRecord?.execution?.sessionId,
      taskOrRecord?.execution?.conversation?.sessionId,
      taskOrRecord?.conversation?.sessionId,
      taskOrRecord?.sessionId,
    );
    if (sessionId === null && typeof taskOrRecord?.taskId === 'string' && typeof this.deps?.sessionStore?.get === 'function') {
      try {
        const stored = await this.deps.sessionStore.get(taskOrRecord.taskId);
        sessionId = firstId(stored?.sessionId);
      } catch {
        sessionId = null;
      }
    }
    if (sessionId === null) return false;
    const ownTaskId = typeof taskOrRecord?.taskId === 'string' ? taskOrRecord.taskId : null;
    for (const live of this.tasks.values()) {
      if (live.taskId === ownTaskId || TERMINAL.has(live.state)) continue;
      const liveSessionId = firstId(
        live.execution?.sessionId,
        live.execution?.conversation?.sessionId,
        live.conversation?.sessionId,
      );
      if (liveSessionId === sessionId) return false;
    }
    let timer = null;
    try {
      const archived = await Promise.race([
        tryArchiveHostSession(this.deps, sessionId),
        new Promise((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(false), 2_000);
          timer.unref?.();
        }),
      ]);
      return archived === true;
    } catch {
      return false;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * Publish (or discard) the outcome of one review write.
   * @param {object} task - task record.
   * @param {object} entry - persistence entry.
   * @param {boolean} ok - whether the decision is durable.
   * @param {object | null} error - bounded history error when not.
   * @returns {void}
   */
  settleReviewWrite(task, entry, ok, error) {
    if (this.reviewState.get(task.taskId) !== entry) return;
    if (entry.state === REVIEW_PERSISTENCE_STATES.saved) return;
    if (ok) {
      task.hostAcceptance = {
        accepted: entry.decision === HOST_REVIEW_STATES.accepted,
        state: entry.decision,
        acceptedAt: entry.startedAt,
        by: HOST_REVIEW_BY,
        note: entry.note,
        ...(typeof entry.completionSummary === 'string' ? { completionSummary: entry.completionSummary } : {}),
        ...(entry.boundaryViolationAcknowledged === true ? { boundaryViolationAcknowledged: true } : {}),
      };
      task.historyError = null;
      task.historySavedAt = this.clock();
      entry.state = REVIEW_PERSISTENCE_STATES.saved;
      entry.confirmedAt = this.clock();
      entry.error = null;
      return;
    }
    task.hostAcceptance = null;
    task.historyError = error;
    task.historySavedAt = null;
    entry.state = REVIEW_PERSISTENCE_STATES.failed;
    entry.error = error;
  }

  /**
   * Wait for one review write, boundedly, and answer honestly about where it got to.
   *
   * Exceeding the bound is NOT a failure: the write is still running and may yet land, so
   * the caller is answered `timed-out` with `pending: true` and no decision. Reporting a
   * timeout as `JOB_REVIEW_NOT_PERSISTED` is the defect this replaces.
   * @param {object} task - task record.
   * @param {object} entry - persistence entry being awaited.
   * @param {number} timeoutMs - wait bound in milliseconds (0 = engine default).
   * @returns {Promise<object>} `{ task, hostAcceptance, reviewPersistence }`, JSON-safe.
   * @throws {JobError} when the write has actually failed.
   */
  async awaitReviewWrite(task, entry, timeoutMs) {
    if (entry.state !== REVIEW_PERSISTENCE_STATES.saved) {
      const bound = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : REVIEW_WRITE_TIMEOUT_MS;
      const outcome = await raceOutcome(entry.done, bound);
      if (outcome === REVIEW_OUTCOME_TIMEOUT
        && this.reviewState.get(task.taskId) === entry
        && entry.state === REVIEW_PERSISTENCE_STATES.saving) {
        entry.state = REVIEW_PERSISTENCE_STATES.timedOut;
      }
    }
    if (entry.state === REVIEW_PERSISTENCE_STATES.saved) {
      const view = this.view(task);
      const promotion = entry.promotion ?? (task.placement?.mode === 'isolated' ? view.placement?.promotion ?? null : null);
      return {
        task: view,
        hostAcceptance: view.hostAcceptance,
        reviewPersistence: view.reviewPersistence,
        ...(promotion ? { promotion } : {}),
      };
    }
    if (entry.state === REVIEW_PERSISTENCE_STATES.timedOut) {
      const view = this.view(task);
      const promotion = entry.promotion ?? (task.placement?.mode === 'isolated' ? view.placement?.promotion ?? null : null);
      return {
        task: view,
        hostAcceptance: view.hostAcceptance,
        reviewPersistence: view.reviewPersistence,
        ...(promotion ? { promotion } : {}),
      };
    }
    if (entry.validationError) throw entry.validationError;
    throw this.reviewNotPersisted(
      'the review decision could not be written to history, so it was not recorded',
      task,
      entry.error ?? task.historyError ?? null,
    );
  }

  /**
   * The in-flight review write of one task, if any.
   *
   * In-process only: the public projection carries no promise (JSON cannot), so a wire
   * consumer reads `reviewPersistence` and re-reads the task.
   * @param {string} taskId - task id.
   * @returns {Promise<boolean> | null} the write's own promise, or null when none is running.
   */
  reviewWriteDone(taskId) {
    const entry = this.reviewState.get(taskId) ?? null;
    if (entry === null || typeof entry.done?.then !== 'function') return null;
    if (entry.state !== REVIEW_PERSISTENCE_STATES.saving && entry.state !== REVIEW_PERSISTENCE_STATES.timedOut) return null;
    return entry.done;
  }

  /**
   * The refusal for a review that was not (and will not be) durable.
   * @param {string} message - explanation.
   * @param {object} task - task record.
   * @param {object | null} historyError - bounded history error.
   * @returns {JobError} the refusal, with the task's persistence state attached.
   */
  reviewNotPersisted(message, task, historyError) {
    const view = this.view(task);
    return new JobError(JOB_CODES.reviewNotPersisted, message, {
      taskId: task.taskId,
      historyError,
      reviewPersistence: view.reviewPersistence,
    });
  }

  /**
   * The public record of where a task's review decision is in its write.
   *
   * `hostAcceptance` answers "what conclusion is recorded?"; this answers "is it durable
   * yet?". Both are JSON data only — no promise, no handle — so they survive a wire hop.
   * @param {object} task - task record.
   * @returns {object} bounded persistence block.
   */
  reviewPersistenceView(task) {
    const entry = this.reviewState?.get(task.taskId) ?? null;
    const recorded = task.hostAcceptance ?? null;
    if (entry !== null) {
      const durable = entry.state === REVIEW_PERSISTENCE_STATES.saved;
      return {
        state: entry.state,
        decision: entry.decision,
        // Only a DURABLE decision can be acceptance, and only the document can say it is
        // durable: an in-flight entry never does.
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

  /**
   * Stop every outstanding request of one task and disarm its bridge.
   *
   * Called from every path that ends a run — a terminal state, cancellation,
   * switch-off or disposal — so a paused native tool call is released
   * instead of outliving the reason it was paused. The bridge is disposed LAST, so
   * the outstanding request is first settled with the right cause (`cancelled` for
   * a stop, `unavailable` for a disposal) and only then does the answerer go away.
   * @param {object} task - task record.
   * @param {string} [cause] - `stop` (default) or `dispose`.
   * @returns {void}
   */
  releasePermissionBridge(task, cause = 'stop') {
    const bridge = task.permission?.bridge ?? null;
    if (bridge === null || bridge === undefined) return;
    if (typeof bridge.summaryView === 'function') {
      try {
        task.permission.summary = bridge.summaryView();
      } catch {
        // Summary capture is best-effort observability before teardown.
      }
    }
    try {
      if (cause === 'dispose') bridge.dispose?.();
      else bridge.stop?.();
    } catch (error) {
      this.deps?.logger?.warn?.('dsh-delegate: the permission bridge could not be stopped', String(error?.code ?? ''));
    }
    if (task.permission.pending !== null) task.permission.pending = null;
    task.permission.pausedAt = null;
    if (cause === 'dispose') task.permission.bridge = null;
  }

  /**
   * Stop every outstanding QUESTION of one task and disarm its bridge.
   *
   * Same lifecycle as {@link releasePermissionBridge} and called from the same paths,
   * for the same reason: a worker paused on a question must be released with a native
   * refusal when the run is cancelled, switched off, revoked or disposed, instead of
   * waiting for an answer nobody will give.
   * @param {object} task - task record.
   * @param {string} [cause] - `stop` (default) or `dispose`.
   * @returns {void}
   */
  releaseQuestionBridge(task, cause = 'stop') {
    const bridge = task.question?.bridge ?? null;
    if (bridge === null || bridge === undefined) return;
    try {
      if (cause === 'dispose') bridge.dispose?.();
      else bridge.stop?.();
    } catch (error) {
      this.deps?.logger?.warn?.('dsh-delegate: the question bridge could not be stopped', String(error?.code ?? ''));
    }
    if (task.question.pending !== null) task.question.pending = null;
    task.question.pausedAt = null;
    if (cause === 'dispose') task.question.bridge = null;
  }

  /**
   * The bounded, public QUESTION block of one task.
   *
   * It is separate from {@link permissionView} on purpose and says so: `grantsAccess`
   * is always false, so no reader can mistake an answered question for an authorization.
   * `pending` carries the questions actually asked — text, options, and whether the
   * caller declared an intent — and never a reasoning stream or transcript.
   * @param {object} task - task record.
   * @returns {object} bounded question view.
   */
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

  /**
   * The bounded, public permission block of one task.
   *
   * `pending` is the request the commander has to decide (or `null`), `evidence` is
   * the settled trail, and `bridged`/`waiting` are stated so a client never has to
   * infer them from a phase string. `pausedExecutionMs` is reported because it is
   * the time that was NOT charged to the execution budget — an operator reading a
   * long run should be able to see how much of it was spent waiting for a decision.
   * @param {object} task - task record.
   * @returns {object} redacted permission view.
   */
  permissionView(task) {
    const pending = task.permission?.pending ?? null;
    const summary = typeof task.permission?.bridge?.summaryView === 'function'
      ? task.permission.bridge.summaryView()
      : (task.permission?.summary ?? {
        readAllowed: 0,
        policyAllowed: 0,
        policyRejected: 0,
        taskCommandReused: 0,
        commanderDecided: 0,
        activeTaskCommandGrants: 0,
      });
    return {
      bridged: false,
      waiting: pending !== null,
      pending,
      evidence: Array.isArray(task.permission?.evidence) ? task.permission.evidence : [],
      summary,
      ...(task.execution?.nativeReview ? { nativeReview: task.execution.nativeReview } : {}),
      pausedExecutionMs: task.permission?.pausedExecutionMs ?? 0,
      standingSandboxMode: task.effective?.worker?.sandboxMode ?? WORKSPACE_WRITE_SANDBOX_MODE,
      grantScope: 'dsh-native-auto-review',
    };
  }

  /**
   * Request cancellation of one live task and record why.
   *
   * The task's outstanding permission request is withdrawn FIRST (if it has one),
   * so the paused native tool call observes a cancelled question instead of a
   * controller abort it would learn about only after the tool returned. The
   * workspace lock, the concurrency slot and the provider lease are untouched here:
   * they are released by {@link finalize}, and only once the executor confirms it
   * stopped — a wait that was interrupted by a cancel is still a live executor.
   * @param {object} task - task record.
   * @param {string} reason - recorded provenance.
   * @returns {void}
   */
  abortTask(task, reason) {
    if (TERMINAL.has(task.state)) return;
    // The CAUSE decides how the outstanding request is settled, and only the
    // dispose path reports the channel as unusable: a plugin teardown must not be
    // dressed up as "the operator withdrew the question". A later explicit
    // `releasePermissionBridge(task, 'dispose')` is idempotent, so disposing here
    // does not double-settle.
    this.releasePermissionBridge(task, reason === 'dispose' ? 'dispose' : 'stop');
    this.releaseQuestionBridge(task, reason === 'dispose' ? 'dispose' : 'stop');
    task.cancelRequested = true;
    task.cancelledBy = task.cancelledBy ?? reason;
    try {
      task.controller.abort();
    } catch {
      // AbortController.abort() does not throw; kept for defence in depth.
    }
  }

  /**
   * Drive one admitted task to a terminal state.
   * @param {object} task - admitted task.
   * @returns {void}
   */
  drive(task) {
    void this.execute(task)
      .catch((error) => {
        // execute() already records failures; this guards against a programming
        // error escaping an already-settled task.
        if (task.state === TASK_STATES.running || task.state === TASK_STATES.pending) {
          task.state = TASK_STATES.failed;
          task.error = task.error ?? { code: JOB_CODES.internal, message: diagnostic(error?.message ?? error) };
          task.endedAt = Date.now();
        }
      })
      .finally(() => task.settle(task.finalizedAt !== null));
  }

  /**
   * Record a failed admission: the slot and every lease are released, the record
   * becomes terminal, and nothing is created. A consumed grant stays consumed,
   * and a tree that was created before the refusal is marked complete and kept.
   * @param {object} task - pending record.
   * @param {unknown} error - the refusal that ended admission.
   * @returns {Promise<void>} resolves once the refused task's capacity is returned.
   */
  async failAdmission(task, error) {
    this.clearPreflightDeadline(task);
    // Admission never created an executor, so any bridge it did create (it is
    // created just before the runner call, so normally none) is disposed here too.
    this.releasePermissionBridge(task, 'dispose');
    this.releaseQuestionBridge(task, 'dispose');
    if (Array.isArray(task.pendingDecisionOps) && task.pendingDecisionOps.length > 0) {
      await Promise.allSettled(task.pendingDecisionOps);
    }
    task.endedAt = task.endedAt ?? Date.now();
    // A preflight that ran out of budget is a timeout, not a cancellation: it is
    // the same budget the run itself would have failed on, and reporting it as
    // "cancelled" would hide that nobody asked to stop it.
    const timedOut = error?.code === JOB_CODES.timeout || (task.preflightTimedOut === true && this.isCancelled(task));
    const cancelled = !timedOut
      && (this.aborted || this.isCancelled(task)
        || error?.code === JOB_CODES.cancelled || error?.code === JOB_CODES.disposed);
    if (!TERMINAL.has(task.state)) {
      task.state = cancelled ? TASK_STATES.cancelled : TASK_STATES.failed;
      if (cancelled) {
        task.cancelledBy = task.cancelledBy ?? (this.aborted ? 'dispose' : 'request');
        task.error = null;
      } else {
        task.error = this.errorOf(error, task);
      }
    }
    // A tree prepared before the refusal is evidence, not garbage: it is kept and
    // marked complete so the host can inspect or dispose it explicitly. Both that
    // and the lease release are done by {@link finalize}, which is the single
    // release path for every exit. Admission failed before any native executor
    // existed, so the slot is returned immediately rather than staying occupied by
    // a record that will never run.
    await this.finalize(task);
    // A refused task is a failed task: the history document records it on the same
    // terms as a failed run, so an operator can see that a grant was spent and no
    // work was produced.
    await this.persistHistory(task);
    task.settle();
  }

  /**
   * Project a thrown refusal into a bounded task error.
   *
   * A session-placement refusal is also handled here, not only in the execution
   * path: `start()` raises these during admission, and reporting one as a generic
   * `JOB_START_FAILED` would hide the one code an operator can act on. A
   * continuation refusal keeps its `SESSION_*` cause in `details.session`.
   * @param {unknown} error - thrown value.
   * @param {object} [task] - the task record, when the error belongs to one.
   * @returns {object} error record.
   */
  errorOf(error, task = null) {
    if (error instanceof SessionPlacementRefusal && task !== null) {
      return this.conversationErrorOf(error, task);
    }
    return {
      code: typeof error?.code === 'string' ? error.code : JOB_CODES.failed,
      message: diagnostic(error?.message ?? String(error), 400) ?? 'the task could not start',
      details: redactDeep(error?.details ?? {}),
    };
  }

  /**
   * Shape one session-placement refusal into the task error an operator reads.
   * @param {object} error - placement refusal.
   * @param {object} task - the task the refusal belongs to.
   * @returns {{ code: string, message: string, details: object }} bounded error.
   */
  conversationErrorOf(error, task) {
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

  /**
   * Map any admission refusal onto a job refusal for the caller.
   * @param {unknown} error - thrown value.
   * @returns {JobError} refusal to throw.
   */
  admissionError(error) {
    if (error instanceof JobError) return error;
    const code = typeof error?.code === 'string' ? error.code : null;
    if (code !== null) {
      return new JobError(code, diagnostic(error?.message ?? 'the task could not start', 300)
        ?? 'the task could not start', redactDeep(error?.details ?? {}));
    }
    return new JobError(JOB_CODES.startFailed, diagnostic(error?.message ?? 'the task could not start', 300)
      ?? 'the task could not start', {});
  }

  /**
   * Release every lease this task still holds, newest first.
   * @param {object} task - task record.
   * @returns {void}
   */
  releaseLeases(task) {
    while (task.leases.length > 0) {
      const lease = task.leases.pop();
      try {
        this.locks.release(lease.path, lease.nonce);
      } catch {
        // Releasing a lease we no longer hold is a no-op by design.
      }
    }
  }

  /**
   * Execute one admitted task end to end. Records failures on the task; never throws.
   * @param {object} task - task record.
   * @returns {Promise<void>} resolves when the task reaches a terminal state.
   */
  async execute(task) {
    // A task cancelled or revoked while it was being handed over is never
    // published as `running`: the operator asked for it to stop, so it must not
    // appear to have started afterwards.
    if (!this.isCancelled(task)) {
      task.state = TASK_STATES.running;
      task.phase = 'execute';
      task.startedAt = Date.now();
      // The instant DSH really STARTED running this task, as the engine's own clock reads
      // it. `startedAt` stays the wall-clock fact the view and the history report; this is
      // the same moment expressed in the clock the monitors use, and it is what BOTH
      // reminders measure from: the ten-minute inspection (always, busy or quiet) and the
      // forty-minute delivery clock (until TaskBridge hands a new result to the commander).
      // A recorded start that disagrees wildly with that clock is not an elapsed time, so
      // the engine stamps its own instant instead of inheriting a foreign time base.
      const clockNow = this.clock();
      const plausible = Number.isFinite(task.startedAt) && task.startedAt > 0
        && task.startedAt <= clockNow
        && clockNow - task.startedAt <= MAX_PLAUSIBLE_START_SKEW_MS;
      task.runStartedAt = plausible ? task.startedAt : clockNow;
    }
    // The monitor exists from the moment the run is driven, so an executor that
    // produces nothing at all is still measured from its own state time instead of
    // being invisible. Its thresholds come from the snapshot this task froze at
    // admission, never from live settings: an edit mid-run must not retime a task
    // that is already in flight.
    //
    // `ensureMonitor` never REPLACES one: an observation started before this call
    // (against `startedAt`, i.e. while the task was still `pending`) already holds a
    // reference to the monitor, and swapping it here would leave that observer
    // watching an object that never receives another event.
    const monitor = this.ensureMonitor(task);
    // Arm the run's ON-DEMAND self-check timer. It is the one scheduler the monitor owns:
    // a run is inspected ONCE when it has really been running for `selfCheckSeconds`,
    // even when no host is waiting on it — and even while its model and tools stay busy.
    // The instant is the run's real start + `selfCheckSeconds` (the stamp set just above), so
    // queueing, admission and Session creation never arm it. finalize/cancel/dispose clear it
    // (see `releaseMonitor`).
    try {
      monitor.scheduleSelfCheck?.();
    } catch {
      // Scheduling can never block a run from starting.
    }
    try {
      await this.assertProviderAvailable(task.effective.worker.providerId, task.route.model, task);
      if (task.runId !== null) await this.assertRunActive(task.connectionId, task.runId);
      if (this.isCancelled(task)) {
        this.finishCancelled(task);
        return;
      }
      const workerSelection = {
        // The public profile id stays the operator-facing identity; the native
        // route is a separate fact the registry produced.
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
        stageAcceptanceCriteria: task.stageAcceptanceCriteria,
        workspacePath: task.executionPath,
        sourcePath: task.sourcePath,
        isolation: task.effective.worker.isolation,
        sandboxMode: task.effective.worker.sandboxMode,
        baseline: task.baseline,
        conflictContext: task.placement?.conflictContext ?? null,
        envSetupRequired: task.placement?.envSetupRequired === true,
        envSetupReason: task.placement?.envSetupReason ?? null,
        changedLockFiles: task.placement?.changedLockFiles ?? [],
        taskScope: task.taskScope,
        continuation: task.continueFromTaskId !== null,
        continueFromTaskId: task.continueFromTaskId,
      });

      // The last gate before a native agent exists. Everything above awaited at
      // least once; this re-check runs in the same step as the creation call.
      task.phase = PHASE_BEFORE_CREATE;
      this.assertLive(task, 'before-create');

      // The native executor comes into existence here. `started` is recorded
      // before the call and `settled` only once its promise has settled, on
      // success and on failure alike, so {@link finalize} can tell "no executor
      // was ever created" from "an executor may still be writing to the
      // workspace". Nothing below may release a lease or the slot before the
      // matching `settled` is true.
      //
      // The permission bridge is created BEFORE the executor exists (it is bound
      // in the run's setup, so the runtime also sees it) and is the answerer the
      // policy stance is installed for. A bridge is offered only when this
      // deployment can surface its requests to a commander at all; when it cannot,
      // the run keeps the fail-closed `never` stance and nothing about it changes.
      // Per-call permission bridge is retired in TaskBridge 2.0; native DSH Auto Review
      // handles routine tool risk under the `never` approval stance.
      task.permission.bridge = null;
      const questionBridge = this.createQuestionBridge(task);
      task.question.bridge = questionBridge;
      // `started` means "this task called the runner", not "the executor is
      // running": placement resolves before the runner sees an Agent, so the task
      // is handed over in `before-create` and only the executor's own events
      // ({@link onExecutionEvent}) publish `execute`.
      if (task.runId !== null) this.assertKnownRunActive(task.connectionId, task.runId);
      task.native.started = true;
      const pending = withWorkerProcessOwnership(task, () => runAgent(this.deps, {
        prompt,
        title: task.title,
        cwd: task.executionPath,
        selection: workerSelection,
        // The RUN's own budget, or `null` for "no total deadline" (the default).
        // An absent execution budget must not be sent as `undefined`: the runner
        // treats a non-positive/non-integer value the same way, but stating `null`
        // keeps the intent explicit in the request it receives.
        timeoutMs: Number.isFinite(task.effective.worker.executionTimeoutSeconds)
          ? task.effective.worker.executionTimeoutSeconds * 1000
          : null,
        signal: task.controller.signal,
        confirmNativeStop: task.runId !== null,
        ...(task.requestKey ? { onBeforePrompt: async (placement) => {
          await this.rememberConversation(task, placement);
          if (task.conversationSaved === false) {
            throw new JobError('JOB_SUBMISSION_IDENTITY_UNCONFIRMED', 'the native session identity could not be persisted');
          }
          if (task.runId !== null) await this.assertRunActive(task.connectionId, task.runId);
        } } : {}),
        // What this run does with its DSH conversation, frozen on the task at
        // creation: omitted means a new conversation, present means continue exactly
        // that task's thread. There is no directory-level mode to consult, so a
        // settings edit (or a legacy `reuse` value) cannot change it mid-run.
        ...(task.continueFromTaskId === null ? {} : { continueFromTaskId: task.continueFromTaskId }),
        // The task/connection/source facts a continuation identity must match.
        taskId: task.taskId,
        connectionId: task.connectionId,
        sourcePath: task.sourcePath,
        isolation: task.effective?.worker?.isolation ?? null,
        slotId: task.placement?.slotId ?? null,
        // The runner verifies the frozen task policy against the native session.
        sandboxMode: task.effective.worker.sandboxMode,
        placementMode: task.effective?.worker?.isolation ?? 'shared',
        delegated: true,
        // The ordinary-question answerer for THIS task's own Agent. Independent of the
        // approval stance: a `never` approval stance still lets the worker ask a
        // question, and answering one grants nothing.
        ...(questionBridge === null ? {} : { questionBridge }),
        configureDelegatedSession: this.deps.configureDelegatedSession,
        policyServices: this.deps.policyServices,
        // The engine is the authority for "may this chain be joined": a parent it
        // still holds is judged live here, and a parent recovered from the persisted
        // map is judged by the same rule through this hook.
        assertAdmissible: (parentTaskId) => this.assertAdmissible(parentTaskId, {
          sourcePath: task.sourcePath,
          // The directory the continued session must have used.
          executionPath: task.executionPath,
          connectionId: task.connectionId,
          selfTaskId: task.taskId,
        }),
        // The activity feed. `runAgent` already dispatches every native session
        // event here, and the monitor reads only the parts it classifies: whether
        // the event was progress, and (for a tool event) its name and call id.
        // Reasoning text, assistant text and tool arguments are never retained or
        // forwarded — there is no field in the summary they could travel in.
        // This hook is also the only execution evidence the phase trusts.
        onEvent: (event) => { this.onExecutionEvent(task, event); },
        verificationGate: task.verificationPlan ? undefined : async () => {
          if (task.localBlock || this.isCancelled(task)) return { allow: true };
          await monitor.reconcileWorkspaceEdits(task.baselineContent);
          return monitor.evaluateVerificationGate();
        },
        ...(task.verificationPlan ? { verifyDelivery: (options) => this.verifyDelivery(task, options) } : {}),
        // The DSH Agent Teams decision for THIS task's own Session. ABSENT when the task
        // froze none — a continuation whose chain recorded no decision, so the native
        // Session keeps whatever mode it already has instead of being overwritten by a
        // setting that was never about it.
        ...(task.agentTeams === null || task.agentTeams === undefined ? {} : {
          agentTeams: task.agentTeams,
          // A NARROW, strictly-boolean fact: is this the operator's default, or did a
          // person decide it? The runner uses it to refuse explicit/inherited choices on a
          // host with no agent-teams service, while the documented OFF default may proceed
          // unpublished. Always a boolean, never the freeze's own tri-state.
          agentTeamsImplicit: task.agentTeamsFromDefault === true,
        }),
      }));
      task.native.promise = pending;
      let run;
      try {
        run = await pending;
        task.native.settled = true;
      } catch (error) {
        task.native.settled = error?.details?.nativeStopped !== false;
        throw error;
      }

      const usage = enrichUsageReceipt(run.usage, task.continuationParentUsage, task.continueFromTaskId !== null);
      await this.rememberProviderBlock(task, run.providerFailure);
      await this.finishProviderProbe(task, run.outcome === RUN_OUTCOMES.completed && !run.providerFailure, run.providerFailure);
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
        // The provider/model/effort the run actually installed on the agent it
        // drove, plus the output budget it requested. Reported because a placed
        // run does not create its agent through `agents.create`, so `agentOptions`
        // is not observable for it — and "which model did this run on" must still
        // be answerable from the task record.
        selection: run.selection ?? null,
        maxTokens: run.maxTokens ?? null,
        ...(run.outputBudget ? { outputBudget: run.outputBudget } : {}),
        // The approval stance this run installed and read back, plus whether an
        // armed bridge was the answerer behind it. Recorded per run so "did this
        // task ask, or did it reject without asking" is answerable from the record.
        approval: run.approval ?? null,
        ...(run.nativeReview ? { nativeReview: run.nativeReview } : {}),
        ...(run.policyErrorCode ? { policyErrorCode: run.policyErrorCode } : {}),
        team: run.team ?? null,
        ...(run.toolIsolation ? { toolIsolation: run.toolIsolation } : {}),
        // Where the conversation landed. Reported per run so an operator can tell a
        // fresh session from a continued one, and which Workspace group it is in.
        conversation: run.conversation ?? null,
        verification: { ...monitor.verificationSummary(), ...(run.verification ?? {}) },
        cancelCause: run.cancelCause,
        error: run.error,
      };

      // Remember the thread this run drove, keyed by THIS task, so a later explicit
      // `continueFromTaskId` follow-up can continue exactly that conversation in
      // exactly this execution path. Only identity and provenance are stored; the
      // transcript stays in the native session log. A failure here is recorded and
      // never changes the run's outcome.
      await this.rememberConversation(task);

      // Evidence is captured even for a failed or cancelled run: a partial
      // change still needs to be visible to the host.
      let excludedVerification = null;
      if (task.placement?.mode === 'isolated') {
        // K5 (Spec §7.1–§7.2): UNCONDITIONALLY seal immutable candidate commit `T` FIRST
        // (independent of executionControl/verificationPlan), validate verification exclusion
        // consistency, and THEN build the unified review diff strictly from Store `base..T`.
        const placement = this.placementFor('isolated');
        const captureSlotSnapshot = this.executionControl !== null || task.verificationPlan !== null;
        const afterSnapshot = captureSlotSnapshot ? await this.captureCandidate(task) : null;
        let sealResult = null;
        try {
          if (task.verificationPlan && !afterSnapshot) throw new Error('candidate snapshot unavailable');
          sealResult = await placement.seal(task, { contentSnapshot: afterSnapshot });
          if (!sealResult?.candidateCommit || (afterSnapshot && (await this.captureCandidate(task))?.digest !== afterSnapshot.digest)) {
            throw new JobError('JOB_CANDIDATE_DRIFT', 'candidate changed during sealing');
          }
        } catch (error) {
          sealResult = null;
          task.placement.candidateCommit = null;
          task.diff = {
            error: {
              code: error?.code ?? 'AUDIT_FAILED',
              message: diagnostic(error?.message ?? error, 300),
            },
            files: [],
            fileCount: 0,
            patchText: '',
            patchTruncated: false,
          };
        }
        if (sealResult !== null) {
          const bindingCheck = validateSealedVerificationBinding(sealResult, task.verificationPlan);
          if (task.verificationPlan && task.execution.verification?.status === 'passed'
            && !(await this.verifyCheckBindings(task.executionPath, task.execution.verification))) {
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
            base: task.placement.base,
            candidateCommit: sealResult.candidateCommit,
          }).catch((error) => ({
            error: {
              code: error?.code ?? 'AUDIT_FAILED',
              message: diagnostic(error?.message ?? error, 300),
            },
            files: [],
            fileCount: 0,
            patchText: '',
            patchTruncated: false,
          }));
          if (task.diff && !task.diff.error && captureSlotSnapshot) {
            await this.applyDeliveryCandidateSnapshot(task, afterSnapshot, sealResult.candidateCommit);
          } else if (task.diff && !task.diff.error) {
            task.diff.candidate = { commit: sealResult.candidateCommit };
          }
        }
      } else {
        task.diff = await captureDiff(this.deps, task.executionPath, task.baseline).catch((error) => ({
          error: {
            code: error?.code ?? 'AUDIT_FAILED',
            message: diagnostic(error?.message ?? error, 300),
          },
          files: [],
          fileCount: 0,
          patchText: '',
          patchTruncated: false,
        }));
        if (this.executionControl !== null || task.verificationPlan !== null) await this.recordDeliveryCandidate(task);
      }

      if (this.finishLocalBlock(task)) return;
      if (run.outcome === RUN_OUTCOMES.cancelled || this.isCancelled(task)) {
        this.finishCancelled(task);
        return;
      }
      if (run.outcome === RUN_OUTCOMES.timedOut) {
        task.state = TASK_STATES.failed;
        task.phase = 'failed';
        task.error = { code: JOB_CODES.timeout, message: 'the task exceeded its time budget' };
        task.endedAt = Date.now();
        return;
      }
      const verification = task.execution.verification;
      if (run.outcome === RUN_OUTCOMES.completed && verification.status === 'blocked'
        && verification.hostVerification && task.diff.candidate?.digest === verification.snapshot) {
        task.state = TASK_STATES.awaitingHostVerification;
        task.phase = TASK_STATES.awaitingHostVerification;
        task.endedAt = Date.now();
        return;
      }
      if (task.placement?.mode === 'isolated' && (!task.placement.candidateCommit || task.diff?.error
        || !Array.isArray(task.diff?.files) || task.diff.candidate?.commit !== task.placement.candidateCommit
        || task.diff.candidateCommit !== task.placement.candidateCommit)) {
        task.state = TASK_STATES.failed;
        task.phase = 'failed';
        task.error = task.diff?.error ?? { code: 'AUDIT_FAILED', message: 'sealed review material unavailable' };
        task.endedAt = Date.now();
        return;
      }
      if (task.verificationPlan && run.verification
        && (verification.status !== 'passed' || task.diff.candidate?.digest !== verification.snapshot)) {
        task.state = TASK_STATES.failed;
        task.phase = 'failed';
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
        task.endedAt = Date.now();
        return;
      }
      if (run.outcome !== RUN_OUTCOMES.completed) {
        task.state = TASK_STATES.failed;
        // The phase states the same ending as the state, so a failed run never keeps
        // describing a creation or an execution.
        task.phase = 'failed';
        // Three endings that are not completion, kept apart because they need
        // different fixes:
        //  * the model was stopped by its own output budget (`max-tokens`) — raise
        //    the budget;
        //  * an agent-reported error — investigate the provider;
        //  * silence — investigate the run.
        // The budget ending is tested by the turn record, not by the runner's
        // message: the runner states a diagnostic for that case too, and reading the
        // message first would turn a settings change into a provider investigation.
        // A reasoning-only run never reaches this branch at all — the runner counts
        // reasoning as output, so it completes.
        const sessionBlocked = run.turnEnd?.reason === 'blocked';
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
          task.endedAt = Date.now();
          return;
        }
        const code = run.policyErrorCode
          ? run.policyErrorCode
          : (budgetExhausted
            ? JOB_CODES.outputTruncated
            : (reported ? JOB_CODES.executionFailed : JOB_CODES.noOutput));
        task.error = {
          code,
          message: budgetExhausted
            ? 'the delegated run stopped at its output token budget before producing an answer'
            : (reported ? run.error : 'the delegated run produced no output'),
          ...(budgetExhausted
            ? { details: { turnEnd: run.turnEnd ?? null, usage: run.usage ?? null } }
            : (run.providerFailure ? { details: { providerFailure: run.providerFailure } } : {})),
        };
        task.endedAt = Date.now();
        return;
      }

      if (task.placement?.mode === 'isolated') {
        await this.placementFor('isolated').markEnvReadyAfterDelivery(task).catch(() => {});
      }
      // Evaluate optional machine-checked taskScope against observed changes before
      // entering `awaiting-host-review`. Missing taskScope is reported as manual-review-only.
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
      // Persist delivery handoff `needsHostDecision` items into the durable DecisionStore
      // with deduplication so acceptance & managed-run advancement share one source of truth.
      if (this.decisions !== null && Array.isArray(task.execution?.handoff?.needsHostDecision)
        && task.execution.handoff.needsHostDecision.length > 0) {
        const handoffSource = task.execution.handoff.source === 'tool' ? 'delivery-handoff' : 'delivery-text';
        for (const item of task.execution.handoff.needsHostDecision) {
          const text = typeof item === 'string' ? item.trim() : '';
          await this.decisions.registerOfflineDecision({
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
            this.deps?.logger?.warn?.('dsh-delegate: failed to persist delivery handoff decision', err?.code ?? '');
          });
        }
      }
      task.state = TASK_STATES.awaitingHostReview;
      task.phase = 'awaiting-host-review';
      task.endedAt = Date.now();
    } catch (error) {
      if (this.finishLocalBlock(task)) return;
      if (this.isCancelled(task)) {
        this.finishCancelled(task);
        return;
      }
      task.state = TASK_STATES.failed;
      task.phase = 'failed';
      task.error = this.runErrorOf(error, task);
      task.endedAt = Date.now();
    } finally {
      await this.finishProviderProbe(task, false);
      await this.finishTask(task);
    }
  }

  /**
   * Shape any thrown value from the EXECUTION path into the bounded error record.
   *
   * A session-placement refusal keeps its own `SESSION_*` code as a detail and is
   * reported as the job-level `JOB_CONVERSATION_UNAVAILABLE` — or, when the run was
   * a `continueFromTaskId` follow-up, `JOB_CONTINUATION_REFUSED` — because the cause
   * an operator needs is "this harness cannot place the run in a Workspace" or "this
   * thread cannot be continued", not the name of the missing service. It is never
   * mapped onto a generic execution failure: the run did not fail, it never started.
   * @param {unknown} error - thrown value.
   * @param {object} [task] - the task record, when the error belongs to one.
   * @returns {{ code: string, message: string, details?: object }} bounded error.
   */
  runErrorOf(error, task = null) {
    if (error instanceof SessionPlacementRefusal) return this.conversationErrorOf(error, task ?? {});
    if (error instanceof RunError) {
      return { code: error.code, message: error.message, details: redactDeep(error.details ?? null) };
    }
    if (error instanceof JobError) return this.errorOf(error, task);
    return {
      code: typeof error?.code === 'string' ? error.code : JOB_CODES.internal,
      message: diagnostic(error?.message ?? error, 300),
    };
  }

  async captureCandidate(task) {
    try {
      return await captureContentSnapshot(this.deps, task.executionPath);
    } catch (error) {
      this.deps.logger?.warn?.('dsh-delegate: content snapshot unavailable', diagnostic(error?.message ?? error, 150));
      return null;
    }
  }

  async runTaskResult(taskId, owner) {
    const task = this.tasks.get(taskId);
    if (task?.connectionId === owner) {
      await task.settled;
      if (!task.cleanupSettled && task.native.started && !task.native.settled) {
        throw new JobError(JOB_CODES.nativeNotStopped, 'native executor has not stopped, run slot retained');
      }
    }
    return await this.storedTaskRow(taskId, owner);
  }

  async assertPreviousStage(task, { taskId, candidate }) {
    const previous = await this.storedTaskRow(taskId, task.connectionId);
    const expectedIsolation = task.effective?.worker?.isolation ?? 'shared';
    if (!task.runId || !previous || previous.state !== TASK_STATES.awaitingHostReview || previous.runId !== task.runId
      || previous.isolation !== expectedIsolation
      || !recordedDirectoryIs({ path: previous.sourcePath, digest: previous.sourcePathDigest }, task.sourcePath)) {
      throw new JobError('JOB_CANDIDATE_DRIFT', 'the previous stage has no verified delivery for this workspace');
    }
    if (expectedIsolation === 'isolated') {
      this.assertSealedBinding(previous);
      const placement = this.placementFor('isolated');
      const resolved = await this.resolveIsolatedPaths(previous);
      const { storePath } = await placement.checkSlotInPlace(previous, {
        sourcePath: resolved.sourcePath ?? task.sourcePath,
        slotPath: task.executionPath,
      });
      if (!storePath || !(await placement.verifyImmutableCandidateRef(storePath, previous))) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the previous isolated stage candidate commit could not be verified in store');
      }
    }
    return await this.assertVerifiedCandidate(previous, candidate, task.executionPath);
  }

  async verifyStageCandidate(taskId, owner, candidate, { allowPendingVerification = false } = {}) {
    const row = await this.storedTaskRow(taskId, owner);
    if (!row) throw new JobError('JOB_CANDIDATE_DRIFT', 'the stage task record is unavailable');
    const task = this.tasks.get(taskId);
    const identity = task ? null : await this.deps.sessionStore?.get(taskId);
    let path = task?.executionPath ?? identity?.executionPath ?? row.executionWorkspacePath;
    if (row.isolation === 'isolated' && recordedPathIsMasked(path)) {
      const resolved = await this.resolveIsolatedPaths(task ?? row);
      if (resolved.slotPath) path = resolved.slotPath;
    }
    const verification = row.execution?.verification;
    if (row.isolation === 'isolated') this.assertSealedBinding(row);
    if (allowPendingVerification && row.state === TASK_STATES.awaitingHostVerification) {
      if (!candidate || verification?.snapshot !== candidate || row.diff?.candidate?.digest !== candidate) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the pending verification candidate changed');
      }
      const current = await captureContentSnapshot(this.deps, path).catch(() => null);
      if (current?.digest !== candidate) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the workspace content drifted from the pending verification candidate');
      }
      return { row, path, snapshot: current };
    }
    if (row.isolation === 'isolated' && row.placement?.candidateCommit) {
      const placement = this.placementFor('isolated');
      const resolved = await this.resolveIsolatedPaths(task ?? row);
      const { inPlace, storePath } = await placement.checkSlotInPlace(task ?? row, {
        sourcePath: resolved.sourcePath ?? row.sourcePath,
        slotPath: resolved.slotPath ?? path,
      });
      if (!inPlace) {
        if (!storePath
          || !(await placement.verifyImmutableCandidateRef(storePath, row))
          || verification?.status !== 'passed'
          || verification.snapshot !== candidate
          || row.diff?.candidate?.digest !== candidate) {
          throw new JobError('JOB_CANDIDATE_DRIFT', 'the isolated stage candidate commit could not be verified in store');
        }
        return { row, path: resolved.slotPath ?? path, snapshot: { digest: candidate } };
      }
    }
    const snapshot = await this.assertVerifiedCandidate(row, candidate, path);
    return { row, path, snapshot };
  }

  async sealedPatchPage(taskId, owner, patchPage, patchDigest, patchPaths = undefined) {
    const row = await this.storedTaskRow(taskId, owner);
    if (!row) throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection');
    if (row.isolation !== 'isolated') throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'isolated task required');
    this.assertSealedBinding(row);
    const diff = await this.placementFor('isolated').buildReviewDiff(row, {
      patchPage,
      ...(patchPaths !== undefined ? { patchPaths } : {}),
    });
    if (!diff.page || (patchDigest !== undefined && patchDigest !== diff.page.patchDigest)) {
      throw new JobError('JOB_CANDIDATE_DRIFT', 'sealed patch unavailable or changed');
    }
    if (patchPage > 0 && !diff.page.patchText) throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'page out of range');
    return { taskId, ...diff.page, base: diff.baseHead, commit: diff.candidateCommit,
      candidate: row.diff.candidate.digest, withheld: diff.sensitiveTouchedCount,
      incompleteReasons: diff.patchIncompleteReasons ?? [] };
  }

  async runReviewMaterial(taskId, owner, candidate) {
    const row = await this.storedTaskRow(taskId, owner);
    if (row?.execution?.verification?.status !== 'passed'
      || row.execution.verification.snapshot !== candidate || row.diff?.candidate?.digest !== candidate) {
      throw new JobError('JOB_RUN_VERIFICATION_UNCONFIRMED', 'the candidate lacks stored passing checks');
    }
    const task = this.tasks.get(taskId);
    const identity = task ? null : await this.deps.sessionStore?.get(taskId);
    const path = task?.executionPath ?? identity?.executionPath ?? row.executionWorkspacePath;
    let head;
    let diff;
    if (row.isolation === 'isolated') {
      this.assertSealedBinding(row);
      const placement = this.placementFor('isolated');
      const resolved = await this.resolveIsolatedPaths(task ?? row);
      const { inPlace, storePath } = await placement.checkSlotInPlace(task ?? row, {
        sourcePath: resolved.sourcePath,
        slotPath: resolved.slotPath ?? path,
      });
      if (inPlace) {
        const before = await captureContentSnapshot(this.deps, resolved.slotPath ?? path);
        if (before.digest !== candidate || !(await this.verifyCheckBindings(resolved.slotPath ?? path, row.execution.verification))) {
          throw new JobError('JOB_CANDIDATE_DRIFT', 'the run candidate or its check inputs changed');
        }
      } else if (!storePath || !(await placement.verifyImmutableCandidateRef(storePath, row))) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the isolated candidate commit is unavailable in store');
      }
      head = row.placement.base;
      diff = await placement.buildReviewDiff(task ?? row, {
        base: row.placement.base,
        candidateCommit: row.placement.candidateCommit,
      });
    } else {
      head = row.baseline?.head ?? row.diff?.baseHead;
      const before = await captureContentSnapshot(this.deps, path);
      if (!head || before.digest !== candidate || !(await this.verifyCheckBindings(path, row.execution.verification))) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the run candidate or its check inputs changed');
      }
      diff = await captureDiff(this.deps, path, { head });
      const after = await captureContentSnapshot(this.deps, path);
      if (after.digest !== candidate) throw new JobError('JOB_CANDIDATE_DRIFT', 'the run candidate changed during the read');
    }
    const truncated = Boolean(diff.patchTruncated || diff.truncatedFiles || (diff.omittedUntrackedCount ?? 0) > 0);
    const withheld = Boolean(diff.patchWithheld || diff.sensitiveTouchedCount > 0);
    const incomplete = truncated || withheld;
    const stageChanges = row.diff?.incremental && typeof row.diff.incremental === 'object'
      ? {
        status: row.diff.incremental.status ?? 'unavailable',
        ...(typeof row.diff.incremental.fileCount === 'number' ? { fileCount: row.diff.incremental.fileCount } : {}),
        ...(Array.isArray(row.diff.incremental.files) ? { files: row.diff.incremental.files } : {}),
        ...(typeof row.diff.incremental.truncated === 'boolean' ? { truncated: row.diff.incremental.truncated } : {}),
        ...(typeof row.diff.incremental.headChanged === 'boolean' ? { headChanged: row.diff.incremental.headChanged } : {}),
      }
      : { status: 'unavailable' };
    return {
      candidate,
      baseHead: head,
      patch: diff.patchText,
      patchScope: 'cumulative-since-base-head',
      patchScopeNote: 'Patch is anchored to Git baseHead and may include earlier stages and preexisting workspace changes.',
      stageChanges,
      truncated,
      withheld,
      incomplete,
      incompleteness: {
        truncated,
        withheld,
        reasons: Array.isArray(diff.patchIncompleteReasons) ? diff.patchIncompleteReasons : [],
        sensitiveTouchedCount: diff.sensitiveTouchedCount ?? 0,
        omittedUntrackedCount: diff.omittedUntrackedCount ?? 0,
        omittedUntracked: Array.isArray(diff.omittedUntracked) ? diff.omittedUntracked : [],
        truncatedFiles: Boolean(diff.truncatedFiles),
        fileCount: diff.fileCount ?? 0,
      },
      checks: row.execution.verification.checks,
    };
  }

  async reverifyDelivery({ taskId, connectionId, candidate, verificationPlan, signal }) {
    if (candidate !== undefined) {
      if (verificationPlan !== undefined) {
        throw new JobError('JOB_VERIFICATION_PLAN_INVALID', 'a candidate retry uses its registered verification plan');
      }
      return await this.#verifyPendingDelivery({ taskId, connectionId, candidate, signal }, 'native');
    }
    let plan;
    try {
      plan = normalizeVerificationPlan(verificationPlan);
    } catch (cause) {
      throw new JobError('JOB_VERIFICATION_PLAN_INVALID', cause.message);
    }
    if (!plan) throw new JobError('JOB_VERIFICATION_PLAN_INVALID', 'verificationPlan is required');
    const row = await this.storedTaskRow(taskId, connectionId);
    const live = this.tasks.get(taskId);
    // K7 (Spec §7.3, E35): v1 explicitly refuses candidate-less reverifyDelivery for isolated deliveries.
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
    if (row.managedRun === true && !this.deps.runCoordinator) {
      throw new JobError('JOB_RUN_FINAL_REVIEW_REQUIRED', 'managed run final-review guardrail is unavailable');
    }
    const managedChecks = await this.deps.runCoordinator?.assertReviewAllowed(row);
    if (managedChecks && executionIdentity(plan) !== executionIdentity(managedChecks)) {
      throw new JobError('JOB_VERIFICATION_PLAN_INVALID', 'a managed delivery must keep its registered final checks');
    }
    const placement = await this.verificationPlacement(row, signal);
    if (!placement?.sessionId) {
      throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'the original native session is unavailable');
    }
    const path = placement.path;
    const baseHead = row.baseline?.head ?? row.diff?.baseHead ?? null;
    const lease = this.locks.acquire(path, { taskId, explicitRelease: true });
    try {
      const before = await captureContentSnapshot(this.deps, path);
      if (managedChecks && before.digest !== row.diff?.candidate?.digest) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the managed candidate changed; start a new run to verify the stage chain');
      }
      const planDigest = executionIdentity(plan);
      const previous = row.execution?.verification;
      const hostAccessStillAllowed = () => this.hasStandingHostVerificationAccess(row.sourcePath, signal);
      if (previous?.reverifyPlan === planDigest && previous.snapshot === before.digest
        && (previous.source !== 'host' || await hostAccessStillAllowed())
        && await this.verifyCheckBindings(path, previous)) {
        return { taskId, candidate: before.digest, status: 'passed', repeated: true };
      }
      if (baseHead && before.head !== baseHead) throw new JobError('JOB_CANDIDATE_DRIFT', 'the original workspace HEAD changed');
      const registeredPlanDigest = previous?.registeredPlanDigest;
      const matchesRegisteredPlan = registeredPlanDigest === planDigest || Boolean(managedChecks);
      const onHost = row.permission?.standingSandboxMode === FULL_WORKER_SANDBOX_MODE
        && matchesRegisteredPlan && await hostAccessStillAllowed();
      const executeChecks = onHost ? executeHostVerificationPlan : executeVerificationPlan;
      const checks = await executeChecks(plan, {
        sandbox: this.deps.getSandbox?.(), workspacePath: path, isolation: 'shared', signal, sessionId: placement.sessionId,
        assertBindings: onHost ? async () => {
          await this.assertStandingHostVerificationAccess(row, row.sourcePath, signal);
          if ((await captureContentSnapshot(this.deps, path)).digest !== before.digest) {
            throw new JobError('JOB_CANDIDATE_DRIFT', 'the candidate changed before the registered check');
          }
        } : undefined,
        snapshotInputs: async (check) => (await captureContentSnapshot(this.deps, path, check)).digest,
      });
      const after = await captureContentSnapshot(this.deps, path);
      if (signal?.aborted || before.digest !== after.digest) return { taskId, status: 'stale', checks };
      if (checks.some((check) => check.status === 'failed')) return { taskId, status: 'failed', checks };
      if (checks.length !== plan.length || checks.some((check) => check.status !== 'passed')) {
        return { taskId, status: 'blocked', checks };
      }
      const diff = await captureDiff(this.deps, path, { head: baseHead ?? before.head });
      const current = await captureContentSnapshot(this.deps, path);
      if (current.digest !== after.digest || signal?.aborted) return { taskId, status: 'stale', checks };
      if (onHost && !(await hostAccessStillAllowed())) return { taskId, status: 'blocked', checks };
      const candidate = { digest: current.digest };
      const verification = { status: 'passed', snapshot: current.digest, checks, reverifyPlan: planDigest,
        ...(registeredPlanDigest ? { registeredPlanDigest } : {}), ...(onHost ? { source: 'host' } : {}) };
      await this.history.update(taskId, (latest) => {
        if (latest.state !== TASK_STATES.awaitingHostReview || latest.hostAcceptance) {
          throw new JobError(JOB_CODES.reviewNotReviewable, 'the delivery is no longer awaiting a decision');
        }
        return { ...latest, diff: { ...latest.diff, ...diff, candidate }, execution: { ...latest.execution, verification } };
      });
      if (live) {
        live.diff = { ...live.diff, ...diff, candidate };
        live.execution.verification = verification;
      }
      return { taskId, candidate: current.digest, status: 'passed', checks };
    } finally {
      this.locks.release(path, lease.nonce);
    }
  }

  reviewCandidateOf(record, decision, requested) {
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

  async candidateWorkspacePath(record) {
    if (record.executionPath) return record.executionPath;
    if (recordedPathIsMasked(record.executionWorkspacePath)) return (await this.verificationPlacement(record)).path;
    const path = await resolveWorkspacePath(record.executionWorkspacePath).catch(() => null);
    if (record.isolation === 'isolated' || record.placement?.mode === 'isolated') {
      if (!path || !recordedDirectoryIs({ path: record.executionWorkspacePath, digest: record.executionPathDigest }, path)) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the isolated slot workspace is unavailable or changed');
      }
      return path;
    }
    if (!path || !recordedDirectoryIs({ path: record.sourcePath, digest: record.sourcePathDigest }, path)) {
      throw new JobError('JOB_CANDIDATE_DRIFT', 'the original workspace is unavailable or changed');
    }
    return path;
  }

  assertSealedBinding(record) {
    const facts = record.placement;
    const candidate = record.diff?.candidate;
    const planDigest = record.execution?.verification?.registeredPlanDigest;
    if (!facts?.candidateCommit || facts.candidateCommit !== candidate?.commit
      || (facts.candidateDigest ?? null) !== (candidate.digest ?? null)
      || (planDigest ?? null) !== (facts.registeredPlanDigest ?? null)
      || (planDigest && (!facts.verificationPlan || executionIdentity(facts.verificationPlan) !== planDigest))) {
      throw new JobError('JOB_CANDIDATE_DRIFT', 'sealed candidate or registered verification binding is missing');
    }
  }

  async assertVerifiedCandidate(record, candidate, path) {
    const verification = record?.execution?.verification;
    if (!candidate || verification?.status !== 'passed' || verification.snapshot !== candidate
      || record.diff?.candidate?.digest !== candidate) {
      throw new JobError('JOB_CANDIDATE_DRIFT', 'the recorded candidate lacks matching passing checks');
    }
    if (!(await this.verifyCheckBindings(path, verification))) {
      throw new JobError('JOB_CANDIDATE_DRIFT', 'the verified check inputs or environment changed');
    }
    const current = await captureContentSnapshot(this.deps, path).catch(() => null);
    if (current?.digest !== candidate) {
      throw new JobError('JOB_CANDIDATE_DRIFT', 'the verified candidate or its check inputs changed');
    }
    return current;
  }

  async withReviewCandidate(record, entry, write) {
    if (entry.decision !== HOST_REVIEW_STATES.accepted) {
      const result = await write();
      await this.deps.runCoordinator?.finalReviewRecorded?.(record, entry.decision).catch(() => {});
      return result;
    }
    let path;
    let lease;
    let current = record;
    let finalizeCleanup = null;
    let environmentRecheck = null;
    try {
      try {
        if (entry.historical) {
          current = (await this.storedTaskRow(record.taskId, record.connectionId)) ?? record;
        }
        const isIsolated = current?.isolation === 'isolated' || current?.placement?.mode === 'isolated';
        let recovered = null;
        if (isIsolated) {
          const isolated = this.placementFor('isolated');
          const paths = await this.resolveIsolatedPaths(current);
          const prior = await isolated.readPromotionState(current, paths);
          if (['applied', 'applying', 'needs-attention'].includes(prior?.state)) {
            recovered = await isolated.promote(current, {
              sourcePath: paths.sourcePath, recoveryOnly: true,
              onTransactionState: async (tx) => { current.placement.promotion = record.placement.promotion = tx; },
            });
          }
          if (!recovered) {
            this.assertSealedBinding(current);
            if (current.placement.registeredPlanDigest && (!entry.candidate
              || current.execution?.verification?.status !== 'passed')) {
              throw new JobError('JOB_CANDIDATE_DRIFT', 'registered verification has no confirmed passing candidate');
            }
            const { storePath } = await isolated.checkSlotInPlace(current, paths);
            if (!storePath || !(await isolated.verifyImmutableCandidateRef(storePath, current))) {
              throw new JobError('JOB_CANDIDATE_DRIFT', 'sealed candidate unavailable');
            }
          }
        }
        if (!recovered && entry.candidate) {
          if (isIsolated) {
            const placement = this.placementFor('isolated');
            const resolved = await this.resolveIsolatedPaths(current);
            const { inPlace, storePath } = await placement.checkSlotInPlace(current, {
              sourcePath: resolved.sourcePath,
              slotPath: resolved.slotPath,
            });
            if (inPlace) {
              path = resolved.slotPath ?? await this.candidateWorkspacePath(current);
              lease = this.locks.acquire(path, { taskId: current.taskId, explicitRelease: true });
              await this.assertVerifiedCandidate(current, entry.candidate, path);
              // Release slot mutex before promotion acquires S's mutex.
              this.locks.release(path, lease.nonce);
              lease = null;
            } else {
              // Slot was reused, deleted, or rebuilt: verify immutable candidate T in Store (Spec §7.3).
              const verification = current?.execution?.verification;
              if (!storePath
                || !(await placement.verifyImmutableCandidateRef(storePath, current))
                || verification?.status !== 'passed'
                || verification.snapshot !== entry.candidate
                || current.diff?.candidate?.digest !== entry.candidate) {
                throw new JobError('JOB_CANDIDATE_DRIFT', 'the isolated candidate commit could not be verified in store');
              }
              environmentRecheck = 'skipped-slot-reused';
            }
          } else {
            path = await this.candidateWorkspacePath(current);
            lease = this.locks.acquire(path, { taskId: current.taskId, explicitRelease: true });
            await this.assertVerifiedCandidate(current, entry.candidate, path);
          }
        }
        if (!recovered && current?.managedRun === true && !this.deps.runCoordinator) {
          throw new JobError('JOB_RUN_FINAL_REVIEW_REQUIRED', 'managed run final-review guardrail is unavailable');
        }
        if (!recovered) await this.deps.runCoordinator?.assertReviewAllowed(current);

        // Unified TaskBridge 2.0 acceptance blocking gate:
        // Block acceptance/promotion while any open/unknown/corrupted decision remains,
        // or when a declared `taskScope` failed or requires manual verification.
        // Recovery of an already-applying/applied isolated promotion transaction is preserved.
        if (!recovered && this.decisions !== null) {
          const blocking = this.decisions.blockingStatusForTask(current.taskId);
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
            {
              taskId: current.taskId,
              scopeEvaluation: current.scopeEvaluation,
            },
          );
        }

        // §8.2 Boundary violation gate: hard violations reject acceptance unless explicitly acknowledged.
        if (isIsolated) {
          const hardViolations = Array.isArray(current?.placement?.boundaryViolations)
            ? current.placement.boundaryViolations
            : [];
          if (!recovered && hardViolations.length > 0 && entry.acknowledgeBoundaryViolation !== true) {
            throw new JobError(
              JOB_CODES.boundaryViolation,
              'isolated worker accessed paths outside its slot; reject or pass acknowledgeBoundaryViolation: true to accept',
              {
                taskId: current.taskId,
                boundaryViolations: hardViolations,
              },
            );
          }
          if (hardViolations.length > 0 && entry.acknowledgeBoundaryViolation === true) {
            entry.boundaryViolationAcknowledged = true;
          }
        }

        // K6 (Spec §4.3, §7.4): promote runs OUTSIDE `if (entry.candidate)`, AFTER `assertReviewAllowed`,
        // and BEFORE `write()`, covering every `accepted` isolated delivery (including tasks without verificationPlan).
        if (isIsolated) {
          const placement = this.placementFor('isolated');
          const resolved = await this.resolveIsolatedPaths(current);
          const sourcePath = resolved.sourcePath ?? current.sourcePath;
          const liveTaskForPlan = this.tasks.get(current.taskId);
          const storedPlan = liveTaskForPlan?.verificationPlan
            ?? current?.placement?.verificationPlan
            ?? current?.execution?.verification?.hostVerification?.plan
            ?? null;
          const driftPlan = Array.isArray(storedPlan) && storedPlan.length > 0 ? storedPlan : null;
          const promoted = recovered ?? await placement.promote(current, {
            sourcePath,
            ...(driftPlan || current.placement.registeredPlanDigest ? {
              runVerificationPlan: (dir, options) => this.verifySourceDrift(current, sourcePath, dir, driftPlan, options),
            } : {}),
            onTransactionState: async (tx) => {
              if (record.placement && typeof record.placement === 'object') {
                record.placement.promotion = structuredClone(tx);
              }
              if (current !== record && current.placement && typeof current.placement === 'object') {
                current.placement.promotion = structuredClone(tx);
              }
              const liveTask = this.tasks.get(current.taskId);
              if (liveTask && liveTask !== record && liveTask.placement && typeof liveTask.placement === 'object') {
                liveTask.placement.promotion = structuredClone(tx);
              }
            },
          });
          entry.promotion = environmentRecheck
            ? { ...promoted.promotion, environmentRecheck }
            : promoted.promotion;
          if (record.placement && typeof record.placement === 'object') {
            record.placement.promotion = structuredClone(entry.promotion);
          }
          if (current !== record && current.placement && typeof current.placement === 'object') {
            current.placement.promotion = structuredClone(entry.promotion);
          }
          const liveTask = this.tasks.get(current.taskId);
          if (liveTask && liveTask !== record && liveTask.placement && typeof liveTask.placement === 'object') {
            liveTask.placement.promotion = structuredClone(entry.promotion);
          }
          finalizeCleanup = async () => {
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
      } catch (error) {
        // Persist non-acceptance promotion states (`conflict` / `needs-attention`) to history best-effort
        // so restart/UI/conflict-resume can inspect `conflictO`, `conflictingPaths`, and `preservedUserPaths`.
        const failedPromo = record?.placement?.promotion ?? current?.placement?.promotion ?? null;
        if (failedPromo && (failedPromo.state === 'conflict' || failedPromo.state === 'needs-attention')
          && this.history && typeof this.history.update === 'function') {
          await this.history.update(current.taskId, (row) => {
            if (!row || !row.placement) return row;
            return {
              ...row,
              placement: {
                ...row.placement,
                promotion: structuredClone(failedPromo),
              },
            };
          }).catch(() => {});
        }
        if (error instanceof WorkspaceError && error.code === LOCK_CODES.busy) {
          entry.validationError = new JobError(JOB_CODES.busy, error.message, redactDeep(error.details ?? {}));
        } else if (error instanceof PlacementError) {
          entry.validationError = new JobError(error.code, error.message, redactDeep(error.details ?? {}));
        } else {
          entry.validationError = error;
        }
        entry.state = REVIEW_PERSISTENCE_STATES.failed;
        throw entry.validationError;
      }
      if (current.managedRun && current.placement?.conflictContext) {
        // Journal the actual child before saving acceptance. Startup can repair
        // the run even when the process exits between history and control writes.
        await this.deps.runCoordinator?.noteFinalReviewTarget?.(current);
      }
      const result = await write();
      // Step 11 (Spec §7.4): ONLY delete promote-backup & temp refs AFTER durable write() confirms!
      if (typeof finalizeCleanup === 'function') {
        await finalizeCleanup();
      }
      await this.deps.runCoordinator?.finalReviewRecorded?.(current, entry.decision).catch(() => {});
      return result;
    } finally {
      if (lease) this.locks.release(path, lease.nonce);
    }
  }

  async verifySourceDrift(record, sourcePath, workDir, rawPlan, { signal } = {}) {
    const facts = record.placement;
    const plan = normalizeVerificationPlan(rawPlan);
    const ceiling = record.effective?.worker?.sandboxMode ?? record.permission?.standingSandboxMode;
    const controller = new AbortController();
    const runSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const workspacePath = await resolveWorkspacePath(workDir);
    const assertBindings = async () => {
      if (ceiling !== FULL_WORKER_SANDBOX_MODE || !plan || !Array.isArray(facts.carryPaths)
        || typeof facts.reverifyOnSourceDrift !== 'boolean'
        || executionIdentity(plan) !== facts.registeredPlanDigest
        || facts.registeredPlanDigest !== record.execution?.verification?.registeredPlanDigest) {
        throw new JobError('JOB_HOST_VERIFICATION_UNAVAILABLE', 'original verification inputs or authorization missing, submit a new task');
      }
      await this.assertStandingHostVerificationAccess(record, sourcePath, runSignal);
      await this.deps.runCoordinator?.assertReviewAllowed(record);
      runSignal.throwIfAborted();
    };
    if (this.hostVerificationExecutions.has(record.taskId)) throw new JobError('JOB_HOST_VERIFICATION_BUSY', 'verification already active');
    const completed = Promise.withResolvers();
    this.hostVerificationExecutions.set(record.taskId, {
      owner: record.connectionId, runId: record.runId, controller, done: completed.promise,
    });
    try {
      await assertBindings();
      const checks = await executeHostVerificationPlan(plan, {
        workspacePath, isolation: 'isolated', signal: runSignal, assertBindings,
        snapshotInputs: async (check) => (await captureContentSnapshot(this.deps, workspacePath, check)).digest,
      });
      await assertBindings();
      const passed = checks.length === plan.length && checks.every((check) => check.status === 'passed');
      return { status: passed ? 'passed' : 'failed', checks };
    } finally {
      this.hostVerificationExecutions.delete(record.taskId);
      completed.resolve();
    }
  }

  async assertHostVerificationActive(record, signal) {
    if (signal?.aborted || !this.posture().authorized) {
      throw new JobError('JOB_HOST_VERIFICATION_UNAVAILABLE', 'the host verification authorization is no longer active');
    }
    if (record.runId && this.executionControl) await this.assertRunActive(record.connectionId, record.runId);
  }

  async hasStandingHostVerificationAccess(path, signal) {
    if (signal?.aborted || !this.posture().authorized) return false;
    const mode = resolveWorkerSandboxMode(await this.settings.read(), path);
    return mode === FULL_WORKER_SANDBOX_MODE && !signal?.aborted && this.posture().authorized;
  }

  async assertStandingHostVerificationAccess(record, path, signal) {
    await this.assertHostVerificationActive(record, signal);
    if (!(await this.hasStandingHostVerificationAccess(path, signal))) {
      throw new JobError('JOB_HOST_VERIFICATION_UNAVAILABLE', 'the workspace full-access authorization is no longer active');
    }
  }

  async verificationPlacement(row, signal) {
    const identity = await this.deps.sessionStore?.get(row.taskId);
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
    if (row.isolation === 'shared' && samePath(path, source)) return { path, source, sessionId: identity.sessionId };
    if (row.isolation === 'isolated') return { path, source, sessionId: identity.sessionId };
    throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'the original workspace placement is unavailable');
  }

  // Only the authenticated operator route may invoke this. The caller supplies an
  // identity for the approved snapshot. Commands and results come from the engine.
  async operatorTaskOwner(taskId) {
    return this.tasks.get(taskId)?.connectionId ?? (await this.history?.load())?.find(row => row.taskId === taskId)?.connectionId;
  }

  async verifyOnHost(request) {
    return await this.#verifyPendingDelivery(request, 'host');
  }

  async #verifyPendingDelivery({ taskId, connectionId, candidate, signal }, source) {
    const row = await this.storedTaskRow(taskId, connectionId);
    if (!row) throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId });
    await this.assertHostVerificationActive(row, signal);
    this.assertRecordNotBeingRemoved(row.taskId);
    const verification = row.execution?.verification;
    if (row.state === TASK_STATES.awaitingHostReview && verification?.source === source) {
      await this.assertVerifiedCandidate(row, candidate, await this.candidateWorkspacePath(row));
      await this.deps.runCoordinator?.hostVerificationFinished?.(row, 'passed');
      return { taskId: row.taskId, candidate, status: 'passed', repeated: true };
    }
    const live = this.tasks.get(row.taskId);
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
    if (this.hostVerificationExecutions.has(row.taskId)) {
      throw new JobError('JOB_HOST_VERIFICATION_BUSY', 'host verification is already running for this task');
    }
    const completed = Promise.withResolvers();
    this.hostVerificationExecutions.set(row.taskId, {
      owner: row.connectionId, runId: row.runId, controller, done: completed.promise,
    });
    let path;
    let lease;
    let result;
    try {
      const placement = await this.verificationPlacement(row, runSignal);
      path = placement.path;
      if (source === 'native' && !placement.sessionId) {
        throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'the original native session is unavailable');
      }
      // K7 (E33): verify SlotPool occupancy lease ownership before acquiring WorkspaceLocks path mutex.
      if (row.isolation === 'isolated') {
        this.assertSealedBinding(row);
        const leaseOwner = row.placement?.conflictContext ? row.taskId : managedLeaseOwner(row.connectionId, row.runId) ?? row.taskId;
        const ownsSlot = await this.placementFor('isolated').verifySlotLeaseOwner(row, leaseOwner, {
          sourcePath: placement.source ?? row.sourcePath,
          slotPath: path,
        });
        if (!ownsSlot) {
          throw new JobError('JOB_CANDIDATE_DRIFT', 'the isolated slot lease is no longer held for pending verification');
        }
      }
      lease = this.locks.acquire(path, { taskId: row.taskId, explicitRelease: true });
      const current = await this.storedTaskRow(row.taskId, connectionId);
      if (current?.state === TASK_STATES.awaitingHostReview && current.execution?.verification?.source === source) {
        await this.assertVerifiedCandidate(current, candidate, path);
        await this.deps.runCoordinator?.hostVerificationFinished?.(current, 'passed').catch(() => {});
        return { taskId: row.taskId, candidate, status: 'passed', repeated: true };
      }
      if (current?.state !== TASK_STATES.awaitingHostVerification) {
        throw new JobError('JOB_REVIEW_NOT_REVIEWABLE', 'the pending verification changed');
      }
      const capture = () => captureContentSnapshot(this.deps, path);
      const config = () => captureBaselineConfigSnapshot(path);
      const before = await capture();
      const baselineConfig = config();
      const inputDigests = new Map(plan.map((check, index) => [check, nativeChecks[index].inputsDigest]));
      const snapshotInputs = async (check) => {
        await this.assertHostVerificationActive(row, runSignal);
        const snapshot = await captureContentSnapshot(this.deps, path, check);
        if (snapshot.digest !== inputDigests.get(check)) {
          throw new JobError('JOB_CANDIDATE_DRIFT', 'the original check inputs changed');
        }
        return snapshot.digest;
      };
      if (before.digest !== candidate || executionIdentity(baselineConfig?.digests) !== configurationDigest) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the original candidate or build configuration changed');
      }
      await Promise.all(plan.map(snapshotInputs));
      await this.assertHostVerificationActive(row, runSignal);
      const assertBindings = async () => {
        await this.assertHostVerificationActive(row, runSignal);
        if ((await capture()).digest !== candidate || executionIdentity(config()?.digests) !== configurationDigest) {
          throw new JobError('JOB_CANDIDATE_DRIFT', 'the original candidate or build configuration changed');
        }
      };
      const context = { workspacePath: path, isolation: row.isolation, signal: runSignal, snapshotInputs, assertBindings };
      const checks = source === 'host' ? await executeHostVerificationPlan(plan, context)
        : await executeVerificationPlan(plan, { ...context, sandbox: this.deps.getSandbox?.(), sessionId: placement.sessionId });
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
        ...previousVerification, status, checks, nativeChecks, source,
        ...(status === 'passed' ? { reverifyPlan: planDigest } : {}),
        ...(state === TASK_STATES.awaitingHostVerification ? { hostVerification: pending } : {}),
      };
      const error = state === TASK_STATES.failed ? status === 'failed'
        ? verificationCountError(checks) ?? { code: 'JOB_VERIFICATION_FAILED', message: 'registered checks failed during verification retry' }
        : { code: 'JOB_VERIFICATION_UNCONFIRMED', message: 'registered checks could not be confirmed in the native sandbox' } : null;
      await this.assertHostVerificationActive(row, runSignal);
      this.assertRecordNotBeingRemoved(row.taskId);
      await this.history.update(row.taskId, (latest) => {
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
        live.historySavedAt = this.clock();
      }
      result = { taskId: row.taskId, candidate, status, state, checks };
      if (row.isolation === 'isolated' && state !== TASK_STATES.awaitingHostVerification && (!row.runId || row.placement?.conflictContext)) {
        if (live) live.slotLeaseReleased = true;
        await this.placementFor('isolated').release(row.placement ?? live?.placement, row.taskId, {
          sourcePath: placement.source ?? row.sourcePath,
        }).catch(() => {});
      }
    } finally {
      if (lease) this.locks.release(path, lease.nonce);
      this.hostVerificationExecutions.delete(row.taskId);
      completed.resolve();
    }
    await this.deps.runCoordinator?.hostVerificationFinished?.(row, result.state === TASK_STATES.failed ? 'failed' : result.status);
    return result;
  }

  async verifyDelivery(task, { sessionId, attempt }) {
    const monitor = this.ensureMonitor(task);
    monitor.noteVerifiedProgress(`verify:${attempt}`);
    const before = await this.captureCandidate(task);
    if (before === null) return { status: 'blocked', checks: [], gateRetries: attempt };
    const onHost = task.effective.worker.sandboxMode === FULL_WORKER_SANDBOX_MODE;
    const signal = task.controller.signal;
    const configurationDigest = () => executionIdentity(captureBaselineConfigSnapshot(task.executionPath)?.digests);
    const registeredConfig = onHost ? configurationDigest() : null;
    const candidateMatches = (snapshot) => {
      if (!snapshot) return false;
      if (snapshot.digest === before.digest) return true;
      const delta = compareContentSnapshots(before, snapshot);
      return !delta.headChanged && !delta.truncated && delta.files.every((path) =>
        task.verificationPlan.every((check) => check.unrelatedPaths?.includes(path)));
    };
    const assertBindings = onHost ? async () => {
      if (!candidateMatches(await this.captureCandidate(task)) || configurationDigest() !== registeredConfig) {
        throw new JobError('JOB_CANDIDATE_DRIFT', 'the candidate or build configuration changed before the registered check');
      }
      await this.assertStandingHostVerificationAccess(task, task.sourcePath, signal);
    } : undefined;
    const executeChecks = onHost ? executeHostVerificationPlan : executeVerificationPlan;
    const checks = await executeChecks(task.verificationPlan, {
      sandbox: this.deps.getSandbox?.(), workspacePath: task.executionPath,
      isolation: task.effective.worker.isolation,
      sessionId, signal, assertBindings,
      snapshotInputs: async (check) => (await captureContentSnapshot(this.deps, task.executionPath, check)).digest,
      onCheck: ({ index, timeoutSeconds, status }) => {
        if (timeoutSeconds !== undefined) {
          monitor.activeCheck = { callId: `verify-${attempt}-${index}`, deadlineAt: this.clock() + timeoutSeconds * 1000 };
        } else {
          monitor.activeCheck = null;
          if (status === 'passed') monitor.noteVerifiedProgress(`verify:${attempt}:${index}`);
        }
      },
    });
    const after = await this.captureCandidate(task);
    if (!candidateMatches(after) || (onHost && configurationDigest() !== registeredConfig)) {
      return { status: 'stale', checks, gateRetries: attempt };
    }
    const blocked = checks.length !== task.verificationPlan.length
      || checks.some((check) => check.status === 'blocked' || check.status === 'timed-out')
      || (onHost && !(await this.hasStandingHostVerificationAccess(task.sourcePath, signal)));
    const failed = checks.some((check) => check.status === 'failed');
    const hostVerification = !onHost && blocked && !failed && canVerifyOnHost(task.verificationPlan, checks)
      && typeof this.history?.update === 'function'
      ? { plan: task.verificationPlan, planDigest: executionIdentity(task.verificationPlan),
        configurationDigest: executionIdentity(captureBaselineConfigSnapshot(task.executionPath)?.digests) }
      : null;
    return { status: failed ? 'failed' : blocked ? 'blocked' : 'passed', checks, gateRetries: attempt,
      snapshot: after.digest, repairable: failed && !blocked && attempt === 0 && !verificationCountError(checks),
      registeredPlanDigest: executionIdentity(task.verificationPlan),
      ...(onHost ? { source: 'host' } : {}),
      ...(hostVerification ? { hostVerification } : {}) };
  }

  async recordDeliveryCandidate(task) {
    const after = await this.captureCandidate(task);
    await this.applyDeliveryCandidateSnapshot(task, after, null);
  }

  async applyDeliveryCandidateSnapshot(task, after, candidateCommit = null) {
    task.diff.incremental = compareContentSnapshots(task.baselineContent, after);
    const parent = this.tasks.get(task.continueFromTaskId);
    task.initialContent = task.continueFromTaskId
      ? parent?.initialContent ?? null : task.baselineContent;
    task.diff.cumulative = compareContentSnapshots(task.initialContent, after);
    if (task.diff.cumulative.status === 'unavailable' && !task.initialContent) {
      task.diff.cumulative.reason = 'initial-snapshot-not-retained';
    }
    task.baselineContent = null;
    if (after === null) {
      if (candidateCommit) task.diff.candidate = { commit: candidateCommit };
      return;
    }
    task.diff.candidate = {
      digest: after.digest,
      ...(candidateCommit ? { commit: candidateCommit } : {}),
    };
    if (task.execution.verification.snapshot && task.execution.verification.snapshot !== after.digest) {
      if (task.execution.verification.status === 'passed'
        && await this.verifyCheckBindings(task.executionPath, task.execution.verification)) {
        task.execution.verification.snapshot = after.digest;
      } else {
        task.execution.verification.status = 'stale';
      }
    }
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

  /**
   * Make a cancelled task terminal and preserve its provenance.
   * @param {object} task - task record.
   * @param {string | null} [fallback] - provenance to record when nothing else did.
   * @returns {void}
   */
  finishCancelled(task, fallback = null) {
    task.state = TASK_STATES.cancelled;
    task.phase = 'cancelled';
    task.cancelledBy = task.cancelledBy ?? fallback ?? (task.cancelRequested ? 'request' : 'agent');
    task.endedAt = Date.now();
  }

  stopForLocalBlock(task, message, details) {
    if (task.state !== TASK_STATES.running || task.localBlock || this.isCancelled(task)) return;
    task.localBlock = { code: JOB_CODES.localExecutionBlocked, message, details };
    this.abortTask(task, 'local-execution-blocked');
  }

  finishLocalBlock(task) {
    if (!task.localBlock) return false;
    task.state = TASK_STATES.failed;
    task.phase = 'failed';
    task.error = task.localBlock;
    task.endedAt = Date.now();
    return true;
  }

  /**
   * Build the activity monitor for one task.
   *
   * Thresholds come from the task's own frozen effective snapshot. They are
   * therefore immutable for the life of the run: `setMonitoring` affects the next
   * admission, never one already executing. The engine's clock and wait seams are
   * handed to every monitor so all of them observe one time source.
   * @param {object} task - admitted task record with `effective`.
   * @returns {object} the task's monitor.
   */
  createMonitor(task) {
    const monitoring = task.effective?.monitoring ?? null;
    return new TaskMonitor(task, {
      now: () => this.clock(),
      ...(task.verificationPlan ? {} : { captureVerificationSnapshot: () => this.captureCandidate(task) }),
      ...(this.observationWait === undefined ? {} : { wait: this.observationWait }),
      waitSliceMs: this.observeSliceMs,
      // The scheduler seam. Production leaves it absent and gets the real (unref'd)
      // timer; a test injects its own so the scheduled self-check is driven at the
      // instant it was armed for instead of waiting ten minutes of wall time.
      ...(this.timerSeam === undefined ? {} : { setTimeout: this.timerSeam.setTimeout, clearTimeout: this.timerSeam.clearTimeout }),
      selfCheckSeconds: monitoring?.selfCheckSeconds ?? MONITORING_DEFAULTS.selfCheckSeconds,
      // The ONE notification interval this product measures: consecutive time without
      // real progress, reported as a run progress check asking the commander to look.
      // `0` means the operator switched it off for this run.
      attentionSeconds: monitoring?.attentionSeconds ?? MONITORING_DEFAULTS.attentionSeconds,
      repeatFailureThreshold: monitoring?.repeatFailureThreshold ?? MONITORING_DEFAULTS.repeatFailureThreshold,
      onTestStall: (stage, facts) => {
        if (stage === 'steer') {
          task.permission?.bridge?.steer?.('The same pytest cases have failed again. Inspect the existing result, isolate one failing case and change the diagnosis before retrying. Report a blocker if you cannot make progress within the task scope.');
        } else {
          this.stopForLocalBlock(task, 'The same pytest failures persisted after local feedback. The workspace is available for diagnosis and continuation.', facts);
        }
      },
      log: (message, detail) => this.deps?.logger?.warn?.(message, detail),
    });
  }

  /**
   * Return this task's monitor, creating it only when there is none.
   *
   * There is exactly ONE monitor per task. A task may be observed before `execute`
   * creates its monitor (the task is `pending` but already admitted, so its frozen
   * thresholds are known), and the observation holds a reference to whatever it
   * got. Replacing the monitor later — which an unconditional assignment would do —
   * would leave that observer watching an object that never receives another event,
   * so it would stay silent forever. Creation therefore happens at most once, and
   * the threshold source is the frozen snapshot either way.
   * @param {object} task - task record (admitted, so `effective` is resolved).
   * @returns {object} the task's single monitor.
   */
  ensureMonitor(task) {
    if (task.monitor === null || task.monitor === undefined) task.monitor = this.createMonitor(task);
    return task.monitor;
  }

  /**
   * Stop one task's monitor and release any observation waiting on it.
   *
   * Idempotent, and never touches the worker: an observation that ends is a reader
   * leaving, not a run being stopped. The activity is finalized at the task's own
   * end so a later view or a stored record cannot report an idle (or tool-elapsed)
   * span that keeps growing after the run stopped.
   * @param {object} task - task record.
   * @returns {void}
   */
  releaseMonitor(task) {
    const monitor = task?.monitor ?? null;
    if (monitor === null || monitor === undefined) return;
    try {
      // `dispose` both finalizes the activity and clears the scheduled self-check, so a
      // finished, failed, cancelled or torn-down run leaves NO timer behind.
      monitor.dispose(Number.isFinite(task.endedAt) ? task.endedAt : this.clock());
    } catch {
      // A monitor that refuses to dispose is a defect, not a reason to leave a
      // task unsettled; the observer set is cleared below regardless.
    }
  }

  /**
   * Whether a task currently has a native tool call outstanding.
   *
   * The monitor keeps the last tool span it was told about. What that means is the
   * ENGINE's judgement, not the monitor's: a run in its permission wait is not
   * "waiting on a tool" (the request carries its own reason), and a settled run is
   * not waiting on anything. So the monitor is asked for a duration, and the answer
   * about meaning is decided here.
   * @param {object} task - task record.
   * @returns {boolean} true when the summary should describe a running tool.
   */
  toolActive(task) {
    const monitor = task?.monitor ?? null;
    if (monitor === null || monitor === undefined || monitor.disposed === true) return false;
    if (task.permission?.pending !== null && task.permission?.pending !== undefined) return false;
    return LIVE.has(task.state) && monitor.activity.tool !== null;
  }

  /**
   * Feed one native executor event to the run's monitor and, on real evidence that
   * the executor is working, publish `execute`.
   *
   * Only a live task still at {@link PHASE_BEFORE_CREATE} advances, so a late event
   * can never overwrite `awaiting-permission`, `review`, a terminal phase or a
   * `pending` task.
   * @param {object} task - running task record.
   * @param {unknown} event - native event dispatched by the runner.
   * @returns {void}
   */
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

  /**
   * The bounded, publishable activity block of one task view.
   *
   * Safe by construction: counts, timestamps and identifiers only. No transcript,
   * no reasoning, no tool arguments and no diff has a field here, so every existing
   * view (`get`, `list`, history, MCP) inherits a progress summary without
   * inheriting content.
   * @param {object} task - task record.
   * @returns {object | null} activity summary, or null for a task that never ran.
   */
  activityView(task) {
    const monitor = task?.monitor ?? null;
    if (monitor === null || monitor === undefined) return null;
    let at;
    try {
      // A settled record is described at its OWN recorded end (`finalize` writes it onto the
      // activity), so every elapsed value — including the delivery interval — is the span
      // the run really had. A live run is described at the engine's clock.
      const finalizedAt = monitor.activity?.final;
      at = finalizedAt !== null && finalizedAt !== undefined && Number.isFinite(finalizedAt.endedAt)
        ? finalizedAt.endedAt
        : this.clock();
      return monitor.snapshot({ at, toolActive: this.toolActive(task) });
    } catch {
      return null;
    }
  }

  /**
   * Await one bounded observation of a task.
   *
   * This is the documented seam the HTTP adapter (a later work unit) turns into an
   * endpoint. It answers ONE question — "is there anything the commander should
   * know right now, or should this request simply wait?" — and reports why it
   * returned.
   *
   * Contract:
   *
   *  * `waitMs` defaults to 25 s and is clamped to `[1, 25000]`. The wait is
   *    BOUNDED BY ONE WAIT: when it expires with nothing to report the reason is
   *    `heartbeat` and the caller re-issues. There is no internal re-wait, so the
   *    documented bound is the real upper bound of one call.
   *  * Reasons, in precedence order: `interrupted` (caller aborted, or the engine
   *    was disposed — the WORKER keeps running), then any terminal state
   *    (`ready`/`failed`/`cancelled`, which wins even over an `interrupted` caused
   *    by engine teardown, because the run really did reach that outcome), then
   *    `permission` (a per-call decision is outstanding), then `attention` (the
   *    silence reached `attentionSeconds`, claimed by exactly one observer), then
   *    `heartbeat`. Genuine progress never produces `attention`: it resets the
   *    silence instead.
   *  * The permission reason carries the FULL existing redacted request view,
   *    including its exact fingerprint and completeness facts. A shortened
   *    operation is not decidable, and an undecidable request is the one thing this
   *    feature must never produce.
   *  * An unknown task and another connection's task are the SAME refusal
   *    (`JOB_TASK_NOT_FOUND`, same message, same details), so the answer cannot be
   *    used to discover that an id exists.
   *  * The checks are re-run after the wait, before the summary is built, and the
   *    summary is built from the SAME task record the checks read. A permission
   *    request or a finish that lands while the caller is waiting is therefore
   *    reported, not lost.
   *  * Aborting an observation releases only its own listener and timer. It never
   *    cancels, restarts or resumes the worker, and never disturbs another
   *    observer of the same task.
   * @param {string} taskId - task to observe.
   * @param {object} [options] - `connectionId`, `waitMs` (default 25000, max 25000),
   *   `signal`, `ackFailureEventId` (acknowledge one delivered repeated-failure
   *   reminder by its exact `eventId`).
   * @returns {Promise<{ task: object, reason: string, permission: object | null,
   *   failure: object | null, failureAck: object | null, activity: object | null,
   *   selfCheck: object | null, wait: { waitMs: number, waitedMs: number, activitySinceWait: boolean } }>} observation.
   *   `failure` is present only when `attention` reports a repeated-tool-failure
   *   reminder; it carries a stable `eventId`, a tool name, a failure code, an
   *   operation digest and counts, and it is REDELIVERED on later observations until
   *   it is acknowledged — a lost answer does not lose the reminder.
   *   `failureAck` is present only when the caller asked to acknowledge.
   * @throws {JobError} `JOB_TASK_NOT_FOUND` for an unknown or foreign task.
   */
  async observeTask(taskId, options = {}) {
    const task = this.taskForObservation(taskId, options?.connectionId);
    const waitMs = clampObserveWait(options?.waitMs);
    const signal = options?.signal ?? null;

    // Acknowledgment is a write to the MONITOR'S reminder state only — never to the
    // task, its worker or its deadline — and it is bound to the exact eventId the
    // caller observed. The result travels back on this observation (`failureAck`),
    // so the caller learns whether its ack landed even when the observation itself
    // says nothing new. An unknown id changes nothing: a wrong ack must not
    // silence a live notification. An EMPTY or non-string id is an explicit
    // refusal (`event-id-required`), never a silent no-op.
    const failureAck = this.ackObservedFailure(task, options?.ackFailureEventId);

    if (this.aborted) return this.observationOf(task, OBSERVE_TASK_REASONS.interrupted, null, waitMs, 0, false, null, failureAck);
    if (signal !== null && signal.aborted === true) {
      return this.observationOf(task, OBSERVE_TASK_REASONS.interrupted, null, waitMs, 0, false, null, failureAck);
    }

    // Exactly one monitor per task, created at most once (see `ensureMonitor`).
    const monitor = this.ensureMonitor(task);

    // A task that has already ended owes the caller its outcome immediately: there
    // is nothing to wait for, and a `heartbeat` here would invite a pointless
    // re-request for a run that will never change again. The same is true of an
    // outstanding permission request, which is decidable right now.
    const immediate = this.settleReason(task);
    if (immediate !== null) {
      // Except for one thing a settled run can still change: its review decision may be
      // mid-write. Waiting for that write is what lets a caller who lost the answer to a
      // timed-out review learn the outcome here, instead of re-sending a decision (or
      // believing the review vanished). The wait is bounded and the report is honest
      // either way; nothing about the task's state is touched.
      const settledObservation = await this.awaitReviewSettlement(task, waitMs, signal, failureAck);
      if (settledObservation !== null) return settledObservation;
      return this.observationOf(task, immediate, monitor, waitMs, 0, false, null, failureAck);
    }

    // ONE bounded wait, and nothing more. `waitMs` is the caller's promise: a
    // documented `<= 25 s` observation must never become two waits back to back,
    // which would double it and blow an adapter's own request timeout. Re-issuing
    // is the caller's loop (the MCP tool in the next unit), not this method's.
    const progressAware = options.progressAware === true;
    const outcome = await this.waitForTaskReport(monitor, { waitMs, signal, progressAware });
    let reason = isPublicReason(outcome.reason) ? outcome.reason : OBSERVE_TASK_REASONS.heartbeat;

    // Late-event delivery: the summary is rebuilt from the record AFTER the wait,
    // and the checks below read the SAME `task` object the monitor loop examined.
    // A terminal state always wins — including over an `interrupted` produced by an
    // engine dispose, because the run really did reach an outcome — and a pending
    // request beats a silence report. `heartbeat` is the only reason that yields.
    const settled = this.settleReason(task);
    if (settled !== null) reason = settled;
    // A reminder superseded by a terminal state or a pending request above is dropped:
    // those outrank it, and a failure report must not describe a task that now needs a
    // different decision. The same rule covers the `checkpoint` classification: it is
    // carried only when the reason actually is `attention`.
    const failure = reason === OBSERVE_TASK_REASONS.attention ? (outcome.failure ?? null) : null;
    const reminder = reason === OBSERVE_TASK_REASONS.attention
      ? { checkpoint: outcome.checkpoint ?? null, progress: outcome.progress ?? null }
      : null;
    const observation = this.observationOf(
      task,
      reason,
      monitor,
      waitMs,
      outcome.waitedMs,
      outcome.activitySinceWait,
      failure,
      failureAck,
      reminder,
    );
    if (progressAware && (reason === OBSERVE_TASK_REASONS.heartbeat || reminder?.checkpoint === CHECKPOINTS.progress)) {
      observation.workerProgress = monitor.shortProgress();
    }
    return observation;
  }

  /**
   * Wait — boundedly — for a task's in-flight review write to settle.
   *
   * Only an UNCONFIRMED write is waited for: a saved decision is already visible in the
   * ordinary observation, and no write at all is the ordinary case. This never changes the
   * task's state and never decides anything; it only delays the answer so that a caller
   * who lost the reply to a slow review can still find out what happened.
   * @param {object} task - task record.
   * @param {number} waitMs - the caller's own wait bound.
   * @param {AbortSignal | null} signal - the caller's cancellation.
   * @returns {Promise<object | null>} an observation when the wait changed the answer, else null.
   */
  /**
   * Apply (or refuse) one caller acknowledgment and return the fact the observation
   * must publish.
   *
   * `null` means the caller did not acknowledge anything (`ackFailureEventId`
   * absent), in which case NO ack block appears on the observation at all — the
   * published shape an old caller receives is unchanged. A non-empty string is
   * forwarded to the monitor; an EMPTY string is an explicit refusal
   * (`event-id-required`), not a silent no-op, so both surfaces answer with the
   * same clear fact.
   * @param {object} task - task record.
   * @param {unknown} ackFailureEventId - the ack the caller carried, if any.
   * @returns {object | null} the ack result to publish, or null.
   */
  ackObservedFailure(task, ackFailureEventId) {
    if (ackFailureEventId === undefined || ackFailureEventId === null) return null;
    if (typeof ackFailureEventId !== 'string' || ackFailureEventId === '') {
      return { acknowledged: false, eventId: typeof ackFailureEventId === 'string' ? ackFailureEventId : null, reason: 'event-id-required' };
    }
    const monitorForAck = this.ensureMonitor(task);
    try {
      return monitorForAck.ackFailureReport(ackFailureEventId);
    } catch {
      return { acknowledged: false, eventId: ackFailureEventId, reason: 'ack-failed' };
    }
  }

  /**
   * The ack result of THIS observeTask call, passed explicitly into the settlement
   * branch. The receipt belongs to the CALL, not to the monitor: a shared store on
   * the monitor would let concurrent observations overwrite each other's verdicts
   * (a later refusal replacing an earlier success) and answer a caller that never
   * acked with another caller's receipt. Each settle wait therefore carries its own
   * ack result through its own argument.
   * @param {object} task - task record.
   * @param {number} waitMs - the caller's own wait bound.
   * @param {AbortSignal | null} signal - the caller's cancellation.
   * @param {object | null} failureAck - the ack result of THIS observation, or null.
   * @returns {Promise<object | null>} an observation when the wait changed the answer, else null.
   */
  async awaitReviewSettlement(task, waitMs, signal, failureAck = null) {
    const entry = this.reviewState.get(task.taskId) ?? null;
    if (entry === null) return null;
    if (entry.state !== REVIEW_PERSISTENCE_STATES.saving && entry.state !== REVIEW_PERSISTENCE_STATES.timedOut) return null;
    if (entry.done === undefined) return null;
    const bound = Math.max(0, waitMs - OBSERVE_REVIEW_SETTLE_MARGIN_MS);
    if (bound === 0) return null;
    const started = this.clock();
    const outcome = await raceOutcome(entry.done, bound, signal);
    if (outcome === REVIEW_OUTCOME_TIMEOUT) return null;
    if (signal !== null && signal.aborted === true) return null;
    // The write settled inside the wait: report the resulting fact (confirmed or failed)
    // together with how long it took, without re-deriving the task's state. The ack
    // result is THIS call's own (passed in as an argument, never read from shared
    // state), so concurrent observations cannot cross their receipts.
    const reason = this.settleReason(task) ?? OBSERVE_TASK_REASONS.attention;
    const waitedMs = Math.max(0, this.clock() - started);
    return this.observationOf(task, reason, this.ensureMonitor(task), waitMs, waitedMs, true, null, failureAck);
  }

  /**
   * Run one bounded internal wait against a task's monitor.
   *
   * The monitor's loop reads the task's own fields through the SAME record, so no
   * step here re-reads a stale copy. This method owns only the registration that
   * lets {@link dispose} release the waiter; it never touches the run.
   * @param {object} monitor - task monitor.
   * @param {object} input - `waitMs` and `signal`.
   * @returns {Promise<{ reason: string, waitedMs: number, activitySinceWait: boolean, selfCheck: object | null }>} outcome.
   */
  async waitForTaskReport(monitor, { waitMs, signal, progressAware }) {
    const registration = { controller: new AbortController() };
    this.observers.add(registration);
    const forwarded = new AbortController();
    const forward = () => {
      try {
        forwarded.abort();
        registration.controller.abort();
      } catch {
        // Abort is idempotent.
      }
    };
    if (signal !== null) signal.addEventListener?.('abort', forward, { once: true });
    try {
      return await monitor.observe({ waitMs, signal: forwarded.signal, progressAware });
    } finally {
      this.observers.delete(registration);
      if (signal !== null) signal.removeEventListener?.('abort', forward);
    }
  }

  /**
   * The reason a task's current record implies right now, or null while it is
   * still running with nothing outstanding.
   *
   * Shared by the wait loop and the post-wait re-check, so the two can never
   * disagree about precedence.
   *
   * A terminal state comes FIRST. A task that has ended may still carry a stale
   * `permission.pending` block (a run stopped while a request was outstanding), and
   * reporting that as `permission` would offer a decision for a call that no longer
   * exists — and would keep offering it forever, because nothing will ever settle
   * it. A settled run is reported as settled, and the stored request is history.
   * @param {object} task - task record.
   * @returns {string | null} reason key, or null.
   */
  settleReason(task) {
    const terminal = terminalReason(task);
    if (terminal !== null) return terminal;
    // A QUESTION outranks silence for the same reason a permission does, and it is the
    // defect this reason exists to remove: a worker waiting for a human answer used to
    // be reported only when the ten-minute silence threshold fired, so the commander
    // learned about the question long after the worker had asked it.
    if (task?.question?.pending !== null && task?.question?.pending !== undefined) {
      return OBSERVE_TASK_REASONS.question;
    }
    if (task?.permission?.pending !== null && task?.permission?.pending !== undefined) {
      return OBSERVE_TASK_REASONS.permission;
    }
    return null;
  }

  /**
   * Resolve the task one observation may read, refusing identically for every
   * task this caller cannot prove.
   * @param {unknown} taskId - caller-supplied id.
   * @param {unknown} connectionId - the caller's verified connection identity.
   * @returns {object} the task record.
   * @throws {JobError} `JOB_TASK_NOT_FOUND`, indistinguishable across causes.
   */
  taskForObservation(taskId, connectionId) {
    const requested = typeof taskId === 'string' ? taskId.trim() : '';
    const caller = typeof connectionId === 'string' && connectionId !== '' ? connectionId : null;
    const task = requested === '' || caller === null ? undefined : this.tasks.get(requested);
    const owner = task !== null && task !== undefined && typeof task.connectionId === 'string' && task.connectionId !== ''
      ? task.connectionId
      : null;
    // Unknown id, blank id, no verified caller, a task with no recorded owner and
    // another connection's task are one answer with one shape. The details carry
    // only what the caller itself supplied.
    if (task === undefined || owner === null || owner !== caller) {
      throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId: requested });
    }
    return task;
  }

  /**
   * Build the documented observation result.
   *
   * The permission reason carries the WHOLE redacted pending view — request id,
   * exact fingerprint, completeness, bounds, redacted arguments — because a
   * commander cannot decide a shortened operation. Everything else is the compact
   * task summary: no transcript, no execution text, no diff.
   * @param {object} task - task record.
   * @param {string} reason - reported reason.
   * @param {object | null} monitor - task monitor, for the self-check diagnostic.
   * @param {number} waitMs - the bound that applied.
   * @param {number} waitedMs - how long the wait actually took.
   * @param {boolean} activitySinceWait - whether activity arrived during the wait.
   * @param {object | null} [failure] - the repeated-failure diagnostic, when that is
   *   what ended the wait.
   * @param {object | null} [failureAck] - the acknowledgment result, present only when
   *   the caller asked to acknowledge one delivered reminder by its `eventId`.
   * @param {object | null} [reminder] - the reminder an `attention` observation
   *   reported: `{ checkpoint, progress }`. `checkpoint` distinguishes a scheduled
   *   progress check from the silence reminder and from the failure reminder;
   *   `progress` is its bounded diagnostic. Absent for every other reason, so the
   *   previous answer shape is unchanged for a caller that never sees one.
   * @returns {object} observation result.
   */
  observationOf(task, reason, monitor, waitMs, waitedMs, activitySinceWait, failure = null, failureAck = null, reminder = null) {
    const at = this.clock();
    const summary = this.observationSummary(task, at);
    const pending = task?.permission?.pending ?? null;
    const live = monitor ?? task?.monitor ?? null;
    const selfCheckView = live === null || live === undefined ? null : live.snapshot({ at }).selfCheck;
    const selfCheck = selfCheckView;
    const isAttention = reason === OBSERVE_TASK_REASONS.attention;
    // A reminder superseded by a more urgent reason (a pending request, or a terminal
    // state) is DROPPED rather than carried: it would describe a task that now needs a
    // different decision, and the next observation re-derives it from the monitor.
    const checkpoint = isAttention && typeof reminder?.checkpoint === 'string' ? reminder.checkpoint : null;
    const progress = checkpoint === CHECKPOINTS.progress && reminder?.progress !== null
      && typeof reminder?.progress === 'object'
      ? reminder.progress
      : null;
    // THE DELIVERY. This observation is the answer this process is about to hand to the
    // commander, and the ONLY thing that advances the run's 40-minute clock is a new result
    // the commander did not have before — which, in THIS wait protocol, means the run's
    // terminal outcome. There is no mid-run stage result: the wait channel delivers the
    // result when the task ends, and nothing else.
    //
    // So none of these is a delivery:
    //  * a LOCAL self-check diagnostic, on any answer — including a plain heartbeat. Reading
    //    the diagnostic is a read of local facts the plugin already holds; it is not work
    //    returned to anyone, and if it reset the clock the run's own inspection would hide the
    //    very stall that inspection exists to notice;
    //  * DSH-internal model steps, reasoning, text deltas and tool activity;
    //  * a heartbeat, an empty poll or a `wait-limit`;
    //  * a permission or question wait, a repeated-failure reminder, the progress check itself;
    //  * the run's START, which opens the FIRST interval rather than counting as one delivery.
    //
    // A genuine stage result reaches the monitor through the reserved, event-deduplicated
    // {@link TaskMonitor#noteStageResult}; nothing in this engine calls it, because nothing in
    // this protocol produces such a result yet. A test drives it directly.
    let delivery = null;
    try {
      delivery = live === null || live === undefined || typeof live.delivery !== 'function'
        ? null
        : live.delivery({ at, delivered: terminalReason(task) !== null });
    } catch {
      delivery = null;
    }
    return {
      task: summary,
      reason,
      // The full, unshortened redacted request on the ONE reason that needs it.
      permission: reason === OBSERVE_TASK_REASONS.permission ? pending : null,
      // The questions the worker actually asked, on the one reason that needs them.
      // Carried here rather than only inside the task summary so a waiting host gets the
      // question, its options and its detail in ONE answer — the same shape the
      // permission reason uses, and for the same reason: a commander that had to read
      // the task first would spend a round trip before it could answer.
      question: reason === OBSERVE_TASK_REASONS.question
        ? (task?.question?.pending === null || task?.question?.pending === undefined
          ? null
          : redactDeep(task.question.pending))
        : null,
      ...(() => {
        if (this.decisions === null || !task?.taskId) return {};
        const blocking = this.decisions.blockingStatusForTask(task.taskId);
        if (!blocking.blocked) return {};
        const top = blocking.openDecisions[0] ?? null;
        if (reason === OBSERVE_TASK_REASONS.question && top?.status === DECISION_STATUSES.pendingLive) {
          return {
            decisionRequired: true,
            decisionId: top.decisionId,
            decisionRevision: top.revision,
            answerable: top.answerable === true,
          };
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
      })(),
      // The typed, bounded diagnostic for a repeated-failure reminder. It is the only
      // thing that distinguishes that reminder from an ordinary silence report, whose
      // own diagnostic is `selfCheck`. Its `eventId` is the identity the receiver
      // acknowledges; the reminder is redelivered until that ack lands.
      failure: isAttention && failure !== null ? failure : null,
      // WHICH attention reminder this is, and — for a scheduled progress check — its
      // bounded diagnostic. Present only on an `attention` observation, so the
      // shape of every other reason is unchanged.
      ...(checkpoint === null ? {} : { checkpoint }),
      ...(progress === null ? {} : { progress }),
      // The acknowledgment result. Present (possibly with `acknowledged: false`) only
      // when the caller asked to acknowledge; absent otherwise, so an old caller's
      // observation shape is byte-for-byte unchanged.
      ...(failureAck === null ? {} : { failureAck }),
      activity: summary.activity,
      selfCheck,
      // The delivery state, as two INDEPENDENT facts (present only when the monitor could
      // state them, so an injected fixture's shape is unchanged): how long nothing was
      // returned to the commander, and what DSH is doing right now. `returned` states
      // whether THIS answer is what advanced the clock, so a caller never has to infer it.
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

  /**
   * The compact task summary an observation returns.
   *
   * Deliberately narrower than {@link view}: it carries the facts a waiting caller   * needs (identity, phase, timing, silence, the tool in flight, the frozen route)
   * and NONE of the evidence a reviewer reads (diff, execution text, review text).
   * @param {object} task - task record.
   * @param {number} at - reference time.
   * @returns {object} compact summary.
   */
  observationSummary(task, at) {
    const monitor = task?.monitor ?? null;
    const activity = monitor === null || monitor === undefined
      ? null
      : monitor.snapshot({ at, toolActive: this.toolActive(task) });
    const startedAt = Number.isFinite(task.startedAt) ? task.startedAt : task.createdAt;
    const endedAt = Number.isFinite(task.endedAt) ? task.endedAt : null;
    return {
      taskId: task.taskId,
      state: task.state,
      title: task.title ?? taskTitle(null, task.prompt),
      phase: task.phase,
      ...(task.cleanupSettled ? { nativeStopped: !task.native.started || task.native.settled } : {}),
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
      // The two independent facts a reminder must keep apart, in the compact summary a
      // waiting caller reads: how long nothing has been returned to the commander, and
      // what DSH is doing right now. Both are bounded reads of the monitor's own state.
      returnState: monitor === null || monitor === undefined || typeof monitor.delivery !== 'function'
        ? null
        : (() => {
          try {
            return monitor.delivery({ at });
          } catch {
            return null;
          }
        })(),
      // The route this task froze at admission. Reported as the frozen triple, not
      // re-resolved: a settings edit during the wait must not change what a
      // finished run is described as having used.
      route: this.observationRoute(task),
      connectionId: task.connectionId ?? null,
      // Stated so no consumer reads `awaiting-host-review` as acceptance by itself; the
      // recorded review, when one exists, is reported separately below.
      selfApproved: false,
      // The commander's own decision, or null when none has been RECORDED YET. Never
      // derived from the task state: a completed run is not an accepted one, and a
      // decision that is still being written is not accepted either. The note BODY is not
      // carried on a wait (R5): its state, time and length are, plus `noteOmitted`, so the
      // summary stays short without letting an old client read a missing body as "none".
      hostAcceptance: summarizedAcceptance(task.hostAcceptance ?? null),
      // Where that decision is in its durable write, so a waiting host can tell "not
      // reviewed" from "the review is being written right now" and does not resubmit one.
      reviewPersistence: this.reviewPersistenceView(task),
      // The Agent Teams decision and outcome, short enough for a wait: `agentTeams` is the
      // frozen request (or null), `agentTeamsOrigin` is where it came from, `team` the
      // verified result (`applied`/`enabled`) or the reason it could not be applied. No
      // team reasoning or task-board content travels.
      agentTeams: task.agentTeams ?? null,
      agentTeamsOrigin: teamOriginOf(task),
      team: summarizedTeam(task.execution?.team ?? null),
    };
  }

  /**
   * The frozen worker route of one task, for an observation summary.
   * @param {object} task - task record.
   * @returns {object | null} route.
   */
  observationRoute(task) {
    if (task?.effective === null || task?.effective === undefined) return null;
    return {
      providerId: task.effective.worker?.providerId ?? null,
      providerRoute: task.route?.providerRoute ?? null,
      model: task.route?.model ?? task.effective.worker?.model ?? null,
      reasoningEffort: task.route?.reasoningEffort ?? task.effective.worker?.reasoningEffort ?? null,
      isolation: task.effective.worker?.isolation ?? null,
      monitoring: {
        selfCheckSeconds: task.effective.monitoring?.selfCheckSeconds ?? null,
        // The notification interval, stated so a wait answer explains the run progress
        // check without the host having to infer a cadence.
        attentionSeconds: task.effective.monitoring?.attentionSeconds ?? null,
        repeatFailureThreshold: task.effective.monitoring?.repeatFailureThreshold ?? null,
      },
    };
  }

  /**
   * Settle a terminal task: release its capacity (slot and leases) through the
   * single idempotent {@link finalize} path, then resolve its settlement promise.
   *
   * `finalize` is what decides whether the release is legal: it declines while a
   * native executor may still be writing, and records that refusal on the task.
   * @param {object} task - terminal task.
   * @returns {Promise<void>} resolves after bookkeeping.
   */
  async finishTask(task) {
    // `hostAcceptance` is NOT reset here. This path runs when a run ends, and a review
    // can only be recorded after that — but a terminal task that somehow reaches this
    // method again must not lose a decision the host already recorded.
    this.clearPreflightDeadline(task);
    // The run is over, so its answerer must go: an outstanding request is released
    // (the worker's paused tool call resumes `unavailable`) and the bridge can never
    // answer a request that outlived the run it belonged to.
    this.releasePermissionBridge(task, 'dispose');
    this.releaseQuestionBridge(task, 'dispose');
    if (Array.isArray(task.pendingDecisionOps) && task.pendingDecisionOps.length > 0) {
      await Promise.allSettled(task.pendingDecisionOps);
    }
    // The monitor is stopped BEFORE the record is persisted, so no observation can
    // still be waiting on a run that has already ended. The summary survives on the
    // task, so the stored view still says how much activity there was.
    this.releaseMonitor(task);
    const released = await this.finalize(task);
    await this.persistTerminalRecord(task);
    if (task.requestKey) {
      await this.executionControl.update((state) => {
        const request = state.requests[task.requestKey];
        if (request?.taskId === task.taskId) request.receipt = {
          state: task.state, runId: task.runId, endedAt: task.endedAt, nativeStopped: !task.native.started || task.native.settled,
        };
      }, this.clock()).catch((cause) => this.deps.logger?.warn?.('TaskBridge could not retain the keyed terminal receipt',
        diagnostic(cause?.message, 160)));
    }
    task.settle(released);
  }

  /**
   * Store a terminal task's record without ever erasing a review.
   *
   * A review can be recorded while `finalize` is still waiting for the executor to confirm
   * it stopped, so the two writes can overlap. The rule is order, not a race:
   *
   *  * a write already IN FLIGHT (`saving`/`timed-out`) is awaited first, so the terminal
   *    snapshot can never be queued behind it and then overwrite its result;
   *  * a `saved` decision is the newest fact, so the older terminal snapshot is skipped —
   *    writing it would erase the conclusion with a view that predates it;
   *  * a confirmed decision already on disk is carried into the new snapshot through
   *    `history.update`, which patches the CURRENT row instead of trusting a stale copy;
   *  * anything else (a settled failure, or no review at all) is a normal snapshot.
   * @param {object} task - terminal task record.
   * @returns {Promise<void>} resolves after the attempt, never rejects.
   */
  async persistTerminalRecord(task) {
    const entry = this.reviewState.get(task.taskId) ?? null;
    if (entry !== null && (entry.state === REVIEW_PERSISTENCE_STATES.saving || entry.state === REVIEW_PERSISTENCE_STATES.timedOut)) {
      await raceOutcome(entry.done, HISTORY_WRITE_TIMEOUT_MS);
    }
    const current = this.reviewState.get(task.taskId) ?? null;
    // A conclusion confirmed in this process — or one already on disk from an earlier
    // process — is the newest fact; the terminal snapshot must not replace it.
    if (current !== null && current.state === REVIEW_PERSISTENCE_STATES.saved) return;
    const stored = await this.confirmedAcceptanceOnDisk(task.taskId).catch(() => null);
    if (stored !== null) {
      const view = this.view(task);
      view.hostAcceptance = stored;
      if (this.history !== null && typeof this.history.update === 'function') {
        try {
          await this.history.update(task.taskId, (row) => {
            const next = { ...view };
            next.hostAcceptance = row?.hostAcceptance ?? stored;
            return next;
          });
          return;
        } catch {
          // fall through to the ordinary bounded write below
        }
      }
    }
    await this.persistHistory(task);
  }

  /**
   * The confirmed review already stored for a task, if any.
   * @param {string} taskId - task id.
   * @returns {Promise<object | null>} the stored acceptance, or null.
   */
  async confirmedAcceptanceOnDisk(taskId) {
    const history = this.history;
    if (history === null || typeof history.load !== 'function') return null;
    const rows = await history.load();
    const row = Array.isArray(rows) ? rows.find((entry) => entry?.taskId === taskId) : undefined;
    return row?.hostAcceptance ?? null;
  }

  /**
   * Persist one terminal task's public view to the durable history store.
   *
   * Three deliberate properties:
   *
   *   * The *view* is what is stored, so the history document inherits every
   *     redaction the projection already applies — there is no second
   *     serializer that could forget one.
   *   * The write is bounded. A wedged data directory must not keep a terminal
   *     task's cleanup pending, so exceeding the bound is recorded on the task as
   *     `historyError` instead of being swallowed or retried forever.
   *   * A missing store is not an error. Running without durable history is a
   *     supported posture (the engine never reads history back to decide
   *     anything), so `history === null` is silent while a *failing* store is loud.
   * @param {object} task - terminal task record.
   * @returns {Promise<boolean>} true when the record is durable (or history is absent),
   *   false when the write failed; never rejects.
   */
  async persistHistory(task) {
    const history = this.history;
    if (history === null || history === undefined || typeof history.save !== 'function') return true;
    let timer = null;
    try {
      const view = this.view(task);
      if (task.state === TASK_STATES.awaitingHostVerification && task.finalizedAt !== null && task.native.settled) {
        view.nativeStopped = true;
      }
      this.attachContinuationProof(view, task);
      const bounded = new Promise((resolvePromise, rejectPromise) => {
        timer = setTimeout(() => {
          rejectPromise(new JobError(JOB_CODES.historyFailed, 'the job history write exceeded its time budget', {
            code: 'HISTORY_WRITE_TIMEOUT',
            timeoutMs: HISTORY_WRITE_TIMEOUT_MS,
          }));
        }, HISTORY_WRITE_TIMEOUT_MS);
        timer.unref?.();
        Promise.resolve(history.save(view)).then(resolvePromise, rejectPromise);
      });
      await bounded;
      task.historyError = null;
      task.historySavedAt = Date.now();
      return true;
    } catch (error) {
      // Recorded, not thrown: a history failure must not turn a completed task
      // into a failed one, and it must not escape into the release path.
      task.historyError = {
        code: typeof error?.code === 'string' ? error.code : JOB_CODES.historyFailed,
        message: diagnostic(error?.message ?? error, 300),
      };
      task.historySavedAt = null;
      return false;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * Put the verifiable continuation identity beside the two display paths.
   *
   * The stored record needs BOTH: the readable path an operator recognises, and a
   * proof that survives the projection it is written through. The digests are opaque
   * to redaction, so a row whose path was shortened still proves which directory it
   * named — and a row whose digest is absent proves nothing, which is what a follow-up
   * must refuse.
   *
   * The digests are taken from the identity {@link rememberConversation} actually
   * wrote when that ran for the same placement, so the two durable documents cannot
   * record two different identities for one task. Otherwise they are derived from the
   * task's own live paths.
   * @param {object} view - the public view about to be stored.
   * @param {object} task - terminal task record.
   * @returns {void}
   */
  attachContinuationProof(view, task) {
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

  /**
   * Build the public view one review write should store.
   *
   * The decision is not in memory yet — that is the whole point of the contract — so the
   * stored view is the task's own projection with THIS decision filled in. It therefore
   * inherits every redaction and every bound the projection applies, and the durable
   * record says exactly what the request said rather than what memory happens to hold.
   * @param {object} task - task record.
   * @param {object} entry - the persistence entry being written.
   * @returns {object} public view carrying the decision under review.
   */
  viewForReviewWrite(task, entry) {
    const view = this.view(task);
    // Saving a review replaces the stored snapshot, so keep the original session proof.
    this.attachContinuationProof(view, task);
    if (entry.promotion && view.placement && typeof view.placement === 'object') {
      view.placement = {
        ...view.placement,
        promotion: structuredClone(entry.promotion),
      };
    }
    view.hostAcceptance = {
      accepted: entry.decision === HOST_REVIEW_STATES.accepted,
      state: entry.decision,
      acceptedAt: entry.startedAt,
      by: HOST_REVIEW_BY,
      note: entry.note,
      ...(typeof entry.completionSummary === 'string' ? { completionSummary: entry.completionSummary } : {}),
      ...(entry.boundaryViolationAcknowledged === true ? { boundaryViolationAcknowledged: true } : {}),
    };
    return view;
  }

  /**
   * Read one task's stored row for a caller that proved ownership.
   *
   * This is the R1 seam: after a restart the in-memory map is empty, but a finished task's
   * result is still on disk. The row is a durable RECORD, never a runnable task — no
   * native handle, grant or permission is reconstructed from it, and nothing is put back
   * into `this.tasks`.
   * @param {string} taskId - caller-supplied id.
   * @param {string} connectionId - the caller's verified connection identity.
   * @returns {Promise<object | null>} the stored row, or null when this caller cannot prove it.
   */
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
      // An unreadable document is not evidence about any one task, so it is reported as an
      // upstream failure rather than "no such task" (which would claim the task never existed).
      throw new JobError(JOB_CODES.historyFailed, 'the stored task history could not be read', {
        code: typeof error?.code === 'string' ? error.code : 'HISTORY_UNREADABLE',
      });
    }
    const row = Array.isArray(rows) ? rows.find((entry) => entry?.taskId === requested) : undefined;
    if (row === undefined && this.executionControl !== null) {
      const start = await this.executionControl.read((state) => Object.values(state.requests)
        .find((entry) => entry.taskId === requested && entry.owner === caller
          && entry.at + REQUEST_RETENTION_MS > this.clock()));
      if (start && !start.refusal) return { taskId: requested, connectionId: caller, createdAt: start.at,
        ...(start.receipt ? { ...start.receipt, phase: 'submission-receipt-only' }
          : start.resolution ? { state: 'cancelled', phase: 'submission-retired', nativeStopped: true, endedAt: start.resolution.at }
            : { state: 'interrupted', phase: 'submission-unconfirmed' }) };
    }
    // A row with no owner recorded is NOT readable by anyone: there is no identity that can
    // prove it, and answering it differently from an unknown id would confirm that it exists.
    if (row === undefined || typeof row.connectionId !== 'string' || row.connectionId === ''
      || row.connectionId !== caller) return null;
    return row;
  }

  /**
   * The public view of a stored row, with the evidence it no longer has stated.
   *
   * `truncation` from the document is kept (it says what was cut on the way to disk) and
   * `evidence` states that this is history: which blocks are absent, whether the stored
   * diff was already truncated, and — crucially — that a stored row is NOT an acceptance.
   * `reviewPersistence` is the SAME projection a live task uses, so an in-flight, timed-out
   * or failed review started in this process is visible through a restored task too; a
   * confirmed conclusion comes from the document, never from memory.
   * @param {object} row - stored history row.
   * @returns {object} redacted public view.
   */
  historyViewOf(row) {
    const view = structuredClone(row);
    // A stored row carries no prompt and no resumable handle; nothing here may look like a
    // task that could be started, continued or approved again.
    delete view.prompt;
    // Only a DURABLE record is acceptance: this is what the document says.
    view.hostAcceptance = row.hostAcceptance ?? null;
    view.reviewPersistence = this.reviewPersistenceView(row);
    view.source = 'history';
    view.selfApproved = false;
    view.evidence = this.historyEvidenceOf(view);
    return redactDeep(view);
  }

  /**
   * State what a stored row does and does not carry.
   *
   * A restored record must never read as "the whole result, accepted": the operator
   * decides whether the remaining evidence is enough, and a field that was cut or was
   * never stored is named rather than silently missing.
   * @param {object} view - history view.
   * @returns {object} bounded evidence statement.
   */
  historyEvidenceOf(view) {
    const absent = [];
    if (view.diff === null || view.diff === undefined || (view.diff.files ?? []).length === 0) absent.push('diff');
    if (view.execution === null || view.execution === undefined || (view.execution.text ?? '') === '') absent.push('execution.text');
    const stored = view.truncation ?? null;
    return {
      source: 'history',
      // Stated explicitly: the run ended before this process started.
      restored: true,
      // A stored row is evidence, never an acceptance.
      accepted: view.hostAcceptance?.accepted === true,
      absent,
      // What the document itself recorded as cut on the way to disk (diff.patchText etc).
      truncatedFields: Array.isArray(stored?.fields) ? stored.fields : [],
      droppedBlocks: Array.isArray(stored?.dropped) ? stored.dropped : [],
      note: 'this result was read from durable history: evidence the document no longer carries is listed here, and only the recorded review counts as acceptance',
    };
  }

  /**
   * Record a review of a task that exists only as a durable record (after a restart).
   *
   * The SAME rules as a live review apply — closed vocabulary, the shared note bound, one
   * conclusion per task, idempotent replay, conflicting refusal — and the write goes
   * through the same serialized store write. What is different is the candidate record:
   * it is the stored row, re-read under the write so the stored evidence is never
   * discarded or partially overwritten.
   * @param {object} taskIdAndOwner - `taskId` and the verified `connectionId`.
   * @param {string} decision - validated decision.
   * @param {string} note - normalized, redacted note.
   * @param {number} waitMs - per-request wait bound.
   * @param {string | null} [completionSummary] - raw summary (`undefined` = omitted).
   * @returns {Promise<object>} `{ task, hostAcceptance, reviewPersistence }`.
   * @throws {JobError} on any refusal.
   */
  async recordHistoricalReview({ taskId, connectionId }, decision, note, waitMs, completionSummary = undefined, options = undefined) {
    const input = reviewInput({ decision, note });
    decision = input.decision;
    note = redactText(input.note);
    const summary = reviewSummary(completionSummary);
    const row = await this.storedTaskRow(taskId, connectionId);
    // The SAME answer an unknown task gets: the live path refuses an unknown id with this
    // wording, so a restored task must not be distinguishable from a missing one.
    if (row === null) throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId });
    // Only a run that really ENDED in `awaiting-host-review` may be reviewed. A failed,
    // cancelled or interrupted record keeps its real outcome and cannot be turned into a
    // reviewable one, and a live state stored by an older build is equally not reviewable.
    if (row.state !== TASK_STATES.awaitingHostReview) {
      throw new JobError(JOB_CODES.reviewNotReviewable, 'this stored task is not awaiting host review', {
        taskId: row.taskId,
        state: row.state,
      });
    }
    const candidate = this.reviewCandidateOf(row, decision, options?.candidate);
    const acknowledgeBoundaryViolation = options?.acknowledgeBoundaryViolation === true;
    let resolvedPromo = null;
    if (row.isolation === 'isolated' || row.placement?.mode === 'isolated') {
      const resolved = await this.resolveIsolatedPaths(row);
      resolvedPromo = await this.placementFor('isolated')
        .readPromotionState(row, { sourcePath: resolved.sourcePath, slotPath: resolved.slotPath })
        .catch(() => null);
    }
    const entry = this.beginHistoryReviewWrite(row, decision, note, summary, candidate, resolvedPromo, acknowledgeBoundaryViolation);
    return await this.awaitHistoryReviewWrite(row, entry, waitMs);
  }

  /**
   * Serialize a historical review write on the store.
   *
   * The row is re-read INSIDE the queued write (see {@link writeHistoryReview}), so the
   * stored evidence is the base and a concurrent terminal write for the same task can only
   * be followed, never overwritten with a stale copy.
   * @param {object} row - the stored row as first read.
   * @param {string} decision - validated decision.
   * @param {string} note - normalized note to record.
   * @param {string | null} [completionSummary] - normalized summary to record, or null.
   * @returns {object} persistence entry to await.
   * @throws {JobError} on a recorded or in-flight conflict.
   */
  beginHistoryReviewWrite(row, decision, note, completionSummary = null, candidate = null, resolvedPromo = null, acknowledgeBoundaryViolation = false) {
    this.assertRecordNotBeingRemoved(row.taskId);
    // K6: lock accepted transaction intent across both history placement.promotion and on-disk tx.json.
    this.assertPromotionIntentAllows(row, decision, resolvedPromo);
    const history = this.history;
    if (history === null || history === undefined || typeof history.update !== 'function') {
      throw new JobError(JOB_CODES.reviewNotPersisted,
        'no durable history store is configured, so the review decision was not recorded', {
          taskId: row.taskId,
          historyError: null,
        });
    }
    const recorded = row.hostAcceptance ?? null;
    const key = row.taskId;
    const current = this.reviewState.get(key) ?? null;
    if (current !== null
      && (current.state === REVIEW_PERSISTENCE_STATES.saving || current.state === REVIEW_PERSISTENCE_STATES.timedOut)) {
      if (sameConclusion(current, decision, note, completionSummary)) return current;
      throw new JobError(JOB_CODES.reviewNotReviewable,
        'a different review decision is being recorded for this task; wait for it or send a follow-up task', {
          taskId: key,
          recorded: current.decision,
          requested: decision,
        });
    }
    if (recorded !== null && recorded !== undefined) {
      if (sameConclusion(recorded, decision, note, completionSummary)) {
        return {
          state: REVIEW_PERSISTENCE_STATES.saved,
          decision,
          note,
          completionSummary,
          token: -1,
          done: Promise.resolve(true),
        };
      }
      throw new JobError(JOB_CODES.reviewNotReviewable,
        'this task already has a recorded review; send a follow-up task to record a correction', {
          taskId: key,
          recorded: recorded.state ?? null,
          requested: decision,
        });
    }
    const entry = {
      state: REVIEW_PERSISTENCE_STATES.saving,
      decision,
      note,
      completionSummary,
      candidate,
      acknowledgeBoundaryViolation: acknowledgeBoundaryViolation === true,
      token: (this.reviewSeq ?? 0) + 1,
      startedAt: this.clock(),
      confirmedAt: null,
      error: null,
      historical: true,
      connectionId: row.connectionId,
    };
    this.reviewSeq = entry.token;
    this.reviewState.set(key, entry);
    entry.done = this.writeHistoryReview(row, entry);
    entry.done.catch(() => undefined);
    return entry;
  }

  /**
   * Write one historical review decision, re-reading the stored row under the write.
   * @param {object} record - task row first read.
   * @param {object} entry - persistence entry.
   * @returns {Promise<boolean>} true when the decision is durable.
   */
  async writeHistoryReview(record, entry) {
    const { taskId } = record;
    const acceptance = {
      accepted: entry.decision === HOST_REVIEW_STATES.accepted,
      state: entry.decision,
      acceptedAt: entry.startedAt,
      by: HOST_REVIEW_BY,
      note: entry.note,
      ...(typeof entry.completionSummary === 'string' ? { completionSummary: entry.completionSummary } : {}),
    };
    try {
      await this.withReviewCandidate(record, entry, () => this.history.update(taskId, (row) => {
        if (row?.connectionId !== entry.connectionId) {
          throw new JobError(JOB_CODES.taskNotFound, 'no such task for this connection', { taskId });
        }
        if (row?.state !== TASK_STATES.awaitingHostReview) {
          throw new JobError(JOB_CODES.reviewNotReviewable, 'this stored task is not awaiting host review', {
            taskId,
            state: row?.state ?? null,
          });
        }
        if (row.hostAcceptance !== null && row.hostAcceptance !== undefined) {
          if (sameConclusion(row.hostAcceptance, entry.decision, entry.note, entry.completionSummary)) return row;
          throw new JobError(JOB_CODES.reviewNotReviewable,
            'this task already has a recorded review; send a follow-up task to record a correction', { taskId });
        }
        row.hostAcceptance = {
          ...acceptance,
          ...(entry.boundaryViolationAcknowledged === true ? { boundaryViolationAcknowledged: true } : {}),
        };
        const nextPromo = entry.promotion ?? record.placement?.promotion ?? null;
        if (nextPromo && (row.placement || record.placement)) {
          row.placement = {
            ...(row.placement ?? record.placement),
            promotion: structuredClone(nextPromo),
          };
        }
        return row;
      }));
    } catch (error) {
      if (entry.validationError) return false;
      if (this.reviewState.get(taskId) === entry) {
        entry.state = REVIEW_PERSISTENCE_STATES.failed;
        entry.error = {
          code: typeof error?.code === 'string' ? error.code : JOB_CODES.historyFailed,
          message: diagnostic(error?.message ?? error, 300),
        };
      }
      return false;
    }
    if (this.reviewState.get(taskId) === entry) {
      entry.state = REVIEW_PERSISTENCE_STATES.saved;
      entry.confirmedAt = this.clock();
      entry.error = null;
    }
    if (entry.decision === HOST_REVIEW_STATES.accepted) {
      await this.archiveAcceptedSession(record);
    }
    return true;
  }

  /**
   * Answer a historical review request from the real persistence state.
   *
   * The answer is always read back from the DOCUMENT: a conclusion is reported only when
   * the stored row carries it. An unresolved write is reported as `timed-out`/`failed`
   * through the same projection a live task uses, never as a saved conclusion assembled
   * from memory, and never with a fabricated review if the row can no longer be read.
   * @param {object} row - the stored row.
   * @param {object} entry - persistence entry.
   * @param {number} timeoutMs - per-request bound (0 = default).
   * @returns {Promise<object>} `{ task, hostAcceptance, reviewPersistence }`.
   * @throws {JobError} when the write failed.
   */
  async awaitHistoryReviewWrite(row, entry, timeoutMs) {
    const answer = async () => {
      const stored = await this.storedTaskRow(row.taskId, row.connectionId);
      if (stored === null) {
        throw new JobError(JOB_CODES.historyFailed,
          'the stored record is no longer available, so the review outcome cannot be confirmed from history',
          { taskId: row.taskId, missingRecord: true });
      }
      const view = this.historyViewOf(stored);
      const promotion = entry.promotion ?? (view.placement?.mode === 'isolated' ? view.placement?.promotion ?? null : null);
      return {
        task: view,
        hostAcceptance: view.hostAcceptance,
        reviewPersistence: view.reviewPersistence,
        ...(promotion ? { promotion } : {}),
      };
    };
    if (entry.state === REVIEW_PERSISTENCE_STATES.saved) {
      return await answer();
    }
    const bound = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : REVIEW_WRITE_TIMEOUT_MS;
    const outcome = await raceOutcome(entry.done, bound);
    if (outcome === REVIEW_OUTCOME_TIMEOUT
      && this.reviewState.get(row.taskId) === entry
      && entry.state === REVIEW_PERSISTENCE_STATES.saving) {
      // Unconfirmed, not failed: the write keeps running and a later GET reports the
      // outcome once the document carries it.
      entry.state = REVIEW_PERSISTENCE_STATES.timedOut;
    }
    if (entry.state === REVIEW_PERSISTENCE_STATES.failed) {
      if (entry.validationError) throw entry.validationError;
      throw new JobError(JOB_CODES.reviewNotPersisted,
        'the review decision could not be written to history, so it was not recorded', {
          taskId: row.taskId,
          historyError: entry.error ?? null,
        });
    }
    return await answer();
  }

  /**
   * Persist the minimal task-thread identity a later `continueFromTaskId` needs.
   *
   * Four deliberate properties, mirroring {@link persistHistory}:
   *
   *   * the row is keyed by TASK, and holds only what a continuation is validated
   *     against — the paths, the DSH Workspace/Session ids and the recorded mode. No prompt,
   *     transcript, output, usage figure or credential has a field;
   *   * a failure is recorded on the task (`conversationError`) instead of thrown,
   *     because losing the ability to *continue* this thread later is not a reason
   *     to fail or un-finish the run that just succeeded;
   *   * a missing store is silent: an engine constructed without one simply cannot
   *     offer continuation, which is the safe default;
   *   * a run without a native conversation records no continuation identity.
   * @param {object} task - task record with a completed `task.execution`.
   * @returns {Promise<void>} resolves after the attempt, never rejects.
   */
  async rememberConversation(task, placement = task.execution?.conversation ?? null) {
    const store = this.deps?.sessionStore ?? null;
    if (store === null || store === undefined || placement === null) return;
    const identity = continuationIdentityOf(task, placement, task.effective?.worker?.isolation ?? null);
    task.continuationIdentityWritten = identity;
    try {
      const saved = await rememberSession(store, {
        workspaceId: placement.workspaceId,
        workspaceCreated: placement.workspaceCreated === true,
        ...(typeof placement.workspaceTitle === 'string' && placement.workspaceTitle.trim() !== ''
          ? { workspaceTitle: placement.workspaceTitle.trim() }
          : {}),
        sessionId: placement.sessionId,
      }, {
        taskId: task.taskId,
        sourcePath: task.sourcePath,
        executionPath: task.executionPath,
        isolation: task.effective?.worker?.isolation ?? null,
        slotId: task.placement?.slotId ?? null,
        agentTeams: task.agentTeams ?? null,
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

  /**
   * Request cancellation of one task.
   * @param {string} taskId - task to cancel.
   * @param {string} reason - recorded provenance.
   * @returns {Promise<object>} the task view.
   */
  async cancel(taskId, reason = 'request') {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new JobError(JOB_CODES.taskNotFound, 'no such task', { taskId });
    if (TERMINAL.has(task.state)) return this.view(task);
    this.abortTask(task, reason);
    // Give the run a bounded window to observe the cancellation and clean up.
    await Promise.race([
      task.settled ?? Promise.resolve(),
      new Promise((resolvePromise) => { setTimeout(resolvePromise, SETTLE_TIMEOUT_MS).unref?.(); }),
    ]);
    return this.view(task);
  }

  assertRecordNotBeingRemoved(taskId) {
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

  /**
   * Session and workspace identities already claimed by live pending/running
   * continuation tasks that have passed admission lookup but may not yet have
   * recorded `execution`.
   * @returns {{ sessionIds: string[], workspaceIds: string[] }} claimed identities.
   */
  reservedContinuationRefsForCleanup() {
    const sessionIds = [];
    const workspaceIds = [];
    for (const task of this.tasks.values()) {
      if (task.state !== TASK_STATES.pending && task.state !== TASK_STATES.running) continue;
      const cont = task.continuationRecord;
      if (cont !== null && typeof cont === 'object') {
        if (typeof cont.sessionId === 'string' && cont.sessionId.trim() !== '') sessionIds.push(cont.sessionId.trim());
        if (typeof cont.workspaceId === 'string' && cont.workspaceId.trim() !== '') workspaceIds.push(cont.workspaceId.trim());
      }
    }
    return { sessionIds, workspaceIds };
  }

  // Hold these ids between the final check and the removal from disk and memory.
  reserveCleanupIds(taskIds) {
    for (const id of taskIds) this.cleanupIds.add(id);
    return () => {
      for (const id of taskIds) this.cleanupIds.delete(id);
    };
  }

  forgetCleanedRecords(taskIds) {
    for (const id of taskIds) {
      this.tasks.delete(id);
      this.reviewState.delete(id);
    }
  }

  /**
   * Read one task.
   * @param {string} taskId - task id.
   * @param {object} [options] - `includePrompt` adds the prompt text.
   * @returns {object} task view.
   */
  get(taskId, options = {}) {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new JobError(JOB_CODES.taskNotFound, 'no such task', { taskId });
    return this.view(task, options);
  }

  /**
   * List tasks, optionally filtered by connection.
   * @param {object} [options] - `connectionId`.
   * @returns {object[]} task views, newest first.
   */
  list(options = {}) {
    const out = [];
    for (const task of this.tasks.values()) {
      if (options.connectionId !== undefined && task.connectionId !== options.connectionId) continue;
      out.push(this.view(task));
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Public projection of one task.
   *
   * The projection is structural, not incidental: no credential, no provider
   * endpoint, and no un-redacted text leaves this method. `workspacePath` is the
   * path the work actually ran in; `sourcePath` is the authorized repository.
   * @param {object} task - task record.
   * @param {object} [options] - `includePrompt`.
   * @returns {object} redacted view.
   */
  view(task, options = {}) {
    const effective = task.effective === null ? null : {
      worker: { ...task.effective.worker },
      // The conversation policy this task ran under. It is a rule, not a stored
      // setting: a new submission starts a new DSH conversation, and a follow-up
      // continues the thread named by `continueFromTaskId`.
      conversation: { ...task.effective.conversation },
      // The silence thresholds this task froze at admission. Published so a reader
      // can interpret the activity block without consulting a settings document
      // that may have changed since.
      monitoring: { ...(task.effective.monitoring ?? MONITORING_DEFAULTS) },
      ...(task.effective.isolation ? { isolation: structuredClone(task.effective.isolation) } : {}),
      provenance: task.effective.provenance,
    };
    const view = {
      taskId: task.taskId,
      ...(task.runId ? { runId: task.runId } : {}),
      ...(task.managedRun === true ? { managedRun: true } : {}),
      ...(Array.isArray(task.notices) && task.notices.length > 0 ? { notices: [...task.notices] } : {}),
      state: task.state,
      title: task.title ?? taskTitle(null, task.prompt),
      phase: task.phase,
      createdAt: task.createdAt,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      sourcePath: task.sourcePath,
      workspacePath: task.executionPath ?? task.sourcePath,
      executionWorkspacePath: task.executionPath,
      // The verifiable half of the same identity (a digest of each canonical path, plus
      // the DSH Workspace/Session the run drove) is attached by
      // {@link attachContinuationProof} when the view is STORED. It is not part of the
      // live projection: a reader of a running task does not need it, and one place
      // that decides it cannot disagree with another.
      isolation: effective === null ? null : effective.worker.isolation,
      ...(task.placement ? { placement: structuredClone(task.placement) } : {}),
      connectionId: task.connectionId,
      grantId: null,
      authorization: 'switch',
      effective,
      // The public id is the operator's profile id; the native route is a
      // separate field and never replaces it.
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
        ...(typeof task.execution.finalText === 'string' && task.execution.finalText !== ''
          ? { finalText: task.execution.finalText }
          : {}),
        reasoningOnly: task.execution.reasoningOnly,
        usage: task.execution.usage,
        turnEnd: task.execution.turnEnd,
        agentId: task.execution.agentId,
        sessionId: task.execution.sessionId,
        // The provider/model/effort actually installed on the agent this run
        // drove, and the request budget. Observable for BOTH paths: a placed run
        // drives a resolved Agent, so `agents.create` options cannot be read.
        selection: task.execution.selection ?? null,
        maxTokens: task.execution.maxTokens ?? null,
        ...(task.execution.outputBudget ? { outputBudget: task.execution.outputBudget } : {}),
        conversation: task.execution.conversation ?? null,
        ...(task.execution.verification === undefined ? {} : { verification: task.execution.verification }),
        ...(task.execution.handoff === undefined ? {} : { handoff: task.execution.handoff }),
        ...(Array.isArray(task.execution.observedFailures) && task.execution.observedFailures.length > 0
          ? { observedFailures: task.execution.observedFailures }
          : {}),
        cancelCause: task.execution.cancelCause,
        error: task.execution.error,
        // The Agent Teams outcome this run verified (or refuses to claim). Reported inside
        // `execution` because it is a fact about THIS run, not about the task's intent.
        team: task.execution.team ?? null,
      },
      // Where the run's conversation was placed in DSH. `workspaceId` is the group an
      // operator sees; `kind` is `new` or `continuation`, and `continuedFromTaskId`
      // names the task whose thread this run continued (null for a new one).
      conversation: task.execution?.conversation ?? null,
      // Frozen on the task at creation, so the record states the intent even when
      // the run never got as far as driving a conversation.
      continueFromTaskId: task.continueFromTaskId ?? null,
      ...(typeof task.planNodeId === 'string' && task.planNodeId !== ''
        ? { planNodeId: task.planNodeId }
        : {}),
      ...(typeof task.parentNodeId === 'string' && task.parentNodeId !== ''
        ? { parentNodeId: task.parentNodeId }
        : {}),
      ...(typeof task.goalDescription === 'string' && task.goalDescription !== ''
        ? { goalDescription: task.goalDescription }
        : {}),
      conversationSaved: task.conversationSaved,
      conversationError: task.conversationError,
      error: task.error,
      cancelledBy: task.cancelledBy,
      ...(task.cancelRequested ? { stopRequested: true } : {}),
      ...(task.cancelRequested || task.cleanupSettled ? { nativeStopped: !task.native.started || task.native.settled } : {}),
      // The per-call permission surface of this run: whether it was bridged, the
      // request the commander may still decide (redacted), the settled trail, and
      // the standing mode the decision did NOT change. Present on every task, so a
      // reader never has to infer "no bridge" from a missing field.
      permission: this.permissionView(task),
      // The ordinary-question surface: the questions the worker is actually waiting on,
      // the settled trail, and how much of the execution budget went to waiting. It is
      // a separate block because answering a question grants nothing — `grantsAccess`
      // is stated as `false` rather than left to be inferred.
      question: this.questionView(task),
      // The approval stance the run installed and read back (`never` without a
      // bridge, `ask` with an armed one), recorded from the run itself.
      approval: task.execution?.approval ?? null,
      // The Agent Teams decision: `requested` is what the dispatcher froze on the task
      // (`null` when they made no choice) and `applied` is what DSH's own service
      // confirmed on this run's Session. Kept as one block so "asked for teams" and
      // "teams actually on for this run" are never conflated.
      agentTeams: task.agentTeams ?? null,
      // WHERE that frozen decision came from: `request` (the dispatcher stated it for this
      // task), `continuation` (inherited from the chain this follow-up continues) or
      // `settings-default` (the operator's new-task default filled an absent choice).
      agentTeamsOrigin: teamOriginOf(task),
      team: task.execution?.team ?? null,
      // A bounded progress summary: counts, timestamps and the tool in flight. It
      // carries no model text, no reasoning, no tool arguments and no diff, so the
      // ordinary task view can show "still working, last activity 12s ago" without
      // becoming a second transcript.
      activity: this.activityView(task),
      ...(task.taskScope ? { taskScope: task.taskScope } : {}),
      ...(task.scopeEvaluation ? { scopeEvaluation: task.scopeEvaluation } : {}),
      ...(this.decisions !== null ? { decisions: this.decisions.taskDecisionSummary(task.taskId) } : {}),
      hostAcceptance: task.hostAcceptance,
      // Where the review decision is in its durable write: `none`, `saving`, `saved`,
      // `failed` or `timed-out`. Stated as its own field so a reader can tell "no decision"
      // from "the decision is being written right now" WITHOUT having to read a
      // provisional `hostAcceptance`. It never makes an unconfirmed decision look accepted:
      // `accepted` here is true only for a `saved` entry.
      reviewPersistence: this.reviewPersistenceView(task),
      // Stated explicitly so no consumer can read `awaiting-host-review` as
      // "done and approved".
      selfApproved: false,
    };
    if (options.includePrompt === true) view.prompt = redactText(task.prompt);
    return redactDeep(view);
  }

  /**
   * Bound the in-memory task map: oldest terminal records are dropped first, and
   * a live task is never dropped.
   * @returns {void}
   */
  prune() {
    if (this.tasks.size <= MAX_RETAINED_TASKS) return;
    const terminal = [...this.tasks.values()]
      .filter((task) => TERMINAL.has(task.state) && task.cleanupSettled)
      .sort((a, b) => (a.endedAt ?? a.createdAt) - (b.endedAt ?? b.createdAt));
    for (const task of terminal) {
      if (this.tasks.size <= MAX_RETAINED_TASKS) break;
      this.tasks.delete(task.taskId);
    }
  }

  /**
   * Abort every live task, stop the timers, and release every lease. Called on
   * dispose.
   * @returns {Promise<number>} number of tasks asked to stop.
   */
  async dispose() {
    this.aborted = true;
    for (const verification of this.hostVerificationExecutions.values()) verification.controller.abort();
    // Every observation still waiting is released, and nothing else: an observer
    // is a reader, so ending it must not be mistaken for ending the run. The
    // monitors are disposed with their tasks below.
    for (const registration of [...this.observers]) {
      try {
        registration.controller.abort();
      } catch {
        // Abort is idempotent.
      }
    }
    this.observers.clear();
    let count = 0;
    for (const task of this.tasks.values()) {
      // Every task's monitor is stopped, terminal or not: a monitor outliving the
      // engine would keep a waiter alive against a task nobody may read again.
      this.releaseMonitor(task);
      if (TERMINAL.has(task.state)) {
        // A terminal task may still hold a bridge if its own teardown has not run
        // yet; disposing is idempotent and cannot answer anything after this point.
        this.releasePermissionBridge(task, 'dispose');
        this.releaseQuestionBridge(task, 'dispose');
        continue;
      }
      this.abortTask(task, 'dispose');
      // Teardown is not a cancel: the answerer goes away, so the worker's paused
      // call must be told the channel is gone rather than that it was withdrawn.
      this.releasePermissionBridge(task, 'dispose');
      this.releaseQuestionBridge(task, 'dispose');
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

/**
 * Clamp one caller-requested observation wait to the documented bound.
 *
 * The ceiling is part of the contract, not a courtesy: an adapter must be able to
 * promise that a request returns within 25 seconds. A missing, negative or
 * non-finite request takes the default rather than a wild value.
 * @param {unknown} waitMs - requested wait in milliseconds.
 * @returns {number} a whole number of milliseconds within `[1, OBSERVE_WAIT_MS]`.
 */
function clampObserveWait(waitMs) {
  if (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs <= 0) return OBSERVE_WAIT_MS;
  return Math.min(OBSERVE_WAIT_MS, Math.max(1, Math.trunc(waitMs)));
}

/**
 * Extract a native route id from a value the provider registry produced.
 * @param {unknown} value - string, `{ id }`, `{ route }` or `{ providerRoute }`.
 * @returns {string | null} route id.
 */
function nativeRouteId(value) {
  if (typeof value === 'string' && value !== '') return value;
  if (value === null || typeof value !== 'object') return null;
  for (const key of ['id', 'route', 'providerRoute']) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate !== '') return candidate;
  }
  return null;
}

/**
 * Compare two workspace paths the way the lock registry keys them.
 * @param {string} a - first path.
 * @param {string} b - second path.
 * @returns {boolean} true when they name the same directory.
 */
function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return lockKeyOf(a) === lockKeyOf(b);
}

/**
 * One directory's key for in-process path comparisons, folded the way the lock
 * registry folds it.
 * @param {string} path - workspace path.
 * @returns {string} normalized key.
 */
function lockKeyOf(path) {
  const trimmed = String(path).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Validate the shape a caller-supplied override may take before it reaches the
 * settings validator. Kept here so the engine never trusts a raw object.
 * @param {unknown} value - raw override object.
 * @returns {object} shallow copy with only known keys.
 */
export function sanitizeOverrides(value) {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new JobError(JOB_CODES.overrideInvalid, 'overrides must be an object', {});
  }
  // `agentTeams` is NOT part of the frozen worker configuration (it is not a settings
  // field and never reaches the settings validator); it is carried on the overrides
  // object only because that is the existing channel a dispatcher uses for per-task
  // choices. It selects DSH Agent Teams for THIS run's own Session; `undefined` means
  // the commander made no choice and the Session keeps its current mode.
  const workerKeys = ['providerId', 'model', 'reasoningEffort', 'timeoutSeconds'];
  if (value.isolation !== undefined) {
    throw new JobError(JOB_CODES.overrideInvalid, 'overrides.isolation is no longer supported; all tasks run in the shared workspace', {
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

/**
 * The Agent Teams facts a parent recorded, as one conservative verdict for a follow-up.
 *
 * A continuation may only INHERIT a switch value that actually reached the native
 * Session. One case must not be inherited: the operator's default filled an absent
 * choice (`settings-default`), asked for OFF, and the host answered that it has no
 * agent-teams service at all (`supported: false`, `applied: false`). Nothing was ever
 * written in that run, so there is no native value to carry forward — and re-sending
 * `false` as though somebody had chosen it would make a capable-no-more host refuse a run
 * that previously worked, while a host without the service would be told a mode it never
 * had. Such a chain keeps its Session's current mode instead.
 *
 * Every other shape is inheritable, deliberately INCLUDING a bug of an earlier build that
 * recorded `false` for an implicit default with NO receipt at all (`team: null`): that
 * run really did write `false` to its Session, and the follow-up must keep it.
 *
 * The test for "never applied" is deliberately strict — all of `origin ===
 * 'settings-default'`, `value === false`, `team.supported === false` and
 * `team.applied === false` must hold. Anything else (an explicit request, an inherited
 * chain value, a receipt that claims support, an unknown origin, a missing receipt) is a
 * real decision and is inherited exactly as before.
 * @param {unknown} value - the parent's frozen `agentTeams` (boolean or null).
 * @param {unknown} origin - the parent's `agentTeamsOrigin`.
 * @param {unknown} team - the parent's run receipt (`team` block or its summary).
 * @returns {{ value: boolean | null, inheritable: boolean, neverAppliedDefault: boolean,
 *   origin: string | null, applied: boolean | null, supported: boolean | null }} facts.
 */
function teamFactsOf(value, origin, team) {
  const decision = typeof value === 'boolean' ? value : null;
  const kind = origin === 'request' || origin === 'continuation' || origin === 'settings-default'
    ? origin
    : null;
  const receipt = team !== null && typeof team === 'object' && !Array.isArray(team) ? team : null;
  const applied = receipt !== null && typeof receipt.applied === 'boolean' ? receipt.applied : null;
  const supported = receipt !== null && typeof receipt.supported === 'boolean' ? receipt.supported : null;
  const neverAppliedDefault = decision === false
    && kind === 'settings-default'
    && supported === false
    && applied === false;
  return {
    value: decision,
    // Only a recorded boolean can be carried forward; `null` means the parent recorded
    // nothing, which is the existing "keep the Session's own mode" case.
    inheritable: decision !== null && !neverAppliedDefault,
    neverAppliedDefault,
    origin: kind,
    applied,
    supported,
  };
}

/**
 * The operator's Agent Teams default for a NEW task, read from one settings snapshot.
 *
 * Absent or unreadable means the documented OFF default — never "on" and never
 * "no choice": an upgraded document that predates the setting, and a settings
 * snapshot a deployment served without one, both resolve to `false`, which is what
 * a fresh install stores. The value is only ever a boolean, so a hand-edited
 * document that slipped a string in cannot become a truthy selection.
 * @param {object | null} settings - the settings snapshot admission froze.
 * @returns {boolean} the default for a new task with no per-task choice.
 */
function operatorTeamDefault(settings) {
  const value = settings?.execution?.agentTeamsDefault;
  return typeof value === 'boolean' ? value : DEFAULT_AGENT_TEAMS_FOR_NEW_TASKS;
}

/**
 * WHERE a task's frozen Agent Teams decision came from, as a closed vocabulary.
 *
 * `null` when no decision is frozen (no choice applied at all). A value outside
 * the three documented origins is reported as `null` rather than echoed, so a
 * restored record cannot introduce a fourth word.
 * @param {object} task - task record.
 * @returns {'request' | 'continuation' | 'settings-default' | null} the origin.
 */
function teamOriginOf(task) {
  if (typeof task?.agentTeams !== 'boolean') return null;
  const origin = task.agentTeamsOrigin;
  return origin === 'request' || origin === 'continuation' || origin === 'settings-default' ? origin : null;
}

export { defaultSettings };

/**
 * Validate the same review vocabulary and note bound for live and restored tasks.
 * @param {object} request - decision and note.
 * @returns {{ decision: string, note: string }} normalized review input.
 */
function reviewInput(request) {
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
  if (reviewNoteLength(note) > REVIEW_NOTE_MAX) {
    const overflow = reviewNoteOverflow(note);
    throw new JobError(JOB_CODES.reviewInvalid, overflow.message, {
      field: 'note', limit: overflow.limit, length: overflow.length, unit: 'unicode-code-points',
    });
  }
  return { decision, note };
}

/** Read an optional shorter per-call durability wait, in milliseconds. */
function reviewWaitMs(request) {
  const value = request?.waitMs;
  if (!Number.isSafeInteger(value) || value < 0) return 0;
  return Math.min(value, REVIEW_WRITE_TIMEOUT_MS);
}

/**
 * Await a promise for at most `ms`, answering a sentinel instead of rejecting.
 *
 * The write keeps its own rejection handler: a failure that lands AFTER the bound expired
 * must not become an unhandled rejection, and the engine reads the outcome from the
 * persistence entry rather than from this race.
 * @param {Promise<unknown>} promise - work to await.
 * @param {number} ms - bound in milliseconds.
 * @param {AbortSignal | null} [signal] - optional caller cancellation.
 * @returns {Promise<unknown | symbol>} the value, or {@link REVIEW_OUTCOME_TIMEOUT}.
 */
async function raceOutcome(promise, ms, signal = null) {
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

function verificationCountError(checks) {
  const failures = checks?.filter((check) => check.status === 'failed') ?? [];
  if (failures.length === 0 || failures.some((check) => check.failureReason !== 'test-count-mismatch')) return null;
  return {
    code: 'JOB_VERIFICATION_COUNT_MISMATCH',
    message: `Registered test count requirement was not met. ${failures[0].diagnostic}`,
  };
}

/**
 * A review conclusion as a WAIT reports it: status, time and length, never the body.
 *
 * The object is kept so an old client cannot read "no note" as "not reviewed"; the body is
 * read on demand (R5). `noteOmitted: true` states the omission explicitly; any recorded
 * `completionSummary` likewise reports length and `completionSummaryOmitted: true` only.
 * @param {object | null} acceptance - recorded acceptance.
 * @returns {object | null} summarized acceptance.
 */
function summarizedAcceptance(acceptance) {
  if (acceptance === null || typeof acceptance !== 'object') return null;
  return {
    accepted: acceptance.accepted === true,
    state: acceptance.state ?? null,
    acceptedAt: acceptance.acceptedAt ?? null,
    by: acceptance.by ?? null,
    noteChars: typeof acceptance.note === 'string' ? Array.from(acceptance.note).length : (acceptance.noteChars ?? 0),
    noteOmitted: true,
    ...(typeof acceptance.completionSummary === 'string' && acceptance.completionSummary !== ''
      ? {
        completionSummaryChars: Array.from(acceptance.completionSummary).length,
        completionSummaryOmitted: true,
      }
      : {}),
  };
}

/** Canonicalize one proposed completion summary once, or return null when absent. */
function reviewSummary(value, field = TASK_DESCRIPTION_FIELDS.summary) {
  const read = canonicalTaskDescription(value, field, redactText);
  if (read.ok === false) {
    throw new JobError(JOB_CODES.reviewInvalid, read.refusal.message, {
      field: read.refusal.field,
      limit: read.refusal.limit,
      length: read.refusal.length,
      unit: read.refusal.unit,
    });
  }
  return read.value;
}

/** Compare decision, note and canonical completionSummary across live/stored/in-flight records. */
function sameConclusion(recorded, decision, note, completionSummary) {
  if (recorded === null || recorded === undefined) return false;
  const recordedDecision = typeof recorded.decision === 'string' ? recorded.decision : recorded.state;
  if (recordedDecision !== decision || recorded.note !== note) return false;
  const recordedSummary = summaryIdentity(recorded);
  const requestedSummary = summaryIdentity({ completionSummary });
  return recordedSummary === requestedSummary;
}

function summaryIdentity(value) {
  const source = value?.completionSummary;
  return typeof source === 'string' && source !== '' ? source : null;
}

/**
 * The Agent Teams outcome as a WAIT reports it: four booleans and one bounded reason.
 *
 * A waiting host must be able to answer "are teams on for this run, and if not why"
 * without reading the full result. Nothing else from the team machinery (task board,
 * members, messages) belongs on a wait, and its reason is a code or a one-line diagnostic.
 * @param {object | null} team - the run's `team` fact.
 * @returns {object | null} the short fact.
 */
function summarizedTeam(team) {
  if (team === null || typeof team !== 'object') return null;
  return {
    requested: typeof team.requested === 'boolean' ? team.requested : null,
    supported: team.supported === true,
    applied: team.applied === true,
    enabled: typeof team.enabled === 'boolean' ? team.enabled : null,
    reason: typeof team.reason === 'string' ? diagnostic(team.reason, 200) : null,
  };
}

/**
 * Combine this task's measured usage with any verified parent subtotal.
 * @param {object | null | undefined} rawUsage - current run usage.
 * @param {object | null | undefined} previousUsage - parent run usage on a continuation, or null.
 * @param {boolean} continued - whether this task continued from a parent.
 * @returns {object | null} enriched usage receipt, or null when absent.
 */
function enrichUsageReceipt(rawUsage, previousUsage, continued) {
  if (rawUsage == null) return null;
  const { complete, ...delta } = rawUsage;
  const cumulative = { ...delta };
  // Legacy receipts and incomplete collectors cannot provide a trusted parent total.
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
