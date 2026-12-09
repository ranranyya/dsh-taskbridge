// Plugin-owned configuration constants and defaults.
//
// dsh-delegate owns exactly one namespace and one document. Delegation is
// disabled on a fresh install; the operator controls it with one persisted
// switch in the authenticated DSH settings page.

/** Persisted document format version. Unknown versions are refused, never migrated silently. */
export const SCHEMA_VERSION = 1;

/** Settings document file name inside the plugin data directory. */
export const SETTINGS_FILE = 'settings.json';

/** Bounded job history file name inside the plugin data directory. */
export const HISTORY_FILE = 'jobs.json';

/** Provider wire protocols this stage actually supports. */
export const SUPPORTED_PROTOCOLS = Object.freeze(['openai-chat']);

/**
 * Workspace isolation modes.
 *
 * 2.0 defaults to `isolated` (isolated slot + post-review promotion) while
 * keeping `shared` as an explicit opt-in / restricted-ceiling mode. Legacy
 * persisted documents carrying `worktree` are tolerated on read via
 * {@link LEGACY_ISOLATION_MODES} and normalized to `'shared'` (with on-disk
 * D7 migration upgrading unrestricted installations to `'isolated'`).
 */
export const ISOLATION_MODES = Object.freeze(['isolated', 'shared']);

/** Isolation values accepted when reading persisted documents (including legacy `worktree`). */
export const LEGACY_ISOLATION_MODES = Object.freeze(['worktree', 'isolated', 'shared']);

/** Isolation mode stored when a document does not name one (2.0 default: `isolated`). */
export const DEFAULT_ISOLATION = 'isolated';

/** Default bounds for isolated placement snapshots and slot pools (Spec §6, §10.4). */
export const DEFAULT_ISOLATION_LIMITS = Object.freeze({
  maxSlotsPerRepo: 1,
  maxUntrackedFileBytes: 20 * 1024 * 1024,
  maxUntrackedTotalBytes: 200 * 1024 * 1024,
  reverifyOnSourceDrift: false,
});

/** Default `isolation` configuration block (Spec §10.4). */
export function defaultIsolationSettings() {
  return {
    slotRoot: null,
    maxSlotsPerRepo: DEFAULT_ISOLATION_LIMITS.maxSlotsPerRepo,
    carryPaths: [],
    setupCommand: null,
    maxUntrackedFileBytes: DEFAULT_ISOLATION_LIMITS.maxUntrackedFileBytes,
    maxUntrackedTotalBytes: DEFAULT_ISOLATION_LIMITS.maxUntrackedTotalBytes,
    reverifyOnSourceDrift: DEFAULT_ISOLATION_LIMITS.reverifyOnSourceDrift,
  };
}

export const WORKSPACE_WRITE_SANDBOX_MODE = 'workspace-write';
export const FULL_WORKER_SANDBOX_MODE = 'danger-full-access';
export const DEFAULT_WORKER_SANDBOX_MODE = FULL_WORKER_SANDBOX_MODE;
export const WORKER_SANDBOX_MODES = Object.freeze([
  WORKSPACE_WRITE_SANDBOX_MODE,
  FULL_WORKER_SANDBOX_MODE,
]);
export const DEFAULT_AUTO_APPROVE_FULL_ACCESS = true;

/**
 * The retired directory-level conversation mode, kept only as accepted input.
 *
 * A stored settings document may still say `conversation.mode: "reuse"` from an
 * earlier build that let an operator make every run in a directory continue the
 * previous one. That setting is GONE: a new submission always starts a new DSH
 * conversation, and a follow-up continues only the task thread named by
 * `continueFromTaskId`. The value is still tolerated on read so an existing
 * document keeps loading, and it is incapable of causing a reuse because no code
 * path consults it. {@link LEGACY_CONVERSATION_MODES} is the complete set of
 * values a document may still carry.
 */
export const LEGACY_CONVERSATION_MODE = 'reuse';

/** Every conversation-mode value a stored document may still carry. */
export const LEGACY_CONVERSATION_MODES = Object.freeze(['new', LEGACY_CONVERSATION_MODE]);

/**
 * Session/task-thread identity map file name inside the plugin data directory.
 *
 * Holds only `task id -> { source/execution path, DSH Workspace id, DSH Session id,
 * isolation, worktree ownership facts }`, so an explicit `continueFromTaskId`
 * follow-up can ask the harness to resume THAT task's conversation in the same
 * execution path it ran in. No transcript, prompt, output, credential or usage
 * figure is stored here: the native session log remains the single owner of
 * conversation content.
 */
export const SESSIONS_FILE = 'sessions.json';

/** Hard bounds. Exceeding any of these is a validation error, not a clamp. */
export const LIMITS = Object.freeze({
  providers: 32,
  manualModelsPerProvider: 128,
  presets: 32,
  /**
   * Bounds on the LEGACY `worker.timeoutSeconds`.
   *
   * The field is no longer offered in the settings page and no longer bounds a
   * normal run: an ordinary delegated task has no total execution deadline, only
   * the explicit per-job override documented in `validateJobOverrides`. The bounds
   * survive because a stored document (or an older client) may still carry the
   * value, and a legacy value must keep loading instead of failing the whole
   * document — see `validateWorkerSettings`.
   */
  timeoutSecondsMin: 30,
  timeoutSecondsMax: 2 * 60 * 60,
  maxParallelismMin: 1,
  maxParallelismMax: 8,
  // Monitoring. The two thresholds are bounded, and the second one must stay
  // strictly greater than the first: two identical thresholds would deliver a
  // self-check and an attention alert for the same instant, which is exactly the
  // noisy behaviour the whole feature exists to remove.
  //
  // `0` is a legal value for EITHER threshold and means "this reminder is off".
  // The minimum is therefore 0 rather than a duration, and the ordering rule is
  // only enforced when both thresholds are actually enabled.
  selfCheckSecondsMin: 0,
  selfCheckSecondsMax: 60 * 60,
  attentionSecondsMin: 0,
  attentionSecondsMax: 2 * 60 * 60,
  // Repeated-failure reminder. `0` disables it, so the minimum is a switch rather
  // than an error; the ceiling keeps a silly value from being indistinguishable from
  // "off" in practice. This is a COUNT, not a duration.
  repeatFailureThresholdMin: 0,
  repeatFailureThresholdMax: 20,
  promptChars: 200_000,
});

