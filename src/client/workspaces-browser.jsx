// dsh-delegate — per-session marker inside the host's native sidebar session rows.
//
// Registers ONLY the host's published child slot (`sidebar.workspaces.session.row.action`)
// so every native workspace row, name, order, search box, menu and action stays untouched,
// while conversations dispatched by TaskBridge carry a quiet inline badge.

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import { createApi } from './api.js';
import { taskSessionId } from './session-nav.js';

/**
 * The published CHILD slot the host renders inside every native session row. This is the seam
 * this plugin uses for a per-row affordance; the parent `sidebar.workspaces` slot is never touched.
 */
export const SESSION_ROW_ACTION_SLOT = 'sidebar.workspaces.session.row.action';

/**
 * The plugin's row marker: placed AFTER the host's own actions (the host's are 100 = archive and
 * 200 = pin), so it never comes between the operator and a native control.
 */
export const SESSION_ROW_ACTION_ORDER = 900;

/** The id of this plugin's row-action registration, namespaced against other plugins. */
export const SESSION_ROW_ACTION_ID = 'dsh-taskbridge:dispatched';

/**
 * Register the per-session row marker into the host's published child slot.
 *
 * This is deliberately the ONLY thing this module does to the shell's workspace region: the
 * parent slot stays the host's, so every native row, name, order, search box, menu and action is
 * exactly as shipped. A host that does not declare the child slot simply never runs this.
 * @param {object} ctx - client Cordis context.
 * @param {object} [options] - `store` (the page store), `sessionMap` (an identity loader), `api`.
 * @returns {() => void} disposer releasing the registration.
 */
export function registerSessionRowMarker(ctx, options = {}) {
  const slots = ctx?.slots;
  if (slots === null || slots === undefined || typeof slots.inject !== 'function') return () => {};
  const store = options.store ?? null;
  const api = options.api ?? createApi();
  const loadIdentity = typeof options.sessionMap === 'function' ? options.sessionMap : () => loadSessionMap(api);
  const Marker = (props) => <DispatchedSessionMarker {...props} store={store} loadIdentity={loadIdentity} />;

  try {
    return slots.inject(SESSION_ROW_ACTION_SLOT, () => slots.register({
      name: SESSION_ROW_ACTION_SLOT,
      id: SESSION_ROW_ACTION_ID,
      order: SESSION_ROW_ACTION_ORDER,
    }, Marker));
  } catch {
    return () => {};
  }
}

/**
 * Read the plugin's identity map from the operator plane. A refusal answers an empty list.
 * @param {object} api - user-plane transport.
 * @returns {Promise<object[]>} identity rows (possibly empty).
 */
export async function loadSessionMap(api) {
  try {
    const body = await api.getSessionMap();
    return Array.isArray(body?.sessions) ? body.sessions : [];
  } catch {
    return [];
  }
}

/**
 * Extract session titles and recorded (workspace, session) placement pairs from `/tasks` rows.
 * @param {object[]} tasks - `/tasks` rows.
 * @returns {{ titles: Map<string, string>, pairs: Map<string, object> }} minimal session lookup.
 */
function indexTaskSessions(tasks) {
  const titles = new Map();
  const pairs = new Map();
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (task === null || typeof task !== 'object') continue;
    const taskId = typeof task.taskId === 'string' ? task.taskId.trim() : '';
    const sessionId = taskSessionId(task);
    if (sessionId === null) continue;
    const workspaceId = [task.execution?.workspaceId, task.workspaceId, task.conversation?.workspaceId]
      .find((value) => typeof value === 'string' && value.trim() !== '');
    const title = typeof task.title === 'string' ? task.title.trim() : '';
    const sourcePath = [task.sourcePath, task.execution?.sourcePath, task.conversation?.sourcePath]
      .find((value) => typeof value === 'string' && value.trim() !== '');
    if (workspaceId !== undefined) {
      const pair = {
        taskId,
        sessionId,
        workspaceId: workspaceId.trim(),
        sourcePath: typeof sourcePath === 'string' ? sourcePath.trim() : '',
        isolation: typeof task.isolation === 'string' ? task.isolation : null,
        updatedAt: Number.isFinite(task.updatedAt) ? task.updatedAt : Number.MAX_SAFE_INTEGER,
        fromRecord: true,
      };
      const previous = pairs.get(sessionId);
      if (previous === undefined || pair.updatedAt >= previous.updatedAt) pairs.set(sessionId, pair);
    }
    if (title !== '' && !titles.has(sessionId)) titles.set(sessionId, title);
  }
  return { titles, pairs };
}

/**
 * The identity map narrowed to a session → proof lookup, memoised by content.
 *
 * The row marker receives only a `sessionId` from the host, so it needs the map (read once) plus
 * the task records (which also prove a NEW dispatch). Both are turned into one lookup here.
 * @param {object[] | null} identities - `/session-map` rows, or null while unread.
 * @param {object[]} tasks - `/tasks` rows.
 * @returns {{ bySession: Map<string, object>, ready: boolean }} the lookup.
 */
