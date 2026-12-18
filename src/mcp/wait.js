// The bounded wait loop behind `delegate_wait`.
//
// The shape of the problem: a host must be told when a delegated task needs it — a
// permission request, a finished run, a failure, a cancellation — and it must be
// told ONCE, compactly, instead of polling. A single HTTP request cannot stay open
// for an hour, so one `delegate_wait` call is composed of several BOUNDED
// observation requests, each answered by the harness before it times out.
//
// Three rules make that composition safe:
//
//   1. **Each internal request is bounded.** `waitMs` per request is below the
//      execution plane's own cap, so no request can be the thing that hangs.
//   2. **Only ACTIONABLE answers end the call.** The engine's `heartbeat` reason
//      means "nothing changed yet"; it is consumed here and never surfaced, because a
//      host that saw heartbeats would have a polling loop with extra steps.
//   3. **A deadline is not a result.** When the caller's own time is up the answer
//      says `wait-limit`, `actionable: false` and keeps the task identity, so the host
//      can immediately wait again on the SAME task. It never means "review it",
//      "resubmit it" or "it failed".
//
// Metrics are counted HERE and nowhere else: `observationRequests` is the number of
// internal HTTP observations, while `waitReturns` is 1 — the number of answers the
// host actually receives. That distinction is the whole point of the metric, so it
// is a value in the answer rather than something a reader must infer.
//
// A fourth rule was added after a real acceptance run, and it is subtle enough to
// state at the top: **an interrupted OBSERVATION is not an interrupted RUN.**
//
// The engine reports `interrupted` for two completely different situations — this
// observer's own request ended (the caller's signal aborted, the connection dropped,
// the engine released the waiter during teardown), or a task record that was already
// `interrupted` came back from a restart. The first says nothing about the task: its
// worker is still running and the host must keep waiting on the SAME task. The second
// is a real terminal fact. Treating them alike either told a host that a healthy run
// had ended, or made it re-issue observations against a task that can never progress
// again. So the answer is derived from the TASK, not from the reason label alone.

import {
  ACTIONABLE_REASONS,
  OBSERVE_WAIT_MS,
  WAIT_LIMIT_REASON,
  isPermissionDecidable,
  isQuestionAnswerable,
} from './server.js';
import { REPEATED_FAILURE_KIND } from '../jobs/diagnostics.js';
import { CHECKPOINTS } from '../jobs/activity.js';

/** Re-exported so a caller can assert the discriminator without importing the engine. */
export { REPEATED_FAILURE_KIND };

/**
 * Reasons on which the wait loop keeps waiting instead of answering.
 *
 * Stated as a set rather than "not in ACTIONABLE_REASONS" so an unknown reason
 * produced by a newer harness is treated as `attention` (a real, actionable
 * answer) instead of silently spinning or being reported as `wait-limit`.
 *
 * `interrupted` is here because the reason alone cannot tell an observer-local
 * interruption from a real terminal history — {@link resolveInterruption} decides
 * from the task record, and that decision is either "keep waiting on this task" or
 * an answer. A reason that arrives with NO task record joins this set only through
 * that resolver's "unknown" branch, which never asserts that the run ended.
 */
const CONTINUING_REASONS = new Set(['heartbeat', 'interrupted']);

/**
 * How long an EARLY heartbeat is spaced out, in ms.
 *
 * A normal heartbeat has already waited out its own `waitMs`; this interval only
 * applies when one arrives sooner than that (a fake engine, or an engine that
 * answers at once), and it exists so such a stream cannot become a request storm.
 * One second per observation is the floor: a one-hour wait against such an engine
 * issues at most 3,600 observations, and a realistic engine issues far fewer.
 */
const EARLY_HEARTBEAT_INTERVAL_MS = 1_000;

/**
 * The task fields a wait answer carries.
 *
 * A wait answer must let a host act, so it carries identity, state, phase, timing
 * and routing — and it must NOT carry the evidence a `delegate_result` answers
 * with: no diff, no execution text, no review prose. That is a size decision and,
 * more importantly, a decision about what a "ping" is allowed to hand to a model.
 */
const TASK_FIELDS = Object.freeze([
  'taskId',
  'state',
  'phase',
  'elapsedMs',
  'lastActivityAt',
  'currentTool',
  'idleForMs',
  'route',
  'createdAt',
  'startedAt',
  'endedAt',
  'conversation',
  'selfApproved',
  'hostAcceptance',
  'cancelledBy',
  // The Agent Teams decision and its outcome, so a wait answer alone says whether teams
  // are on for this run (`applied`/`enabled`) or why they are not (`reason`) without
  // reading the full result. Four booleans plus a bounded reason — no team content.
  'agentTeams',
  // Where that frozen decision came from (`request` / `continuation` / `settings-default`),
  // so a wait answer distinguishes "you asked for this" from "the operator's setting
  // decided it" without reading the full result.
  'agentTeamsOrigin',
  'team',
]);

/**
 * Reasons that are a TERMINAL state of the task, not a request for attention.
 * @type {ReadonlySet<string>}
 */
const TERMINAL_REASONS = new Set(['ready', 'failed', 'cancelled', 'interrupted']);

/**
 * Reasons that ask the host to DO something about the task.
 *
 * `question` is here for the same reason `permission` is: the worker is paused and only
 * the host can release it by answering. Leaving it out would report a question as a
 * non-actionable answer, which is exactly the confusion the acceptance run hit.
 *
 * `wait-limit` is deliberately absent: it says only that this call's own budget ran
 * out while nothing changed, so the correct next action is to wait again — not to
 * review, decide, resubmit or cancel. Reporting it as actionable would invite a host
 * to treat its own deadline as a business event, which is exactly the confusion this
 * field exists to remove. The flag is a description of the answer, not a guarantee
 * that a host will or will not surface it to its own model.
 * @type {ReadonlySet<string>}
 */
const ACTIONABLE_ANSWER_REASONS = new Set([
  'attention', 'permission', 'question', 'needs-verification', 'ready', 'failed', 'cancelled', 'interrupted',
]);

/**
 * Task states a live run can be in.
 *
 * `pending` and `running` mean the task has not settled: an `interrupted` observation
 * about them is an interruption of the OBSERVER only, and waiting must go on.
 */
const LIVE_TASK_STATES = new Set(['pending', 'running']);

/**
 * Reasons whose name IS a settled task state, used only when an observation carried no
 * task state at all. `ready`/`failed`/`cancelled` are finishes this tool can report
 * from the reason alone; `interrupted` is deliberately absent, because that label also
 * describes an interrupted OBSERVER and asserting an end from it is the defect this
 * file exists to prevent.
 */
const TERMINAL_STATE_REASONS = new Set(['ready', 'failed', 'cancelled']);

