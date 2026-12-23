import { resolveAccessor } from './accessor.js';
// Guard against overlapping execution with DSH's native session auto-resume or an
// already-running native session in the same checkout (P1-02).
//
// Invariants:
//  1. Passive read-only inspection only: never calls `sessionController.resolveAgent`
//     (which would wake/activate a dormant session), never cancels an operator's
//     or auto-resume's turn, never deletes an existing workspace lock, and never
//     modifies DSH's global `sessionAutoResume` settings.
//  2. Historical truth is preserved: a task marked `interrupted` at restart stays
//     `interrupted` even if DSH natively resumed its underlying session.
//  3. Missing optional services (`sessionAutoResume`, `sessionController.state`)
//     never block an unrelated clean repository that has no affected `interrupted`
//     task records. When an affected `interrupted` record exists and its native
//     quiescence cannot be verified, admission refuses with an explicit `unknown`
//     status and guides manual confirmation instead of auto-allowing.

import { recordedDirectoryIs } from '../jobs/continuation-identity.js';
import { sameSessionPath } from './session-placement.js';

export const NATIVE_RESUME_CODES = Object.freeze({
  sessionActive: 'JOB_NATIVE_SESSION_ACTIVE',
  stateUnknown: 'JOB_INTERRUPTED_STATE_UNKNOWN',
});

/** `SessionAutoResumeStatus` values that mean DSH has not settled restoration yet. */
const PENDING_RESUME_STATUSES = new Set(['awaiting-decision', 'queued', 'resuming']);



/**
 * Read one passive baseline snapshot from `@deepseek-ai/dsh-session-auto-resume`
 * without mutating any candidate or waking any cold session.
 * @param {object | null} autoResume - optional `sessionAutoResume` service.
 * @param {number} [timeoutMs] - upper bound on reading the initial watch frame.
 * @returns {Promise<{ available: boolean, ok: boolean, reason?: string, itemsBySession: Map<string, object> }>}
 */
export async function readAutoResumeSnapshot(autoResume, timeoutMs = 400) {
  if (autoResume === null || autoResume === undefined) {
    return { available: false, ok: true, itemsBySession: new Map() };
  }
  const mapFromItems = (items) => {
    const out = new Map();
    for (const entry of items) {
      if (entry && typeof entry.sessionId === 'string' && entry.sessionId !== '') {
        out.set(entry.sessionId, entry);
      }
    }
    return out;
  };
  if (typeof autoResume.snapshot === 'function') {
    try {
      const snap = await autoResume.snapshot();
      if (snap && Array.isArray(snap.items)) {
        return { available: true, ok: true, itemsBySession: mapFromItems(snap.items) };
      }
    } catch {
      return { available: true, ok: false, reason: 'auto-resume-snapshot-failed', itemsBySession: new Map() };
    }
  }
  if (autoResume.view && typeof autoResume.view === 'object' && Array.isArray(autoResume.view.items)) {
    return { available: true, ok: true, itemsBySession: mapFromItems(autoResume.view.items) };
  }
  if (typeof autoResume.watch !== 'function') {
    return { available: true, ok: false, reason: 'auto-resume-unreadable', itemsBySession: new Map() };
  }

  const controller = new AbortController();
  let timer = null;
  const timeoutPromise = new Promise((resolvePromise) => {
    timer = setTimeout(() => {
      controller.abort();
      resolvePromise({ timedOut: true });
    }, timeoutMs);
    timer.unref?.();
  });

  let iterator = null;
  try {
    const stream = autoResume.watch(controller.signal);
    iterator = stream?.[Symbol.asyncIterator]?.() ?? null;
    if (iterator === null || typeof iterator.next !== 'function') {
      return { available: true, ok: false, reason: 'auto-resume-stream-invalid', itemsBySession: new Map() };
    }
    const first = await Promise.race([iterator.next(), timeoutPromise]);
    if (first?.timedOut === true) {
      return { available: true, ok: false, reason: 'auto-resume-watch-timeout', itemsBySession: new Map() };
    }
    if (!first || first.done === true || !first.value || !Array.isArray(first.value.items)) {
      return { available: true, ok: false, reason: 'auto-resume-stream-empty', itemsBySession: new Map() };
    }
    return {
      available: true,
      ok: true,
      itemsBySession: mapFromItems(first.value.items),
    };
  } catch {
    return { available: true, ok: false, reason: 'auto-resume-watch-failed', itemsBySession: new Map() };
  } finally {
    if (timer !== null) clearTimeout(timer);
    controller.abort();
    if (iterator && typeof iterator.return === 'function') {
      try {
        await iterator.return(undefined);
      } catch {
        // Closing an observation stream is best-effort.
      }
    }
  }
}

