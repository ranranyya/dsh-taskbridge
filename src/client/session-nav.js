// dsh-delegate — host session navigation helpers for the task-records view.
//
// Keeps only the pure capability-checked lookup and `uiWorkspace.openSession`
// guard used by the Settings page's 「任务记录」 tab to jump to a native DSH
// conversation. Never registers a sidebar panel or touches `sidebar.workspaces`.

/**
 * Resolve an optional host service.
 * @param {object | null | undefined} ctx - client context.
 * @param {string} name - service name.
 * @returns {object | null} the service, or null.
 */
export function hostService(ctx, name) {
  const get = ctx !== null && typeof ctx === 'object' ? ctx.get : null;
  if (typeof get !== 'function') return null;
  try {
    const service = get.call(ctx, name);
    return service !== null && typeof service === 'object' ? service : null;
  } catch {
    return null;
  }
}

/** The host `uiWorkspace` service with session navigation, or null. */
export function resolveUiWorkspace(ctx) {
  const service = hostService(ctx, 'uiWorkspace');
  return typeof service?.openSession === 'function' ? service : null;
}

/**
 * The host's `workspaces` service, if this host has one.
 * @param {object | null | undefined} ctx - client context.
 * @returns {object | null} service exposing `list.getSnapshot`.
 */
export function resolveWorkspaces(ctx) {
  const service = hostService(ctx, 'workspaces');
  return typeof service?.list?.getSnapshot === 'function' ? service : null;
}

/**
 * Resolve one service that may be a value or a lazy getter.
 * @param {unknown} value - service, getter, or nothing.
 * @returns {object | null} the service.
 */
export function resolveService(value) {
  if (typeof value === 'function') {
    try {
      const resolved = value();
      return resolved !== null && typeof resolved === 'object' ? resolved : null;
    } catch {
      return null;
    }
  }
  return value !== null && typeof value === 'object' ? value : null;
}

/** Short, stable display form of a session id. */
export function shortSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return '';
  return sessionId.length <= 12 ? sessionId : `${sessionId.slice(0, 6)}…${sessionId.slice(-4)}`;
}

/**
 * The navigation identifier TaskBridge recorded for one task, or null.
 * @param {object | null | undefined} task - one `/tasks` row.
 * @returns {string | null} session id.
 */
export function taskSessionId(task) {
  if (task === null || task === undefined || typeof task !== 'object') return null;
  for (const candidate of [task.sessionId, task.execution?.sessionId, task.conversation?.sessionId]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return null;
}

/**
 * Read the host's Workspaces snapshot, or null when it cannot be read synchronously.
 * @param {object | null | undefined} workspaces - host `workspaces` service.
 * @returns {object | null} the snapshot.
 */
export function workspacesSnapshot(workspaces) {
  const source = workspaces?.list;
  if (source === null || source === undefined || typeof source.getSnapshot !== 'function') return null;
  let snapshot = null;
  try {
    snapshot = source.getSnapshot();
  } catch {
    return null;
  }
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  return snapshot;
}

/**
 * Every session id the host's snapshot knows, with the workspace it belongs to.
 * @param {object | null} snapshot - `workspacesSnapshot(...)`.
 * @returns {Map<string, string>} session id → workspace id.
 */
export function knownSessionIds(snapshot) {
  const index = new Map();
  for (const item of Array.isArray(snapshot?.items) ? snapshot.items : []) {
    if (item === null || typeof item !== 'object') continue;
    const workspaceId = typeof item.workspaceId === 'string' ? item.workspaceId : '';
    for (const sessionId of Array.isArray(item.sessionIds) ? item.sessionIds : []) {
      if (typeof sessionId === 'string' && sessionId !== '' && !index.has(sessionId)) index.set(sessionId, workspaceId);
    }
  }
  return index;
}

/**
 * Where a recorded session id sits among the host's Workspaces.
 * @param {string | null} sessionId - host session id.
 * @param {object | null | undefined} workspaces - host Workspace service.
 * @returns {{ state: 'unknown'|'pending'|'present'|'archived'|'missing', label: string | null, workspaceId: string | null }} placement.
 */
export function sessionPlacement(sessionId, workspaces) {
  const label = () => (typeof sessionId === 'string' && sessionId !== '' ? shortSessionId(sessionId) : null);
  const snapshot = workspacesSnapshot(workspaces);
  if (snapshot === null) return { state: 'unknown', label: label(), workspaceId: null };
  if (snapshot.phase !== 'ready') return { state: 'pending', label: label(), workspaceId: null };
  if (typeof sessionId !== 'string' || sessionId === '') return { state: 'missing', label: null, workspaceId: null };
  const archived = Array.isArray(snapshot.archivedSessionIds) ? snapshot.archivedSessionIds : [];
  if (archived.includes(sessionId)) return { state: 'archived', label: label(), workspaceId: null };
  const workspaceId = knownSessionIds(snapshot).get(sessionId) ?? null;
  if (workspaceId === null) return { state: 'missing', label: label(), workspaceId: null };
  return { state: 'present', label: label(), workspaceId };
}

/**
 * Open one recorded session in DSH, if and only if the host can vouch for it.
 * Verification comes first and `openSession` is called at most once.
 * @param {object | null} uiWorkspace - `ctx.get('uiWorkspace')`, or null.
 * @param {string | null} sessionId - the host-recorded session id.
 * @param {object | null} workspaces - the host `workspaces` service.
 * @returns {Promise<{ ok: boolean, message: string }>} outcome with readable copy.
 */
export async function locateSession(uiWorkspace, sessionId, workspaces = null) {
  if (uiWorkspace === null || uiWorkspace === undefined || typeof uiWorkspace.openSession !== 'function') {
    return { ok: false, message: '当前宿主没有提供会话定位能力（uiWorkspace），只显示记录，不跳转。' };
  }
  if (typeof sessionId !== 'string' || sessionId === '') {
    return { ok: false, message: '这条记录没有可核实的会话标识，无法定位到原生会话。' };
  }
  const placement = sessionPlacement(sessionId, workspaces);
  const short = shortSessionId(sessionId);
  if (placement.state === 'pending') {
    return { ok: false, message: 'DSH 的会话列表还没准备好，请稍后重试。' };
  }
  if (placement.state === 'archived') {
    return { ok: false, message: `会话 ${short} 已在 DSH 中归档，请到 DSH 的归档里打开。` };
  }
  if (placement.state === 'missing') {
    return { ok: false, message: `DSH 当前的会话列表里没有 ${short}，不打开它。` };
  }
  if (placement.state === 'unknown') {
    return { ok: false, message: '当前宿主没有提供会话列表（workspaces），无法核实这条记录，未跳转。' };
  }
  try {
    const result = uiWorkspace.openSession(sessionId);
    if (result !== null && typeof result?.then === 'function') await result;
  } catch (error) {
    const detail = typeof error?.message === 'string' && error.message !== '' ? error.message : '';
    return { ok: false, message: `定位会话失败：${detail === '' ? '宿主没有接受这次定位' : detail.slice(0, 160)}` };
  }
  return { ok: true, message: `已在 DSH 中定位会话 ${short}。` };
}
