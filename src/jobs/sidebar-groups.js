// Server-side read-only projection for the TaskBridge 2.0 sidebar grouping view.
//
// Combines explicit workspace creation credentials, durable task->session mappings,
// and explicit continuation chains (`groupContinuationChains`) into a minimal,
// non-sensitive payload served on the operator user plane (`GET /sidebar-groups`).
//
// Invariants:
//   * Fail-closed: missing/unreadable sessionStore throws; unreadable history sets
//     `complete: false` so the browser yields to the native sidebar.
//   * Never auto-claims legacy `ownedWorkspaceIds` or rows missing explicit creation
//     credentials (`created === true`).
//   * Never fabricates `updatedAt` with `Date.now()` for historical rows lacking one.
//   * Never exposes prompts, diffs, patches, transcripts, errors, or credentials.

import { dirname } from 'node:path';
import { groupContinuationChains } from './task-tree.js';
import { isPathDigest, pathDigest } from './continuation-identity.js';
import {
  deriveRepoName,
  extractSlotIdFromPath,
  isManagedWorkspaceTitle,
  normalizeWorkspaceCredential,
} from '../runtime/session-placement.js';
import { readHostWorkspaceSnapshot } from '../runtime/workspace-snapshot.js';
import { managedStoreMetadata } from '../workspace/placement/carry-and-env.js';

export const SIDEBAR_GROUPS_SCHEMA_VERSION = 1;

export class SidebarGroupsError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SidebarGroupsError';
    this.code = code;
    this.details = details;
  }
}

function finiteTimeOrNull(value) {
  return Number.isFinite(value) ? Math.trunc(value) : null;
}

function taskUpdatedAt(task) {
  for (const candidate of [task?.endedAt, task?.updatedAt, task?.startedAt, task?.createdAt]) {
    if (Number.isFinite(candidate)) return Math.trunc(candidate);
  }
  return null;
}

function normalizeBinding(raw) {
  const cred = normalizeWorkspaceCredential(raw);
  if (cred === null) return null;
  if (cred.created !== true || cred.isolation !== 'isolated') return null;
  if (!isPathDigest(cred.sourcePathDigest) || !isPathDigest(cred.executionPathDigest)) return null;
  const repoName = cred.repoName ?? deriveRepoName(cred.sourcePath);
  if (typeof repoName !== 'string' || repoName === '') return null;
  const slotId = cred.slotId ?? extractSlotIdFromPath(cred.executionPath);
  if (slotId === null || !/^slot-[1-9]\d*$/u.test(slotId)) return null;
  if (typeof cred.expectedTitle !== 'string' || cred.expectedTitle === '') return null;
  return {
    workspaceId: cred.workspaceId,
    sourcePathDigest: cred.sourcePathDigest,
    repoName,
    executionPath: cred.executionPath,
    executionPathDigest: cred.executionPathDigest,
    slotId,
    expectedTitle: cred.expectedTitle,
    isolation: 'isolated',
    created: true,
    createdAt: finiteTimeOrNull(cred.createdAt),
  };
}

function normalizeTaskRow(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return null;
  const taskId = typeof row.taskId === 'string' ? row.taskId.trim() : '';
  const sessionId = typeof row.sessionId === 'string' ? row.sessionId.trim() : '';
  const workspaceId = typeof row.workspaceId === 'string' ? row.workspaceId.trim() : '';
  if (taskId === '' || sessionId === '' || workspaceId === '') return null;
  return {
    taskId,
    sessionId,
    workspaceId,
    sourcePathDigest: isPathDigest(row.sourcePathDigest) ? row.sourcePathDigest : null,
    executionPath: typeof row.executionPath === 'string' && row.executionPath.trim() !== ''
      ? row.executionPath.trim()
      : null,
    executionPathDigest: isPathDigest(row.executionPathDigest) ? row.executionPathDigest : null,
    isolation: typeof row.isolation === 'string' ? row.isolation : null,
    updatedAt: finiteTimeOrNull(row.updatedAt),
  };
}

/**
 * Build the minimal read-only payload for `GET /api/dsh-delegate/sidebar-groups`.
 * @param {object} deps - `{ sessionStore, history, engine }`.
 * @returns {Promise<object>} bounded grouping projection.
 */
