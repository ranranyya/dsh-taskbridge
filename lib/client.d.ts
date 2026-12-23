// Type declarations for the dsh-delegate browser half (`lib/client.js`).
//
// `lib/client.js` is not an ordinary ES module: it is a *registration* for the DSH
// client's module table, produced by `scripts/build-client.mjs` from
// `src/client/index.jsx`:
//
//     window.__ModuleLoader__.load({ id: "dsh-taskbridge", factory: (require) => … })
//
// The factory returns `module.exports`, whose shape is declared here as
// {@link DelegateClientModule}. The bundle declares `dsh.client.platform: "web"`,
// which is the only platform `dsh-client-modules` in 0.2.x selects; Desktop and
// Web both run that client module system, so the same declaration serves both.
// Its module requests are limited to the platform table (`react`,
// `react/jsx-runtime`) — that is why no `dsh.client.external` entry is needed.
// Ordering against the Plugins manager comes from `dsh.client.inject`, whose row
// for this package must name `@deepseek-ai/dsh-client-ui-plugin-manager`.
//
// This file documents the contract for editors and type-aware tests; nothing
// imports it at runtime.

/**
 * The slot this page occupies: the Plugins manager's per-bundle configuration
 * slot (`kind: 'keyed'`, `scope: 'root'`), rendered only with `view: 'page'` on
 * the bundle's own details page.
 */
export declare const PLUGIN_CONFIG_SLOT: 'plugins.bundle.config';

/**
 * Key of the registration: exactly the bundle's npm package name. The manager
 * looks the entry up by `pkg.name`; any other key never renders.
 */
export declare const PLUGIN_BUNDLE_KEY: 'dsh-taskbridge';

/** Required client services: slot registration only. */
export declare const inject: readonly ['slots'];

// ---------------------------------------------------------------------------
// Host session navigation helpers (used by 「任务记录」 tab)
// ---------------------------------------------------------------------------

/**
 * The host's `uiWorkspace` service, or `null`. A host without it is the documented
 * degradation: the panel lists records and offers no navigation.
 */
export declare function resolveUiWorkspace(ctx: unknown): { openSession: (sessionId: string) => unknown } | null;

/**
 * The host's `workspaces` service, or `null`. Its `list` is the subscribable source
 * (`{ getSnapshot, subscribe }`) used to verify a recorded session id.
 */
export declare function resolveWorkspaces(ctx: unknown): unknown;

/** Resolve a service passed either as a value or as a lazy getter (or `null`). */
export declare function resolveService(value: unknown): object | null;

/**
 * Where a recorded session id sits among the host's Workspaces:
 * `pending` (snapshot not ready), `present` (listed and not archived),
 * `archived` (in the host's `archivedSessionIds`), `missing` (a ready snapshot does
 * not list it), or `unknown` (no service at all).
 */
export type DelegateSessionPlacementState = 'unknown' | 'pending' | 'present' | 'archived' | 'missing';

/** The host's Workspaces snapshot, or `null` when it cannot be read synchronously. */
export declare function workspacesSnapshot(workspaces: unknown): {
  phase?: string;
  items?: Array<{ workspaceId?: string; sessionIds?: string[] }>;
  archivedSessionIds?: string[];
} | null;

/** Every session id a snapshot knows, mapped to its workspace id. */
export declare function knownSessionIds(snapshot: unknown): Map<string, string>;

/** Read one recorded session's placement from the host's `workspaces.list` snapshot. */
export declare function sessionPlacement(
  sessionId: string | null,
  workspaces: unknown,
): { state: DelegateSessionPlacementState; label: string | null; workspaceId: string | null };

/** The session id a `/tasks` row actually recorded, or `null`. */
export declare function taskSessionId(task: unknown): string | null;

/** Short, stable display form of a session id. */
export declare function shortSessionId(sessionId: string | null): string;

/**
 * Open one recorded session through the host's own `uiWorkspace.openSession`.
 *
 * Verification comes first and `openSession` is called at most ONCE.
 */
export declare function locateSession(
  uiWorkspace: unknown,
  sessionId: string | null,
  workspaces?: unknown,
): Promise<{ ok: boolean; message: string }>;

// ---------------------------------------------------------------------------
// Per-session sidebar row marker
// ---------------------------------------------------------------------------

/**
 * The host's published CHILD slot of its workspace browser: a list rendered INSIDE every native
 * session row. This is the only thing this plugin registers in the sidebar's workspace area; the
 * parent slot stays the host's, so native rows, names, order, search and menus are untouched.
 */
