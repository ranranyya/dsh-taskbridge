// Session placement: which DSH Workspace a delegated run appears in, and which
// native Session it drives inside that Workspace.
//
// There is exactly ONE placement policy, and it is per task, not per directory:
//
//   * **A new submission is a new conversation.** Every ordinary dispatch creates a
//     fresh DSH Session in the Workspace for its execution directory. Nothing an
//     earlier task did in the same directory can make a new submission continue
//     somebody else's conversation — there is no directory-level mode to read, and
//     a settings document that still stores the legacy `conversation.mode: "reuse"`
//     is accepted as input but is incapable of causing an implicit reuse
//     ({@link LEGACY_CONVERSATION_MODE}).
//
//   * **A follow-up continues one named task thread.** `continueFromTaskId` names
//     the previous task explicitly, and only that identity is continued: the same
//     Workspace, the same Session. This is why the durable map below is keyed by
//     *task id* rather than by directory — one directory may hold many independent
//     conversations, and only the operator's explicit choice can join them.
//
// Two questions, answered by two explicit native APIs and never by a guess:
//
//   * **Workspace.** A run must be accounted to a real DSH Workspace keyed by the
//     directory it executes in (`task.executionPath`).
//     `ctx.workspaceController.create({ path })` creates or reuses that Workspace
//     and returns `{ workspace, created }`.
//
//   * **Session.** `ctx.sessionController.create({ workspaceId })` creates a new
//     Session in that Workspace; `ctx.sessionController.resolveAgent(sessionId)`
//     returns the live Agent of an existing one, which is what a follow-up drives.
//
// Dependencies are named by the service they are: `deps.workspaces` is
// `ctx.workspaceController` and `deps.sessionController` is `ctx.sessionController`.
// `deps.sessions` is the native `ctx.sessions` persistence service (used for
// `flush`, not for planning a Session) and this module never reads it.
//
// Both controllers are optional native services. Their absence, or a continuation
// whose recorded thread can no longer be reached, is a stated refusal
// ({@link SESSION_CODES}) — never a silent fall back to a new, ungrouped session.
//
// What survives a run is deliberately minimal: `{ taskId, sourcePath,
// executionPath, workspaceId, sessionId, isolation, worktreeId, worktreeState,
// updatedAt }` per task, in `sessions.json` beside the settings document. No
// prompt, no transcript, no model output, no credential and no token count is
// written here. The native session log stays the single owner of conversation
// content, so this map cannot leak anything it did not receive.