/**
 * Count queued turn/step messages in an agent's inbox.
 * @param {object | null | undefined} agent - live Agent instance.
 * @returns {number} pending inbox message count.
 */
export function countAgentPendingInbox(agent) {
  if (!agent || typeof agent !== 'object') return 0;
  const nextTurn = Array.isArray(agent.inbox?.nextTurn) ? agent.inbox.nextTurn.length : 0;
  const nextStep = Array.isArray(agent.inbox?.nextStep) ? agent.inbox.nextStep.length : 0;
  return nextTurn + nextStep;
}

/**
 * Check whether a live in-memory Agent object currently has active or queued work.
 * @param {object | null | undefined} agent - live Agent instance.
 * @returns {boolean} true when running or holding queued turn/step messages.
 */
export function isLiveAgentBusy(agent) {
  if (!agent || typeof agent !== 'object') return false;
  if (agent.status === 'running' || agent.idle === false || agent.active === true) return true;
  if (countAgentPendingInbox(agent) > 0) return true;
  return false;
}

/**
 * Capture an identity snapshot (object references + canonical IDs) of descendant agents
 * so same-count member replacements are detected across async boundaries (W3/F1).
 * @param {object[]} descendants - descendant agent instances.
 * @returns {{ count: number, refs: Set<object>, ids: Set<string> }}
 */
export function descendantIdentitySnapshot(descendants) {
  const refs = new Set();
  const ids = new Set();
  if (Array.isArray(descendants)) {
    for (const child of descendants) {
      if (!child || typeof child !== 'object') continue;
      refs.add(child);
      const cid = child?.session?.id ?? child?.id ?? null;
      if (typeof cid === 'string' && cid.trim() !== '') ids.add(cid.trim());
    }
  }
  return { count: refs.size, refs, ids };
}

/**
 * Compare two descendant identity snapshots for exact membership equality.
 * @param {{ count: number, refs: Set<object>, ids: Set<string> } | null | undefined} before
 * @param {{ count: number, refs: Set<object>, ids: Set<string> } | null | undefined} after
 * @returns {boolean} true only when both snapshots contain the exact same members.
 */
export function sameDescendantIdentity(before, after) {
  if (!before || !after) return false;
  if (before.count !== after.count || before.ids.size !== after.ids.size) return false;
  for (const ref of before.refs) {
    if (!after.refs.has(ref)) return false;
  }
  for (const id of before.ids) {
    if (!after.ids.has(id)) return false;
  }
  return true;
}

/**
 * Resolve all live descendant agents (subagents / teammates and grandchildren)
 * owned by any of the supplied root session ids or root Agent instances.
 * @param {object | null | undefined} agents - native AgentRegistry (`list`, optional `isOwnedBy`).
 * @param {{ rootSessionIds?: Iterable<string>, rootAgents?: Iterable<object> }} [roots] - root identities.
 * @returns {object[]} live descendant Agent instances (excluding the roots themselves).
 */