/**
 * Task states that are a FINISHED run, mapped to the reason a wait reports for them.
 *
 * `awaiting-host-review` is a completion, not a failure: it belongs to `ready`, and a
 * host that was told otherwise would never review the result. This map is what keeps an
 * `interrupted` observation carrying a settled state from being reported as an
 * unrecoverable interruption.
 */
const SETTLED_STATE_REASONS = Object.freeze({
  'awaiting-host-verification': 'needs-verification',
  'awaiting-host-review': 'ready',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
});

/**
 * Fields dropped from `compactTask` during an interactive pause (`permission` / `question`).
 * The host only needs the task identity and live pending request/question to decide and continue;
 * repeating static routing, monitoring history, and empty review persistence on every approval
 * turn wastes commander context tokens. All of them remain present on `attention`, terminal
 * returns, and `delegate_result`.
 */
const INTERACTIVE_PAUSE_DROP = new Set(['route', 'hostAcceptance']);

const TERMINAL_ACTIVITY_DROP = new Set([
  'kinds',
  'progressCheck',
  'selfCheck',
  'selfCheckSeconds',
  'attentionSeconds',
  'selfCheckDueAt',
  'repeatFailure',
]);

function compactTerminalActivity(activity) {
  const cleaned = stripEvidenceFields(activity);
  if (cleaned === null || typeof cleaned !== 'object' || Array.isArray(cleaned)) return cleaned;
  const out = {};
  for (const [key, value] of Object.entries(cleaned)) {
    if (TERMINAL_ACTIVITY_DROP.has(key)) continue;
    if (key === 'currentTool' && value === null) continue;
    if (key === 'waitingOn' && value === 'idle') continue;
    out[key] = value;
  }
  return out;
}

function hasMeaningfulSelfCheck(selfCheck) {
  if (selfCheck === null || typeof selfCheck !== 'object' || Array.isArray(selfCheck)) return false;
  return selfCheck.verdict != null || selfCheck.episode != null || selfCheck.checkedAt != null
    || Object.entries(selfCheck).some(([key, value]) => !['verdict', 'episode', 'checkedAt', 'sinceStartMs', 'noDeliveryForMs'].includes(key) && value != null);
}

/**
 * Compact one observation's task view into what a wait answer carries.
 *
 * Anything not named in {@link TASK_FIELDS} is dropped, which is what keeps a wait
 * answer small and keeps a diff from reaching a host through the one tool that is
 * supposed to be cheap.
 * @param {object | null | undefined} task - observation `task`.
 * @param {{ interactivePause?: boolean, terminal?: boolean }} [options] - `interactivePause`: omit bulky monitoring
 *   and static routing fields on live `permission` / `question` turns; `terminal`: trim live-monitoring-only fields
 *   once the task has settled.
 * @returns {object} the compact task.
 */
export function compactTask(task, options = {}) {
  if (task === null || typeof task !== 'object' || Array.isArray(task)) return {};
  const interactivePause = options?.interactivePause === true;
  const terminal = options?.terminal === true;
  const out = {};
  for (const key of TASK_FIELDS) {
    if (interactivePause && INTERACTIVE_PAUSE_DROP.has(key)) continue;
    if (task[key] !== undefined) out[key] = task[key];
  }
  if (terminal && out.route !== null && typeof out.route === 'object' && !Array.isArray(out.route) && 'monitoring' in out.route) {
    const { monitoring: _monitoring, ...routeRest } = out.route;
    out.route = routeRest;
  }
  if (task.error?.details?.providerFailure) {
    out.error = { code: task.error.code, details: { providerFailure: task.error.details.providerFailure } };
  }
  if (task.stopRequested === true) {
    out.stopRequested = true;
    out.nativeStopped = task.nativeStopped === true;
  }
  // A wait NEVER carries the review note body: the conclusion's state, time and length are
  // what a host needs to act, and the body is read on demand through `delegate_result`.
  // The object is kept (with `noteOmitted`) so an old client cannot read "no note" as
  // "not reviewed", and `reviewPersistence` states whether the conclusion is durable yet.
  // A recorded summary is reported the same way, only when one exists, so an old shape holds.
  const acceptance = out.hostAcceptance;
  if (acceptance !== null && typeof acceptance === 'object' && !Array.isArray(acceptance)) {
    const summaryChars = acceptance.completionSummaryChars
      ?? (typeof acceptance.completionSummary === 'string' ? Array.from(acceptance.completionSummary).length : 0);
    out.hostAcceptance = {
      accepted: acceptance.accepted === true,
      state: acceptance.state ?? null,
      acceptedAt: acceptance.acceptedAt ?? null,
      by: acceptance.by ?? null,
      // Counted from the body when it is here, so the real length is stated.
      noteChars: acceptance.noteChars ?? (typeof acceptance.note === 'string' ? Array.from(acceptance.note).length : 0),
      noteOmitted: true,
      ...(summaryChars > 0
        ? { completionSummaryChars: summaryChars, completionSummaryOmitted: true }
        : {}),
    };
  }
  if (!interactivePause) {
    if (task.reviewPersistence !== undefined) {
      const rp = task.reviewPersistence;
      out.reviewPersistence = (terminal && rp !== null && typeof rp === 'object' && !Array.isArray(rp)
        && rp.state === 'none' && !rp.accepted && !rp.durable && !rp.pending && !rp.error)
        ? { state: 'none', durable: false }
        : rp;
    }
    // Activity and self-check are small, bounded summaries the engine produced for
    // exactly this purpose; they are carried whole rather than re-projected here — EXCEPT
    // the fields a wait must never carry whatever depth they arrive at. An engine (or a
    // fixture) that nested a diff or execution prose inside `activity` would otherwise put
    // evidence on the one answer that is supposed to be cheap, so evidence keys are
    // dropped at any depth.
    if (task.activity !== undefined) {
      out.activity = terminal ? compactTerminalActivity(task.activity) : stripEvidenceFields(task.activity);
    }
    if (task.selfCheck !== undefined && (!terminal || hasMeaningfulSelfCheck(task.selfCheck))) {
      out.selfCheck = stripEvidenceFields(task.selfCheck);
    }
  }
  return out;
}

/** Field names that are evidence, never a wait fact. Dropped wherever they appear. */
const EVIDENCE_FIELDS = Object.freeze(['diff', 'patchText', 'execution', 'review']);

/**
 * Copy a value with every evidence field removed, at any depth.
 * @param {unknown} value - value to copy.
 * @param {number} [depth] - recursion guard.
 * @returns {unknown} the copy without evidence fields.
 */
