// Real-host sidebar display adapter for TaskBridge 2.0 (`TaskBridge · 派工 → 源仓库 → 任务`).
//
// Pure display-layer projection over DSH's native `WorkspaceBrowser`:
//   * Never registers on `sidebar.workspaces` and never mutates DSH's React tree,
//     `groupExpansion`, `orderBy`, workspace titles, pins, or archives.
//   * Reorders already-mounted native session rows using scoped CSS `display: contents`,
//     `order`, and `reading-flow: flex-visual` (handling both direct session rows and
//     DSH 0.3.0-rc.4's `HoverCard` `<span>` wrapper around `[data-row-key^="session:"]`).
//   * Renders accessible supplementary `<button role="treeitem">` rows ONLY for verified
//     visible tasks whose native workspace is collapsed or truncated by the 5-row watermark.
//   * Yields immediately on search, flat list, archive filter, manual ordering,
//     drag-reorder, unknown DOM, missing access proof, or user toggle. Supports
//     both DSH's `workspace` and `workspace-tree` grouped views (preserving native
//     `未分组` sections and any ordinary nested `[role="group"]` workspaces).
//   * Provides a one-click restore-to-native toggle persisted in TaskBridge's own key.

import { createApi } from './api.js';
import { hostService, locateSession, resolveUiWorkspace, resolveWorkspaces } from './session-nav.js';
import { projectSidebarGroups } from './sidebar-groups-model.js';

/** TaskBridge-owned preference key for grouping toggle (`'grouped'` | `'native'`). */
export const SIDEBAR_VIEW_PREF_KEY = 'dsh.taskbridge.sidebarGrouping.v1';

/** DSH native workspace view persistence key (read-only inspection). */
export const DSH_VIEW_STORAGE_KEY = 'dsh.workspace.view.v5';

const BASE_VISIBLE_LIMIT = 5;

const SIDEBAR_GROUPS_CSS = `
[data-tb-list] {
  display: flex !important;
  flex-direction: column !important;
  reading-flow: flex-visual;
}
[data-tb-owner],
[data-tb-bar] {
  display: contents;
}
[data-tb-mask],
[data-tb-bar] [hidden] {
  display: none !important;
}
[data-tb-label] {
  font-size: 0 !important;
}
[data-tb-label]::after {
  font-size: 13px;
  line-height: 20px;
  content: attr(data-tb-label);
}
[data-tb-item] [data-row-key],
[data-tb-item][data-row-key] {
  --dsh-workspace-indent: 20px;
}
[data-tb-item] {
  margin: 0 !important;
  flex: none;
}
[data-tb-restore-bar] {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 2px 8px 4px;
  flex: none;
}
[data-tb-restore-btn] {
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  font-size: 11px;
  line-height: 16px;
  padding: 2px 6px;
  border-radius: var(--dsw-radius-sm, 6px);
  cursor: pointer;
}
[data-tb-restore-btn]:hover {
  color: var(--dsw-alias-label-primary, inherit);
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
}
[data-tb-btn] {
  display: flex;
  align-items: center;
  gap: 8px;
  border-radius: var(--dsw-radius-md, 8px);
  width: 100%;
  min-height: 32px;
  margin: 0;
  flex: none;
  padding: 4px 10px;
  box-sizing: border-box;
  text-align: left;
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary, inherit);
  background: transparent;
  border: 0;
  cursor: pointer;
}
[data-tb-btn]:hover,
[data-tb-btn][aria-selected="true"] {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
}
[data-tb-btn] > span {
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
  min-width: 0;
}
[data-tb-btn] > small {
  font-weight: 400;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  margin-left: auto;
  flex: none;
}
[data-tb-btn="root"] {
  font-weight: 600;
  background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-interactive-bg-hover, rgba(37, 99, 235, 0.1)));
  color: var(--dsw-alias-state-business-primary, #2563eb);
}
[data-tb-btn="repo"] {
  font-weight: 600;
  padding-left: 18px;
}
[data-tb-btn="more"] {
  padding-left: 44px;
  min-height: 28px;
  font-size: 12px;
  color: var(--dsw-alias-state-business-primary, #2563eb);
}
[data-tb-btn="toggle"] {
  min-height: 26px;
  padding: 2px 10px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  justify-content: flex-end;
}
[data-tb-btn="repo"]::before,
[data-tb-btn="root"]::before {
  content: "›";
  font: 16px/1 Arial, sans-serif;
  width: 12px;
  flex: none;
  text-align: center;
  transition: transform 0.12s ease;
}
[data-tb-btn][aria-expanded="true"]::before {
  transform: rotate(90deg);
}
[data-tb-btn="task"] {
  padding-left: 28px;
}
[data-tb-btn="task"] > i {
  border-radius: 50%;
  width: 7px;
  height: 7px;
  margin: 0 3px;
  flex: none;
}
[data-tb-btn="task"] > i[data-kind="running"] {
  background: #089d85;
}
[data-tb-btn="task"] > i[data-kind="pending"] {
  background: #d97706;
}
[data-tb-btn="task"] > i[data-kind="failed"] {
  background: #dc2626;
}
[data-tb-btn="task"] > i[data-kind="unread"] {
  background: var(--dsw-alias-state-business-primary, #2563eb);
}
[data-tb-btn="task"] > i[data-kind="pinned"] {
  background: var(--dsw-alias-label-secondary, #65718a);
  border-radius: 2px;
  transform: rotate(45deg);
}
[data-tb-btn="task"] > i[data-kind="idle"] {
  background: var(--dsw-alias-label-caption, #9ca3af);
  width: 5px;
  height: 5px;
  margin: 0 4px;
}
[data-tb-btn]:focus-visible,
[data-tb-restore-btn]:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, #2563eb);
  outline-offset: -1px;
}
`;

/**
 * Read DSH's persisted workspace view preferences without ever writing to them.
 * Defaults to `{ groupBy: 'workspace', orderBy: 'updated', archivedFilter: 'default' }`
 * when the key has not been written yet; returns `{ valid: false }` if unreadable/corrupt.
 * @param {Storage | null | undefined} storage - `window.localStorage` or test double.
 * @returns {{ valid: boolean, groupBy: string, orderBy: string, archivedFilter: string }}
 */
