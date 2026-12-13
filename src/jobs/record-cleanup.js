import { dirname } from 'node:path';
import { buildTaskTree } from './task-tree.js';
import { HISTORY_CODES, HISTORY_DELETE_MAX_TASKS } from './history.js';
import { isManagedWorkspaceTitle } from '../runtime/session-placement.js';

export const MAX_CLEANUP_CHAINS = 100;
const FINISHED = new Set(['awaiting-host-review', 'failed', 'cancelled', 'interrupted']);
const ALLOWED_CLEANUP_KEYS = new Set(['chains', 'confirm', 'archiveSessions', 'cleanPlans']);
const ALLOWED_ORPHAN_KEYS = new Set(['confirm', 'archiveSessions']);

export const CLEANUP_CODES = Object.freeze({
  invalid: 'CLEANUP_INVALID',
  notFound: 'CLEANUP_CHAIN_NOT_FOUND',
  stale: 'CLEANUP_STALE',
  live: 'CLEANUP_CHAIN_LIVE',
  notDurable: 'CLEANUP_NOT_DURABLE',
  nextRound: 'CLEANUP_NEXT_ROUND',
  planChildren: 'CLEANUP_PLAN_CHILDREN',
  hierarchyChildren: 'CLEANUP_HIERARCHY_CHILDREN',
  reviewWrite: 'CLEANUP_REVIEW_WRITE',
  promotion: 'CLEANUP_PROMOTION_UNRESOLVED',
  unavailable: 'CLEANUP_UNAVAILABLE',
  failed: 'CLEANUP_FAILED',
});

class CleanupError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CleanupError';
    this.code = code;
    this.details = details;
  }
}

function invalid(message, details) {
  throw new CleanupError(CLEANUP_CODES.invalid, message, details);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value;
}

export function validateCleanupRequest(body) {
  if (!isObject(body) || Object.keys(body).some((key) => !ALLOWED_CLEANUP_KEYS.has(key))) {
    invalid('expected only chains and explicit confirmation');
  }
  if (body.confirm !== true) invalid('cleanup requires explicit confirmation', { field: 'confirm' });
  for (const flag of ['archiveSessions', 'cleanPlans']) {
    if (body[flag] !== undefined && typeof body[flag] !== 'boolean') {
      invalid(`${flag} must be a boolean`, { field: flag });
    }
  }
  if (!Array.isArray(body.chains) || body.chains.length === 0 || body.chains.length > MAX_CLEANUP_CHAINS) {
    invalid('select a bounded list of execution chains', { field: 'chains', limit: MAX_CLEANUP_CHAINS });
  }
  const chainIds = new Set();
  const taskIds = new Set();
  const chains = body.chains.map((chain, index) => {
    if (!isObject(chain) || Object.keys(chain).some((key) => key !== 'chainId' && key !== 'taskIds') || !isId(chain.chainId)) {
      invalid('expected a chain id and its exact rounds', { index });
    }
    if (chainIds.has(chain.chainId)) invalid('duplicate chain id', { index });
    chainIds.add(chain.chainId);
    if (!Array.isArray(chain.taskIds) || chain.taskIds.length === 0) invalid('select the complete chain', { index });
    for (const id of chain.taskIds) {
      if (!isId(id) || taskIds.has(id)) invalid('expected unique task ids', { index });
      taskIds.add(id);
      if (taskIds.size > HISTORY_DELETE_MAX_TASKS) invalid('too many rounds for one batch', { limit: HISTORY_DELETE_MAX_TASKS });
    }
    return { chainId: chain.chainId, taskIds: [...chain.taskIds] };
  });
  return {
    chains,
    options: {
      archiveSessions: body.archiveSessions === true,
      cleanPlans: body.cleanPlans === true,
    },
  };
}

function planStore(deps) {
  return deps.plans ?? deps.engine?.plans ?? null;
}

function collectChains(node, byChain) {
  for (const chain of node.chain ? [node.chain] : node.executions ?? []) byChain.set(chain.chainId, chain);
  for (const child of node.children) collectChains(child, byChain);
}