export function stripEvidenceFields(value, depth = 0) {
  if (value === null || typeof value !== 'object' || depth > 6) return value;
  if (Array.isArray(value)) return value.map((entry) => stripEvidenceFields(entry, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (EVIDENCE_FIELDS.includes(key)) continue;
    out[key] = stripEvidenceFields(item, depth + 1);
  }
  return out;
}

/**
 * The task state a wait answer reports.
 *
 * The observation's own state is used when the engine published one. When it did not,
 * the state is taken from the REASON only where that reason is a task state by
 * definition (`failed`/`cancelled`); `ready` is a review outcome whose state is
 * `awaiting-host-review`, and inventing `state: "ready"` would publish a state the
 * engine never has. Everything else reports `null`: the wait's own outcomes
 * (`wait-limit`, `attention`, `permission`) describe a live or unreadable task, and
 * inventing "running" for an unreadable record would be a claim this tool cannot make.
 * @param {object} task - compact task.
 * @param {string} reason - reported reason.
 * @returns {string | null} task state.
 */
function resolvedTaskState(task, reason) {
  if (typeof task?.state === 'string' && task.state !== '') return task.state;
  if (SETTLED_STATE_REASONS[reason] !== undefined && reason !== 'ready' && reason !== 'interrupted') return reason;
  return null;
}

/**
 * The instructions a host reads in a wait answer.
 *
 * The `attention` wording is chosen by `facts.checkpoint` — a scheduled progress
 * check of a still-active run, the repeated-failure reminder, or the delivery
 * interval — because the correct response differs. Every branch keeps the same two
 * invariants: nothing was changed automatically, and the host keeps waiting on the
 * SAME task unless it has a concrete reason to act.
 *
 * The progress branch is worded in terms of what the product actually measures: nothing new
 * was RETURNED to the host. A local self-check read, internal model/tool activity, a heartbeat
 * and the check itself are not results, and the wording must not imply that they are.
 * @param {string} reason - the reported reason.
 * @param {{ resolved?: boolean, taskState?: string | null, kind?: string, checkpoint?: string | null,
 *   progress?: object | null }} [facts] - `resolved`: the reason was settled by
 *   {@link resolveInterruption} rather than read verbatim; `taskState`: the state the
 *   answer reports, for the `interrupted` wording; `checkpoint`: which `attention`
 *   reminder this is; `progress`: its bounded diagnostic.
 * @returns {string} one actionable sentence.
 */
function instructionFor(reason, facts = {}) {
  switch (reason) {
    case WAIT_LIMIT_REASON:
      return 'This call\'s own wait budget ran out and NOTHING changed about the task. It is not a result and '
        + 'no decision is needed. Call delegate_wait again with the same taskId (omit waitSeconds); do not '
        + 'review, resubmit, restart or cancel the task on account of this answer.';
    case 'permission':
      return 'A native tool call is paused. Review permission.requestSource, standingSandboxMode and the complete operation. '
        + 'Decide with delegate_permission_decide using permission.requestId and the fingerprint for allow-once, or reject. '
        + 'Use once for native Auto Review denials and unknown sources. Task-command reuse is limited to eligible workspace-write escalations.';
    case 'attention':
      if (facts.checkpoint === REPEATED_FAILURE_KIND || facts.failureKind === REPEATED_FAILURE_KIND) {
        return 'The worker has repeated the SAME tool operation and failed the same way several times in a row, '
          + 'while the task is still running. See `failure` (toolName, failureCode, consecutive). This is a '
          + 'question, not a verdict: decide deliberately whether to keep waiting, cancel, or follow up. Nothing '
          + 'was cancelled or changed automatically, and the run is still going.';
      }
      if (facts.checkpoint === CHECKPOINTS.progress) {
        // The run progress check: the host is asked to look, and the default answer is
        // to keep waiting on the SAME task. It is NOT reported because the task has run
        // for a long time — only because nothing new was DELIVERED back to the host for the
        // interval. A local self-check diagnostic, internal model or tool activity, heartbeats
        // and this check itself are not deliveries.
        const idle = Number.isFinite(facts.progress?.noDeliveryMinutes)
          ? `for about ${facts.progress.noDeliveryMinutes} minutes`
          : 'for the configured interval';
        return `Run progress check: nothing new has been returned ${idle} while the task is still `
          + 'running (see `progress`: `noDeliveryForMs` is how long nothing came back, `activity` is what DSH is '
          + 'doing right now, and `selfCheckVerdict` is the last local inspection). This is a checkpoint, NOT a '
          + 'failure and NOT a verdict on the run\'s total duration: a task that keeps delivering results '
          + 'never produces one, and reading the local self-check is not itself a result. Check whether the work so '
          + 'far still matches the goal, and then KEEP WAITING on the SAME taskId unless you find a concrete error or '
          + 'a real drift from the goal. Nothing was cancelled, restarted, resubmitted or re-queued, and this '
          + 'interval will not be reported again.';
      }
      return 'Nothing new has been returned to the host for the operator-configured delivery interval in DSH '
        + 'settings (40 minutes by default; internal worker activity does not reset this clock) while the task '
        + 'is still running. This is a progress check, not a verdict that the run is stuck: inspect the current '
        + 'activity and elapsed state, and keep waiting on the same taskId unless you find a concrete error or '
        + 'drift from the goal.';
    case 'needs-verification':
      return 'The candidate is waiting for its registered checks. Retry the same candidate when its environment is ready, '
        + 'or use the authorized host verification action in DSH Desktop when available. A stale candidate needs fresh review. '
        + 'Keep waiting on the same task or run and leave downstream work paused until verification passes.';
    case 'ready':
      return 'The run ended and is awaiting host review. Read delegate_result for the diff and evidence; '
        + 'completion is not host acceptance.';
    case 'failed':
      return 'The run failed. Read delegate_result for the bounded error; the task is not awaiting review.';
    case 'cancelled':
      return 'The task is cancelled. Nothing further will run for it.';
    case 'interrupted':
      if (facts.kind === INTERRUPTION_KINDS.unknown || facts.resolved !== true) {
        // The record could not be read as settled. The honest instruction keeps the task
        // identity and forbids asserting an end that was never observed.
        return 'The reported state could not be confirmed as settled. Do not assume the execution ended, and do '
          + 'not assume it is still running: check with delegate_result, or call delegate_wait again with the same '
          + 'taskId, before deciding anything.';
      }
      if (facts.kind === INTERRUPTION_KINDS.history) {
        return 'The task record is itself interrupted (for example by a process restart) and will not resume, so '
          + 'waiting for it cannot help. Read delegate_result for what is recorded, then decide whether a new task '
          + 'is needed; do not keep calling delegate_wait on this taskId.';
      }
      // A LIVE task whose observation was cut off. NOT an error and NOT a result.
      return 'The wait was interrupted while the task was still running; the execution was NOT stopped and this '
        + 'is not a result. Call delegate_wait again with the same taskId; do not review, resubmit, restart or '
        + 'cancel the task on account of this answer.';
    default:
      return 'The task reported a state this host should act on. Read delegate_result for detail.';
  }
}

/** How the wait loop treats one `interrupted` observation. */
export const INTERRUPTION_KINDS = Object.freeze({
  /** This observer's request ended; the task record is still live. Answer and wait again. */
  observation: 'observation',
  /** The task record is itself `interrupted` (a restart left it that way). Terminate. */
  history: 'history',
  /** No usable task state was reported; neither an end nor a live run may be asserted. */
  unknown: 'unknown',
});

/**
 * Decide what an `interrupted` observation actually says about the TASK.
 *
 * The engine emits `interrupted` both when an observer's own request ends and when a
 * persisted, already-`interrupted` record is read back after a restart. The TASK RECORD
 * is the evidence, and only one of its states is an unrecoverable interruption:
 *
 *   * `pending`/`running` with no `endedAt` → {@link INTERRUPTION_KINDS.observation}:
 *     the run is live and the observer's request ended;
 *   * `interrupted` → {@link INTERRUPTION_KINDS.history}: a restart history, which this
 *     build's engine never sets for a live run;
 *   * a KNOWN settled state (`awaiting-host-review`, `failed`, `cancelled`) →
 *     `history`, and {@link resolveInterruption} reports that REAL outcome so a completed
 *     run still reaches host review;
 *   * `pending`/`running` WITH an `endedAt`, and anything else — a missing state, or a
 *     state string this build does not know → {@link INTERRUPTION_KINDS.unknown}. A live
 *     state carrying an end time is a contradictory record: it is neither "running" nor a
 *     known finish, so no terminal claim is made and the host is told to check. An
 *     unknown state is NEVER assumed to be a restart history either.
 *
 * @param {object | null | undefined} task - the observation's compact task.
 * @returns {'observation' | 'history' | 'unknown'} what the interruption says.
 */
export function classifyInterruption(task) {
  const record = task !== null && typeof task === 'object' && !Array.isArray(task) ? task : null;
  const state = record === null ? null : record.state;
  if (typeof state !== 'string' || state === '') return INTERRUPTION_KINDS.unknown;
  const ended = record.endedAt !== null && record.endedAt !== undefined;
  // A live state with an end time contradicts itself: refuse to guess either way.
  if (LIVE_TASK_STATES.has(state)) return ended ? INTERRUPTION_KINDS.unknown : INTERRUPTION_KINDS.observation;
  // Only a state this build recognizes can be called a finish. A newer harness may have
  // states this build has never seen, and guessing "finished" for one of them is how a
  // running task would be silently abandoned.
  if (Object.hasOwn(SETTLED_STATE_REASONS, state)) return INTERRUPTION_KINDS.history;
  return INTERRUPTION_KINDS.unknown;
}

/**
 * The reason and terminal flag a wait answer reports for an `interrupted`
 * observation, after the task record has been read.
 *
 * This is a single point of return: it never loops. For a live task the answer is
 * `interrupted` and NOT terminal (the host waits again on the same task); for a restart
 * history it is `interrupted` and terminal; for a settled record the answer is the REAL
 * outcome (`ready`/`failed`/`cancelled`), so a completed run is never described as an
 * unrecoverable interruption and its review is never blocked.
 * @param {object | null | undefined} observation - the observation.
 * @returns {{ reason: string, terminal: boolean, state: string | null, kind: string }} resolved answer facts.
 */
export function resolveInterruption(observation) {
  const task = compactTask(observation?.task);
  const reported = typeof task.state === 'string' && task.state !== '' ? task.state : null;
  const kind = classifyInterruption(task);
  if (kind === INTERRUPTION_KINDS.unknown) {
    // Neither end nor "still running" is claimed; `state` stays whatever was reported
    // (usually null) and nothing is invented.
    return { reason: 'interrupted', terminal: false, state: reported, kind };
  }
  if (kind === INTERRUPTION_KINDS.history && reported !== null && SETTLED_STATE_REASONS[reported] !== undefined) {
    // The REAL outcome, not the interruption: `awaiting-host-review` is `ready`, so a
    // completed run still reaches host review. Its own review reason wins over the word
    // `interrupted`, which describes only the ended observation.
    const reason = SETTLED_STATE_REASONS[reported];
    return { reason, terminal: TERMINAL_REASONS.has(reason), state: reported, kind };
  }
  // `observation`: a live record whose observer ended. `unknown`: a missing state, an
  // unrecognized one, or a contradictory live-with-`endedAt` record — never claimed as
  // either a finish or a live run.
  return { reason: 'interrupted', terminal: false, state: reported, kind };
}

/**
 * Wait for one task to reach a state the host must act on.
 *
 * The deadline is measured from the FIRST observation, not from "the clock when
 * this function started", so an injected clock is the only thing that decides how
 * much time a wait takes. A loop driven by a fake clock therefore measures its own
 * elapsed time from the wait's real start, which is what a test asserts on.
 *
 * `waitMetrics` is the minimal accounting seam (a "continue waiting after a decision"
 * call must be able to say WHAT it waited for, HOW it returned and HOW MUCH it handed
 * back). It is an injected callback rather than a field on the answer, because the
 * count belongs to the CALL: when the loop throws, there is no answer to put it on. The
 * callback is invoked exactly once, on every exit path (answer, refusal, cancellation),
 * and receives only counts, durations and a reason label — never task content or a size
 * this loop could not know before the answer was bounded and redacted.
 *
 * `skipPermission` is the ONE hook the post-decision continuation needs, and it is
 * deliberately a predicate rather than a second loop: after `allow-once` the engine may
 * still report the settled request until the paused native call resumes, and answering
 * that back to the host would present the commander's own decision as a new question.
 * When the predicate says the observation describes the request already decided, the loop
 * keeps waiting — with the same observation bound, the same early-heartbeat floor and the
 * same deadline as any other turn — so there is exactly ONE wait loop in this program.
 *
 * `skipQuestion` is the same rollover for an ANSWERED question: the just-answered set can
 * still occupy the engine's slot for a moment. A DIFFERENT request id is never skipped, so
 * a genuinely new question returns at once.
 *
 * `ackFailureEventId` is the receiver's acknowledgment of ONE repeated-failure reminder
 * observed earlier (by its `eventId`). It rides the FIRST internal observation; the
 * engine's verdict (`failureAck`) is frozen at the first report and attached to every
 * answer and every thrown refusal of this call, so the host always learns whether its
 * acknowledgment landed. After a verdict exists the loop stops carrying the ack, so a
 * disposed monitor or a settled task cannot answer a stale ack and overwrite the fact.
 * @param {object} options - `callExecution`, `taskId`, `waitMs` (deadline), `signal`,
 *   `observeWaitMs` (per-request bound), `now`, `sleep`, optional `waitMetrics`
 *   (`(summary) => void`), optional `correlation` facts to echo back, optional
 *   `skipPermission` / `skipQuestion` (`(observation) => boolean`), optional
 *   `ackFailureEventId` (string).
 * @returns {Promise<object>} the compact wait answer (without `ok`).
 */
export async function waitForTask(options) {
  const callExecution = options.callExecution;
  const taskId = options.taskId;
  const deadlineMs = options.waitMs;
  const observeWaitMs = Math.min(options.observeWaitMs ?? OBSERVE_WAIT_MS, OBSERVE_WAIT_MS);
  const signal = options.signal;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms) => new Promise((resolvePromise) => { setTimeout(resolvePromise, ms); }));
  const waitMetrics = typeof options.waitMetrics === 'function' ? options.waitMetrics : null;
  const skipPermission = typeof options.skipPermission === 'function' ? options.skipPermission : null;
  const skipQuestion = typeof options.skipQuestion === 'function' ? options.skipQuestion : null;
  // The receiver's ack, bound to the exact reminder it observed. Carried only until
  // a verdict exists: the FIRST observation applies it, later observations of this
  // call carry no ack field, and only a transport retry that has never seen a
  // verdict still carries the same id.
  const ackFailureEventId = typeof options.ackFailureEventId === 'string' && options.ackFailureEventId !== ''
    ? options.ackFailureEventId
    : null;
  /**
   * The ack verdict this call has learned, or `undefined` while none was reported.
   *
   * Once a verdict EXISTS it is frozen: the loop stops carrying the ack on later
   * observations (so a disposed monitor or a settled task cannot answer a stale
   * ack with `unknown-event` and overwrite a confirmed fact), and the stored
   * verdict — confirmed, refused or uncertain, exactly as the engine stated it —
   * is attached to every answer and every thrown error.
   * @type {object | undefined}
   */
  let ackFailureResult;
  /** Whether the caller asked this call to acknowledge at all. */
  const ackRequested = ackFailureEventId !== null;

  const startedAt = now();

  /** The reason the LAST answer carried, for the accounting summary. */
  let returnedReason = null;
  /** Set when the loop ends without producing a task answer (a refusal, or a cancel). */
  let failureCode = null;

  /**
   * Report this wait's own accounting, exactly once, on every exit path.
   * @param {string | null} endedReason - reason of the last answer, or null when none was produced.
   * @returns {void}
   */
  const report = (endedReason) => {
    if (waitMetrics === null) return;
    const elapsedMs = Math.max(0, now() - startedAt);
    // One flat shape, whether or not there is a correlation: `recordWait` reads
    // `waitId`/`afterDecisionId`/`taskId`/`reason`/`durationMs` from here, so a plain wait
    // and a post-decision wait are counted by exactly the same rule.
    waitMetrics({
      waitId: typeof options.correlation?.waitId === 'string' ? options.correlation.waitId : null,
      afterDecisionId: typeof options.correlation?.afterDecisionId === 'string'
        ? options.correlation.afterDecisionId
        : null,
      taskId: typeof taskId === 'string' ? taskId : null,
      reason: endedReason,
      returnReason: endedReason,
      failureCode,
      durationMs: elapsedMs,
      observedMs,
      observationRequests,
      heartbeatsConsumed: heartbeats,
      interruptedObservations: interruptions,
      // Observations that described the request this call had already decided. Counted so
      // the rollover is auditable; they are consumed internally, never surfaced.
      settledRequestObservations: skipped,
      waitReturns: endedReason === null ? 0 : 1,
    });
  };
  let observationRequests = 0;
  let heartbeats = 0;
  let interruptions = 0;
  let skipped = 0;
  let observedMs = 0;
  let lastObservation = null;

  /** Throw the local cancellation, so the caller sees a refusal and not an answer. */
  const throwIfCancelled = () => {
    if (signal?.aborted !== true) return;
    const error = new Error('the wait was cancelled by the host');
    error.name = 'AbortError';
    error.code = 'MCP_REQUEST_CANCELLED';
    throw error;
  };

  /**
   * Account for one observation's own waited time.
   * @param {object | null | undefined} observation - observation answer.
   * @returns {void}
   */
  const countObserved = (observation) => {
    const waited = observation?.wait?.waitedMs;
    if (Number.isFinite(waited) && waited > 0) observedMs += waited;
  };

  /**
   * Emit one answer, measuring it exactly once, then report and return it.
   *
   * The measurement is of the ANSWER OBJECT (the data the host receives), serialized
   * once — the envelope a client prints has no bearing on how much data was handed
   * back, and counting it here keeps `returnedBytes` and the published `metrics` in
   * agreement. The engine's ack verdict (when this call carried an
   * `ackFailureEventId` and an observation reported one) is attached here so EVERY
   * answer shape — attention, wait-limit, ready, an interruption resolution —
   * carries the same fact the host must see.
   * @param {object} answerValue - the compact answer.
   * @returns {object} the same answer.
   */
  const finish = (answerValue) => {
    if (ackFailureResult !== undefined && answerValue !== null && typeof answerValue === 'object') {
      answerValue.failureAck = ackFailureResult;
    }
    returnedReason = typeof answerValue.reason === 'string' ? answerValue.reason : null;
    if (returnedReason === null) failureCode = answerValue.error?.code ?? 'MCP_CALL_FAILED';
    report(returnedReason);
    return answerValue;
  };

  try {
    for (;;) {
      throwIfCancelled();
      const remaining = deadlineMs - (now() - startedAt);
      if (remaining <= 0) return finish(answer(WAIT_LIMIT_REASON, lastObservation, { resolved: false }));
      // One bounded observation. It never overruns the caller's deadline, so the wait
      // cannot answer later than it said it would.
      const perRequest = Math.min(observeWaitMs, remaining);
      observationRequests += 1;
      let observation;
      try {
        // The ack rides only until a verdict exists. Once the engine has reported
        // one (confirmed, refused, or superseded), later observations in this call
        // carry NO ack field: re-acking a settled/disposed monitor would answer
        // `unknown-event` and overwrite an already-established fact with a worse
        // one. Only a TRANSPORT retry that has never seen a verdict still carries
        // the same id — that is the recovery path the redelivery exists for.
        observation = await callExecution('observe', {
          taskId,
          waitMs: perRequest,
          ...(options.progressAware === true ? { progressAware: true } : {}),
          ...(ackFailureEventId === null || ackFailureResult !== undefined
            ? {}
            : { ackFailureEventId }),
        }, { signal });
      } catch (error) {
        if (error?.code === 'MCP_REQUEST_CANCELLED') throw error;
        // A refusal is the harness's own answer and is returned as such: an unknown
        // task must read as "no such task", never as an invented completion or as a
        // retry loop against a task that does not exist here. The ack verdict (when
        // one exists) rides at the TOP LEVEL of this answer, exactly where the
        // server's waitAnswer reads it.
        return finish({
          ...failureAnswer(error),
          ...(ackFailureResult === undefined ? {} : { failureAck: ackFailureResult }),
          wait: metrics(0),
        });
      }
      lastObservation = observation;
      countObserved(observation);
      // The engine's ack verdict for THIS call's acknowledgment. The FIRST reported
      // verdict is frozen — later observations carry no ack field (see above), so a
      // disposed monitor or a settled task cannot answer a stale ack and overwrite
      // a confirmed fact with `unknown-event`. Kept verbatim, never rewritten. The
      // assignment is explicitly gated on `undefined` (not on "truthy"), so a later
      // observation that unexpectedly carried SOME ack block could still not replace
      // a verdict this call already holds.
      if (ackFailureResult === undefined && observation?.failureAck !== undefined && observation?.failureAck !== null) {
        ackFailureResult = observation.failureAck;
      }
      const reason = reasonOf(observation);
      // The post-decision rollover: the request this call already decided may still occupy
      // the engine's slot until the paused native call resumes. It is not a new question,
      // and it is never answered (or decided) again — the loop simply keeps waiting on the
      // SAME task, under the SAME deadline and the SAME observation bound. A DIFFERENT
      // requestId (or a changed fingerprint) is NOT skipped: it falls through and is
      // answered as a new request that needs its own decision.
      if (reason === 'permission' && skipPermission !== null && skipPermission(observation) === true) {
        skipped += 1;
        // The skip still costs time, so an engine that answers instantly with the settled
        // request cannot turn one call into a request storm (same floor as a heartbeat).
        const elapsed = now() - startedAt;
        const nextDueOffset = (observationRequests + skipped) * EARLY_HEARTBEAT_INTERVAL_MS;
        if (elapsed < nextDueOffset) {
          const pause = Math.min(nextDueOffset - elapsed, remaining);
          if (pause > 0) await sleep(pause);
        }
        continue;
      }
      // The same rollover for a question this call just answered. Only the request that
      // was actually answered is skipped; a new id falls through and is returned at once.
      if (reason === 'question' && skipQuestion !== null && skipQuestion(observation) === true) {
        skipped += 1;
        const elapsed = now() - startedAt;
        const nextDueOffset = (observationRequests + skipped) * EARLY_HEARTBEAT_INTERVAL_MS;
        if (elapsed < nextDueOffset) {
          const pause = Math.min(nextDueOffset - elapsed, remaining);
          if (pause > 0) await sleep(pause);
        }
        continue;
      }
      if (reason === 'interrupted') {
        // An interrupted OBSERVATION is not an interrupted RUN. This branch returns
        // IMMEDIATELY in every case — it never re-issues an observation in the same call.
        //
        // Re-issuing was the defect: when the observer itself is disposed (the engine was
        // torn down, the wait seam broke, the request's own signal aborted) every
        // re-issued observation came back `interrupted` at once, so one `delegate_wait`
        // call became an unbounded burst of HTTP requests. Returning lets the HOST decide
        // to wait again, which is one observation per call at worst.
        //
        // `resolveInterruption` reads the task record, so the answer is the real state:
        // a live task is reported as `interrupted` and NOT terminal, a restart history as
        // terminal, and a settled record as its real outcome (`ready`/`failed`/`cancelled`)
        // so a completed run still reaches review.
        interruptions += 1;
        const resolved = resolveInterruption(observation);
        return finish(answer(resolved.reason, observation, {
          resolved: true,
          resolvedState: resolved.state,
          terminal: resolved.terminal,
          kind: resolved.kind,
        }));
      }
      if (CONTINUING_REASONS.has(reason)) {
        heartbeats += 1;
        // A NORMAL heartbeat has already waited out its own `waitMs` inside the engine,
        // so nothing is slept here. This branch only fires for a heartbeat that came
        // back EARLY (a fake engine, or an engine that answers at once): a per-
        // observation floor keeps such a stream from becoming a request storm. The
        // pause is a slice of that floor, never the remaining deadline — sleeping the
        // remaining budget on the first early heartbeat would turn one observation into
        // the whole wait.
        const elapsed = now() - startedAt;
        // A duration, not an instant: `nextDueOffset` used to be an absolute clock value
        // and subtracting an elapsed duration from it produced a pause of
        // (startedAt + 1s), which swallowed the whole deadline on the first heartbeat.
        const nextDueOffset = observationRequests * EARLY_HEARTBEAT_INTERVAL_MS;
        if (elapsed < nextDueOffset) {
          const pause = Math.min(nextDueOffset - elapsed, remaining);
          if (pause > 0) await sleep(pause);
        }
        continue;
      }
      return finish(answer(reason, observation, { resolved: false }));
    }
  } catch (error) {
    // A cancellation ends THIS observation and nothing else. The accounting is still
    // reported, so the caller can tell a cancelled call (0 returns) from one that
    // answered — and the error is rethrown untouched, so the refusal path stays the
    // only thing that describes it.
    //
    // An ack verdict this call has already learned is attached to the rethrown error
    // as `failureAck`: a wait that errors or is cancelled after a successful (or
    // refused) acknowledgment still hands the host that fact, instead of leaving it
    // to guess whether the ack landed. It is carried exactly as the engine stated it
    // — never rewritten into a success.
    const recoveredAck = ackFailureResult
      ?? error?.failureAck
      ?? (error?.details && typeof error.details === 'object' ? error.details.failureAck : undefined);
    if (recoveredAck !== undefined && error !== null && typeof error === 'object') {
      error.failureAck = recoveredAck;
      if (error.details === undefined || error.details === null || typeof error.details !== 'object') {
        error.details = { failureAck: recoveredAck };
      } else if (error.details.failureAck === undefined) {
        error.details = { ...error.details, failureAck: recoveredAck };
      }
    }
    failureCode = typeof error?.code === 'string' ? error.code : 'MCP_CALL_FAILED';
    report(null);
    throw error;
  }

  /**
   * Build the host-facing answer for one observation.
   * @param {string} reason - reported reason.
   * @param {object | null} observation - the observation that produced it.
   * @param {{ resolved?: boolean, resolvedState?: string | null, terminal?: boolean }} [facts] -
   *   `resolved`: the reason was settled by {@link resolveInterruption} rather than read
   *   verbatim; `resolvedState`/`terminal` are that resolution's own facts.
   * @returns {object} compact answer.
   */
  function answer(reason, observation, facts = {}) {
    const isTerminal = facts.resolved === true ? facts.terminal === true : TERMINAL_REASONS.has(reason);
    const fullTask = compactTask(observation?.task, {
      interactivePause: reason === 'permission' || reason === 'question',
      terminal: isTerminal,
    });
    // A resolved interruption carries the state and terminal flag its resolution decided;
    // every other answer derives them from the reason and the published task.
    const state = facts.resolved === true
      ? (facts.resolvedState ?? null)
      : resolvedTaskState(fullTask, reason);
    // For a non-actionable `wait-limit`, keep only the minimal timing/identity fields in `task`
    // so repeated soft-timeout waits (e.g. 150 s host limits) do not bloat context with ~3 KB
    // of unchanged route/monitoring metadata every turn.
    const task = reason === WAIT_LIMIT_REASON
      ? compactWaitLimitTask(fullTask, taskId)
      : fullTask;
    // The repeated-failure diagnostic, when THAT is what the reminder was about. It is
    // what lets a host tell the run progress check from "kept failing the same call",
    // which need different decisions. Only the bounded fields the engine produced travel.
    const failure = reason === 'attention' && observation?.failure !== null
      && typeof observation?.failure === 'object'
      ? observation.failure
      : null;
    // WHICH `attention` reminder this is: the run progress check (`progress`) or the
    // repeated-failure reminder (`failure`). They need different responses, and a host
    // must not have to guess from prose. Derived from the engine's own claim when it
    // published one; otherwise from the `failure` block, so an older engine that predates
    // the field still classifies its reminders correctly.
    //
    // The classification is closed: an engine (or a fixture) that leaked a checkpoint
    // onto a reason that is not `attention` — a terminal outcome, a pending decision —
    // cannot make this answer claim one.
    const checkpoint = reason === 'attention'
      ? (typeof observation?.checkpoint === 'string' && CHECKPOINTS[observation.checkpoint] !== undefined
        ? observation.checkpoint
        : (failure !== null ? CHECKPOINTS.failure : CHECKPOINTS.progress))
      : null;
    const progress = checkpoint === CHECKPOINTS.progress && observation?.progress !== null
      && typeof observation?.progress === 'object'
      ? observation.progress
      : null;
    const out = {
      taskId: typeof task.taskId === 'string' ? task.taskId : taskId,
      state,
      phase: task.phase ?? null,
      reason,
      // `wait-limit` is NOT actionable: it reports this call's own deadline, not a
      // task fact, and the only correct response is to wait again on the same task.
      actionable: ACTIONABLE_ANSWER_REASONS.has(reason),
      // `terminal` is honest about the TASK: `wait-limit` and `attention` are
      // reasons to act, but the run is still going, which a host must not confuse
      // with a finished task. An interruption carries the flag its resolution decided.
      terminal: facts.resolved === true ? facts.terminal === true : TERMINAL_REASONS.has(reason),
      instruction: instructionFor(reason, {
        resolved: facts.resolved === true,
        taskState: state,
        kind: facts.kind,
        failureKind: failure?.kind ?? null,
        checkpoint,
        progress,
      }),
      task,
      metrics: metrics(1),
    };
    if (failure !== null) out.failure = failure;
    if (checkpoint !== null) out.checkpoint = checkpoint;
    // The bounded progress diagnostic (elapsed, interval, phase, open tool, silence)
    // — facts the engine already held, no output, diff or review prose.
    if (progress !== null) out.progress = progress;
    // The permission block is carried WHOLE — identity, fingerprint, completeness
    // flags and the redacted operation — because a host that had to read
    // `delegate_result` first would be doing two round trips to answer one question,
    // and a host that reconstructed the operation from a summary would be deciding
    // something the worker never asked for.
    //
    // The engine publishes this as the pending operation ITSELF (the contract:
    // "permission is the full existing redacted pending-operation object including
    // requestId/fingerprint/completeness/arguments"), so the operation is read from
    // the observation directly, with the task-view wrapper honoured for a harness
    // that nests it under `pending`.
    if (reason === 'permission') {
      Object.assign(out, projectPermissionGate(observation?.permission));
    }
    if (reason === 'question') {
      Object.assign(out, projectQuestionGate(observation?.question));
    }
    if (observation?.decisionRequired === true) {
      out.decisionRequired = true;
      if (typeof observation.decisionId === 'string') out.decisionId = observation.decisionId;
      if (Number.isInteger(observation.decisionRevision)) out.decisionRevision = observation.decisionRevision;
      if (typeof observation.answerable === 'boolean') out.answerable = observation.answerable;
      if (observation.decisionCorrupted === true) out.decisionCorrupted = true;
    }
    if (observation?.wait !== null && typeof observation?.wait === 'object') out.longPoll = observation.wait;
    return out;
  }

  /**
   * Build the metrics block of one return.
   *
   * `elapsedMs` is the time this call has spent following the task, which includes
   * the internal observations before the last one. It is separate from
   * `perRequestWaitMs` so a host can tell "the last observation waited 25 s" from "this
   * call has been following the task for twenty minutes". `waitedMs` is the sum the
   * engine itself reported for those observations.
   *
   * Deliberately ABSENT here: the size of the answer. A wait cannot measure its own
   * serialized text before that text exists, and a value the answer carries about itself
   * is self-referential. The MCP server measures the final bounded, redacted text with
   * `Buffer.byteLength` and records it in the process census, which is the only place a
   * byte count means "what the host was actually handed".
   * @param {number} waitReturns - how many answers the host has received (0 or 1).
   * @returns {object} metrics with no content and no credentials.
   */
  function metrics(waitReturns) {
    return {
      observationRequests,
      heartbeatsConsumed: heartbeats,
      // Observations that ended because THIS observer's request ended, not because the
      // task reached a state. Counted separately from heartbeats so the two are never
      // read as the same event.
      interruptedObservations: interruptions,
      // Observations that described a permission request this call had already decided.
      settledRequestObservations: skipped,
      waitReturns,
      elapsedMs: Math.max(0, now() - startedAt),
      waitedMs: observedMs,
      deadlineMs,
      perRequestWaitMs: observeWaitMs,
    };
  }
}