export function readDshWorkspaceView(storage) {
  const defaults = { valid: true, groupBy: 'workspace', orderBy: 'updated', archivedFilter: 'default' };
  if (!storage || typeof storage.getItem !== 'function') return defaults;
  let raw;
  try {
    raw = storage.getItem(DSH_VIEW_STORAGE_KEY);
  } catch {
    return { ...defaults, valid: false };
  }
  if (raw === null || raw === undefined || raw === '') return defaults;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...defaults, valid: false };
  }
  const obj = parsed && typeof parsed === 'object'
    ? (parsed.state && typeof parsed.state === 'object' ? parsed.state : parsed)
    : null;
  if (!obj) return { ...defaults, valid: false };
  return {
    valid: true,
    groupBy: typeof obj.groupBy === 'string' ? obj.groupBy : 'workspace',
    orderBy: typeof obj.orderBy === 'string' ? obj.orderBy : 'updated',
    archivedFilter: typeof obj.archivedFilter === 'string' ? obj.archivedFilter : 'default',
  };
}

/**
 * Read TaskBridge's own sidebar view preference (`'grouped'` or `'native'`).
 * @param {Storage | null | undefined} storage - `window.localStorage`.
 * @returns {'grouped' | 'native'}
 */
export function readSidebarGroupingPreference(storage) {
  if (!storage || typeof storage.getItem !== 'function') return 'grouped';
  try {
    return storage.getItem(SIDEBAR_VIEW_PREF_KEY) === 'native' ? 'native' : 'grouped';
  } catch {
    return 'grouped';
  }
}

/**
 * Write TaskBridge's own sidebar view preference (`'grouped'` or `'native'`).
 * Never writes any DSH storage key.
 * @param {Storage | null | undefined} storage - `window.localStorage`.
 * @param {'grouped' | 'native'} mode - preferred view.
 * @returns {void}
 */
export function writeSidebarGroupingPreference(storage, mode) {
  if (!storage || typeof storage.setItem !== 'function') return;
  try {
    storage.setItem(SIDEBAR_VIEW_PREF_KEY, mode === 'native' ? 'native' : 'grouped');
  } catch {
    // Storage quota or private mode: keep in-memory preference only.
  }
}

/**
 * Format a compact Chinese relative time label for supplementary task rows.
 * @param {number} timestampMs - epoch ms (0 or invalid -> '').
 * @param {number} [nowMs] - current clock ms.
 * @returns {string}
 */
