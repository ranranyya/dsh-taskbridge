// TaskBridge-only task record cleanup & isolated-storage delete guardrails (S3).
//
// Native DSH session archiving/deletion, orphan session scanning, empty workspace
// sweeping, and coupled cleanup options (`archiveSessions`, `cleanPlans`, `cleanSlots`)
// are retired. Cleanup strictly operates on TaskBridge's own durable task history
// after re-verifying all relational, liveness, stop-proof, review, and promotion
// blockers inside the history write queue.

import { readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CANDIDATE_REF_PREFIX, deleteStoreRef, runGitRaw } from '../workspace/placement/store.js';
import { indexTaskRelations } from './task-tree.js';
import { HISTORY_CODES, HISTORY_DELETE_MAX_TASKS } from './history.js';
import {
  classifyHistoricalStopProof,
  extractRowSessionId,
  provenHistoricalNeverStarted,
} from './lifecycle-facts.js';
import { readLegacyPlans } from './plan-store.js';

export const MAX_CLEANUP_CHAINS = 100;
const FINISHED = new Set(['awaiting-host-review', 'failed', 'cancelled', 'interrupted']);
const ALLOWED_CLEANUP_KEYS = new Set(['chains', 'confirm', 'archiveSessions', 'cleanPlans', 'cleanSlots']);
const RETIRED_COUPLED_OPTIONS = Object.freeze(['archiveSessions', 'cleanPlans', 'cleanSlots']);