export declare const SESSION_ROW_ACTION_SLOT: 'sidebar.workspaces.session.row.action';

/** The id of this plugin's row-action registration, namespaced against other plugins. */
export declare const SESSION_ROW_ACTION_ID: string;

/** Its order: after the host's own row actions (the host uses 100 and 200). */
export declare const SESSION_ROW_ACTION_ORDER: number;

/** One identity row as `GET /api/dsh-delegate/session-map` publishes it. */
export interface DelegateSessionIdentity {
  taskId: string;
  sessionId: string;
  workspaceId: string;
  sourcePath: string;
  executionPath: string;
  isolation: string | null;
  updatedAt: number;
}

/** Read the identity map from the operator plane; a refusal answers an empty list. */
export declare function loadSessionMap(api: { getSessionMap: () => Promise<unknown> }): Promise<object[]>;

/** Resolve one optional host service through `ctx.get`, or `null`. */
export declare function hostService(ctx: unknown, name: string): object | null;

/** Session id → what proves it is a TaskBridge dispatch (identity row or record, plus its title). */
export declare function dispatchProof(identities: unknown, tasks: unknown): {
  bySession: Map<string, Partial<DelegateSessionIdentity> & { sessionId: string; title?: string; fromRecord?: true }>;
  ready: boolean;
};

/**
 * Register the per-session marker into the host's published child slot
 * ({@link SESSION_ROW_ACTION_SLOT}). The parent slot is never registered: the native workspace
 * rows, names, order, search, menus and actions stay exactly as the host renders them.
 */
export declare function registerSessionRowMarker(
  ctx: unknown,
  options?: { store?: unknown; api?: unknown; sessionMap?: () => Promise<unknown> },
): () => void;

/** The marker rendered inside one native session row (`sessionId` comes from the host). */
export declare function DispatchedSessionMarker(props: Record<string, unknown>): unknown;

/** Options accepted by {@link registerBundleConfiguration}. */
export interface DelegateBundleConfigOptions {
  /** Page store; the component subscribes to it itself. */
  store: unknown;
}

/**
 * Register the bundle configuration page on a client context.
 * @param ctx - client context exposing `slots`.
 * @param options - the page store.
 * @returns the slot disposer.
 */
export declare function registerBundleConfiguration(
  ctx: unknown,
  options: DelegateBundleConfigOptions,
): () => void;

/**
 * Client plugin apply hook: injects the scoped stylesheet and registers one
 * `plugins.bundle.config` entry, and nothing else. It never registers a
 * `settings.section`, and it never dispatches a task.
 * @param ctx - client Cordis context.
 */
export declare function apply(ctx: unknown): void;

/**
 * React component that renders the whole configuration page. It receives the
 * registration's `inject` face (`{ store }`) plus the slot owner props
 * (`{ view: 'page', form? }`), and deliberately ignores `form`.
 */
export declare function DelegateConfigPage(props: Record<string, unknown>): unknown;

/** Re-exported client helpers that the page and the tests both use. */
export declare const documentFromDraft: (...args: unknown[]) => unknown;
export declare const describeError: (...args: unknown[]) => string;

/**
 * Actions the Codex panel may send. `status` is absent on purpose: the page reads
 * that state through a `GET`, so only a real change is ever a `POST`.
 */
export declare const CODEX_ACTIONS: readonly ['install', 'repair', 'remove'];

/** The user-plane paths the integration panels use (`GET` diagnoses, `POST` acts). */
export declare const ROUTES: Readonly<Record<string, string>> & {
  codex: '/api/dsh-delegate/codex';
  antigravity: '/api/dsh-delegate/antigravity';
};

/**
 * One target's presentation state: Codex skill file (`SKILL.md`), MCP entry or DSH switch.
 *
 * The three are reported separately because they are independent: an installed
 * skill does not imply a configured MCP entry, and neither implies that the DSH
 * local-call switch is on.
 */
export interface DelegateCodexTargetView {
  key: 'agent' | 'mcp' | 'switch';
  label: string;
  state: string;
  tone: 'on' | 'off' | 'warn';
  detail: string;
  path?: string;
  paths?: string[];
}

/** Map a served Codex status document onto one target's presentation state. */
export declare function codexTargetView(
  codex: unknown,
  switchState: unknown,
  target: 'agent' | 'mcp' | 'switch',
): DelegateCodexTargetView;

/** Chinese one-line summary of an action outcome (`changed` / `refused`). */
export declare function describeCodexOutcome(outcome: unknown): string;

/** Actions the Antigravity panel may send (`status` is always `GET`). */
export declare const ANTIGRAVITY_ACTIONS: readonly ['install', 'repair', 'remove'];