function cleanupContext(engine, archived, plans) {
  const live = engine?.list?.() ?? [];
  const liveById = new Map(live.map((row) => [row.taskId, row]));
  const archivedById = new Map(archived.map((row) => [row.taskId, row]));
  const tasks = new Map([...archivedById, ...liveById]);
  const continuations = new Map();
  const taskChildren = new Map();
  const planParents = new Set(plans.map((node) => node.parentNodeId));
  const remember = (map, parent, child) => {
    if (typeof parent !== 'string' || parent === '' || parent === child) return;
    if (!map.has(parent)) map.set(parent, new Set());
    map.get(parent).add(child);
  };
  for (const row of [...archived, ...live]) {
    remember(continuations, row.continueFromTaskId, row.taskId);
    remember(taskChildren, row.parentNodeId, row.taskId);
    remember(taskChildren, row.planNodeId, row.taskId);
  }
  const tree = buildTaskTree({ planNodes: plans, tasks: [...tasks.values()] });
  const byChain = new Map();
  for (const root of tree.roots) collectChains(root, byChain);
  return { byChain, liveById, archivedById, continuations, taskChildren, planParents, engine };
}

// Resolve masked historical paths before entering the synchronous history write gate.
async function cleanupRepoDirs(engine, rows) {
  const dirs = new Map();
  for (const row of rows) {
    if (row.isolation !== 'isolated' && row.placement?.mode !== 'isolated') continue;
    const paths = await engine?.resolveIsolatedPaths?.(row);
    if (paths?.slotPath) dirs.set(row.taskId, dirname(paths.slotPath));
  }
  return dirs;
}

function blockersFor(chain, context) {
  const blockers = new Set();
  const members = new Set(chain.taskIds);
  for (const taskId of members) {
    const live = context.liveById.get(taskId);
    const archived = context.archivedById.get(taskId);
    if ((live && !FINISHED.has(live.state)) || (archived && !FINISHED.has(archived.state))) {
      blockers.add(CLEANUP_CODES.live);
    } else if (!archived || (live && !context.engine.isTaskSettledForCleanup?.(taskId))) {
      blockers.add(CLEANUP_CODES.notDurable);
    }
    const row = archived ?? live;
    if (row?.isolation === 'isolated' || row?.placement?.mode === 'isolated' || live?.placement?.mode === 'isolated') {
      const disk = context.engine?.cleanupPromotionState?.(row, context.repoDirs.get(taskId));
      const promotion = disk ?? live?.placement?.promotion ?? archived?.placement?.promotion;
      if (promotion?.state === 'applying' || promotion?.state === 'needs-attention'
        || (promotion?.state === 'applied' && archived?.hostAcceptance?.state !== 'accepted')) {
        blockers.add(CLEANUP_CODES.promotion);
      }
    }
    if (context.engine?.reviewWriteDone?.(taskId)) blockers.add(CLEANUP_CODES.reviewWrite);
    for (const child of context.continuations.get(taskId) ?? []) {
      if (!members.has(child)) blockers.add(CLEANUP_CODES.nextRound);
    }
    for (const child of context.taskChildren.get(taskId) ?? []) {
      if (!members.has(child)) blockers.add(CLEANUP_CODES.hierarchyChildren);
    }
    if (context.planParents.has(taskId)) blockers.add(CLEANUP_CODES.planChildren);
  }
  return [...blockers];
}

export async function cleanupOverview(deps) {
  const archived = await deps.history.load();
  const plans = await planStore(deps)?.load() ?? [];
  const context = cleanupContext(deps.engine, archived, plans);
  context.repoDirs = await cleanupRepoDirs(deps.engine, archived);
  const chains = [...context.byChain.values()].map((chain) => {
    const blockers = blockersFor(chain, context);
    return { chainId: chain.chainId, taskIds: [...chain.taskIds], eligible: blockers.length === 0, blockers };
  });
  return { chains };
}

