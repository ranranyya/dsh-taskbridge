// Deterministic, runtime-agnostic task continuation-chain & legacy-relation index.
//
// Zero Node-only imports so both the server planes and the browser bundle share
// identical relational rules:
//   1. `continueFromTaskId` links rectification rounds of ONE work item only;
//   2. Titles, timestamps, models and prompts are NEVER used to infer relationships;
//   3. Missing parents and corrupted continuation cycles are surfaced explicitly
//      and broken deterministically (earliest createdAt/taskId becomes root);
//   4. Legacy `planNodeId` / `parentNodeId` fields stay readable as metadata &
//      cleanup-protection edges without assembling an active multi-level plan tree.

const PATH_MASK_SEGMENT = 'masks-user-profile-segment';
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/u;
export const UNVERIFIED_PROJECT_KEY = 'unverified';

export function isMaskedPathString(value) {
  if (typeof value !== 'string') return false;
  return value.split(/[\\/]+/u).some((part) => part.trim() === PATH_MASK_SEGMENT);
}

export function normalizePathComparisonKey(value, options = {}) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || isMaskedPathString(trimmed)) return null;
  const stripped = trimmed.length > 1 ? trimmed.replace(/[\\/]+$/u, '') : trimmed;
  const caseInsensitive = options.caseInsensitive ?? /^[A-Za-z]:[\\/]/u.test(stripped);
  return caseInsensitive ? stripped.toLowerCase() : stripped;
}

function cleanRef(value, selfId = null) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === selfId) return null;
  return trimmed;
}

function shortTaskLabel(id) {
  if (typeof id !== 'string' || id === '') return 'unknown';
  const stripped = id.startsWith('task-') ? id.slice(5) : id;
  return stripped.slice(0, 8);
}

export function explicitContinuationOf(task) {
  if (!isObject(task)) return null;
  const selfId = typeof task.taskId === 'string' ? task.taskId.trim() : null;
  const direct = cleanRef(task.continueFromTaskId, selfId);
  if (direct !== null) return direct;
  return cleanRef(task.execution?.conversation?.continuedFromTaskId, selfId);
}

function taskRepoFacts(task) {
  const sourcePath = task?.sourcePath
    ?? (task?.isolation !== 'worktree' && (task?.isolation === 'shared' || task?.executionWorkspacePath == null)
      ? task?.workspacePath : null)
    ?? null;
  const masked = isMaskedPathString(sourcePath);
  const key = normalizePathComparisonKey(sourcePath);
  const rawDigest = task?.sourcePathDigest ?? task?.placement?.sourcePathDigest ?? null;
  const digest = isDigest(rawDigest) ? rawDigest : null;
  return { sourcePath, masked, key, digest, specified: key !== null || digest !== null || masked };
}

function sameConnectionIdentity(a, b) {
  const left = typeof a?.connectionId === 'string' && a.connectionId.trim() !== '' ? a.connectionId.trim() : null;
  const right = typeof b?.connectionId === 'string' && b.connectionId.trim() !== '' ? b.connectionId.trim() : null;
  if (left === null && right === null) return true;
  return left !== null && right !== null && left === right;
}

function sameRepoIdentity(a, b) {
  const left = taskRepoFacts(a);
  const right = taskRepoFacts(b);
  if (!left.specified && !right.specified) return true;
  if ((left.masked && left.digest === null) || (right.masked && right.digest === null)) return false;
  if (left.digest !== null && right.digest !== null) {
    if (left.digest !== right.digest) return false;
    if (left.key !== null && right.key !== null) return left.key === right.key;
    return true;
  }
  if (left.key !== null && right.key !== null) return left.key === right.key;
  return false;
}

/**
 * Return all taskIds in the same connected continuation chain as `anchorTaskId`
 * (ancestors, descendants, siblings) restricted to matching `connectionId` and
 * verified repository identity. Live pending tasks with `continueFromTaskId`
 * targeting the chain are included even before their `sourcePath` is populated.
 * @param {object[]} tasks
 * @param {string} anchorTaskId
 * @param {{ connectionId?: string | null, sourcePath?: string | null, sourcePathDigest?: string | null, sessionId?: string | null }} [scope]
 * @returns {Set<string>}
 */