function projectPermissionGate(block) {
  const pendingOperation = block !== null && typeof block === 'object' && block.pending !== undefined
    ? block.pending
    : block;
  if (pendingOperation === null || typeof pendingOperation !== 'object') return {};
  return {
    permission: pendingOperation,
    permissionDecidable: isPermissionDecidable(pendingOperation),
  };
}

function projectQuestionGate(block) {
  const pendingQuestion = block !== null && typeof block === 'object' && block.questions === undefined
    && block.pending !== undefined
    ? block.pending
    : block;
  if (pendingQuestion === null || typeof pendingQuestion !== 'object') return {};
  return {
    question: pendingQuestion,
    questionAnswerable: isQuestionAnswerable(pendingQuestion),
    ...(typeof pendingQuestion.decisionId === 'string' ? { decisionId: pendingQuestion.decisionId } : {}),
    ...(Number.isInteger(pendingQuestion.decisionRevision) ? { decisionRevision: pendingQuestion.decisionRevision } : {}),
    ...(Number.isFinite(pendingQuestion.liveDeadlineAt) ? { liveDeadlineAt: pendingQuestion.liveDeadlineAt } : {}),
    grantsAccess: false,
  };
}

function projectRunObservation(result, runId, failureAck) {
  const reason = typeof result?.reason === 'string' ? result.reason : 'attention';
  const interactivePause = reason === 'permission' || reason === 'question';
  const out = {
    ok: true,
    runId: typeof result?.runId === 'string' ? result.runId : runId,
    reason,
    ...(result?.taskId !== undefined ? { taskId: result.taskId } : {}),
    ...(typeof result?.actionable === 'boolean' ? { actionable: result.actionable } : { actionable: reason !== 'wait-limit' && reason !== 'interrupted' && reason !== 'heartbeat' }),
    ...(typeof result?.terminal === 'boolean' ? { terminal: result.terminal } : { terminal: reason === 'ready' || reason === 'blocked' }),
    ...(result?.stage !== undefined ? { stage: result.stage } : {}),
    ...(result?.stageCount !== undefined ? { stageCount: result.stageCount } : {}),
    ...(result?.policyVersion !== undefined ? { policyVersion: result.policyVersion } : {}),
    ...(result?.reviewPolicy !== undefined ? { reviewPolicy: result.reviewPolicy } : {}),
    ...(result?.candidate !== undefined ? { candidate: result.candidate } : {}),
    ...(result?.pauseId !== undefined ? { pauseId: result.pauseId } : {}),
    ...(result?.block !== undefined ? { block: result.block } : {}),
    ...(result?.prereview !== undefined ? { prereview: result.prereview } : {}),
    ...(result?.findings !== undefined ? { findings: result.findings } : {}),
    ...(result?.suggestions !== undefined ? { suggestions: result.suggestions } : {}),
    ...(result?.finalPrereview !== undefined ? { finalPrereview: result.finalPrereview } : {}),
    ...(result?.finalFlashReview !== undefined ? { finalFlashReview: result.finalFlashReview } : {}),
    ...(result?.failure !== undefined && result.failure !== null ? { failure: result.failure } : {}),
    ...(result?.checkpoint !== undefined && result.checkpoint !== null ? { checkpoint: result.checkpoint } : {}),
    ...(result?.progress !== undefined && result.progress !== null ? { progress: result.progress } : {}),
  };
  if (result?.task !== undefined && result.task !== null && typeof result.task === 'object') {
    out.task = compactTask(result.task, { interactivePause, terminal: out.terminal === true });
  }
  if (reason === 'permission') {
    Object.assign(out, projectPermissionGate(result?.permission));
  }
  if (reason === 'question') {
    Object.assign(out, projectQuestionGate(result?.question));
  }
  if (failureAck !== undefined) {
    out.failureAck = failureAck;
  }
  return out;
}