function checkBatch(chains, context) {
  const refused = [];
  for (const { chainId, taskIds } of chains) {
    const chain = context.byChain.get(chainId);
    let blockers;
    if (!chain) blockers = [CLEANUP_CODES.notFound];
    else if (chain.taskIds.length !== taskIds.length || chain.taskIds.some((id, i) => id !== taskIds[i])) {
      blockers = [CLEANUP_CODES.stale];
    } else blockers = blockersFor(chain, context);
    if (blockers.length) refused.push({ chainId, code: blockers[0], blockers });
  }
  if (refused.length) {
    throw new CleanupError(refused[0].code, 'the selected chains cannot be removed as one batch', {
      chains: refused, reason: refused[0].code, deleted: 0,
    });
  }
}

export async function runCleanup(deps, body) {
  const { chains, options } = validateCleanupRequest(body);
  const store = deps.history;
  const plans = planStore(deps);
  const engine = deps.engine;
  if (typeof store?.deleteMany !== 'function' || (plans && typeof plans.withStableNodes !== 'function')) {
    throw new CleanupError(CLEANUP_CODES.unavailable, 'task record cleanup is unavailable');
  }
  const ids = chains.flatMap((chain) => chain.taskIds);
  const idsSet = new Set(ids);
  let repoDirs;
  let deletedRowsSnapshot = [];
  let remainingRowsSnapshot = [];
  const deleteRecords = async (planNodes) => {
    let release;
    try {
      return await store.deleteMany(ids, {
        beforeWrite(archived) {
          // Read the latest engine state inside the history queue. No asynchronous
          // work may run between checking relationships and reserving these ids.
          const context = cleanupContext(engine, archived, planNodes);
          context.repoDirs = repoDirs;
          checkBatch(chains, context);
          const allTasks = new Map([...context.archivedById, ...context.liveById]);
          deletedRowsSnapshot = ids.map((id) => allTasks.get(id)).filter(Boolean);
          remainingRowsSnapshot = [...allTasks.values()].filter((row) => !idsSet.has(row.taskId));
          release = engine?.reserveCleanupIds(ids);
        },
        afterWrite(deletedIds) {
          engine?.forgetCleanedRecords(deletedIds);
        },
      });
    } finally {
      release?.();
    }
  };
  let result;
  try {
    repoDirs = await cleanupRepoDirs(engine, (await store.load()).filter(row => idsSet.has(row.taskId)));
    result = plans ? await plans.withStableNodes(deleteRecords) : await deleteRecords([]);
  } catch (error) {
    if (error instanceof CleanupError) throw error;
    const code = error?.code === HISTORY_CODES.deleteInvalid ? CLEANUP_CODES.stale
      : error?.code === HISTORY_CODES.writeFailed ? CLEANUP_CODES.failed : CLEANUP_CODES.unavailable;
    throw new CleanupError(code, 'the task records could not be removed', { deleted: 0 });
  }

  const hasLinkedCleanup = options.archiveSessions || options.cleanPlans;
  if (!hasLinkedCleanup) {
    return {
      chains: chains.length,
      tasks: result.deletedTaskIds.length,
      ...result,
      retained: { sessions: true, workspaces: true, sourceFiles: true, plans: true },
    };
  }

  const linked = await performLinkedCleanup(deps, {
    options,
    deletedTaskIds: result.deletedTaskIds,
    deletedRows: deletedRowsSnapshot,
    remainingRows: remainingRowsSnapshot,
    plans,
  });

  return {
    chains: chains.length,
    tasks: result.deletedTaskIds.length,
    ...result,
    retained: {
      sessions: !options.archiveSessions,
      workspaces: true,
      sourceFiles: true,
      plans: !options.cleanPlans,
    },
    cleaned: linked,
  };
}

function firstNonEmpty(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  return null;
}

function extractTaskFacts(row, sessionRow = null) {
  const sessionId = firstNonEmpty(
    sessionRow?.sessionId,
    row?.sessionId,
    row?.execution?.sessionId,
    row?.execution?.conversation?.sessionId,
    row?.conversation?.sessionId,
  );
  const workspaceId = firstNonEmpty(
    sessionRow?.workspaceId,
    row?.workspaceId,
    row?.execution?.workspaceId,
    row?.execution?.conversation?.workspaceId,
    row?.conversation?.workspaceId,
  );
  return {
    sessionId,
    workspaceId,
    planNodeId: firstNonEmpty(row?.planNodeId),
    parentNodeId: firstNonEmpty(row?.parentNodeId),
  };
}