/** One Antigravity target's presentation state: plugin bundle, MCP config or DSH switch. */
export interface DelegateAntigravityTargetView {
  key: 'plugin' | 'mcp' | 'switch';
  label: string;
  state: string;
  tone: 'on' | 'off' | 'warn';
  detail: string;
  path?: string;
  paths?: string[];
}

/** Map a served Antigravity status document onto one target's presentation state. */
export declare function antigravityTargetView(
  antigravity: unknown,
  switchState: unknown,
  target: 'plugin' | 'mcp' | 'switch',
): DelegateAntigravityTargetView;

/** Chinese one-line summary of an Antigravity action outcome (`changed` / `refused`). */
export declare function describeAntigravityOutcome(outcome: unknown): string;

/**
 * One execution chain as the cleanup surface sees it.
 *
 * `selectable` is the host's own verdict plus the exact-rounds check made in the page;
 * `blockers` carries the host's stable codes and is what a disabled checkbox explains.
 */
export interface DelegateCleanupCandidate {
  chainId: string;
  taskIds: string[];
  roundCount: number;
  title: string;
  planNodeId: string | null;
  parentNodeId: string | null;
  nodeId: string | null;
  nodeKind: string;
  /**
   * The host's status for the chain (`accepted`, `failed`, `cancelled`, …), or `null`
   * when the projection stated none. It is what the preset shortcuts read; the page
   * never derives it from a title or a time.
   */
  nodeStatus?: string | null;
  /**
   * The chain's isolation (`worktree` or `shared`), when the projection stated one.
   * It is descriptive only: the browser half never decides what may be deleted from it.
   */
  isolation?: string | null;
  selectable: boolean;
  blockers: string[];
  reason: string | null;
}

/** One chain of a cleanup request: its identity and its exact rounds. */
export interface DelegateCleanupChain {
  chainId: string;
  taskIds: string[];
}

/** What the confirmation shows before anything is sent. */
export interface DelegateCleanupSummary {
  chains: number;
  rounds: number;
  empty: boolean;
  executable: boolean;
  problems: string[];
}

/** Once one request may name. Mirrors `MAX_CLEANUP_CHAINS` on the host. */
export declare const MAX_CLEANUP_CHAINS: number;

/** Chinese label for one cleanup blocker code. */
export declare function cleanupBlockerLabel(code: string): string;

/** Extract cleanup projection metadata from a served tasks payload. */
export declare function cleanupProjection(view: unknown): Record<string, unknown>;

/** Every execution chain of a rendered tree, in pre-order, with its eligibility. */
export declare function cleanupCandidates(view: unknown): DelegateCleanupCandidate[];

/** Chain id -> the rounds that were selected; anything stale is disabled. */
export declare function withSelectionState(
  candidate: DelegateCleanupCandidate,
  selectedTaskIds: string[],
): DelegateCleanupCandidate;

/** Drop selections that no longer name a selectable chain of the current tree. */
export declare function pruneCleanupSelection(
  selection: Record<string, string[]>,
  candidates: DelegateCleanupCandidate[],
): { selection: Record<string, string[]>; dropped: string[] };

/** Toggle one chain in a selection (a new object; the input is not mutated). */
export declare function toggleCleanupSelection(
  selection: Record<string, string[]>,
  candidate: DelegateCleanupCandidate,
): Record<string, string[]>;

/** Chain/round counts and any problem that blocks the confirmation. */
export declare function cleanupSelectionSummary(
  selection: Record<string, string[]>,
  candidates: DelegateCleanupCandidate[],
): DelegateCleanupSummary;

/** Project a selection onto the exact request body the host accepts (record-only cleanup). */
export declare function cleanupRequest(
  selection: Record<string, string[]>,
  candidates: DelegateCleanupCandidate[],
): { body: DelegateCleanupRequest; problems: string[] };

/** The request body of `POST /api/dsh-delegate/tasks/cleanup` (TaskBridge records only). */
export interface DelegateCleanupRequest {
  chains: DelegateCleanupChain[];
}

/** Which status group one preset shortcut selects. */
export declare const CLEANUP_PRESETS: readonly ['all', 'accepted', 'failed-cancelled'];

/**
 * Batch-select the selectable chains matching a preset, optionally restricted to the
 * chain ids currently visible under the page's own filters.
 * @param candidates - current candidates.
 * @param preset - `all`, `accepted` (chains the host accepted) or `failed-cancelled`.
 * @param visibleChainIds - optional set/array of chain ids the filter leaves visible.
 * @returns the selection map, bounded to `MAX_CLEANUP_CHAINS`.
 */