export async function buildSidebarGroups(deps) {
  const store = deps?.sessionStore ?? null;
  if (store === null || store === undefined || typeof store.list !== 'function') {
    throw new SidebarGroupsError(
      'SIDEBAR_GROUPS_UNAVAILABLE',
      'this deployment keeps no task-to-conversation identity, so sidebar grouping is unavailable',
    );
  }

  let rawSessions;
  try {
    rawSessions = await store.list();
  } catch (error) {
    throw new SidebarGroupsError(
      'SIDEBAR_GROUPS_UNREADABLE',
      'the stored task-to-conversation identity could not be read',
      { cause: typeof error?.code === 'string' ? error.code : 'SESSION_MAP_UNREADABLE' },
    );
  }

  let rawCredentials = [];
  if (typeof store.listWorkspaceCredentials === 'function') {
    try {
      rawCredentials = await store.listWorkspaceCredentials();
    } catch (error) {
      throw new SidebarGroupsError(
        'SIDEBAR_GROUPS_UNREADABLE',
        'the stored workspace creation credentials could not be read',
        { cause: typeof error?.code === 'string' ? error.code : 'CREDENTIALS_UNREADABLE' },
      );
    }
  }

  let complete = true;
  let archivedTasks = [];
  if (deps?.history && typeof deps.history.load === 'function') {
    try {
      const loaded = await deps.history.load();
      archivedTasks = Array.isArray(loaded) ? loaded : [];
    } catch {
      complete = false;
      archivedTasks = [];
    }
  } else if (deps?.history !== undefined && deps?.history !== null) {
    complete = false;
  }

  const liveTasks = typeof deps?.engine?.list === 'function' ? deps.engine.list() : [];
  const mergedById = new Map();
  for (const row of archivedTasks) {
    if (row && typeof row === 'object' && typeof row.taskId === 'string' && row.taskId.trim() !== '') {
      mergedById.set(row.taskId.trim(), row);
    }
  }
  for (const row of Array.isArray(liveTasks) ? liveTasks : []) {
    if (row && typeof row === 'object' && typeof row.taskId === 'string' && row.taskId.trim() !== '') {
      mergedById.set(row.taskId.trim(), row);
    }
  }

  const bindings = [];
  const seenWorkspaces = new Set();
  for (const raw of Array.isArray(rawCredentials) ? rawCredentials : []) {
    const binding = normalizeBinding(raw);
    if (binding === null) continue;
    if (seenWorkspaces.has(binding.workspaceId)) {
      complete = false;
      continue;
    }
    seenWorkspaces.add(binding.workspaceId);
    bindings.push(binding);
  }

  const tasks = [];
  const seenTaskIds = new Set();
  for (const raw of Array.isArray(rawSessions) ? rawSessions : []) {
    const normalized = normalizeTaskRow(raw);
    if (normalized === null) continue;
    if (seenTaskIds.has(normalized.taskId)) {
      complete = false;
      continue;
    }
    seenTaskIds.add(normalized.taskId);
    const record = mergedById.get(normalized.taskId) ?? null;
    const recordTime = record ? taskUpdatedAt(record) : null;
    const mergedTime = normalized.updatedAt !== null && recordTime !== null
      ? Math.max(normalized.updatedAt, recordTime)
      : (normalized.updatedAt ?? recordTime);
    tasks.push({
      ...normalized,
      updatedAt: mergedTime,
    });
  }

  // Strictly verified fallback for pre-existing isolated slot Workspaces created before
  // explicit `workspaceCredentials` were introduced: ONLY derive a read-only binding when
  // ALL of the following hold:
  //   1. `workspaceId` is recorded in `ownedWorkspaceIds`;
  //   2. every recorded task in `sessions` for that workspace is `isolated` with one
  //      consistent `sourcePathDigest` and `executionPath`;
  //   3. the execution directory passes disk-level `managedStoreMetadata` verification
  //      (real `store.git`, `source-digest.txt`, `slots.json`, matching `sourcePathDigest`
  //      and `slotId` path);
  //   4. the live host Workspace snapshot confirms the same `path` and a managed isolated title.
  const ownedIds = typeof store.listOwnedWorkspaceIds === 'function'
    ? await store.listOwnedWorkspaceIds().catch(() => [])
    : [];
  const uncredentialedOwned = ownedIds.filter((wid) => typeof wid === 'string' && wid !== '' && !seenWorkspaces.has(wid));
  if (uncredentialedOwned.length > 0) {
    const snapshot = await readHostWorkspaceSnapshot(deps).catch(() => null);
    if (snapshot !== null && Array.isArray(snapshot.items) && snapshot.items.length > 0) {
      const liveById = new Map(snapshot.items.map((item) => [item.workspaceId, item]));
      const tasksByWorkspace = new Map();
      for (const task of tasks) {
        if (!tasksByWorkspace.has(task.workspaceId)) tasksByWorkspace.set(task.workspaceId, []);
        tasksByWorkspace.get(task.workspaceId).push(task);
      }
      for (const workspaceId of uncredentialedOwned) {
        const liveWs = liveById.get(workspaceId);
        if (!liveWs || typeof liveWs.title !== 'string' || !isManagedWorkspaceTitle(liveWs.title)) continue;
        if (typeof liveWs.path !== 'string' || liveWs.path.trim() === '') continue;
        const wsTasks = tasksByWorkspace.get(workspaceId);
        if (!Array.isArray(wsTasks) || wsTasks.length === 0) continue;
        const first = wsTasks[0];
        if (
          first.isolation !== 'isolated'
          || !isPathDigest(first.sourcePathDigest)
          || typeof first.executionPath !== 'string'
          || first.executionPath === ''
        ) {
          continue;
        }
        const execDigest = pathDigest(first.executionPath);
        if (pathDigest(liveWs.path) !== execDigest) continue;
        const consistent = wsTasks.every((t) => (
          t.isolation === 'isolated'
          && t.sourcePathDigest === first.sourcePathDigest
          && typeof t.executionPath === 'string'
          && pathDigest(t.executionPath) === execDigest
        ));
        if (!consistent) continue;
        const slotId = extractSlotIdFromPath(first.executionPath);
        if (slotId === null) continue;
        const meta = await managedStoreMetadata(dirname(first.executionPath)).catch(() => null);
        const slotEntry = meta?.slots?.[slotId] ?? null;
        if (
          meta === null
          || meta.sourcePathDigest !== first.sourcePathDigest
          || typeof slotEntry?.slotPath !== 'string'
          || pathDigest(slotEntry.slotPath) !== execDigest
        ) {
          continue;
        }
        const repoName = deriveRepoName(meta.sourcePath);
        if (typeof repoName !== 'string' || repoName === '') continue;
        const derived = normalizeBinding({
          version: 1,
          workspaceId,
          sourcePath: meta.sourcePath,
          sourcePathDigest: meta.sourcePathDigest,
          repoName,
          executionPath: first.executionPath,
          executionPathDigest: execDigest,
          slotId,
          expectedTitle: liveWs.title.trim(),
          isolation: 'isolated',
          created: true,
          createdAt: first.updatedAt,
        });
        if (derived !== null) {
          seenWorkspaces.add(workspaceId);
          bindings.push(derived);
        }
      }
    }
  }

  const rawChains = groupContinuationChains([...mergedById.values()]);
  const chains = [];
  for (const chain of rawChains) {
    const roundTimes = (Array.isArray(chain.rounds) ? chain.rounds : [])
      .map((round) => taskUpdatedAt(round))
      .filter((t) => t !== null);
    chains.push({
      chainId: chain.chainId,
      rootTaskId: chain.rootTaskId,
      latestTaskId: chain.latestTaskId,
      taskIds: Array.isArray(chain.taskIds) ? [...chain.taskIds] : [],
      roundCount: Number.isInteger(chain.roundCount) ? chain.roundCount : (chain.taskIds?.length ?? 0),
      brokenContinuation: chain.brokenContinuation === true,
      hasParallelContinuations: chain.hasParallelContinuations === true,
      hierarchyMismatch: chain.hierarchyMismatch === true,
      updatedAt: roundTimes.length > 0 ? Math.max(...roundTimes) : null,
    });
  }

  return {
    schemaVersion: SIDEBAR_GROUPS_SCHEMA_VERSION,
    complete,
    generatedAt: Date.now(),
    bindings,
    tasks,
    chains,
  };
}