export function connectedContinuationChainIds(tasks = [], anchorTaskId, scope = {}) {
  const result = new Set();
  if (typeof anchorTaskId !== 'string' || anchorTaskId.trim() === '') return result;
  const anchorId = anchorTaskId.trim();
  const byId = new Map();
  for (const row of Array.isArray(tasks) ? tasks : []) {
    if (!isObject(row) || typeof row.taskId !== 'string' || row.taskId.trim() === '') continue;
    const id = row.taskId.trim();
    if (!byId.has(id)) byId.set(id, row);
  }
  const scopeTask = {
    connectionId: scope.connectionId ?? byId.get(anchorId)?.connectionId ?? null,
    sourcePath: scope.sourcePath ?? byId.get(anchorId)?.sourcePath ?? null,
    sourcePathDigest: scope.sourcePathDigest ?? byId.get(anchorId)?.sourcePathDigest ?? null,
  };
  const inScope = (row) => {
    if (!sameConnectionIdentity(row, scopeTask)) return false;
    const repo = taskRepoFacts(row);
    // A pending live task whose sourcePath is not yet resolved during preflight
    // still belongs to the connection and may point into the chain via continueFromTaskId.
    if (!repo.specified && (row.state === 'pending' || row.state === 'running')) return true;
    return sameRepoIdentity(row, scopeTask);
  };

  const adj = new Map();
  const link = (a, b) => {
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a).add(b);
    adj.get(b).add(a);
  };
  const eligibleRows = [];
  for (const row of byId.values()) {
    if (!inScope(row)) continue;
    eligibleRows.push(row);
  }
  const eligibleIds = new Set(eligibleRows.map((r) => r.taskId.trim()));
  for (const row of eligibleRows) {
    const id = row.taskId.trim();
    const parent = explicitContinuationOf(row);
    if (parent !== null && (eligibleIds.has(parent) || parent === anchorId)) {
      link(id, parent);
    }
  }
  const anchorSessionId = typeof scope.sessionId === 'string' && scope.sessionId.trim() !== ''
    ? scope.sessionId.trim()
    : (byId.get(anchorId)?.execution?.sessionId ?? byId.get(anchorId)?.execution?.conversation?.sessionId ?? byId.get(anchorId)?.sessionId ?? null);
  if (typeof anchorSessionId === 'string' && anchorSessionId.trim() !== '') {
    const cleanSess = anchorSessionId.trim();
    for (const row of eligibleRows) {
      const s = row.execution?.sessionId ?? row.execution?.conversation?.sessionId ?? row.sessionId ?? null;
      if (typeof s === 'string' && s.trim() === cleanSess) {
        link(anchorId, row.taskId.trim());
      }
    }
  }

  const queue = [anchorId];
  result.add(anchorId);
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const next of adj.get(cur) ?? []) {
      if (!result.has(next)) {
        result.add(next);
        queue.push(next);
      }
    }
  }
  return result;
}

/**
 * Group flat task views into continuation chains using explicit `continueFromTaskId` only.
 * Enforces same `connectionId` and same verified repo identity; records all anomalies explicitly.
 * @param {object[]} tasks - live + archived task views.
 * @returns {object[]} ordered chains.
 */