function resolveController(serviceOrAccessor) {
  if (serviceOrAccessor === null || serviceOrAccessor === undefined) return null;
  if (typeof serviceOrAccessor === 'object' && 'current' in serviceOrAccessor) {
    return serviceOrAccessor.current ?? null;
  }
  return serviceOrAccessor;
}

const HOST_WORKSPACE_SNAPSHOT_TIMEOUT_MS = 2000;

function toStringSet(value) {
  const out = new Set();
  if (Array.isArray(value) || value instanceof Set) {
    for (const entry of value) {
      if (typeof entry === 'string' && entry.trim() !== '') out.add(entry.trim());
    }
  }
  return out;
}

function extractWorkspaceItems(value) {
  if (Array.isArray(value)) return value;
  if (value instanceof Map) return [...value.values()];
  if (value !== null && typeof value === 'object') {
    const values = Object.values(value);
    if (values.length > 0 && values.every((entry) => entry !== null && typeof entry === 'object' && (typeof entry.workspaceId === 'string' || typeof entry.id === 'string'))) {
      return values;
    }
  }
  return null;
}

function normalizeHostWorkspaceSnapshot(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const containers = [raw, raw.snapshot, raw.baseline, raw.state, raw.data].filter(
    (entry) => entry !== null && entry !== undefined && typeof entry === 'object',
  );
  let rawItems = null;
  let archivedSessionIds = new Set();
  for (const box of containers) {
    if (rawItems === null) {
      rawItems = extractWorkspaceItems(box.items)
        ?? extractWorkspaceItems(box.workspaces)
        ?? (Array.isArray(box) ? box : null);
    }
    for (const sid of toStringSet(box.archivedSessionIds)) archivedSessionIds.add(sid);
  }
  if (rawItems === null) return null;
  const items = [];
  for (const entry of rawItems) {
    if (entry === null || typeof entry !== 'object') continue;
    const workspaceId = firstNonEmpty(entry.workspaceId, entry.id);
    if (workspaceId === null) continue;
    const title = typeof entry.title === 'string' ? entry.title : (typeof entry.name === 'string' ? entry.name : '');
    let sessionIds = null;
    if (Array.isArray(entry.sessionIds)) {
      sessionIds = entry.sessionIds.filter((sid) => typeof sid === 'string' && sid.trim() !== '').map((sid) => sid.trim());
    } else if (Array.isArray(entry.sessions)) {
      sessionIds = [];
      for (const session of entry.sessions) {
        if (typeof session === 'string' && session.trim() !== '') {
          sessionIds.push(session.trim());
        } else if (session !== null && typeof session === 'object') {
          const sid = firstNonEmpty(session.sessionId, session.id);
          if (sid !== null) {
            sessionIds.push(sid);
            if (session.archived === true) archivedSessionIds.add(sid);
          }
        }
      }
    }
    items.push({ workspaceId, title, sessionIds });
  }
  return { items, archivedSessionIds };
}

async function readFirstFollowFrame(ws) {
  if (typeof ws?.follow !== 'function') return null;
  const controller = new AbortController();
  let timer = null;
  let iterator = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, HOST_WORKSPACE_SNAPSHOT_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    let stream = null;
    try {
      stream = await ws.follow(controller.signal);
    } catch {
      try {
        stream = await ws.follow({}, controller.signal);
      } catch {
        return null;
      }
    }
    iterator = stream?.[Symbol.asyncIterator]?.() ?? null;
    if (iterator === null) return normalizeHostWorkspaceSnapshot(stream) !== null ? stream : null;
    const nextResult = await Promise.race([
      iterator.next().catch(() => ({ done: true, value: null })),
      timeoutPromise,
    ]);
    if (nextResult === null || nextResult?.done === true) return null;
    return nextResult.value ?? null;
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
    controller.abort();
    try {
      await iterator?.return?.();
    } catch {
      // Ignore cleanup errors on aborted follow stream.
    }
  }
}