export function dispatchProof(identities, tasks) {
  const records = indexTaskSessions(tasks);
  const bySession = new Map();
  for (const [sessionId, title] of records.titles) bySession.set(sessionId, { sessionId, title });
  for (const [sessionId, pair] of records.pairs) {
    bySession.set(sessionId, { ...bySession.get(sessionId), ...pair });
  }
  const latest = new Map();
  // Preserve the durable workspace and isolation of historical dispatches.
  for (const row of Array.isArray(identities) ? identities : []) {
    if (row === null || typeof row !== 'object') continue;
    const sessionId = typeof row.sessionId === 'string' ? row.sessionId.trim() : '';
    if (sessionId === '') continue;
    const previous = latest.get(sessionId);
    if (!previous || (row.updatedAt ?? 0) > (previous.updatedAt ?? 0)) latest.set(sessionId, row);
  }
  for (const [sessionId, row] of latest) {
    const live = bySession.get(sessionId);
    // Task cards can lack placement or timestamps. Do not erase a durable identity.
    if (live?.isolation && live.updatedAt !== Number.MAX_SAFE_INTEGER
      && live.updatedAt > (row.updatedAt ?? 0)) continue;
    bySession.set(sessionId, { ...live, ...row, sessionId });
  }
  return { bySession, ready: identities !== null };
}

/**
 * The marker the host renders inside one native session row.
 *
 * It is additive and quiet: a small badge naming the dispatch ("派工", or "派工 · 隔离" for an
 * isolated or historical worktree record), with the TaskBridge title as its tooltip. A session this plugin did
 * not dispatch renders NOTHING, so the native row is unchanged.
 * @param {object} props - the slot's own props (`sessionId` among them) plus the injection.
 * @returns {object | null} the badge, or null.
 */
export function DispatchedSessionMarker(props) {
  const sessionId = typeof props?.sessionId === 'string' ? props.sessionId.trim() : '';
  if (sessionId === '') return null;
  return <SessionMarker sessionId={sessionId} store={props.store} loadIdentity={props.loadIdentity} tasks={props.tasks} />;
}

const EMPTY_TASKS = Object.freeze([]);
const sharedSessionMapPromises = new WeakMap();

function loadIdentityShared(loadIdentity) {
  if (typeof loadIdentity !== 'function') return Promise.resolve([]);
  const existing = sharedSessionMapPromises.get(loadIdentity);
  if (existing !== undefined) return existing;
  const promise = Promise.resolve()
    .then(() => loadIdentity())
    .then((rows) => (Array.isArray(rows) ? rows : []))
    .catch(() => [])
    .finally(() => sharedSessionMapPromises.delete(loadIdentity));
  sharedSessionMapPromises.set(loadIdentity, promise);
  return promise;
}

// All native rows reading the same immutable snapshots share the projection.
const snapshots = new WeakMap();
function sharedProof(identities, records) {
  let cache = snapshots.get(records);
  if (!cache) snapshots.set(records, cache = new WeakMap());
  const key = identities ?? EMPTY_TASKS;
  if (!cache.has(key)) cache.set(key, dispatchProof(identities, records));
  return cache.get(key);
}

function SessionMarker({ sessionId, store, loadIdentity, tasks }) {
  const [identities, setIdentities] = useState(null);
  useEffect(() => {
    let live = true;
    loadIdentityShared(loadIdentity).then((rows) => {
      if (live) setIdentities(rows);
    });
    return () => { live = false; };
  }, [loadIdentity]);

  const getTasks = useCallback(() => {
    const stored = typeof store?.getSnapshot === 'function' ? store.getSnapshot()?.tasks : null;
    if (Array.isArray(stored)) return stored;
    return Array.isArray(tasks) ? tasks : EMPTY_TASKS;
  }, [store, tasks]);
  const subscribeRecords = useCallback((listener) => {
    if (typeof store?.subscribe !== 'function') return () => {};
    let dispose = null;
    try {
      dispose = store.subscribe(listener);
    } catch {
      return () => {};
    }
    return typeof dispose === 'function' ? dispose : () => {};
  }, [store]);
  const records = useSyncExternalStore(subscribeRecords, getTasks, getTasks);

  const proof = sharedProof(identities, records);
  const identity = proof.bySession.get(sessionId) ?? null;
  if (identity === null) return null;

  const isolated = identity.isolation === 'isolated' || identity.isolation === 'worktree';
  const label = isolated ? '派工 · 隔离' : '派工';
  const title = identity.title ?? identity.taskId ?? '';
  return (
    <span
      className="dshdg-row-marker"
      data-dshdg-row-marker={sessionId}
      data-dshdg-row-marker-isolation={identity.isolation ?? 'shared'}
      title={title === '' ? '这是一个 TaskBridge 派出的对话' : `TaskBridge 派工：${title}`}
    >
      {label}
    </span>
  );
}