export const CLEANUP_CODES = Object.freeze({
  invalid: 'CLEANUP_INVALID',
  retiredOption: 'CLEANUP_OPTION_RETIRED',
  notFound: 'CLEANUP_CHAIN_NOT_FOUND',
  stale: 'CLEANUP_STALE',
  live: 'CLEANUP_CHAIN_LIVE',
  notDurable: 'CLEANUP_NOT_DURABLE',
  stopUnconfirmed: 'CLEANUP_STOP_UNCONFIRMED',
  unreviewedCandidate: 'CLEANUP_UNREVIEWED_CANDIDATE',
  relationAnomaly: 'CLEANUP_RELATION_ANOMALY',
  legacyPlanUnreadable: 'CLEANUP_LEGACY_PLAN_UNREADABLE',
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

/**
 * Validate an explicit record-cleanup request.
 * Coupled options (`archiveSessions`, `cleanPlans`, `cleanSlots`) with `true` are
 * refused whole BEFORE any write occurs; explicit `false` from older clients is
 * accepted as unselected.
 */
export function validateCleanupRequest(body) {
  if (!isObject(body) || Object.keys(body).some((key) => !ALLOWED_CLEANUP_KEYS.has(key))) {
    invalid('expected only chains and explicit confirmation');
  }
  if (body.confirm !== true) invalid('cleanup requires explicit confirmation', { field: 'confirm' });
  for (const flag of RETIRED_COUPLED_OPTIONS) {
    if (body[flag] === undefined || body[flag] === false) continue;
    if (body[flag] === true) {
      throw new CleanupError(
        CLEANUP_CODES.retiredOption,
        `coupled cleanup option "${flag}" is retired; manage DSH sessions, plans, and isolated storage separately`,
        { field: flag, retired: true, deleted: 0 },
      );
    }
    invalid(`${flag} must be a boolean`, { field: flag });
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
  return { chains };
}

async function readLegacyPlanNodesForCleanup(deps) {
  const reader = deps.plans ?? deps.engine?.plans ?? null;
  if (reader && typeof reader.load === 'function') {
    return { nodes: await reader.load(), error: null };
  }
  const dataDir = deps.dataDir ?? deps.engine?.deps?.dataDir ?? deps.history?.dir ?? null;
  if (typeof dataDir === 'string' && dataDir.trim() !== '') {
    const { nodes } = await readLegacyPlans(dataDir);
    return { nodes, error: null };
  }
  return { nodes: [], error: null };
}

function cleanupContext(engine, archived, legacyPlans, legacyPlanError = null) {
  const live = engine?.list?.() ?? [];
  const liveById = new Map(live.map((row) => [row.taskId, row]));
  const archivedById = new Map(archived.map((row) => [row.taskId, row]));
  const merged = new Map([...archivedById, ...liveById]);
  const index = indexTaskRelations([...merged.values()], legacyPlans);
  return {
    byChain: index.byChain,
    liveById,
    archivedById,
    continuations: index.continuations,
    taskChildren: index.taskChildren,
    planParents: index.planParents,
    legacyPlanError,
    engine,
  };
}

async function cleanupRepoDirs(engine, rows) {
  const dirs = new Map();
  for (const row of rows) {
    if (row.isolation !== 'isolated' && row.placement?.mode !== 'isolated') continue;
    const paths = await engine?.resolveIsolatedPaths?.(row);
    const dir = paths?.slotPath
      ? dirname(paths.slotPath)
      : (typeof row.placement?.storePath === 'string' && row.placement.storePath.trim() !== ''
        ? dirname(row.placement.storePath)
        : (typeof row.placement?.slotPath === 'string' && row.placement.slotPath.trim() !== ''
          ? dirname(row.placement.slotPath)
          : null));
    if (dir) dirs.set(row.taskId, dir);
  }
  return dirs;
}

function isLegacyArchivedVerificationFinished(row) {
  return Boolean(
    row
    && row.state === 'awaiting-host-verification'
    && row.isolation !== 'isolated'
    && row.placement?.mode !== 'isolated',
  );
}

async function isLegacyRowStopVerifiedForCleanup(row, engine) {
  if (!row || typeof row !== 'object') return false;
  if (!FINISHED.has(row.state) && !isLegacyArchivedVerificationFinished(row)) return false;
  if (classifyHistoricalStopProof(row) !== 'unknown') return false;
  if (provenHistoricalNeverStarted(row)) return true;

  const sessionId = extractRowSessionId(row);
  const canProbeSession = typeof engine?.isNativeSessionQuiescent === 'function';
  // Legacy records predating `cleanupSettled` (1.9.x / pre-test17) are verified when:
  //   1. `nativeStopped: true` was explicitly recorded (before `cleanupSettled` existed), OR
  //   2. The row has a recorded `endedAt` AND either restart-interrupted closure or a
  //      live quiescence probe confirming its recorded native session is quiescent.
  // An archived row lacking both `nativeStopped: true` and a live quiescence proof
  // (e.g. missing sessionId or no quiescence probe) remains `CLEANUP_STOP_UNCONFIRMED`.
  const hasExplicitNativeStop = row.nativeStopped === true;
  const hasLiveQuiescenceProof = typeof row.endedAt === 'number'
    && (row.state === 'interrupted' || (sessionId !== null && canProbeSession));
  if (!hasExplicitNativeStop && !hasLiveQuiescenceProof) return false;

  if (sessionId && canProbeSession) {
    const quiescent = await engine.isNativeSessionQuiescent(sessionId).catch(() => ({ ok: false }));
    if (!quiescent?.ok) return false;
  }

  const isIsolated = row.isolation === 'isolated' || row.placement?.mode === 'isolated';
  if (isIsolated && typeof engine?.inspectHistoricalSlotSettlement === 'function') {
    const slotCheck = await engine.inspectHistoricalSlotSettlement(row, { allowRelease: false })
      .catch(() => ({ ok: false, state: 'read-error' }));
    if (!slotCheck?.ok && slotCheck?.state !== 'metadata-missing') return false;
  } else if (!isIsolated && typeof row.sourcePath === 'string' && row.sourcePath !== ''
    && typeof engine?.locks?.isLocked === 'function') {
    if (engine.locks.isLocked(row.sourcePath)) return false;
  }
  return true;
}

async function resolveLegacyStopProofs(engine, rows, liveById = null) {
  const verified = new Set();
  for (const row of rows) {
    if (!row?.taskId || liveById?.has(row.taskId)) continue;
    if (classifyHistoricalStopProof(row) !== 'unknown' || provenHistoricalNeverStarted(row)) continue;
    if (await isLegacyRowStopVerifiedForCleanup(row, engine)) {
      verified.add(row.taskId);
    }
  }
  return verified;
}

function isStopUnconfirmedForCleanup(live, archived, legacyStopVerified = null) {
  if (live) {
    const status = classifyHistoricalStopProof(live);
    if (status === 'unconfirmed') return true;
    if (status === 'unknown' && !provenHistoricalNeverStarted(live)) return true;
  }
  if (archived) {
    const status = classifyHistoricalStopProof(archived);
    if (status === 'unconfirmed') return true;
    if (status === 'unknown' && !provenHistoricalNeverStarted(archived)) {
      if (live || !legacyStopVerified?.has(archived.taskId)) return true;
    }
  }
  return false;
}

function isUnreviewedIsolatedCandidate(row) {
  if (!row || typeof row !== 'object') return false;
  const isIsolated = row.isolation === 'isolated' || row.placement?.mode === 'isolated';
  return isIsolated
    && row.state === 'awaiting-host-review'
    && !['accepted', 'changes-requested'].includes(row.hostAcceptance?.state)
    && typeof row.placement?.candidateCommit === 'string'
    && row.placement.candidateCommit.trim() !== '';
}

function blockersFor(chain, context) {
  const blockers = new Set();
  const members = new Set(chain.taskIds);
  if (context.legacyPlanError) blockers.add(CLEANUP_CODES.legacyPlanUnreadable);
  if ((Array.isArray(chain.anomalies) && chain.anomalies.length > 0) || chain.brokenContinuation != null) {
    blockers.add(CLEANUP_CODES.relationAnomaly);
  }
  for (const taskId of members) {
    const live = context.liveById.get(taskId);
    const archived = context.archivedById.get(taskId);
    const liveUnfinished = Boolean(live && !FINISHED.has(live.state));
    const archivedUnfinished = Boolean(
      archived
      && !FINISHED.has(archived.state)
      && !(live === undefined && isLegacyArchivedVerificationFinished(archived)),
    );
    if (liveUnfinished || archivedUnfinished) {
      blockers.add(CLEANUP_CODES.live);
    } else if (!archived || (live && !context.engine?.isTaskSettledForCleanup?.(taskId))) {
      blockers.add(CLEANUP_CODES.notDurable);
    } else if (isStopUnconfirmedForCleanup(live, archived, context.legacyStopVerified)) {
      blockers.add(CLEANUP_CODES.stopUnconfirmed);
    }
    const row = archived ?? live;
    if (row?.isolation === 'isolated' || row?.placement?.mode === 'isolated' || live?.placement?.mode === 'isolated') {
      const disk = context.engine?.cleanupPromotionState?.(row, context.repoDirs?.get(taskId));
      const promotion = disk ?? live?.placement?.promotion ?? archived?.placement?.promotion;
      if (promotion?.state === 'applying' || promotion?.state === 'needs-attention'
        || (promotion?.state === 'applied' && archived?.hostAcceptance?.state !== 'accepted')) {
        blockers.add(CLEANUP_CODES.promotion);
      }
      if (isUnreviewedIsolatedCandidate(row)) {
        blockers.add(CLEANUP_CODES.unreviewedCandidate);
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
  let legacyPlans = [];
  let legacyPlanError = null;
  try {
    ({ nodes: legacyPlans } = await readLegacyPlanNodesForCleanup(deps));
  } catch (error) {
    legacyPlanError = error;
  }
  const context = cleanupContext(deps.engine, archived, legacyPlans, legacyPlanError);
  context.repoDirs = await cleanupRepoDirs(deps.engine, archived);
  context.legacyStopVerified = await resolveLegacyStopProofs(deps.engine, archived, context.liveById);
  const chains = [...context.byChain.values()].map((chain) => {
    const blockers = blockersFor(chain, context);
    return { chainId: chain.chainId, taskIds: [...chain.taskIds], eligible: blockers.length === 0, blockers };
  });
  return { chains, ...(legacyPlanError ? { legacyPlansUnavailable: true } : {}) };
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
  const { chains } = validateCleanupRequest(body);
  const store = deps.history;
  const engine = deps.engine;
  if (typeof store?.deleteMany !== 'function') {
    throw new CleanupError(CLEANUP_CODES.unavailable, 'task record cleanup is unavailable');
  }
  const ids = chains.flatMap((chain) => chain.taskIds);
  const idsSet = new Set(ids);
  let repoDirs;
  let legacyPlans;
  let result;
  try {
    try {
      ({ nodes: legacyPlans } = await readLegacyPlanNodesForCleanup(deps));
    } catch {
      throw new CleanupError(
        CLEANUP_CODES.legacyPlanUnreadable,
        'legacy plan metadata is unreadable; refusing record cleanup until plan.json is inspected',
        { deleted: 0 },
      );
    }
    const selectedRows = (await store.load()).filter((row) => idsSet.has(row.taskId));
    const liveIds = new Set((engine?.list?.() ?? []).map((row) => row.taskId));
    repoDirs = await cleanupRepoDirs(engine, selectedRows);
    const legacyStopVerified = await resolveLegacyStopProofs(engine, selectedRows, liveIds);
    let release;
    try {
      result = await store.deleteMany(ids, {
        beforeWrite(archived) {
          // Re-check latest live + persisted state synchronously inside the history write queue.
          const context = cleanupContext(engine, archived, legacyPlans);
          context.repoDirs = repoDirs;
          context.legacyStopVerified = legacyStopVerified;
          checkBatch(chains, context);
          release = engine?.reserveCleanupIds?.(ids);
        },
        afterWrite(deletedIds) {
          engine?.forgetCleanedRecords?.(deletedIds);
        },
      });
    } finally {
      release?.();
    }
  } catch (error) {
    if (error instanceof CleanupError) throw error;
    const code = error?.code === HISTORY_CODES.deleteInvalid ? CLEANUP_CODES.stale
      : error?.code === HISTORY_CODES.writeFailed ? CLEANUP_CODES.failed : CLEANUP_CODES.unavailable;
    throw new CleanupError(code, 'the task records could not be removed', { deleted: 0 });
  }

  for (const taskId of result.deletedTaskIds) {
    const repoDir = repoDirs.get(taskId);
    if (repoDir) {
      await deleteStoreRef(join(repoDir, 'store.git'), CANDIDATE_REF_PREFIX + taskId).catch(() => {});
    }
  }

  return {
    chains: chains.length,
    tasks: result.deletedTaskIds.length,
    ...result,
    retained: { sessions: true, workspaces: true, sourceFiles: true, plans: true },
  };
}

function foldPathKey(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const trimmed = value.trim().replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Guardrail moved from retired `cleanSlots` to independent isolated-storage deletion (S3).
 * Refuses deleting a slot or repository store while any live/unsettled task, pending
 * host verification, or unresolved promotion/backup still references it.
 */
export async function assertIsolatedStorageDeletable(deps, { repoDir, slotId = null }) {
  const targetSlotKey = slotId ? foldPathKey(join(repoDir, slotId)) : null;
  const targetRepoKey = foldPathKey(repoDir);
  const targetRepoName = basename(repoDir);
  const matchesTarget = (row) => {
    const candidates = [
      row?.placement?.slotPath,
      row?.executionPath,
      row?.executionWorkspacePath,
      row?.execution?.conversation?.workspacePath,
    ].map(foldPathKey).filter(Boolean);
    if (targetSlotKey !== null) return candidates.includes(targetSlotKey);
    const repoMatches = candidates.some((c) => foldPathKey(dirname(c)) === targetRepoKey || c === targetRepoKey);
    const storePath = foldPathKey(row?.placement?.storePath);
    const repoKeyMatch = typeof row?.placement?.repoKey === 'string' && row.placement.repoKey === targetRepoName;
    return repoMatches || repoKeyMatch || (storePath !== null && foldPathKey(dirname(storePath)) === targetRepoKey);
  };

  const liveTasks = deps.engine?.list?.() ?? [];
  const liveById = new Map(liveTasks.map((row) => [row.taskId, row]));
  const archived = typeof deps.history?.load === 'function'
    ? await deps.history.load().catch(() => {
      throw new CleanupError(CLEANUP_CODES.unavailable, 'history is unreadable; refusing isolated storage deletion');
    })
    : [];
  const matchedArchived = archived.filter((row) => matchesTarget(row));
  const legacyStopVerified = await resolveLegacyStopProofs(deps.engine, matchedArchived, liveById);
  const allRows = [
    ...liveTasks.filter((row) => matchesTarget(row)).map((row) => ({ row, isLive: true })),
    ...matchedArchived.map((row) => ({ row, isLive: false })),
  ];

  for (const { row, isLive } of allRows) {
    const blockedByStop = isLive
      ? isStopUnconfirmedForCleanup(row, null)
      : isStopUnconfirmedForCleanup(liveById.get(row.taskId) ?? null, row, legacyStopVerified);
    if (!FINISHED.has(row.state) || blockedByStop) {
      throw new CleanupError(
        'ISOLATION_SLOT_IN_USE',
        'cannot delete isolated storage referenced by an active, pending-verification, or stop-unconfirmed task',
        { taskId: row.taskId, slotId },
      );
    }
    const promo = deps.engine?.cleanupPromotionState?.(row, repoDir) ?? row?.placement?.promotion ?? null;
    if (promo?.state === 'applying' || promo?.state === 'needs-attention'
      || (promo?.state === 'applied' && row?.hostAcceptance?.state !== 'accepted')) {
      throw new CleanupError(
        'ISOLATION_STORE_IN_USE',
        'cannot delete isolated storage while a promotion transaction or receipt recovery is unresolved',
        { taskId: row.taskId, slotId, promotionState: promo.state },
      );
    }
    if (slotId === null && isUnreviewedIsolatedCandidate(row)) {
      throw new CleanupError(
        'ISOLATION_STORE_IN_USE',
        'cannot delete isolated repository Store while an unreviewed sealed candidate still exists',
        { taskId: row.taskId },
      );
    }
  }

  if (slotId === null) {
    const backupRoot = join(repoDir, 'promote-backup');
    const backupEntries = await readdir(backupRoot).catch((error) => (error?.code === 'ENOENT' ? [] : null));
    if (backupEntries === null || backupEntries.length > 0) {
      throw new CleanupError(
        'ISOLATION_STORE_IN_USE',
        'cannot delete isolated repository Store while promote-backup records exist or are unreadable',
        { repoDir },
      );
    }
    const storePath = join(repoDir, 'store.git');
    const refScan = await runGitRaw(['--git-dir', storePath, 'for-each-ref', '--format=%(refname) %(objectname)', CANDIDATE_REF_PREFIX])
      .catch(() => ({ code: 1, stdout: '' }));
    if (refScan.code !== 0 || refScan.stderr?.trim()) {
      throw new CleanupError(
        'ISOLATION_STORE_IN_USE',
        'cannot inspect isolated Store candidate refs; refusing Store deletion',
        { repoDir },
      );
    }
    const byId = new Map();
    for (const row of archived) if (matchesTarget(row)) byId.set(row.taskId, row);
    for (const row of liveTasks) if (matchesTarget(row)) byId.set(row.taskId, row);
    for (const ref of refScan.stdout.trim().split(/\r?\n/u).filter(Boolean)) {
      const [refName, commit] = ref.split(' ');
      const taskId = refName.slice(CANDIDATE_REF_PREFIX.length);
      const row = byId.get(taskId);
      const settledAndDismissed = commit && row?.placement?.candidateCommit === commit
        && (['accepted', 'changes-requested'].includes(row.hostAcceptance?.state)
          || ['failed', 'cancelled', 'interrupted'].includes(row.state));
      if (!settledAndDismissed) {
        throw new CleanupError(
          'ISOLATION_STORE_IN_USE',
          'cannot delete isolated repository Store while an unreviewed or orphaned sealed candidate ref exists in Store',
          { taskId, refName },
        );
      }
    }
  }
}