export async function readHostWorkspaceSnapshot(deps) {
  const ws = resolveController(deps?.workspaces);
  if (ws === null || typeof ws !== 'object') return null;
  if (typeof ws.list === 'function') {
    try {
      const normalized = normalizeHostWorkspaceSnapshot(await ws.list());
      if (normalized !== null) return normalized;
    } catch {
      // Fall through to other snapshot accessors.
    }
  } else if (typeof ws.list?.getSnapshot === 'function') {
    try {
      const snap = ws.list.getSnapshot();
      if (snap?.phase === undefined || snap.phase === 'ready') {
        const normalized = normalizeHostWorkspaceSnapshot(snap);
        if (normalized !== null) return normalized;
      }
    } catch {
      // Fall through.
    }
  }
  if (typeof ws.getSnapshot === 'function') {
    try {
      const normalized = normalizeHostWorkspaceSnapshot(await ws.getSnapshot());
      if (normalized !== null) return normalized;
    } catch {
      // Fall through.
    }
  }
  if (typeof ws.follow === 'function') {
    const frame = await readFirstFollowFrame(ws);
    const normalized = normalizeHostWorkspaceSnapshot(frame);
    if (normalized !== null) return normalized;
  }
  return null;
}

export async function tryDeleteHostWorkspace(deps, workspaceId) {
  if (typeof workspaceId !== 'string' || workspaceId.trim() === '') return false;
  const id = workspaceId.trim();
  const ws = resolveController(deps?.workspaces);
  if (ws === null || typeof ws !== 'object') return false;
  const attempts = [
    () => (typeof ws.delete === 'function' ? ws.delete({ workspaceId: id }) : undefined),
    () => (typeof ws.delete === 'function' ? ws.delete(id) : undefined),
    () => (typeof ws.deleteWorkspace === 'function' ? ws.deleteWorkspace({ workspaceId: id }) : undefined),
    () => (typeof ws.deleteWorkspace === 'function' ? ws.deleteWorkspace(id) : undefined),
    () => (typeof ws.removeWorkspace === 'function' ? ws.removeWorkspace({ workspaceId: id }) : undefined),
    () => (typeof ws.removeWorkspace === 'function' ? ws.removeWorkspace(id) : undefined),
  ];
  for (const attempt of attempts) {
    try {
      const result = attempt();
      if (result === undefined) continue;
      await result;
      return true;
    } catch {
      // Try next supported signature or degrade safely.
    }
  }
  return false;
}

export async function cleanupEmptyDispatchedWorkspaces(deps, {
  candidateWorkspaceIds = [],
  activeWorkspaceIds = new Set(),
  archivedSessionIds = [],
  sweepOwnedEmpty = false,
} = {}) {
  const snapshot = await readHostWorkspaceSnapshot(deps);
  if (snapshot === null) {
    // Fail closed: never unregister a DSH Workspace without live proof it is managed and empty.
    return { removedWorkspaceIds: [], snapshotRead: false };
  }
  const byId = new Map(snapshot.items.map((item) => [item.workspaceId, item]));
  const archivedSessions = new Set(snapshot.archivedSessionIds);
  for (const sid of archivedSessionIds) {
    if (typeof sid === 'string' && sid.trim() !== '') archivedSessions.add(sid.trim());
  }

  const orderedCandidates = [];
  const seen = new Set();
  for (const wid of candidateWorkspaceIds) {
    if (typeof wid === 'string' && wid.trim() !== '' && !seen.has(wid.trim())) {
      seen.add(wid.trim());
      orderedCandidates.push(wid.trim());
    }
  }
  if (sweepOwnedEmpty) {
    for (const item of snapshot.items) {
      if (isManagedWorkspaceTitle(item.title) && !seen.has(item.workspaceId)) {
        seen.add(item.workspaceId);
        orderedCandidates.push(item.workspaceId);
      }
    }
  }

  const removedWorkspaceIds = [];
  for (const workspaceId of orderedCandidates) {
    if (activeWorkspaceIds.has(workspaceId)) continue;
    const item = byId.get(workspaceId);
    if (item === undefined) continue;
    // Gate 1: Only TaskBridge-created Workspace groups may ever be unregistered.
    if (!isManagedWorkspaceTitle(item.title)) continue;
    // Gate 2: Live session membership must be known and contain zero unarchived sessions.
    if (!Array.isArray(item.sessionIds)) continue;
    const hasActiveSession = item.sessionIds.some((sid) => !archivedSessions.has(sid));
    if (hasActiveSession) continue;
    if (await tryDeleteHostWorkspace(deps, workspaceId)) {
      removedWorkspaceIds.push(workspaceId);
    }
  }
  return { removedWorkspaceIds, snapshotRead: true };
}