export function collectDescendantAgents(agents, { rootSessionIds = [], rootAgents = [] } = {}) {
  if (!agents || typeof agents.list !== 'function') return [];
  let liveList;
  try {
    liveList = agents.list();
  } catch {
    return [];
  }
  if (!Array.isArray(liveList) || liveList.length === 0) return [];

  const ancestorIds = new Set();
  const ancestorAgents = new Set();
  const rootAgentSet = new Set();
  const rootIdSet = new Set();

  for (const id of rootSessionIds) {
    if (typeof id === 'string' && id.trim() !== '') {
      ancestorIds.add(id.trim());
      rootIdSet.add(id.trim());
    }
  }
  for (const agent of rootAgents) {
    if (!agent || typeof agent !== 'object') continue;
    ancestorAgents.add(agent);
    rootAgentSet.add(agent);
    const sid = agent?.session?.id ?? agent?.id ?? null;
    if (typeof sid === 'string' && sid.trim() !== '') {
      ancestorIds.add(sid.trim());
      rootIdSet.add(sid.trim());
    }
  }
  if (ancestorIds.size === 0 && ancestorAgents.size === 0) return [];

  const descendants = [];
  const seen = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of liveList) {
      if (!candidate || typeof candidate !== 'object') continue;
      if (rootAgentSet.has(candidate) || seen.has(candidate)) continue;
      const cid = candidate?.session?.id ?? candidate?.id ?? null;
      if (typeof cid === 'string' && rootIdSet.has(cid)) continue;

      let matched = false;
      if (typeof agents.isOwnedBy === 'function' && typeof cid === 'string' && cid !== '') {
        for (const owner of ancestorAgents) {
          try {
            if (agents.isOwnedBy(cid, owner) === true) {
              matched = true;
              break;
            }
          } catch {
            // Fall through to header/parent checks.
          }
        }
      }
      if (!matched) {
        const parentAgent = candidate?.parent ?? null;
        if (parentAgent && ancestorAgents.has(parentAgent)) matched = true;
      }
      if (!matched) {
        const parentIds = [
          candidate?.session?.header?.parentSession,
          candidate?.session?.header?.parentSessionId,
          candidate?.parentSessionId,
          candidate?.parent?.session?.id,
          candidate?.parent?.id,
        ];
        for (const pid of parentIds) {
          if (typeof pid === 'string' && ancestorIds.has(pid)) {
            matched = true;
            break;
          }
        }
      }
      if (matched) {
        seen.add(candidate);
        descendants.push(candidate);
        ancestorAgents.add(candidate);
        if (typeof cid === 'string' && cid.trim() !== '') ancestorIds.add(cid.trim());
        changed = true;
      }
    }
  }
  return descendants;
}

/**
 * Passively probe one known `sessionId` without waking cold storage into a live Agent.
 * @param {object} input - `sessionId`, `agents`, `sessionController`, `autoResumeView`, `timeoutMs`.
 * @returns {Promise<{ state: 'active'|'idle'|'missing'|'unknown', nativeStatus?: string, source: string, reason?: string }>}
 */
export async function probePassiveSessionActivity({
  sessionId,
  agents,
  sessionController,
  autoResumeView,
  timeoutMs = 500,
}) {
  const resumeItem = autoResumeView?.itemsBySession?.get(sessionId) ?? null;
  if (resumeItem && PENDING_RESUME_STATUSES.has(resumeItem.status)) {
    return {
      state: 'active',
      nativeStatus: resumeItem.status,
      source: 'session-auto-resume',
    };
  }

  const hasAgentsGet = typeof agents?.get === 'function';
  const hasFakeAgentsMap = sessionController?.agents instanceof Map;
  const liveAgent = hasAgentsGet
    ? agents.get(sessionId)
    : (hasFakeAgentsMap ? sessionController.agents.get(sessionId) : undefined);

  if (isLiveAgentBusy(liveAgent)) {
    return {
      state: 'active',
      nativeStatus: 'running',
      source: 'live-agent',
    };
  }

  if (typeof sessionController?.state === 'function') {
    try {
      const st = await sessionController.state({ sessionId }, AbortSignal.timeout(timeoutMs));
      if (st === null || typeof st !== 'object') {
        return { state: 'unknown', reason: 'session-state-malformed', source: 'session-controller-state' };
      }
      const hasPendingInput = Array.isArray(st.pendingInput) && st.pendingInput.length > 0;
      const hasQueue = Array.isArray(st.queue) && st.queue.length > 0;
      if (st.running === true || hasQueue || hasPendingInput) {
        return {
          state: 'active',
          nativeStatus: hasPendingInput ? 'pending-input' : 'running',
          source: 'session-controller-state',
        };
      }
      if (autoResumeView?.available === true && autoResumeView?.ok === false) {
        return { state: 'unknown', reason: autoResumeView.reason, source: 'session-auto-resume' };
      }
      return { state: 'idle', nativeStatus: 'idle', source: 'session-controller-state' };
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : '';
      if (code === 'session/not-found' || error?.name === 'ApiSessionNotFound') {
        return { state: 'missing', nativeStatus: 'not-found', source: 'session-controller-state' };
      }
      return { state: 'unknown', reason: 'session-state-read-failed', source: 'session-controller-state' };
    }
  }

  if (autoResumeView?.available === true && autoResumeView?.ok === false) {
    return { state: 'unknown', reason: autoResumeView.reason, source: 'session-auto-resume' };
  }

  if (hasAgentsGet || hasFakeAgentsMap) {
    return {
      state: 'idle',
      nativeStatus: liveAgent ? 'idle' : 'dormant',
      source: 'live-agent-registry',
    };
  }

  if (resumeItem?.status === 'resumed') {
    return { state: 'unknown', reason: 'resumed-without-live-probe', source: 'session-auto-resume' };
  }

  return { state: 'unknown', reason: 'passive-session-probe-unavailable', source: 'none' };
}