export function formatRelativeTime(timestampMs, nowMs = Date.now()) {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天`;
  const diffMonth = Math.floor(diffDay / 30);
  return diffMonth < 12 ? `${diffMonth} 个月` : `${Math.floor(diffMonth / 12)} 年`;
}

/**
 * Resolve the active session id from DSH's `sessions.list` snapshot, following
 * `retainedBy.mainView` and walking up `subagent`/`side` parents to the root row.
 * @param {object | null | undefined} sessionsSnapshot - `sessions.list.getSnapshot()`.
 * @returns {string | null}
 */
export function currentMainSessionId(sessionsSnapshot) {
  const byId = sessionsSnapshot?.byId;
  if (!byId || typeof byId !== 'object') return null;
  let current = Object.values(byId).find((row) => (row?.retainedBy?.mainView ?? 0) > 0) ?? null;
  const seen = new Set();
  while (
    current
    && (current.origin === 'subagent' || current.origin === 'side')
    && typeof current.parentId === 'string'
    && !seen.has(current.id)
  ) {
    seen.add(current.id);
    const parent = byId[current.parentId];
    if (!parent) break;
    current = parent;
  }
  return typeof current?.id === 'string' && current.id !== '' ? current.id : null;
}

/**
 * Inspect whether the sidebar currently has an active search query in DOM.
 * @param {Element} area - `[data-sidebar-list-area]` or enclosing sidebar region.
 * @returns {boolean}
 */
function hasActiveSidebarSearch(area) {
  const scope = area.parentElement ?? area;
  const inputs = scope.querySelectorAll('input[type="text"], input[type="search"]');
  for (const input of inputs) {
    if (typeof input.value === 'string' && input.value.trim() !== '') return true;
  }
  return false;
}

/**
 * Unwrap a direct child of `.groupSection` to find its `data-row-key` element.
 * Handles both direct `[data-row-key]` elements and DSH 0.3.0-rc.4's `HoverCard`
 * `<span class="..._root"><div data-row-key="session:...">` wrapper.
 * @param {Element | null} child - direct child of a group section.
 * @returns {Element | null}
 */
function unwrapRowElement(child) {
  if (!child) return null;
  if (typeof child.dataset?.rowKey === 'string') return child;
  if (child.tagName === 'SPAN' && child.firstElementChild && typeof child.firstElementChild.dataset?.rowKey === 'string') {
    return child.firstElementChild;
  }
  return null;
}

/**
 * Locate the exact leaf text span rendering the native session title so we can
 * visually strip a single leading `[TaskBridge]` prefix via CSS without mutating
 * React's text node.
 * @param {Element} inner - `[data-row-key^="session:..."]` element.
 * @param {string} rawTitle - native session title.
 * @returns {Element | null}
 */
function findNativeTitleSpan(inner, rawTitle) {
  if (!inner || typeof rawTitle !== 'string' || rawTitle === '') return null;
  for (const span of inner.querySelectorAll('span')) {
    if (span.children.length === 0 && span.textContent === rawTitle) return span;
  }
  return null;
}

function supportsReadingFlow(win) {
  try {
    return typeof win?.CSS?.supports === 'function'
      && win.CSS.supports('reading-flow', 'flex-visual');
  } catch {
    return false;
  }
}

/**
 * Mount the pure display-layer sidebar task grouping adapter on one sidebar
 * `[data-sidebar-list-area]` container (or its ancestor).
 *
 * @param {Element} area - element containing `[data-sidebar-list-area]` (or itself).
 * @param {object} deps - `{ read, uiWorkspace, workspaces, contextMenus, storage, onStatus, supportsReadingFlow }`.
 * @returns {{ refresh: () => void, setMode: (mode: 'grouped'|'native') => void, getMode: () => string, metrics: object, dispose: () => void }}
 */
export function mountSidebarGrouping(area, deps = {}) {
  const doc = area.ownerDocument;
  const win = doc.defaultView ?? globalThis;
  const storage = deps.storage !== undefined ? deps.storage : win.localStorage;
  const checkReadingFlow = typeof deps.supportsReadingFlow === 'function'
    ? deps.supportsReadingFlow
    : () => supportsReadingFlow(win);
  const read = typeof deps.read === 'function' ? deps.read : () => null;
  const onStatus = typeof deps.onStatus === 'function' ? deps.onStatus : () => {};

  const baseStyle = doc.createElement('style');
  baseStyle.dataset.tbSidebarBase = '';
  baseStyle.textContent = SIDEBAR_GROUPS_CSS;
  const dynamicStyle = doc.createElement('style');
  dynamicStyle.dataset.tbSidebarOrder = '';
  doc.head.append(baseStyle, dynamicStyle);

  const bar = doc.createElement('div');
  bar.dataset.tbBar = '';
  const restoreBar = doc.createElement('div');
  restoreBar.dataset.tbRestoreBar = '';
  const restoreBtn = doc.createElement('button');
  restoreBtn.type = 'button';
  restoreBtn.dataset.tbRestoreBtn = '';
  restoreBar.append(restoreBtn);

  const folded = new Set();
  const expandedMore = new Set();
  const buttons = new Map();
  const marks = new Map();
  const metrics = { passes: 0, failures: 0, yields: 0, activePasses: 0, lastYieldReason: null };

  let disposed = false;
  let scheduled = false;
  let dragging = false;
  let mode = readSidebarGroupingPreference(storage);
  let activeSessionId = null;
  let lastWorkspaceOrder = [];
  let lastSignature = '';

  function readRawViewPref() {
    try {
      return typeof storage?.getItem === 'function' ? storage.getItem(DSH_VIEW_STORAGE_KEY) : null;
    } catch {
      return null;
    }
  }
  let lastViewRaw = readRawViewPref();

  function yieldWith(reason) {
    metrics.yields += 1;
    metrics.lastYieldReason = reason;
    clearAll();
  }

  function clearGroupingDom() {
    bar.remove();
    for (const [el, attrs] of marks) {
      for (const attr of attrs) el.removeAttribute(attr);
    }
    marks.clear();
    dynamicStyle.textContent = '';
    lastSignature = '';
  }

  function clearAll() {
    clearGroupingDom();
    restoreBar.remove();
  }

  function setMode(nextMode) {
    const normalized = nextMode === 'native' ? 'native' : 'grouped';
    if (mode === normalized) return;
    mode = normalized;
    writeSidebarGroupingPreference(storage, normalized);
    if (normalized === 'native') clearGroupingDom();
    refresh();
  }

  function toggleMode() {
    setMode(mode === 'grouped' ? 'native' : 'grouped');
  }

  restoreBtn.onclick = () => toggleMode();

  function listAreaElement() {
    if (area.matches?.('[data-sidebar-list-area]')) return area;
    return area.querySelector('[data-sidebar-list-area]');
  }

  const resolveUiWs = () => (typeof deps.uiWorkspace === 'function' ? deps.uiWorkspace() : deps.uiWorkspace);
  const resolveWs = () => (typeof deps.workspaces === 'function' ? deps.workspaces() : deps.workspaces);
  const resolveCtxMenus = () => (typeof deps.contextMenus === 'function' ? deps.contextMenus() : deps.contextMenus);

  function performAction(entry, menuPoint) {
    if (disposed) return;
    const fresh = read();
    const projected = projectSidebarGroups(fresh);
    const verified = projected.active
      ? projected.groups
        .find((g) => g.key === entry.source)
        ?.items.find((x) => (
          x.id === entry.id
          && x.workspaceId === entry.workspaceId
          && x.chainId === entry.chainId
        )) ?? null
      : null;
    if (!verified) {
      onStatus('会话归属或状态已变化，已取消操作。');
      refresh();
      return;
    }
    if (menuPoint) {
      const ctxMenus = resolveCtxMenus();
      if (typeof ctxMenus?.open === 'function') {
        ctxMenus.open(
          {
            kind: 'session',
            value: { sessionId: verified.id, displayTitle: verified.rawTitle },
          },
          menuPoint,
        );
      }
      return;
    }
    locateSession(resolveUiWs(), verified.id, resolveWs()).then((result) => {
      if (!result.ok) onStatus(result.message);
    });
  }

  function draw() {
    metrics.passes += 1;
    const state = read();

    // Observe native workspace order changes (user manual drag reorder):
    // yield immediately and preserve the user's new order.
    if (state?.ready && Array.isArray(state.workspaces)) {
      const currentOrder = state.workspaces.map((w) => w.workspaceId);
      if (lastWorkspaceOrder.length > 0) {
        const beforeSet = new Set(lastWorkspaceOrder);
        const afterSet = new Set(currentOrder);
        const commonBefore = lastWorkspaceOrder.filter((id) => afterSet.has(id));
        const commonAfter = currentOrder.filter((id) => beforeSet.has(id));
        if (JSON.stringify(commonBefore) !== JSON.stringify(commonAfter)) {
          lastWorkspaceOrder = currentOrder;
          yieldWith('workspace-order-changed');
          setMode('native');
          return;
        }
      }
      lastWorkspaceOrder = currentOrder;
    }

    const listArea = listAreaElement();
    if (!listArea) {
      return yieldWith('missing-list-area');
    }

    if (dragging) return;

    lastViewRaw = readRawViewPref();
    const viewPrefs = state?.viewPrefs ?? readDshWorkspaceView(storage);
    const groupByCompatible = viewPrefs.groupBy === 'workspace' || viewPrefs.groupBy === 'workspace-tree';
    const viewCompatible = viewPrefs.valid === true
      && groupByCompatible
      && viewPrefs.orderBy === 'updated'
      && viewPrefs.archivedFilter === 'default'
      && !hasActiveSidebarSearch(listArea);

    const uiWorkspace = resolveUiWs();
    const contextMenus = resolveCtxMenus();
    if (!state?.ready) return yieldWith('state-not-ready');
    if (!viewCompatible) return yieldWith('view-incompatible');
    if (!checkReadingFlow()) return yieldWith('no-reading-flow');
    if (typeof uiWorkspace?.openSession !== 'function') return yieldWith('missing-ui-workspace');
    if (typeof contextMenus?.open !== 'function') return yieldWith('missing-context-menus');

    const trees = listArea.querySelectorAll('[role="tree"]');
    if (trees.length !== 1) {
      return yieldWith('unexpected-tree-count');
    }
    const tree = trees[0];
    if (tree.querySelector('[data-row-key="empty"]')) {
      return yieldWith('empty-tree');
    }

    const projection = projectSidebarGroups(state);
    if (!projection.active || projection.groups.length === 0) {
      return yieldWith(`projection:${projection.reason ?? 'inactive'}`);
    }

    // If user chose native mode, keep the native list 100% untouched and show
    // only a quiet one-click button to re-enable grouping.
    if (mode === 'native') {
      metrics.lastYieldReason = 'user-native-mode';
      clearGroupingDom();
      restoreBtn.textContent = '按仓库分组显示 TaskBridge 派工';
      restoreBtn.setAttribute('aria-pressed', 'false');
      if (restoreBar.parentNode !== listArea) listArea.prepend(restoreBar);
      return;
    }

    // Verify native section DOM structure strictly (fail closed on unknown structure).
    // DSH 0.3.0-rc.4 renders the native ungrouped bucket (`UNGROUPED_KEY = ""`, 「未分组」)
    // as a top-level section with `data-row-key="workspace:"`: allow at most one and keep it native.
    const sections = new Map();
    let seenUngrouped = false;
    for (const section of tree.children) {
      if (section === bar) continue;
      const head = unwrapRowElement(section.firstElementChild);
      const key = head?.dataset?.rowKey;
      const role = head?.getAttribute?.('role') ?? head?.role;
      if (typeof key !== 'string' || !key.startsWith('workspace:') || role !== 'treeitem') {
        return yieldWith('unknown-section-head');
      }
      const wid = key.slice('workspace:'.length);
      if (wid === '') {
        if (seenUngrouped) return yieldWith('duplicate-ungrouped-section');
        seenUngrouped = true;
        continue;
      }
      if (sections.has(wid)) {
        return yieldWith('duplicate-workspace-section');
      }
      sections.set(wid, section);
    }

    const observed = new Map();
    const eligible = [];
    for (const g of projection.groups) {
      if (!g.workspaces.every((wid) => sections.has(wid))) continue;
      // In `workspace-tree` mode, leave any group whose managed workspace has nested
      // child workspaces (`[role="group"]`) native without disturbing ordinary nested trees.
      if (g.workspaces.some((wid) => sections.get(wid)?.querySelector('[role="group"]'))) continue;
      let groupDomValid = true;
      const groupObserved = new Map();
      for (const wid of g.workspaces) {
        const section = sections.get(wid);
        for (const child of [...section.children].slice(1)) {
          if (child.dataset?.rowKey === `overflow:${wid}`) continue;
          const inner = unwrapRowElement(child);
          const key = inner?.dataset?.rowKey;
          const role = inner?.getAttribute?.('role') ?? inner?.role;
          if (typeof key !== 'string' || !key.startsWith('session:') || role !== 'treeitem') {
            return yieldWith('unknown-session-row');
          }
          const sid = key.slice('session:'.length);
          const item = g.items.find((x) => x.id === sid && x.workspaceId === wid);
          if (!item || observed.has(sid) || groupObserved.has(sid)) {
            return yieldWith('unmatched-or-duplicate-session-row');
          }
          const labelSpan = findNativeTitleSpan(inner, item.rawTitle);
          groupObserved.set(sid, { child, inner, labelSpan, item });
        }
      }
      if (groupDomValid) {
        for (const [sid, rec] of groupObserved) observed.set(sid, rec);
        eligible.push(g);
      }
    }

    if (eligible.length === 0) {
      return yieldWith('no-eligible-dom-groups');
    }

    // Auto-expand the root and repo group when the active session switches into one of them.
    const nextActive = typeof state.activeSessionId === 'string' && state.activeSessionId !== ''
      ? state.activeSessionId
      : null;
    if (activeSessionId !== nextActive) {
      activeSessionId = nextActive;
      if (activeSessionId !== null) {
        for (const g of eligible) {
          if (g.items.some((x) => x.id === activeSessionId)) {
            folded.delete('root');
            folded.delete(`repo:${g.key}`);
          }
        }
      }
    }

    // Memoize DOM writes when projection, mounted rows, selection, and fold state are identical.
    const sig = JSON.stringify([
      eligible.map((g) => [g.key, g.label, g.workspaces, g.items.map((x) => [x.id, x.title, x.time, x.running, x.pendingInteraction, x.unread, x.failed, x.pinned])]),
      [...observed.keys()],
      activeSessionId,
      [...folded],
      [...expandedMore],
    ]);
    if (
      lastSignature === sig
      && tree === bar.parentElement
      && [...marks.keys()].every((node) => node.isConnected)
      && eligible.every((g) => g.workspaces.every((id) => marks.has(sections.get(id))))
      && [...observed.values()].every((o) => marks.has(o.child))
    ) {
      return;
    }

    // Remove native-mode restore banner when grouped mode is active (toggle lives inside the bar).
    restoreBar.remove();

    const usedButtons = new Set();
    const nextMarks = new Map();
    const orderRules = [];
    let rank = -90000;

    function mark(el, attr, value = '') {
      if (!el) return;
      if (!nextMarks.has(el)) nextMarks.set(el, new Set());
      nextMarks.get(el).add(attr);
      if (el.getAttribute(attr) !== value) el.setAttribute(attr, value);
    }

    function upsertButton(key, type, title, extra, onClick, stateFlag, entry = null) {
      usedButtons.add(key);
      let btn = buttons.get(key);
      if (!btn) {
        btn = doc.createElement('button');
        btn.type = 'button';
        btn.dataset.tbBtn = type;
        if (type === 'task') btn.append(doc.createElement('i'));
        btn.append(doc.createElement('span'), doc.createElement('small'));
        buttons.set(key, btn);
        bar.append(btn);
      }
      btn.style.order = String(rank++);
      const span = btn.querySelector('span');
      const small = btn.lastElementChild;
      if (span && span.textContent !== title) span.textContent = title;
      if (small && small.textContent !== extra) small.textContent = extra;
      btn.onclick = onClick;
      if (type === 'task' && entry) {
        btn.dataset.tbSid = entry.id;
        const dot = btn.firstElementChild;
        if (dot) {
          dot.dataset.kind = entry.running
            ? 'running'
            : entry.pendingInteraction
              ? 'pending'
              : entry.failed
                ? 'failed'
                : entry.unread
                  ? 'unread'
                  : entry.pinned
                    ? 'pinned'
                    : 'idle';
        }
        if (btn.getAttribute('role') !== 'treeitem') btn.setAttribute('role', 'treeitem');
        if (btn.getAttribute('aria-selected') !== String(stateFlag)) {
          btn.setAttribute('aria-selected', String(stateFlag));
        }
        btn.title = entry.attempts > 1 ? `${title}（共 ${entry.attempts} 轮）` : title;
        btn.oncontextmenu = (event) => {
          event.preventDefault();
          performAction(entry, { x: event.clientX, y: event.clientY });
        };
        btn.onkeydown = (event) => {
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            event.preventDefault();
            const rect = btn.getBoundingClientRect();
            performAction(entry, { x: rect.left + 20, y: rect.bottom });
          }
        };
      } else if (type === 'root' || type === 'repo' || type === 'more') {
        btn.setAttribute('aria-expanded', String(stateFlag));
      }
    }

    function flipSet(set, key) {
      if (set.has(key)) set.delete(key);
      else set.add(key);
      refresh();
    }

    const runningCount = eligible.flatMap((g) => g.items).filter((x) => x.running).length;
    const rootClosed = folded.has('root');
    const nowMs = Number.isFinite(state.nowMs) ? state.nowMs : Date.now();
    const formatTime = typeof state.formatRelativeTime === 'function'
      ? state.formatRelativeTime
      : (item) => formatRelativeTime(item.time, nowMs);

    mark(tree, 'data-tb-list', 'on');

    upsertButton(
      'root',
      'root',
      'TaskBridge · 派工',
      `${eligible.length} 个仓库${runningCount > 0 ? ` · ${runningCount} 运行中` : ''}`,
      () => flipSet(folded, 'root'),
      !rootClosed,
    );

    // Pre-render completeness verification accumulator.
    const renderedTaskIds = new Set();

    for (const g of eligible) {
      for (const wid of g.workspaces) {
        const sec = sections.get(wid);
        mark(sec, 'data-tb-owner', wid);
        mark(sec.firstElementChild, 'data-tb-mask', '');
        for (const child of sec.children) {
          if (child.dataset?.rowKey === `overflow:${wid}`) mark(child, 'data-tb-mask', '');
        }
      }

      const repoKey = `repo:${g.key}`;
      const repoClosed = rootClosed || folded.has(repoKey);
      if (!rootClosed) {
        upsertButton(
          repoKey,
          'repo',
          g.label,
          `${g.items.length} 个任务`,
          () => flipSet(folded, repoKey),
          !repoClosed,
        );
      }

      const activeIdx = activeSessionId ? g.items.findIndex((x) => x.id === activeSessionId) : -1;
      let priorityLastIdx = -1;
      for (let i = 0; i < g.items.length; i += 1) {
        const x = g.items[i];
        if (x.running || x.pendingInteraction || x.unread || x.failed || x.pinned) priorityLastIdx = i;
      }
      const limit = expandedMore.has(repoKey)
        ? Infinity
        : Math.max(BASE_VISIBLE_LIMIT, activeIdx + 1, priorityLastIdx + 1);

      for (let i = 0; i < g.items.length; i += 1) {
        const item = g.items[i];
        const orig = observed.get(item.id);
        const hidden = repoClosed || i >= limit;
        if (orig) {
          if (hidden) {
            mark(orig.child, 'data-tb-mask', '');
            continue;
          }
          if (renderedTaskIds.has(item.id)) {
            metrics.yields += 1;
            return clearAll();
          }
          renderedTaskIds.add(item.id);
          mark(orig.child, 'data-tb-item', String(rank));
          if (orig.labelSpan && item.title !== item.rawTitle) {
            mark(orig.labelSpan, 'data-tb-label', item.title);
          }
          orderRules.push(`[data-tb-item="${rank}"]{order:${rank}}`);
          rank += 1;
        } else if (!hidden) {
          if (renderedTaskIds.has(item.id)) {
            metrics.yields += 1;
            return clearAll();
          }
          renderedTaskIds.add(item.id);
          const entry = { ...item, source: g.key };
          upsertButton(
            `task:${item.id}`,
            'task',
            item.title,
            formatTime(item),
            () => performAction(entry, null),
            item.id === activeSessionId,
            entry,
          );
        }
      }

      if (!repoClosed && (limit < g.items.length || (expandedMore.has(repoKey) && g.items.length > BASE_VISIBLE_LIMIT))) {
        const isExpanded = expandedMore.has(repoKey);
        upsertButton(
          `more:${repoKey}`,
          'more',
          isExpanded ? '收起较早任务' : `展开其余 ${g.items.length - limit} 个任务`,
          '',
          () => flipSet(expandedMore, repoKey),
          isExpanded,
        );
      }
    }

    // One-click restore-to-native control inside the TaskBridge section.
    upsertButton(
      'toggle-native',
      'toggle',
      '切回原生列表',
      '',
      () => setMode('native'),
      false,
    );

    for (const [key, btn] of buttons) {
      if (!usedButtons.has(key)) {
        btn.remove();
        buttons.delete(key);
      }
    }
    for (const [el, attrs] of marks) {
      for (const attr of attrs) {
        if (!nextMarks.get(el)?.has(attr)) el.removeAttribute(attr);
      }
    }
    marks.clear();
    for (const [el, attrs] of nextMarks) marks.set(el, attrs);

    dynamicStyle.textContent = orderRules.join('\n');
    if (bar.parentNode !== tree) tree.prepend(bar);
    lastSignature = sig;
    metrics.lastYieldReason = null;
    metrics.activePasses += 1;
  }

  function refresh() {
    if (scheduled || disposed) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (disposed) return;
      try {
        draw();
      } catch {
        metrics.failures += 1;
        clearAll();
      }
    });
  }

  const MutationObs = win.MutationObserver ?? globalThis.MutationObserver;
  const observer = typeof MutationObs === 'function' ? new MutationObs(refresh) : null;
  if (observer) {
    observer.observe(area, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['role', 'data-row-key', 'aria-selected'],
    });
  }

  const onDragStart = () => { dragging = true; };
  const onDragEnd = () => {
    if (!dragging) return;
    dragging = false;
    refresh();
  };
  const onInput = (event) => {
    if (event.target?.tagName === 'INPUT') refresh();
  };
  const onStorage = (event) => {
    if (!event.key || event.key === DSH_VIEW_STORAGE_KEY || event.key === SIDEBAR_VIEW_PREF_KEY) {
      mode = readSidebarGroupingPreference(storage);
      lastViewRaw = readRawViewPref();
      refresh();
    }
  };
  // Same-window `localStorage.setItem` (e.g. DSH's view options menu) does not fire
  // the browser `storage` event. Re-check the persisted view key after menu clicks/keys.
  const syncSameWindowViewPrefs = () => {
    queueMicrotask(() => {
      if (disposed) return;
      const nextRaw = readRawViewPref();
      if (nextRaw !== lastViewRaw) {
        lastViewRaw = nextRaw;
        refresh();
      }
    });
  };
  const onDocKeyDown = (event) => {
    if (event.key === 'Enter' || event.key === ' ') syncSameWindowViewPrefs();
  };

  area.addEventListener('dragstart', onDragStart, true);
  area.addEventListener('input', onInput, true);
  doc.addEventListener('click', syncSameWindowViewPrefs, false);
  doc.addEventListener('keydown', onDocKeyDown, false);
  win.addEventListener?.('dragend', onDragEnd, true);
  win.addEventListener?.('drop', onDragEnd, true);
  win.addEventListener?.('storage', onStorage);

  refresh();

  return {
    refresh,
    setMode,
    getMode: () => mode,
    metrics,
    dispose() {
      disposed = true;
      observer?.disconnect();
      area.removeEventListener('dragstart', onDragStart, true);
      area.removeEventListener('input', onInput, true);
      doc.removeEventListener('click', syncSameWindowViewPrefs, false);
      doc.removeEventListener('keydown', onDocKeyDown, false);
      win.removeEventListener?.('dragend', onDragEnd, true);
      win.removeEventListener?.('drop', onDragEnd, true);
      win.removeEventListener?.('storage', onStorage);
      clearAll();
      buttons.clear();
      baseStyle.remove();
      dynamicStyle.remove();
    },
  };
}

/**
 * Register the sidebar grouping display adapter on a DSH client Cordis context.
 * Event-driven, single-flight cached `/sidebar-groups` fetching, zero polling,
 * and completely disposable.
 *
 * @param {object} ctx - client Cordis context.
 * @param {object} [options] - `{ store, api, document, window }`.
 * @returns {() => void} disposer.
 */
export function registerSidebarGrouping(ctx, options = {}) {
  const doc = options.document ?? globalThis.document ?? null;
  const win = options.window ?? doc?.defaultView ?? globalThis.window ?? null;
  if (!doc || !doc.body || !doc.head) return () => {};

  const store = options.store ?? null;
  const api = options.api ?? createApi();
  let disposed = false;
  let serverData = null;
  let fetchGeneration = 0;
  let inflight = null;
  let mountedArea = null;
  let mountedAdapter = null;
  let lastTasksRef = null;
  let retryTimer = null;

  const serviceDisposers = [];
  const accessSubscriptions = new Map();
  const probedSessionIds = new Set();
  let seenWorkspaceIds = null;
  let wiredServices = null;

  function resolveServices() {
    const workspaces = resolveWorkspaces(ctx);
    const uiWorkspace = resolveUiWorkspace(ctx);
    const sessions = hostService(ctx, 'sessions');
    const sessionStatus = hostService(ctx, 'uiSession.sessionStatus')
      ?? hostService(ctx, 'uiSession')?.sessionStatus
      ?? null;
    const contextMenus = hostService(ctx, 'contextMenus');
    const remoteAccess = hostService(ctx, 'remoteAccess');
    return { workspaces, uiWorkspace, sessions, sessionStatus, contextMenus, remoteAccess };
  }

  function clearAccessSubscriptions() {
    for (const unsub of accessSubscriptions.values()) {
      try { unsub(); } catch { /* ignore */ }
    }
    accessSubscriptions.clear();
  }

  function ensureAccessSubscription(remoteAccess, kind, id, action) {
    if (!remoteAccess || typeof remoteAccess.source !== 'function') return null;
    const key = `${kind}\u0000${id}\u0000${action}`;
    const source = remoteAccess.source(kind, id, action);
    if (!source || typeof source.getSnapshot !== 'function') return null;
    if (!accessSubscriptions.has(key) && typeof source.subscribe === 'function') {
      try {
        const unsub = source.subscribe(() => mountedAdapter?.refresh());
        if (typeof unsub === 'function') accessSubscriptions.set(key, unsub);
      } catch {
        // Ignore subscribe failure and read snapshot directly.
      }
    }
    try {
      return source.getSnapshot() === true;
    } catch {
      return false;
    }
  }

  function pruneAccessSubscriptions(activeKeys) {
    for (const [key, unsub] of accessSubscriptions) {
      if (!activeKeys.has(key)) {
        try { unsub(); } catch { /* ignore */ }
        accessSubscriptions.delete(key);
      }
    }
  }

  async function refreshServerData() {
    if (disposed || typeof api?.getSidebarGroups !== 'function') return;
    if (inflight !== null) return inflight;
    const gen = ++fetchGeneration;
    inflight = (async () => {
      try {
        const body = await api.getSidebarGroups();
        if (disposed || gen !== fetchGeneration) return;
        serverData = body && body.ok === true ? body : null;
      } catch {
        if (disposed || gen !== fetchGeneration) return;
        serverData = null;
      } finally {
        inflight = null;
        if (!disposed) mountedAdapter?.refresh();
      }
    })();
    return inflight;
  }

  function schedulePostWorkspaceRefresh() {
    if (disposed || retryTimer !== null) return;
    const setT = win?.setTimeout ?? globalThis.setTimeout;
    if (typeof setT !== 'function') return;
    retryTimer = setT(() => {
      retryTimer = null;
      if (!disposed) invalidateServerData();
    }, 450);
  }

  function invalidateServerData() {
    fetchGeneration += 1;
    inflight = null;
    void refreshServerData();
  }

  function readState() {
    wireHostSubscriptions();
    const svc = resolveServices();
    const wsSnap = typeof svc.workspaces?.list?.getSnapshot === 'function'
      ? svc.workspaces.list.getSnapshot()
      : null;
    const sessSnap = typeof svc.sessions?.list?.getSnapshot === 'function'
      ? svc.sessions.list.getSnapshot()
      : null;
    const statusSnap = typeof svc.sessionStatus?.getSnapshot === 'function'
      ? svc.sessionStatus.getSnapshot()
      : new Map();

    const ready = Boolean(
      wsSnap?.phase === 'ready'
      && sessSnap?.phase === 'ready'
      && serverData?.complete === true
      && svc.remoteAccess
      && typeof svc.remoteAccess.source === 'function',
    );
    if (!ready) {
      return { ready: false };
    }
    if (seenWorkspaceIds === null) {
      seenWorkspaceIds = new Set(
        (Array.isArray(wsSnap.items) ? wsSnap.items : [])
          .map((w) => w?.workspaceId)
          .filter((id) => typeof id === 'string' && id !== ''),
      );
    }

    const activeAccessKeys = new Set();
    const bindingIds = new Set(
      (Array.isArray(serverData.bindings) ? serverData.bindings : []).map((b) => b.workspaceId),
    );
    const sessionsById = new Map();
    for (const w of Array.isArray(wsSnap.items) ? wsSnap.items : []) {
      if (!bindingIds.has(w?.workspaceId)) continue;
      activeAccessKeys.add(`workspace\u0000${w.workspaceId}\u0000workspace/read`);
      for (const sid of Array.isArray(w.sessionIds) ? w.sessionIds : []) {
        const raw = sessSnap.byId?.[sid];
        if (!raw) continue;
        // Mirror DSH 0.3.0-rc.4 `selectSessionDirectory`: `projectionsBySession` / `projectionValues`
        // take precedence over optional `byId[sid].cwd` (same for projected title).
        const projValues = sessSnap.projectionsBySession?.[sid]?.values
          ?? raw.projectionValues
          ?? null;
        const resolvedCwd = (typeof projValues?.workingDirectory === 'string' && projValues.workingDirectory !== ''
          ? projValues.workingDirectory
          : null)
          ?? (typeof raw.cwd === 'string' && raw.cwd !== '' ? raw.cwd : null);
        const resolvedTitle = (typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title : null)
          ?? (typeof projValues?.title === 'string' && projValues.title.trim() !== '' ? projValues.title : null)
          ?? (typeof raw.displayTitle === 'string' && raw.displayTitle.trim() !== '' ? raw.displayTitle : null);
        // Distinguish unmounted vs unauthorized via DSH's `remoteAccess` (`session/events`).
        activeAccessKeys.add(`session\u0000${sid}\u0000session/events`);
        const access = ensureAccessSubscription(svc.remoteAccess, 'session', sid, 'session/events') === true;
        sessionsById.set(sid, {
          ...raw,
          ...(resolvedCwd !== null ? { cwd: resolvedCwd } : {}),
          ...(resolvedTitle !== null ? { title: resolvedTitle } : {}),
          access,
        });
      }
    }
    pruneAccessSubscriptions(activeAccessKeys);

    return {
      ready: true,
      serverData,
      workspaces: wsSnap.items,
      sessionsById,
      archived: Array.isArray(wsSnap.archivedSessionIds) ? wsSnap.archivedSessionIds : [],
      pinned: Array.isArray(wsSnap.pinnedSessionIds) ? wsSnap.pinnedSessionIds : [],
      statuses: statusSnap instanceof Map ? statusSnap : new Map(),
      activeSessionId: currentMainSessionId(sessSnap),
      viewPrefs: readDshWorkspaceView(win?.localStorage),
    };
  }

  function wireHostSubscriptions() {
    const svc = resolveServices();
    if (
      wiredServices
      && wiredServices.workspaces === svc.workspaces
      && wiredServices.sessions === svc.sessions
      && wiredServices.sessionStatus === svc.sessionStatus
    ) {
      return;
    }
    while (serviceDisposers.length > 0) {
      try { serviceDisposers.pop()?.(); } catch { /* ignore */ }
    }
    wiredServices = svc;
    const onSessionListChange = () => {
      if (disposed) return;
      // If a non-blank session inside a bound workspace appears before `/sidebar-groups`
      // has seen it (e.g. prompt persistence lagged past the initial workspace event),
      // trigger one single-shot refresh per unseen session id without looping on ordinary chats.
      if (serverData?.complete === true && Array.isArray(serverData.bindings)) {
        const wsSnap = typeof svc.workspaces?.list?.getSnapshot === 'function'
          ? svc.workspaces.list.getSnapshot()
          : null;
        const sessSnap = typeof svc.sessions?.list?.getSnapshot === 'function'
          ? svc.sessions.list.getSnapshot()
          : null;
        if (wsSnap?.phase === 'ready' && sessSnap?.phase === 'ready') {
          const boundIds = new Set(serverData.bindings.map((b) => b.workspaceId));
          const knownTaskSessions = new Set(
            (Array.isArray(serverData.tasks) ? serverData.tasks : []).map((t) => t.sessionId),
          );
          if (seenWorkspaceIds === null) {
            seenWorkspaceIds = new Set(
              (Array.isArray(wsSnap.items) ? wsSnap.items : [])
                .map((w) => w?.workspaceId)
                .filter((id) => typeof id === 'string' && id !== ''),
            );
          }
          let hasNewUnmapped = false;
          for (const w of Array.isArray(wsSnap.items) ? wsSnap.items : []) {
            const wid = w?.workspaceId;
            if (typeof wid !== 'string' || wid === '') continue;
            const isBoundOrNew = boundIds.has(wid) || !seenWorkspaceIds.has(wid);
            if (!isBoundOrNew) continue;
            for (const sid of Array.isArray(w.sessionIds) ? w.sessionIds : []) {
              if (knownTaskSessions.has(sid) || probedSessionIds.has(sid)) continue;
              const raw = sessSnap.byId?.[sid];
              if (!raw || raw.blank === true || raw.origin === 'subagent' || raw.origin === 'side') continue;
              probedSessionIds.add(sid);
              seenWorkspaceIds.add(wid);
              hasNewUnmapped = true;
            }
          }
          if (hasNewUnmapped) invalidateServerData();
        }
      }
      mountedAdapter?.refresh();
    };
    const onStatusChange = () => {
      if (!disposed) mountedAdapter?.refresh();
    };
    const onWorkspaceListChange = () => {
      if (disposed) return;
      // New workspaces/sessions may correspond to a newly started or completed dispatch.
      // Refresh immediately and schedule one short follow-up fetch so a workspace/session
      // creation event arriving slightly before `onBeforePrompt` persists still converges.
      invalidateServerData();
      schedulePostWorkspaceRefresh();
      mountedAdapter?.refresh();
    };
    if (typeof svc.workspaces?.list?.subscribe === 'function') {
      serviceDisposers.push(svc.workspaces.list.subscribe(onWorkspaceListChange));
    }
    if (typeof svc.sessions?.list?.subscribe === 'function') {
      serviceDisposers.push(svc.sessions.list.subscribe(onSessionListChange));
    }
    if (typeof svc.sessionStatus?.subscribe === 'function') {
      serviceDisposers.push(svc.sessionStatus.subscribe(onStatusChange));
    }
  }

  function syncMount() {
    if (disposed) return;
    wireHostSubscriptions();
    const listArea = doc.querySelector('[data-sidebar-list-area]');
    if (!listArea) {
      if (mountedAdapter) {
        mountedAdapter.dispose();
        mountedAdapter = null;
        mountedArea = null;
      }
      return;
    }
    if (listArea === mountedArea && mountedAdapter) {
      mountedAdapter.refresh();
      return;
    }
    if (mountedAdapter) {
      mountedAdapter.dispose();
      mountedAdapter = null;
    }
    mountedArea = listArea;
    mountedAdapter = mountSidebarGrouping(listArea, {
      read: readState,
      uiWorkspace: () => resolveServices().uiWorkspace,
      workspaces: () => resolveServices().workspaces,
      contextMenus: () => resolveServices().contextMenus,
      storage: win?.localStorage,
    });
    if (serverData === null) void refreshServerData();
  }

  // Subscribe to TaskBridge page store so new tasks / cleanups refresh `/sidebar-groups`.
  let unsubscribeStore = null;
  if (typeof store?.subscribe === 'function') {
    try {
      lastTasksRef = store.getSnapshot?.()?.tasks ?? null;
      unsubscribeStore = store.subscribe(() => {
        const nextTasks = store.getSnapshot?.()?.tasks ?? null;
        if (nextTasks !== lastTasksRef) {
          lastTasksRef = nextTasks;
          invalidateServerData();
        }
      });
    } catch {
      unsubscribeStore = null;
    }
  }

  // Re-fetch when host connection resets (account switch / reconnect).
  let unsubscribeReset = null;
  if (typeof ctx?.on === 'function') {
    try {
      unsubscribeReset = ctx.on('connection/reset', () => {
        serverData = null;
        probedSessionIds.clear();
        seenWorkspaceIds = null;
        clearAccessSubscriptions();
        invalidateServerData();
      });
    } catch {
      unsubscribeReset = null;
    }
  }

  // Scoped body observer only detects mounting/unmounting of `[data-sidebar-list-area]`.
  const MutationObs = win?.MutationObserver ?? globalThis.MutationObserver;
  const rootObserver = typeof MutationObs === 'function'
    ? new MutationObs(() => {
      const current = doc.querySelector('[data-sidebar-list-area]');
      if (current !== mountedArea) syncMount();
      else if (!wiredServices?.workspaces || !wiredServices?.sessions) {
        wireHostSubscriptions();
        mountedAdapter?.refresh();
      }
    })
    : null;
  if (rootObserver) {
    rootObserver.observe(doc.body, { childList: true, subtree: true });
  }

  void refreshServerData();
  syncMount();

  return () => {
    disposed = true;
    if (retryTimer !== null) {
      const clearT = win?.clearTimeout ?? globalThis.clearTimeout;
      clearT?.(retryTimer);
      retryTimer = null;
    }
    rootObserver?.disconnect();
    unsubscribeStore?.();
    unsubscribeReset?.();
    while (serviceDisposers.length > 0) {
      try { serviceDisposers.pop()?.(); } catch { /* ignore */ }
    }
    clearAccessSubscriptions();
    mountedAdapter?.dispose();
    mountedAdapter = null;
    mountedArea = null;
  };
}