export function groupContinuationChains(tasks = []) {
  const byId = new Map();
  for (const raw of Array.isArray(tasks) ? tasks : []) {
    if (!isObject(raw) || typeof raw.taskId !== 'string' || raw.taskId.trim() === '') continue;
    const taskId = raw.taskId.trim();
    if (!byId.has(taskId)) byId.set(taskId, raw);
  }

  const parentOf = new Map();
  const brokenByTask = new Map();
  const anomaliesByTask = new Map();
  const noteAnomaly = (taskId, entry) => {
    if (!anomaliesByTask.has(taskId)) anomaliesByTask.set(taskId, []);
    anomaliesByTask.get(taskId).push(entry);
  };
  for (const [taskId, task] of byId.entries()) {
    const rawCont = typeof task.continueFromTaskId === 'string' ? task.continueFromTaskId.trim() : '';
    if (rawCont !== '' && rawCont === taskId) {
      const info = { cycleTaskId: taskId, reason: 'cycle-broken' };
      brokenByTask.set(taskId, info);
      noteAnomaly(taskId, { taskId, targetTaskId: taskId, reason: 'cycle-broken' });
      continue;
    }
    const target = explicitContinuationOf(task);
    if (target === null) continue;
    const parentTask = byId.get(target);
    if (!parentTask) {
      const info = { missingTaskId: target, reason: 'missing-task' };
      brokenByTask.set(taskId, info);
      noteAnomaly(taskId, { taskId, targetTaskId: target, reason: 'missing-task' });
      continue;
    }
    if (!sameConnectionIdentity(task, parentTask)) {
      const info = { targetTaskId: target, reason: 'cross-connection' };
      brokenByTask.set(taskId, info);
      noteAnomaly(taskId, { taskId, targetTaskId: target, reason: 'cross-connection' });
      noteAnomaly(target, { taskId, targetTaskId: target, reason: 'cross-connection' });
      continue;
    }
    if (!sameRepoIdentity(task, parentTask)) {
      const info = { targetTaskId: target, reason: 'cross-repo' };
      brokenByTask.set(taskId, info);
      noteAnomaly(taskId, { taskId, targetTaskId: target, reason: 'cross-repo' });
      noteAnomaly(target, { taskId, targetTaskId: target, reason: 'cross-repo' });
      continue;
    }
    parentOf.set(taskId, target);
  }

  // Break cycles deterministically (earliest createdAt/taskId becomes root).
  const state = new Map();
  for (const startId of byId.keys()) {
    if ((state.get(startId) ?? 0) !== 0) continue;
    const trail = [];
    const indexInTrail = new Map();
    let cur = startId;
    while (cur !== null && cur !== undefined) {
      const st = state.get(cur) ?? 0;
      if (st === 2) break;
      if (st === 1) {
        const cycleStart = indexInTrail.get(cur) ?? 0;
        const cycleIds = trail.slice(cycleStart);
        cycleIds.sort((a, b) => compareTasksChronologically(byId.get(a), byId.get(b)));
        const chosenRoot = cycleIds[0];
        const brokenTarget = parentOf.get(chosenRoot);
        parentOf.delete(chosenRoot);
        brokenByTask.set(chosenRoot, { cycleTaskId: brokenTarget, reason: 'cycle-broken' });
        noteAnomaly(chosenRoot, { taskId: chosenRoot, targetTaskId: brokenTarget, reason: 'cycle-broken' });
        break;
      }
      state.set(cur, 1);
      indexInTrail.set(cur, trail.length);
      trail.push(cur);
      cur = parentOf.get(cur) ?? null;
    }
    for (const id of trail) state.set(id, 2);
  }

  const childrenOf = new Map();
  for (const [childId, pId] of parentOf.entries()) {
    if (!childrenOf.has(pId)) childrenOf.set(pId, []);
    childrenOf.get(pId).push(childId);
  }
  for (const list of childrenOf.values()) {
    list.sort((a, b) => compareTasksChronologically(byId.get(a), byId.get(b)));
  }

  const roots = [];
  for (const taskId of byId.keys()) {
    if (!parentOf.has(taskId)) roots.push(taskId);
  }
  roots.sort((a, b) => compareTasksChronologically(byId.get(a), byId.get(b)));

  const chains = [];
  for (const rootId of roots) {
    const rounds = [];
    let hasParallelContinuations = false;
    const collect = (id) => {
      const task = byId.get(id);
      rounds.push(task);
      const kids = childrenOf.get(id) ?? [];
      if (kids.length > 1) hasParallelContinuations = true;
      for (const kid of kids) collect(kid);
    };
    collect(rootId);

    const rootTask = rounds[0];
    const latestTask = rounds[rounds.length - 1];

    let planNodeId = null;
    let parentNodeId = null;
    let hierarchyMismatch = false;
    for (const r of rounds) {
      const rPlan = cleanRef(r.planNodeId, r.taskId);
      const rParent = cleanRef(r.parentNodeId, r.taskId);
      if (rPlan !== null) {
        if (planNodeId === null) planNodeId = rPlan;
        else if (planNodeId !== rPlan) hierarchyMismatch = true;
      }
      if (rParent !== null) {
        if (parentNodeId === null) parentNodeId = rParent;
        else if (parentNodeId !== rParent) hierarchyMismatch = true;
      }
    }

    const recordedTitle = firstNonEmptyTitle(rounds);
    const titleMissing = recordedTitle === null;
    const displayTitle = titleMissing ? `未记录标题 (${shortTaskLabel(rootId)})` : recordedTitle;
    const goalDescription = firstNonEmptyDescription(rounds, 'goalDescription');
    const latestReviewed = [...rounds].reverse().find((r) => acceptanceVerdictOf(r.hostAcceptance) !== null) ?? null;
    const completionSummary = typeof latestReviewed?.hostAcceptance?.completionSummary === 'string'
      && latestReviewed.hostAcceptance.completionSummary.trim() !== ''
      ? latestReviewed.hostAcceptance.completionSummary.trim()
      : null;
    const sourcePath = rootTask.sourcePath
      ?? (rootTask.isolation !== 'worktree' && (rootTask.isolation === 'shared' || rootTask.executionWorkspacePath == null)
        ? rootTask.workspacePath : null)
      ?? null;
    const sourcePathDigest = isDigest(rootTask.sourcePathDigest) ? rootTask.sourcePathDigest : null;
    const projectKey = normalizePathComparisonKey(sourcePath) ?? sourcePathDigest ?? UNVERIFIED_PROJECT_KEY;

    const chainAnomalies = rounds.flatMap((r) => anomaliesByTask.get(r.taskId) ?? []);
    const primaryBroken = brokenByTask.get(rootId)
      ?? rounds.map((r) => brokenByTask.get(r.taskId)).find(Boolean)
      ?? null;

    chains.push({
      chainId: rootId,
      rootTaskId: rootId,
      latestTaskId: latestTask.taskId,
      taskIds: rounds.map((r) => r.taskId),
      roundCount: rounds.length,
      rounds,
      title: recordedTitle,
      titleMissing,
      displayTitle,
      goalDescription,
      completionSummary,
      planNodeId,
      parentNodeId,
      hierarchyRecorded: planNodeId !== null || parentNodeId !== null,
      hierarchyMismatch,
      hasParallelContinuations,
      brokenContinuation: primaryBroken,
      anomalies: chainAnomalies,
      nodeStatus: deriveChainStatus(rounds, new Set(rounds.map((round) => parentOf.get(round.taskId)))),
      isolation: latestTask.isolation ?? rootTask.isolation ?? null,
      createdAt: finiteNumber(rootTask.createdAt) ?? 0,
      updatedAt: maxTimestampOfRounds(rounds),
      sourcePath,
      sourcePathDigest,
      projectKey,
      projectName: folderNameOf(sourcePath) ?? (projectKey === UNVERIFIED_PROJECT_KEY ? '未核实项目' : projectKey.slice(-12)),
    });
  }

  return chains;
}