export declare function selectCleanupCandidatesByPreset(
  candidates: DelegateCleanupCandidate[],
  preset?: 'all' | 'accepted' | 'failed-cancelled',
  visibleChainIds?: Set<string> | string[] | null,
): Record<string, string[]>;

/**
 * The confirmation sentence drawn above the confirm button, before anything is sent.
 * @param summary - the selection's chain/round counts.
 */
export declare function cleanupConfirmText(
  summary: { chains: number; rounds: number },
): string;

/** Stable fingerprint of a selection, for change detection across refreshes. */
export declare function cleanupSelectionKey(
  candidates: DelegateCleanupCandidate[],
  selection: Record<string, string[]>,
): string;

/** The removed ids and counts of a completed cleanup. */
export declare function cleanupOutcome(outcome: unknown): {
  chains: number;
  rounds: number;
  deletedTaskIds: string[];
};

/** Plain-Chinese description of one completed cleanup. */
export declare function describeCleanupOutcome(outcome: unknown): string;

/** The irreversible-action warning shown beside the confirm button. */
export declare function cleanupWarningText(): string;

/** Shape the registration factory returns as `module.exports`. */
export interface DelegateClientModule {
  PLUGIN_CONFIG_SLOT: typeof PLUGIN_CONFIG_SLOT;
  PLUGIN_BUNDLE_KEY: typeof PLUGIN_BUNDLE_KEY;
  inject: typeof inject;
  registerBundleConfiguration: typeof registerBundleConfiguration;
  apply: typeof apply;
  DelegateConfigPage: typeof DelegateConfigPage;
  documentFromDraft: typeof documentFromDraft;
  describeError: typeof describeError;
  ROUTES: typeof ROUTES;
  CODEX_ACTIONS: typeof CODEX_ACTIONS;
  codexTargetView: typeof codexTargetView;
  describeCodexOutcome: typeof describeCodexOutcome;
  ANTIGRAVITY_ACTIONS: typeof ANTIGRAVITY_ACTIONS;
  antigravityTargetView: typeof antigravityTargetView;
  describeAntigravityOutcome: typeof describeAntigravityOutcome;
  /** Task-record cleanup: the chain projection, selection and confirmation text. */
  MAX_CLEANUP_CHAINS: typeof MAX_CLEANUP_CHAINS;
  cleanupBlockerLabel: typeof cleanupBlockerLabel;
  cleanupProjection: typeof cleanupProjection;
  cleanupCandidates: typeof cleanupCandidates;
  withSelectionState: typeof withSelectionState;
  pruneCleanupSelection: typeof pruneCleanupSelection;
  toggleCleanupSelection: typeof toggleCleanupSelection;
  cleanupSelectionSummary: typeof cleanupSelectionSummary;
  cleanupRequest: typeof cleanupRequest;
  cleanupSelectionKey: typeof cleanupSelectionKey;
  cleanupOutcome: typeof cleanupOutcome;
  describeCleanupOutcome: typeof describeCleanupOutcome;
  cleanupWarningText: typeof cleanupWarningText;
  /** Record-only cleanup preset shortcuts and confirmation text. */
  selectCleanupCandidatesByPreset: typeof selectCleanupCandidatesByPreset;
  cleanupConfirmText: typeof cleanupConfirmText;
  /** Host session navigation helpers used by 「任务记录」 tab. */
  resolveUiWorkspace: typeof resolveUiWorkspace;
  resolveWorkspaces: typeof resolveWorkspaces;
  resolveService: typeof resolveService;
  workspacesSnapshot: typeof workspacesSnapshot;
  knownSessionIds: typeof knownSessionIds;
  sessionPlacement: typeof sessionPlacement;
  shortSessionId: typeof shortSessionId;
  taskSessionId: typeof taskSessionId;
  locateSession: typeof locateSession;
  /** Per-row dispatched-session marker registered into the host's published child slot. */
  SESSION_ROW_ACTION_SLOT: typeof SESSION_ROW_ACTION_SLOT;
  SESSION_ROW_ACTION_ID: typeof SESSION_ROW_ACTION_ID;
  SESSION_ROW_ACTION_ORDER: typeof SESSION_ROW_ACTION_ORDER;
  registerSessionRowMarker: typeof registerSessionRowMarker;
  DispatchedSessionMarker: typeof DispatchedSessionMarker;
  dispatchProof: typeof dispatchProof;
  loadSessionMap: typeof loadSessionMap;
  hostService: typeof hostService;
}
