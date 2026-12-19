// Pure, framework-free projection for the TaskBridge 2.0 sidebar task grouping view.
//
// Combines server-verified `GET /api/dsh-delegate/sidebar-groups` identity facts
// with live DSH `workspaces`, `sessions`, `sessionStatus`, and `remoteAccess`
// snapshots into a 3-level tree:
//   TaskBridge · 派工 -> 源仓库 -> 任务
//
// Fail-closed principles:
//   * Never infer ownership from directory name, short hash, title prefix, or
//     session id alone.
//   * Any unverified workspace, mixed ordinary session, renamed workspace,
//     missing access proof, broken/parallel/mismatched continuation chain, or
//     incomplete host snapshot stays in the native list.
//   * Duplicate workspace/session/task identities or conflicting repo names for
//     one source digest disable the entire grouping projection cleanly.

/**
 * Normalize a filesystem path for deterministic equality comparisons across
 * Windows and POSIX spellings without mutating display strings.
 * @param {unknown} value - path string.
 * @returns {string | null}
 */
export function normalizeSidebarPath(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const unified = trimmed.replace(/\\/gu, '/');
  const stripped = unified.length > 1 ? unified.replace(/\/+$/u, '') : unified;
  if (/^[A-Za-z]:/u.test(stripped)) return stripped.toLowerCase();
  return stripped;
}

/**
 * Whether two recorded/live paths refer to the same directory.
 * @param {unknown} left - first path.
 * @param {unknown} right - second path.
 * @returns {boolean}
 */
export function sameSidebarPath(left, right) {
  const a = normalizeSidebarPath(left);
  const b = normalizeSidebarPath(right);
  return a !== null && b !== null && a === b;
}

/**
 * Strip at most one leading `[TaskBridge]` visual prefix from a native session
 * title while preserving user-renamed titles verbatim.
 * @param {unknown} title - raw native session title.
 * @returns {string}
 */
export function stripTaskBridgePrefix(title) {
  if (typeof title !== 'string') return '';
  const trimmed = title.trim();
  if (trimmed === '') return '';
  const stripped = trimmed.replace(/^\[TaskBridge\]\s*/u, '').trim();
  return stripped !== '' ? stripped : trimmed;
}

/**
 * Disambiguate colliding repository display names using progressively longer
 * suffixes from each repo's `sourcePathDigest` until all colliding labels are unique.
 * @param {Array<{ key: string, repo: string, label?: string }>} groups - mutable repo buckets.
 * @returns {void}
 */
export function disambiguateRepoLabels(groups) {
  const byName = new Map();
  for (const g of groups) {
    if (!byName.has(g.repo)) byName.set(g.repo, []);
    byName.get(g.repo).push(g);
  }
  for (const [repo, list] of byName.entries()) {
    if (list.length === 1) {
      list[0].label = repo;
      continue;
    }
    const rawId = (key) => {
      const hex = String(key ?? '').replace(/^sha256:/u, '');
      return hex || String(key ?? '');
    };
    let len = 6;
    const maxLen = Math.max(...list.map((g) => rawId(g.key).length), 6);
    while (len < maxLen) {
      const suffixes = new Set(list.map((g) => rawId(g.key).slice(-len)));
      if (suffixes.size === list.length) break;
      len += 2;
    }
    for (const g of list) {
      g.label = `${repo} · ${rawId(g.key).slice(-len)}`;
    }
  }
}

function asSet(value) {
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value);
  return new Set();
}

function isSlotExecutionPath(pathValue, slotId) {
  if (typeof slotId === 'string' && /^slot-[1-9]\d*$/u.test(slotId.trim())) {
    if (typeof pathValue !== 'string') return false;
    const normalized = normalizeSidebarPath(pathValue);
    return normalized !== null && normalized.endsWith(`/${slotId.trim()}`);
  }
  return typeof pathValue === 'string' && /[\\/]slot-[1-9]\d*$/u.test(pathValue.trim().replace(/[\\/]+$/u, ''));
}