/**
 * Single unified stop-proof & passive quiescence evaluator (W3 / §4.4).
 * Shared by both `agent-runner` live stop confirmation/recheck and `JobEngine`
 * shared-mode final check & post-restart reconciliation.
 *
 * Always samples live root, descendant identity set (catching same-count member
 * replacement), pending inbox queues, and optional activity sequence BOTH BEFORE
 * AND AFTER every async probe so late activity during controller/auto-resume awaits
 * invalidates the proof instead of confirming quiescent.
 * @param {object} options
 * @returns {Promise<{
 *   ok: boolean,
 *   invalidated: boolean,
 *   reason: string,
 *   activeRoot: boolean,
 *   activeSubagentIds: string[],
 *   pendingInboxCount: number,
 *   finalDescendants: object[],
 *   descendantSnapshot: { count: number, refs: Set<object>, ids: Set<string> },
 *   passiveBlockReason: string | null,
 *   seqAfter: number | null,
 * }>}
 */
export async function evaluateNativeQuiescenceProof({
  rootSessionId = null,
  rootAgent = null,
  agents = null,
  sessionController = null,
  sessionAutoResume = null,
  discoverDescendants = null,
  getActivitySeq = null,
  passiveTimeoutMs = 500,
} = {}) {
  const controller = resolveAccessor(sessionController);
  const autoResume = resolveAccessor(sessionAutoResume);
  const normalizedRootId = typeof rootSessionId === 'string' && rootSessionId.trim() !== ''
    ? rootSessionId.trim()
    : null;

  const resolveRoot = () => {
    if (rootAgent && typeof rootAgent === 'object') return rootAgent;
    if (!normalizedRootId) return null;
    if (typeof agents?.get === 'function') return agents.get(normalizedRootId) ?? null;
    if (controller?.agents instanceof Map) return controller.agents.get(normalizedRootId) ?? null;
    return null;
  };

  const sampleLive = () => {
    const root = resolveRoot();
    const descendants = typeof discoverDescendants === 'function'
      ? discoverDescendants(root)
      : collectDescendantAgents(agents, {
        rootSessionIds: normalizedRootId ? [normalizedRootId] : [],
        rootAgents: root ? [root] : [],
      });
    const activeRoot = isLiveAgentBusy(root);
    const activeSubagentIds = descendants
      .filter((c) => isLiveAgentBusy(c))
      .map((c) => c?.session?.id ?? c?.id ?? 'unknown-subagent');
    const pendingInboxCount = countAgentPendingInbox(root)
      + descendants.reduce((sum, c) => sum + countAgentPendingInbox(c), 0);
    const seq = typeof getActivitySeq === 'function' ? getActivitySeq() : null;
    return {
      root,
      descendants,
      descendantSnapshot: descendantIdentitySnapshot(descendants),
      activeRoot,
      activeSubagentIds,
      pendingInboxCount,
      seq,
    };
  };

  const before = sampleLive();
  let passiveBlockReason = null;

  if (!before.activeRoot && before.activeSubagentIds.length === 0 && before.pendingInboxCount === 0
    && (controller !== null || autoResume !== null)) {
    try {
      const autoResumeView = await readAutoResumeSnapshot(autoResume);
      if (autoResume !== null && autoResumeView.available === true && autoResumeView.ok === false) {
        passiveBlockReason = `passive-probe-unknown:${autoResumeView.reason ?? 'auto-resume-unreadable'}`;
      }
      if (passiveBlockReason === null) {
        const idsToProbe = [
          normalizedRootId,
          before.root?.session?.id ?? null,
          before.root?.id ?? null,
          ...before.descendants.map((c) => c?.session?.id ?? c?.id).filter(Boolean),
        ];
        for (const sid of new Set(idsToProbe.filter((id) => typeof id === 'string' && id !== ''))) {
          const probe = await probePassiveSessionActivity({
            sessionId: sid,
            agents,
            sessionController: controller,
            autoResumeView,
            timeoutMs: passiveTimeoutMs,
          });
          if (probe.state === 'active') {
            passiveBlockReason = `passive-probe-active:${probe.source}:${probe.nativeStatus ?? 'active'}`;
            break;
          }
          if (probe.state === 'unknown' && probe.reason !== 'passive-session-probe-unavailable') {
            passiveBlockReason = `passive-probe-unknown:${probe.source}:${probe.reason ?? 'unknown'}`;
            break;
          }
        }
      }
    } catch (error) {
      const msg = typeof error?.message === 'string' ? error.message.slice(0, 120) : 'error';
      passiveBlockReason = `passive-probe-error:${msg}`;
    }
  }

  // Re-sample live root, descendants (exact identity set), inbox queues, and activitySeq
  // AFTER all async probes so any event/message/spawn/replacement invalidates the proof.
  const after = sampleLive();
  const seqChanged = before.seq !== null && after.seq !== before.seq;
  const descendantsChanged = !sameDescendantIdentity(before.descendantSnapshot, after.descendantSnapshot);
  const rootChanged = before.root !== after.root;
  const finalActiveRoot = before.activeRoot || after.activeRoot;
  const finalActiveSubagentIds = [...new Set([...before.activeSubagentIds, ...after.activeSubagentIds])];
  const finalPendingInboxCount = Math.max(before.pendingInboxCount, after.pendingInboxCount);
  const liveChanged = (!before.activeRoot && after.activeRoot)
    || (before.activeSubagentIds.length === 0 && after.activeSubagentIds.length > 0)
    || (before.pendingInboxCount === 0 && after.pendingInboxCount > 0);
  const invalidated = seqChanged || descendantsChanged || rootChanged || liveChanged;

  const ok = !finalActiveRoot
    && finalActiveSubagentIds.length === 0
    && finalPendingInboxCount === 0
    && passiveBlockReason === null
    && !invalidated;

  const reason = ok
    ? 'quiescent'
    : (finalActiveRoot
      ? 'root-agent-still-active'
      : finalActiveSubagentIds.length > 0
        ? 'subagents-still-active'
        : finalPendingInboxCount > 0
          ? 'inbox-not-empty'
          : passiveBlockReason !== null
            ? passiveBlockReason
            : invalidated
              ? 'stop-proof-invalidated-by-late-activity'
              : 'stop-unconfirmed');

  return {
    ok,
    invalidated,
    reason,
    activeRoot: finalActiveRoot,
    activeSubagentIds: finalActiveSubagentIds,
    pendingInboxCount: finalPendingInboxCount,
    finalDescendants: after.descendants,
    descendantSnapshot: after.descendantSnapshot,
    passiveBlockReason,
    seqAfter: after.seq,
  };
}

