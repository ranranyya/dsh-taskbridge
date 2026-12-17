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

function resolveAccessor(source) {
  if (source === null || source === undefined) return null;
  if (typeof source === 'function') {
    try {
      return source() ?? null;
    } catch {
      return null;
    }
  }
  if (typeof source === 'object' && 'current' in source) {
    try {
      return source.current ?? null;
    } catch {
      return null;
    }
  }
  return typeof source === 'object' ? source : null;
}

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
 * Check whether a live in-memory Agent object currently has active or queued work.
 * @param {object | null | undefined} agent - live Agent instance.
 * @returns {boolean} true when running or holding queued turn/step messages.
 */
export function isLiveAgentBusy(agent) {
  if (!agent || typeof agent !== 'object') return false;
  if (agent.status === 'running' || agent.idle === false) return true;
  if (Array.isArray(agent.inbox?.nextTurn) && agent.inbox.nextTurn.length > 0) return true;
  if (Array.isArray(agent.inbox?.nextStep) && agent.inbox.nextStep.length > 0) return true;
  return false;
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

        const isInterrupted = row.state === 'interrupted';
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