/**
 * Derive conservative status for a task continuation chain.
 * Execution finishing (`awaiting-host-review`) is NEVER reported as `accepted`.
 */
export function deriveChainStatus(rounds, continuedTaskIds = new Set(rounds.map(explicitContinuationOf))) {
  if (rounds.length === 0) return 'unknown';
  const statuses = new Set();
  for (const round of rounds) {
    if (round.state === 'running' && (round.phase === 'awaiting-question' || round.question?.waiting === true)) {
      statuses.add('awaiting-question');
    } else if (round.state === 'pending' || round.state === 'running') {
      statuses.add('running');
    } else if (round.state === 'awaiting-host-verification') {
      statuses.add('awaiting-host-verification');
    } else if (round.state === 'awaiting-host-review' && !isSavedAcceptance(round)) {
      statuses.add('awaiting-host-review');
    } else if (!continuedTaskIds.has(round.taskId)) {
      const terminal = ['failed', 'cancelled', 'interrupted'].includes(round.state) ? round.state : 'unknown';
      statuses.add(round.state === 'awaiting-host-review' ? acceptanceVerdictOf(round.hostAcceptance) : terminal);
    }
  }
  const priority = ['awaiting-question', 'running', 'awaiting-host-verification', 'failed', 'changes-requested', 'awaiting-host-review', 'interrupted', 'cancelled', 'unknown'];
  return priority.find((status) => statuses.has(status)) ?? (statuses.has('accepted') ? 'accepted' : 'unknown');
}

