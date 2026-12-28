// Desktop execution uses the Agent owned by the DSH workspace Session.
// TaskBridge drives one turn, tracks descendants and verifies quiescence
// across the final session flush. DSH retains the Session for explicit follow-ups.
// Model selection uses the conversation's native `agent.model.select`/`.current`
// API and refuses the run unless the route it asked for matches the readback
// before any prompt is delivered.

import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { diagnostic, redactText } from '../config/redact.js';
import { FULL_WORKER_SANDBOX_MODE, LIMITS, WORKSPACE_WRITE_SANDBOX_MODE } from '../config/defaults.js';
import { placeSession, SessionPlacementError as SessionPlacementRefusal } from './session-placement.js';
import {
  NATIVE_RESUME_CODES,
  collectDescendantAgents,
  countAgentPendingInbox,
  evaluateNativeQuiescenceProof,
  inspectWorkspaceNativeActivity,
  isLiveAgentBusy,
  sameDescendantIdentity,
} from './native-resume-guard.js';
import { isolateRecursiveTaskBridgeTools } from './self-mcp-guard.js';
import { resolveAccessor } from './accessor.js';
import { readHostWorkspaceSnapshot } from './workspace-snapshot.js';
import {
  configureDelegatedSession,
  armDelegatedPolicyGuard,
  policyServicesOf,
  FULL_ACCESS_PRESET,
  REVIEW_POLICIES,
  SandboxPolicyError,
  SANDBOX_CODES,
} from './sandbox.js';
import { buildDeliveryReportTool, parseWorkerHandoff } from '../jobs/delivery-report.js';
import { providerFailureOf } from './provider-failure.js';

// Re-exported for the callers that already reach it through this module. The
// implementation lives in `config/redact.js` so a harness-independent consumer
// (the stdio MCP executable) can use it without importing the DSH peers above.
export { diagnostic };

/**
 * Pass-through re-export so the engine can map every placement refusal without
 * importing the placement module as well.
 */
export { SessionPlacementRefusal };

/** Execution outcome kinds. A job never reports "approved"; that is the host's call. */
export const RUN_OUTCOMES = Object.freeze({
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
  timedOut: 'timed_out',
});

/** Errors specific to driving an agent. */
export const RUN_CODES = Object.freeze({
  cancelled: 'RUN_CANCELLED',
  timeout: 'RUN_TIMEOUT',
  promptTooLarge: 'RUN_PROMPT_TOO_LARGE',
  agentsUnavailable: 'RUN_AGENTS_UNAVAILABLE',
  createFailed: 'RUN_CREATE_FAILED',
  turnFailed: 'RUN_TURN_FAILED',
  noText: 'RUN_NO_TEXT',
  // A caller-supplied output budget that is not a bounded positive integer. It is
  // refused before an agent exists: silently substituting a value would report a
  // budget the request did not ask for, and forwarding it unbounded is exactly the
  // "practical allowance" this contract exists to guarantee.
  maxTokensUnusable: 'RUN_MAX_TOKENS_UNUSABLE',
  sandboxPolicyUnavailable: SANDBOX_CODES.unavailable,
  autoReviewUnavailable: SANDBOX_CODES.autoReviewUnavailable,
  fullAccessUnverifiable: SANDBOX_CODES.fullAccessUnverifiable,
  autoReviewDrift: SANDBOX_CODES.autoReviewDrift,
  autoReviewFailed: SANDBOX_CODES.autoReviewFailed,
  ptcUnsupported: SANDBOX_CODES.ptcUnsupported,
  // Legacy code retained for compatibility with older diagnostic readers.
  permissionBridgeUnavailable: 'RUN_PERMISSION_BRIDGE_UNAVAILABLE',
  // A question bridge was handed to the run but the answerer could not be registered on
  // its Agent. The run still starts: unlike an approval bridge, an uninstalled question
  // answerer cannot misrepresent a grant — it only means questions cannot be surfaced,
  // which the tool surface already governs.
  questionBridgeUnavailable: 'RUN_QUESTION_BRIDGE_UNAVAILABLE',
  // The conversation's own model API (`agent.model`)
  // is present but unusable: it threw, answered nothing, answered a route
  // this run did not select, or exposed a surface that cannot be selected through
  // and read back (a half-installed/malformed model API). The run is refused
  // BEFORE its prompt in every one of those cases, because a conversation driven
  // on an unverified route would report the operator's selection while running on
  // another one — and there is no legacy fallback after a present model surface
  // fails: on a modern helper that installer carries no selection at all.
  selectionUnavailable: 'RUN_MODEL_SELECTION_UNAVAILABLE',
});

/**
 * Stable reasons carried in `RunError.details.reason` for a model selection that
 * could not be applied and read back.
 *
 * Fixed strings chosen by this module, never an upstream message, so an operator
 * can tell WHICH capability was missing or disagreed without reading a provider
 * error into a job record.
 */
export const SELECTION_REASONS = Object.freeze({
  noAgent: 'agent model API unavailable',
  writeFailed: 'model selection was rejected',
  readbackFailed: 'model selection could not be read back',
  readbackUnusable: 'model selection read back without a route',
  routeMismatch: 'model selection read back disagrees',
  effortMismatch: 'reasoning effort read back disagrees',
  unrequestedEffort: 'model selection read back an effort this run did not select',
  // No capability at all on this harness, on a run that left its route to the
  // conversation: nothing named a provider/model, so there is nothing to apply,
  // and a run must never invent one.
  noCapability: 'no model selection capability',
  // The Agent DOES expose a model surface, but not one this run can select
  // through and read back (a half-installed or malformed API, e.g. `select()`
  // without `current()`, or a non-callable member). Such a surface is neither the
  // verifiable modern API nor evidence of an old release, so the legacy coupling
  // is not a legitimate substitute: on a modern helper it carries no selection
  // at all and would let the run claim a route it never applied.
  modelSurfaceIncomplete: 'agent model API is present but incomplete',
});

export const SELECTION_MODES = Object.freeze({
  modern: 'modern',
  unavailable: 'unavailable',
});

/**
 * Which model-selection capability one agent exposes.
 * @param {object} agent - native (or fake) Agent.
 * @returns {string} one of {@link SELECTION_MODES}.
 */
export function selectionModeOf(agent) {
  const model = agent?.model;
  if (model === null || model === undefined || typeof model !== 'object') return SELECTION_MODES.unavailable;
  return typeof model.select === 'function' && typeof model.current === 'function'
    ? SELECTION_MODES.modern
    : SELECTION_MODES.unavailable;
}

/**
 * Describe a model surface by capability only.
 *
 * Reported in a refusal's details so an operator can tell WHICH half is missing
 * without this module copying an arbitrary object into a job record: no member
 * value and no object identity ever travels, only booleans.
 * @param {unknown} model - the Agent's `model` value.
 * @returns {{ kind: string, select: boolean, current: boolean }} capability facts.
 */
function describeModelSurface(model) {
  return {
    // The JavaScript type of the surface, fixed vocabulary (`object`, `string`…).
    kind: model === undefined ? 'undefined' : (model === null ? 'null' : typeof model),
    select: typeof model?.select === 'function',
    current: typeof model?.current === 'function',
  };
}

/**
 * Default output-token budget for one native model request.
 *
 * 32768 is the model-level allowance this plugin already declares for a model the
 * settings document does not size (`DEFAULT_MAX_TOKENS` in
 * `src/model/openai-adapter.js`, mirroring the pi-ai defaults), so a worker whose
 * route declares no per-request allowance is not silently starved to a fraction
 * of what its model can emit. It is a REQUEST bound, not a model capability
 * claim: the provider still refuses what it cannot serve.
 */
export const DEFAULT_MAX_TOKENS = 32768;

/**
 * Provenance of the effective output-token budget observed for a run (P2-04).
 *
 * `maxTokens` stays backward-compatible as the REQUESTED/desired budget; `outputBudget`
 * separately reports what was actually observed on the wire/session without fabricating
 * `32768` as confirmed on `sessionController`-resolved sessions or inferring limits from usage.
 */
export const OUTPUT_BUDGET_SOURCES = Object.freeze({
  requestHeaderInitial: 'request-header-initial',
  requestHeaderResume: 'request-header-resume',
  requestHeaderOverride: 'request-header-override',
  providerDefault: 'provider-default',
  unknown: 'unknown',
});

/**
 * Hard bounds on a caller-supplied request budget.
 *
 * Below the minimum a reasoning model is starved into an apparent timeout; above
 * the maximum a single request can reserve more than any model serves. A value
 * outside the range is a validation refusal, never a clamp: an operator who asked
 * for an impossible budget must be told, not quietly given another one.
 */
export const MAX_TOKENS_BOUNDS = Object.freeze({ min: 256, max: 262144 });

/**
 * In-band run failures, stated on the run's own `error` field.
 *
 * These are not members of `RUN_CODES`, which is the set of *refusals* this module
 * throws before or instead of driving an agent. They describe an agent that ran and
 * produced nothing usable, and the engine maps them onto job codes by matching the
 * text; keeping the vocabulary apart is what lets a caller tell "no agent was ever
 * created" from "the agent answered nothing".
 */
const RUN_ERRORS = Object.freeze({
  emptyOutput: 'the agent produced no assistant text',
  budgetExhausted: 'the agent exhausted its output token budget without producing an answer',
  sessionBlocked: 'the DSH session blocked execution before the turn could complete',
});

/**
 * Hard bound on the assistant text one run retains.
 *
 * The collector clamps *while* it collects rather than at the end, so a runaway
 * or hostile stream cannot make the process hold an unbounded string before the
 * final slice. `LIMITS.outputChars` is honoured when the configuration layer
 * defines it; 64k is the plugin's own bound otherwise.
 */
const OUTPUT_TEXT_CHARS = (() => {
  const configured = Number(LIMITS?.outputChars);
  return Number.isInteger(configured) && configured > 0 ? configured : 64_000;
})();

/** Raised when a run cannot proceed. */
export class RunError extends Error {
  /**
   * @param {string} code - stable machine code.
   * @param {string} message - human-readable explanation.
   * @param {object} [details] - bounded, redacted details.
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'RunError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Build a native user message through the harness's own constructor, so the
 * identity, `role` tag, deep freeze and source validation come from
 * `@deepseek-ai/dsh-llm` rather than a locally re-derived shape the loop could
 * drift away from. `source: { kind: 'user' }` is required by the native
 * `UserMessage` type and is what every native caller passes; omitting it
 * produces a message with no declared producer.
 * @param {string} text - prompt text.
 * @returns {object} frozen user message.
 */
export function userMessage(text) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
}

/**
 * One run's execution deadline, with a real pause and resume.
 *
 * The previous design armed a single `setTimeout(timeoutMs)` and never touched it
 * again. A worker that paused on a permission request therefore kept burning its
 * execution budget while it was doing nothing, and a wait longer than the budget
 * timed the run out for a decision the run was not making.
 *
 * This class owns the budget instead of only reporting on it:
 *
 *  * `arm()` starts the remaining budget;
 *  * `pause()` clears the timer AND charges the elapsed span against the budget, so
 *    a paused run holds a smaller remaining budget and NO armed timer at all;
 *  * `resume()` re-arms exactly the remaining budget;
 *  * repeated pauses accumulate correctly, because each one debits what it used;
 *  * `dispose()` disarms and drops any un-charged paused span, so a run that ends
 *    during a wait leaves nothing armed.
 *
 * The clock is injectable so a test can drive a wait longer than the budget without
 * spending real wall-clock time.
 */
export class ExecutionDeadline {
  /**
   * @param {number} totalMs - the run's execution budget.
   * @param {() => void} onExpire - called once, when the remaining budget is gone.
   * @param {object} [options] - `now` (ms clock); a test seam only.
   */
  constructor(totalMs, onExpire, options = {}) {
    this.totalMs = totalMs;
    this.remainingMs = totalMs;
    this.onExpire = onExpire;
    this.now = typeof options?.now === 'function' ? options.now : () => Date.now();
    this.timer = null;
    /** When the current running span started, or null while paused/disarmed. */
    this.runningSince = null;
    /** Total time spent paused, reported as evidence. */
    this.pausedMs = 0;
    this.expired = false;
    this.disposed = false;
  }

  /** Whether a timer is currently armed (i.e. the run is not paused). */
  get armed() {
    return this.timer !== null;
  }

