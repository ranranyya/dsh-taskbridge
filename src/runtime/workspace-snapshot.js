// Host Workspace snapshot reader and strict frame normalizer (P2-01, P2-03).
//
// Invariants:
//  1. Complete frames only: `follow()` emits `{ type: 'baseline', value }` and
//     `{ type: 'replace', value }` where `value` carries `{ items, archivedSessionIds }`.
//     Incremental frames (`upsert`, `remove`, `order`, `archived`, `pinned`),
//     timeouts, and malformed records return `null` — never an empty array.
//  2. Coherent single-source snapshot: workspace items and `archivedSessionIds`
//     must come from the same complete snapshot container.
//  3. Strict session membership: if a workspace entry omits `sessionIds`/`sessions`
//     or contains any invalid/non-string session entry, its `sessionIds` is set to
//     `null` (unverified membership) rather than filtered down to `[]`.

const HOST_WORKSPACE_SNAPSHOT_TIMEOUT_MS = 2_000;

const COMPLETE_FRAME_TYPES = new Set(['baseline', 'replace']);

function firstNonEmpty(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  return null;
}

export function resolveWorkspaceController(serviceOrAccessor) {
  if (serviceOrAccessor === null || serviceOrAccessor === undefined) return null;
  if (typeof serviceOrAccessor === 'function') {
    try {
      return serviceOrAccessor() ?? null;
    } catch {
      return null;
    }
  }
  if (typeof serviceOrAccessor === 'object' && 'current' in serviceOrAccessor) {
    try {
      return serviceOrAccessor.current ?? null;
    } catch {
      return null;
    }
  }
  return serviceOrAccessor;
}

function parseStrictStringSet(value) {
  if (!(Array.isArray(value) || value instanceof Set)) return null;
  const out = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') return null;
    out.add(entry.trim());
  }
  return out;
}

function extractWorkspaceItems(value) {
  if (Array.isArray(value)) return value;
  if (value instanceof Map) return [...value.values()];
  if (value !== null && typeof value === 'object') {
    const values = Object.values(value);
    if (values.length > 0 && values.every((entry) =>
      entry !== null
      && typeof entry === 'object'
      && (typeof entry.workspaceId === 'string' || typeof entry.id === 'string'))) {
      return values;
    }
  }
  return null;
}

function selectCompleteSnapshotContainer(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  if (Array.isArray(raw)) {
    return { container: raw, isBareArray: true };
  }
  if (typeof raw.type === 'string') {
    if (!COMPLETE_FRAME_TYPES.has(raw.type)) {
      // Incremental frame (`upsert`, `remove`, `order`, `archived`, `pinned`, etc.):
      // never treat partial updates as a complete workspace snapshot.
      return null;
    }
    if (raw.value !== undefined) {
      if (raw.value === null || typeof raw.value !== 'object' || Array.isArray(raw.value)) return null;
      return { container: raw.value, isBareArray: false };
    }
    // Legacy direct-frame fallback (`{ type: 'baseline', workspaces, archivedSessionIds }`).
    return { container: raw, isBareArray: false };
  }
  for (const candidate of [raw, raw.snapshot, raw.baseline, raw.state, raw.data]) {
    if (candidate === null || candidate === undefined || typeof candidate !== 'object') continue;
    if (Array.isArray(candidate)) return { container: candidate, isBareArray: true };
    const hasItems = extractWorkspaceItems(candidate.items) !== null
      || extractWorkspaceItems(candidate.workspaces) !== null;
    if (hasItems) return { container: candidate, isBareArray: false };
  }
  return null;
}

/**
 * Normalize one complete host Workspace snapshot, or return `null` when completeness
 * or archive-set coherence cannot be confirmed.
 * @param {unknown} raw - candidate snapshot or follow stream frame.
 * @returns {{ items: Array<{ workspaceId: string, title: string, path: string | null, sessionIds: string[] | null }>, archivedSessionIds: Set<string>, archivedComplete: boolean } | null}
 */