/**
 * Shared read-only relation index over raw tasks and optional legacy plan nodes.
 * Used by both task-list views and record-cleanup safety checks without building
 * an active multi-level plan tree.
 * @param {object[]} tasks
 * @param {object[]} [legacyPlans]
 */
export function indexTaskRelations(tasks = [], legacyPlans = []) {
  const chains = groupContinuationChains(tasks);
  chains.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt) || (a.chainId < b.chainId ? -1 : 1));
  const byChain = new Map(chains.map((chain) => [chain.chainId, chain]));
  const continuations = new Map();
  const taskChildren = new Map();
  const remember = (map, parent, child) => {
    if (typeof parent !== 'string' || parent === '' || parent === child) return;
    if (!map.has(parent)) map.set(parent, new Set());
    map.get(parent).add(child);
  };
  for (const row of Array.isArray(tasks) ? tasks : []) {
    if (!isObject(row) || typeof row.taskId !== 'string' || row.taskId === '') continue;
    remember(continuations, explicitContinuationOf(row), row.taskId);
    remember(taskChildren, row.parentNodeId, row.taskId);
    remember(taskChildren, row.planNodeId, row.taskId);
  }
  const planParents = new Set();
  const legacyPlanMap = new Map();
  for (const node of Array.isArray(legacyPlans) ? legacyPlans : []) {
    if (!isObject(node) || typeof node.nodeId !== 'string' || node.nodeId.trim() === '') continue;
    legacyPlanMap.set(node.nodeId.trim(), node);
    if (typeof node.parentNodeId === 'string' && node.parentNodeId.trim() !== '') {
      planParents.add(node.parentNodeId.trim());
    }
  }
  return { chains, byChain, continuations, taskChildren, planParents, legacyPlanMap };
}

function acceptanceVerdictOf(acceptance) {
  if (!isObject(acceptance)) return null;
  const raw = acceptance.state ?? acceptance.decision ?? null;
  if (raw === 'accepted' || raw === 'changes-requested') return raw;
  if (typeof acceptance.accepted === 'boolean') return acceptance.accepted ? 'accepted' : 'changes-requested';
  return null;
}

function isSavedAcceptance(task) {
  if (acceptanceVerdictOf(task?.hostAcceptance) === null) return false;
  if (task.reviewPersistence && typeof task.reviewPersistence.state === 'string') {
    if (task.reviewPersistence.state !== 'saved' && task.reviewPersistence.state !== 'none') return false;
  }
  return true;
}

function folderNameOf(pathValue) {
  if (typeof pathValue !== 'string' || pathValue.trim() === '' || isMaskedPathString(pathValue)) return null;
  const parts = pathValue.trim().replace(/[\\/]+$/u, '').split(/[\\/]+/u).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : null;
}

function firstNonEmptyTitle(rounds) {
  for (const round of rounds) {
    if (typeof round.title === 'string' && round.title.trim() !== '') return round.title.trim();
  }
  return null;
}

function firstNonEmptyDescription(rounds, field) {
  for (const r of rounds) {
    if (typeof r?.[field] === 'string' && r[field].trim() !== '') return r[field].trim();
  }
  return null;
}

function maxTimestampOfRounds(rounds) {
  let max = 0;
  for (const r of rounds) {
    for (const candidate of [r.activity?.lastActivityAt, r.endedAt, r.startedAt, r.createdAt,
      r.hostAcceptance?.acceptedAt, r.hostAcceptance?.decidedAt]) {
      const num = finiteNumber(candidate);
      if (num !== null && num > max) max = num;
    }
  }
  return max;
}

function compareTasksChronologically(a, b) {
  const left = finiteNumber(a?.createdAt) ?? 0;
  const right = finiteNumber(b?.createdAt) ?? 0;
  if (left !== right) return left - right;
  const idA = typeof a?.taskId === 'string' ? a.taskId : '';
  const idB = typeof b?.taskId === 'string' ? b.taskId : '';
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

function isDigest(value) {
  return typeof value === 'string' && SHA256_DIGEST_RE.test(value);
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
