import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buildTaskTree } from './task-tree.js';
import { HISTORY_CODES, HISTORY_DELETE_MAX_TASKS } from './history.js';
import { pathDigest, isPathDigest } from './continuation-identity.js';
import {
  extractSlotIdFromPath,
  isManagedWorkspaceTitle,
  isTaskBridgeDisplayTitle,
  normalizeWorkspaceCredential,
  readLegacyParentReceipt,
} from '../runtime/session-placement.js';
import {
  normalizeHostWorkspaceSnapshot,
  readHostWorkspaceSnapshot,
  resolveWorkspaceController,
} from '../runtime/workspace-snapshot.js';
import { SlotPool, deleteIsolatedSlot } from '../workspace/placement/index.js';

export { normalizeHostWorkspaceSnapshot, readHostWorkspaceSnapshot };

export const MAX_CLEANUP_CHAINS = 100;
export const MAX_EMPTY_WORKSPACE_CLEANUP = 100;
const FINISHED = new Set(['awaiting-host-review', 'failed', 'cancelled', 'interrupted']);
const ALLOWED_CLEANUP_KEYS = new Set(['chains', 'confirm', 'archiveSessions', 'cleanPlans', 'cleanSlots']);
const ALLOWED_ORPHAN_KEYS = new Set(['confirm', 'archiveSessions']);
const ALLOWED_EMPTY_WORKSPACE_KEYS = new Set(['confirm', 'workspaceIds']);

const EMPTY_WORKSPACE_REASON_LABELS = Object.freeze({
  'active-sessions': '工作区内仍有活跃对话，保留原位',
  'archived-sessions': '工作区内有已归档对话，请通过 DSH 归档视图查看',
  'active-lease': '对应隔离槽位正在被任务租用或准备中，保留原位',
  'workspace-busy': '工作区目录正被任务占用，已跳过',
  'retained-task-refs': '仍有任务记录或可续接引用指向该工作区，保留原位',
  'pending-cleanup': '关联任务正在清理中，保留原位',
  'legacy-missing-credential': '旧版本缺少显式创建凭据，无法核实归属，保留原位',
  'legacy-parent-registration': '旧版父目录登记由 DSH 原生管理，不会自动清理或认领',
  'shared-workspace': '非隔离槽位工作区（共享目录或普通工作区），不自动清理',
  'user-renamed': '工作区标题已被修改，保留原位',
  'path-mismatch': '工作区路径与创建凭据不一致，保留原位',
  'unverified-sessions': '宿主未返回完整会话成员列表，保留原位',
  'history-unreadable': '任务历史不可读，按安全原则暂不清理',
  'snapshot-unavailable': '无法读取完整的 DSH 工作区快照',
  'not-found': '该工作区已不在 DSH 注册列表中',
  'host-delete-refused': 'DSH 拒绝移除该工作区登记',
});

let emptyWorkspaceCleanupTail = Promise.resolve();

