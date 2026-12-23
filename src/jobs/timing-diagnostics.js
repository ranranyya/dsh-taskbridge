// Lightweight task and chain phase-timing diagnostics (P2-02).
//
// Strictly derived from already-recorded timestamps and events:
//  - No background polling, no extra model queries, no full command logs.
//  - Overlapping execution windows use interval union (never double-counted) and
//    emit an explicit `overlapWarning: true`.
//  - Native Auto Review time is tracked as a nested sub-item inside execution
//    (`nestedInExecution: true`), never added on top of Worker execution time.
//  - Awaiting-host-review duration is tracked separately from model/Worker time.
//  - Pre-start rejections (`blockedBeforeStart`) are counted separately from
//    `actualStarts`.
//  - Missing timestamps remain `null` (rendered as "未知"), never fabricated as 0.

function finiteTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Merge `[start, end]` intervals into a non-overlapping union and detect overlaps.
 * @param {Array<[number, number]>} intervals - raw intervals.
 * @returns {{ merged: Array<[number, number]>, totalMs: number, overlapMs: number, hasOverlap: boolean }}
 */
export function mergeTimeIntervals(intervals) {
  const valid = (Array.isArray(intervals) ? intervals : [])
    .filter((entry) => Array.isArray(entry) && Number.isFinite(entry[0]) && Number.isFinite(entry[1]) && entry[1] >= entry[0])
    .map(([start, end]) => [start, end])
    .sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  if (valid.length === 0) {
    return { merged: [], totalMs: 0, overlapMs: 0, hasOverlap: false };
  }
  const merged = [valid[0].slice()];
  let overlapMs = 0;
  let hasOverlap = false;
  for (let i = 1; i < valid.length; i += 1) {
    const [start, end] = valid[i];
    const current = merged[merged.length - 1];
    if (start < current[1]) {
      hasOverlap = true;
      overlapMs += Math.min(end, current[1]) - start;
      if (end > current[1]) current[1] = end;
    } else if (start === current[1]) {
      if (end > current[1]) current[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  const totalMs = merged.reduce((sum, [start, end]) => sum + (end - start), 0);
  return { merged, totalMs, overlapMs, hasOverlap };
}

function extractNativeReviewMs(task) {
  const nr = task?.execution?.nativeReview ?? task?.permission?.nativeReview ?? null;
  if (!nr || typeof nr !== 'object') return null;
  const direct = finiteNonNegative(nr.durationMs);
  if (direct !== null) return direct;
  if (Array.isArray(nr.events) && nr.events.length > 0) {
    const durations = nr.events.map((ev) => finiteNonNegative(ev?.durationMs)).filter((v) => v !== null);
    if (durations.length > 0) return durations.reduce((sum, v) => sum + v, 0);
  }
  return null;
}

const PRE_START_PHASES = new Set(['created', 'workspace', 'authorization', 'settings', 'providers', 'preflight']);

/**
 * Summarize timing and lifecycle counters for a single task record.
 * @param {object | null} task - task view or persisted history row.
 * @returns {object} bounded timing summary (null values mean "未知").
 */
export function summarizeTaskTiming(task) {
  if (!task || typeof task !== 'object') {
    return {
      taskId: null,
      started: false,
      blockedBeforeStart: false,
      isRework: false,
      createdAt: null,
      startedAt: null,
      endedAt: null,
      closedAt: null,
      totalWallClockMs: null,
      workerExecutionMs: null,
      nativeReviewMs: null,
      nativeReviewNestedInExecution: true,
      awaitingHostReviewMs: null,
      recoveryOverheadMs: null,
      missingFields: ['task'],
      usage: null,
      costEstimated: false,
    };
  }

  const createdAt = finiteTimestamp(task.createdAt);
  const startedAt = finiteTimestamp(task.startedAt ?? task.execution?.startedAt ?? task.activity?.startedAt);
  const endedAt = finiteTimestamp(task.endedAt ?? task.execution?.endedAt ?? task.activity?.finalizedAt);
  const acceptedAt = finiteTimestamp(task.hostAcceptance?.acceptedAt);
  const stopConfirmedAt = finiteTimestamp(task.executionControl?.stopConfirmedAt ?? task.stopConfirmedAt);
  const closedAt = acceptedAt ?? endedAt;

  const hasExecutionSignal = Boolean(
    startedAt !== null
    || task.execution?.conversation?.sessionId
    || (typeof task.activity?.events === 'number' && task.activity.events > 0)
    || task.state === 'running'
    || task.state === 'awaiting-host-review'
    || task.state === 'awaiting-host-verification',
  );
  const blockedBeforeStart = task.blockedBeforeStart === true
    || (!hasExecutionSignal && (
      task.state === 'failed'
      || task.state === 'cancelled'
      || PRE_START_PHASES.has(task.phase)
    ));
  const started = hasExecutionSignal && !blockedBeforeStart;
  const isRework = typeof task.continueFromTaskId === 'string' && task.continueFromTaskId.trim() !== '';

  const missingFields = [];
  if (started && startedAt === null) missingFields.push('startedAt');
  if (started && endedAt === null) missingFields.push('endedAt');

  const workerExecutionMs = started && startedAt !== null && endedAt !== null && endedAt >= startedAt
    ? endedAt - startedAt
    : null;

  const rawNativeReviewMs = extractNativeReviewMs(task);
  const nativeReviewMs = rawNativeReviewMs === null
    ? null
    : (workerExecutionMs !== null ? Math.min(rawNativeReviewMs, workerExecutionMs) : rawNativeReviewMs);
  if (started && nativeReviewMs === null && (task.reviewPolicy === 'auto' || task.execution?.nativeReview?.autoReview === true)) {
    missingFields.push('nativeReviewDuration');
  }

  const awaitingHostReviewMs = endedAt !== null && acceptedAt !== null && acceptedAt >= endedAt
    ? acceptedAt - endedAt
    : null;
  if (task.state === 'awaiting-host-review' && acceptedAt === null) {
    missingFields.push('hostReviewClosedAt');
  }

  const recoveryOverheadMs = endedAt !== null && stopConfirmedAt !== null && stopConfirmedAt >= endedAt
    ? stopConfirmedAt - endedAt
    : null;

  const anchorStart = startedAt ?? (blockedBeforeStart ? createdAt : null);
  const anchorEnd = closedAt ?? (stopConfirmedAt !== null && endedAt !== null ? Math.max(stopConfirmedAt, endedAt) : endedAt);
  const totalWallClockMs = anchorStart !== null && anchorEnd !== null && anchorEnd >= anchorStart
    ? anchorEnd - anchorStart
    : null;

  return {
    taskId: typeof task.taskId === 'string' ? task.taskId : null,
    started,
    blockedBeforeStart,
    isRework,
    createdAt,
    startedAt,
    endedAt,
    closedAt,
    stopConfirmedAt,
    totalWallClockMs,
    workerExecutionMs,
    nativeReviewMs,
    nativeReviewNestedInExecution: true,
    awaitingHostReviewMs,
    recoveryOverheadMs,
    missingFields,
    usage: task.execution?.usage ?? null,
    costEstimated: false,
  };
}

/**
 * Summarize timing, rework, overlap, and attempt counts across a task chain.
 * @param {object[]} tasks - tasks belonging to one chain (ordered or unordered).
 * @param {object} [options] - optional `{ blockedSubmissions?: number }`.
 * @returns {object} chain-level P2-02 breakdown.
 */
export function summarizeChainTiming(tasks, options = {}) {
  const list = Array.isArray(tasks) ? tasks.filter((item) => item && typeof item === 'object') : [];
  const extraBlocked = Number.isInteger(options.blockedSubmissions) && options.blockedSubmissions > 0
    ? options.blockedSubmissions
    : 0;

  const perTask = list.map((task) => ({ task, summary: summarizeTaskTiming(task) }));
  perTask.sort((a, b) => {
    const aTime = a.summary.startedAt ?? a.summary.createdAt ?? Number.MAX_SAFE_INTEGER;
    const bTime = b.summary.startedAt ?? b.summary.createdAt ?? Number.MAX_SAFE_INTEGER;
    return aTime - bTime;
  });

  const submissions = perTask.length + extraBlocked;
  const actualStarts = perTask.filter((entry) => entry.summary.started).length;
  const blockedBeforeStart = perTask.filter((entry) => entry.summary.blockedBeforeStart).length + extraBlocked;
  let startedOrdinal = 0;
  const reworkTaskIds = new Set();
  for (const entry of perTask) {
    if (entry.summary.started) {
      if (entry.summary.isRework || startedOrdinal > 0) {
        reworkTaskIds.add(entry);
      }
      startedOrdinal += 1;
    } else if (entry.summary.isRework) {
      reworkTaskIds.add(entry);
    }
  }
  const reworkRounds = reworkTaskIds.size;

  const execIntervalsRaw = [];
  const reworkIntervalsRaw = [];
  const hostReviewIntervalsRaw = [];
  const recoveryIntervalsRaw = [];
  const missingSet = new Set();

  let earliestStart = null;
  let latestClose = null;
  let nativeReviewSum = 0;
  let hasNativeReview = false;

  for (let i = 0; i < perTask.length; i += 1) {
    const { task, summary } = perTask[i];
    for (const field of summary.missingFields) missingSet.add(field);
    if (summary.started) {
      if (summary.startedAt !== null && (earliestStart === null || summary.startedAt < earliestStart)) {
        earliestStart = summary.startedAt;
      }
      const endCandidate = summary.closedAt ?? summary.stopConfirmedAt ?? summary.endedAt;
      if (endCandidate !== null && (latestClose === null || endCandidate > latestClose)) {
        latestClose = endCandidate;
      }
      if (summary.startedAt !== null && summary.endedAt !== null && summary.endedAt >= summary.startedAt) {
        execIntervalsRaw.push([summary.startedAt, summary.endedAt]);
        if (reworkTaskIds.has(perTask[i])) {
          reworkIntervalsRaw.push([summary.startedAt, summary.endedAt]);
        }
      }
    }
    if (summary.nativeReviewMs !== null) {
      hasNativeReview = true;
      nativeReviewSum += summary.nativeReviewMs;
    }
    if (summary.endedAt !== null && summary.closedAt !== null && summary.closedAt > summary.endedAt
      && finiteTimestamp(task.hostAcceptance?.acceptedAt) !== null) {
      hostReviewIntervalsRaw.push([summary.endedAt, task.hostAcceptance.acceptedAt]);
    }
    if (summary.endedAt !== null && summary.stopConfirmedAt !== null && summary.stopConfirmedAt >= summary.endedAt) {
      recoveryIntervalsRaw.push([summary.endedAt, summary.stopConfirmedAt]);
    }
    if (i > 0 && (perTask[i - 1].task.state === 'failed' || perTask[i - 1].task.state === 'cancelled')) {
      const prevEnd = perTask[i - 1].summary.endedAt;
      const nextStart = summary.startedAt;
      if (prevEnd !== null && nextStart !== null && nextStart >= prevEnd) {
        recoveryIntervalsRaw.push([prevEnd, nextStart]);
      }
    }
  }

  const execUnion = mergeTimeIntervals(execIntervalsRaw);
  const reworkUnion = mergeTimeIntervals(reworkIntervalsRaw);
  const hostReviewUnion = mergeTimeIntervals(hostReviewIntervalsRaw);
  const recoveryUnion = mergeTimeIntervals(recoveryIntervalsRaw);

  const workerExecutionMs = execIntervalsRaw.length > 0 ? execUnion.totalMs : null;
  const nativeReviewMs = hasNativeReview
    ? (workerExecutionMs !== null ? Math.min(nativeReviewSum, workerExecutionMs) : nativeReviewSum)
    : null;
  const awaitingHostReviewMs = hostReviewIntervalsRaw.length > 0 ? hostReviewUnion.totalMs : null;
  const reworkExecutionMs = reworkRounds === 0
    ? 0
    : (reworkIntervalsRaw.length > 0 ? reworkUnion.totalMs : null);
  const recoveryOverheadMs = recoveryIntervalsRaw.length > 0 ? recoveryUnion.totalMs : null;
  const totalWallClockMs = earliestStart !== null && latestClose !== null && latestClose >= earliestStart
    ? latestClose - earliestStart
    : null;

  return {
    counts: {
      submissions,
      actualStarts,
      blockedBeforeStart,
      reworkRounds,
      reworkAttempts: reworkRounds,
    },
    wallClock: {
      earliestStartAt: earliestStart,
      latestClosedAt: latestClose,
      totalWallClockMs,
    },
    phases: {
      workerExecutionMs,
      nativeReviewMs,
      nativeReviewNestedInExecution: true,
      awaitingHostReviewMs,
      awaitingHostReviewSeparateFromExecution: true,
      reworkExecutionMs,
      reworkNestedInExecution: true,
      recoveryOverheadMs,
    },
    overlapWarning: execUnion.hasOverlap,
    overlapMs: execUnion.overlapMs,
    missingFields: [...missingSet],
    usage: {
      executionUsage: perTask
        .filter((entry) => entry.summary.usage !== null)
        .map((entry) => ({ taskId: entry.summary.taskId, usage: entry.summary.usage })),
      hostBill: null,
      costEstimated: false,
    },
    rounds: perTask.map((entry) => entry.summary),
  };
}