export async function waitForRun({
  callExecution,
  runId,
  waitMs,
  observeWaitMs = OBSERVE_WAIT_MS,
  signal,
  ackFailureEventId,
  now = Date.now,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
}) {
  const deadline = now() + waitMs;
  let pendingAck = typeof ackFailureEventId === 'string' && ackFailureEventId.trim() !== ''
    ? ackFailureEventId.trim()
    : null;
  let ackFailureResult = undefined;
  let lastTaskId = null;

  try {
    while (!signal?.aborted && now() < deadline) {
      const started = now();
      const result = await callExecution('observeRun', {
        runId,
        waitMs: Math.max(1, Math.min(observeWaitMs, deadline - now())),
        ...(pendingAck !== null && ackFailureResult === undefined ? { ackFailureEventId: pendingAck } : {}),
      }, { signal });
      if (typeof result?.taskId === 'string' && result.taskId !== '') lastTaskId = result.taskId;
      if (ackFailureResult === undefined && result?.failureAck !== undefined && result?.failureAck !== null) {
        ackFailureResult = result.failureAck;
        pendingAck = null;
      }
      if (result.reason !== 'heartbeat') {
        return projectRunObservation(result, runId, ackFailureResult);
      }
      const cooldown = Math.min(deadline - now(), EARLY_HEARTBEAT_INTERVAL_MS - (now() - started));
      if (cooldown > 0 && !signal?.aborted) await sleep(cooldown);
    }
    return {
      ok: true,
      runId,
      ...(lastTaskId === null ? {} : { taskId: lastTaskId }),
      reason: signal?.aborted ? 'interrupted' : 'wait-limit',
      actionable: false,
      terminal: false,
      ...(ackFailureResult === undefined ? {} : { failureAck: ackFailureResult }),
    };
  } catch (error) {
    const recoveredAck = ackFailureResult
      ?? error?.failureAck
      ?? (error?.details && typeof error.details === 'object' ? error.details.failureAck : undefined);
    if (recoveredAck !== undefined && error !== null && typeof error === 'object') {
      error.failureAck = recoveredAck;
      if (error.details === undefined || error.details === null || typeof error.details !== 'object') {
        error.details = { failureAck: recoveredAck };
      } else if (error.details.failureAck === undefined) {
        error.details = { ...error.details, failureAck: recoveredAck };
      }
    }
    throw error;
  }
}