async function hasOperatorRetirement(executionControl, taskId) {
  if (!executionControl || typeof executionControl.read !== 'function' || typeof taskId !== 'string') {
    return false;
  }
  try {
    return await executionControl.read((state) => {
      const requests = state?.requests;
      if (!requests || typeof requests !== 'object') return false;
      return Object.values(requests).some((entry) => entry?.taskId === taskId && Boolean(entry?.resolution));
    });
  } catch {
    return false;
  }
}

/**
 * Inspect whether any prior or resumed native DSH session for `sourcePath` is
 * still running, queued/awaiting native auto-resume, or in an unverified
 * `interrupted` state.
 * @param {object} deps - engine/runner dependencies (`history`, `sessionStore`, `agents`, `sessionController`, `sessionAutoResume`, `executionControl`).
 * @param {object} options - `sourcePath`, optional `selfTaskId`, `selfSessionId`, `targetContinuationSessionId`, `targetContinuationTaskId`.
 * @returns {Promise<{ ok: true, status: string } | { ok: false, code: string, message: string, details: object }>}
 */
export async function inspectWorkspaceNativeActivity(deps, options = {}) {
  const sourcePath = options.sourcePath;
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') {
    return { ok: true, status: 'clear' };
  }
  const selfTaskId = typeof options.selfTaskId === 'string' ? options.selfTaskId : null;
  const selfSessionId = typeof options.selfSessionId === 'string' ? options.selfSessionId : null;
  const sessionController = resolveAccessor(deps?.sessionController);
  const autoResume = resolveAccessor(deps?.sessionAutoResume);
  const agents = deps?.agents ?? null;

  /** @type {Map<string, { sessionId: string, taskIds: string[], interrupted: boolean }>} */
  const candidates = new Map();
  const unmappedInterruptedTaskIds = [];
  let historyReadFailed = false;

  const addCandidate = (sessionId, taskId, interrupted) => {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return;
    if (selfSessionId !== null && sessionId === selfSessionId) return;
    const existing = candidates.get(sessionId);
    if (existing) {
      if (taskId && !existing.taskIds.includes(taskId)) existing.taskIds.push(taskId);
      if (interrupted) existing.interrupted = true;
      return;
    }
    candidates.set(sessionId, {
      sessionId,
      taskIds: taskId ? [taskId] : [],
      interrupted: Boolean(interrupted),
    });
  };

  if (typeof options.targetContinuationSessionId === 'string' && options.targetContinuationSessionId !== '') {
    addCandidate(options.targetContinuationSessionId, options.targetContinuationTaskId ?? null, false);
  }

  if (typeof deps?.history?.load === 'function') {
    let rows = null;
    try {
      rows = await deps.history.load();
    } catch {
      historyReadFailed = true;
    }
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        if (selfTaskId !== null && row.taskId === selfTaskId) continue;
        // A native process writes its actual cwd. Two leases on different
        // slots of the same SOURCE must not block each other.
        const target = row.isolation === 'isolated' && (row.executionWorkspacePath || row.placement?.slotPath || row.executionPathDigest)
          ? { path: row.executionWorkspacePath ?? row.placement?.slotPath, digest: row.executionPathDigest }
          : { path: row.sourcePath, digest: row.sourcePathDigest };
        if (!recordedDirectoryIs(target, sourcePath)) continue;

        const isInterrupted = row.state === 'interrupted'
          || row.stopUnconfirmed === true
          || row.nativeStopped === false
          || row.cleanupError?.code === 'JOB_NATIVE_NOT_STOPPED';
        if (isInterrupted && await hasOperatorRetirement(deps?.executionControl, row.taskId)) {
          continue;
        }
        let sessionId = typeof row.execution?.conversation?.sessionId === 'string'
          && row.execution.conversation.sessionId.trim() !== ''
          ? row.execution.conversation.sessionId.trim()
          : null;
        if (sessionId === null && typeof row.sessionId === 'string' && row.sessionId.trim()) {
          sessionId = row.sessionId.trim();
        }
        if (sessionId === null && typeof row.taskId === 'string' && typeof deps?.sessionStore?.get === 'function') {
          try {
            const mapped = await deps.sessionStore.get(row.taskId);
            if (typeof mapped?.sessionId === 'string' && mapped.sessionId.trim() !== '') {
              sessionId = mapped.sessionId.trim();
            }
          } catch {
            if (isInterrupted) unmappedInterruptedTaskIds.push(row.taskId);
          }
        }
        if (sessionId !== null) {
          addCandidate(sessionId, row.taskId ?? null, isInterrupted);
        } else if (isInterrupted && (row.interruptedFrom === 'running' || row.phase === 'submission-unconfirmed')) {
          unmappedInterruptedTaskIds.push(row.taskId);
        }
      }
    }
  }

  if (typeof agents?.list === 'function') {
    try {
      const liveList = agents.list();
      if (Array.isArray(liveList)) {
        for (const live of liveList) {
          const sid = live?.session?.id ?? live?.id ?? null;
          const cwd = live?.session?.header?.cwd ?? null;
          if (typeof sid === 'string' && sid !== '' && typeof cwd === 'string' && sameSessionPath(cwd, sourcePath)) {
            addCandidate(sid, null, false);
          }
        }
        // Include live descendant subagents/teammates of any candidate session even when
        // their own header cwd is missing or points to a subdirectory (P0-01).
        const rootIds = [...candidates.keys()];
        const rootAgents = [];
        if (typeof agents.get === 'function') {
          for (const id of rootIds) {
            const found = agents.get(id);
            if (found) rootAgents.push(found);
          }
        }
        const descendants = collectDescendantAgents(agents, { rootSessionIds: rootIds, rootAgents });
        for (const child of descendants) {
          const cid = child?.session?.id ?? child?.id ?? null;
          if (typeof cid !== 'string' || cid === '') continue;
          const parentId = child?.session?.header?.parentSession
            ?? child?.session?.header?.parentSessionId
            ?? child?.parent?.session?.id
            ?? child?.parent?.id
            ?? null;
          const parentCandidate = typeof parentId === 'string' ? candidates.get(parentId) : null;
          addCandidate(cid, parentCandidate?.taskIds?.[0] ?? null, parentCandidate?.interrupted ?? false);
        }
      }
    } catch {
      // Optional live listing failure falls back to per-session probes below.
    }
  }

  if (historyReadFailed && autoResume !== null) {
    return {
      ok: false,
      code: NATIVE_RESUME_CODES.stateUnknown,
      message: 'interrupted task history could not be read while DSH session auto-resume is active; '
        + 'verify native sessions in DSH Desktop are idle before dispatching to this repository',
      details: {
        verification: 'unknown',
        reason: 'history-read-failed',
        recoveryAction: 'confirm-native-session-idle-in-dsh',
      },
    };
  }

  if (candidates.size === 0 && unmappedInterruptedTaskIds.length === 0) {
    return { ok: true, status: 'clear' };
  }

  if (unmappedInterruptedTaskIds.length > 0) {
    return {
      ok: false,
      code: NATIVE_RESUME_CODES.stateUnknown,
      message: 'an interrupted task in this repository has no confirmed session state; '
        + 'inspect DSH Desktop to confirm no native session is still running or awaiting auto-resume, '
        + 'then retire or clean the interrupted task record before starting new work',
      details: {
        verification: 'unknown',
        reason: 'interrupted-session-identity-unconfirmed',
        interruptedTaskIds: unmappedInterruptedTaskIds.slice(0, 8),
        recoveryAction: 'inspect-dsh-session-then-retire-or-clean-record',
      },
    };
  }

  const autoResumeView = await readAutoResumeSnapshot(autoResume);

  for (const candidate of candidates.values()) {
    const probe = await probePassiveSessionActivity({
      sessionId: candidate.sessionId,
      agents,
      sessionController,
      autoResumeView,
    });
    if (probe.state === 'active') {
      const taskHint = candidate.taskIds[0] ?? null;
      const statusText = probe.nativeStatus === 'awaiting-decision'
        ? 'awaiting a session recovery decision in DSH Desktop'
        : probe.nativeStatus === 'queued' || probe.nativeStatus === 'resuming'
          ? `queued or resuming via DSH session auto-resume (${probe.nativeStatus})`
          : `still active in DSH (${probe.nativeStatus ?? 'running'})`;
      return {
        ok: false,
        code: NATIVE_RESUME_CODES.sessionActive,
        message: `a previous DSH session for this repository is ${statusText}; `
          + 'inspect or settle the original session in DSH Desktop before starting or continuing work in the same checkout',
        details: {
          nativeStatus: probe.nativeStatus ?? 'running',
          detectionSource: probe.source,
          ...(taskHint === null ? {} : { conflictingTaskId: taskHint }),
          interruptedRecord: candidate.interrupted,
          recoveryAction: 'inspect-or-stop-original-dsh-session',
        },
      };
    }
    if (candidate.interrupted && probe.state === 'unknown') {
      return {
        ok: false,
        code: NATIVE_RESUME_CODES.stateUnknown,
        message: 'an interrupted task in this repository could not be verified as idle in DSH '
          + `(${probe.reason ?? 'unknown'}); inspect the original session in DSH Desktop and confirm it has stopped before dispatching`,
        details: {
          verification: 'unknown',
          reason: probe.reason ?? 'unknown',
          ...(candidate.taskIds[0] ? { interruptedTaskId: candidate.taskIds[0] } : {}),
          recoveryAction: 'confirm-native-session-idle-in-dsh',
        },
      };
    }
  }

  return { ok: true, status: 'quiescent' };
}