/**
 * Default progress-and-monitoring thresholds, in seconds.
 *
 * `selfCheckSeconds` measures elapsed time from run start for one read-only local
 * inspection (default 10 minutes; does not require a host to be waiting).
 *
 * `attentionSeconds` measures how long nothing new has been RETURNED to the commander
 * (default 40 minutes). Internal model/tool activity, heartbeats, permission/question
 * waits, and local self-checks do NOT reset this delivery clock; only a real stage
 * result or terminal delivery moves it. Neither threshold ever ends, cancels, or restarts
 * a run: a reminder is a progress checkpoint, never a verdict.
 */
export const MONITORING_DEFAULTS = Object.freeze({
  /** Elapsed seconds from run start after which one read-only local self-check runs (0 = off). */
  selfCheckSeconds: 10 * 60,
  /**
   * Seconds without returning a new result to the commander before the wait reports a
   * run progress check (0 = off).
   *
   * This is the ONE notification interval: it doubles as the point at which a host is
   * asked to confirm the goal, so there is no second duration to configure.
   */
  attentionSeconds: 40 * 60,
  /**
   * How many CONSECUTIVE identical tool failures are reported once, or `0` to disable.
   *
   * Independent of the two silence thresholds: a run can be busy and still be failing
   * the same way, which is the case this exists for.
   */
  repeatFailureThreshold: 3,
});

/**
 * The complete set of native reasoning-effort ids this build understands, in
 * canonical order (weakest first).
 *
 * These are *ids the wire protocol accepts*, not a claim that any model supports
 * them. Whether a given model can take one is declared per model in
 * `provider.models[].efforts`, and both validation and routing refuse anything a
 * model has not declared. `off` is a real id meaning "no reasoning", not an
 * absence of a value: a model must declare it explicitly.
 */
export const KNOWN_EFFORTS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** Canonical sort index for declared effort ids. */
export const EFFORT_ORDER = Object.freeze(new Map(KNOWN_EFFORTS.map((id, index) => [id, index])));

/**
 * Default for the operator's per-task Agent Teams choice: OFF.
 *
 * This is a TASK-level default, not DSH's global switch. It decides what a NEW
 * submission does when its dispatcher states no per-task choice of its own:
 * `false` writes that one run's Session to "teams off", `true` writes it to
 * "teams on". It is deliberately `false` on a fresh install and on upgrade, so
 * upgrading never silently turns agent collaboration on for every new task.
 *
 * It never touches DSH's global agent-teams setting and never overrides a
 * dispatcher's explicit per-task `agentTeams` value.
 */
export const DEFAULT_AGENT_TEAMS_FOR_NEW_TASKS = false;

/**
 * Default settings document. Delegation is off until the operator enables it.
 */
export function defaultSettings() {
  return {
    schemaVersion: SCHEMA_VERSION,
    delegationEnabled: false,
    providers: [],
    worker: {
      providerId: null,
      model: null,
      reasoningEffort: null,
      // LEGACY, kept so every reader of this document sees one shape. It is no
      // longer offered in the settings page and no longer bounds an ordinary run;
      // `resolveEffectiveConfig` publishes it as `executionTimeoutSeconds`.
      timeoutSeconds: 1800,
      maxParallelism: 1,
      isolation: DEFAULT_ISOLATION,
    },
    // Kept separate from the legacy in-memory connection/grant compatibility
    // layer. New installations use this one switch for MCP dispatch.
    // Operator preferences for TaskBridge worker execution and approvals.
    execution: {
      agentTeamsDefault: DEFAULT_AGENT_TEAMS_FOR_NEW_TASKS,
      autoApproveFullAccess: DEFAULT_AUTO_APPROVE_FULL_ACCESS,
      sandboxMode: DEFAULT_WORKER_SANDBOX_MODE,
    },
    // Silence thresholds for a running task. Absent in documents written before
    // this block existed; validation fills in the defaults, so schema version 1
    // stays readable both ways and an upgraded document needs no migration step.
    monitoring: {
      selfCheckSeconds: MONITORING_DEFAULTS.selfCheckSeconds,
      attentionSeconds: MONITORING_DEFAULTS.attentionSeconds,
    },
    projectOverrides: {},
    // Named, non-secret worker settings. Empty by default, and absent
    // in documents written before presets existed — validation fills it in, so
    // schema version 1 stays readable both ways.
    presets: [],
    // Deprecated and inert. A document that carries `conversation.mode: "reuse"`
    // from an earlier build still loads, but the value is never consulted: a new
    // submission starts a new DSH conversation and a follow-up continues the task
    // thread named by `continueFromTaskId`. It is written as `new` so an upgraded
    // document stops advertising a capability the plugin no longer has.
    conversation: {
      mode: LEGACY_CONVERSATION_MODES[0],
    },
    isolation: defaultIsolationSettings(),
  };
}