  /**
   * Arm the remaining budget, unless the run is disposed or already expired.
   * @returns {void}
   */
  arm() {
    if (this.disposed || this.expired || this.timer !== null) return;
    this.runningSince = this.now();
    const delay = Math.max(0, Math.floor(this.remainingMs));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.runningSince = null;
      this.remainingMs = 0;
      this.expired = true;
      try {
        this.onExpire();
      } catch {
        // The expiry callback latches the run; a throw here cannot be acted on.
      }
    }, delay);
    this.timer.unref?.();
  }

  /**
   * Charge the elapsed running span against the remaining budget and disarm.
   *
   * This is the half the old design was missing: pausing does not merely record a
   * timestamp, it reduces the budget and removes the timer, so nothing can expire
   * while the run waits.
   * @returns {number} the budget remaining after the charge.
   */
  pause() {
    if (this.disposed) return this.remainingMs;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.runningSince !== null) {
      const spent = Math.max(0, this.now() - this.runningSince);
      this.remainingMs = Math.max(0, this.remainingMs - spent);
      this.runningSince = null;
    }
    return this.remainingMs;
  }

  /**
   * Re-arm exactly the remaining budget after a wait ended.
   *
   * A wait that has already consumed the whole budget expires the run on resume —
   * that is the honest outcome, because the budget really is gone. The verdict is
   * reached SYNCHRONOUSLY here rather than by arming a 0 ms timer, so a caller (and
   * a test) observes the expiry as part of the resume, not one tick later.
   * @returns {void}
   */
  resume() {
    if (this.disposed || this.expired) return;
    if (this.remainingMs <= 0) {
      this.expired = true;
      try {
        this.onExpire();
      } catch {
        // The expiry callback latches the run; a throw here cannot be acted on.
      }
      return;
    }
    this.arm();
  }

  /**
   * Record a paused span for evidence (the wait itself is accounted by `pause`).
   * @param {number} ms - the span to record as waited.
   * @returns {void}
   */
  notePaused(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.pausedMs += ms;
  }

  /** Disarm and release the timer. Safe to call more than once. */
  dispose() {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.runningSince = null;
    this.disposed = true;
  }
}

/** DSH owns creation, preset composition, identity and disposal. */
export async function runAgent(deps, request) {
  if (!deps?.agents) throw new RunError(RUN_CODES.agentsUnavailable, 'the native agent registry is not available', {});
  const prompt = typeof request?.prompt === 'string' ? request.prompt : '';
  if (prompt === '') {
    throw new RunError(RUN_CODES.turnFailed, 'the delegation prompt is empty', {});
  }
  if (prompt.length > LIMITS.promptChars) {
    throw new RunError(RUN_CODES.promptTooLarge, `the delegation prompt exceeds ${LIMITS.promptChars} characters`, {
      length: prompt.length,
      limit: LIMITS.promptChars,
    });
  }
  const maxTokens = maxTokensFor(request.maxTokens);
  const placement = request.signal?.aborted ? null : await placeSession(deps, {
    path: request.cwd,
    continueFromTaskId: request.continueFromTaskId,
    presetId: request.presetId,
    taskId: request.taskId,
    title: request.title,
    prompt: request.prompt,
    connectionId: request.connectionId,
    sourcePath: request.sourcePath,
    isolation: request.isolation,
    slotId: request.slotId,
  });
  return driveAgent(deps, { ...request, placement }, maxTokens);
}