function serializeEmptyWorkspaceCleanup(work) {
  const run = emptyWorkspaceCleanupTail.then(work, work);
  emptyWorkspaceCleanupTail = run.then(() => undefined, () => undefined);
  return run;
}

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
  for (const flag of ['archiveSessions', 'cleanPlans', 'cleanSlots']) {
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
      cleanSlots: body.cleanSlots === true,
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

  const hasLinkedCleanup = options.archiveSessions || options.cleanPlans || options.cleanSlots;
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
      ...(options.cleanSlots ? { slots: false } : {}),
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

function classifyArchiveError(error) {
  const code = typeof error?.code === 'string' && error.code.trim() !== '' ? error.code.trim() : null;
  const message = typeof error?.message === 'string' ? error.message : String(error ?? '');
  if (code === 'session/not-found' || /\bsession\/not-found\b/i.test(message)) {
    return { kind: 'missing', code: 'session/not-found', reason: 'session-not-found', retryable: false };
  }
  if (code === 'workspace/session-active' || code === 'workspace/sessions-active' || /\bworkspace\/sessions?-active\b/i.test(message)) {
    return { kind: 'active', code: code ?? 'workspace/session-active', reason: 'session-active', retryable: true };
  }
  if (code === null && (error instanceof TypeError || /sessionId must be a string|expected.*string/i.test(message))) {
    return { kind: 'legacy-signature', code: null, reason: 'legacy-signature', retryable: true };
  }
  return { kind: 'failed', code: code ?? 'ARCHIVE_FAILED', reason: 'archive-failed', retryable: true };
}

function classifyDeleteError(error) {
  const code = typeof error?.code === 'string' && error.code.trim() !== '' ? error.code.trim() : null;
  const message = typeof error?.message === 'string' ? error.message : String(error ?? '');
  if (code === 'workspace/not-found' || code === 'workspace/session-active' || code === 'workspace/sessions-active') {
    return 'business';
  }
  if (code === null && (error instanceof TypeError || /workspaceId must be a string|expected.*string|expected \{ workspaceId \}/i.test(message))) {
    return 'signature';
  }
  return 'other';
}

export async function tryDeleteHostWorkspace(deps, workspaceId) {
  if (typeof workspaceId !== 'string' || workspaceId.trim() === '') return false;
  const id = workspaceId.trim();
  const ws = resolveWorkspaceController(deps?.workspaces);
  if (ws === null || typeof ws !== 'object') return false;

  // Prefer native conditional delete when exposed by DSH; otherwise use object signature
  // first and only adapt legacy string signature on explicit signature mismatch.
  const methods = [
    { fn: ws.deleteIfEmpty, objectFirst: true },
    { fn: ws.delete, objectFirst: true },
    { fn: ws.deleteWorkspace, objectFirst: true },
    { fn: ws.removeWorkspace, objectFirst: true },
  ];
  for (const entry of methods) {
    if (typeof entry.fn !== 'function') continue;
    try {
      await entry.fn.call(ws, { workspaceId: id });
      return true;
    } catch (error) {
      const kind = classifyDeleteError(error);
      if (kind === 'business') return false;
      if (kind === 'signature') {
        try {
          await entry.fn.call(ws, id);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  }
  return false;
}

function collectLiveEngineWorkspaceIds(deps) {
  const active = new Set();
  const engine = deps?.engine;
  const live = engine?.list?.() ?? [];
  for (const row of live) {
    if (FINISHED.has(row?.state)) continue;
    const wid = firstNonEmpty(
      row?.workspaceId,
      row?.execution?.workspaceId,
      row?.execution?.conversation?.workspaceId,
      row?.conversation?.workspaceId,
    );
    if (wid !== null) active.add(wid);
  }
  if (typeof engine?.reservedContinuationRefsForCleanup === 'function') {
    const refs = engine.reservedContinuationRefsForCleanup();
    for (const wid of Array.isArray(refs?.workspaceIds) ? refs.workspaceIds : []) {
      if (typeof wid === 'string' && wid.trim() !== '') active.add(wid.trim());
    }
  }
  return active;
}

export async function cleanupEmptyDispatchedWorkspaces(deps, {
  candidateWorkspaceIds = [],
  activeWorkspaceIds = new Set(),
  blockedWorkspaceIds = new Set(),
  archivedSessionIds = [],
  ownedWorkspaceIds = null,
  sweepOwnedEmpty = false,
} = {}) {
  const snapshot = await readHostWorkspaceSnapshot(deps);
  if (snapshot === null) {
    // Fail closed: never unregister a DSH Workspace without live proof it is managed and empty.
    return { removedWorkspaceIds: [], snapshotRead: false, ownedWorkspaceIds: [] };
  }

  const ownedSet = new Set();
  if (Array.isArray(ownedWorkspaceIds) || ownedWorkspaceIds instanceof Set) {
    for (const wid of ownedWorkspaceIds) {
      if (typeof wid === 'string' && wid.trim() !== '') ownedSet.add(wid.trim());
    }
  } else if (typeof deps?.sessionStore?.listOwnedWorkspaceIds === 'function') {
    try {
      for (const wid of await deps.sessionStore.listOwnedWorkspaceIds()) {
        if (typeof wid === 'string' && wid.trim() !== '') ownedSet.add(wid.trim());
      }
    } catch {
      // Fail closed when ownership proof cannot be read.
    }
  }

  const byId = new Map(snapshot.items.map((item) => [item.workspaceId, item]));
  const newlyArchivedSet = new Set();
  for (const sid of archivedSessionIds) {
    if (typeof sid === 'string' && sid.trim() !== '') newlyArchivedSet.add(sid.trim());
  }
  const archivedSessions = new Set([...snapshot.archivedSessionIds, ...newlyArchivedSet]);

  const orderedCandidates = [];
  const seen = new Set();
  for (const wid of candidateWorkspaceIds) {
    const trimmed = typeof wid === 'string' ? wid.trim() : '';
    if (trimmed !== '' && ownedSet.has(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      orderedCandidates.push(trimmed);
    }
  }
  if (sweepOwnedEmpty) {
    // Only sweep groups with trusted plugin ownership proof — title prefix alone is never sufficient.
    for (const wid of ownedSet) {
      if (!seen.has(wid)) {
        seen.add(wid);
        orderedCandidates.push(wid);
      }
    }
  }

  const credentialsById = new Map();
  if (typeof deps?.sessionStore?.listWorkspaceCredentials === 'function') {
    try {
      for (const rawCred of await deps.sessionStore.listWorkspaceCredentials()) {
        const normalized = normalizeWorkspaceCredential(rawCred);
        if (normalized !== null) credentialsById.set(normalized.workspaceId, normalized);
      }
    } catch {
      // Fail closed when credentials cannot be read.
      return { removedWorkspaceIds: [], snapshotRead: false, ownedWorkspaceIds: [], ownedWorkspaceExpectedTitles: {} };
    }
  }

  const isEligibleForEmptyCleanup = async (workspaceId, entry) => {
    if (!ownedSet.has(workspaceId) || !entry || !Array.isArray(entry.sessionIds)) return false;
    try {
      if ((await readLegacyParentReceipt(deps?.dataDir, workspaceId)) !== null) return false;
    } catch {
      return false;
    }
    const cred = credentialsById.get(workspaceId) ?? null;
    if (cred !== null) {
      if (typeof entry.path === 'string' && entry.path.trim() !== '') {
        const entryDigest = pathDigest(entry.path.trim());
        if (!isPathDigest(entryDigest) || entryDigest !== cred.executionPathDigest) return false;
      }
      if (cred.expectedTitle !== null) {
        return entry.title === cred.expectedTitle;
      }
      // Isolated workspace with unconfirmed title (`expectedTitle === null`) pauses cleanup;
      // legacy shared records without a recorded title keep the legacy title-prefix rule.
      if (cred.isolation === 'isolated') return false;
      return isManagedWorkspaceTitle(entry.title);
    }
    // Legacy owned workspace without credential: strictly legacy titles only (never `[TB] `).
    return isManagedWorkspaceTitle(entry.title);
  };

  const removedWorkspaceIds = [];
  for (const workspaceId of orderedCandidates) {
    if (activeWorkspaceIds.has(workspaceId) || blockedWorkspaceIds.has(workspaceId)) continue;
    const item = byId.get(workspaceId);
    if (item === undefined) continue;
    // Gate 1: Trusted plugin ownership, non-legacy-parent, and verified title/credential.
    if (!(await isEligibleForEmptyCleanup(workspaceId, item))) continue;
    // Gate 2: Live session membership must be known and contain zero unarchived sessions.
    const hasActiveSession = item.sessionIds.some((sid) => !archivedSessions.has(sid));
    if (hasActiveSession) continue;

    // Gate 3: Re-check live engine refs & fresh host snapshot immediately before deletion
    // so a concurrently added session or rename prevents unregistering the Workspace group.
    if (collectLiveEngineWorkspaceIds(deps).has(workspaceId)) continue;
    const freshSnapshot = await readHostWorkspaceSnapshot(deps);
    if (freshSnapshot === null) continue;
    const freshItem = freshSnapshot.items.find((entry) => entry.workspaceId === workspaceId);
    if (freshItem === undefined || !(await isEligibleForEmptyCleanup(workspaceId, freshItem))) {
      continue;
    }
    const freshArchived = new Set([...freshSnapshot.archivedSessionIds, ...newlyArchivedSet]);
    if (freshItem.sessionIds.some((sid) => !freshArchived.has(sid))) continue;

    if (await tryDeleteHostWorkspace(deps, workspaceId)) {
      removedWorkspaceIds.push(workspaceId);
      ownedSet.delete(workspaceId);
      credentialsById.delete(workspaceId);
    }
  }

  if (removedWorkspaceIds.length > 0 && typeof deps?.sessionStore?.forgetOwnedWorkspaces === 'function') {
    await deps.sessionStore.forgetOwnedWorkspaces(removedWorkspaceIds).catch(() => []);
  }
  const ownedWorkspaceExpectedTitles = {};
  for (const wid of ownedSet) {
    const cred = credentialsById.get(wid);
    if (cred !== undefined) ownedWorkspaceExpectedTitles[wid] = cred.expectedTitle;
  }
  return {
    removedWorkspaceIds,
    snapshotRead: true,
    ownedWorkspaceIds: [...ownedSet],
    ownedWorkspaceExpectedTitles,
  };
}

/**
 * Archive one host session and return an honest, structured receipt.
 * Never passes `stopActivity: true`, and never treats a business refusal
 * (`workspace/session-active`, `session/not-found`) as a legacy signature mismatch.
 * @param {object} deps - runtime dependencies.
 * @param {string} sessionId - DSH session id.
 * @param {object | null} [preSnapshot] - optional complete Workspace snapshot captured beforehand.
 * @returns {Promise<{ sessionId: string, status: 'archived'|'already-archived'|'missing'|'failed'|'pending-client', code?: string, reason?: string, retryable: boolean }>}
 */
export async function archiveHostSessionDetailed(deps, sessionId, preSnapshot = null) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (id === '') {
    return { sessionId: '', status: 'failed', code: 'ARCHIVE_INVALID', reason: 'invalid-session-id', retryable: false };
  }
  if (preSnapshot?.archivedSessionIds instanceof Set && preSnapshot.archivedSessionIds.has(id)) {
    return { sessionId: id, status: 'already-archived', retryable: false };
  }

  const attemptController = async (controller) => {
    try {
      // Server-side `WorkspaceController.archiveSession({ sessionId })` takes an object.
      // Never pass `stopActivity: true`.
      await controller.archiveSession({ sessionId: id });
      return { sessionId: id, status: 'archived', retryable: false };
    } catch (error) {
      const classified = classifyArchiveError(error);
      if (classified.kind === 'missing') {
        return { sessionId: id, status: 'missing', code: classified.code, reason: classified.reason, retryable: false };
      }
      if (classified.kind === 'active') {
        return { sessionId: id, status: 'failed', code: classified.code, reason: classified.reason, retryable: true };
      }
      if (classified.kind === 'legacy-signature') {
        try {
          await controller.archiveSession(id);
          return { sessionId: id, status: 'archived', retryable: false };
        } catch (legacyError) {
          const retryClassified = classifyArchiveError(legacyError);
          if (retryClassified.kind === 'missing') {
            return { sessionId: id, status: 'missing', code: retryClassified.code, reason: retryClassified.reason, retryable: false };
          }
          return {
            sessionId: id,
            status: 'failed',
            code: retryClassified.code ?? 'ARCHIVE_FAILED',
            reason: retryClassified.reason,
            retryable: true,
          };
        }
      }
      return {
        sessionId: id,
        status: 'failed',
        code: classified.code ?? 'ARCHIVE_FAILED',
        reason: classified.reason,
        retryable: true,
      };
    }
  };

  const ws = resolveWorkspaceController(deps?.workspaces);
  if (typeof ws?.archiveSession === 'function') {
    return await attemptController(ws);
  }
  const sc = resolveWorkspaceController(deps?.sessionController);
  if (typeof sc?.archiveSession === 'function') {
    return await attemptController(sc);
  }
  return {
    sessionId: id,
    status: 'pending-client',
    reason: 'host-archive-unavailable',
    retryable: true,
  };
}

export async function tryArchiveHostSession(deps, sessionId) {
  const receipt = await archiveHostSessionDetailed(deps, sessionId);
  return receipt.status === 'archived' || receipt.status === 'already-archived';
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
    return { taskId, row, sessionRow: sessionByTask.get(taskId) ?? null, ...extractTaskFacts(row, sessionByTask.get(taskId)) };
  });

  const archivedSessionIds = [];
  const alreadyArchivedSessionIds = [];
  const missingSessionIds = [];
  const pendingArchiveSessionIds = [];
  const failedArchiveSessions = [];
  const confirmedArchivedForWs = [];
  const attemptedSessionSet = new Set();
  const retryableSessionSet = new Set();
  const blockedWorkspaceIds = new Set();
  const candidateWorkspaceIds = [];
  const candidateWorkspaceSet = new Set();
  let removedWorkspaceIds = [];
  let wsSnapshotRead = false;
  let remainingOwnedWorkspaceIds = [];
  let remainingOwnedExpectedTitles = {};
  if (options.archiveSessions) {
    const preSnapshot = await readHostWorkspaceSnapshot(deps);
    for (const facts of deletedFacts) {
      if (facts.sessionId !== null && !activeSessionIds.has(facts.sessionId) && !attemptedSessionSet.has(facts.sessionId)) {
        attemptedSessionSet.add(facts.sessionId);
        const receipt = await archiveHostSessionDetailed(deps, facts.sessionId, preSnapshot);
        if (receipt.status === 'archived') {
          archivedSessionIds.push(facts.sessionId);
          confirmedArchivedForWs.push(facts.sessionId);
        } else if (receipt.status === 'already-archived') {
          alreadyArchivedSessionIds.push(facts.sessionId);
          confirmedArchivedForWs.push(facts.sessionId);
        } else if (receipt.status === 'missing') {
          missingSessionIds.push(facts.sessionId);
        } else if (receipt.status === 'pending-client') {
          pendingArchiveSessionIds.push(facts.sessionId);
          retryableSessionSet.add(facts.sessionId);
        } else {
          failedArchiveSessions.push({
            sessionId: facts.sessionId,
            reason: receipt.reason ?? 'archive-failed',
            code: receipt.code ?? 'ARCHIVE_FAILED',
            retryable: receipt.retryable !== false,
          });
          retryableSessionSet.add(facts.sessionId);
        }
      }
      if (facts.sessionId !== null && retryableSessionSet.has(facts.sessionId) && facts.workspaceId !== null) {
        blockedWorkspaceIds.add(facts.workspaceId);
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
        blockedWorkspaceIds,
        archivedSessionIds: confirmedArchivedForWs,
        sweepOwnedEmpty: false,
      });
      removedWorkspaceIds = wsCleanup.removedWorkspaceIds;
      wsSnapshotRead = wsCleanup.snapshotRead;
      remainingOwnedWorkspaceIds = wsCleanup.ownedWorkspaceIds;
      remainingOwnedExpectedTitles = wsCleanup.ownedWorkspaceExpectedTitles ?? {};
    }

    // Preserve session mappings for failed/pending sessions so cleanup-orphans can retry them.
    const forgettableTaskIds = [];
    for (const facts of deletedFacts) {
      if (facts.sessionId !== null && retryableSessionSet.has(facts.sessionId)) {
        // Ensure a durable mapping exists in sessionStore for orphan retry if the task row
        // only carried session identity inside history.json.
        if (facts.sessionRow === null && typeof deps?.sessionStore?.put === 'function') {
          const execPath = firstNonEmpty(facts.row?.executionWorkspacePath, facts.row?.executionPath, facts.row?.sourcePath);
          if (execPath !== null) {
            await deps.sessionStore.put({
              taskId: facts.taskId,
              sourcePath: firstNonEmpty(facts.row?.sourcePath, execPath),
              executionPath: execPath,
              workspaceId: facts.workspaceId ?? '',
              workspaceCreated: false,
              sessionId: facts.sessionId,
              isolation: facts.row?.isolation ?? null,
            }).catch(() => null);
          }
        }
        continue;
      }
      forgettableTaskIds.push(facts.taskId);
    }
    if (forgettableTaskIds.length > 0) {
      if (typeof deps?.sessionStore?.forgetMany === 'function') {
        await deps.sessionStore.forgetMany(forgettableTaskIds).catch(() => []);
      } else if (typeof deps?.sessionStore?.forget === 'function') {
        for (const id of forgettableTaskIds) {
          await deps.sessionStore.forget(id).catch(() => false);
        }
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

  let removedSlots = [];
  let skippedSlots = [];
  if (options.cleanSlots) {
    const foldPath = (p) => {
      if (typeof p !== 'string' || p.trim() === '') return null;
      const trimmed = p.trim().replace(/[\\/]+$/u, '');
      return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    };
    const activeSlotKeys = new Set();
    for (const row of remainingRows) {
      const sRow = sessionByTask.get(row?.taskId) ?? null;
      for (const candidatePath of [sRow?.executionPath, row?.executionWorkspacePath, row?.executionPath, row?.execution?.conversation?.workspacePath]) {
        const key = foldPath(candidatePath);
        if (key !== null) activeSlotKeys.add(key);
      }
    }
    for (const liveTask of deps?.engine?.list?.() ?? []) {
      if (FINISHED.has(liveTask?.state)) continue;
      for (const candidatePath of [liveTask?.executionPath, liveTask?.executionWorkspacePath]) {
        const key = foldPath(candidatePath);
        if (key !== null) activeSlotKeys.add(key);
      }
    }

    const candidateSlots = new Map();
    for (const facts of deletedFacts) {
      const isIsolated = facts.row?.isolation === 'isolated'
        || facts.row?.placement?.mode === 'isolated'
        || facts.sessionRow?.isolation === 'isolated';
      if (!isIsolated) continue;
      let slotPath = firstNonEmpty(
        facts.sessionRow?.executionPath,
        facts.row?.executionWorkspacePath,
        facts.row?.executionPath,
        facts.row?.execution?.conversation?.workspacePath,
      );
      if ((slotPath === null || extractSlotIdFromPath(slotPath) === null) && typeof deps?.engine?.resolveIsolatedPaths === 'function') {
        const resolved = await deps.engine.resolveIsolatedPaths(facts.row).catch(() => null);
        if (typeof resolved?.slotPath === 'string' && resolved.slotPath.trim() !== '') {
          slotPath = resolved.slotPath.trim();
        }
      }
      if (slotPath === null) continue;
      const slotId = extractSlotIdFromPath(slotPath);
      if (slotId === null) continue;
      const key = foldPath(slotPath);
      if (key === null || candidateSlots.has(key)) continue;
      candidateSlots.set(key, { slotPath, repoDir: dirname(slotPath), slotId });
    }

    const pool = deps?.engine?.slotPool ?? deps?.slotPool ?? new SlotPool();
    for (const [key, target] of candidateSlots.entries()) {
      if (activeSlotKeys.has(key)) {
        skippedSlots.push({ repoDir: target.repoDir, slotId: target.slotId, reason: 'retained-task-refs' });
        continue;
      }
      // Verify `slots.json` exists in `repoDir` before deleting so an arbitrary
      // directory named `slot-1` outside a managed slot pool can never be deleted.
      let metaRaw = null;
      try {
        metaRaw = await readFile(join(target.repoDir, 'slots.json'), 'utf8');
      } catch {
        skippedSlots.push({ repoDir: target.repoDir, slotId: target.slotId, reason: 'unmanaged-slot-dir' });
        continue;
      }
      let meta = null;
      try {
        meta = JSON.parse(metaRaw);
      } catch {
        skippedSlots.push({ repoDir: target.repoDir, slotId: target.slotId, reason: 'unmanaged-slot-dir' });
        continue;
      }
      const hasEntry = meta?.slots && (
        Array.isArray(meta.slots)
          ? meta.slots.some((s) => s?.slotId === target.slotId)
          : Boolean(meta.slots[target.slotId])
      );
      if (!hasEntry) {
        skippedSlots.push({ repoDir: target.repoDir, slotId: target.slotId, reason: 'unmanaged-slot-dir' });
        continue;
      }
      try {
        await deleteIsolatedSlot(pool, target.repoDir, target.slotId);
        removedSlots.push({ repoDir: target.repoDir, slotId: target.slotId });
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'slot-delete-failed';
        skippedSlots.push({ repoDir: target.repoDir, slotId: target.slotId, reason: code });
      }
    }
  }

  return {
    archivedSessionIds,
    alreadyArchivedSessionIds,
    missingSessionIds,
    pendingArchiveSessionIds,
    failedArchiveSessions,
    removedWorkspaceIds,
    removedPlanNodeIds,
    ...(options.cleanSlots ? { removedSlots, skippedSlots } : {}),
    snapshotRead: wsSnapshotRead,
    ...(remainingOwnedWorkspaceIds.length > 0 ? { ownedWorkspaceIds: remainingOwnedWorkspaceIds } : {}),
    ...(Object.keys(remainingOwnedExpectedTitles).length > 0
      ? { ownedWorkspaceExpectedTitles: remainingOwnedExpectedTitles }
      : {}),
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
  const alreadyArchivedSessionIds = [];
  const missingSessionIds = [];
  const pendingArchiveSessionIds = [];
  const failedArchiveSessions = [];
  const confirmedArchivedForWs = [];
  const attemptedSessionSet = new Set();
  const retryableSessionSet = new Set();
  const blockedWorkspaceIds = new Set();
  const candidateWorkspaceIds = [];
  const candidateWorkspaceSet = new Set();
  const preSnapshot = options.archiveSessions ? await readHostWorkspaceSnapshot(deps) : null;

  for (const row of orphanRows) {
    const facts = extractTaskFacts(null, row);
    if (options.archiveSessions && facts.sessionId !== null) {
      if (!activeSessionIds.has(facts.sessionId) && !attemptedSessionSet.has(facts.sessionId)) {
        attemptedSessionSet.add(facts.sessionId);
        const receipt = await archiveHostSessionDetailed(deps, facts.sessionId, preSnapshot);
        if (receipt.status === 'archived') {
          archivedSessionIds.push(facts.sessionId);
          confirmedArchivedForWs.push(facts.sessionId);
        } else if (receipt.status === 'already-archived') {
          alreadyArchivedSessionIds.push(facts.sessionId);
          confirmedArchivedForWs.push(facts.sessionId);
        } else if (receipt.status === 'missing') {
          missingSessionIds.push(facts.sessionId);
        } else if (receipt.status === 'pending-client') {
          pendingArchiveSessionIds.push(facts.sessionId);
          retryableSessionSet.add(facts.sessionId);
        } else {
          failedArchiveSessions.push({
            sessionId: facts.sessionId,
            reason: receipt.reason ?? 'archive-failed',
            code: receipt.code ?? 'ARCHIVE_FAILED',
            retryable: receipt.retryable !== false,
          });
          retryableSessionSet.add(facts.sessionId);
        }
      }
      if (retryableSessionSet.has(facts.sessionId) && facts.workspaceId !== null) {
        blockedWorkspaceIds.add(facts.workspaceId);
      }
    }
    if (options.archiveSessions && facts.workspaceId !== null && !activeWorkspaceIds.has(facts.workspaceId) && !candidateWorkspaceSet.has(facts.workspaceId)) {
      candidateWorkspaceSet.add(facts.workspaceId);
      candidateWorkspaceIds.push(facts.workspaceId);
    }
  }

  let removedWorkspaceIds = [];
  let wsSnapshotRead = false;
  let remainingOwnedWorkspaceIds = [];
  let remainingOwnedExpectedTitles = {};
  if (options.archiveSessions) {
    const wsCleanup = await cleanupEmptyDispatchedWorkspaces(deps, {
      candidateWorkspaceIds,
      activeWorkspaceIds,
      blockedWorkspaceIds,
      archivedSessionIds: confirmedArchivedForWs,
      sweepOwnedEmpty: true,
    });
    removedWorkspaceIds = wsCleanup.removedWorkspaceIds;
    wsSnapshotRead = wsCleanup.snapshotRead;
    remainingOwnedWorkspaceIds = wsCleanup.ownedWorkspaceIds;
    remainingOwnedExpectedTitles = wsCleanup.ownedWorkspaceExpectedTitles ?? {};
  }

  const forgettableOrphanIds = [];
  if (options.archiveSessions) {
    for (const row of orphanRows) {
      const facts = extractTaskFacts(null, row);
      if (facts.sessionId !== null && retryableSessionSet.has(facts.sessionId)) continue;
      forgettableOrphanIds.push(row.taskId);
    }
  }

  if (options.archiveSessions && forgettableOrphanIds.length > 0) {
    if (typeof deps?.sessionStore?.forgetMany === 'function') {
      await deps.sessionStore.forgetMany(forgettableOrphanIds).catch(() => []);
    } else if (typeof deps?.sessionStore?.forget === 'function') {
      for (const id of forgettableOrphanIds) {
        await deps.sessionStore.forget(id).catch(() => false);
      }
    }
  }

  return {
    orphanSessionsForgotten: options.archiveSessions ? forgettableOrphanIds.length : 0,
    cleaned: {
      archivedSessionIds,
      alreadyArchivedSessionIds,
      missingSessionIds,
      pendingArchiveSessionIds,
      failedArchiveSessions,
      removedWorkspaceIds,
      snapshotRead: wsSnapshotRead,
      ...(options.archiveSessions ? {
        sweepOwnedEmpty: true,
        activeWorkspaceIds: [...activeWorkspaceIds],
        ...(remainingOwnedWorkspaceIds.length > 0 ? { ownedWorkspaceIds: remainingOwnedWorkspaceIds } : {}),
        ...(Object.keys(remainingOwnedExpectedTitles).length > 0
          ? { ownedWorkspaceExpectedTitles: remainingOwnedExpectedTitles }
          : {}),
      } : {}),
      ...(candidateWorkspaceIds.length > 0 ? { candidateWorkspaceIds } : {}),
    },
    retained: {
      sourceFiles: true,
    },
  };
}

/**
 * Inspect whether an isolated slot directory currently holds an active lease,
 * preparing process, or unconfirmed stop marker on disk (`slots.json`).
 * Missing `slots.json` returns `false` (the slot may already have been pruned
 * while its empty DSH Workspace registration remains).
 * @param {string | null} executionPath - isolated slot directory path.
 * @returns {Promise<boolean>} true if slot is actively leased/busy.
 */
async function isSlotLeasedOnDisk(executionPath) {
  if (typeof executionPath !== 'string' || executionPath.trim() === '') return false;
  const slotId = extractSlotIdFromPath(executionPath);
  if (slotId === null) return false;
  const metaPath = join(dirname(executionPath), 'slots.json');
  let raw;
  try {
    raw = await readFile(metaPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    // Fail closed when metadata exists but cannot be read.
    return true;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return true;
  }
  let entry = null;
  if (Array.isArray(parsed?.slots)) {
    entry = parsed.slots.find((slot) => slot?.slotId === slotId) ?? null;
  } else if (parsed?.slots && typeof parsed.slots === 'object') {
    entry = parsed.slots[slotId] ?? null;
  }
  if (!entry) return false;
  if (entry.state === 'leased' || entry.state === 'preparing') return true;
  if (typeof entry.leasedBy === 'string' && entry.leasedBy.trim() !== '') return true;
  if (entry.stopUnconfirmed === true) return true;
  if (Number.isSafeInteger(entry.preparingPid) && entry.preparingPid > 0) return true;
  return false;
}

function isWorkspacePathLocked(deps, executionPath) {
  if (typeof executionPath !== 'string' || executionPath.trim() === '') return false;
  const locks = deps?.locks ?? deps?.engine?.locks ?? null;
  if (locks === null || locks === undefined) return false;
  if (typeof locks.isLocked === 'function') {
    try {
      return locks.isLocked(executionPath) === true;
    } catch {
      return true;
    }
  }
  if (locks.held instanceof Map) {
    const normalized = executionPath.trim().replace(/[\\/]+$/u, '');
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    return locks.held.has(key);
  }
  return false;
}

function emptyReasonLabel(reason) {
  return EMPTY_WORKSPACE_REASON_LABELS[reason] ?? '条件不满足，保留原位';
}

/**
 * Build a strictly read-only preview of TaskBridge-related DSH Workspaces,
 * separating proven-empty isolated registrations eligible for removal from
 * workspaces that must remain untouched (with explicit reasons).
 *
 * Never writes any file, credential, task record, or DSH Workspace mutation.
 * @param {object} deps - `{ workspaces, sessionStore, history, engine, locks }`.
 * @returns {Promise<object>} `{ snapshotAvailable, removable, retained, reason? }`.
 */
export async function previewEmptyWorkspaces(deps, options = {}) {
  const ignoreLockedPath = typeof options?.ignoreLockedPath === 'string' && options.ignoreLockedPath.trim() !== ''
    ? (process.platform === 'win32'
      ? options.ignoreLockedPath.trim().replace(/[\\/]+$/u, '').toLowerCase()
      : options.ignoreLockedPath.trim().replace(/[\\/]+$/u, ''))
    : null;
  const snapshot = await readHostWorkspaceSnapshot(deps);
  if (snapshot === null) {
    return {
      snapshotAvailable: false,
      reason: 'snapshot-unavailable',
      reasonLabel: emptyReasonLabel('snapshot-unavailable'),
      removable: [],
      retained: [],
    };
  }

  let historyReadable = true;
  let archivedTasks = [];
  if (typeof deps?.history?.load === 'function') {
    try {
      const loaded = await deps.history.load();
      archivedTasks = Array.isArray(loaded) ? loaded : [];
    } catch {
      historyReadable = false;
      archivedTasks = [];
    }
  }

  const liveTasks = deps?.engine?.list?.() ?? [];
  const allTasks = [...archivedTasks, ...liveTasks];
  let sessionRows = [];
  if (typeof deps?.sessionStore?.list === 'function') {
    try {
      sessionRows = await deps.sessionStore.list();
    } catch {
      return {
        snapshotAvailable: false,
        reason: 'snapshot-unavailable',
        reasonLabel: emptyReasonLabel('snapshot-unavailable'),
        removable: [],
        retained: [],
      };
    }
  }
  const sessionByTask = new Map(sessionRows.map((row) => [row.taskId, row]));
  const knownRowsById = new Map(
    allTasks
      .filter((row) => typeof row?.taskId === 'string' && row.taskId !== '')
      .map((row) => [row.taskId, row]),
  );

  const referencedWorkspaceIds = new Set();
  const liveWorkspaceIds = collectLiveEngineWorkspaceIds(deps);
  for (const wid of liveWorkspaceIds) referencedWorkspaceIds.add(wid);
  for (const row of allTasks) {
    const facts = extractTaskFacts(row, sessionByTask.get(row?.taskId));
    if (facts.workspaceId !== null) referencedWorkspaceIds.add(facts.workspaceId);
  }
  const reserved = collectReservedContinuationRefs(allTasks, knownRowsById, sessionByTask, deps?.engine);
  for (const wid of reserved.workspaceIds) referencedWorkspaceIds.add(wid);

  const cleanupTaskIds = deps?.engine?.cleanupIds instanceof Set ? deps.engine.cleanupIds : new Set();
  const pendingCleanupWorkspaceIds = new Set();
  for (const taskId of cleanupTaskIds) {
    const facts = extractTaskFacts(knownRowsById.get(taskId) ?? null, sessionByTask.get(taskId) ?? null);
    if (facts.workspaceId !== null) pendingCleanupWorkspaceIds.add(facts.workspaceId);
  }

  const credentialsById = new Map();
  if (typeof deps?.sessionStore?.listWorkspaceCredentials === 'function') {
    try {
      for (const raw of await deps.sessionStore.listWorkspaceCredentials()) {
        const cred = normalizeWorkspaceCredential(raw);
        if (cred !== null) credentialsById.set(cred.workspaceId, cred);
      }
    } catch {
      return {
        snapshotAvailable: false,
        reason: 'snapshot-unavailable',
        reasonLabel: emptyReasonLabel('snapshot-unavailable'),
        removable: [],
        retained: [],
      };
    }
  }

  const ownedIds = new Set();
  if (typeof deps?.sessionStore?.listOwnedWorkspaceIds === 'function') {
    try {
      for (const wid of await deps.sessionStore.listOwnedWorkspaceIds()) {
        if (typeof wid === 'string' && wid.trim() !== '') ownedIds.add(wid.trim());
      }
    } catch {
      // Fail closed: omit legacy hints if unreadable.
    }
  }
  const sessionRowWorkspaceIds = new Set(
    sessionRows
      .map((row) => (typeof row?.workspaceId === 'string' ? row.workspaceId.trim() : ''))
      .filter(Boolean),
  );

  const removable = [];
  const retained = [];
  const archivedSessionSet = snapshot.archivedSessionIds instanceof Set ? snapshot.archivedSessionIds : new Set();

  for (const item of snapshot.items) {
    const wid = item.workspaceId;
    const cred = credentialsById.get(wid) ?? null;
    const isTaskBridgeRelated = cred !== null
      || ownedIds.has(wid)
      || sessionRowWorkspaceIds.has(wid)
      || isTaskBridgeDisplayTitle(item.title);
    if (!isTaskBridgeRelated) continue;

    const sessionList = Array.isArray(item.sessionIds) ? item.sessionIds : null;
    const sessionCount = sessionList === null ? null : sessionList.length;
    const archivedSessionCount = sessionList === null
      ? null
      : sessionList.filter((sid) => archivedSessionSet.has(sid)).length;
    const activeSessionCount = sessionList === null ? null : sessionCount - archivedSessionCount;

    const baseInfo = {
      workspaceId: wid,
      title: item.title ?? '',
      path: item.path ?? cred?.executionPath ?? null,
      repoName: cred?.repoName ?? null,
      slotId: cred?.slotId ?? extractSlotIdFromPath(item.path ?? cred?.executionPath ?? null),
      sourcePathDigest: cred?.sourcePathDigest ?? null,
      createdAt: cred?.createdAt ?? null,
      sessionCount,
      archivedSessionCount,
    };

    const retain = (reason) => {
      retained.push({
        ...baseInfo,
        reason,
        reasonLabel: emptyReasonLabel(reason),
      });
    };

    if (!historyReadable) {
      retain('history-unreadable');
      continue;
    }
    let isLegacyParent = false;
    try {
      isLegacyParent = (await readLegacyParentReceipt(deps?.dataDir, wid)) !== null;
    } catch {
      isLegacyParent = true;
    }
    if (isLegacyParent) {
      retain('legacy-parent-registration');
      continue;
    }
    if (cred === null) {
      retain('legacy-missing-credential');
      continue;
    }
    if (cred.isolation !== 'isolated' || cred.slotId === null) {
      retain('shared-workspace');
      continue;
    }
    const itemPathDigest = typeof item.path === 'string' && item.path.trim() !== ''
      ? pathDigest(item.path.trim())
      : null;
    if (!isPathDigest(itemPathDigest) || itemPathDigest !== cred.executionPathDigest) {
      retain('path-mismatch');
      continue;
    }
    if (cred.expectedTitle === null || item.title !== cred.expectedTitle) {
      retain('user-renamed');
      continue;
    }
    if (sessionList === null) {
      retain('unverified-sessions');
      continue;
    }
    if (activeSessionCount > 0) {
      retain('active-sessions');
      continue;
    }
    if (archivedSessionCount > 0) {
      retain('archived-sessions');
      continue;
    }
    if (pendingCleanupWorkspaceIds.has(wid)) {
      retain('pending-cleanup');
      continue;
    }
    if (referencedWorkspaceIds.has(wid)) {
      retain('retained-task-refs');
      continue;
    }
    const normalizedExecPath = typeof cred.executionPath === 'string'
      ? (process.platform === 'win32'
        ? cred.executionPath.trim().replace(/[\\/]+$/u, '').toLowerCase()
        : cred.executionPath.trim().replace(/[\\/]+$/u, ''))
      : null;
    const lockedByOther = ignoreLockedPath !== null && normalizedExecPath === ignoreLockedPath
      ? false
      : isWorkspacePathLocked(deps, cred.executionPath);
    if (lockedByOther || await isSlotLeasedOnDisk(cred.executionPath)) {
      retain('active-lease');
      continue;
    }

    removable.push({
      ...baseInfo,
      evidence: 'verified-isolated-empty-registration',
      impact: '仅移除 DSH 侧栏空工作区登记，不删除磁盘目录、源仓、槽位缓存、任务记录或任何对话',
    });
  }

  return {
    snapshotAvailable: true,
    removable,
    retained,
  };
}

export function validateEmptyWorkspaceCleanupRequest(body) {
  if (!isObject(body) || Object.keys(body).some((key) => !ALLOWED_EMPTY_WORKSPACE_KEYS.has(key))) {
    invalid('expected explicit confirmation and a bounded workspaceIds list');
  }
  if (body.confirm !== true) {
    invalid('empty workspace cleanup requires explicit confirmation', { field: 'confirm' });
  }
  if (!Array.isArray(body.workspaceIds) || body.workspaceIds.length === 0 || body.workspaceIds.length > MAX_EMPTY_WORKSPACE_CLEANUP) {
    invalid('select a bounded list of empty workspaces to unregister', {
      field: 'workspaceIds',
      limit: MAX_EMPTY_WORKSPACE_CLEANUP,
    });
  }
  const seen = new Set();
  const workspaceIds = [];
  for (let index = 0; index < body.workspaceIds.length; index += 1) {
    const id = body.workspaceIds[index];
    if (!isId(id) || seen.has(id)) {
      invalid('expected unique workspace ids', { field: 'workspaceIds', index });
    }
    seen.add(id);
    workspaceIds.push(id);
  }
  return { workspaceIds };
}

/**
 * Unregister explicitly confirmed, verified-empty isolated DSH Workspace
 * registrations. Re-validates every precondition immediately before each
 * deletion and acquires the per-path mutex when available so a concurrent
 * dispatch/reuse cannot race with removal.
 *
 * Never touches disk directories, source repos, slot caches, Store, Git
 * metadata, task records, or chats.
 * @param {object} deps - runtime dependencies.
 * @param {object} body - `{ confirm: true, workspaceIds: string[] }`.
 * @returns {Promise<object>} per-workspace outcome.
 */
export async function runEmptyWorkspaceCleanup(deps, body) {
  const { workspaceIds } = validateEmptyWorkspaceCleanupRequest(body);
  return await serializeEmptyWorkspaceCleanup(async () => {
    const removed = [];
    const skipped = [];
    const failed = [];
    const locks = deps?.locks ?? deps?.engine?.locks ?? null;

    for (const workspaceId of workspaceIds) {
      const freshPreview = await previewEmptyWorkspaces(deps);
      if (!freshPreview.snapshotAvailable) {
        skipped.push({
          workspaceId,
          reason: 'snapshot-unavailable',
          reasonLabel: emptyReasonLabel('snapshot-unavailable'),
        });
        continue;
      }
      const candidate = freshPreview.removable.find((entry) => entry.workspaceId === workspaceId) ?? null;
      if (candidate === null) {
        const kept = freshPreview.retained.find((entry) => entry.workspaceId === workspaceId) ?? null;
        const reason = kept?.reason ?? 'not-found';
        skipped.push({
          workspaceId,
          reason,
          reasonLabel: kept?.reasonLabel ?? emptyReasonLabel(reason),
        });
        continue;
      }

      // Mutually exclusive with dispatch/slot reuse on the same execution path.
      let heldLock = null;
      if (candidate.path && typeof locks?.acquire === 'function' && typeof locks?.release === 'function') {
        try {
          heldLock = locks.acquire(candidate.path, { taskId: 'empty-workspace-cleanup', explicitRelease: true });
        } catch {
          skipped.push({
            workspaceId,
            reason: 'workspace-busy',
            reasonLabel: emptyReasonLabel('workspace-busy'),
          });
          continue;
        }
      }

      try {
        // Re-check once more inside our own path lock before calling the host controller.
        const lockedPreview = await previewEmptyWorkspaces(deps, {
          ignoreLockedPath: heldLock !== null ? candidate.path : null,
        });
        if (!lockedPreview.snapshotAvailable) {
          skipped.push({
            workspaceId,
            reason: 'snapshot-unavailable',
            reasonLabel: emptyReasonLabel('snapshot-unavailable'),
          });
          continue;
        }
        const rechecked = lockedPreview.removable.find((entry) => entry.workspaceId === workspaceId) ?? null;
        if (rechecked === null) {
          const kept = lockedPreview.retained.find((entry) => entry.workspaceId === workspaceId) ?? null;
          const reason = kept?.reason ?? 'not-found';
          skipped.push({
            workspaceId,
            reason,
            reasonLabel: kept?.reasonLabel ?? emptyReasonLabel(reason),
          });
          continue;
        }

        const deleted = await tryDeleteHostWorkspace(deps, workspaceId);
        if (deleted) {
          removed.push(workspaceId);
          if (typeof deps?.sessionStore?.forgetWorkspaceCredentials === 'function') {
            await deps.sessionStore.forgetWorkspaceCredentials([workspaceId]).catch(() => []);
          } else if (typeof deps?.sessionStore?.forgetOwnedWorkspaces === 'function') {
            await deps.sessionStore.forgetOwnedWorkspaces([workspaceId]).catch(() => []);
          }
        } else {
          failed.push({
            workspaceId,
            reason: 'host-delete-refused',
            reasonLabel: emptyReasonLabel('host-delete-refused'),
          });
        }
      } finally {
        if (heldLock !== null) {
          try {
            locks.release(candidate.path, heldLock.nonce);
          } catch {
            // Ignore already-released lock on shutdown.
          }
        }
      }
    }

    return {
      removed,
      skipped,
      failed,
      retained: {
        diskFiles: true,
        sourceRepos: true,
        slotCaches: true,
        store: true,
        taskRecords: true,
        sessions: true,
      },
    };
  });
}