import { createHash } from 'node:crypto';
import { readFile, rename, rm, writeFile, mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { LEGACY_ISOLATION_MODES, SESSIONS_FILE } from '../config/defaults.js';
import { diagnostic } from '../config/redact.js';
import { continuationIdentityOf, pathDigest, isPathDigest, sameRecordedDirectory } from '../jobs/continuation-identity.js';
import { workspaceTaskSummary } from '../jobs/title.js';
import { managedStoreMetadata } from '../workspace/placement/carry-and-env.js';
import { readHostWorkspaceSnapshot } from './workspace-snapshot.js';

/** Fields one stored row may carry. Anything else is dropped on the way in. */
const RECORD_FIELDS = Object.freeze([
  'taskId',
  'sourcePath',
  'executionPath',
  // Digests of the two canonical paths. They are the identity a follow-up can
  // compare even when a projection shortened the path string itself, and they are
  // opaque to redaction, so a readable path and its digest normally agree and the
  // path remains what an operator recognises.
  'sourcePathDigest',
  'executionPathDigest',
  'workspaceId',
  'sessionId',
  'isolation',
  'worktreeId',
  'worktreeState',
  // The chain's Agent Teams decision (`true`/`false`), or absent for a row written before
  // this field existed. It is an identity fact about the chain, like `isolation`: a
  // follow-up inherits it unless the dispatcher states a new one.
  'agentTeams',
  'updatedAt',
]);

/** Session-placement refusal codes. Each one means the run did not start. */
export const SESSION_CODES = Object.freeze({
  // The native workspaces service is not composed into this harness.
  workspacesUnavailable: 'SESSION_WORKSPACES_UNAVAILABLE',
  // The native session controller is not composed into this harness.
  sessionsUnavailable: 'SESSION_CONTROLLER_UNAVAILABLE',
  // `workspaceController.create` existed but refused or reported nothing usable.
  workspaceRefused: 'SESSION_WORKSPACE_REFUSED',
  // `sessionController.create` existed but refused or reported no session.
  sessionCreateFailed: 'SESSION_CREATE_FAILED',
  // A continuation named a task that this data directory has no identity for.
  // Unknown, stale and never-retained parents are the same operator situation:
  // there is nothing to continue, and nothing is invented in its place.
  continuationUnknown: 'SESSION_CONTINUATION_UNKNOWN',
  // The named parent exists but is not in a state a thread can be continued from
  // (still running, or ended without ever driving a conversation).
  continuationState: 'SESSION_CONTINUATION_STATE',
  // The persisted identity cannot be used to reach a session: no session id, or a
  // worktree identity that is gone or refused.
  continuationUnavailable: 'SESSION_CONTINUATION_UNAVAILABLE',
  // The named parent ran somewhere else than this submission's execution
  // directory. A task chain never crosses directories.
  continuationPathMismatch: 'SESSION_CONTINUATION_PATH_MISMATCH',
  // The recorded Workspace belongs to another source repository.
  continuationWorkspaceMismatch: 'SESSION_CONTINUATION_WORKSPACE_MISMATCH',
  // The recorded DSH Session is archived in DSH Desktop and would block execution.
  continuationArchived: 'SESSION_CONTINUATION_ARCHIVED',
  // Continuation was requested and the controller cannot resolve a session at all.
  resumeUnavailable: 'SESSION_RESUME_UNAVAILABLE',
  // The session exists but could not be resolved to a drivable Agent.
  resumeFailed: 'SESSION_RESUME_FAILED',
  // A resolved session's own header names another directory.
  resumePathMismatch: 'SESSION_RESUME_PATH_MISMATCH',
});

/**
 * The conversation mode a stored settings document may still carry.
 *
 * It is accepted so an upgraded document keeps loading, and it is recorded on the
 * legacy boundary only. It has no effect: a new submission is always new, and a
 * follow-up is always the thread named by `continueFromTaskId`. Nothing in this
 * module reads it, which is the property that makes the legacy value incapable of
 * causing an implicit reuse.
 */
export const LEGACY_CONVERSATION_MODE = 'reuse';

/** Placement outcomes, as reported to an operator. */
export const PLACEMENT_KINDS = Object.freeze({
  // A fresh DSH Session was created for this run.
  new: 'new',
  // An earlier task's Session was continued.
  continuation: 'continuation',
});

/** Refusal raised by {@link placeSession}. */
export class SessionPlacementError extends Error {
  /**
   * @param {string} code - stable machine code.
   * @param {string} message - operator-readable explanation.
   * @param {object} [details] - bounded, non-secret context.
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SessionPlacementError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Canonical form of one directory, as an identity key.
 *
 * The identity of a Workspace is a path string the harness canonicalized once, so
 * this mirrors that spelling and folds case on Windows (NTFS is
 * case-insensitive), exactly as the project-override keys do. Two spellings of
 * one directory therefore address one directory, and two different directories
 * never do.
 * @param {unknown} value - candidate directory path.
 * @returns {string | null} canonical key, or `null` when it is not a path.
 */
export function sessionPathKey(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const stripped = trimmed.length > 1 ? trimmed.replace(/[\\/]+$/, '') : trimmed;
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
}

/**
 * Whether a recorded path is the same canonical path as a current one.
 * @param {unknown} a - first path.
 * @param {unknown} b - second path.
 * @returns {boolean} true when both name one directory.
 */
export function sameSessionPath(a, b) {
  const left = sessionPathKey(a);
  const right = sessionPathKey(b);
  return left !== null && right !== null && left === right;
}

/**
 * Whether a recorded path PROVES it is one directory, from either kind of evidence.
 *
 * This is a thin adapter over {@link sameRecordedDirectory}, NOT a rule of its own:
 * the identity module is the single definition of what a stored path proves. An
 * earlier version of this function compared the readable path first and returned
 * `true` on that alone, so a record whose digest named a DIFFERENT directory was
 * admitted — its two proofs contradicted each other and one of them was believed.
 * Delegating removes that second rule entirely: a contradictory record proves
 * nothing, a masked record needs its digest, and a record with neither is refused.
 * @param {unknown} recordedPath - the stored path.
 * @param {unknown} recordedDigest - the stored digest, if the row has one.
 * @param {unknown} currentPath - the directory this run resolved.
 * @returns {boolean} true only when the record proves it is that directory.
 */
export function recordedSessionPathIs(recordedPath, recordedDigest, currentPath) {
  return sameRecordedDirectory(
    { path: recordedPath, digest: recordedDigest },
    { path: currentPath, digest: pathDigest(currentPath) },
  );
}

/**
 * Narrow a dependency object to the two native controllers.
 *
 * Both are read here, once per placement, so every caller sees the same capability
 * decision and a missing service is one refusal code instead of a property read
 * that happens to throw.
 *
 * The two names are not interchangeable and this function is the only place that
 * answers the question, so the mapping is stated once:
 *
 *  * `deps.workspaces` — `ctx.workspaceController`;
 *  * `deps.sessionController` — `ctx.sessionController`, the service that owns
 *    `create`/`resolveAgent`. This is the planner of Sessions.
 *
 * `deps.sessions` is deliberately NOT consulted: that is the native
 * `ctx.sessions` persistence service (the one the runner calls `flush` on), and it
 * has no `create`/`resolveAgent` at all.
 * @param {object} deps - dependency object with optional `workspaces` and `sessionController`.
 * @returns {{ workspaces: object | null, sessions: object | null }} the available services.
 */
function controllersOf(deps) {
  const workspaces = controllerOf(deps?.workspaces);
  const sessions = controllerOf(deps?.sessionController);
  return {
    // `create` is the capability `ensureWorkspace`/`createWorkspaceSession` need;
    // nothing is placed through a service that cannot create.
    workspaces: typeof workspaces?.create === 'function' ? workspaces : null,
    sessions: typeof sessions?.create === 'function' ? sessions : null,
  };
}

/**
 * The runtime-resolved accessor for one native controller.
 *
 * A DSH harness may compose `workspaceController` / `sessionController` *after*
 * this plugin activated, or replace one later in the same process. A dependency
 * object that captured `ctx.get(name, false)` once during `apply` fixes the answer
 * at load, so every later run would see `null`. This accessor is deliberately live
 * on both axes: `create` is a getter, and the service is never cached, so what a
 * placement sees is what the harness exposes right now.
 * @param {() => unknown} resolve - reads the current service; may throw or answer null.
 * @param {object} [options] - `onError(error)`: called with a read refusal, which is
 *   reported as an absent controller.
 * @returns {{ readonly current: object | null }} accessor; `null` means absent.
 */
export function liveControllerAccessor(resolve, options = {}) {
  const onError = typeof options?.onError === 'function' ? options.onError : null;
  return {
    /**
     * The service as it is NOW, or null when the harness does not expose it.
     * @returns {object | null} live service.
     */
    get current() {
      try {
        const service = resolve();
        return service === undefined || service === null ? null : service;
      } catch (error) {
        // An unreadable service is an absent service for placement purposes: the
        // caller then refuses with `SESSION_*_UNAVAILABLE` instead of surfacing a
        // property-access error as an execution failure.
        onError?.(error);
        return null;
      }
    },
    get create() {
      const service = this.current;
      const method = service?.create;
      // Bound to the LIVE service, so a caller reading `create` calls through the
      // service this instant rather than through an object it saw before.
      return typeof method === 'function' ? method.bind(service) : null;
    },
  };
}

/**
 * Read one controller off a dependency value, following an accessor when it is one.
 * @param {unknown} value - a controller, an accessor, or nothing.
 * @returns {object | null} the service as it is now, or null.
 */
function controllerOf(value) {
  if (value === undefined || value === null) return null;
  // An accessor is the only dependency value that carries a live `current`
  // member; the services themselves never do.
  if (typeof value === 'object' && 'current' in value) {
    const live = value.current;
    return live === null || live === undefined ? null : live;
  }
  return value;
}

/**
 * Normalize a requested continuation identity, or `null` when none was asked for.
 *
 * An absent, blank or non-string value means "this is a new submission". A blank
 * string is deliberately treated as absent rather than as a refusal: it is what an
 * MCP client sends for "no value", and refusing it would turn "start a new
 * conversation" into an error.
 * @param {unknown} value - caller-supplied `continueFromTaskId`.
 * @returns {string | null} the task id to continue, or null.
 */
export function continuationOf(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export const TB_WORKSPACE_TITLE_PREFIX = '[TB] ';
export const WORKSPACE_TITLE_PREFIX = 'TaskBridge · ';
const ISOLATED_WORKSPACE_TITLE_RE = /^.+ · 隔离区(?:\s+[1-9]\d*)?(?:\s+·\s+[^\s·][^·]*)?$/u;
const MAX_RENAME_CONFLICT_RETRIES = 4;

/**
 * Read-only check for a legacy parent-directory registration receipt under
 * `workspace-parents/`. Never writes to `workspace-parents/`.
 * Rejects unreadable or corrupted receipts fail-closed by throwing.
 * @param {string | null | undefined} dataDir - plugin data directory.
 * @param {string | null | undefined} workspaceId - DSH Workspace id.
 * @returns {Promise<object | null>} legacy receipt when present, or null on ENOENT.
 */
export async function readLegacyParentReceipt(dataDir, workspaceId) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '' || typeof workspaceId !== 'string' || workspaceId.trim() === '') {
    return null;
  }
  const file = join(dataDir, 'workspace-parents', `${createHash('sha256').update(workspaceId).digest('hex')}.json`);
  try {
    const receipt = JSON.parse(await readFile(file, 'utf8'));
    if (receipt?.version === 1 && receipt.workspaceId === workspaceId && receipt.path && receipt.title) {
      return receipt;
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
  }
  throw new Error('Cannot verify native parent workspace receipt');
}

/**
 * Whether a DSH Workspace display title matches a legacy TaskBridge-managed
 * Workspace title format (`TaskBridge · <name>` or `<repo> · 隔离区 ...`).
 * Intentionally excludes `[TB] ` so legacy title-based cleanup gates never widen.
 * @param {unknown} title - DSH Workspace display title.
 * @returns {boolean} true only for legacy managed Workspace titles.
 */
export function isManagedWorkspaceTitle(title) {
  if (typeof title !== 'string') return false;
  const trimmed = title.trim();
  if (trimmed === '') return false;
  return trimmed.startsWith(WORKSPACE_TITLE_PREFIX) || ISOLATED_WORKSPACE_TITLE_RE.test(trimmed);
}

/**
 * Whether a DSH Workspace display title looks TaskBridge-formatted (either current
 * `[TB] ...` or legacy formats). Used for read-only inspection only — never as
 * proof of ownership or a deletion gate.
 * @param {unknown} title - DSH Workspace display title.
 * @returns {boolean}
 */
export function isTaskBridgeDisplayTitle(title) {
  if (typeof title !== 'string') return false;
  const trimmed = title.trim();
  if (trimmed === '') return false;
  return trimmed.startsWith(TB_WORKSPACE_TITLE_PREFIX) || isManagedWorkspaceTitle(trimmed);
}

export const WORKSPACE_CREDENTIAL_VERSION = 1;

/**
 * Derive a safe repository display name from a source path, or null.
 * Rejects empty strings and bare Windows drive roots (`C:`).
 * @param {unknown} sourcePath - repository root path.
 * @returns {string | null}
 */
export function deriveRepoName(sourcePath) {
  if (typeof sourcePath !== 'string') return null;
  const trimmed = sourcePath.trim().replace(/[\\/]+$/u, '');
  if (trimmed === '') return null;
  const repoName = trimmed.split(/[\\/]/u).pop()?.trim() ?? '';
  if (repoName === '' || /^[A-Za-z]:$/u.test(repoName)) return null;
  return repoName;
}

/**
 * Extract an isolated slot identifier (`slot-1`, `slot-2`, ...) from the final
 * path segment of an execution directory, or null.
 * @param {unknown} executionPath - execution directory path.
 * @returns {string | null}
 */
export function extractSlotIdFromPath(executionPath) {
  if (typeof executionPath !== 'string') return null;
  const trimmed = executionPath.trim().replace(/[\\/]+$/u, '');
  if (trimmed === '') return null;
  const base = trimmed.split(/[\\/]/u).pop()?.trim() ?? '';
  return /^slot-[1-9]\d*$/u.test(base) ? base : null;
}

/**
 * Format the display title for an isolated Workspace: `[TB] 任务简述 · 项目名`.
 * Project name comes strictly from the authorized source repository directory name
 * (preserving original case), never from the execution directory (`slot-N`).
 * Reserves Unicode code-point budget for the project name and conflict suffix.
 * @param {string} sourcePath - authorized source repository path.
 * @param {string | { title?: string, prompt?: string } | null} [taskTitleInput] - task short title or options.
 * @param {{ prompt?: string }} [options] - optional fallback prompt.
 * @returns {string | null}
 */
export function isolatedWorkspaceTitle(sourcePath, taskTitleInput = null, options = {}) {
  const repoName = deriveRepoName(sourcePath);
  if (repoName === null) return null;
  const rawTitle = taskTitleInput !== null && typeof taskTitleInput === 'object'
    ? taskTitleInput.title
    : taskTitleInput;
  const prompt = taskTitleInput !== null && typeof taskTitleInput === 'object'
    ? (typeof taskTitleInput.prompt === 'string' ? taskTitleInput.prompt : '')
    : (typeof options?.prompt === 'string' ? options.prompt : '');
  const rawSummary = workspaceTaskSummary(rawTitle, prompt, repoName);
  const totalBaseBudget = 60;
  const fixedChars = Array.from(TB_WORKSPACE_TITLE_PREFIX).length + 3 + Array.from(repoName).length;
  const maxSummaryChars = Math.max(12, Math.min(36, totalBaseBudget - fixedChars));
  const summaryChars = Array.from(rawSummary);
  const summary = summaryChars.length > maxSummaryChars
    ? `${summaryChars.slice(0, maxSummaryChars - 1).join('').trimEnd()}…`
    : rawSummary;
  return `${TB_WORKSPACE_TITLE_PREFIX}${summary} · ${repoName}`;
}

/**
 * Rename one isolated Workspace with bounded conflict disambiguation (`（重名 N）`)
 * and post-rename read-back verification. Never embeds slot numbers, task IDs,
 * or hashes; never forces a write-back when concurrent manual renames are detected.
 * @param {object} input
 * @returns {Promise<{ ok: boolean, title: string | null, confirmed: boolean, error: string | null }>}
 */
async function renameIsolatedWorkspace({
  workspaces,
  workspaceId,
  execPath,
  preferredTitle,
  currentTitle,
  requireSnapshotReadback = false,
}) {
  if (typeof workspaces?.rename !== 'function' || typeof preferredTitle !== 'string' || preferredTitle.trim() === '') {
    return { ok: false, title: currentTitle ?? null, confirmed: false, error: null };
  }
  const candidates = [preferredTitle];
  for (let n = 2; n <= MAX_RENAME_CONFLICT_RETRIES + 1; n += 1) {
    candidates.push(`${preferredTitle}（重名 ${n}）`);
  }
  let targetTitle = null;
  let renamed = null;
  let lastError = null;
  for (const candidate of candidates) {
    try {
      renamed = await workspaces.rename({ workspaceId, title: candidate });
      targetTitle = candidate;
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      if (error?.code !== 'workspace/name-conflict') break;
    }
  }
  if (targetTitle === null) {
    return {
      ok: false,
      title: currentTitle ?? null,
      confirmed: false,
      error: diagnostic(lastError?.message ?? lastError ?? 'workspace rename failed', 200),
    };
  }
  const claimedTitle = typeof renamed?.workspace?.title === 'string' && renamed.workspace.title.trim() !== ''
    ? renamed.workspace.title.trim()
    : null;
  const postSnapshot = await readHostWorkspaceSnapshot({ workspaces }, { requireArchivedSet: false });
  if (postSnapshot !== null) {
    const postItem = postSnapshot.items.find((entry) => entry.workspaceId === workspaceId) ?? null;
    if (
      postItem !== null
      && postItem.title === targetTitle
      && sameSessionPath(postItem.path ?? execPath, execPath)
      && (claimedTitle === null || claimedTitle === targetTitle)
    ) {
      return { ok: true, title: targetTitle, confirmed: true, error: null };
    }
    return {
      ok: false,
      title: postItem?.title ?? claimedTitle ?? currentTitle ?? null,
      confirmed: false,
      error: 'workspace title could not be verified after rename (possible concurrent manual rename)',
    };
  }
  if (requireSnapshotReadback) {
    return {
      ok: false,
      title: claimedTitle ?? currentTitle ?? null,
      confirmed: false,
      error: 'workspace snapshot unavailable to confirm rename',
    };
  }
  if (claimedTitle === targetTitle) {
    return { ok: true, title: targetTitle, confirmed: true, error: null };
  }
  return {
    ok: false,
    title: claimedTitle ?? currentTitle ?? null,
    confirmed: false,
    error: 'workspace rename receipt was unclear',
  };
}

/**
 * Safely update the display title of a reused isolated Workspace for a new
 * independent task ONLY when ownership credentials, managed disk metadata,
 * live snapshot title (`=== cred.expectedTitle`), and exclusive TaskBridge
 * session membership are all verified beforehand.
 * @param {object} input
 * @returns {Promise<{ title: string | null, confirmed: boolean, renamedOnReuse: boolean, previousExpectedTitle: string | null, error: string | null }>}
 */
async function maybeRenameReusedIsolatedWorkspace({
  deps,
  workspaces,
  workspace,
  execPath,
  sourcePath,
  slotId,
  sessionId,
  preferredTitle,
}) {
  const unchanged = {
    title: workspace.workspaceTitle,
    confirmed: false,
    renamedOnReuse: false,
    previousExpectedTitle: null,
    error: null,
  };
  if (preferredTitle === null || typeof workspaces?.rename !== 'function') return unchanged;
  const store = deps?.sessionStore ?? null;
  if (store === null || typeof store.getWorkspaceCredential !== 'function' || typeof store.list !== 'function') {
    return unchanged;
  }
  let cred = null;
  try {
    cred = await store.getWorkspaceCredential(workspace.workspaceId);
  } catch {
    return unchanged;
  }
  const execDigest = pathDigest(execPath);
  const srcDigest = pathDigest(sourcePath);
  if (
    cred === null
    || cred.created !== true
    || cred.isolation !== 'isolated'
    || cred.workspaceId !== workspace.workspaceId
    || cred.expectedTitle === null
    || cred.executionPathDigest !== execDigest
    || cred.sourcePathDigest !== srcDigest
    || cred.slotId !== slotId
  ) {
    return unchanged;
  }
  const meta = await managedStoreMetadata(dirname(execPath)).catch(() => null);
  const slotEntry = meta?.slots?.[slotId] ?? null;
  if (
    meta === null
    || meta.sourcePathDigest !== srcDigest
    || typeof slotEntry?.slotPath !== 'string'
    || pathDigest(slotEntry.slotPath) !== execDigest
  ) {
    return unchanged;
  }
  const preSnapshot = await readHostWorkspaceSnapshot({ workspaces }, { requireArchivedSet: false });
  if (preSnapshot === null) return unchanged;
  const liveItem = preSnapshot.items.find((entry) => entry.workspaceId === workspace.workspaceId) ?? null;
  if (
    liveItem === null
    || !sameSessionPath(liveItem.path, execPath)
    || !Array.isArray(liveItem.sessionIds)
    || liveItem.title !== cred.expectedTitle
  ) {
    return unchanged;
  }
  let rows = null;
  try {
    rows = await store.list();
  } catch {
    return unchanged;
  }
  const knownSessions = new Set([sessionId]);
  for (const row of Array.isArray(rows) ? rows : []) {
    if (
      row?.workspaceId === workspace.workspaceId
      && row?.isolation === 'isolated'
      && typeof row?.sessionId === 'string'
      && row.sessionId !== ''
      && recordedSessionPathIs(row.executionPath, row.executionPathDigest, execPath)
      && recordedSessionPathIs(row.sourcePath, row.sourcePathDigest, sourcePath)
    ) {
      knownSessions.add(row.sessionId);
    }
  }
  if (!liveItem.sessionIds.every((sid) => knownSessions.has(sid))) {
    return unchanged;
  }
  if (liveItem.title === preferredTitle) {
    return { ...unchanged, title: preferredTitle };
  }
  const result = await renameIsolatedWorkspace({
    workspaces,
    workspaceId: workspace.workspaceId,
    execPath,
    preferredTitle,
    currentTitle: liveItem.title,
    requireSnapshotReadback: true,
  });
  if (result.confirmed) {
    return {
      title: result.title,
      confirmed: true,
      renamedOnReuse: true,
      previousExpectedTitle: cred.expectedTitle,
      error: null,
    };
  }
  return {
    title: result.title,
    confirmed: false,
    renamedOnReuse: false,
    previousExpectedTitle: null,
    error: result.error,
  };
}

/**
 * Resolve the native Workspace a delegated run belongs to.
 *
 * `workspaceController.create({ path })` creates the Workspace for an existing
 * directory or returns the one that already owns it (`created: false`).
 * Shared workspaces keep their DSH native name untouched; isolated workspaces
 * are named in {@link placeSession} only after session binding and Agent cwd
 * verification succeed.
 * @param {object} workspaces - the native Workspace controller.
 * @param {string} path - the directory the run executes in.
 * @param {object} [options] - `{ isolation?, dataDir? }`.
 * @returns {Promise<{ workspaceId: string, workspaceTitle: string | null, namingError: string | null, path: string, created: boolean }>} the Workspace fact.
 * @throws {SessionPlacementError} when the controller refuses or reports nothing usable.
 */
export async function ensureWorkspace(workspaces, path, options = {}) {
  let value;
  try {
    value = await workspaces.create({ path });
  } catch (error) {
    throw new SessionPlacementError(
      SESSION_CODES.workspaceRefused,
      'DSH refused to group this run into a Workspace for its execution directory',
      { cause: typeof error?.code === 'string' ? error.code : null, detail: diagnostic(error?.message ?? error, 200) },
    );
  }
  const workspace = value?.workspace ?? null;
  const workspaceId = workspace?.workspaceId ?? null;
  if (typeof workspaceId !== 'string' || workspaceId === '') {
    // Fail closed: a run without a Workspace is the unpartitioned state this
    // feature exists to remove, so an unusable answer may not become a session.
    throw new SessionPlacementError(
      SESSION_CODES.workspaceRefused,
      'the Workspace controller returned no Workspace identity for this directory',
      { returned: value === null || typeof value !== 'object' ? typeof value : 'object without workspace.workspaceId' },
    );
  }
  if (options.isolation === 'isolated') {
    if (!sameSessionPath(workspace.path, path)) {
      throw new SessionPlacementError(SESSION_CODES.workspaceRefused, 'DSH did not return the leased slot Workspace', {});
    }
    let legacyParent = null;
    try {
      legacyParent = await readLegacyParentReceipt(options.dataDir, workspaceId);
    } catch {
      throw new SessionPlacementError(SESSION_CODES.workspaceRefused, 'DSH did not return the leased slot Workspace', {});
    }
    if (legacyParent !== null) {
      throw new SessionPlacementError(SESSION_CODES.workspaceRefused, 'DSH did not return the leased slot Workspace', {});
    }
  }
  const resolvedPath = typeof workspace.path === 'string' && workspace.path !== '' ? workspace.path : path;
  return {
    workspaceId,
    workspaceTitle: workspace.title ?? null,
    namingError: null,
    path: resolvedPath,
    created: value?.created === true,
  };
}

/**
 * Place one run: a new Session, or the explicit continuation of one task thread.
 *
 * The decision is made here and only here, from two facts the caller supplies:
 *
 *  1. **capability checks first** — no Session is created and no Agent resolved
 *     before it is known that the run can be driven at all, so a refusal never
 *     leaves a Session behind;
 *  2. **`continueFromTaskId` omitted** — a fresh Session is created in the
 *     Workspace for this run's execution directory, then resolved to a live Agent.
 *     Nothing is read from the identity map: a new submission is new even when the
 *     same directory has a long history, which is the property the removed
 *     directory-level `reuse` setting used to violate;
 *  3. **`continueFromTaskId` supplied** — the recorded identity of *that task* is
 *     loaded and every fact a thread continuation depends on is re-checked
 *     ({@link validateContinuation}). A continuation that cannot be honoured is a
 *     refusal; it is never quietly replaced by the new-Session path, because that
 *     would report a continued conversation the operator is not actually in.
 *
 * Both paths return a live `agent`, and neither creates a Session or an Agent
 * twice.
 * @param {object} deps - dependency object with `workspaces`, `sessionController`,
 *   `sessionStore`, and the task/connection facts a
 *   continuation must match (`taskId`, `connectionId`, `sourcePath`).
 * @param {object} request - `path` (the actual execution directory), `presetId`,
 *   and optional `continueFromTaskId`.
 * @returns {Promise<object>} placement fact: kind, Workspace, Session, Agent and
 *   the continuation facts.
 * @throws {SessionPlacementError} when the run cannot be placed.
 */
export async function placeSession(deps, request) {
  const { workspaces, sessions } = controllersOf(deps);
  if (workspaces === null) {
    throw new SessionPlacementError(
      SESSION_CODES.workspacesUnavailable,
      'the DSH Workspace controller is unavailable, so this run could not be grouped into a Workspace',
      {},
    );
  }
  if (sessions === null) {
    throw new SessionPlacementError(
      SESSION_CODES.sessionsUnavailable,
      'the DSH session controller is unavailable, so no Workspace-scoped session could be created',
      {},
    );
  }
  const path = sessionPathKey(request?.path);
  if (path === null) {
    throw new SessionPlacementError(SESSION_CODES.sessionCreateFailed, 'no execution directory was resolved for this run', {});
  }
  const execPath = request.path;
  const continueFromTaskId = continuationOf(request?.continueFromTaskId);

  const isolated = (request?.isolation ?? deps.isolation) === 'isolated';
  const slotId = request?.slotId ?? deps.slotId ?? null;
  const sourcePath = request?.sourcePath ?? deps.sourcePath ?? null;
  if (isolated && (!/^slot-[1-4]$/u.test(slotId) || basename(execPath) !== slotId)) {
    throw new SessionPlacementError(SESSION_CODES.workspaceRefused, 'execution directory does not match the leased slot', {});
  }
  const workspace = await ensureWorkspace(workspaces, execPath, {
    dataDir: deps.dataDir,
    isolation: request?.isolation ?? deps.isolation ?? null,
  });
  workspace.requireCwd = isolated;

  if (continueFromTaskId !== null) {
    const parent = await loadContinuation(deps, continueFromTaskId);
    const resumed = await continueTaskThread({
      deps,
      sessions,
      workspace,
      parent,
      execPath,
      presetId: request?.presetId,
    });
    let workspaceTitle = workspace.workspaceTitle;
    let namingError = null;
    if (isolated && workspace.created === true && typeof deps?.sessionStore?.getWorkspaceCredential === 'function') {
      const cred = await deps.sessionStore.getWorkspaceCredential(workspace.workspaceId).catch(() => null);
      if (
        cred !== null
        && cred.isolation === 'isolated'
        && cred.expectedTitle !== null
        && cred.executionPathDigest === pathDigest(execPath)
        && (sourcePath === null || cred.sourcePathDigest === pathDigest(sourcePath))
        && workspaceTitle !== cred.expectedTitle
      ) {
        const restored = await renameIsolatedWorkspace({
          workspaces,
          workspaceId: workspace.workspaceId,
          execPath,
          preferredTitle: cred.expectedTitle,
          currentTitle: workspaceTitle,
          requireSnapshotReadback: false,
        });
        workspaceTitle = restored.title;
        namingError = restored.error;
        if (namingError) deps.logger?.warn?.(`TaskBridge workspace title: ${namingError}`);
      }
    }
    return {
      kind: PLACEMENT_KINDS.continuation,
      continuedFromTaskId: continueFromTaskId,
      reused: true,
      workspaceId: workspace.workspaceId,
      workspaceTitle,
      workspaceTitleConfirmed: false,
      workspaceRenamedOnReuse: false,
      previousExpectedTitle: null,
      namingError,
      workspacePath: workspace.path,
      workspaceCreated: workspace.created,
      sessionId: resumed.sessionId,
      sessionCreated: false,
      agent: resumed.agent,
    };
  }

  const sessionId = await createWorkspaceSession(sessions, workspace.workspaceId, request?.presetId);
  // A freshly created Session is joined to its Agent by resolving it, through the
  // same call a continuation uses. Nothing else attaches an Agent to a Session
  // that the caller did not create through `agents.create`, and `agents.create`
  // cannot be used here: it would create a SECOND Session under the id it is handed.
  const created = await attachWorkspaceAgent({ sessions, workspace, sessionId, execPath });
  let workspaceTitle = workspace.workspaceTitle;
  let workspaceTitleConfirmed = false;
  let workspaceRenamedOnReuse = false;
  let previousExpectedTitle = null;
  let namingError = null;
  if (isolated) {
    const preferredTitle = typeof sourcePath === 'string' && sourcePath.trim() !== ''
      ? isolatedWorkspaceTitle(sourcePath, request?.title ?? deps?.title ?? null, { prompt: request?.prompt ?? '' })
      : null;
    if (workspace.created === true) {
      if (preferredTitle !== null && typeof workspaces.rename === 'function') {
        const renamed = await renameIsolatedWorkspace({
          workspaces,
          workspaceId: workspace.workspaceId,
          execPath,
          preferredTitle,
          currentTitle: workspaceTitle,
          requireSnapshotReadback: false,
        });
        workspaceTitle = renamed.title;
        workspaceTitleConfirmed = renamed.confirmed;
        namingError = renamed.error;
      }
    } else if (preferredTitle !== null) {
      const reusedOutcome = await maybeRenameReusedIsolatedWorkspace({
        deps,
        workspaces,
        workspace,
        execPath,
        sourcePath,
        slotId,
        sessionId: created.sessionId,
        preferredTitle,
      });
      workspaceTitle = reusedOutcome.title;
      workspaceTitleConfirmed = reusedOutcome.confirmed;
      workspaceRenamedOnReuse = reusedOutcome.renamedOnReuse;
      previousExpectedTitle = reusedOutcome.previousExpectedTitle;
      namingError = reusedOutcome.error;
    }
    if (namingError) deps.logger?.warn?.(`TaskBridge workspace title: ${namingError}`);
  }
  return {
    kind: PLACEMENT_KINDS.new,
    continuedFromTaskId: null,
    reused: false,
    workspaceId: workspace.workspaceId,
    workspaceTitle,
    workspaceTitleConfirmed,
    workspaceRenamedOnReuse,
    previousExpectedTitle,
    namingError,
    workspacePath: workspace.path,
    workspaceCreated: workspace.created,
    sessionId: created.sessionId,
    sessionCreated: true,
    agent: created.agent,
  };
}

/**
 * Create one new Session inside a Workspace.
 *
 * `workspaceId` is passed instead of `cwd` on purpose: the native controller
 * derives the Session's directory from the Workspace, which is the same canonical
 * path membership is validated against. Passing both is refused by the controller.
 * @param {object} sessions - the native session controller.
 * @param {string} workspaceId - Workspace identity.
 * @param {string | undefined} presetId - agent preset the Session must own, if any.
 * @returns {Promise<string>} the created Session's id.
 * @throws {SessionPlacementError} when the controller refuses or reports none.
 */
async function createWorkspaceSession(sessions, workspaceId, presetId) {
  let value;
  try {
    value = await sessions.create({
      workspaceId,
      ...(typeof presetId === 'string' && presetId !== '' ? { agentPreset: presetId } : {}),
    });
  } catch (error) {
    throw new SessionPlacementError(
      SESSION_CODES.sessionCreateFailed,
      'DSH could not create a session in the Workspace for this run',
      { cause: typeof error?.code === 'string' ? error.code : null, detail: diagnostic(error?.message ?? error, 200) },
    );
  }
  const sessionId = value?.sessionId ?? null;
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new SessionPlacementError(
      SESSION_CODES.sessionCreateFailed,
      'the session controller returned no session identity for this run',
      {},
    );
  }
  return sessionId;
}

/**
 * Read the persisted identity of one parent task, or refuse.
 *
 * Unknown, stale, pruned and never-recorded parents are one refusal code
 * (`SESSION_CONTINUATION_UNKNOWN`) because they are one operator situation: the
 * named thread does not exist here, so there is nothing to continue. A continuation
 * is never widened to "some other task in this directory".
 * @param {object} deps - dependency object.
 * @param {string} taskId - the task id the caller named.
 * @returns {Promise<object>} the stored identity.
 * @throws {SessionPlacementError} when no identity exists for that task.
 */
async function loadContinuation(deps, taskId) {
  const store = deps?.sessionStore ?? null;
  // A task this process still holds is judged by the engine's own record, which is
  // strictly more informative than the persisted row: liveness, connection
  // ownership and "did it ever drive a conversation" are all live facts there. The
  // engine reports the refusal itself and returns here only when the parent is not
  // one of its own, so this check cannot hide an unknown id.
  if (typeof deps?.assertAdmissible === 'function') {
    deps.assertAdmissible(taskId);
  }
  if (store === null || store === undefined || typeof store.get !== 'function') {
    throw new SessionPlacementError(
      SESSION_CODES.continuationUnavailable,
      'this deployment keeps no task-to-conversation identity, so the named task cannot be continued',
      { continueFromTaskId: taskId, reason: 'no session identity store' },
    );
  }
  let record;
  try {
    record = await store.get(taskId);
  } catch (error) {
    throw new SessionPlacementError(
      SESSION_CODES.continuationUnavailable,
      'the stored task-to-conversation identity could not be read, so the named task cannot be continued',
      { continueFromTaskId: taskId, detail: diagnostic(error?.message ?? error, 200) },
    );
  }
  if (record === null || record === undefined || typeof record !== 'object') {
    throw new SessionPlacementError(
      SESSION_CODES.continuationUnknown,
      'no conversation is recorded for the named task, so it cannot be continued',
      {
        continueFromTaskId: taskId,
        reason: 'unknown, pruned or started by another deployment',
        hint: 'omit continueFromTaskId to start a new task conversation',
      },
    );
  }
  return record;
}

/**
 * Validate one continuation and resolve the parent thread's live Agent.
 *
 * Every guard below is a *refusal*, never a repair, because each of them names a
 * case in which continuing would silently join the wrong conversation:
 *
 *  1. the recorded identity must name a session at all;
 *  2. the parent must have run in the same execution directory;
 *  3. the parent must have run for the same source repository: the recorded
 *     Workspace path must be that repository;
 *  4. a legacy isolated parent cannot be continued in a shared workspace;
 *  5. the native controller must be able to resolve the session, and the resolved
 *     Agent's own header must name the same directory.
 *
 * The ownership facts checked here are the ones that are knowable from the record
 * and the native services. Connection ownership is enforced before placement, where
 * the engine still holds the connection identity: this module never sees one.
 * @param {object} request - `deps`, `sessions`, `workspace`, `parent`, `execPath`, `presetId`.
 * @returns {Promise<{ sessionId: string, agent: object }>} the live Agent of the continued thread.
 * @throws {SessionPlacementError} when the thread cannot be continued.
 */
async function continueTaskThread({ deps, sessions, workspace, parent, execPath, presetId }) {
  const parentTaskId = parent.taskId ?? null;
  const sessionId = typeof parent.sessionId === 'string' ? parent.sessionId.trim() : '';
  if (sessionId === '') {
    throw new SessionPlacementError(
      SESSION_CODES.continuationUnavailable,
      'the named task drove no conversation, so there is no thread to continue',
      { continueFromTaskId: parentTaskId, reason: 'no recorded session' },
    );
  }
  const recordedExec = parent.executionPath ?? parent.path ?? null;
  if (!recordedSessionPathIs(recordedExec, parent.executionPathDigest, execPath)) {
    throw new SessionPlacementError(
      SESSION_CODES.continuationPathMismatch,
      'the named task ran in another execution directory, so its conversation was not continued',
      {
        continueFromTaskId: parentTaskId,
        recordedExecutionPath: typeof recordedExec === 'string' ? recordedExec : null,
        executionPath: execPath,
        hint: 'a follow-up must run where its task ran; a plugin-managed worktree is its own directory',
      },
    );
  }

  const isolation = parent.isolation ?? null;
  if (isolation === 'worktree') {
    throw new SessionPlacementError(
      SESSION_CODES.continuationUnavailable,
      'the named task ran in a legacy isolated worktree and cannot be continued in shared-only mode',
      { continueFromTaskId: parentTaskId, reason: 'legacy worktree retired' },
    );
  }

  const recordedSource = parent.sourcePath ?? null;
  const currentSource = deps?.sourcePath ?? null;
  if (typeof recordedSource === 'string' && recordedSource !== '' && typeof currentSource === 'string' && currentSource !== ''
    && !recordedSessionPathIs(recordedSource, parent.sourcePathDigest, currentSource)) {
    throw new SessionPlacementError(
      SESSION_CODES.continuationWorkspaceMismatch,
      'the named task was authorized for another source repository, so its conversation was not continued',
      {
        continueFromTaskId: parentTaskId,
        reason: 'different source repository',
      },
    );
  }
  if (typeof parent.workspaceId === 'string' && parent.workspaceId !== ''
    && parent.workspaceId !== workspace.workspaceId) {
    // The Workspace is keyed by the execution directory: reaching a Workspace from
    // another directory would be a cross-directory continuation by another name.
    throw new SessionPlacementError(
      SESSION_CODES.continuationWorkspaceMismatch,
      'the named task belongs to another DSH Workspace, so its conversation was not continued',
      {
        continueFromTaskId: parentTaskId,
        reason: 'different workspace',
      },
    );
  }

  // P2-03: Refuse continuing an archived DSH session BEFORE resolving/waking it.
  // Never unarchive automatically or silently spawn a replacement session.
  const hostSnapshot = await readHostWorkspaceSnapshot(deps);
  if (hostSnapshot !== null && hostSnapshot.archivedSessionIds.has(sessionId)) {
    throw new SessionPlacementError(
      SESSION_CODES.continuationArchived,
      'the DSH session recorded for the named task is archived; unarchive the original session in DSH Desktop before continuing this task thread',
      {
        continueFromTaskId: parentTaskId,
        workspaceId: workspace.workspaceId,
        archived: true,
        reason: 'session archived',
        recoveryAction: 'unarchive-original-session-in-dsh',
      },
    );
  }

  const resolved = await resumeExistingSession({ sessions, workspace, sessionId, execPath, presetId, parentTaskId });
  return resolved;
}

/**
 * Resolve an existing Session to the live, drivable Agent a continuation drives.
 *
 * `sessionController.resolveAgent(sessionId)` is the only documented way to reach
 * the Agent of a Session the caller did not create through `agents.create`, and
 * driving the resolved Agent (rather than its logged header) is what makes the
 * turn land in the SAME native session log.
 * @param {object} request - `sessions`, `workspace`, `sessionId`, `execPath`, `presetId`, `parentTaskId`.
 * @returns {Promise<{ sessionId: string, agent: object }>} the live Agent and its id.
 * @throws {SessionPlacementError} when no drivable Agent can be resolved.
 */
async function resumeExistingSession({ sessions, workspace, sessionId, execPath, presetId, parentTaskId }) {
  if (typeof sessions.resolveAgent !== 'function') {
    throw new SessionPlacementError(
      SESSION_CODES.resumeUnavailable,
      'this DSH build cannot resolve an existing session, so the follow-up cannot be continued',
      { reason: 'sessionController.resolveAgent is missing', continueFromTaskId: parentTaskId ?? null },
    );
  }
  return await attachWorkspaceAgent({
    sessions,
    workspace,
    sessionId,
    execPath,
    presetId,
    parentTaskId,
    failureCode: SESSION_CODES.resumeFailed,
  });
}

/**
 * Resolve one existing Session to the live Agent this run will drive.
 *
 * The same call serves both paths, which is deliberate:
 *
 *  * for a continuation it continues the recorded conversation;
 *  * for a new submission it attaches the Agent to the Session that was just
 *    created in the Workspace, instead of creating a second one.
 *
 * Nothing here creates a Session or an Agent; a Session that was created but whose
 * Agent cannot be resolved is refused. The alternative — driving an Agent that is
 * not attached to the placed Session — would report a Workspace grouping the run
 * did not actually have.
 * @param {object} request - `sessions`, `workspace`, `sessionId`, `execPath`, `presetId`,
 *   optional `parentTaskId`, optional `failureCode`.
 * @returns {Promise<{ sessionId: string, agent: object }>} the live Agent and its id.
 * @throws {SessionPlacementError} when no drivable Agent can be resolved.
 */
async function attachWorkspaceAgent({ sessions, workspace, sessionId, execPath, presetId, parentTaskId = null, failureCode = null }) {
  if (typeof sessions.resolveAgent !== 'function') {
    throw new SessionPlacementError(
      SESSION_CODES.resumeUnavailable,
      'this DSH build cannot resolve a session to a drivable agent, so the run was not started',
      { reason: 'sessionController.resolveAgent is missing', presetId: presetId ?? null },
    );
  }
  let found;
  try {
    found = await sessions.resolveAgent(sessionId);
  } catch (error) {
    throw resumeFailure(workspace, error, parentTaskId, failureCode);
  }
  if (found === null || typeof found !== 'object' || found.error !== undefined) {
    throw resumeFailure(workspace, found?.error ?? { message: 'no agent was returned' }, parentTaskId, failureCode);
  }
  const agent = found.agent ?? null;
  if (agent === null || typeof agent !== 'object' || typeof agent.whenIdle !== 'function'
    || typeof agent.followup !== 'function') {
    throw new SessionPlacementError(
      failureCode ?? SESSION_CODES.resumeFailed,
      'the resolved session did not yield a drivable agent, so the run was not started',
      { code: 'SESSION_NOT_DRIVABLE', continueFromTaskId: parentTaskId },
    );
  }
  const headerCwd = agent.session?.header?.cwd ?? null;
  if ((workspace.requireCwd || headerCwd) && !sameSessionPath(headerCwd, execPath)) {
    throw new SessionPlacementError(
      SESSION_CODES.resumePathMismatch,
      'the resolved session runs in another directory, so it was refused',
      { sessionPath: headerCwd, executionPath: execPath, continueFromTaskId: parentTaskId },
    );
  }
  return { sessionId: agent.session?.id ?? sessionId, agent };
}

/**
 * Shape one resume failure into the bounded refusal the engine reports.
 *
 * The native codes an operator can act on are preserved (`session/not-found`,
 * `session/writer-held`), and the recorded identity is dropped from the
 * diagnostic, which also keeps the report free of a resumable handle.
 * @param {object} workspace - Workspace fact.
 * @param {unknown} error - whatever the controller answered with.
 * @param {string | null} parentTaskId - the task whose thread was being continued.
 * @param {string | null} failureCode - the placement code to report.
 * @returns {SessionPlacementError} refusal.
 */
function resumeFailure(workspace, error, parentTaskId = null, failureCode = null) {
  const code = typeof error?.code === 'string' ? error.code : null;
  const message = code === 'session/not-found'
    ? 'the DSH session recorded for the named task no longer exists, so it was not continued'
    : 'the DSH session recorded for the named task could not be resumed';
  return new SessionPlacementError(failureCode ?? SESSION_CODES.resumeFailed, message, {
    cause: code,
    detail: diagnostic(error?.message ?? error, 200),
    workspaceId: workspace.workspaceId,
    continueFromTaskId: parentTaskId,
  });
}

/**
 * Durable, minimal task-thread identity map: task id -> DSH ids and paths.
 *
 * The map is keyed by TASK, not by directory, because a directory may hold many
 * independent conversations and only an explicit `continueFromTaskId` may join
 * them. One row holds {@link RECORD_FIELDS} and nothing else: a follow-up needs
 * exactly the identity of the thread it continues, the two paths a continuation is
 * validated against, and the safe ownership facts about a managed tree.
 *
 * Writes are serialized and land through a temporary sibling plus rename, so a
 * concurrent save cannot lose an earlier one and a crash leaves either the old or
 * the new complete document. Reads are cached after the first successful load.
 */
export class SessionStore {
  /**
   * @param {string} dataDir - plugin data directory.
   * @param {object} [options] - `fs` seam (`readFile`, `writeFile`, `rename`,
   *   `mkdir`, `rm`) and `logger`.
   */
  constructor(dataDir, options = {}) {
    if (typeof dataDir !== 'string' || dataDir.trim() === '') {
      throw new TypeError('SessionStore needs a data directory');
    }
    this.dir = dataDir;
    this.path = join(dataDir, SESSIONS_FILE);
    this.fs = options.fs ?? { readFile, writeFile, rename, mkdir, rm };
    this.logger = options.logger ?? null;
    this.records = null;
    this.ownedWorkspaceIds = null;
    this.workspaceCredentials = null;
    this.loading = null;
    this.queue = Promise.resolve();
    this.disposed = false;
  }

  /**
   * Read the map, newest first.
   * @returns {Promise<object[]>} detached records.
   */
  async list() {
    return (await this.ensureLoaded()).map((record) => ({ ...record }));
  }

  /**
   * Read the trusted set of DSH Workspace ids created by TaskBridge.
   * @returns {Promise<string[]>} workspace ids.
   */
  async listOwnedWorkspaceIds() {
    await this.ensureLoaded();
    return [...(this.ownedWorkspaceIds ?? [])];
  }

  /**
   * Read explicit, versioned workspace creation credentials recorded when
   * TaskBridge genuinely created a DSH Workspace (`created: true`).
   * Legacy records lacking an explicit creation credential are never synthesized here.
   * @returns {Promise<object[]>} detached credential objects.
   */
  async listWorkspaceCredentials() {
    await this.ensureLoaded();
    return [...(this.workspaceCredentials?.values() ?? [])].map((cred) => ({ ...cred }));
  }

  /**
   * Read one explicit workspace creation credential by Workspace id, or null.
   * @param {string} workspaceId - DSH Workspace id.
   * @returns {Promise<object | null>} detached credential or null.
   */
  async getWorkspaceCredential(workspaceId) {
    const key = typeof workspaceId === 'string' ? workspaceId.trim() : '';
    if (key === '') return null;
    await this.ensureLoaded();
    const found = this.workspaceCredentials?.get(key) ?? null;
    return found === null ? null : { ...found };
  }

  /**
   * Record one or more DSH Workspace ids as created/owned by TaskBridge.
   * @param {Iterable<string>} workspaceIds - workspace ids to remember.
   * @returns {Promise<string[]>} newly added workspace ids.
   */
  async rememberOwnedWorkspaces(workspaceIds) {
    if (this.disposed) throw new Error('the session map has been disposed');
    const incoming = [];
    for (const id of Array.isArray(workspaceIds) || workspaceIds instanceof Set ? workspaceIds : []) {
      const key = typeof id === 'string' ? id.trim() : '';
      if (key !== '') incoming.push(key);
    }
    if (incoming.length === 0) return [];
    return await this.enqueue(async () => {
      const base = await this.ensureLoaded();
      const nextOwned = new Set(this.ownedWorkspaceIds ?? []);
      const added = [];
      for (const id of incoming) {
        if (!nextOwned.has(id)) {
          nextOwned.add(id);
          added.push(id);
        }
      }
      if (added.length === 0) return [];
      await this.writeDocument(base, nextOwned, this.workspaceCredentials);
      this.ownedWorkspaceIds = nextOwned;
      return added;
    });
  }

  /**
   * Forget DSH Workspace ids and their creation credentials after empty managed
   * groups have been unregistered.
   * @param {Iterable<string>} workspaceIds - workspace ids to forget.
   * @returns {Promise<string[]>} removed workspace ids.
   */
  async forgetOwnedWorkspaces(workspaceIds) {
    if (this.disposed) throw new Error('the session map has been disposed');
    const keys = new Set();
    for (const id of Array.isArray(workspaceIds) || workspaceIds instanceof Set ? workspaceIds : []) {
      const key = typeof id === 'string' ? id.trim() : '';
      if (key !== '') keys.add(key);
    }
    if (keys.size === 0) return [];
    return await this.enqueue(async () => {
      const base = await this.ensureLoaded();
      const nextOwned = new Set(this.ownedWorkspaceIds ?? []);
      const nextCredentials = new Map(this.workspaceCredentials ?? []);
      const removed = [];
      for (const id of keys) {
        const hadOwned = nextOwned.delete(id);
        const hadCred = nextCredentials.delete(id);
        if (hadOwned || hadCred) removed.push(id);
      }
      if (removed.length === 0) return [];
      await this.writeDocument(base, nextOwned, nextCredentials);
      this.ownedWorkspaceIds = nextOwned;
      this.workspaceCredentials = nextCredentials;
      return removed;
    });
  }

  /**
   * Alias of {@link forgetOwnedWorkspaces} for callers explicitly removing
   * workspace creation credentials after unregistration.
   * @param {Iterable<string>} workspaceIds - workspace ids to forget.
   * @returns {Promise<string[]>} removed workspace ids.
   */
  async forgetWorkspaceCredentials(workspaceIds) {
    return await this.forgetOwnedWorkspaces(workspaceIds);
  }

  /**
   * Look up the thread recorded for one task.
   *
   * A legacy row (from a build that keyed the map by directory) is reachable by its
   * task id only when it carries one; a directory-keyed row never answers a task
   * lookup, which is what keeps the migrated rows incapable of an implicit reuse.
   * @param {string} taskId - task id.
   * @returns {Promise<object | null>} detached record, or null.
   */
  async get(taskId) {
    const key = typeof taskId === 'string' ? taskId.trim() : '';
    if (key === '') return null;
    const found = (await this.ensureLoaded()).find((record) => record.taskId === key);
    return found === undefined ? null : { ...found };
  }

  /**
   * Record the thread one task drove, replacing any earlier row for that task.
   * @param {object} entry - `taskId`, `sourcePath`, `executionPath`, `workspaceId`,
   *   `sessionId`, optional `isolation`, `worktreeId`, `worktreeState`.
   * @returns {Promise<object>} the stored record.
   * @throws {TypeError} for an entry that is not a usable identity.
   */
  async put(entry) {
    if (this.disposed) throw new Error('the session map has been disposed');
    const record = projectSessionRecord(entry, { backfillTimestamp: true });
    // Strict fail-closed ownership: ONLY an explicit boolean `workspaceCreated === true`
    // issues a new creation credential. On reuse, only an explicitly verified rename
    // (`workspaceRenamedOnReuse === true && workspaceTitleConfirmed === true`) may update
    // an EXISTING matching credential via compare-and-swap on `previousExpectedTitle`.
    // Missing credentials are never synthesized from a title.
    const explicitlyCreated = entry?.workspaceCreated === true && record.workspaceId !== '';
    const confirmedReuseRename = !explicitlyCreated
      && entry?.workspaceRenamedOnReuse === true
      && entry?.workspaceTitleConfirmed === true
      && record.workspaceId !== ''
      && record.isolation === 'isolated'
      && typeof entry?.previousExpectedTitle === 'string'
      && entry.previousExpectedTitle.trim() !== ''
      && typeof entry?.workspaceTitle === 'string'
      && entry.workspaceTitle.trim() !== '';
    const run = this.enqueue(async () => {
      const base = await this.ensureLoaded();
      const next = base.filter((item) => item.taskId !== record.taskId);
      next.push(record);
      const nextOwned = new Set(this.ownedWorkspaceIds ?? []);
      const nextCredentials = new Map(this.workspaceCredentials ?? []);
      if (explicitlyCreated) {
        nextOwned.add(record.workspaceId);
        const existing = nextCredentials.get(record.workspaceId) ?? null;
        const candidate = buildWorkspaceCredential(record, entry, existing);
        if (candidate !== null) {
          nextCredentials.set(record.workspaceId, candidate);
        }
      } else if (confirmedReuseRename) {
        const existing = nextCredentials.get(record.workspaceId) ?? null;
        if (
          existing !== null
          && existing.created === true
          && existing.isolation === 'isolated'
          && existing.executionPathDigest === record.executionPathDigest
          && existing.sourcePathDigest === record.sourcePathDigest
          && existing.expectedTitle === entry.previousExpectedTitle.trim()
        ) {
          const updated = normalizeWorkspaceCredential({
            ...existing,
            expectedTitle: entry.workspaceTitle.trim(),
            updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : Date.now(),
          });
          if (updated !== null) {
            nextCredentials.set(record.workspaceId, updated);
          }
        }
      }
      await this.writeDocument(next, nextOwned, nextCredentials);
      this.records = next;
      this.ownedWorkspaceIds = nextOwned;
      this.workspaceCredentials = nextCredentials;
      return { ...record };
    });
    return await run;
  }

  /**
   * Forget the thread recorded for one task.
   * @param {string} taskId - task id.
   * @returns {Promise<boolean>} whether a record was removed.
   */
  async forget(taskId) {
    if (this.disposed) throw new Error('the session map has been disposed');
    const key = typeof taskId === 'string' ? taskId.trim() : '';
    if (key === '') return false;
    const run = this.enqueue(async () => {
      const base = await this.ensureLoaded();
      const next = base.filter((item) => item.taskId !== key);
      if (next.length === base.length) return false;
      await this.writeDocument(next);
      this.records = next;
      return true;
    });
    return await run;
  }

  /**
   * Forget the threads recorded for a batch of tasks in one atomic write.
   * @param {Iterable<string>} taskIds - task ids to remove.
   * @returns {Promise<object[]>} the removed records.
   */
  async forgetMany(taskIds) {
    if (this.disposed) throw new Error('the session map has been disposed');
    const keys = new Set();
    for (const id of Array.isArray(taskIds) || taskIds instanceof Set ? taskIds : []) {
      const key = typeof id === 'string' ? id.trim() : '';
      if (key !== '') keys.add(key);
    }
    if (keys.size === 0) return [];
    const run = this.enqueue(async () => {
      const base = await this.ensureLoaded();
      const removed = [];
      const next = [];
      for (const item of base) {
        if (keys.has(item.taskId)) removed.push({ ...item });
        else next.push(item);
      }
      if (removed.length === 0) return [];
      await this.writeDocument(next);
      this.records = next;
      return removed;
    });
    return await run;
  }

  /**
   * Wait for queued writes and stop accepting new ones.
   * @returns {Promise<void>} resolves when settled.
   */
  async dispose() {
    if (this.disposed) return;
    await this.queue;
    this.disposed = true;
  }

  /**
   * Run one mutation after every earlier one.
   * @param {() => Promise<object>} work - queued mutation.
   * @returns {Promise<object>} its result.
   */
  enqueue(work) {
    const run = this.queue.then(work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Load once, sharing the physical read between concurrent callers.
   * @returns {Promise<object[]>} records, in document order.
   */
  async ensureLoaded() {
    if (this.records !== null) return this.records;
    if (this.loading === null) {
      this.loading = this.readOnce().finally(() => { this.loading = null; });
    }
    return await this.loading;
  }

  /**
   * Read and normalize the document. A missing file is an empty map; an
   * unreadable or malformed one is reported and treated as empty, because this map
   * is an index for continuing a thread and never an authority over a run.
   * @returns {Promise<object[]>} usable records.
   */
  async readOnce() {
    let raw;
    try {
      raw = await this.fs.readFile(this.path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.records = [];
        this.ownedWorkspaceIds = new Set();
        this.workspaceCredentials = new Map();
        return this.records;
      }
      this.logger?.warn?.('dsh-delegate: the session map could not be read', diagnostic(error?.message ?? error, 200));
      this.records = [];
      this.ownedWorkspaceIds = new Set();
      this.workspaceCredentials = new Map();
      return this.records;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.logger?.warn?.('dsh-delegate: the session map is not valid JSON; starting from an empty map (the file was left as found)');
      this.records = [];
      this.ownedWorkspaceIds = new Set();
      this.workspaceCredentials = new Map();
      return this.records;
    }
    const stored = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    const records = [];
    for (const entry of stored) {
      const migrated = migrateSessionRow(entry);
      if (migrated === null) {
        // A row that is not a usable task identity (including every directory-keyed
        // row from a build that recorded no task id) is dropped, never guessed at:
        // the identity it would carry is what a continuation would act on.
        if (entry !== null && typeof entry === 'object') {
          this.logger?.warn?.('dsh-delegate: one session map row carried no task identity and was ignored');
        }
        continue;
      }
      try {
        records.push(projectSessionRecord(migrated, { backfillTimestamp: false }));
      } catch {
        this.logger?.warn?.('dsh-delegate: one session map row was unusable and was ignored');
      }
    }
    const owned = new Set();
    if (Array.isArray(parsed?.ownedWorkspaceIds)) {
      for (const wid of parsed.ownedWorkspaceIds) {
        if (typeof wid === 'string' && wid.trim() !== '') owned.add(wid.trim());
      }
    }
    const credentials = new Map();
    if (Array.isArray(parsed?.workspaceCredentials)) {
      for (const rawCred of parsed.workspaceCredentials) {
        const normalized = normalizeWorkspaceCredential(rawCred);
        if (normalized !== null) credentials.set(normalized.workspaceId, normalized);
      }
    }
    this.records = records;
    this.ownedWorkspaceIds = owned;
    this.workspaceCredentials = credentials;
    return this.records;
  }

  /**
   * Replace the document atomically (temporary sibling, then rename).
   * @param {object[]} records - records to store.
   * @param {Set<string>} [ownedSet] - TaskBridge-created Workspace ids.
   * @param {Map<string, object>} [credentialsMap] - explicit versioned creation credentials.
   * @returns {Promise<void>} resolves after the rename.
   */
  async writeDocument(records, ownedSet = this.ownedWorkspaceIds, credentialsMap = this.workspaceCredentials) {
    const owned = ownedSet instanceof Set ? [...ownedSet] : [];
    const credentials = credentialsMap instanceof Map ? [...credentialsMap.values()] : [];
    const content = `${JSON.stringify({
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      sessions: records,
      ...(owned.length > 0 ? { ownedWorkspaceIds: owned } : {}),
      ...(credentials.length > 0 ? { workspaceCredentials: credentials } : {}),
    }, null, 2)}\n`;
    const temp = `${this.path}.${process.pid}.${Date.now()}.tmp`;
    try {
      await this.fs.mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await this.fs.writeFile(temp, content, { mode: 0o600 });
      await this.fs.rename(temp, this.path);
    } catch (error) {
      await this.fs.rm?.(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

/**
 * Lift one stored row onto the current shape, or refuse it.
 *
 * Two stored generations exist:
 *
 *  * **schema 2** — keyed by task id; this is what this build writes and reads;
 *  * **schema 1** — keyed by canonical execution directory, `{ path, workspaceId,
 *    sessionId, updatedAt }`, written by a build that offered a directory-level
 *    `reuse` mode. It recorded no task id, so it cannot name a task thread and is
 *    therefore *not* usable as a continuation parent. It is ignored on read and
 *    never acts as an implicit source of reuse: the map is keyed by task, and a
 *    legacy row has no task.
 *
 * A row that already carries a task id is accepted from either generation, so a
 * hand-edited or forward-compatible document is read on its own facts.
 * @param {unknown} entry - one stored row.
 * @returns {object | null} a row this build can use, or null.
 */
export function migrateSessionRow(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const taskId = typeof entry.taskId === 'string' ? entry.taskId.trim() : '';
  if (taskId === '') return null;
  return entry;
}

/**
 * Project one stored row onto the exact field set this module owns.
 *
 * Everything omitted here is omitted on purpose: no prompt, no transcript, no model
 * output, no usage figure and no credential has a field, so a continuation can
 * carry conversation identity and never conversation content.
 * @param {unknown} value - candidate row.
 * @returns {object} bounded record.
 * @throws {TypeError} when the row is not a usable identity.
 */
function projectSessionRecord(value, options = {}) {
  if (value === null || typeof value !== 'object') throw new TypeError('a session map row must be an object');
  const taskId = typeof value.taskId === 'string' ? value.taskId.trim() : '';
  const sessionId = typeof value.sessionId === 'string' ? value.sessionId.trim() : '';
  if (taskId === '') throw new TypeError('a session map row needs a taskId');
  if (sessionId === '') throw new TypeError('a session map row needs a sessionId');
  const executionPath = firstPath(value.executionPath, value.path);
  const sourcePath = firstPath(value.sourcePath, value.executionPath, value.path);
  const isolation = typeof value.isolation === 'string' && LEGACY_ISOLATION_MODES.includes(value.isolation)
    ? value.isolation
    : null;
  const updatedAt = Number.isFinite(value.updatedAt)
    ? Math.trunc(value.updatedAt)
    : (options.backfillTimestamp === true ? Date.now() : null);
  return {
    taskId,
    sourcePath,
    executionPath,
    // A digest is carried through verbatim when the row has one, so a stored
    // identity read back from disk keeps the proof a shortened path lost. When it
    // has none (a row written by this build always does) it is derived from the
    // path it belongs to, which yields the same value for a readable path and
    // nothing at all for a masked one.
    sourcePathDigest: isPathDigest(value.sourcePathDigest)
      ? value.sourcePathDigest
      : (sourcePath === null ? null : pathDigest(sourcePath)),
    executionPathDigest: isPathDigest(value.executionPathDigest)
      ? value.executionPathDigest
      : (executionPath === null ? null : pathDigest(executionPath)),
    workspaceId: typeof value.workspaceId === 'string' ? value.workspaceId.trim() : '',
    sessionId,
    isolation,
    worktreeId: typeof value.worktreeId === 'string' && value.worktreeId.trim() !== '' ? value.worktreeId.trim() : null,
    worktreeState: typeof value.worktreeState === 'string' && value.worktreeState.trim() !== ''
      ? value.worktreeState.trim()
      : null,
    // The chain's Agent Teams decision, so a follow-up inherits what its parent ran with.
    // A row written before this field existed (or one with a non-boolean value) reads back
    // as `null` = "no recorded decision", which is exactly how the engine treats "the
    // dispatcher made no choice": the Session keeps its own mode. That is the compatible
    // reading, not a silent `false`.
    agentTeams: typeof value.agentTeams === 'boolean' ? value.agentTeams : null,
    updatedAt,
  };
}

/**
 * Normalize one stored workspace creation credential strictly.
 * Missing `created: true`, missing `workspaceId`, or missing `executionPath`/digest
 * returns `null` so unverified legacy entries are never promoted.
 * @param {unknown} value - raw stored credential.
 * @returns {object | null} normalized credential or null.
 */
export function normalizeWorkspaceCredential(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.created !== true) return null;
  const workspaceId = typeof value.workspaceId === 'string' ? value.workspaceId.trim() : '';
  const executionPath = firstPath(value.executionPath);
  if (workspaceId === '' || executionPath === null) return null;
  const executionPathDigest = isPathDigest(value.executionPathDigest)
    ? value.executionPathDigest
    : pathDigest(executionPath);
  if (!isPathDigest(executionPathDigest)) return null;
  const sourcePath = firstPath(value.sourcePath);
  const sourcePathDigest = isPathDigest(value.sourcePathDigest)
    ? value.sourcePathDigest
    : (sourcePath === null ? null : pathDigest(sourcePath));
  const repoName = typeof value.repoName === 'string' && value.repoName.trim() !== ''
    ? value.repoName.trim()
    : (sourcePath === null ? null : deriveRepoName(sourcePath));
  const slotId = typeof value.slotId === 'string' && /^slot-[1-9]\d*$/u.test(value.slotId.trim())
    ? value.slotId.trim()
    : extractSlotIdFromPath(executionPath);
  const expectedTitle = typeof value.expectedTitle === 'string' && value.expectedTitle.trim() !== ''
    ? value.expectedTitle.trim()
    : null;
  const isolation = typeof value.isolation === 'string' && LEGACY_ISOLATION_MODES.includes(value.isolation)
    ? value.isolation
    : null;
  const createdAt = Number.isFinite(value.createdAt) ? Math.trunc(value.createdAt) : null;
  const updatedAt = Number.isFinite(value.updatedAt) ? Math.trunc(value.updatedAt) : createdAt;
  return {
    version: WORKSPACE_CREDENTIAL_VERSION,
    workspaceId,
    executionPath,
    executionPathDigest,
    sourcePath,
    sourcePathDigest,
    repoName,
    slotId,
    expectedTitle,
    isolation,
    created: true,
    createdAt,
    updatedAt,
  };
}

/**
 * Build a creation credential when `put()` records an explicitly created workspace.
 * Preserves the original `createdAt` when updating an existing matching credential.
 * @param {object} record - projected session record.
 * @param {object} entry - caller-supplied write payload.
 * @param {object | null} existing - prior credential for the same workspace id.
 * @returns {object | null}
 */
function buildWorkspaceCredential(record, entry, existing) {
  if (record.workspaceId === '' || record.executionPath === null || !isPathDigest(record.executionPathDigest)) {
    return null;
  }
  const now = Number.isFinite(record.updatedAt) ? record.updatedAt : Date.now();
  const sameBinding = existing !== null
    && existing.executionPathDigest === record.executionPathDigest;
  const titleConfirmed = entry?.workspaceTitleConfirmed;
  const expectedTitle = titleConfirmed === false
    ? null
    : (typeof entry?.workspaceTitle === 'string' && entry.workspaceTitle.trim() !== ''
      ? entry.workspaceTitle.trim()
      : (sameBinding ? existing.expectedTitle : null));
  const slotId = typeof entry?.slotId === 'string' && /^slot-[1-9]\d*$/u.test(entry.slotId.trim())
    ? entry.slotId.trim()
    : extractSlotIdFromPath(record.executionPath);
  return normalizeWorkspaceCredential({
    version: WORKSPACE_CREDENTIAL_VERSION,
    workspaceId: record.workspaceId,
    executionPath: record.executionPath,
    executionPathDigest: record.executionPathDigest,
    sourcePath: record.sourcePath,
    sourcePathDigest: record.sourcePathDigest,
    repoName: deriveRepoName(record.sourcePath),
    slotId,
    expectedTitle,
    isolation: record.isolation,
    created: true,
    createdAt: sameBinding && Number.isFinite(existing.createdAt) ? existing.createdAt : now,
    updatedAt: now,
  });
}

/**
 * The first usable absolute-looking path among the candidates, or null.
 * @param {...unknown} candidates - path candidates.
 * @returns {string | null} chosen path.
 */
function firstPath(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return null;
}

/**
 * Record the thread a run actually drove.
 *
 * Only identity and provenance are written; nothing the model produced and nothing
 * the harness used to authenticate reaches this call.
 * @param {object | null | undefined} store - a {@link SessionStore} or null.
 * @param {object} placement - value returned by {@link placeSession}.
 * @param {object} entry - `taskId`, `sourcePath`, `executionPath`, optional
 *   `isolation`, `worktreeId`, `worktreeState`.
 * @returns {Promise<boolean>} whether a record was written.
 */
export async function rememberSession(store, placement, entry) {
  if (store === null || store === undefined || typeof store.put !== 'function') return false;
  if (placement === null || typeof placement !== 'object') return false;
  const sessionId = typeof placement.sessionId === 'string' ? placement.sessionId : '';
  if (sessionId === '') return false;
  const target = entry ?? {};
  const taskId = typeof target.taskId === 'string' ? target.taskId.trim() : '';
  const executionPath = typeof target.executionPath === 'string' ? target.executionPath.trim() : '';
  // A row without a task and an execution path names nothing a continuation could
  // validate, so it is not written at all rather than half-written.
  if (taskId === '' || executionPath === '') return false;
  const identity = continuationIdentityOf(target, placement, target.isolation ?? null);
  return identity === null ? false : rememberIdentity(store, placement, target, identity);
}

/**
 * Write one already-computed identity row.
 * @param {object} store - the identity store.
 * @param {object} placement - the run's placement.
 * @param {object} target - the caller's identity target.
 * @param {object} identity - {@link continuationIdentityOf} result.
 * @returns {Promise<boolean>} whether a record was written.
 */
async function rememberIdentity(store, placement, target, identity) {
  const sessionId = typeof placement.sessionId === 'string' ? placement.sessionId : '';
  if (sessionId === '') return false;
  const taskId = identity.taskId;
  const executionPath = identity.executionPath ?? trimmedPath(target.executionPath);
  if (executionPath === '') return false;
  const sourcePath = identity.sourcePath ?? (trimmedPath(target.sourcePath) !== ''
    ? trimmedPath(target.sourcePath)
    : executionPath);
  await store.put({
    taskId,
    executionPath,
    sourcePath,
    // Recorded canonically, with the digest of the canonical form, so a later
    // follow-up can prove the directory even if redaction shortens the display
    // path. `continuationIdentityOf` is the one definition of this identity.
    sourcePathDigest: identity.sourcePathDigest ?? (sourcePath === '' ? null : pathDigest(sourcePath)),
    executionPathDigest: identity.executionPathDigest ?? pathDigest(executionPath),
    workspaceId: typeof placement.workspaceId === 'string' ? placement.workspaceId : '',
    workspaceCreated: placement.workspaceCreated === true,
    ...(typeof placement.workspaceTitleConfirmed === 'boolean'
      ? { workspaceTitleConfirmed: placement.workspaceTitleConfirmed }
      : {}),
    ...(placement.workspaceRenamedOnReuse === true
      ? { workspaceRenamedOnReuse: true }
      : {}),
    ...(typeof placement.previousExpectedTitle === 'string' && placement.previousExpectedTitle.trim() !== ''
      ? { previousExpectedTitle: placement.previousExpectedTitle.trim() }
      : {}),
    workspaceTitle: typeof placement.workspaceTitle === 'string' && placement.workspaceTitle.trim() !== ''
      ? placement.workspaceTitle.trim()
      : null,
    slotId: typeof target.slotId === 'string' && target.slotId.trim() !== ''
      ? target.slotId.trim()
      : extractSlotIdFromPath(executionPath),
    sessionId,
    isolation: typeof target.isolation === 'string' ? target.isolation : null,
    // The chain's Agent Teams decision travels with the identity, so a follow-up in a
    // later process inherits the mode its parent ran with. `null` = no decision recorded.
    agentTeams: typeof identity.agentTeams === 'boolean' ? identity.agentTeams : null,
    worktreeId: typeof target.worktreeId === 'string' ? target.worktreeId : null,
    worktreeState: typeof target.worktreeState === 'string' ? target.worktreeState : null,
  });
  return true;
}

/**
 * The trimmed spelling of a caller-supplied path, or an empty string.
 * @param {unknown} value - candidate path.
 * @returns {string} trimmed path or ''.
 */
function trimmedPath(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export { RECORD_FIELDS };