export async function tryArchiveHostSession(deps, sessionId) {
  const ws = resolveController(deps?.workspaces);
  if (typeof ws?.archiveSession === 'function') {
    try {
      await ws.archiveSession(sessionId);
      return true;
    } catch {
      try {
        await ws.archiveSession({ sessionId });
        return true;
      } catch {
        // Ignore host controller error; browser client also reconciles via client workspaces service.
      }
    }
  }
  const sc = resolveController(deps?.sessionController);
  if (typeof sc?.archiveSession === 'function') {
    try {
      await sc.archiveSession(sessionId);
      return true;
    } catch {
      // Ignore
    }
  }
  return false;
}

function collectReservedContinuationRefs(rows, knownRowsById, sessionByTask, engine) {
  const sessionIds = [];
  const workspaceIds = [];
  const upstreamTaskIds = new Set();
  if (typeof engine?.reservedContinuationRefsForCleanup === 'function') {
    const refs = engine.reservedContinuationRefsForCleanup();
    for (const id of Array.isArray(refs?.sessionIds) ? refs.sessionIds : []) {
      if (typeof id === 'string' && id.trim() !== '') sessionIds.push(id.trim());
    }
    for (const id of Array.isArray(refs?.workspaceIds) ? refs.workspaceIds : []) {
      if (typeof id === 'string' && id.trim() !== '') workspaceIds.push(id.trim());
    }
  }
  for (const row of rows) {
    if (FINISHED.has(row?.state)) continue;
    const contId = firstNonEmpty(row?.continueFromTaskId);
    if (contId === null) continue;
    upstreamTaskIds.add(contId);
    const upstreamFacts = extractTaskFacts(knownRowsById.get(contId) ?? null, sessionByTask.get(contId) ?? null);
    if (upstreamFacts.sessionId !== null) sessionIds.push(upstreamFacts.sessionId);
    if (upstreamFacts.workspaceId !== null) workspaceIds.push(upstreamFacts.workspaceId);
  }
  return { sessionIds, workspaceIds, upstreamTaskIds };
}