/**
 * The reason an observation reported.
 * @param {object} observation - observation answer.
 * @returns {string} reason, defaulting to `attention` for an unknown one.
 */
export function reasonOf(observation) {
  const reason = observation?.reason;
  if (typeof reason === 'string' && reason !== '') {
    if (CONTINUING_REASONS.has(reason)) return reason;
    if (ACTIONABLE_REASONS.includes(reason)) return reason;
    // An unrecognized reason is a state this host should look at, not a reason to
    // keep waiting: reporting it as `wait-limit` would hide it behind a retry.
    return 'attention';
  }
  return 'attention';
}

/**
 * Turn a thrown refusal into a compact, non-answer result.
 *
 * This is deliberately NOT shaped like a wait answer: `reason` is `null` and the
 * error is named, so a host cannot mistake "the harness could not be asked" for
 * "the task is in this state".
 * @param {unknown} error - thrown value.
 * @returns {object} refusal-shaped result.
 */
function failureAnswer(error) {
  const rawDetails = error?.details;
  const details = rawDetails !== null && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
    && Object.keys(rawDetails).length > 0
    ? rawDetails
    : undefined;
  return {
    taskId: null,
    reason: null,
    error: {
      code: typeof error?.code === 'string' ? error.code : 'MCP_CALL_FAILED',
      message: typeof error?.message === 'string' ? error.message : 'the wait could not be completed',
      ...(details === undefined ? {} : { details }),
    },
  };
}

/**
 * Minimal task projection for a non-actionable `wait-limit` return.
 * Keeps identity, state, phase, and timing while dropping unchanged routing/monitoring blocks.
 * @param {object} task - compacted task view.
 * @param {string} fallbackTaskId - task id requested by the wait.
 * @returns {object} minimal wait-limit task summary.
 */
function compactWaitLimitTask(task, fallbackTaskId) {
  const out = {
    taskId: typeof task?.taskId === 'string' ? task.taskId : fallbackTaskId,
    state: task?.state ?? null,
    phase: task?.phase ?? null,
  };
  if (typeof task?.elapsedMs === 'number' && Number.isFinite(task.elapsedMs)) out.elapsedMs = task.elapsedMs;
  if (typeof task?.idleForMs === 'number' && Number.isFinite(task.idleForMs)) out.idleForMs = task.idleForMs;
  return out;
}

/**
 * Re-exported so callers can assert the closed vocabulary without importing the server.
 */
export { ACTIONABLE_REASONS, WAIT_LIMIT_REASON };