/**
 * Project verified isolated TaskBridge workspaces into repo-grouped task lists.
 *
 * @param {object} state - combined server + host snapshot:
 *   - `ready`: boolean (host workspaces & sessions ready, view default, server complete)
 *   - `serverData`: `{ schemaVersion, complete, bindings, tasks, chains }`
 *   - `workspaces`: `Array<{ workspaceId, path, title, sessionIds }>`
 *   - `sessionsById`: `Map<string, object>` (or plain object keyed by sessionId)
 *   - `archived`: `Set<string> | string[]`
 *   - `pinned`: `Set<string> | string[]`
 *   - `statuses`: `Map<string, object>` (optional `uiSession.sessionStatus` map)
 *   - `checkWorkspaceAccess`: optional `(workspaceId) => boolean`
 * @returns {{ active: boolean, reason: string, groups: Array<object> }}
 */
export function projectSidebarGroups(state) {
  const inactive = (reason) => ({ active: false, reason, groups: [] });
  if (!state || state.ready !== true) return inactive('not-ready');

  const server = state.serverData;
  if (
    !server
    || server.complete !== true
    || !Array.isArray(server.bindings)
    || !Array.isArray(server.tasks)
    || !Array.isArray(server.chains)
  ) {
    return inactive('server-incomplete');
  }
  if (!Array.isArray(state.workspaces)) return inactive('workspaces-missing');

  const sessionsMap = state.sessionsById instanceof Map
    ? state.sessionsById
    : (state.sessionsById && typeof state.sessionsById === 'object'
      ? new Map(Object.entries(state.sessionsById))
      : null);
  if (sessionsMap === null) return inactive('sessions-missing');

  const statusesMap = state.statuses instanceof Map ? state.statuses : new Map();
  const archivedSet = asSet(state.archived);
  const pinnedSet = asSet(state.pinned);

  // 1. Validate global host workspace & session uniqueness (fail closed on duplicates).
  const seenWorkspaces = new Set();
  const sessionOwner = new Map();
  for (const w of state.workspaces) {
    if (!w || typeof w.workspaceId !== 'string' || w.workspaceId === '' || seenWorkspaces.has(w.workspaceId)) {
      return inactive('duplicate-or-invalid-workspace');
    }
    if (!Array.isArray(w.sessionIds)) return inactive('unverified-workspace-sessions');
    seenWorkspaces.add(w.workspaceId);
    for (const sid of w.sessionIds) {
      if (typeof sid !== 'string' || sid === '' || sessionOwner.has(sid)) {
        return inactive('duplicate-or-invalid-session');
      }
      sessionOwner.set(sid, w.workspaceId);
    }
  }

  // 2. Index verified workspace creation bindings.
  const bindingsByWorkspace = new Map();
  for (const b of server.bindings) {
    if (!b || typeof b.workspaceId !== 'string' || b.workspaceId === '') return inactive('invalid-binding');
    if (bindingsByWorkspace.has(b.workspaceId)) return inactive('duplicate-binding');
    bindingsByWorkspace.set(b.workspaceId, b);
  }

  // 3. Index server task mappings by sessionId (fail closed on duplicate taskId).
  const seenTasks = new Set();
  const tasksBySession = new Map();
  for (const t of server.tasks) {
    if (!t || typeof t.taskId !== 'string' || t.taskId === '' || typeof t.sessionId !== 'string' || t.sessionId === '') {
      return inactive('invalid-task-mapping');
    }
    if (seenTasks.has(t.taskId)) return inactive('duplicate-task-mapping');
    seenTasks.add(t.taskId);
    if (!tasksBySession.has(t.sessionId)) tasksBySession.set(t.sessionId, []);
    tasksBySession.get(t.sessionId).push(t);
  }

  // 4. Index valid single-path continuation chains by taskId.
  const chainsByTask = new Map();
  for (const chain of server.chains) {
    if (
      !chain
      || chain.brokenContinuation === true
      || chain.hasParallelContinuations === true
      || chain.hierarchyMismatch === true
      || !Array.isArray(chain.taskIds)
      || chain.taskIds.length === 0
    ) {
      continue;
    }
    for (const taskId of chain.taskIds) {
      if (typeof taskId === 'string' && taskId !== '') chainsByTask.set(taskId, chain);
    }
  }

  // 5. Evaluate each host workspace strictly. Any unverified or mixed workspace stays native.
  const buckets = new Map();
  for (const w of state.workspaces) {
    const binding = bindingsByWorkspace.get(w.workspaceId);
    if (!binding) continue;
    if (
      binding.created !== true
      || binding.isolation !== 'isolated'
      || typeof binding.sourcePathDigest !== 'string'
      || binding.sourcePathDigest === ''
      || typeof binding.repoName !== 'string'
      || binding.repoName === ''
      || typeof binding.executionPath !== 'string'
      || binding.executionPath === ''
      || typeof binding.expectedTitle !== 'string'
      || binding.expectedTitle === ''
      || !sameSidebarPath(binding.executionPath, w.path)
      || binding.expectedTitle !== w.title
      || !isSlotExecutionPath(w.path, binding.slotId)
    ) {
      continue;
    }
    if (typeof state.checkWorkspaceAccess === 'function' && state.checkWorkspaceAccess(w.workspaceId) !== true) {
      continue;
    }

    let safe = true;
    const workspaceTasks = [];
    for (const sid of w.sessionIds) {
      const summary = sessionsMap.get(sid);
      // DSH hides subagent and side sessions from workspace rows.
      if (summary?.origin === 'subagent' || summary?.origin === 'side') continue;

      const links = tasksBySession.get(sid);
      if (
        !links
        || links.length === 0
        || links.some((t) => (
          t.isolation !== 'isolated'
          || t.workspaceId !== w.workspaceId
          || t.sourcePathDigest !== binding.sourcePathDigest
          || !sameSidebarPath(t.executionPath, binding.executionPath)
        ))
      ) {
        safe = false;
        break;
      }

      if (archivedSet.has(sid)) continue;

      const chain = chainsByTask.get(links[0].taskId);
      if (
        !chain
        || chain.roundCount !== links.length
        || links.some((t) => chainsByTask.get(t.taskId) !== chain)
      ) {
        safe = false;
        break;
      }

      const rawTitle = typeof summary?.title === 'string' && summary.title.trim() !== ''
        ? summary.title
        : (typeof summary?.displayTitle === 'string' && summary.displayTitle.trim() !== ''
          ? summary.displayTitle
          : '');
      if (
        !summary
        || summary.id !== sid
        || summary.access !== true
        || summary.blank === true
        || !sameSidebarPath(summary.cwd, w.path)
        || rawTitle === ''
      ) {
        safe = false;
        break;
      }

      const status = statusesMap.get(sid) ?? null;
      const times = [];
      const raw = typeof summary.updatedAt === 'number'
        ? summary.updatedAt
        : (typeof summary.updatedAt === 'string' ? Date.parse(summary.updatedAt) : NaN);
      if (Number.isFinite(raw)) times.push(raw);
      for (const link of links) {
        if (Number.isFinite(link.updatedAt)) times.push(link.updatedAt);
      }
      if (Number.isFinite(chain.updatedAt)) times.push(chain.updatedAt);
      const time = times.length > 0 ? Math.max(...times) : 0;

      workspaceTasks.push({
        id: sid,
        chainId: chain.chainId,
        latestTaskId: chain.latestTaskId ?? links[links.length - 1].taskId,
        workspaceId: w.workspaceId,
        time,
        title: stripTaskBridgePrefix(rawTitle),
        rawTitle,
        running: status ? status.running === true : summary.running === true,
        pendingInteraction: status ? status.pendingInteraction === true : summary.pendingInteraction === true,
        unread: status ? status.completionUnread === true : summary.unread === true,
        failed: status ? status.completionFailed === true : summary.failed === true,
        pinned: pinnedSet.has(sid),
        attempts: links.length,
      });
    }

    if (!safe || workspaceTasks.length === 0) continue;

    let bucket = buckets.get(binding.sourcePathDigest);
    if (!bucket) {
      bucket = {
        key: binding.sourcePathDigest,
        repo: binding.repoName,
        label: binding.repoName,
        workspaces: [],
        items: [],
      };
      buckets.set(binding.sourcePathDigest, bucket);
    } else if (bucket.repo !== binding.repoName) {
      return inactive('conflicting-repo-name');
    }
    bucket.workspaces.push(w.workspaceId);
    bucket.items.push(...workspaceTasks);
  }

  const groups = [...buckets.values()];
  if (groups.length === 0) return inactive('no-eligible-groups');

  disambiguateRepoLabels(groups);
  for (const g of groups) {
    g.items.sort(
      (a, b) => Number(b.pinned) - Number(a.pinned)
        || b.time - a.time
        || a.id.localeCompare(b.id),
    );
  }

  return {
    active: true,
    reason: 'grouped',
    groups,
  };
}