async function performLinkedCleanup(deps, { options, deletedTaskIds, deletedRows, remainingRows, plans }) {
  const deletedSet = new Set(deletedTaskIds);
  let sessionRows = [];
  if (typeof deps?.sessionStore?.list === 'function') {
    try {
      sessionRows = await deps.sessionStore.list();
    } catch {
      sessionRows = [];
    }
  }
  const sessionByTask = new Map(sessionRows.map((row) => [row.taskId, row]));
  const knownRowsById = new Map(
    [...deletedRows, ...remainingRows]
      .filter((row) => typeof row?.taskId === 'string' && row.taskId !== '')
      .map((row) => [row.taskId, row]),
  );

  const activeSessionIds = new Set();
  const activeWorkspaceIds = new Set();
  for (const row of remainingRows) {
    const facts = extractTaskFacts(row, sessionByTask.get(row.taskId));
    if (facts.sessionId !== null) activeSessionIds.add(facts.sessionId);
    if (facts.workspaceId !== null) activeWorkspaceIds.add(facts.workspaceId);
  }
  const reservedLinked = collectReservedContinuationRefs(remainingRows, knownRowsById, sessionByTask, deps?.engine);
  for (const sid of reservedLinked.sessionIds) activeSessionIds.add(sid);
  for (const wid of reservedLinked.workspaceIds) activeWorkspaceIds.add(wid);

  const deletedFacts = deletedTaskIds.map((taskId) => {
    const row = deletedRows.find((item) => item?.taskId === taskId) ?? { taskId };
    return extractTaskFacts(row, sessionByTask.get(taskId));
  });

  const archivedSessionIds = [];
  const serverArchivedSessionIds = [];
  const archivedSet = new Set();
  const candidateWorkspaceIds = [];
  const candidateWorkspaceSet = new Set();
  let removedWorkspaceIds = [];
  if (options.archiveSessions) {
    for (const facts of deletedFacts) {
      if (facts.sessionId !== null && !activeSessionIds.has(facts.sessionId) && !archivedSet.has(facts.sessionId)) {
        archivedSet.add(facts.sessionId);
        archivedSessionIds.push(facts.sessionId);
        if (await tryArchiveHostSession(deps, facts.sessionId)) {
          serverArchivedSessionIds.push(facts.sessionId);
        }
      }
      if (facts.workspaceId !== null && !activeWorkspaceIds.has(facts.workspaceId) && !candidateWorkspaceSet.has(facts.workspaceId)) {
        candidateWorkspaceSet.add(facts.workspaceId);
        candidateWorkspaceIds.push(facts.workspaceId);
      }
    }
    if (candidateWorkspaceIds.length > 0) {
      const wsCleanup = await cleanupEmptyDispatchedWorkspaces(deps, {
        candidateWorkspaceIds,
        activeWorkspaceIds,
        archivedSessionIds: serverArchivedSessionIds,
        sweepOwnedEmpty: false,
      });
      removedWorkspaceIds = wsCleanup.removedWorkspaceIds;
    }
    if (typeof deps?.sessionStore?.forgetMany === 'function') {
      await deps.sessionStore.forgetMany(deletedSet).catch(() => []);
    } else if (typeof deps?.sessionStore?.forget === 'function') {
      for (const id of deletedSet) {
        await deps.sessionStore.forget(id).catch(() => false);
      }
    }
  }

  let removedPlanNodeIds = [];
  if (options.cleanPlans && typeof plans?.deleteEmptyAncestors === 'function') {
    const seedPlanIds = new Set();
    for (const facts of deletedFacts) {
      if (facts.planNodeId !== null) seedPlanIds.add(facts.planNodeId);
      if (facts.parentNodeId !== null && facts.parentNodeId.startsWith('plan-')) {
        seedPlanIds.add(facts.parentNodeId);
      }
    }
    if (seedPlanIds.size > 0) {
      try {
        removedPlanNodeIds = await plans.deleteEmptyAncestors(seedPlanIds, remainingRows);
      } catch {
        removedPlanNodeIds = [];
      }
    }
  }

  return {
    archivedSessionIds,
    removedWorkspaceIds,
    removedPlanNodeIds,
    ...(candidateWorkspaceIds.length > 0 ? { candidateWorkspaceIds } : {}),
  };
}

export function validateOrphanCleanupRequest(body) {
  if (!isObject(body) || Object.keys(body).some((key) => !ALLOWED_ORPHAN_KEYS.has(key))) {
    invalid('expected explicit confirmation for orphan cleanup');
  }
  if (body.confirm !== true) invalid('orphan cleanup requires explicit confirmation', { field: 'confirm' });
  if (body.archiveSessions !== undefined && typeof body.archiveSessions !== 'boolean') {
    invalid('archiveSessions must be a boolean', { field: 'archiveSessions' });
  }
  return {
    archiveSessions: body.archiveSessions !== false,
  };
}

/**
 * Sweep residual dispatched session identities whose task records
 * were already deleted or rotated out of `history.json`.
 *
 * Strictly preserves any session still referenced by a live or retained historical
 * task, and never touches any workspace directory or source file.
 * @param {object} deps - runtime dependencies.
 * @param {object} body - `{ confirm: true, archiveSessions?: boolean }`.
 * @returns {Promise<object>} sweep outcome.
 */