export function normalizeHostWorkspaceSnapshot(raw) {
  const selected = selectCompleteSnapshotContainer(raw);
  if (selected === null) return null;

  const { container, isBareArray } = selected;
  const rawItems = isBareArray
    ? container
    : (extractWorkspaceItems(container.items) ?? extractWorkspaceItems(container.workspaces));
  if (rawItems === null) return null;

  let archivedSessionIds = new Set();
  let archivedComplete = false;
  if (!isBareArray && container.archivedSessionIds !== undefined) {
    const parsedArchived = parseStrictStringSet(container.archivedSessionIds);
    if (parsedArchived === null) return null;
    archivedSessionIds = parsedArchived;
    archivedComplete = true;
  }

  let allInlineArchiveFlags = rawItems.length > 0;
  const items = [];
  for (const entry of rawItems) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return null;
    }
    const workspaceId = firstNonEmpty(entry.workspaceId, entry.id);
    if (workspaceId === null) return null;
    const title = typeof entry.title === 'string'
      ? entry.title
      : (typeof entry.name === 'string' ? entry.name : '');
    const path = typeof entry.path === 'string' && entry.path.trim() !== '' ? entry.path.trim() : null;

    let sessionIds = null;
    if (entry.sessionIds !== undefined) {
      allInlineArchiveFlags = false;
      if (Array.isArray(entry.sessionIds)) {
        const parsed = [];
        let valid = true;
        for (const sid of entry.sessionIds) {
          if (typeof sid !== 'string' || sid.trim() === '') {
            valid = false;
            break;
          }
          parsed.push(sid.trim());
        }
        sessionIds = valid ? parsed : null;
      }
    } else if (entry.sessions !== undefined) {
      if (Array.isArray(entry.sessions)) {
        const parsed = [];
        let valid = true;
        for (const session of entry.sessions) {
          if (typeof session === 'string' && session.trim() !== '') {
            allInlineArchiveFlags = false;
            parsed.push(session.trim());
          } else if (session !== null && typeof session === 'object' && !Array.isArray(session)) {
            const sid = firstNonEmpty(session.sessionId, session.id);
            if (sid === null) {
              valid = false;
              break;
            }
            parsed.push(sid);
            if (typeof session.archived === 'boolean') {
              if (session.archived === true) archivedSessionIds.add(sid);
            } else {
              allInlineArchiveFlags = false;
            }
          } else {
            valid = false;
            break;
          }
        }
        sessionIds = valid ? parsed : null;
      } else {
        allInlineArchiveFlags = false;
      }
    } else {
      allInlineArchiveFlags = false;
    }

    items.push({ workspaceId, title, path, sessionIds });
  }

  if (!archivedComplete && allInlineArchiveFlags) {
    archivedComplete = true;
  }

  // On an object snapshot that omitted `archivedSessionIds` and carried no inline
  // boolean archive flags, we cannot verify which sessions are archived.
  if (!isBareArray && !archivedComplete) {
    return null;
  }

  return {
    items,
    archivedSessionIds,
    archivedComplete,
  };
}

async function readFirstFollowFrame(ws, timeoutMs = HOST_WORKSPACE_SNAPSHOT_TIMEOUT_MS) {
  if (typeof ws?.follow !== 'function') return null;
  const controller = new AbortController();
  let timer = null;
  let iterator = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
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

/**
 * Read one complete, normalized Workspace snapshot from `deps.workspaces`.
 * Prefers complete snapshots that carry `archivedSessionIds` (`follow()` baseline/replace,
 * `getSnapshot()`, `list()`).
 * @param {object} deps - runtime dependencies carrying `workspaces`.
 * @param {object} [options] - `{ requireArchivedSet?: boolean, timeoutMs?: number }`.
 * @returns {Promise<{ items: Array<{ workspaceId: string, title: string, path: string | null, sessionIds: string[] | null }>, archivedSessionIds: Set<string>, archivedComplete: boolean } | null>}
 */
export async function readHostWorkspaceSnapshot(deps, options = {}) {
  const requireArchivedSet = options.requireArchivedSet !== false;
  const timeoutMs = options.timeoutMs ?? HOST_WORKSPACE_SNAPSHOT_TIMEOUT_MS;
  const ws = resolveWorkspaceController(deps?.workspaces);
  if (ws === null || typeof ws !== 'object') return null;

  let fallbackBareList = null;
  const accept = (normalized) => {
    if (normalized === null) return null;
    if (normalized.archivedComplete || !requireArchivedSet) return normalized;
    fallbackBareList ??= normalized;
    return null;
  };

  if (typeof ws.list === 'function') {
    try {
      const accepted = accept(normalizeHostWorkspaceSnapshot(await ws.list()));
      if (accepted !== null) return accepted;
    } catch {
      // Fall through to other snapshot accessors.
    }
  } else if (typeof ws.list?.getSnapshot === 'function') {
    try {
      const snap = ws.list.getSnapshot();
      if (snap?.phase === undefined || snap.phase === 'ready') {
        const accepted = accept(normalizeHostWorkspaceSnapshot(snap));
        if (accepted !== null) return accepted;
      }
    } catch {
      // Fall through.
    }
  }
  if (typeof ws.getSnapshot === 'function') {
    try {
      const accepted = accept(normalizeHostWorkspaceSnapshot(await ws.getSnapshot()));
      if (accepted !== null) return accepted;
    } catch {
      // Fall through.
    }
  }
  if (typeof ws.follow === 'function') {
    const frame = await readFirstFollowFrame(ws, timeoutMs);
    const accepted = accept(normalizeHostWorkspaceSnapshot(frame));
    if (accepted !== null) return accepted;
  }
  return requireArchivedSet ? null : fallbackBareList;
}