/** Drive a resolved conversation. A pre-cancelled request has no Session. */
export async function driveAgent(deps, request, maxTokens = maxTokensFor(request.maxTokens)) {
  const { prompt } = request;
  const selection = request.selection ?? {};
  const timeoutMs = Number.isInteger(request.timeoutMs) && request.timeoutMs > 0 ? request.timeoutMs : null;
  const placement = request?.placement ?? null;
  const resolvedAgent = placement?.agent ?? null;
  if (!request.signal?.aborted && (!resolvedAgent || !placement.sessionId)) {
    throw new RunError(RUN_CODES.createFailed, 'a resolved DSH session is required', {});
  }

  const state = {
    abortRequested: false,
    abortCause: null,
    // The caller's own cancellation, so a pre-prompt step (the Agent Teams selection) can
    // pass a real AbortSignal to the native service and honour the run's deadline/cancel.
    signal: request?.signal ?? null,
    handle: null,
    flushPromise: null,
    // Bounded and deduplicating: the native loop streams `text-delta` events and
    // then emits the finished assistant message carrying the same text, so a
    // naive append would report every answer twice and hold an unbounded string.
    text: createTextCollector(OUTPUT_TEXT_CHARS),
    deliveryReport: null,
    deliveryReportStale: false,
    reasoningSeen: false,
    // The model request this run will actually make, known before creation so a
    // refusal happens before an agent exists.
    maxTokens,
    observedRequestHeaders: [],
    usage: null,
    usageMessageIds: new Set(),
    fallbackUsage: null,
    usageIncomplete: false,
    turnEnd: null,
    blockedInfo: null,
    error: null,
    providerFailure: null,
    agentId: null,
    // Only report the model selection confirmed on this conversation.
    selection: null,
    sessionId: placement?.sessionId ?? null,
    // The approval stance this run actually installed and read back, and whether
    // an armed permission bridge is why the Session asks instead of rejecting.
    // Reported as a verified fact, never as a configuration value.
    approval: null,
    // Minimal native review / policy guard snapshot captured at exit.
    nativeReview: null,
    // Runtime policy guard handle (tools/pre-execute + catalog-changed).
    policyGuard: null,
    // Non-null when policy drift or Auto Review failure forced an immediate abort.
    policyAbort: null,
    // Disposer for per-agent `ask_user_question` restriction when question bridge is absent.
    askUserRestriction: null,
    // The Agent Teams selection this run applied to its own root Session, or null when
    // the caller made no team choice at all.
    team: null,
    // Removes the `user-questions/request` answerer when the run ends. Null when the
    // run had no question bridge or the harness exposes no such seam.
    questionAnswerer: null,
    // The execution deadline this run owns. It is PAUSED around every permission
    // wait, so the wait is not charged to the operator's execution budget.
    deadline: null,
    // P0-01 execution stop / drain tracking for root + descendant subagents.
    draining: false,
    rootCancelled: false,
    activitySeq: 0,
    nativeStopped: null,
    nativeStopPromise: null,
    recheckNativeStop: null,
    releaseStopFence: null,
    stopConfirmedAt: null,
    stopEvidence: null,
    trackedChildren: new Set(),
    drainDisposers: [],
    deferGuardCleanup: false,
  };
  let resolveAbort;
  const aborted = new Promise((resolvePromise) => { resolveAbort = resolvePromise; });

  const clearAgentInbox = (agent) => {
    if (!agent || typeof agent !== 'object') return;
    try {
      if (typeof agent.inbox?.clear === 'function') {
        agent.inbox.clear();
        return;
      }
      if (typeof agent.inbox?.splice === 'function') {
        agent.inbox.splice(0);
        return;
      }
      if (Array.isArray(agent.inbox?.nextTurn)) agent.inbox.nextTurn.length = 0;
      if (Array.isArray(agent.inbox?.nextStep)) agent.inbox.nextStep.length = 0;
    } catch {
      // Best-effort inbox drain.
    }
  };

  const bumpActivity = () => {
    state.activitySeq += 1;
  };

  const installDrainHooksOnAgent = (targetAgent) => {
    const targetCtx = targetAgent?.ctx;
    if (!targetCtx || typeof targetCtx.on !== 'function') return;
    try {
      const offPreStep = targetCtx.on('agent/pre-step', (payload, next) => {
        bumpActivity();
        if (!state.draining) return typeof next === 'function' ? next() : undefined;
        clearAgentInbox(targetAgent);
        return { kind: 'reject' };
      }, { prepend: true });
      if (typeof offPreStep === 'function') state.drainDisposers.push(offPreStep);
    } catch {
      // Optional native hook.
    }
    try {
      const offInbox = targetCtx.on('agent/inbox/inserted', () => {
        bumpActivity();
        if (!state.draining) return;
        clearAgentInbox(targetAgent);
        try {
          targetAgent.cancel?.({ kind: 'user' }, { keepInbox: false });
        } catch {
          // Best-effort cancel on late inbox insertion.
        }
      });
      if (typeof offInbox === 'function') state.drainDisposers.push(offInbox);
    } catch {
      // Optional native hook.
    }
  };

  const trackDescendantAgent = (child) => {
    if (!child || typeof child !== 'object') return;
    if (child === state.handle?.agent || state.trackedChildren.has(child)) return;
    bumpActivity();
    state.trackedChildren.add(child);
    state.policyGuard?.trackChildAgent?.(child);
    installDrainHooksOnAgent(child);
    if (state.draining) {
      clearAgentInbox(child);
      try {
        child.cancel?.({ kind: 'user' }, { keepInbox: false });
      } catch {
        // Best-effort immediate cancellation of late-spawned child.
      }
    }
  };

  const discoverDescendants = (rootAgent) => {
    const rootIds = [];
    if (typeof state.sessionId === 'string' && state.sessionId !== '') rootIds.push(state.sessionId);
    const rootSid = rootAgent?.session?.id ?? rootAgent?.id ?? null;
    if (typeof rootSid === 'string' && rootSid !== '' && !rootIds.includes(rootSid)) rootIds.push(rootSid);
    const found = collectDescendantAgents(deps?.agents, {
      rootSessionIds: rootIds,
      rootAgents: rootAgent ? [rootAgent] : [],
    });
    for (const child of found) trackDescendantAgent(child);
    return [...state.trackedChildren];
  };

  const installLifecycleTrackers = (agentCtx, rootAgent) => {
    installDrainHooksOnAgent(rootAgent);
    const registerOn = (emitter, event, fn) => {
      if (!emitter || typeof emitter.on !== 'function') return;
      try {
        const off = emitter.on(event, fn);
        if (typeof off === 'function') state.drainDisposers.push(off);
      } catch {
        // Optional hook.
      }
    };
    const handleAgentCreated = (payload) => {
      const child = payload?.agent ?? payload;
      if (!child || child === rootAgent || state.trackedChildren.has(child)) return;
      const rootSid = rootAgent?.session?.id ?? rootAgent?.id ?? state.sessionId;
      const knownIds = new Set([rootSid, state.sessionId].filter((v) => typeof v === 'string' && v !== ''));
      for (const existing of state.trackedChildren) {
        const eid = existing?.session?.id ?? existing?.id;
        if (typeof eid === 'string' && eid !== '') knownIds.add(eid);
      }
      const parentAgent = payload?.parent ?? child?.parent ?? null;
      const parentIds = [
        payload?.parentSessionId,
        child?.session?.header?.parentSession,
        child?.session?.header?.parentSessionId,
        child?.parentSessionId,
        parentAgent?.session?.id,
        parentAgent?.id,
      ];
      let owned = parentAgent === rootAgent || (parentAgent !== null && state.trackedChildren.has(parentAgent));
      if (!owned) owned = parentIds.some((pid) => typeof pid === 'string' && knownIds.has(pid));
      if (!owned && typeof deps?.agents?.isOwnedBy === 'function') {
        const cid = child?.session?.id ?? child?.id ?? null;
        if (typeof cid === 'string' && cid !== '') {
          try {
            if (deps.agents.isOwnedBy(cid, rootAgent) === true) owned = true;
            if (!owned) {
              for (const existing of state.trackedChildren) {
                if (deps.agents.isOwnedBy(cid, existing) === true) {
                  owned = true;
                  break;
                }
              }
            }
          } catch {
            // Best-effort ownership check.
          }
        }
      }
      if (owned) trackDescendantAgent(child);
    };
    registerOn(agentCtx, 'subagent/start', (info) => {
      const child = info?.agent ?? (typeof info?.id === 'string' ? deps?.agents?.get?.(info.id) : null);
      if (child) trackDescendantAgent(child);
    });
    registerOn(agentCtx, 'agent/created', handleAgentCreated);
    const hostCtx = typeof deps?.policyServices === 'function' ? deps.policyServices()?.ctx : null;
    if (hostCtx && hostCtx !== agentCtx) {
      registerOn(hostCtx, 'agent/created', handleAgentCreated);
    }
  };

  const cancelAgentTree = (rootAgent, { forceRoot = false } = {}) => {
    if (!rootAgent) return;
    const descendants = discoverDescendants(rootAgent);
    // Cancel descendants first so no child posts a late completion into root inbox.
    for (const child of descendants) {
      clearAgentInbox(child);
      try {
        child.cancel?.({ kind: 'user' }, { keepInbox: false });
      } catch {
        // Cancellation of an already-idle child is non-fatal.
      }
    }
    clearAgentInbox(rootAgent);
    if (!state.rootCancelled || forceRoot) {
      state.rootCancelled = true;
      try {
        rootAgent.cancel?.({ kind: 'user' }, { keepInbox: false });
      } catch {
        // Cancellation of an already-idle root is non-fatal.
      }
    }
  };

  const latch = (cause) => {
    if (state.abortRequested) return;
    state.abortRequested = true;
    state.abortCause = cause;
    state.draining = true;
    state.policyGuard?.freezeForStop?.();
    resolveAbort(cause);
    if (state.handle !== null) {
      cancelAgentTree(state.handle.agent);
    }
  };

  const onAbortSignal = () => latch('cancelled');
  if (request.signal !== undefined && request.signal !== null) {
    if (request.signal.aborted === true) latch('cancelled');
    else request.signal.addEventListener('abort', onAbortSignal, { once: true });
  }

  // Native dispatch is `('session/event', session, event)`; the second argument
  // is the event. A second positional handler shape (`agent/error`) carries a
  // payload object instead, and is registered separately below.
  const onEvent = (sessionOrEvent, maybeEvent) => {
    const event = maybeEvent === undefined ? sessionOrEvent : maybeEvent;
    if (event === null || typeof event !== 'object') return;
    bumpActivity();
    if (state.abortRequested && event.type !== 'turn/end') return;
    collectEvent(event, state);
    request.onEvent?.(event);
  };
  const onAgentError = (payload) => {
    bumpActivity();
    state.providerFailure = providerFailureOf(payload?.error, selection);
    state.error = errorText(payload?.error);
  };

  let selectionContext = null;
  let releaseEffort = null;
  let releaseDeliveryTool = null;
  let releaseToolIsolation = null;
  let resetWorkerPolicy = null;
  let policySession = null;
  let deliveryToolMounted = false;

  const installSelfMcpIsolation = async (agentCtx, agent) => {
    if (request.delegated !== true) return;
    const isolation = await isolateRecursiveTaskBridgeTools({ agent, agentCtx, deps });
    if (isolation.ok !== true) {
      throw new RunError(isolation.code, isolation.message, isolation.details);
    }
    releaseToolIsolation = isolation.dispose;
    state.toolIsolation = {
      status: isolation.status,
      servers: isolation.servers,
      isolatedToolCount: isolation.isolatedTools.length,
      ...(isolation.limitation ? { limitation: isolation.limitation } : {}),
    };
  };

  const assertPreExecutionWorkspaceSafety = async (agent, stageLabel) => {
    if (request.delegated !== true) return;
    if (isLiveAgentBusy(agent)) {
      throw new RunError(
        NATIVE_RESUME_CODES.sessionActive,
        `the target DSH session is already running or holding queued work (${stageLabel}); policy rewrite and prompt delivery were aborted`,
        {
          nativeStatus: 'running',
          detectionSource: stageLabel,
          recoveryAction: 'inspect-or-stop-original-dsh-session',
        },
      );
    }
    const workspaceToCheck = request.isolation === 'isolated' ? request.cwd : request.sourcePath ?? request.cwd;
    if (typeof workspaceToCheck === 'string' && workspaceToCheck !== '') {
      const activity = await inspectWorkspaceNativeActivity(deps, {
        sourcePath: workspaceToCheck,
        selfTaskId: request.taskId ?? null,
        selfSessionId: agent?.session?.id ?? agent?.id ?? state.sessionId ?? null,
      });
      if (activity.ok !== true) {
        throw new RunError(activity.code, activity.message, activity.details);
      }
    }
  };
  const abortBeforePrompt = async () => {
    if (state.handle) {
      await confirmAndReleaseHandle(state, state.handle, { forceCancel: true });
    } else {
      state.nativeStopped = true;
      state.stopEvidence = { confirmed: true, reason: 'never-started', trackedSubagents: 0, lateToolBlockedCount: 0 };
    }
    return finish(state, state.abortCause === 'timeout' ? RUN_OUTCOMES.timedOut : RUN_OUTCOMES.cancelled);
  };

  try {
    if (state.abortRequested) return await abortBeforePrompt();
    state.deadline = timeoutMs === null ? null : new ExecutionDeadline(timeoutMs, () => latch('timeout'));
    state.deadline?.arm();

    // DSH has already resolved the session. Check ownership before changing policy or cancelling it.
    const handle = placement;
    await adoptResolvedAgent(resolvedAgent, request, selection);
    if (state.abortRequested) return await abortBeforePrompt();
    state.handle = handle;
    state.agentId = resolvedAgent.id ?? null;
    state.sessionId = resolvedAgent.session?.id ?? state.sessionId;
    await Promise.race([resolvedAgent.whenIdle(), aborted]);
    if (state.abortRequested) return await abortBeforePrompt();

    // Agent Teams selection, applied to THIS run's own Session before any model step.
    //
    // DSH owns the switch: `ctx.agentTeams.setEnabled(rootAgent, enabled, signal)` appends
    // the Session's `team/mode` selection and flushes it, which is exactly what the model
    // menu's "Use Agent Teams" control does. The plugin never guesses the value (no
    // keyword heuristics) and never opens the global default.
    //
    // A REQUESTED team mode that cannot be applied STOPS the run here, before the prompt:
    // continuing with the Session's old mode would silently do the opposite of what was
    // asked. Only an ABSENT choice (`null`) keeps the Session as it is — and an absent
    // choice is what a continuation with no provable chain decision now arrives as.
    state.team = await applyTeamSelection(
      deps, handle.agent, request?.agentTeams ?? null, state, { aborted }, request?.agentTeamsImplicit === true,
    );
    if (state.team !== null && typeof state.team.refuseReason === 'string') {
      // A requested mode that could not be applied is a REFUSAL, not a downgrade: the
      // worker is released without ever receiving the prompt, so nothing runs under the
      // Session's old mode while the commander believes teams are on. The failure is
      // stated on the run so the task record explains WHY nothing executed. A run that
      // was cancelled or timed out while waiting ends as cancelled/timedOut instead.
      if (state.team.refuseReason === 'agent-teams-aborted') return await abortBeforePrompt();
      state.error = {
        code: 'RUN_AGENT_TEAMS_UNAVAILABLE',
        message: `Agent Teams could not be applied before the prompt (${state.team.refuseReason}); `
          + 'the worker was not started under the Session\u2019s previous mode',
        details: { team: state.team },
      };
      await confirmAndReleaseHandle(state, handle, { forceCancel: true });
      return finish(state, RUN_OUTCOMES.failed);
    }

    const selected = state.selection;
    if (request.delegated === true && selected?.applied === true
      && selected.reasoningEffort !== null && selected.reasoningEffort !== 'auto') {
      releaseEffort = preserveWorkerEffort(selectionContext, handle.agent, selected);
    }
    // Mount the per-agent structured delivery report tool when the runtime exposes
    // agent-scoped `agent.ctx.tools.register`. Unregistered in `finally` so ordinary
    // operator conversations are never affected and continuations start cleanly.
    const scopedTools = handle.agent?.ctx?.tools;
    if (request.delegated === true && scopedTools !== null && scopedTools !== undefined
      && typeof scopedTools.register === 'function') {
      try {
        const unregister = scopedTools.register(buildDeliveryReportTool({
          onReport(report) {
            state.deliveryReport = report;
            state.deliveryReportStale = false;
          },
        }));
        releaseDeliveryTool = typeof unregister === 'function' ? unregister : null;
        deliveryToolMounted = true;
      } catch (error) {
        deps?.logger?.warn?.('dsh-delegate: submit_delivery_report mount skipped', diagnostic(error?.message ?? error, 200));
      }
    }
    await request.onBeforePrompt?.(placement);
    if (state.abortRequested) return await abortBeforePrompt();
    await assertPreExecutionWorkspaceSafety(handle.agent, 'before-prompt');
    if (state.abortRequested) return await abortBeforePrompt();
    handle.agent.followup(userMessage(prompt));
    await Promise.race([handle.agent.whenIdle(), aborted]);

    const deliveryInstruction = 'Call submit_delivery_report with { summary, problems, needsHostDecision }. '
      + 'Keep summary <= 600 chars covering the full task outcome, including actual checks/counts; '
      + 'include unresolved problems and host decisions (pass [] for empty arrays).';
    const ensureDeliveryReport = async () => {
      if (!deliveryToolMounted || (state.deliveryReport !== null && !state.deliveryReportStale)
        || state.abortRequested || deriveOutcome(state) !== RUN_OUTCOMES.completed) return;
      state.turnEnd = null;
      handle.agent.followup(userMessage('Delivery gate: before finishing, ' + deliveryInstruction));
      await Promise.race([handle.agent.whenIdle(), aborted]);
    };

    // Optional L3 pre-delivery verification gate: when workspace edits were observed
    // without a passing test run, keep the worker in the same session for a bounded
    // number of automatic follow-ups before waking the host.
    while (
      !state.abortRequested
      && deriveOutcome(state) === RUN_OUTCOMES.completed
      && typeof request.verificationGate === 'function'
    ) {
      const verdict = await request.verificationGate();
      if (state.abortRequested) break;
      if (!verdict || verdict.allow !== false || typeof verdict.followupPrompt !== 'string' || verdict.followupPrompt.trim() === '') {
        break;
      }
      state.turnEnd = null;
      state.deliveryReportStale = state.deliveryReport !== null;
      const gatePrompt = deliveryToolMounted ? `${verdict.followupPrompt}\n${deliveryInstruction}` : verdict.followupPrompt;
      handle.agent.followup(userMessage(gatePrompt));
      await Promise.race([handle.agent.whenIdle(), aborted]);
    }

    // Mandatory structured delivery gate (max 1 follow-up): when `submit_delivery_report`
    // is available on this agent and the worker finished without calling it, require one
    // concise structured submission before waking the host.
    await ensureDeliveryReport();

    const outcome = state.abortRequested
      ? (state.abortCause === 'timeout' ? RUN_OUTCOMES.timedOut : RUN_OUTCOMES.cancelled)
      : deriveOutcome(state);

    if (!state.abortRequested && state.policyAbort === null && state.turnEnd?.reason === 'blocked') {
      const hostSnapshot = state.sessionId ? await readHostWorkspaceSnapshot(deps) : null;
      const archived = hostSnapshot !== null && hostSnapshot.archivedSessionIds.has(state.sessionId);
      const blockedDetail = typeof state.turnEnd?.detail === 'string' && state.turnEnd.detail !== ''
        ? state.turnEnd.detail
        : null;
      state.blockedInfo = {
        archived,
        snapshotChecked: hostSnapshot !== null,
        reason: blockedDetail,
        recoveryAction: archived ? 'unarchive-original-session-in-dsh' : 'inspect-dsh-session-gate',
      };
      state.error = archived
        ? 'the DSH session is archived and blocked execution; unarchive the original session in DSH Desktop and retry'
        : (blockedDetail !== null
          ? `the DSH session blocked execution (${blockedDetail})`
          : RUN_ERRORS.sessionBlocked);
    }

    let finalOutcome = outcome;
    if (outcome === RUN_OUTCOMES.completed && typeof request.verifyDelivery === 'function') {
      state.verification = await request.verifyDelivery({ sessionId: state.sessionId, attempt: 0 });
      if (state.verification.repairable && !state.abortRequested) {
        state.turnEnd = null;
        state.deliveryReportStale = state.deliveryReport !== null;
        const failures = state.verification.checks.filter((check) =>
          check.status === 'failed' && check.failureReason !== 'test-count-mismatch');
        handle.agent.followup(userMessage('TaskBridge verification failed. Fix the in-scope failures below once, '
          + 'preserve the assigned test scope. ' + deliveryInstruction + ' TaskBridge will rerun the registered checks.\n'
          + failures.map((check) => `${check.command}: ${check.diagnostic ?? check.status}`).join('\n')));
        await Promise.race([handle.agent.whenIdle(), aborted]);
        await ensureDeliveryReport();
        if (!state.abortRequested && deriveOutcome(state) === RUN_OUTCOMES.completed) {
          state.verification = await request.verifyDelivery({ sessionId: state.sessionId, attempt: 1 });
        }
      }
      finalOutcome = state.abortRequested
        ? (state.abortCause === 'timeout' ? RUN_OUTCOMES.timedOut : RUN_OUTCOMES.cancelled)
        : state.verification.status === 'passed'
          || state.verification.hostVerification
          || state.verification.optionalOnlyFailure === true
          ? deriveOutcome(state) : RUN_OUTCOMES.failed;
    }

    // P0-01: Unified stop & quiescence proof across normal completion, provider abort,
    // cancellation, timeout, policy failure, and subagent/team execution.
    const needsForceCancel = state.abortRequested
      || finalOutcome !== RUN_OUTCOMES.completed
      || state.error !== null
      || state.policyAbort !== null
      || state.turnEnd?.reason === 'aborted'
      || state.turnEnd?.reason === 'error';
    const stopOk = await confirmAndReleaseHandle(state, handle, {
      forceCancel: needsForceCancel,
    });
    if (!stopOk && state.abortRequested && request.confirmNativeStop === true && state.stopEvidence?.reason?.startsWith('when-idle-failed:')) {
      throw new RunError('RUN_NATIVE_STOP_UNCONFIRMED', 'native agent idle state could not be confirmed', {
        nativeStopped: false,
        stopEvidence: state.stopEvidence,
      });
    }
    return finish(state, finalOutcome);
  } catch (error) {
    if (state.handle !== null) {
      await confirmAndReleaseHandle(state, state.handle, { forceCancel: true }).catch(() => {});
    }
    if (error instanceof RunError) {
      if (state.nativeStopPromise && error.nativeStopPromise === undefined) {
        Object.defineProperty(error, 'nativeStopPromise', { value: state.nativeStopPromise, enumerable: false });
      }
      throw error;
    }
    const wrapped = new RunError(RUN_CODES.createFailed, 'the delegated agent could not be created or driven', {
      cause: diagnostic(error?.message ?? error),
      ...(state.nativeStopped === false ? { nativeStopped: false, stopEvidence: state.stopEvidence } : {}),
    });
    if (state.nativeStopPromise) {
      Object.defineProperty(wrapped, 'nativeStopPromise', { value: state.nativeStopPromise, enumerable: false });
    }
    throw wrapped;
  } finally {
    for (const remove of [releaseDeliveryTool, releaseEffort, state.askUserRestriction, state.questionAnswerer]) {
      try { remove?.(); } catch { /* DSH may have already detached the listener. */ }
    }
    state.deadline?.dispose();
    request.signal?.removeEventListener('abort', onAbortSignal);
    // Keep the write guards until the session and its children have stopped.
    if (!state.deferGuardCleanup) {
      cleanupDeferredGuards();
    }
  }

  function cleanupDeferredGuards() {
    for (const off of state.drainDisposers.splice(0)) {
      try { off(); } catch { /* best effort */ }
    }
    if (resetWorkerPolicy !== null) {
      resetWorkerPolicyOnExit();
      void flushSession(policySession);
    }
    if (releaseToolIsolation !== null) {
      const removeIsolation = releaseToolIsolation;
      releaseToolIsolation = null;
      try {
        removeIsolation();
      } catch {
        // Best effort; the agent scope cleans up on disposal.
      }
    }
    if (state.policyGuard !== null) {
      const guard = state.policyGuard;
      state.policyGuard = null;
      try {
        state.nativeReview = guard.dispose();
      } catch {
        // Best effort; the owning fiber disposes listeners on unload.
      }
    }
  }

  /**
   * Delegate to the single unified quiescence proof evaluator in `native-resume-guard.js` (W3).
   */
  async function evaluateStopProof(target, handle) {
    return await evaluateNativeQuiescenceProof({
      rootSessionId: target.sessionId,
      rootAgent: handle?.agent ?? null,
      agents: deps?.agents ?? null,
      sessionController: deps?.sessionController ?? null,
      sessionAutoResume: deps?.sessionAutoResume ?? null,
      discoverDescendants,
      getActivitySeq: () => target.activitySeq,
    });
  }

  /**
   * Re-arm a lightweight, round-scoped stop fence whenever a run needs re-verification
   * or resurges after `policyGuard` was already disposed (C02/F3).
   * Strictly scoped to THIS run's root agent, tracked/discovered descendants, and their
   * session IDs so new tasks on the same host event bus pass through untouched; disposed
   * again by `cleanupDeferredGuards()` only once quiescence is confirmed and no recheck
   * remains in flight.
   */
  function ensureRoundStopFence(target, handle) {
    target.draining = true;
    target.deferGuardCleanup = true;
    if (target.policyGuard !== null) {
      target.policyGuard.freezeForStop?.();
      return;
    }
    if (target.resurgentFenceArmed === true) return;
    target.resurgentFenceArmed = true;
    const rootAgent = handle?.agent ?? null;
    const descendants = discoverDescendants(rootAgent);
    const ownedAgents = new Set([rootAgent, ...descendants].filter(Boolean));
    const ownedSessionIds = new Set(
      [
        target.sessionId,
        rootAgent?.session?.id,
        rootAgent?.id,
        ...descendants.flatMap((c) => [c?.session?.id, c?.id]),
      ].filter((id) => typeof id === 'string' && id !== ''),
    );
    const matchesOldRound = (payload) => {
      const a = payload?.agent ?? null;
      if (a && (ownedAgents.has(a) || target.trackedChildren.has(a))) return true;
      const sid = a?.session?.id ?? a?.id ?? payload?.session?.id ?? payload?.sessionId ?? null;
      if (typeof sid === 'string' && ownedSessionIds.has(sid)) return true;
      const parentId = a?.session?.header?.parentSession
        ?? a?.session?.header?.parentSessionId
        ?? payload?.session?.header?.parentSession
        ?? payload?.session?.header?.parentSessionId
        ?? a?.parentSessionId
        ?? a?.parent?.session?.id
        ?? a?.parent?.id
        ?? null;
      if (typeof parentId === 'string' && ownedSessionIds.has(parentId)) {
        if (a) ownedAgents.add(a);
        if (typeof sid === 'string' && sid !== '') ownedSessionIds.add(sid);
        return true;
      }
      return false;
    };
    const servicesCtx = typeof deps?.policyServices === 'function' ? deps.policyServices()?.ctx : null;
    const contexts = new Set([servicesCtx, rootAgent?.ctx, ...descendants.map((c) => c?.ctx)].filter((c) => c && typeof c.on === 'function'));
    for (const ctx of contexts) {
      try {
        const off = ctx.on('tools/pre-execute', async (payload, next) => {
          if (matchesOldRound(payload)) {
            return {
              kind: 'deny',
              info: {
                code: 'TASK_STOPPING',
                reason: 'task-stopping-resurgent-round',
                message: 'TaskBridge run is verifying stop or resurged after confirmation; late tool execution is denied',
              },
            };
          }
          return typeof next === 'function' ? await next() : { kind: 'allow' };
        }, { prepend: true });
        if (typeof off === 'function') target.drainDisposers.push(off);
      } catch {
        // Optional native hook.
      }
    }
    for (const agent of ownedAgents) installDrainHooksOnAgent(agent);
    target.drainDisposers.push(() => { target.resurgentFenceArmed = false; });
  }

  // Recheck native activity after the session flush, before releasing the write guards.
  async function verifyPostFlushAndFinalizeGuards(target, handle, preProof) {
    const postProof = await evaluateStopProof(target, handle);
    const postSeqChanged = target.activitySeq !== preProof.seqAfter;
    const postDescendantsChanged = !sameDescendantIdentity(preProof.descendantSnapshot, postProof.descendantSnapshot);
    const postDirty = !postProof.ok || postSeqChanged || postDescendantsChanged;

    if (!postDirty) {
      if (request.deferStopFenceRelease === true) {
        target.deferGuardCleanup = true;
      } else if ((target.activeRechecks ?? 0) <= 1) {
        cleanupDeferredGuards();
        target.deferGuardCleanup = false;
      }
      return { ...postProof, confirmed: true, reason: 'quiescent' };
    }

    ensureRoundStopFence(target, handle);
    const reason = postProof.ok ? 'stop-proof-invalidated-during-flush' : postProof.reason;
    return { ...postProof, confirmed: false, reason };
  }

  async function confirmAndReleaseHandle(target, handle, options = {}) {
    const rootAgent = handle.agent;
    target.draining = true;
    if (request.deferStopFenceRelease === true) {
      ensureRoundStopFence(target, handle);
    } else {
      target.policyGuard?.freezeForStop?.();
    }

    const forceCancel = options.forceCancel === true;
    const explicitTimeout = Number.isInteger(request.stopConfirmTimeoutMs) && request.stopConfirmTimeoutMs > 0
      ? request.stopConfirmTimeoutMs
      : null;
    // Always bound in-runner stop confirmation so terminal failure/cancellation can be
    // reported promptly while unconfirmed runs carry `nativeStopped: false` + `nativeStopPromise`
    // so JobEngine holds leases until true quiescence settles.
    const waitTimeoutMs = explicitTimeout !== null
      ? explicitTimeout
      : (target.abortRequested ? 250 : 1_500);

    const boundedWait = async (promises, deadlineMs) => {
      if (promises.length === 0) return { timedOut: false, error: null };
      const all = Promise.all(promises).then(
        () => ({ timedOut: false, error: null }),
        (error) => ({ timedOut: false, error }),
      );
      if (deadlineMs === null) return await all;
      const remaining = Math.max(0, deadlineMs - Date.now());
      if (remaining === 0) return { timedOut: true, error: null };
      let timer = null;
      const timeout = new Promise((r) => {
        timer = setTimeout(() => r({ timedOut: true, error: null }), remaining);
        timer.unref?.();
      });
      try {
        return await Promise.race([all, timeout]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    };

    const deadlineAt = waitTimeoutMs === null ? null : Date.now() + waitTimeoutMs;
    let stopError = null;
    let timedOut = false;
    let lastIdlePromises = [];
    let proof = null;

    for (let pass = 0; pass < 6; pass += 1) {
      const descendants = discoverDescendants(rootAgent);
      const anyBusy = isLiveAgentBusy(rootAgent) || descendants.some((c) => isLiveAgentBusy(c));
      if (forceCancel || anyBusy || pass > 0) {
        cancelAgentTree(rootAgent, { forceRoot: pass > 0 && isLiveAgentBusy(rootAgent) });
      }
      const idlePromises = [];
      const shouldWaitRoot = forceCancel || isLiveAgentBusy(rootAgent) || (pass === 0 && descendants.length > 0);
      if (shouldWaitRoot && typeof rootAgent?.whenIdle === 'function') {
        idlePromises.push(Promise.resolve().then(() => rootAgent.whenIdle()));
      }
      for (const child of descendants) {
        if (typeof child?.whenIdle === 'function' && (forceCancel || isLiveAgentBusy(child))) {
          idlePromises.push(Promise.resolve().then(() => child.whenIdle()));
        }
      }
      lastIdlePromises = idlePromises;
      if (idlePromises.length > 0) {
        const waited = await boundedWait(idlePromises, deadlineAt);
        if (waited.timedOut) {
          timedOut = true;
          break;
        }
        if (waited.error !== null) {
          stopError = waited.error;
          break;
        }
      }

      proof = await evaluateStopProof(target, handle);
      if (proof.ok) {
        break;
      }
      // Persistent passive-probe block (e.g. controller running/throwing or auto-resume
      // queue pending without local invalidation) will not clear by looping here.
      if (!proof.invalidated && proof.passiveBlockReason !== null
        && !proof.activeRoot && proof.activeSubagentIds.length === 0 && proof.pendingInboxCount === 0) {
        break;
      }
      const remaining = deadlineAt === null ? 10 : Math.max(0, deadlineAt - Date.now());
      if (remaining === 0 || pass === 5) {
        break;
      }
      await new Promise((r) => {
        const t = setTimeout(r, Math.min(10, remaining));
        t.unref?.();
      });
    }

    if (proof === null) {
      proof = await evaluateStopProof(target, handle);
    }

    const confirmedBeforeFlush = !timedOut && stopError === null && proof.ok;
    let confirmed = false;
    let postCheck = null;

    if (confirmedBeforeFlush) {
      await flushHandle(target, handle);
      postCheck = await verifyPostFlushAndFinalizeGuards(target, handle, proof);
      confirmed = postCheck.confirmed;
    }

    const reason = confirmed
      ? 'quiescent'
      : (stopError !== null
        ? `when-idle-failed:${diagnostic(stopError?.message ?? stopError, 120) ?? 'error'}`
        : timedOut
          ? 'stop-confirm-timeout'
          : (!proof.ok
            ? proof.reason
            : (postCheck?.reason ?? 'stop-proof-invalidated-during-flush')));

    const buildStopEvidence = (isConfirmed, stopReason, source) => ({
      confirmed: isConfirmed,
      reason: stopReason,
      activeRoot: isConfirmed ? false : source.activeRoot,
      activeSubagentIds: isConfirmed ? [] : source.activeSubagentIds.slice(0, 16),
      pendingInboxCount: isConfirmed ? 0 : source.pendingInboxCount,
      trackedSubagents: source.finalDescendants.length,
      lateToolBlockedCount: target.policyGuard?.snapshot?.().lateToolBlockedCount ?? 0,
    });

    target.nativeStopped = confirmed;
    if (confirmed && target.stopConfirmedAt === null) {
      target.stopConfirmedAt = Date.now();
    }
    target.stopEvidence = buildStopEvidence(confirmed, reason, postCheck ?? proof);

    const recheck = async () => {
      // W3/F3: Synchronously arm the round-scoped stop fence BEFORE the first await
      // so old-run tools cannot write during an in-flight async re-verification window.
      // New unrelated tasks on the same bus remain unaffected.
      target.activeRechecks = (target.activeRechecks ?? 0) + 1;
      ensureRoundStopFence(target, handle);
      try {
        const lateProof = await evaluateStopProof(target, handle);
        if (!lateProof.ok) {
          target.nativeStopped = false;
          cancelAgentTree(rootAgent, { forceRoot: true });
          target.stopEvidence = buildStopEvidence(false, lateProof.reason, lateProof);
          return { confirmed: false, stopConfirmedAt: target.stopConfirmedAt, stopEvidence: target.stopEvidence };
        }
        await flushHandle(target, handle);
        const checked = await verifyPostFlushAndFinalizeGuards(target, handle, lateProof);
        target.nativeStopped = checked.confirmed;
        if (checked.confirmed) target.stopConfirmedAt ??= Date.now();
        target.stopEvidence = buildStopEvidence(checked.confirmed, checked.confirmed ? 'quiescent' : checked.reason, checked);
        return { confirmed: checked.confirmed, stopConfirmedAt: target.stopConfirmedAt, stopEvidence: target.stopEvidence };
      } finally {
        target.activeRechecks = Math.max(0, (target.activeRechecks ?? 1) - 1);
      }
    };
    target.recheckNativeStop = recheck;
    target.releaseStopFence = () => {
      target.deferGuardCleanup = false;
      cleanupDeferredGuards();
    };

    if (!confirmed) {
      target.deferGuardCleanup = true;
      // Keep guards armed until all live agents AND passive controller/auto-resume checks
      // confirm quiescence through the unified `recheck` path.
      const pendingIdle = lastIdlePromises.length > 0 ? [...lastIdlePromises] : [];
      if (pendingIdle.length === 0) {
        if (typeof rootAgent?.whenIdle === 'function') pendingIdle.push(Promise.resolve().then(() => rootAgent.whenIdle()));
        for (const child of proof.finalDescendants) {
          if (typeof child?.whenIdle === 'function') pendingIdle.push(Promise.resolve().then(() => child.whenIdle()));
        }
      }
      if (pendingIdle.length > 0 && stopError === null) {
        target.nativeStopPromise = Promise.all(pendingIdle).then(
          async () => await recheck(),
          () => ({ confirmed: false }),
        );
      }
    }
    return confirmed;
  }

  // Apply the current route and policy before delivering any prompt, including on continuation.
  async function adoptResolvedAgent(agent, runRequest, runSelection) {
    const agentCtx = agent?.ctx ?? null;
    if (agentCtx === null || typeof agentCtx?.on !== 'function') {
      throw new RunError(
        RUN_CODES.createFailed,
        'the resolved session exposes no agent context, so its events cannot be observed',
        { cause: 'SESSION_AGENT_CONTEXT_UNAVAILABLE' },
      );
    }
    if (runRequest.delegated === true) {
      await Promise.race([assertPreExecutionWorkspaceSafety(agent, 'before-policy-adopt'), aborted]);
      if (state.abortRequested) return;
      await installSelfMcpIsolation(agentCtx, agent);
      if (state.abortRequested) return;
      applyDelegatedPolicy(agent, deps, runRequest);
    }
    state.selection = applySelection(agent, runSelection);
    selectionContext = agentCtx;
    installLifecycleTrackers(agentCtx, agent);
    for (const [event, handler] of [['session/event', onEvent], ['agent/error', onAgentError]]) {
      const off = agentCtx.on(event, handler);
      if (typeof off === 'function') state.drainDisposers.push(off);
    }
  }

  /**
   * Apply the worker-only DSH policy before any prompt is delivered.
   *
   * The policy is not "set" by writing two events: it is set when the services
   * that own them resolve the values back. `deps.policyServices` is the live
   * accessor (`ctx.sandboxPolicy` / `ctx.approval`, read per call); a run that
   * carries no accessor is refused rather than trusted, because an unverifiable
   * policy is indistinguishable from no policy at all.
   *
   * Both arguments are explicit: the agent is the policy SUBJECT (its Session is
   * what the events are appended to), the deps object is where the accessor and
   * the installer live, and the request is what {@link driveAgent} was called
   * with. Conflating them is how a caller-supplied seam silently stops applying.
   * @param {object} agent - native Agent whose Session receives the policy.
   * @param {object} deps - dependency object carrying `policyServices`.
   * @param {object} runRequest - the run request carrying the optional seams.
   * @returns {void}
   * @throws {RunError} when policy cannot be installed AND verified.
   */
  function applyDelegatedPolicy(agent, deps, runRequest) {
    try {
      const services = typeof deps?.policyServices === 'function'
        ? deps.policyServices()
        : policyServicesOf(null);
      const configure = typeof runRequest?.configureDelegatedSession === 'function'
        ? runRequest.configureDelegatedSession
        : configureDelegatedSession;
      policySession = agent?.session;
      resetWorkerPolicy = () => {
        if (state.policyGuard !== null) {
          const guard = state.policyGuard;
          state.policyGuard = null;
          state.nativeReview = guard.dispose();
        } else {
          configure(agent, services, { sandboxMode: WORKSPACE_WRITE_SANDBOX_MODE });
        }
        resetWorkerPolicy = null;
      };
      const expectedReviewPolicy = runRequest.reviewPolicy
        ?? (runRequest.sandboxMode === FULL_WORKER_SANDBOX_MODE ? REVIEW_POLICIES.auto : REVIEW_POLICIES.restricted);
      const configured = configure(agent, services, {
        ...(runRequest.sandboxMode === undefined ? {} : { sandboxMode: runRequest.sandboxMode }),
        ...(runRequest.placementMode === undefined ? {} : { placementMode: runRequest.placementMode }),
        ...(runRequest.reviewPolicy === undefined ? {} : { reviewPolicy: runRequest.reviewPolicy }),
      });
      if (runRequest.sandboxMode === FULL_WORKER_SANDBOX_MODE) {
        if (expectedReviewPolicy === REVIEW_POLICIES.full) {
          if (configured?.preset !== FULL_ACCESS_PRESET || configured?.autoReview === true
            || configured.mode !== FULL_WORKER_SANDBOX_MODE || configured.approvalPolicy !== 'never') {
            throw new RunError(
              RUN_CODES.fullAccessUnverifiable,
              'trusted full access requires verified DSH "danger-full-access" preset (non-auto) with "never" approval policy',
            );
          }
        } else if (configured?.autoReview !== true || configured?.preset !== 'auto'
          || configured.mode !== FULL_WORKER_SANDBOX_MODE || configured.approvalPolicy !== 'never') {
          throw new RunError(
            RUN_CODES.autoReviewUnavailable,
            'full access requires verified DSH Auto Review ("auto") with "never" approval policy; bare full access is refused',
          );
        }
      }
      if (runRequest.agentTeams === true && (configured?.autoReview === true || expectedReviewPolicy === REVIEW_POLICIES.full)
        && (!services?.permissionPresets || typeof services.permissionPresets.current !== 'function')) {
        throw new RunError(
          RUN_CODES.autoReviewUnavailable,
          'Agent Teams requires native permissionPresets inheritance; disable Agent Teams to use single-worker execution',
          { reason: 'team-preset-inheritance-unverifiable' },
        );
      }
      state.policyGuard = armDelegatedPolicyGuard({
        agent,
        session: agent?.session ?? null,
        services,
        configured: { ...configured, reviewPolicy: configured?.reviewPolicy ?? expectedReviewPolicy },
        ctx: services?.ctx ?? agent?.ctx ?? null,
        agents: deps?.agents ?? null,
        isAuthStillValid: typeof runRequest.isAuthStillValid === 'function' ? runRequest.isAuthStillValid : null,
        onDrift: (info) => {
          state.policyAbort = {
            code: info?.code ?? RUN_CODES.autoReviewDrift,
            message: `DSH native review policy drifted or Auto Review was unloaded (${info?.reason ?? 'policy-drift'}); execution halted to prevent unprotected tool calls`,
            reason: info?.reason ?? 'policy-drift',
          };
          state.error = state.policyAbort.message;
          latch('policy-drift');
        },
        onReviewFailure: (info) => {
          const detailSuffix = typeof info?.reason === 'string' && info.reason !== ''
            ? ` (${redactText(info.reason)})`
            : '';
          const attemptsSuffix = Number.isInteger(info?.totalFailures) && info.totalFailures > 1
            ? ` after ${Number.isInteger(info?.consecutiveFailures) ? info.consecutiveFailures : info.totalFailures} consecutive / ${info.totalFailures} total failures`
            : '';
          state.policyAbort = {
            code: info?.code ?? RUN_CODES.autoReviewFailed,
            message: `DSH Auto Review failed while reviewing tool "${info?.toolName ?? 'unknown'}"${attemptsSuffix}${detailSuffix}; execution halted instead of falling back to unprotected full access`,
            reason: info?.reason ? redactText(info.reason) : 'auto-review-failed',
            category: info?.category ?? 'auto-review-failed',
            toolName: info?.toolName ?? null,
            toolExecuted: info?.toolExecuted ?? false,
          };
          state.error = state.policyAbort.message;
          latch('auto-review-failed');
        },
      });
      if (!state.policyGuard.preExecuteRegistered) {
        throw new RunError(RUN_CODES.sandboxPolicyUnavailable,
          'DSH tools/pre-execute policy guard could not be registered; refusing to start the worker',
          { reason: 'pre-execute-guard-unavailable' });
      }
      state.approval = {
        policy: configured?.approvalPolicy ?? null,
        preset: configured?.preset ?? null,
        reviewPolicy: configured?.reviewPolicy ?? expectedReviewPolicy,
        autoReview: configured?.autoReview === true,
        bridged: false,
      };
      // The QUESTION bridge is independent of the approval stance: asking a question
      // is not granting anything. When a default Desktop userQuestions service is present
      // but no TaskBridge question bridge is available, disable `ask_user_question` on
      // this delegated agent to prevent Desktop modal popups.
      bindQuestionBridge(agent, runRequest, services);
    } catch (error) {
      if (error instanceof RunError) throw error;
      if (error instanceof SandboxPolicyError) {
        throw new RunError(error.code, error.message, error.details);
      }
      throw new RunError(
        RUN_CODES.sandboxPolicyUnavailable,
        'the delegated DSH session policy could not be installed, so the worker was not started',
        { reason: 'policy setup failed' },
      );
    }
  }

  function bindQuestionBridge(agent, runRequest, services = null) {
    const bridge = runRequest?.questionBridge ?? null;
    if (bridge === null || bridge === undefined) {
      // If the host exposes a default userQuestions service (e.g. Desktop UI modal)
      // but we cannot intercept questions via TaskBridge, explicitly restrict
      // `ask_user_question` for this delegated agent only.
      if (services?.userQuestions && typeof services.userQuestions.ask === 'function') {
        const restrictFn = agent?.ctx?.tools?.restrict;
        if (typeof restrictFn === 'function') {
          try {
            const disposeRestrict = restrictFn.call(agent.ctx.tools, { deny: ['ask_user_question'] });
            state.askUserRestriction = typeof disposeRestrict === 'function' ? disposeRestrict : null;
          } catch (error) {
            throw new RunError(
              RUN_CODES.questionBridgeUnavailable,
              'native userQuestions is active without a TaskBridge question bridge and ask_user_question could not be disabled for this session',
              { reason: 'ask-user-disable-failed', cause: diagnostic(error?.message ?? error, 120) },
            );
          }
        }
      }
      return;
    }
    if (typeof bridge.arm !== 'function' || typeof bridge.answer !== 'function') {
      throw new RunError(
        RUN_CODES.questionBridgeUnavailable,
        'the requested question bridge cannot be used for this run, so the worker was not started',
        { reason: 'the bridge exposes no arm()/answer()' },
      );
    }
    try {
      bridge.arm(agent);
    } catch (error) {
      throw new RunError(
        RUN_CODES.questionBridgeUnavailable,
        'the question bridge could not be bound to the delegated session, so the worker was not started',
        { reason: typeof error?.details?.reason === 'string' ? error.details.reason : 'the bridge refused this agent' },
      );
    }
    installQuestionAnswerer(agent?.ctx ?? null, bridge);
  }

  /**
   * Register this run's QUESTION bridge as the answerer for its own Agent.
   *
   * The seam is the native, agent-scoped waterfall `'user-questions/request'`
   * (`UserQuestionService.ask()` dispatches
   * `ctx.waterfall(scopeTarget(agent, agent), 'user-questions/request', …)`); a listener
   * on the AGENT's own context therefore sees only that Agent's questions, so an
   * ordinary DSH session keeps whatever answerer it already has.
   *
   * `prepend: true` is REQUIRED for the same reason the approval answerer needs it: the
   * waterfall gives the request to the FIRST listener that returns a value, and this run
   * exists to surface the question to the COMMANDER. Registered plainly, a UI answerer
   * that was composed earlier would claim it first and the commander would never learn
   * the worker was asking — which is exactly the acceptance failure (the task sat in
   * `execute` for ten minutes). The listener still falls through for every other agent.
   *
   * A question that cannot be answered (an approval intent, a malformed or oversized
   * set) makes the bridge THROW: the native seam turns a thrown answerer into a failed
   * tool result carrying the code, so the worker learns why immediately instead of
   * waiting out the run.
   * @param {object} agentCtx - the agent's scoped context (listener target).
   * @param {object} bridge - the armed question bridge.
   * @returns {void} The run releases the listener on exit.
   * @throws {RunError} when the context cannot register a question answerer.
   */
  function installQuestionAnswerer(agentCtx, bridge) {
    if (agentCtx === null || agentCtx === undefined || typeof agentCtx.on !== 'function') {
      // A context that cannot register a listener has NOT been wired: returning a no-op
      // would let the run report a bridged question channel it does not have, and the
      // worker's question would then wait for an answerer that was never installed.
      throw new RunError(
        RUN_CODES.questionBridgeUnavailable,
        'the delegated agent exposes no context a question answerer could be registered on, so the worker was not started',
        { reason: 'agent context unavailable' },
      );
    }
    let disposer;
    try {
      disposer = agentCtx.on('user-questions/request', async (request, next) => {
        if (bridge.owns(request) !== true) {
          // Not this Agent's question: leave the chain untouched, so an ordinary
          // session keeps the answerer it actually has.
          return await next();
        }
        // PAUSE the run's execution deadline for the duration of the wait, exactly as
        // the approval answerer does: a worker waiting for a human answer is not
        // consuming its work budget, and the pause is repaid on every exit.
        const deadline = state.deadline;
        const pausedAt = Date.now();
        deadline?.pause();
        try {
          return await bridge.answer(request);
        } finally {
          if (deadline !== null) {
            deadline.notePaused(Date.now() - pausedAt);
            deadline.resume();
          }
        }
      }, { prepend: true });
    } catch (error) {
      throw new RunError(
        RUN_CODES.questionBridgeUnavailable,
        'the question answerer could not be registered for the delegated session',
        { reason: typeof error?.code === 'string' ? error.code : 'agent context refused the answerer' },
      );
    }
    if (typeof disposer !== 'function') {
      // A registration that returns no disposer cannot be removed, so it would outlive the
      // run and keep answering that Agent's questions from a finished task.
      throw new RunError(
        RUN_CODES.questionBridgeUnavailable,
        'the question answerer registration returned no disposer, so it could not be removed when the run ended',
        { reason: 'no disposer' },
      );
    }
    state.questionAnswerer = disposer;
  }

  async function flushHandle(target, handle) {
    target.flushPromise ??= flushSession(handle.agent.session);
    await target.flushPromise;
  }

  async function flushSession(session) {
    if (!session || typeof deps?.sessions?.flush !== 'function') return;
    try {
      await deps.sessions.flush(session);
    } catch (error) {
      deps?.logger?.warn?.('dsh-delegate: session flush failed', diagnostic(error?.message ?? error, 200));
    }
  }

  function resetWorkerPolicyOnExit() {
    try {
      resetWorkerPolicy?.();
    } catch (error) {
      deps?.logger?.warn?.('dsh-delegate: could not restore the delegated session policy', diagnostic(error?.message ?? error));
    }
  }

  // Native session events carry their payload under `data`, e.g.
  // `{ type: 'assistant/message', data: { message, usage } }` and
  // `{ type: 'turn/end', data: { reason: { kind } } }`. Streaming chunk types
  // (`text-delta`, `reasoning-delta`) appear both inside a message part event and
  // as top-level events, so both spellings are accepted.
  //
  // The loop streams deltas and *then* emits the finished message with the same
  // text, so the collector has to reconcile the two: deltas are appended, and the
  // final message replaces them only when it carries the answer the deltas were
  // streaming. Appending both would report every answer twice.
  function collectEvent(event, target) {
    if (event === null || typeof event !== 'object') return;
    const type = event.type;
    if (type === 'request/header') {
      const header = event.data?.header ?? event.header ?? null;
      const config = header?.config ?? null;
      const adapterDefaults = header?.adapterDefaults ?? null;
      const reason = typeof event.data?.reason === 'string'
        ? event.data.reason
        : (typeof event.reason === 'string' ? event.reason : null);
      const observedMax = Number.isInteger(config?.maxTokens) && config.maxTokens > 0
        ? config.maxTokens
        : null;
      target.observedRequestHeaders.push({
        maxTokens: observedMax,
        fromAdapterDefault: adapterDefaults?.maxTokens === true,
        reason,
      });
      return;
    }
    if (type === 'turn/end') {
      const reason = event.data?.reason ?? event.reason ?? null;
      const kind = typeof reason === 'string' ? reason : (reason?.kind ?? 'unknown');
      const rawDetail = typeof reason === 'object' && reason !== null
        ? (reason.message ?? reason.reason ?? reason.code ?? event.data?.message ?? null)
        : (event.data?.message ?? null);
      const detail = rawDetail !== null && rawDetail !== undefined ? diagnostic(rawDetail, 200) : null;
      target.turnEnd = {
        reason: kind,
        ...(detail ? { detail } : {}),
      };
      return;
    }
    if (type === 'assistant/message' || type === 'message') {
      const message = event.data?.message ?? event.message ?? null;
      const usage = event.data?.usage ?? event.usage ?? null;
      const content = Array.isArray(message?.content) ? message.content : [];
      let finalText = '';
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') finalText += block.text;
        if (block?.type === 'reasoning' && typeof block.text === 'string' && block.text !== '') {
          target.reasoningSeen = true;
        }
      }
      if (finalText !== '') target.text.mergeFinal(finalText);
      const counters = normalizeUsage(usage);
      if (counters === null) return;
      const messageId = message?.id ?? event.data?.messageId;
      const key = typeof messageId === 'string' && messageId !== '' ? 'message:' + messageId
        : Number.isSafeInteger(event.seq) ? 'seq:' + event.seq : null;
      if (key === null) {
        target.fallbackUsage = counters;
        target.usageIncomplete = true;
      } else if (!target.usageMessageIds.has(key)) {
        target.usageMessageIds.add(key);
        target.usage ??= {};
        for (const [counter, value] of Object.entries(counters)) {
          target.usage[counter] = (target.usage[counter] ?? 0) + value;
        }
        target.usageIncomplete ||= counters.inputTokens === undefined
          || counters.outputTokens === undefined || counters.totalTokens === undefined;
      }
      return;
    }
    if (type === 'usage') {
      const usage = event.data?.usage ?? event.usage ?? event.data ?? null;
      // Legacy usage snapshots may describe a response already counted above.
      target.fallbackUsage = normalizeUsage(usage) ?? target.fallbackUsage;
      return;
    }
    if (type === 'text-delta') {
      const text = event.data?.text ?? event.text;
      if (typeof text === 'string' && text !== '') target.text.appendDelta(text);
      return;
    }
    if (type === 'reasoning-delta') {
      const text = event.data?.text ?? event.text;
      // A reasoning delta is activity even when it carries no display text yet.
      if (typeof text !== 'string' || text !== '') target.reasoningSeen = true;
      return;
    }
    if (type === 'message/part' || type === 'assistant/delta') {
      const delta = event.data?.delta ?? event.delta ?? event.data ?? null;
      if (delta?.type === 'text-delta' && typeof delta.text === 'string' && delta.text !== '') {
        target.text.appendDelta(delta.text);
      }
      if (delta?.type === 'reasoning-delta') target.reasoningSeen = true;
    }
  }

  function finish(target, outcome) {
    const text = target.text.value();
    // The native registry publishes an agent only under its session's id
    // (`AgentRegistry.enter()` refuses a mismatch), so an agent that exists has
    // exactly one identity. Reporting the session id as the agent id when no
    // handle was ever published keeps the pair honest for terminal runs
    // (cancel/timeout during creation) instead of emitting `agentId: null`
    // beside a real session id that names nothing.
    const agentId = target.agentId ?? target.sessionId ?? null;
    const redactedText = redactText(text).trim();
    const redactedFinal = redactText(target.text.finalValue()).trim();
    const handoff = target.deliveryReportStale
      ? parseWorkerHandoff(redactedFinal) ?? { ...target.deliveryReport, stale: true }
      : target.deliveryReport ?? parseWorkerHandoff(redactedFinal || redactedText);
    const usage = target.usage ?? target.fallbackUsage;
    const nativeReview = target.nativeReview ?? target.policyGuard?.snapshot?.() ?? null;
    const effectiveOutcome = target.policyAbort !== null ? RUN_OUTCOMES.failed : outcome;
    return {
      outcome: effectiveOutcome,
      text: redactedText,
      finalText: redactedFinal,
      ...(handoff !== null ? { handoff } : {}),
      // "Reasoning only" is about what the *agent* produced, decided before
      // redaction: a redacted-out answer is still an answer.
      reasoningOnly: target.reasoningSeen && text.trim() === '' && target.deliveryReport === null,
      textTruncated: target.text.truncated(),
      usage: usage === null ? null : { ...usage, complete: target.usage !== null && !target.usageIncomplete },
      turnEnd: target.turnEnd,
      agentId,
      sessionId: target.sessionId,
      selection: target.selection,
      maxTokens: target.maxTokens?.value ?? null,
      outputBudget: resolveOutputBudget(target, placement),
      conversation: placement === null ? null : {
        kind: placement.kind ?? null,
        continuedFromTaskId: placement.continuedFromTaskId ?? null,
        reused: placement.reused === true,
        workspaceId: placement.workspaceId ?? null,
        workspacePath: placement.workspacePath ?? null,
        workspaceTitle: placement.workspaceTitle ?? null,
        ...(typeof placement.workspaceTitleConfirmed === 'boolean'
          ? { workspaceTitleConfirmed: placement.workspaceTitleConfirmed }
          : {}),
        ...(typeof placement.namingError === 'string' && placement.namingError !== ''
          ? { namingError: placement.namingError }
          : {}),
        ...(typeof placement.workspaceCreated === 'boolean' ? { workspaceCreated: placement.workspaceCreated } : {}),
        ...(typeof placement.sessionCreated === 'boolean' ? { sessionCreated: placement.sessionCreated } : {}),
        sessionId: target.sessionId ?? placement.sessionId ?? null,
      },
      cancelCause: target.abortCause,
      error: target.policyAbort?.message ?? target.error,
      ...(target.policyAbort ? {
        policyErrorCode: target.policyAbort.code,
        policyFailure: {
          code: target.policyAbort.code,
          category: target.policyAbort.category ?? target.policyAbort.reason ?? 'policy-error',
          ...(target.policyAbort.toolName ? { toolName: target.policyAbort.toolName } : {}),
          ...(target.policyAbort.reason ? { reason: target.policyAbort.reason } : {}),
          ...(typeof target.policyAbort.toolExecuted === 'boolean' ? { toolExecuted: target.policyAbort.toolExecuted } : {}),
        },
      } : {}),
      ...(nativeReview ? { nativeReview } : {}),
      ...(target.blockedInfo ? { blockedInfo: target.blockedInfo } : {}),
      ...(target.verification === undefined ? {} : { verification: target.verification }),
      ...(target.providerFailure === null ? {} : { providerFailure: target.providerFailure }),
      aborted: target.abortRequested,
      ...(typeof target.nativeStopped === 'boolean' ? { nativeStopped: target.nativeStopped } : {}),
      ...(target.nativeStopPromise ? { nativeStopPromise: target.nativeStopPromise } : {}),
      ...(typeof target.recheckNativeStop === 'function' ? { recheckNativeStop: target.recheckNativeStop } : {}),
      ...(typeof target.releaseStopFence === 'function' ? { releaseStopFence: target.releaseStopFence } : {}),
      ...(typeof target.stopConfirmedAt === 'number' ? { stopConfirmedAt: target.stopConfirmedAt } : {}),
      ...(target.stopEvidence ? { stopEvidence: target.stopEvidence } : {}),
      // The approval stance this run installed and read back, plus whether an
      // armed bridge is the answerer behind it. `null` for a run that never had a
      // delegated policy installed (the review, an ordinary session).
      approval: target.approval ?? null,
      ...(target.toolIsolation ? { toolIsolation: target.toolIsolation } : {}),
      // The Agent Teams selection this run asked for and what actually happened.
      // `requested: null` means the caller made no choice (the run keeps whatever the
      // Session already had); `applied: true` is only claimed after the native service
      // confirmed the Session's saved selection. `refuseReason` is INTERNAL (the runner
      // branches on it before the prompt) and never leaves the run.
      team: state.team === null || state.team === undefined
        ? null
        : {
          requested: state.team.requested,
          // Strictly boolean: was the operator's SETTING behind the request, or a person?
          implicit: state.team.implicit === true,
          supported: state.team.supported,
          applied: state.team.applied,
          enabled: state.team.enabled,
          reason: state.team.reason,
        },
    };
  }

  /**
   * Apply the commander's Agent Teams choice to THIS run's own root Session.
   *
   * The switch is DSH's, not this plugin's: `ctx.agentTeams.setEnabled(agent, enabled)`
   * appends the Session's `team/mode` selection and flushes it — the same call the model
   * menu's「Use Agent Teams」control makes through `remote.agentTeams.setEnabled`. So:
   *
   *   * the value is NEVER guessed. `null`/absent means "no choice": the Session keeps
   *     whatever selection it already has and the run reports `requested: null`;
   *   * nothing global is opened. Only this run's own root Session is written, so no
   *     other conversation and no future task inherits it;
   *   * a REQUESTED mode that cannot be applied stops the run BEFORE the prompt (the
   *     caller treats `refuseReason` as terminal); an ABSENT choice never does;
   *   * what is requested is the outcome that will be APPLIED — an explicit per-task
   *     choice, an inherited chain choice, or the operator's new-task default — not only
   *     the dispatcher's own field. An older host with no agent-teams service refuses both
   *     an explicit and an inherited choice (somebody asked for exactly that mode), and
   *     proceeds only for the operator's implicit OFF default, which it reports as NOT
   *     APPLIED rather than claiming the Session is off;
   *   * the wait is BOUNDED by the run itself: it races the caller's own `aborted` latch
   *     (internal deadline or cancellation), so a service that never resolves cannot hold
   *     the run past its budget, and a late settle never reaches the prompt.
   * @param {object} deps - run dependencies (`policyServices`).
   * @param {object} agent - the live root Agent this run drives.
   * @param {boolean | null} requested - the decision to apply, or null for none.
   * @param {object} state - the run state carrying the abort latch.
   * @param {{ aborted: Promise<string> }} hooks - the run's own abort latch promise.
   * @param {boolean} [implicit] - whether `requested` is the operator's DEFAULT filling an
   *   absent choice rather than something a person decided. Only an implicit OFF may
   *   proceed on a host with no agent-teams service, and even then it is reported as not
   *   applied rather than claimed as "off".
   * @returns {Promise<object>} `{ requested, implicit, supported, applied, enabled, reason, refuseReason }`
   *   where `refuseReason` is non-null exactly when the run must NOT proceed.
   */
  function inspectTeamStopCapabilities(depsArg, agentArg, servicesArg) {
    if (depsArg?.teamStopCapable === false || servicesArg?.agentTeams?.stopCapable === false) {
      return { ok: false, reason: 'agent-teams-stop-unverifiable' };
    }
    const hasAgentLookup = typeof depsArg?.agents?.list === 'function' || typeof depsArg?.agents?.get === 'function';
    const hasEventHooks = typeof agentArg?.ctx?.on === 'function' || typeof servicesArg?.ctx?.on === 'function';
    const hasCancel = typeof agentArg?.cancel === 'function';
    const hasWhenIdle = typeof agentArg?.whenIdle === 'function';
    if (!hasAgentLookup || !hasEventHooks || !hasCancel || !hasWhenIdle) {
      return { ok: false, reason: 'agent-teams-stop-unverifiable' };
    }
    return { ok: true, reason: null };
  }

  async function applyTeamSelection(deps, agent, requested, state, hooks = {}, implicit = false) {
    const base = {
      requested: requested === true ? true : requested === false ? false : null,
      // A strictly-boolean view of the same fact, so a reader never has to interpret a
      // tri-state to know whether the setting or a person was behind the value.
      implicit: implicit === true,
      supported: false,
      applied: false,
      enabled: null,
      reason: null,
      refuseReason: null,
    };
    const refuse = (reason, extra = {}) => ({
      ...base,
      ...extra,
      // The same word in both fields: `reason` is what a reader displays, `refuseReason`
      // is what the runner branches on. Keeping them identical avoids a record that says
      // "unavailable" in one place and nothing in the other.
      reason,
      refuseReason: reason,
    });
    let services = null;
    let service = null;
    try {
      services = typeof deps?.policyServices === 'function' ? deps.policyServices() : null;
      service = services?.agentTeams ?? null;
    } catch {
      services = null;
      service = null;
    }
    // An ABSENT choice keeps the Session's own selection, EXCEPT when the session
    // already has Agent Teams enabled and this host cannot verify team stop/auto-review
    // guarantees (P0-01).
    if (base.requested === null) {
      let existingEnabled = null;
      try {
        if (typeof service?.isEnabled === 'function') {
          const reported = service.isEnabled(agent);
          existingEnabled = reported === true ? true : reported === false ? false : null;
        }
      } catch {
        existingEnabled = null;
      }
      if (existingEnabled === true) {
        const stopCap = inspectTeamStopCapabilities(deps, agent, services);
        if (!stopCap.ok) {
          return refuse(stopCap.reason, { supported: true, enabled: true });
        }
        if (state.approval?.autoReview === true
          && (!services?.permissionPresets || typeof services.permissionPresets.current !== 'function')) {
          return refuse('team-auto-inheritance-unverifiable', { supported: true, enabled: true });
        }
      }
      return { ...base, reason: 'not-requested' };
    }
    if (base.requested === true) {
      const stopCap = inspectTeamStopCapabilities(deps, agent, services);
      if (!stopCap.ok) {
        if (base.implicit) {
          // Operator default cannot force teams when stop guarantees are unverifiable;
          // explicitly turn off AND verify readback, refusing if disable fails or stays enabled.
          if (service === null || typeof service.setEnabled !== 'function') {
            let stillOn = false;
            try { stillOn = service?.isEnabled?.(agent) === true; } catch { stillOn = true; }
            if (stillOn) {
              return refuse('team-disable-unverified', { supported: service !== null, enabled: true });
            }
            return { ...base, supported: service !== null, applied: false, enabled: false, reason: 'team-stop-unverifiable-default-off' };
          }
          try {
            await service.setEnabled(agent, false);
          } catch {
            return refuse('team-disable-failed', { supported: true, enabled: null });
          }
          if (typeof service.isEnabled === 'function') {
            let readback;
            try {
              readback = service.isEnabled(agent);
            } catch {
              return refuse('team-disable-unverified', { supported: true, enabled: null });
            }
            if (readback === true) {
              return refuse('team-disable-unverified', { supported: true, enabled: true });
            }
          }
          return { ...base, supported: true, applied: true, enabled: false, reason: 'team-stop-unverifiable-default-off' };
        }
        return refuse(stopCap.reason, { supported: service !== null });
      }
    }
    if (service === null || typeof service.setEnabled !== 'function') {
      // No agent-teams service on this host.
      //
      // An EXPLICIT `true` or `false`, and an INHERITED chain decision, are both REFUSED:
      // somebody asked for that exact mode, and proceeding would run under whatever the
      // Session happens to hold while the record implies otherwise. That is a refusal, not
      // a downgrade, so the prompt is never delivered.
      //
      // The one exception is the operator's DEFAULT filling an absent choice, and only its
      // OFF direction: that is exactly what a host without the service already does, so an
      // ordinary older-version dispatch keeps working. It is still reported as NOT
      // APPLIED — `applied: false`, `enabled: null` — because nothing confirmed it, and
      // claiming "off" would be asserting a fact this run never observed.
      if (base.requested === false && base.implicit) {
        return { ...base, supported: false, applied: false, enabled: null, reason: 'service-absent-default-off' };
      }
      return refuse('agent-teams-unavailable');
    }
    if (state.abortRequested === true) return refuse('agent-teams-aborted');
    // The real service accepts an AbortSignal. Both the caller's signal and the run's own
    // latch (internal deadline, disposal) abort it, so a slow persist is told to stop.
    const controller = new AbortController();
    const onAbort = () => { try { controller.abort(); } catch { /* idempotent */ } };
    const signal = state.signal;
    if (signal !== null && signal !== undefined) signal.addEventListener?.('abort', onAbort, { once: true });
    const latchPromise = hooks?.aborted;
    const latched = typeof latchPromise?.then === 'function' ? latchPromise.then(() => 'latched') : null;
    // NEVER leave a rejection unhandled: a late reject from a losing timer is swallowed
    // here, and the winner is decided by which of the two settles first.
    const settled = Promise.resolve()
      .then(() => service.setEnabled(agent, base.requested, controller.signal))
      .then(() => ({ ok: true }), (error) => ({ ok: false, error }));
    try {
      const winner = latched === null
        ? await settled
        : await Promise.race([settled, latched]);
      if (winner === 'latched') {
        // The run's own deadline or cancellation ended while the write was outstanding:
        // the native call is told to abort and this run must not continue to the prompt.
        onAbort();
        // Keep the abandoned promise observed so a late settle cannot become an
        // unhandled rejection; its result is ignored on purpose.
        void Promise.resolve(settled).catch(() => {});
        return refuse('agent-teams-aborted');
      }
      if (winner.ok === false) {
        if (state.abortRequested === true) return refuse('agent-teams-aborted');
        return refuse(`agent-teams-failed: ${diagnostic(winner.error?.message ?? String(winner.error), 200) ?? 'error'}`, {
          supported: true,
        });
      }
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
    }
    // A run cancelled while the selection was being written must not continue either: the
    // caller already asked for it to stop, and the prompt must not be delivered late.
    if (state.abortRequested === true) return refuse('agent-teams-aborted');
    // Read back from the SERVICE, not from what we just asked for: `isEnabled` resolves
    // the runtime root and returns the saved projection, so this is the applied fact.
    //
    // STRICT: only a real boolean is a confirmed reading. `isEnabled(agent) === true`
    // would turn `undefined` (no runtime root, no saved selection, a service that answers
    // nothing) into `false` and then "confirm" an OFF request nobody observed — the same
    // class of false evidence this plugin refuses everywhere else. Anything that is not
    // `true` or `false` reads as UNCONFIRMED instead.
    let enabled = null;
    try {
      if (typeof service.isEnabled === 'function') {
        const reported = service.isEnabled(agent);
        enabled = reported === true ? true : reported === false ? false : null;
      }
    } catch {
      enabled = null;
    }
    if (enabled === null) {
      return refuse('agent-teams-unconfirmed', { supported: true });
    }
    if (enabled !== base.requested) {
      return refuse(`agent-teams-mismatch: requested ${String(base.requested)}, session reports ${String(enabled)}`, {
        supported: true,
        enabled,
      });
    }
    return { ...base, supported: true, applied: true, enabled, reason: null };
  }

  /**
   * Classify the turn the agent loop actually finished.
   *
   * The loop ends a turn with `max-tokens` — a response that ran out of its output
   * budget — *after* the same `assistant/message` append a `completed` turn
   * performs, so that reason is an ending, not a failure. Reading everything
   * except `completed` as a failure therefore reported a working run whose model
   * spent its budget thinking as "the delegated run produced no output" — the
   * reasoning-only false negative this plugin exists to avoid.
   *
   * Order, and why:
   *  1. an aborted or timed-out turn is cancelled, whatever it had collected;
   *  2. a recorded agent error is an execution failure, whatever the turn produced;
   *  3. a turn with text, or with reasoning, ended productively. Text stays text —
   *     a long answer is never trimmed into a reasoning-only one — and a
   *     reasoning-only turn reports its (empty) text as observed instead of being
   *     turned into an error or into a synthetic summary;
   *  4. nothing at all is a failure with its own message, split by reason: a
   *     `max-tokens` ending means the model filled its budget before answering
   *     (raise the budget), anything else means the turn was genuinely empty.
   * @param {object} target - run state.
   * @returns {string} one of {@link RUN_OUTCOMES}.
   */
  function deriveOutcome(target) {
    const reason = target.turnEnd?.reason;
    if (reason === 'aborted') return RUN_OUTCOMES.cancelled;
    // P2-03: A native `blocked` turn ending (e.g. ArchivedSessionGate or another
    // pre-step gate) is ALWAYS a failed turn, ahead of any partial text, empty-output
    // classification, or delivery-report follow-up.
    if (reason === 'blocked') {
      target.error ??= RUN_ERRORS.sessionBlocked;
      return RUN_OUTCOMES.failed;
    }
    if (target.error !== null) return RUN_OUTCOMES.failed;
    if (target.text.length() > 0 || target.reasoningSeen || target.deliveryReport !== null) return RUN_OUTCOMES.completed;
    // No content and no error. The reason decides which kind of nothing this was;
    // both are failures with distinguishable text, and neither is a reasoning-only
    // run (those returned as completed above).
    target.error = reason === 'max-tokens' ? RUN_ERRORS.budgetExhausted : RUN_ERRORS.emptyOutput;
    return RUN_OUTCOMES.failed;
  }
}

/**
 * Make one run's provider/model/effort the route the conversation will actually
/**
 * Apply and verify the requested model route through the Agent's native `model` API.
 * @param {object} agent - the live Agent the run will drive.
 * @param {object} selection - provider route, model, optional effort.
 * @returns {{ provider: string|null, model: string|null, reasoningEffort: string|null, applied: boolean }} reported fact.
 * @throws {RunError} when the selection cannot be applied and verified.
 */
function applySelection(agent, selection) {
  const wanted = {
    provider: selection?.providerRoute ?? null,
    model: selection?.model ?? null,
    reasoningEffort: selection?.reasoningEffort ?? undefined,
  };
  if (selectionModeOf(agent) === SELECTION_MODES.modern) {
    return selectThroughAgentModel(agent, wanted);
  }
  if (agent?.model !== undefined && agent?.model !== null) {
    throw new RunError(
      RUN_CODES.selectionUnavailable,
      'the conversation exposes a model API this run cannot select and verify through, so the worker was not started',
      {
        reason: SELECTION_REASONS.modelSurfaceIncomplete,
        surface: describeModelSurface(agent.model),
      },
    );
  }
  if (wanted.provider !== null || wanted.model !== null) {
    throw new RunError(
      RUN_CODES.selectionUnavailable,
      'this harness exposes no way to select a model route, so the worker was not started on an unverified route',
      { reason: SELECTION_REASONS.noCapability },
    );
  }
  return { provider: null, model: null, reasoningEffort: null, applied: false };
}

/**
 * Select one run's route through the conversation's own model API and verify it.
 *
 * `select()` records the choice in the Session's durable `modelSelection`
 * projection (the next step's `pre-step` reads it, which is what makes the route
 * this run's rather than the previous turn's), and `current()` reads it back. The
 * readback is what the run reports: a `select()` that silently did nothing, or a
 * conversation whose recorded choice is another route, is refused here instead of
 * being reported as applied.
 * @param {object} agent - native Agent with `model.select`/`model.current`.
 * @param {{ provider: string|null, model: string|null, reasoningEffort: string|undefined }} wanted - the route.
 * @returns {{ provider: string|null, model: string|null, reasoningEffort: string|null, applied: boolean }} readback fact.
 * @throws {RunError} when the route is incomplete, rejected, unreadable or different.
 */
function selectThroughAgentModel(agent, wanted) {
  // The modern API records a complete route, so an incomplete request has no
  // meaning it could apply: half a selection is a refusal, not a default.
  if (wanted.provider === null || wanted.model === null) {
    throw new RunError(
      RUN_CODES.selectionUnavailable,
      'the run names no provider/model route, so a model selection cannot be recorded for it',
      { reason: SELECTION_REASONS.noCapability },
    );
  }
  try {
    agent.model.select({
      provider: wanted.provider,
      model: wanted.model,
      ...(wanted.reasoningEffort === undefined ? {} : { reasoningEffort: wanted.reasoningEffort }),
    });
  } catch (error) {
    throw new RunError(
      RUN_CODES.selectionUnavailable,
      'the conversation rejected its model selection, so the worker was not started',
      {
        reason: SELECTION_REASONS.writeFailed,
        // The native code, never the upstream message: a message may carry a
        // provider response that this plugin must not copy into a job record.
        cause: typeof error?.code === 'string' ? diagnostic(error.code, 120) : null,
      },
    );
  }

  let observed;
  try {
    observed = agent.model.current();
  } catch (error) {
    throw new RunError(
      RUN_CODES.selectionUnavailable,
      'the conversation could not report the model selection it recorded, so the worker was not started',
      {
        reason: SELECTION_REASONS.readbackFailed,
        cause: typeof error?.code === 'string' ? diagnostic(error.code, 120) : null,
      },
    );
  }
  if (observed === null || observed === undefined || typeof observed !== 'object'
    || typeof observed.provider !== 'string' || typeof observed.model !== 'string') {
    throw new RunError(
      RUN_CODES.selectionUnavailable,
      'the conversation reports no model selection after one was recorded, so the worker was not started',
      { reason: SELECTION_REASONS.readbackUnusable },
    );
  }
  // The readback is the fact: when it disagrees with what was asked for, the
  // prompt is never delivered. The observed route is operator-selected metadata
  // (never a credential), so it is comparable and reportable.
  if (observed.provider !== wanted.provider || observed.model !== wanted.model) {
    throw new RunError(
      RUN_CODES.selectionUnavailable,
      'the conversation would run on a different model route than the one selected, so the worker was not started',
      {
        reason: SELECTION_REASONS.routeMismatch,
        expected: { provider: wanted.provider, model: wanted.model, reasoningEffort: wanted.reasoningEffort ?? null },
        observed: {
          provider: observed.provider,
          model: observed.model,
          reasoningEffort: typeof observed.reasoningEffort === 'string' ? observed.reasoningEffort : null,
        },
      },
    );
  }
  const observedEffort = typeof observed.reasoningEffort === 'string' && observed.reasoningEffort !== ''
    ? observed.reasoningEffort
    : undefined;
  if (wanted.reasoningEffort !== undefined && observedEffort !== wanted.reasoningEffort) {
    throw new RunError(
      RUN_CODES.selectionUnavailable,
      'the conversation would run at a different reasoning effort than the one selected, so the worker was not started',
      {
        reason: SELECTION_REASONS.effortMismatch,
        expected: { reasoningEffort: wanted.reasoningEffort },
        observed: { reasoningEffort: observedEffort ?? null },
      },
    );
  }
  // Nothing asked for an effort, yet the conversation carries one: this run cannot
  // prove the operator's "no effort" choice is what the turn will use, so the
  // route is not reported as applied.
  if (wanted.reasoningEffort === undefined && observedEffort !== undefined) {
    throw new RunError(
      RUN_CODES.selectionUnavailable,
      'the conversation carries a reasoning effort this run did not select, so the worker was not started',
      {
        reason: SELECTION_REASONS.unrequestedEffort,
        observed: { reasoningEffort: observedEffort },
      },
    );
  }
  return {
    provider: observed.provider,
    model: observed.model,
    reasoningEffort: observedEffort ?? null,
    applied: true,
  };
}

/** Keep the delegated worker's concrete effort after step schedulers run. */
function preserveWorkerEffort(agentCtx, agent, { provider, model, reasoningEffort }) {
  let active = true;
  let remove = null;
  const release = () => {
    active = false;
    if (typeof remove !== 'function') return;
    try { remove(); } catch { /* Agent disposal can remove the listener first. */ }
    remove = null;
  };
  try {
    // DSH binds the model from `agent/pre-step` selection before validating `agent/request`.
    // Prepending makes this listener unwind after the scheduler.
    remove = agentCtx.on('agent/pre-step', async (payload, next) => {
      const decision = await next();
      const selection = payload.modelSelection;
      if (decision?.kind !== 'reject' && active && payload.agent === agent
        && payload.signal?.aborted !== true
        && selection?.provider === provider && selection?.model === model
        && selection.reasoningEffort !== reasoningEffort) {
        selection.reasoningEffort = reasoningEffort;
      }
      return decision;
    }, { prepend: true });
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

// This is the requested budget. Only DSH request headers establish the effective limit.
function maxTokensFor(requested) {
  if (requested == null) return { value: DEFAULT_MAX_TOKENS, explicit: false };
  const { min, max } = MAX_TOKENS_BOUNDS;
  if (!Number.isInteger(requested) || requested < min || requested > max) {
    throw new RunError(RUN_CODES.maxTokensUnusable, 'the requested output token budget is not a bounded positive integer', {
      min, max, requestedType: typeof requested,
      reason: Number.isInteger(requested) ? 'maxTokens is outside the supported range' : 'maxTokens must be an integer',
    });
  }
  return { value: requested, explicit: true };
}

/**
 * Use observed request headers for output limits. Token usage alone cannot prove a limit.
 * @param {object} target - run state.
 * @param {object | null} placement - placement metadata.
 * @returns {object} structured budget provenance.
 */
function resolveOutputBudget(target, placement) {
  const requestedMaxTokens = target.maxTokens?.value ?? null;
  const explicitRequest = target.maxTokens?.explicit === true;
  const observed = Array.isArray(target.observedRequestHeaders) ? target.observedRequestHeaders : [];
  const make = ({ effectiveMaxTokens, confirmed, source, requestReason }) => ({
    requestedMaxTokens,
    effectiveMaxTokens,
    confirmed,
    source,
    requestReason,
    matchesRequested: confirmed && requestedMaxTokens !== null
      ? effectiveMaxTokens === requestedMaxTokens
      : null,
    explicitRequest,
  });

  if (observed.length > 0) {
    const last = observed[observed.length - 1];
    if (last.maxTokens === null) {
      return make({
        effectiveMaxTokens: null,
        confirmed: false,
        source: OUTPUT_BUDGET_SOURCES.unknown,
        requestReason: last.reason,
      });
    }
    const distinctObserved = new Set(observed.map((entry) => entry.maxTokens).filter((v) => v !== null));
    const changedInRun = distinctObserved.size > 1;
    let source = OUTPUT_BUDGET_SOURCES.requestHeaderInitial;
    if (last.fromAdapterDefault === true) {
      source = OUTPUT_BUDGET_SOURCES.providerDefault;
    } else if (last.reason === 'change' || changedInRun) {
      source = OUTPUT_BUDGET_SOURCES.requestHeaderOverride;
    } else if (last.reason === 'resume' || placement?.kind === 'continuation') {
      source = OUTPUT_BUDGET_SOURCES.requestHeaderResume;
    }
    return make({
      effectiveMaxTokens: last.maxTokens,
      confirmed: true,
      source,
      requestReason: last.reason,
    });
  }

  // Passive read-only fallback on the native session's last logged request header when
  // the turn actually completed/ended on a live handle. Never mutates the session.
  if (target.handle !== null && target.turnEnd !== null
    && typeof target.handle?.agent?.session?.requestHeader === 'function') {
    let persisted = null;
    try {
      persisted = target.handle.agent.session.requestHeader();
    } catch {
      persisted = null;
    }
    const persistedMax = Number.isInteger(persisted?.config?.maxTokens) && persisted.config.maxTokens > 0
      ? persisted.config.maxTokens
      : null;
    if (persistedMax !== null) {
      const fromAdapterDefault = persisted?.adapterDefaults?.maxTokens === true;
      const source = fromAdapterDefault
        ? OUTPUT_BUDGET_SOURCES.providerDefault
        : (placement?.kind === 'continuation'
          ? OUTPUT_BUDGET_SOURCES.requestHeaderResume
          : OUTPUT_BUDGET_SOURCES.requestHeaderInitial);
      return make({
        effectiveMaxTokens: persistedMax,
        confirmed: true,
        source,
        requestReason: placement?.kind === 'continuation' ? 'resume' : null,
      });
    }
  }

  return make({
    effectiveMaxTokens: null,
    confirmed: false,
    source: OUTPUT_BUDGET_SOURCES.unknown,
    requestReason: null,
  });
}

/**
 * Normalize an agent error payload into redacted diagnostic text.
 *
 * Native `agent/error` payloads carry either an `Error` or a bare message, and
 * the provider code (e.g. `401`, `context_length_exceeded`) is the part an
 * operator needs to act on, so it is preserved alongside the message instead of
 * being flattened away.
 * @param {unknown} value - error payload.
 * @returns {string} redacted diagnostic.
 */
function errorText(value) {
  if (value === null || value === undefined) return 'agent error';
  const code = typeof value?.code === 'string' && value.code !== '' ? value.code : null;
  const message = value?.message ?? (typeof value === 'string' ? value : null);
  const text = message === null ? 'agent error' : String(message);
  return diagnostic(code === null ? text : `${code}: ${text}`);
}

/**
 * Build the bounded, duplicate-aware collector for assistant text.
 *
 * Two native behaviors make a plain array of chunks wrong:
 *  - `text-delta` events stream an answer and are followed by an
 *    `assistant/message` carrying the same text, so appending both would double
 *    it in job history;
 *  - neither source is bounded, so a runaway stream could make the process hold
 *    an unbounded string before any post-hoc slice applied.
 *
 * Both are handled here: every append is clamped to the limit as it happens, and
 * a completed message supersedes the deltas it was streaming instead of
 * following them. A later message starts a fresh pending buffer, so a multi-turn
 * run still accumulates each turn exactly once.
 * @param {number} limit - maximum retained characters.
 * @returns {object} collector with `appendDelta`, `mergeFinal`, `value`, `length`, `truncated`.
 */
function createTextCollector(limit) {
  let completed = '';
  let pending = '';
  let lastMessage = '';
  let truncated = false;

  const clampAppend = (current, addition) => {
    if (addition === '') return current;
    const joined = current + addition;
    if (joined.length <= limit) return joined;
    truncated = true;
    // Keep the tail so the worker's final delivery summary and reported blockers survive.
    return joined.slice(-limit);
  };

  return {
    appendDelta(text) {
      if (typeof text !== 'string' || text === '') return;
      pending = clampAppend(pending, text);
    },
    mergeFinal(text) {
      if (typeof text !== 'string' || text === '') return;
      // The completed message is authoritative for the turn it closes: when the
      // streamed deltas were its prefix, the message replaces them rather than
      // repeating them. Deltas that the message does not cover are kept.
      const merged = pending !== '' && !text.startsWith(pending) ? `${pending}${text}` : text;
      if (merged.trim() !== '') {
        lastMessage = merged.length > limit ? merged.slice(-limit) : merged;
      }
      completed = clampAppend(completed, merged);
      pending = '';
    },
    value() {
      return completed + pending;
    },
    finalValue() {
      return pending.trim() !== '' ? pending : lastMessage;
    },
    length() {
      return (completed + pending).length;
    },
    truncated() {
      return truncated;
    },
  };
}

function normalizeUsage(usage) {
  if (usage === null || typeof usage !== 'object') return null;
  const counters = {};
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens',
    'cacheTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) counters[key] = usage[key];
  }
  return Object.keys(counters).length ? counters : null;
}