export async function runOrphanCleanup(deps, body) {
  const options = validateOrphanCleanupRequest(body);
  const store = deps?.history;
  if (typeof store?.load !== 'function') {
    throw new CleanupError(CLEANUP_CODES.unavailable, 'task history is unavailable');
  }
  let archived = [];
  try {
    archived = await store.load();
  } catch {
    throw new CleanupError(CLEANUP_CODES.unavailable, 'task history could not be read');
  }
  const live = deps?.engine?.list?.() ?? [];
  const allExisting = [...archived, ...live];
  const existingTaskIds = new Set(allExisting.map((row) => row?.taskId).filter(Boolean));

  let sessionRows = [];
  if (typeof deps?.sessionStore?.list === 'function') {
    try {
      sessionRows = await deps.sessionStore.list();
    } catch {
      sessionRows = [];
    }
  }
  const sessionByTask = new Map(sessionRows.map((row) => [row.taskId, row]));

  const activeSessionIds = new Set();
  const activeWorkspaceIds = new Set();
  const knownRowsById = new Map(
    allExisting
      .filter((row) => typeof row?.taskId === 'string' && row.taskId !== '')
      .map((row) => [row.taskId, row]),
  );
  for (const row of allExisting) {
    const facts = extractTaskFacts(row, sessionByTask.get(row.taskId));
    if (facts.sessionId !== null) activeSessionIds.add(facts.sessionId);
    if (facts.workspaceId !== null) activeWorkspaceIds.add(facts.workspaceId);
  }
  const reservedOrphan = collectReservedContinuationRefs(allExisting, knownRowsById, sessionByTask, deps?.engine);
  for (const sid of reservedOrphan.sessionIds) activeSessionIds.add(sid);
  for (const wid of reservedOrphan.workspaceIds) activeWorkspaceIds.add(wid);

  const orphanRows = sessionRows.filter(
    (row) => typeof row?.taskId === 'string' && !existingTaskIds.has(row.taskId) && !reservedOrphan.upstreamTaskIds.has(row.taskId),
  );
  const orphanTaskIds = orphanRows.map((row) => row.taskId);

  const archivedSessionIds = [];
  const serverArchivedSessionIds = [];
  const archivedSet = new Set();
  const candidateWorkspaceIds = [];
  const candidateWorkspaceSet = new Set();

  for (const row of orphanRows) {
    const facts = extractTaskFacts(null, row);
    if (options.archiveSessions && facts.sessionId !== null) {
      if (!activeSessionIds.has(facts.sessionId) && !archivedSet.has(facts.sessionId)) {
        archivedSet.add(facts.sessionId);
        archivedSessionIds.push(facts.sessionId);
        if (await tryArchiveHostSession(deps, facts.sessionId)) {
          serverArchivedSessionIds.push(facts.sessionId);
        }
      }
    }
    if (options.archiveSessions && facts.workspaceId !== null && !activeWorkspaceIds.has(facts.workspaceId) && !candidateWorkspaceSet.has(facts.workspaceId)) {
      candidateWorkspaceSet.add(facts.workspaceId);
      candidateWorkspaceIds.push(facts.workspaceId);
    }
  }

  let removedWorkspaceIds = [];
  if (options.archiveSessions) {
    const wsCleanup = await cleanupEmptyDispatchedWorkspaces(deps, {
      candidateWorkspaceIds,
      activeWorkspaceIds,
      archivedSessionIds: serverArchivedSessionIds,
      sweepOwnedEmpty: true,
    });
    removedWorkspaceIds = wsCleanup.removedWorkspaceIds;
  }

  if (options.archiveSessions && orphanTaskIds.length > 0) {
    if (typeof deps?.sessionStore?.forgetMany === 'function') {
      await deps.sessionStore.forgetMany(orphanTaskIds).catch(() => []);
    } else if (typeof deps?.sessionStore?.forget === 'function') {
      for (const id of orphanTaskIds) {
        await deps.sessionStore.forget(id).catch(() => false);
      }
    }
  }

  return {
    orphanSessionsForgotten: options.archiveSessions ? orphanTaskIds.length : 0,
    cleaned: {
      archivedSessionIds,
      removedWorkspaceIds,
      ...(options.archiveSessions ? { sweepOwnedEmpty: true, activeWorkspaceIds: [...activeWorkspaceIds] } : {}),
      ...(candidateWorkspaceIds.length > 0 ? { candidateWorkspaceIds } : {}),
    },
    retained: {
      sourceFiles: true,
    },
  };
}
