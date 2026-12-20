// dsh-delegate — native DSH bundle-configuration page (browser half of the plugin).
//
// This file is the whole operator GUI. It is a *client plugin*, not a standalone
// dashboard and not a Codex surface: it registers the dsh-delegate bundle's
// configuration in the native **Plugins manager** (`plugins.bundle.config`,
// keyed by the bundle's npm package name), so it renders on this bundle's own
// details page inside that manager and disappears when the plugin is disabled.
// Desktop and Web both compose the same client-plugin/module system, so one
// `platform: "web"` client declaration serves both shells.
//
// Contract facts this file is written against (installed
// `@deepseek-ai/dsh-client-ui-plugin-manager` 0.2.1-rc.2,
// `lib/types/client/slot-contract.d.ts`):
//
//   * `plugins.bundle.config` is `kind: 'keyed'`, `scope: 'root'`, keyed by the
//     bundle package name, and is rendered only with `view: 'page'` (the manager's
//     bundle detail page calls `renderSlot(..., { view: 'page' }, { entryKey })`).
//     The slot's `owner` is `{ view }` plus an optional host `form`; this page
//     keeps its own controls and does not use the host form.
//   * `ctx.slots.inject(name, register)` runs `register` once the slot name is
//     declared by its owning entry and disposes the registration when it is not.
//     `ctx.slots.register(options, Component)` returns that disposer.
//   * A slot registration declaring `locale` receives a `t` seat and requires an
//     installed locale face. This page is deliberately Chinese-only and declares
//     no `locale`, so it does not depend on the locale plugin being composed; all
//     operator copy is written here once, in Chinese.
//   * `inject` on a registration is either a plain props object or a
//     `{ hooks, keyedHooks }` face. We return a plain object holding the store, so
//     the component subscribes to the store itself with `useSyncExternalStore`.
//   * A registrant merges the slot contract with `import type` and registers
//     through `ctx.slots`; it never imports the plugin-manager package at
//     runtime. Ordering comes from `dsh.client.inject` in package.json, which
//     names `@deepseek-ai/dsh-client-ui-plugin-manager` so its factory is
//     registered (and its slot declared) before this registration materializes.
//
// Security properties that must survive any edit of this file:
//
//   * No `dangerouslySetInnerHTML` anywhere: model output, diffs and host
//     diagnostics are rendered as text nodes only.
//   * Provider credentials are not entered here. New selections come from DSH's
//     registered provider list, so their existing credential configuration stays
//     inside DSH.
//   * Nothing here submits a task. The GUI controls local MCP access and settings;
//     the MCP host submits. The task panel offers cancel and retry guidance.
//
// React and `react/jsx-runtime` are the only module requests this bundle makes
// beyond `@deepseek-ai/*` platform modules, which is why the native loader can
// resolve every external against its frozen platform table.

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import {
  ANTIGRAVITY_ACTIONS,
  CODEX_ACTIONS,
  CONVERSATION_POLICY_LABEL,
  EFFORT_LABELS,
  EFFORT_UNSET,
  ISOLATION_LABELS,
  PROMOTION_REASON_LABELS,
  PROMOTION_STATE_LABELS,
  LIMITS,
  PERMISSION_DECISION_LABELS,
  PERMISSION_OUTCOME_LABELS,
  PERMISSION_STATE_LABELS,
  REVIEW_STATE_LABELS,
  REVIEW_VERDICT_LABELS,
  ROUTES,
  TASK_STATES,
  TREE_ORPHAN_LABELS,
  TREE_STATUS_LABELS,
  TREE_STATUS_TONES,
  antigravityTargetView,
  boundedText,
  changedFiles,
  clone,
  codexMcpDriftText,
  codexTargetView,
  createApi,
  createStore,
  describeAntigravityOutcome,
  describeCodexOutcome,
  describeError,
  documentFromDraft,
  draftFromSettings,
  formatBytes,
  formatTime,
  isCancellable,
  isSensitivePath,
  isolationOf,
  executionOf,
  WORKER_SANDBOX_LABELS,
  AGENT_TEAMS_ORIGIN_LABELS,
  hasLiveTasks,
  formatDuration,
  hostReviewLine,
  RECORD_REFRESH_INTERVAL_MS,
  recordRefreshPlan,
  startRecordsReadLoop,
  reviewNotePreview,
  hasChangingRecords,
  isLiveTask,
  minutesToSeconds,
  monitoringDraftOf,
  monitoringOf,
  monitoringText,
  permissionSummary,
  planCreateRequest,
  precheckDraft,
  precheckMonitoring,
  previewEffective,
  previewProjectKey,
  repeatFailureLine,
  secondsToMinutes,
  SELF_CHECK_LABELS,
  taskActivity,
  taskOutcome,
  taskPhaseLabel,
  taskProgress,
  taskStateLabel,
  WAIT_REASON_LABELS,
} from './api.js';
import { injectStyles } from './styles.js';
import {
  locateSession, resolveService, resolveUiWorkspace, resolveWorkspaces, taskSessionId,
} from './session-nav.js';
import { registerSessionRowMarker } from './workspaces-browser.jsx';
import {
  cleanupCandidates,
  cleanupConfirmText,
  cleanupProjection,
  cleanupSelectionSummary,
  cleanupWarningText,
  selectCleanupCandidatesByPreset,
  toggleCleanupSelection,
  withSelectionState,
} from './task-cleanup.js';
import { projectTaskView } from './task-view.js';
import { TaskRecordsTable } from './task-records-table.jsx';

/** Plugins-manager config slot this page occupies. */
export const PLUGIN_CONFIG_SLOT = 'plugins.bundle.config';

/**
 * Key of this bundle's configuration entry: exactly the bundle's npm package
 * name. The Plugins manager looks the entry up by `pkg.name`, so any other key
 * registers a page that never renders.
 */
export const PLUGIN_BUNDLE_KEY = 'dsh-taskbridge';

/** Required client services: slot registration only. */
export const inject = ['slots'];

const SessionNavigation = createContext(null);

/**
 * Register the bundle configuration page on a client context.
 *
 * Split out from {@link apply} so a test can drive it with a fake `ctx` and
 * assert the registration contract (slot name, key, inject face) without a
 * browser.
 * @param {object} ctx - client Cordis context providing `slots`.
 * @param {object} options - `store`.
 * @returns {Function} disposer releasing the registration.
 */
export function registerBundleConfiguration(ctx, options) {
  const { store, uiWorkspace, workspaces } = options;
  const injectFace = () => ({ store, uiWorkspace, workspaces });
  return ctx.slots.inject(PLUGIN_CONFIG_SLOT, () => ctx.slots.register({
    name: PLUGIN_CONFIG_SLOT,
    key: PLUGIN_BUNDLE_KEY,
    inject: injectFace,
  }, DelegateConfigPage));
}

/**
 * Client plugin body.
 * @param {object} ctx - client Cordis context.
 */
export function apply(ctx) {
  ctx.effect(() => injectStyles(globalThis.document), 'dsh-delegate: settings styles');
  const api = createApi();
  const store = createStore({ api, cleanup: cleanupProjection() });
  ctx.effect(() => () => store.dispose(), 'dsh-delegate: settings store');
  const navigation = {
    store,
    uiWorkspace: () => resolveUiWorkspace(ctx),
    workspaces: () => resolveWorkspaces(ctx),
  };
  ctx.effect(() => registerBundleConfiguration(ctx, navigation), 'dsh-delegate: bundle configuration');
  // Per-row dispatched badge inside native session rows (used in native view and shared workspaces).
  ctx.effect(() => registerSessionRowMarker(ctx, { store, api }), 'dsh-delegate: dispatched session marker');
}

// ---------------------------------------------------------------------------
// Small presentational helpers
// ---------------------------------------------------------------------------

/** @param {object} props @returns {object} */
function Badge({ tone = 'off', children }) {
  return <span className={`dshdg-badge dshdg-badge-${tone}`}>{children}</span>;
}

/** @param {object} props @returns {object} */
function Field({ label, hint, htmlFor, children }) {
  return (
    <div className="dshdg-field">
      {label === undefined ? null : <label htmlFor={htmlFor}>{label}</label>}
      {children}
      {hint === undefined ? null : <span className="dshdg-hint">{hint}</span>}
    </div>
  );
}

/**
 * Integer input bounded by the host validator's limits.
 * @param {object} props - `label`, `value`, `min`, `max`, `onChange`, `hint`, `disabled`.
 * @returns {object} a numeric field.
 */
function IntegerField({ label, value, min, max, onChange, hint, disabled = false, id }) {
  return (
    <Field label={label} hint={hint} htmlFor={id}>
      <input
        id={id}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        disabled={disabled}
        value={value === '' || value === null || value === undefined ? '' : (Number.isFinite(Number(value)) ? String(value) : '')}
        onChange={(event) => {
          const raw = event.target.value;
          onChange(raw === '' ? '' : Number(raw));
        }}
      />
    </Field>
  );
}

/** The DSH registry supplies choices. Persist only the selected native
 * declaration alongside the worker so offline settings and legacy sessions
 * remain readable. A refresh must never change the operator's choice. */
function ModelPicker({ snapshot, store }) {
  const [query, setQuery] = useState('');
  const value = snapshot.draft.worker;
  const idPrefix = 'dshdg-worker';
  const legacy = snapshot.draft.providers.some(p => p.source === 'custom' && p.id === value.providerId);
  const groups = snapshot.nativeProvidersError ? [] : snapshot.nativeProviders ?? [];
  const provider = legacy ? null : groups.find(p => p.id === value.providerId);
  const model = provider?.models.find(m => m.id === value.model) ?? null;
  const efforts = model?.efforts ?? [];
  const busy = snapshot.loading?.nativeProviders === true;
  const filter = query.trim().toLowerCase();
  const key = (p, m) => JSON.stringify([p.id, m.id]);
  const onChange = next => {
    const selected = groups.find(p => p.id === next.providerId);
    const declaration = selected?.models.find(m => m.id === next.model);
    if (!declaration) return;
    store.editDraft(draft => {
      let record = draft.providers.find(p => p.id === selected.id);
      if (!record) {
        record = { id: selected.id, models: [] };
        draft.providers.push(record);
      }
      // Explicit selection retires legacy connection details. Keep model
      // declarations for existing presets, never as a source of live choices.
      Object.assign(record, { source: 'native', protocol: null, baseUrl: null, credentialRef: null });
      record.name = selected.name || selected.id;
      const prior = record.models.find(m => m.id === declaration.id);
      if (prior) {
        // Historical presets may still require an old effort. Only live
        // capabilities are offered here and verified at dispatch.
        prior.efforts = [...new Set([...prior.efforts, ...declaration.efforts])];
        prior.contextWindow = declaration.contextWindow;
      } else record.models.push({ ...declaration, efforts: [...declaration.efforts] });
      Object.assign(draft.worker, { providerId: next.providerId, model: next.model, reasoningEffort: next.reasoningEffort });
    }, { immediate: true });
  };
  return <section className="dshdg-card">
    <div className="dshdg-row">
      <input type="search" aria-label="搜索执行模型" placeholder="搜索模型或提供方" value={query}
        onInput={event => setQuery(event.currentTarget.value)} />
      <button type="button" disabled={busy} onClick={() => void store.loadNativeProviders()}>{busy ? '刷新中…' : '刷新模型列表'}</button>
    </div>
    {snapshot.nativeProvidersError && <p role="alert">{snapshot.nativeProvidersError}</p>}
    {!busy && !model && value.model && <p className="dshdg-fail" role="alert">
      {legacy && '旧版自建接口已退役，请重新选择 DSH 原生模型。'}当前模型 {value.providerId} / {value.model} 不可用，请在 DSH 中启用或选择其他模型。
    </p>}
    {!busy && !groups.some(p => p.models.length) && <p>请先在 DSH 的模型设置中启用提供方和模型。</p>}
    {model && value.reasoningEffort != null && !efforts.includes(value.reasoningEffort) &&
      <p role="alert">当前模型已不支持原推理强度，请重新选择。</p>}
    <div className="dshdg-grid">
      <Field label="执行模型" htmlFor="dshdg-worker-model" hint="所有宿主的新任务使用此模型。已启动的任务及其续接沿用原选择。">
        <select id="dshdg-worker-model" value={model ? key(provider, model) : ''} disabled={busy}
          onChange={event => {
            const [providerId, id] = JSON.parse(event.target.value);
            const picked = groups.find(p => p.id === providerId)?.models.find(m => m.id === id);
            if (!picked) return;
            const effort = picked.efforts.includes(value.reasoningEffort) ? value.reasoningEffort
              : (picked.defaultEffort ?? picked.efforts[0] ?? null);
            onChange({ providerId, model: id, reasoningEffort: effort });
            setQuery('');
          }}>
          <option value="" disabled>选择执行模型</option>
          {groups.map(p => {
            const rows = p.models.filter(m => m === model || [p.name, p.id, m.name, m.id].join(' ').toLowerCase().includes(filter));
            return rows.length ? <optgroup key={p.id} label={p.name || p.id}>
              {rows.map(m => <option key={m.id} value={key(p, m)}>{p.name || p.id} · {m.id}</option>)}
            </optgroup> : null;
          })}
        </select>
      </Field>
      <Field
        label="推理强度"
        htmlFor={`${idPrefix}-effort`}
        hint={model === null
          ? '选择模型后显示该模型声明的推理强度'
          : (efforts.length === 0 ? '该模型未声明推理强度，只能不指定' : '仅列出该模型声明的能力')}
      >
        <select
          id={`${idPrefix}-effort`}
          value={value.reasoningEffort ?? EFFORT_UNSET}
          disabled={model === null || efforts.length === 0}
          onChange={(event) => {
            onChange({ ...value, reasoningEffort: event.target.value === EFFORT_UNSET ? null : event.target.value });
          }}
        >
          <option value={EFFORT_UNSET}>（不指定）</option>
          {efforts.map((effort) => (
            <option key={effort} value={effort}>{`${EFFORT_LABELS[effort] ?? effort}（${effort}）`}</option>
          ))}
        </select>
      </Field>
    </div>
  </section>;
}

// ---------------------------------------------------------------------------
// Notices
// ---------------------------------------------------------------------------

/** @param {object} props @returns {object|null} the notice strip. */
function Notices({ store, notices }) {
  if (notices.length === 0) return null;
  return (
    <div className="dshdg-notices" role="status" aria-live="polite">
      {notices.map((notice) => (
        <div key={String(notice.id)} className={`dshdg-notice dshdg-notice-${notice.level}`}>
          <span>{notice.text}</span>
          <button type="button" onClick={() => store.dismissNotice(notice.id)} aria-label="关闭提示">关闭</button>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Authorization (rendered above the four areas)
// ---------------------------------------------------------------------------

function IsolationMigrationBanner({ store, snapshot }) {
  const migration = snapshot.settings?.isolationMigration;
  if (!migration || migration.bannerDismissed === true) return null;
  if (migration.outcome !== 'switched-to-isolated' && migration.outcome !== 'kept-shared-restricted') return null;
  const busy = snapshot.loading?.isolationMigration === true;
  const restrictedProjects = Array.isArray(migration.restrictedProjects) ? migration.restrictedProjects : [];
  return (
    <section className="dshdg-card" role="status" aria-live="polite" data-dshdg-isolation-banner="">
      <div className="dshdg-row">
        <strong>工作区模式升级说明</strong>
        <span className="dshdg-spacer" />
        <Badge tone={migration.outcome === 'switched-to-isolated' ? 'on' : 'warn'}>
          {migration.outcome === 'switched-to-isolated' ? '已切为隔离工作区' : '已保留受限权限配置'}
        </Badge>
      </div>
      {migration.outcome === 'switched-to-isolated' ? (
        <>
          <p className="dshdg-hint">
            已切换为隔离工作区（审查后并入）：每个项目第一次派工需要在隔离区建立依赖环境；
            <code>.env.local</code> 这类被忽略的本地文件需要在携带清单里配置。
          </p>
          {restrictedProjects.length > 0 ? (
            <p className="dshdg-hint">
              {`以下已设置工作区写入上限的项目已自动保持原地直改（绝不静默提权）：${restrictedProjects.join('、')}`}
            </p>
          ) : null}
          <div className="dshdg-row">
            <button
              type="button"
              className="dshdg-primary"
              data-dshdg-isolation-keep=""
              disabled={busy}
              onClick={() => { void store.runIsolationMigrationAction('keep'); }}
            >
              保持
            </button>
            <button
              type="button"
              data-dshdg-isolation-revert=""
              disabled={busy}
              onClick={() => { void store.runIsolationMigrationAction('revert-shared'); }}
            >
              改回原地直改
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="dshdg-hint">
            当前保留了受限权限配置（工作区写入）；隔离工作区需启用 DSH 自动审查（审查通过后使用本机完整权限），如需启用请先在下方迁移保护方式后再手动切换。
          </p>
          <div className="dshdg-row">
            <button
              type="button"
              data-dshdg-isolation-keep=""
              disabled={busy}
              onClick={() => { void store.runIsolationMigrationAction('keep'); }}
            >
              知道了
            </button>
          </div>
        </>
      )}
    </section>
  );
}

/** @param {object} props @returns {object} the authorization card. */
function AuthorizationPanel({ store, snapshot }) {
  const enabled = snapshot.status?.delegation?.mode === 'switch'
    ? snapshot.status.delegation.authorized === true
    : snapshot.settings?.delegationEnabled === true;
  const busy = snapshot.loading?.delegationSwitch === true;
  return (
    <section className="dshdg-card" aria-labelledby="dshdg-auth-title">
      <div className="dshdg-row">
        <h3 id="dshdg-auth-title">本机调用授权</h3>
        <span className="dshdg-spacer" />
        <Badge tone={enabled ? 'on' : 'off'}>{enabled ? '已开启' : '已关闭'}</Badge>
      </div>
      <div className="dshdg-row">
        <label className="dshdg-switch" htmlFor="dshdg-delegation-switch">
          <input
            id="dshdg-delegation-switch"
            type="checkbox"
            role="switch"
            checked={enabled}
            disabled={busy || snapshot.status === null}
            onChange={(event) => { void store.setDelegationEnabled(event.target.checked); }}
          />
          允许本机 MCP 调用 DSH 委派
        </label>
        <span className="dshdg-spacer" />
        <span className="dshdg-hint">{busy ? '正在更新…' : (enabled ? '关闭后会拒绝新任务并停止运行中的任务' : '关闭状态会拒绝所有委派请求')}</span>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Execution settings
// ---------------------------------------------------------------------------

/**
 * Read-only view of the configuration a job would actually use.
 * @param {object} props - `label`, `effective`, `note`.
 * @returns {object} a description list.
 */
function EffectiveSummary({ label, effective, note }) {
  const worker = effective?.worker ?? {};
  const iso = effective?.isolation ?? null;
  const carrySummary = iso === null
    ? null
    : (!Array.isArray(iso.carryPaths) || iso.carryPaths.length === 0
      ? '不携带'
      : iso.carryPaths.map((entry) => (typeof entry === 'string' ? entry : entry.path)).join('、'));
  return (
    <div className="dshdg-card">
      <h4>{label}</h4>
      <dl className="dshdg-kv">
        <dt>执行提供方</dt>
        <dd className="dshdg-mono">{worker.providerId ?? worker.providerRoute ?? '（未配置）'}</dd>
        <dt>执行模型</dt>
        <dd className="dshdg-mono">{worker.model ?? '（未配置）'}</dd>
        <dt>执行推理强度</dt>
        <dd className="dshdg-mono">{worker.reasoningEffort ?? '（不指定）'}</dd>
        <dt>执行时长</dt>
        <dd>
          {effective?.worker?.executionTimeoutSeconds === null || effective?.worker?.executionTimeoutSeconds === undefined
            ? '不设上限（只由你主动取消）'
            : `本任务显式上限 ${formatDuration(effective.worker.executionTimeoutSeconds * 1000)}`}
        </dd>
        <dt>最大并发</dt>
        <dd>{worker.maxParallelism ?? '—'}</dd>
        <dt>工作区模式</dt>
        <dd>{ISOLATION_LABELS[worker.isolation] ?? worker.isolation ?? '—'}</dd>
        <dt>Worker 沙箱权限</dt>
        <dd>{WORKER_SANDBOX_LABELS[worker.sandboxMode] ?? '未采集到'}</dd>
        {iso === null ? null : (
          <>
            <dt>环境初始化命令</dt>
            <dd className="dshdg-mono">{iso.setupCommand || '（默认由 Worker 准备）'}</dd>
            <dt>携带文件</dt>
            <dd className="dshdg-mono">{carrySummary}</dd>
          </>
        )}
        <dt>对话</dt>
        <dd>{CONVERSATION_POLICY_LABEL}</dd>
        <dt>静默监控</dt>
        <dd>
          {effective?.monitoring === null || effective?.monitoring === undefined
            ? '未采集到'
            : [
              `自检 ${monitoringText(effective.monitoring.selfCheckSeconds)}`,
              `运行进度检查 ${monitoringText(effective.monitoring.attentionSeconds)}`,
            ].join(' · ')}
        </dd>
      </dl>
      {note === undefined ? null : <p className="dshdg-hint">{note}</p>}
    </div>
  );
}

function projectDisplayName(path) {
  if (typeof path !== 'string') return '';
  const trimmed = path.trim().replace(/[\\/]+$/u, '');
  if (trimmed === '') return '';
  const seg = trimmed.split(/[\\/]/u).pop()?.trim() ?? '';
  return seg || trimmed;
}

function formatCarryListSummary(list) {
  if (!Array.isArray(list) || list.length === 0) return '不携带';
  return list.map((entry) => (typeof entry === 'string' ? entry : entry.path)).join('、');
}

function validateClientCarryRelativePath(rawInput) {
  const trimmed = String(rawInput ?? '').trim();
  if (trimmed === '') return { ok: false, error: '请输入仓库内相对路径。', normalized: '' };
  if (/[\0\r\n]/u.test(trimmed)) return { ok: false, error: '携带路径不能包含控制字符。', normalized: '' };
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/u.test(trimmed)) {
    return { ok: false, error: '携带路径必须是仓库内相对路径，且不能包含 ..', normalized: '' };
  }
  let normalized = trimmed.replaceAll('\\', '/').replace(/\/+$/u, '');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  if (normalized === '' || normalized === '.') {
    return { ok: false, error: '携带路径必须指向仓库内具体文件或目录。', normalized: '' };
  }
  const parts = normalized.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return { ok: false, error: '携带路径必须是仓库内相对路径，且不能包含 ..', normalized: '' };
  }
  if (parts[0].toLowerCase() === '.git') {
    return { ok: false, error: '携带路径不能指向 .git 目录。', normalized: '' };
  }
  return { ok: true, error: '', normalized };
}

function collectProjectCandidates(draft, settings, tasks, selectedProjectPath) {
  const byKey = new Map();
  const draftOverrides = draft?.projectOverrides ?? {};
  const savedOverrides = settings?.projectOverrides ?? {};
  const add = (rawPath, source) => {
    if (typeof rawPath !== 'string') return;
    const trimmed = rawPath.trim();
    if (trimmed === '') return;
    const key = previewProjectKey(trimmed);
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, {
        key,
        path: trimmed,
        name: projectDisplayName(trimmed),
        hasOverride: source === 'draft' || source === 'saved',
      });
    } else if (source === 'draft') {
      existing.path = trimmed;
      existing.hasOverride = true;
    } else if (source === 'saved') {
      existing.hasOverride = true;
    }
  };
  for (const path of Object.keys(draftOverrides)) add(path, 'draft');
  for (const path of Object.keys(savedOverrides)) add(path, 'saved');
  if (typeof selectedProjectPath === 'string' && selectedProjectPath.trim() !== '') {
    add(selectedProjectPath, 'selected');
  }
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (typeof task?.sourcePath === 'string' && task.sourcePath.trim() !== '') {
      add(task.sourcePath, 'task');
    } else if (task?.isolation === 'shared' && typeof task?.workspacePath === 'string' && task.workspacePath.trim() !== '') {
      add(task.workspacePath, 'task');
    }
  }
  const list = [...byKey.values()];
  const nameCounts = new Map();
  for (const item of list) {
    const folded = item.name.toLowerCase();
    nameCounts.set(folded, (nameCounts.get(folded) ?? 0) + 1);
  }
  return list.map((item) => ({
    ...item,
    duplicateName: (nameCounts.get(item.name.toLowerCase()) ?? 0) > 1,
  }));
}

function findOverrideEntry(overrides, targetPath) {
  if (!overrides || typeof overrides !== 'object' || typeof targetPath !== 'string' || targetPath.trim() === '') {
    return { key: null, block: null };
  }
  const wanted = previewProjectKey(targetPath);
  const foundKey = Object.keys(overrides).find((candidate) => previewProjectKey(candidate) === wanted) ?? null;
  return foundKey === null ? { key: null, block: null } : { key: foundKey, block: overrides[foundKey] ?? null };
}

function deriveProjectForm(block) {
  if (!block || typeof block !== 'object') {
    return {
      isolation: '',
      setupCommand: '',
      carryMode: 'inherit',
      carryPaths: [],
    };
  }
  let carryMode = 'inherit';
  let carryPaths = [];
  if (block.carryPaths !== undefined) {
    if (Array.isArray(block.carryPaths) && block.carryPaths.length === 0) {
      carryMode = 'none';
    } else if (Array.isArray(block.carryPaths)) {
      carryMode = 'custom';
      carryPaths = clone(block.carryPaths);
    }
  }
  return {
    isolation: typeof block.isolation === 'string' ? block.isolation : '',
    setupCommand: typeof block.setupCommand === 'string' ? block.setupCommand : '',
    carryMode,
    carryPaths,
  };
}

/**
 * Simplified per-project exception settings: collapsed by default, shares one
 * project selector with effective preview, edits only workspace mode, setup
 * command and carry files, preserves legacy limits, and requires explicit save
 * or restore confirmation.
 * @param {object} props - `store`, `snapshot`, `selectedProjectPath`, `onSelectProject`, `candidates`.
 * @returns {object} the project settings card.
 */
function ProjectSettingsCard({ store, snapshot, selectedProjectPath, onSelectProject, candidates }) {
  const draft = snapshot.draft;
  const overrides = draft?.projectOverrides ?? {};
  const overrideCount = Object.keys(overrides).length;
  const globalIso = isolationOf(draft);
  const globalIsolation = draft?.worker?.isolation ?? 'isolated';
  const globalSandbox = executionOf(snapshot.settings).sandboxMode;

  const [expanded, setExpanded] = useState(false);
  const [formIsolation, setFormIsolation] = useState('');
  const [formSetupCommand, setFormSetupCommand] = useState('');
  const [formCarryMode, setFormCarryMode] = useState('inherit');
  const [formCarryPaths, setFormCarryPaths] = useState([]);
  const [carryInput, setCarryInput] = useState('');
  const [carrySensitiveChecked, setCarrySensitiveChecked] = useState(false);
  const [formError, setFormError] = useState('');
  const [formNotice, setFormNotice] = useState('');
  const [confirmingRestore, setConfirmingRestore] = useState(false);
  const [confirmingMigrate, setConfirmingMigrate] = useState(false);

  const selectedKey = typeof selectedProjectPath === 'string' && selectedProjectPath.trim() !== ''
    ? previewProjectKey(selectedProjectPath)
    : '';
  const activeCandidate = candidates.find((item) => item.key === selectedKey) ?? null;
  const { key: storedKey, block: existingBlock } = findOverrideEntry(overrides, activeCandidate?.path ?? null);
  const hasExistingOverride = storedKey !== null && existingBlock !== null;

  const hydrateFromBlock = useCallback((block) => {
    const next = deriveProjectForm(block);
    setFormIsolation(next.isolation);
    setFormSetupCommand(next.setupCommand);
    setFormCarryMode(next.carryMode);
    setFormCarryPaths(next.carryPaths);
    setCarryInput('');
    setCarrySensitiveChecked(false);
    setFormError('');
    setConfirmingRestore(false);
    setConfirmingMigrate(false);
  }, []);

  const loadedKeyRef = useRef('');
  useEffect(() => {
    if (selectedKey !== loadedKeyRef.current) {
      loadedKeyRef.current = selectedKey;
      hydrateFromBlock(existingBlock);
      setFormNotice('');
    }
  }, [selectedKey, existingBlock, hydrateFromBlock]);

  const selectProject = (nextPath) => {
    const targetPath = typeof nextPath === 'string' && nextPath.trim() !== '' ? nextPath.trim() : null;
    const nextKey = targetPath === null ? '' : previewProjectKey(targetPath);
    loadedKeyRef.current = nextKey;
    const { block } = findOverrideEntry(overrides, targetPath);
    hydrateFromBlock(block);
    setFormNotice('');
    onSelectProject(targetPath);
  };

  const toggleExpanded = () => {
    const nextOpen = !expanded;
    setExpanded(nextOpen);
    if (nextOpen && snapshot.tasksLoaded !== true && snapshot.loading?.tasks !== true) {
      void store.refreshTasks?.();
    }
  };

  const carryCheck = carryInput.trim() === '' ? null : validateClientCarryRelativePath(carryInput);
  const sensitiveCandidate = carryCheck?.ok === true && isSensitivePath(carryCheck.normalized);

  const addProjectCarryPath = () => {
    const checked = validateClientCarryRelativePath(carryInput);
    if (!checked.ok) {
      setFormError(checked.error);
      return;
    }
    if (isSensitivePath(checked.normalized) && !carrySensitiveChecked) {
      setFormError('该路径命中敏感文件规则，请先勾选下方确认项再添加。');
      return;
    }
    setFormError('');
    setFormCarryPaths((prev) => {
      const exists = prev.some((entry) => (typeof entry === 'string' ? entry : entry.path) === checked.normalized);
      if (exists) return prev;
      return [...prev, isSensitivePath(checked.normalized)
        ? { path: checked.normalized, allowSensitive: true }
        : checked.normalized];
    });
    setCarryInput('');
    setCarrySensitiveChecked(false);
  };

  const saveProjectSettings = () => {
    if (activeCandidate === null) return;
    if (formCarryMode === 'custom' && carryInput.trim() !== '') {
      const checked = validateClientCarryRelativePath(carryInput);
      if (!checked.ok) {
        setFormError(checked.error);
        return;
      }
      if (isSensitivePath(checked.normalized) && !carrySensitiveChecked) {
        setFormError('输入栏中还有未确认添加的敏感文件路径，请先确认添加或清空输入栏。');
        return;
      }
      setFormError('输入栏中还有尚未点击「添加携带路径」的内容，请先添加或清空后再保存。');
      return;
    }
    if (formCarryMode === 'custom') {
      for (const entry of formCarryPaths) {
        const rel = typeof entry === 'string' ? entry : entry?.path;
        const checked = validateClientCarryRelativePath(rel);
        if (!checked.ok) {
          setFormError(checked.error);
          return;
        }
        if (isSensitivePath(checked.normalized) && !(typeof entry === 'object' && entry.allowSensitive === true)) {
          setFormError(`敏感路径 ${checked.normalized} 缺少显式确认。`);
          return;
        }
      }
    }
    setFormError('');
    const targetPath = storedKey ?? activeCandidate.path;
    const trimmedSetup = formSetupCommand.trim();
    let savedEmpty = false;
    store.editDraft((current) => {
      const copy = { ...(current.projectOverrides ?? {}) };
      const currentFound = findOverrideEntry(copy, targetPath);
      const writeKey = currentFound.key ?? targetPath;
      const merged = currentFound.block ? clone(currentFound.block) : {};
      if (formIsolation === '') delete merged.isolation;
      else merged.isolation = formIsolation;
      if (trimmedSetup === '') delete merged.setupCommand;
      else merged.setupCommand = trimmedSetup;
      if (formCarryMode === 'inherit') delete merged.carryPaths;
      else if (formCarryMode === 'none') merged.carryPaths = [];
      else merged.carryPaths = clone(formCarryPaths);
      if (Object.keys(merged).length === 0) {
        delete copy[writeKey];
        savedEmpty = true;
      } else {
        copy[writeKey] = merged;
      }
      current.projectOverrides = copy;
    }, { immediate: true });
    setConfirmingRestore(false);
    setFormNotice(savedEmpty ? '已保存：当前项目全部沿用全局设置。' : '已保存项目设置。');
  };

  const confirmRestoreGlobal = () => {
    if (activeCandidate === null || !hasExistingOverride) return;
    const removeKey = storedKey;
    store.editDraft((current) => {
      const copy = { ...(current.projectOverrides ?? {}) };
      const currentFound = findOverrideEntry(copy, removeKey);
      if (currentFound.key !== null) delete copy[currentFound.key];
      current.projectOverrides = copy;
    }, { immediate: true });
    hydrateFromBlock(null);
    setFormNotice('已恢复为全局设置。');
  };

  const effectiveProjectIsolation = formIsolation || globalIsolation;
  const legacyNotices = [];
  if (existingBlock?.sandboxMode === 'workspace-write') {
    legacyNotices.push('执行保护：沿用工作区写入限制（workspace-write）');
  } else if (existingBlock?.sandboxMode === 'danger-full-access') {
    legacyNotices.push('执行保护：已单独设为 DSH 自动审查');
  }
  if (existingBlock?.worker?.maxParallelism != null) {
    legacyNotices.push(`历史最大并发限制：${existingBlock.worker.maxParallelism}`);
  }
  if (existingBlock?.maxSlotsPerRepo != null) {
    legacyNotices.push(`历史单项目最多并行任务数：${existingBlock.maxSlotsPerRepo}`);
  }

  const restoreChanges = [];
  if (hasExistingOverride && existingBlock) {
    if (existingBlock.isolation !== undefined) {
      restoreChanges.push({
        label: '工作区模式',
        detail: `${ISOLATION_LABELS[existingBlock.isolation] ?? existingBlock.isolation} → 沿用全局（${ISOLATION_LABELS[globalIsolation] ?? globalIsolation}）`,
        warn: false,
      });
    }
    if (existingBlock.sandboxMode !== undefined) {
      const liftingRestriction = existingBlock.sandboxMode === 'workspace-write' && globalSandbox !== 'workspace-write';
      restoreChanges.push({
        label: '执行保护权限',
        detail: liftingRestriction
          ? `将解除工作区写入限制（workspace-write），改为沿用全局（${WORKER_SANDBOX_LABELS[globalSandbox] ?? globalSandbox}）`
          : `${WORKER_SANDBOX_LABELS[existingBlock.sandboxMode] ?? existingBlock.sandboxMode} → 沿用全局（${WORKER_SANDBOX_LABELS[globalSandbox] ?? globalSandbox}）`,
        warn: liftingRestriction,
      });
    }
    if (existingBlock.setupCommand !== undefined) {
      restoreChanges.push({
        label: '环境初始化命令',
        detail: `${existingBlock.setupCommand} → 沿用全局（${globalIso.setupCommand || '留空由 Worker 自建'}）`,
        warn: false,
      });
    }
    if (existingBlock.carryPaths !== undefined) {
      const globalHasCarry = Array.isArray(globalIso.carryPaths) && globalIso.carryPaths.length > 0;
      restoreChanges.push({
        label: '携带文件',
        detail: globalHasCarry
          ? `${formatCarryListSummary(existingBlock.carryPaths)} → 重新继承全局携带清单（${formatCarryListSummary(globalIso.carryPaths)}）`
          : `${formatCarryListSummary(existingBlock.carryPaths)} → 沿用全局（不携带）`,
        warn: globalHasCarry,
      });
    }
    if (existingBlock.worker?.maxParallelism != null) {
      restoreChanges.push({
        label: '最大并发',
        detail: `${existingBlock.worker.maxParallelism} → 沿用全局（${draft?.worker?.maxParallelism ?? '—'}）`,
        warn: true,
      });
    }
    if (existingBlock.maxSlotsPerRepo != null) {
      restoreChanges.push({
        label: '单个项目最多并行任务数',
        detail: `${existingBlock.maxSlotsPerRepo} → 沿用全局（${globalIso.maxSlotsPerRepo ?? '—'}）`,
        warn: true,
      });
    }
  }

  return (
    <div className="dshdg-card" data-dshdg-project-settings="">
      <div className="dshdg-row">
        <button
          type="button"
          data-dshdg-project-settings-toggle=""
          aria-expanded={expanded}
          onClick={toggleExpanded}
        >
          {expanded ? '▾ 项目设置（高级）' : '▸ 项目设置（高级）'}
        </button>
        <span className="dshdg-spacer" />
        {overrideCount > 0 ? (
          <span className="dshdg-hint" data-dshdg-project-override-count="">
            {`${overrideCount} 个项目单独设置`}
          </span>
        ) : null}
      </div>

      {expanded ? (
        <div className="dshdg-list" data-dshdg-project-settings-body="">
          <p className="dshdg-hint">
            只为有特殊要求的仓库单独设置工作区模式、环境初始化命令或携带文件；模型与推理强度统一在上方全局设置中管理。切换项目仅用于浏览，点击「保存项目设置」才会写入。
          </p>

          {candidates.length === 0 ? (
            <p className="dshdg-faint" data-dshdg-project-empty="">
              首次派工后可在这里单独设置项目
            </p>
          ) : (
            <>
              <Field label="项目" htmlFor="dshdg-project-select">
                <select
                  id="dshdg-project-select"
                  value={activeCandidate?.key ?? ''}
                  onChange={(event) => {
                    const nextKey = event.target.value;
                    const found = candidates.find((item) => item.key === nextKey) ?? null;
                    selectProject(found?.path ?? null);
                  }}
                >
                  <option value="">全局设置（不单独选项目）</option>
                  {candidates.map((item) => (
                    <option key={item.key} value={item.key}>
                      {`${item.duplicateName ? `${item.name} — ${item.path}` : item.name}${item.hasOverride ? '（已单独设置）' : ''}`}
                    </option>
                  ))}
                </select>
              </Field>

              {activeCandidate === null ? (
                <p className="dshdg-hint">选择一个项目以查看或修改该项目的单独设置；未选择时上方预览显示全局设置。</p>
              ) : (
                <div className="dshdg-item" data-dshdg-project-editor={activeCandidate.path}>
                  <div className="dshdg-item-head">
                    <strong>{activeCandidate.name}</strong>
                    <span className="dshdg-mono dshdg-hint">{activeCandidate.path}</span>
                    <span className="dshdg-spacer" />
                    <Badge tone={hasExistingOverride ? 'on' : 'off'}>
                      {hasExistingOverride ? '有单独设置' : '沿用全局设置'}
                    </Badge>
                  </div>

                  {legacyNotices.length > 0 ? (
                    <div className="dshdg-warn" data-dshdg-project-legacy-limits="">
                      <p>
                        {`该项目保留的历史限制：${legacyNotices.join('；')}。保存工作区模式、初始化命令或携带文件时会自动保留这些限制。`}
                      </p>
                      {existingBlock?.sandboxMode === 'workspace-write' ? (
                        confirmingMigrate ? (
                          <div data-dshdg-project-migrate-confirm={storedKey}>
                            <p>
                              {`确认解除该项目（${activeCandidate.path}）的工作区写入限制？迁移后将由 DSH 自动审查工具调用；审查通过后可使用本机完整权限，隔离工作区用于隔离代码变更。`}
                            </p>
                            <div className="dshdg-row">
                              <button
                                type="button"
                                className="dshdg-danger"
                                onClick={() => {
                                  store.editDraft((current) => {
                                    const copy = { ...(current.projectOverrides ?? {}) };
                                    const currentFound = findOverrideEntry(copy, storedKey);
                                    const writeKey = currentFound.key ?? storedKey;
                                    copy[writeKey] = { ...(currentFound.block ?? {}), sandboxMode: 'danger-full-access' };
                                    current.projectOverrides = copy;
                                  }, { immediate: true });
                                  setConfirmingMigrate(false);
                                  setFormNotice('已迁移该项目至 DSH 自动审查。');
                                }}
                              >
                                确认迁移该项目
                              </button>
                              <button type="button" onClick={() => setConfirmingMigrate(false)}>
                                取消迁移
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button type="button" onClick={() => setConfirmingMigrate(true)}>
                            迁移至 DSH 自动审查
                          </button>
                        )
                      ) : null}
                    </div>
                  ) : null}

                  <Field
                    label="工作区模式"
                    htmlFor="dshdg-project-isolation"
                    hint={existingBlock?.isolation !== undefined
                      ? `来自本项目设置（全局默认：${ISOLATION_LABELS[globalIsolation] ?? globalIsolation}）`
                      : `沿用全局默认（${ISOLATION_LABELS[globalIsolation] ?? globalIsolation}）`}
                  >
                    <select
                      id="dshdg-project-isolation"
                      value={formIsolation}
                      onChange={(event) => {
                        setFormIsolation(event.target.value);
                        setFormNotice('');
                      }}
                    >
                      <option value="">继承全局</option>
                      <option value="isolated">隔离后并入</option>
                      <option value="shared">原地直改</option>
                    </select>
                  </Field>

                  {effectiveProjectIsolation === 'shared' ? (
                    <p className="dshdg-hint" data-dshdg-project-shared-note="">
                      原地直改模式下，隔离环境初始化命令和携带文件不生效；切换工作区模式不会清空原有值。
                    </p>
                  ) : null}

                  <Field
                    label="环境初始化命令"
                    htmlFor="dshdg-project-setup-command"
                    hint={existingBlock?.setupCommand !== undefined
                      ? '来自本项目设置；留空并保存将恢复继承全局。'
                      : `沿用全局（${globalIso.setupCommand || '留空由 Worker 自动准备'}）`}
                  >
                    <input
                      id="dshdg-project-setup-command"
                      type="text"
                      value={formSetupCommand}
                      placeholder={globalIso.setupCommand ? `继承全局（${globalIso.setupCommand}）` : '留空继承全局，例如 npm ci'}
                      onChange={(event) => {
                        setFormSetupCommand(event.target.value);
                        setFormNotice('');
                      }}
                    />
                  </Field>

                  <Field
                    label="携带文件"
                    htmlFor="dshdg-project-carry-mode"
                    hint={existingBlock?.carryPaths !== undefined
                      ? '来自本项目设置。'
                      : `沿用全局（${formatCarryListSummary(globalIso.carryPaths)}）`}
                  >
                    <select
                      id="dshdg-project-carry-mode"
                      value={formCarryMode}
                      onChange={(event) => {
                        setFormCarryMode(event.target.value);
                        setFormError('');
                        setFormNotice('');
                      }}
                    >
                      <option value="inherit">继承全局</option>
                      <option value="none">不携带</option>
                      <option value="custom">自定义</option>
                    </select>
                  </Field>

                  {formCarryMode === 'inherit' ? (
                    <p className="dshdg-hint">
                      {`当前继承全局携带文件：${formatCarryListSummary(globalIso.carryPaths)}。`}
                    </p>
                  ) : null}
                  {formCarryMode === 'none' ? (
                    <p className="dshdg-hint">
                      {globalIso.carryPaths.length > 0
                        ? '该项目将不携带任何额外文件，覆盖全局携带清单。'
                        : '该项目不携带额外文件。'}
                    </p>
                  ) : null}
                  {formCarryMode === 'custom' ? (
                    <div className="dshdg-list" data-dshdg-project-carry-custom="">
                      <div className="dshdg-row">
                        <input
                          id="dshdg-project-carry-input"
                          type="text"
                          value={carryInput}
                          placeholder="仓库相对路径，例如 .env.local 或 fixtures/local.bin"
                          onChange={(event) => {
                            setCarryInput(event.target.value);
                            setCarrySensitiveChecked(false);
                            setFormError('');
                          }}
                        />
                        <button
                          type="button"
                          data-dshdg-project-carry-add=""
                          disabled={carryInput.trim() === ''}
                          onClick={addProjectCarryPath}
                        >
                          添加携带路径
                        </button>
                      </div>
                      {sensitiveCandidate ? (
                        <label className="dshdg-row" htmlFor="dshdg-project-carry-sensitive-confirm">
                          <input
                            id="dshdg-project-carry-sensitive-confirm"
                            type="checkbox"
                            checked={carrySensitiveChecked}
                            onChange={(event) => {
                              setCarrySensitiveChecked(event.target.checked);
                              setFormError('');
                            }}
                          />
                          <span className="dshdg-warn">我明确确认将该敏感文件携入该项目的隔离工作区（不会进入审查快照或写回源仓）</span>
                        </label>
                      ) : null}
                      {formCarryPaths.length === 0 ? (
                        <p className="dshdg-faint">尚未添加自定义携带路径；直接保存将等效为不携带。</p>
                      ) : (
                        <ul className="dshdg-list" data-dshdg-project-carry-list="">
                          {formCarryPaths.map((entry) => {
                            const relPath = typeof entry === 'string' ? entry : entry.path;
                            const isSens = typeof entry === 'object' && entry.allowSensitive === true;
                            return (
                              <li className="dshdg-item-head" key={relPath}>
                                <span className="dshdg-mono">{relPath}</span>
                                {isSens ? <Badge tone="warn">已显式确认敏感文件</Badge> : null}
                                <span className="dshdg-spacer" />
                                <button
                                  type="button"
                                  className="dshdg-danger"
                                  onClick={() => {
                                    setFormCarryPaths((prev) => prev.filter((item) => (typeof item === 'string' ? item : item.path) !== relPath));
                                    setFormNotice('');
                                  }}
                                >
                                  移除
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  ) : null}

                  {formError === '' ? null : <p className="dshdg-fail" role="alert">{formError}</p>}
                  {formNotice === '' ? null : <p className="dshdg-hint" role="status">{formNotice}</p>}

                  <div className="dshdg-row">
                    <button
                      type="button"
                      className="dshdg-primary"
                      data-dshdg-project-save=""
                      onClick={saveProjectSettings}
                    >
                      保存项目设置
                    </button>
                    <button
                      type="button"
                      className="dshdg-danger"
                      data-dshdg-project-restore=""
                      disabled={!hasExistingOverride}
                      onClick={() => {
                        setConfirmingRestore(true);
                        setFormNotice('');
                      }}
                    >
                      恢复全局设置
                    </button>
                  </div>

                  {confirmingRestore && hasExistingOverride ? (
                    <div className="dshdg-warn" data-dshdg-project-restore-confirm="">
                      <p>
                        <strong>{`确认将项目「${activeCandidate.name}」（${activeCandidate.path}）恢复为全局设置？`}</strong>
                      </p>
                      {restoreChanges.length === 0 ? (
                        <p className="dshdg-hint">将清除该项目的空配置项，后续全部沿用全局设置。</p>
                      ) : (
                        <ul>
                          {restoreChanges.map((change) => (
                            <li key={change.label} className={change.warn ? 'dshdg-fail' : undefined}>
                              {`${change.label}：${change.detail}`}
                            </li>
                          ))}
                        </ul>
                      )}
                      <p className="dshdg-hint">仅清除该项目的单独设置，不会删除项目文件、工作区或历史任务。</p>
                      <div className="dshdg-row">
                        <button
                          type="button"
                          className="dshdg-danger"
                          data-dshdg-project-restore-submit=""
                          onClick={confirmRestoreGlobal}
                        >
                          确认恢复全局设置
                        </button>
                        <button
                          type="button"
                          data-dshdg-project-restore-cancel=""
                          onClick={() => setConfirmingRestore(false)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              )}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Monitoring controls: the start-elapsed local self-check, the commander delivery
 * progress check, and the repeated-failure reminder.
 *
 * `selfCheckSeconds` runs one read-only local inspection after execution starts
 * (default 10 minutes; active work does not postpone it). `attentionSeconds` reports a
 * run progress check to the commander when nothing new has been returned for that span
 * (default 40 minutes; internal activity, heartbeats, and self-checks do not reset it).
 * Neither reminder is a total-runtime cap and neither can cancel, restart, or resubmit
 * a task.
 *
 * What this card deliberately does NOT do: it does not submit work, does not read a
 * task, does not call a model, and does not create a monitoring process of its own. It
 * edits numbers that ride the ordinary settings draft, and everything it says about the
 * behaviour is a statement about the engine, not a control here. Neither reminder can
 * cancel, restart or resubmit a task.
 *
 * Units: the operator thinks in minutes, the document stores whole seconds. Each
 * duration field converts on the way in and out (`minutesToSeconds` / `secondsToMinutes`),
 * so a stored value of 600 s shows as 10 and a value of 90 s shows as 1.5 rather than
 * being rounded into a different setting. `0` is a real, expressible decision — "this
 * reminder is off" — and is both displayed and written as `0`.
 * @param {object} props - `store`, `snapshot`.
 * @returns {object} the monitoring card.
 */
function MonitoringCard({ store, snapshot }) {
  const draft = snapshot.draft;
  // The RAW block is what the inputs display and what the save validates. Binding the
  // inputs to the display-normalized block instead would make a cleared field
  // immediately re-render as the documented default, hiding the edit.
  const raw = monitoringDraftOf(draft);
  const saved = monitoringOf(snapshot.settings);
  const problems = precheckMonitoring(raw);
  const dirty = raw.selfCheckSeconds !== saved.selfCheckSeconds
    || raw.attentionSeconds !== saved.attentionSeconds
    || raw.repeatFailureThreshold !== saved.repeatFailureThreshold;

  /**
   * Write one field, converting minutes back to the stored unit. The block is spread
   * from the RAW draft, not from `monitoringOf`: normalizing here would rewrite the
   * operator's other half-typed fields (for example a cleared count) back to their
   * defaults on every keystroke.
   * @param {'selfCheckSeconds' | 'attentionSeconds'} field - target field.
   * @param {unknown} rawMinutes - operator input, in minutes.
   * @returns {void}
   */
  const edit = (field, rawMinutes) => {
    store.editDraft((current) => {
      current.monitoring = { ...monitoringDraftOf(current), [field]: minutesToSeconds(rawMinutes) };
    });
  };

  /**
   * Write the repeated-failure count. A blank field becomes `''`, which the precheck
   * reports rather than turning into an accidental default.
   * @param {unknown} value - operator input, a count.
   * @returns {void}
   */
  const editFailureCount = (value) => {
    store.editDraft((current) => {
      current.monitoring = {
        ...monitoringDraftOf(current),
        repeatFailureThreshold: value === '' ? '' : Number(value),
      };
    });
  };

  /**
   * One duration control, in minutes, with `0` meaning "off".
   *
   * Extracted so the two durations cannot drift apart in units, bounds or wording.
   * @param {object} props - `id`, `label`, `field`, `value`, `min`, `max`, `hint`.
   * @returns {object} the field.
   */
  const DurationField = ({ id, label, field, value, min, max, hint }) => {
    const minutes = Number.isFinite(secondsToMinutes(value)) ? secondsToMinutes(value) : '';
    return (
      <Field
        label={label}
        htmlFor={id}
        hint={`${min / 60}–${max / 60} 分钟，填 0 表示关闭；存成整秒（当前 ${value === '' ? '未填' : (Number(value) === 0 ? '已关闭' : `${value} 秒`) }）${hint === undefined ? '' : `；${hint}`}`}
      >
        <input
          id={id}
          type="number"
          inputMode="decimal"
          min={0}
          max={max / 60}
          step={0.5}
          value={String(minutes)}
          onChange={(event) => {
            const next = event.target.value;
            // A blank field stays blank (the precheck reports it) instead of becoming
            // the default or an accidental zero.
            edit(field, next === '' ? '' : next);
          }}
        />
      </Field>
    );
  };

  return (
    <div className="dshdg-card" data-dshdg-monitoring="">
      <h4>进度与静默监控</h4>
      <p className="dshdg-hint">
        这两个时长量的是<strong>两件不同的事</strong>。
        <strong>程序自检</strong>从 DSH <strong>真正开始执行</strong>算起：排队、创建会话、请求受理都不算；
        模型和工具再活跃也不会推迟它，整个运行只自检一次。
        <strong>运行进度检查</strong>从<strong>最近一次真正回传给派工方的新成果</strong>算起（第一段基准是运行开始），
        不是"没有进展"，也不是运行总时长：DSH 内部的模型输出、思考步骤、工具调用与结果，心跳、空轮询、页面刷新、
        等待问题答复、重复失败提醒、检查本身，以及本机自检的结论，<strong>都不算新成果</strong>。
        当前等待通道只在任务结束时交付成果，所以运行一开始就长时间没有新交付的任务，会在到达你设定的「运行进度检查」间隔时被提醒一次。
        <strong>这些检查完全在本机进行，不会调用任何大模型，也不消耗 token；提醒只是提示，绝不取消、重启或重新提交任务。</strong>
        任一间隔填 <strong>0</strong> 即关闭对应提醒，两项可以分别关闭。
      </p>
      <div className="dshdg-grid">
        <DurationField
          id="dshdg-monitoring-selfcheck"
          label="程序自检间隔（分钟）"
          field="selfCheckSeconds"
          value={raw.selfCheckSeconds}
          min={LIMITS.selfCheckSecondsMin}
          max={LIMITS.selfCheckSecondsMax}
          hint="DSH 开始执行后满这么久，本机只读检查一次，不需要你在看页面"
        />
        <DurationField
          id="dshdg-monitoring-attention"
          label="运行进度检查（分钟）"
          field="attentionSeconds"
          value={raw.attentionSeconds}
          min={LIMITS.attentionSecondsMin}
          max={LIMITS.attentionSecondsMax}
          hint="从最近一次真实回传的新成果起算；两项都开启时必须大于自检间隔"
        />
        <Field
          label="重复失败提醒（次）"
          htmlFor="dshdg-monitoring-repeat"
          hint={`同一工具、同一操作、同一失败连续这么多次时提醒一次；${LIMITS.repeatFailureThresholdMin} 表示关闭（当前 ${raw.repeatFailureThreshold === '' ? '未填' : `${raw.repeatFailureThreshold} 次`}）`}
        >
          <input
            id="dshdg-monitoring-repeat"
            type="number"
            inputMode="numeric"
            min={LIMITS.repeatFailureThresholdMin}
            max={LIMITS.repeatFailureThresholdMax}
            step={1}
            value={String(raw.repeatFailureThreshold)}
            onChange={(event) => { editFailureCount(event.target.value); }}
          />
        </Field>
      </div>
      {problems.length === 0 ? null : <p className="dshdg-fail">{problems.join('；')}</p>}
      <ul className="dshdg-hint">
        <li>「没有新成果回传」本身不等于失败：插件不会因为安静、也不会因为单个工具跑得久就判定任务失败。</li>
        <li>只有<strong>连续</strong>没有新成果回传、并且超过「运行进度检查」之后，才会把这件事报告给派工方核对一次目标；同一段间隔最多报告一次，真实回传新成果后会重新计时。</li>
        <li>提醒不依赖任务总运行时长：跑上几小时但一直在回传新成果，就不会有提醒；也没有「总执行超时」这种按总时长中止的设置。</li>
        <li>重复失败提醒与上面两个间隔<strong>互相独立</strong>：它数的是同一操作连续失败了几次，而不是多久没有回传，所以正在忙碌地反复失败也会被提醒。它只提醒一次，不会自动取消任务或更换模型。</li>
        <li>修改只影响<strong>之后新提交</strong>的任务；已经运行的任务保留它开始时的那份间隔快照。</li>
        <li>程序自检只读取本机已有的事实（任务是否还在、当前阶段、有没有待决定的调用、正在跑哪个工具，以及"未回传多久"和"DSH 正在做什么"），不读取代码差异，也不会读取你的文件内容；即使没有人正在等待，任务详情也能看到它已做的自检。读到自检结论只是读诊断，不会重置运行进度检查的计时。</li>
      </ul>
      <div className="dshdg-row" data-dshdg-monitoring-status="">
        <span className="dshdg-hint" role="status" aria-live="polite">
          {dirty
            ? '与已保存的值不同，正在自动保存（与整份设置走同一个串行保存队列）。'
            : `已保存：自检 ${saved.selfCheckSeconds} 秒，运行进度检查 ${saved.attentionSeconds} 秒。`}
        </span>
      </div>
      <p className="dshdg-hint">
        这几项也是整份设置文档的一部分，随其它设置一起自动保存；没有单独的保存按钮。
      </p>
    </div>
  );
}

/**
 * The operator's control over the Agent Teams default for NEW tasks.
 *
 * This is NOT DSH's global switch and it does not pretend to be: it decides only what a
 * NEW delegated task does when its dispatcher stated no per-task choice. Three facts the
 * card states, because each one is a place an operator could otherwise be surprised:
 *
 *  1. a per-task choice from the dispatcher always wins over this default;
 *  2. a follow-up (`continueFromTaskId`) keeps the mode of the task it continues, so this
 *     default never flips a chain mid-way;
 *  3. it changes only later submissions — a task that already started keeps the decision
 *     it froze at admission.
 *
 * A choice that CANNOT be applied (an older DSH without the service) is refused before
 * the worker is prompted, and the task detail says why; the card says so instead of
 * implying that "on" always means "on".
 * @param {object} props - `store`, `snapshot`.
 * @returns {object} the agent-teams card.
 */
function AgentTeamsCard({ store, snapshot }) {
  const draft = snapshot.draft;
  const raw = executionOf(draft).agentTeamsDefault;
  const saved = executionOf(snapshot.settings).agentTeamsDefault;
  const dirty = raw !== saved;
  const enabled = raw === true;
  /**
   * Write the switch as a discrete decision.
   *
   * A checkbox is one decision, not typing, so the draft edit is saved immediately
   * instead of waiting out the text debounce. The shared save queue keeps it serialized
   * with any other pending edit.
   * @param {boolean} next - the new default.
   * @returns {void}
   */
  const edit = (next) => {
    store.editDraft((current) => {
      current.execution = { ...executionOf(current), agentTeamsDefault: next };
    }, { immediate: true });
  };
  return (
    <div className="dshdg-card" data-dshdg-agent-teams="">
      <h4>智能体协作（Agent Teams）</h4>
      <p className="dshdg-hint">
        这一项只决定<strong>新派工在看不出单次选择时</strong>用哪种协作方式，不是 DSH 的全局开关：
        插件只写这条任务自己的会话，不会打开 DSH 的全局「默认开启」，也不会影响你在 DSH 里手动改过设置的会话。
      </p>
      <label className="dshdg-row" htmlFor="dshdg-agent-teams-default">
        <input
          id="dshdg-agent-teams-default"
          type="checkbox"
          checked={enabled}
          onChange={(event) => { edit(event.target.checked); }}
        />
        <span>新任务默认开启智能体协作</span>
      </label>
      <p className="dshdg-hint">
        当前已保存：<strong>{saved ? '新任务默认开启' : '新任务默认关闭'}</strong>。
        升级安装和首次安装都是<strong>关闭</strong>，插件不会替你打开。
      </p>
      <ul className="dshdg-hint">
        <li>派工方在单次派工里明确开/关时，<strong>以单次选择为准</strong>，这里的默认不生效。</li>
        <li>只影响<strong>之后新提交</strong>的任务；已经开始的任务保留它开始时冻结的选择，改这里不会改动它。</li>
        <li>
          续接已有任务（<code>continueFromTaskId</code>）且没有新的单次选择时：
          原任务记录过协作选择就<strong>沿用那条记录</strong>；
          原任务没有记录过（旧记录），插件<strong>不套用这里的默认、也不写入任何协作值</strong>，
          那条原生会话当前的选择保持不变。
        </li>
        <li>
          当前 DSH 没有智能体协作能力时，<strong>明确的开/关都会在发送提示词之前被拒绝并写明原因</strong>，
          不会悄悄按会话原有模式跑起来。只有「默认隐式关闭」这一种情况会继续执行，
          并如实报告<strong>未应用</strong>（不是「已关闭」），这样旧版本的普通派工仍然可用。
        </li>
        <li>一个外层任务始终只占<strong>一个会话和一个并发名额</strong>：子智能体由 DSH 大会话内部管理，不会额外占用本插件的名额。</li>
        <li>取消任务照常可用：随时可以取消运行中的任务，协作选择不影响取消。</li>
      </ul>
      <div className="dshdg-row" data-dshdg-agent-teams-status="">
        <span className="dshdg-hint" role="status" aria-live="polite">
          {dirty
            ? '与已保存的值不同，正在自动保存（与整份设置走同一个串行保存队列）。'
            : `已保存：新任务默认${saved ? '开启' : '关闭'}智能体协作。`}
        </span>
      </div>
    </div>
  );
}

function IsolationSettingsCard({ store, snapshot }) {
  const draft = snapshot.draft;
  const iso = isolationOf(draft);
  const [carryInput, setCarryInput] = useState('');
  const [carrySensitiveChecked, setCarrySensitiveChecked] = useState(false);
  const [carryError, setCarryError] = useState('');
  const trimmedCarry = carryInput.trim().replaceAll('\\', '/').replace(/^\.\//u, '');
  const sensitiveCandidate = trimmedCarry !== '' && isSensitivePath(trimmedCarry);

  const editIso = (mutate, options) => {
    store.editDraft((current) => {
      const next = isolationOf(current);
      mutate(next);
      current.isolation = next;
    }, options);
  };

  const addCarryPath = () => {
    if (trimmedCarry === '') return;
    if (trimmedCarry.startsWith('/') || /^[A-Za-z]:/u.test(trimmedCarry) || trimmedCarry.split('/').includes('..')) {
      setCarryError('携带路径必须是仓库内相对路径，且不能包含 ..');
      return;
    }
    if (sensitiveCandidate && !carrySensitiveChecked) {
      setCarryError('该路径命中敏感文件规则，请先勾选下方确认项再添加。');
      return;
    }
    setCarryError('');
    editIso((next) => {
      const existing = next.carryPaths.some((entry) => (typeof entry === 'string' ? entry : entry.path) === trimmedCarry);
      if (!existing) {
        next.carryPaths.push(sensitiveCandidate ? { path: trimmedCarry, allowSensitive: true } : trimmedCarry);
      }
    }, { immediate: true });
    setCarryInput('');
    setCarrySensitiveChecked(false);
  };

  return (
    <div className="dshdg-card" data-dshdg-isolation-settings="">
      <h4>隔离工作区参数</h4>
      <p className="dshdg-hint">
        隔离模式下，派工会在独立执行环境中运行并保存不可变审查快照；审查通过后再通过三方合并写回源仓工作树，不触碰源仓 Git 索引。
      </p>
      <div className="dshdg-grid">
        <Field
          label="隔离工作区根目录（可选）"
          htmlFor="dshdg-isolation-slot-root"
          hint="留空使用默认位置（Windows 为源仓所在盘 \\.dsh-taskbridge\\slots，macOS/Linux 为 ~/.dsh/data/dsh-delegate/slots）；必须与源仓互不包含。"
        >
          <input
            id="dshdg-isolation-slot-root"
            type="text"
            value={iso.slotRoot ?? ''}
            placeholder="留空使用默认目录"
            onChange={(event) => {
              const raw = event.target.value.trim();
              editIso((next) => { next.slotRoot = raw === '' ? null : raw; });
            }}
          />
        </Field>
        <IntegerField
          id="dshdg-isolation-max-slots"
          label="单个项目最多并行任务数"
          value={iso.maxSlotsPerRepo}
          min={1}
          max={4}
          hint="1–4；单个项目同时运行的任务数取全局最大并发与此项中的较小值。"
          onChange={(value) => {
            editIso((next) => { next.maxSlotsPerRepo = value; });
          }}
        />
        <Field
          label="环境初始化命令（可选）"
          htmlFor="dshdg-isolation-setup-command"
          hint="执行环境首次创建、重建或依赖锁文件变化时在隔离工作区内执行；留空则由 Worker 自动准备环境。"
        >
          <input
            id="dshdg-isolation-setup-command"
            type="text"
            value={iso.setupCommand ?? ''}
            placeholder="留空由 Worker 自建环境，例如 npm ci"
            onChange={(event) => {
              const raw = event.target.value;
              editIso((next) => { next.setupCommand = raw.trim() === '' ? null : raw; });
            }}
          />
        </Field>
        <IntegerField
          id="dshdg-isolation-max-file-mib"
          label="单未跟踪文件快照上限（MiB）"
          value={iso.maxUntrackedFileBytes === '' ? '' : Math.round(iso.maxUntrackedFileBytes / (1024 * 1024))}
          min={1}
          max={1024}
          hint="默认 20 MiB；超出上限的未跟踪文件会被跳过并记录在任务详情。"
          onChange={(value) => {
            editIso((next) => {
              next.maxUntrackedFileBytes = value === ''
                ? ''
                : (Number.isFinite(Number(value)) ? Math.round(Number(value) * 1024 * 1024) : value);
            });
          }}
        />
        <IntegerField
          id="dshdg-isolation-max-total-mib"
          label="累计未跟踪文件快照上限（MiB）"
          value={iso.maxUntrackedTotalBytes === '' ? '' : Math.round(iso.maxUntrackedTotalBytes / (1024 * 1024))}
          min={1}
          max={2048}
          hint="默认 200 MiB。"
          onChange={(value) => {
            editIso((next) => {
              next.maxUntrackedTotalBytes = value === ''
                ? ''
                : (Number.isFinite(Number(value)) ? Math.round(Number(value) * 1024 * 1024) : value);
            });
          }}
        />
      </div>
      <label className="dshdg-row" htmlFor="dshdg-isolation-reverify-drift">
        <input
          id="dshdg-isolation-reverify-drift"
          type="checkbox"
          checked={iso.reverifyOnSourceDrift === true}
          onChange={(event) => {
            editIso((next) => { next.reverifyOnSourceDrift = event.target.checked; }, { immediate: true });
          }}
        />
        <span>源仓发生漂移后，先在隔离区复验合并结果再写回源仓</span>
      </label>
      <p className="dshdg-hint">
        默认关闭。开启后，若审查期间源仓被修改且任务有登记验收命令，签收前会在执行环境检出合并结果重跑验收命令，通过后才写回。
      </p>

      <h4>携带文件（carryPaths）</h4>
      <p className="dshdg-hint">
        用于运行时必需、但不进入审查快照和 diff 的本地文件（如 <code>.env.local</code> 或大体积测试数据），绝不会覆盖源仓文件。
      </p>
      <div className="dshdg-row">
        <input
          id="dshdg-isolation-carry-input"
          type="text"
          value={carryInput}
          placeholder="仓库相对路径，例如 .env.local 或 fixtures/local.bin"
          onChange={(event) => {
            setCarryInput(event.target.value);
            setCarrySensitiveChecked(false);
            setCarryError('');
          }}
        />
        <button type="button" onClick={addCarryPath} disabled={trimmedCarry === ''}>
          添加携带路径
        </button>
      </div>
      {sensitiveCandidate ? (
        <label className="dshdg-row" htmlFor="dshdg-isolation-carry-sensitive-confirm">
          <input
            id="dshdg-isolation-carry-sensitive-confirm"
            type="checkbox"
            checked={carrySensitiveChecked}
            onChange={(event) => {
              setCarrySensitiveChecked(event.target.checked);
              setCarryError('');
            }}
          />
          <span className="dshdg-warn">我明确确认将该敏感文件携入隔离区（不会进入快照或审查 diff，也不会写回源仓）</span>
        </label>
      ) : null}
      {carryError ? <p className="dshdg-fail">{carryError}</p> : null}
      {iso.carryPaths.length === 0 ? <p className="dshdg-faint">未配置携带文件。</p> : (
        <ul className="dshdg-list">
          {iso.carryPaths.map((entry) => {
            const relPath = typeof entry === 'string' ? entry : entry.path;
            const isSens = typeof entry === 'object' && entry.allowSensitive === true;
            return (
              <li className="dshdg-item-head" key={relPath}>
                <span className="dshdg-mono">{relPath}</span>
                {isSens ? <Badge tone="warn">已显式确认敏感文件</Badge> : null}
                <span className="dshdg-spacer" />
                <button
                  type="button"
                  className="dshdg-danger"
                  onClick={() => {
                    editIso((next) => {
                      next.carryPaths = next.carryPaths.filter((item) => (typeof item === 'string' ? item : item.path) !== relPath);
                    }, { immediate: true });
                  }}
                >
                  移除
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** @param {object} props @returns {object} the execution settings panel. */
function ExecutionPanel({ store, snapshot }) {
  const [confirmingGlobalMigrate, setConfirmingGlobalMigrate] = useState(false);
  const [selectedProjectPath, setSelectedProjectPath] = useState(snapshot.catalogProjectPath ?? null);
  const draft = snapshot.draft;
  const worker = draft?.worker ?? {};
  // There is no conversation-mode control any more: the policy is per submission
  // (new by default, continue only the task named by `continueFromTaskId`), so the
  // panel states it instead of offering a setting that no longer exists.
  const projectPath = selectedProjectPath ?? snapshot.catalogProjectPath ?? null;
  const projectCandidates = useMemo(
    () => collectProjectCandidates(draft, snapshot.settings, snapshot.tasks, projectPath),
    [draft, snapshot.settings, snapshot.tasks, projectPath],
  );
  const handleSelectProject = useCallback((nextPath) => {
    setSelectedProjectPath(nextPath);
    void store.loadCatalog(nextPath || null);
  }, [store]);
  const preview = draft === null ? null : previewEffective(draft, projectPath);
  const served = snapshot.catalog?.effective ?? null;
  if (draft === null) return <p className="dshdg-faint">正在读取设置…</p>;
  return (
    <div className="dshdg-panel">
      <div className="dshdg-row">
        <strong>全局工作区模式</strong>
        <Badge tone={worker.isolation === 'shared' ? 'warn' : 'on'}>{ISOLATION_LABELS[worker.isolation ?? 'isolated']}</Badge>
        <span className="dshdg-hint">项目单独设置的模式优先，派工前以实际项目预检为准。</span>
      </div>
      <ModelPicker store={store} snapshot={snapshot} />
      <div className="dshdg-grid">
        <IntegerField
          id="dshdg-worker-parallelism"
          label="最大并发"
          value={worker.maxParallelism}
          min={LIMITS.maxParallelismMin}
          max={LIMITS.maxParallelismMax}
          hint={`${LIMITS.maxParallelismMin}–${LIMITS.maxParallelismMax}，超出会被拒绝而不是自动调整。限制的是本插件同时接纳的派工数：按到达顺序争取名额，超出会被拒绝而不是排队；准备中、运行中和等待问题答复的任务都算占用，执行器确认结束后才让位。每个独立工作包各占一个名额；${
            worker.isolation === 'shared'
              ? '原地直改模式下同一项目一次只跑一个任务（串行互斥），不同项目可在名额内并行'
              : '隔离模式下单个项目并行上限取 min(最大并发, 单个项目最多并行任务数)，不同项目可在名额内并行'
          }；智能体协作的子智能体只在会话内部，不计入名额。`}
          onChange={(value) => {
            store.editDraft((current) => { current.worker.maxParallelism = value; });
          }}
        />
        <Field
          label="工作区模式"
          htmlFor="dshdg-worker-isolation"
          hint={worker.isolation === 'shared'
            ? '原地直改：任务直接在授权的 Git 仓库根目录执行（需已初始化且至少有 1 次 commit），同一工作区串行互斥。'
            : '隔离工作区（默认）：在独立执行环境中运行并保存审查快照，审查通过后再三方合并写回源仓；需启用 DSH 自动审查（审查通过后使用本机完整权限）。'}
        >
          <select
            id="dshdg-worker-isolation"
            value={worker.isolation ?? 'isolated'}
            onChange={(event) => {
              const nextIsolation = event.target.value;
              store.editDraft((current) => { current.worker.isolation = nextIsolation; }, { immediate: true });
            }}
          >
            <option value="isolated">{ISOLATION_LABELS.isolated}</option>
            <option value="shared">{ISOLATION_LABELS.shared}</option>
          </select>
          {worker.isolation !== 'shared' && executionOf(snapshot.settings).sandboxMode === 'workspace-write' ? (
            <p className="dshdg-warn">
              当前全局保护方式为「工作区写入」，隔离工作区需迁移至「DSH 自动审查」才能启动；请先在下方迁移保护方式或切回原地直改。
            </p>
          ) : null}
        </Field>
        <Field
          label="对话"
          htmlFor="dshdg-conversation-policy"
          hint={worker.isolation === 'shared'
            ? '固定的按任务策略：每个新提交在授权源仓目录对应的工作区里新开一条会话；只有显式带 continueFromTaskId 的跟进任务才续接那一条会话。'
            : '固定的按任务策略：每个新提交在隔离工作区里新开一条会话；只有显式带 continueFromTaskId 的跟进任务才续接那一条会话。'}
        >
          <p id="dshdg-conversation-policy" className="dshdg-hint">
            {CONVERSATION_POLICY_LABEL}
          </p>
        </Field>
      </div>
      <p className="dshdg-hint">
        任务<strong>没有总执行时长上限</strong>：不会因为跑得久被自动中止，只有你主动取消才会停止。
        长时间没有进展由下面的「进度与静默监控」提醒你判断，提醒本身不会取消、重启或重新提交任务。
        旧版本存下的「超时」值仍会被读取，但不再限制新任务。
      </p>
      <p className="dshdg-hint">
        不会自动回退到别的模型，也不会隐式使用 Harness 默认模型：选中的组合不可路由时任务直接拒绝。
      </p>
      <p className="dshdg-hint">
        目录级的「复用上一对话」设置已移除：它曾经让同目录的第二个任务自动接续上一次会话，现在不会发生。
        需要续接时由派工方在 <code>delegate_submit</code> 里带上 <code>continueFromTaskId</code>，
        指向要继续的那条任务历史。
      </p>
      <div className="dshdg-card" data-dshdg-native-protection="">
        <h4>执行保护方式</h4>
        {executionOf(snapshot.settings).sandboxMode === 'workspace-write' ? (
          <>
            <p className="dshdg-warn">
              沿用工作区写入限制，超出范围的操作会被拒绝（隔离工作区与受限沙箱不兼容，老项目默认保持原地直改）。
            </p>
            <p className="dshdg-hint">
              TaskBridge 2.0 已取消单次自动提权与宿主逐条工具审批；如需解除全局工作区写入限制并改用 DSH 自动审查，请确认影响后再执行迁移。
            </p>
            {confirmingGlobalMigrate ? (
              <div className="dshdg-row">
                <button
                  type="button"
                  className="dshdg-danger"
                  disabled={snapshot.loading.save === true || snapshot.loading.execution === true}
                  onClick={() => {
                    setConfirmingGlobalMigrate(false);
                    void store.executionSettings.setSandboxMode('danger-full-access');
                  }}
                >
                  确认迁移至 DSH 自动审查
                </button>
                <button
                  type="button"
                  onClick={() => { setConfirmingGlobalMigrate(false); }}
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={snapshot.loading.save === true || snapshot.loading.execution === true}
                onClick={() => { setConfirmingGlobalMigrate(true); }}
              >
                迁移全局限制至 DSH 自动审查
              </button>
            )}
          </>
        ) : (
          <>
            <p className="dshdg-hint">
              <strong>由 DSH 自动审查，未通过的操作不会执行。</strong>
              {' '}审查通过后可使用本机完整权限，隔离工作区用于隔离代码变更。
            </p>
            <p className="dshdg-hint">
              执行端审查依赖 DSH 实验组件（Auto Review），会增加模型请求和延迟，且可能误拒绝普通操作；
              {snapshot.status === null
                ? ' 当前运行时状态：正在检测 Auto Review 组件…'
                : snapshot.status?.runtime?.autoReviewStatus === 'configurable'
                  ? ' 当前运行时状态：Auto Review 可配置。'
                  : ' 当前运行时状态：未检测到可用的 Auto Review 组件（启动任务前将阻止执行）。'}
            </p>
          </>
        )}
      </div>
      <ProjectSettingsCard
        store={store}
        snapshot={snapshot}
        selectedProjectPath={projectPath}
        onSelectProject={handleSelectProject}
        candidates={projectCandidates}
      />
      {preview === null ? null : (
        <EffectiveSummary
          label={projectPath ? `保存后生效（项目：${projectDisplayName(projectPath)}）` : '保存后生效（全局设置预览）'}
          effective={preview}
          note={preview.applied.length === 0
            ? (projectPath ? '当前项目沿用全局设置。' : '未命中项目覆盖。')
            : `已应用：${preview.applied.join('；')}`}
        />
      )}
      <p className="dshdg-hint">升级至 2.0 后，请重新加载所用宿主的 TaskBridge MCP。遇到 MCP_ENDPOINT_INVALID 时，先重启宿主并检查连接，再按任务 ID 确认上次派工结果。</p>
      <MonitoringCard store={store} snapshot={snapshot} />
      <IsolationSettingsCard store={store} snapshot={snapshot} />
      <AgentTeamsCard store={store} snapshot={snapshot} />
      {served === null ? (
        <p className="dshdg-faint">宿主尚未回报实际生效值（模型目录不可用或尚未加载）。</p>
      ) : (
        <EffectiveSummary
          label={projectPath ? `宿主当前实际生效（项目：${projectDisplayName(projectPath)}）` : '宿主当前实际生效'}
          effective={served}
          note="这是任务真正会用的配置快照；模型目录无法解析时会在这里显示拒绝原因。"
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Task records
// ---------------------------------------------------------------------------

/**
 * One readable sentence about a task's Agent Teams decision, for the detail panel.
 *
 * The THREE facts are kept apart here on purpose, because collapsing them is how a
 * record starts lying about what happened:
 *
 *  * the CHOICE that was frozen on the task (`agentTeams`) and where it came from
 *    (`agentTeamsOrigin`) — a per-task request, an inherited chain, or the operator's
 *    new-task default;
 *  * what DSH actually CONFIRMED (`team.applied` / `team.enabled`);
 *  * why it could not be applied (`team.reason`), which is a refusal, not a downgrade.
 *
 * A record written before the origin existed has no origin and is reported as such
 * rather than being attributed to anybody.
 * @param {object} task - task view.
 * @returns {string} the line.
 */
function teamLine(task) {
  const requested = typeof task?.agentTeams === 'boolean' ? task.agentTeams : null;
  if (requested === null) {
    // The honest "nothing was decided here" answer. It is what a continuation of a task
    // that recorded no choice looks like: the plugin applied nothing, so the native
    // Session keeps whatever mode it already had. Saying "off" would be a claim nobody
    // observed.
    return '本次未指定协作方式：原任务没有记录过选择，插件没有写入任何协作值，该会话保持它当前的选择。';
  }
  const origin = AGENT_TEAMS_ORIGIN_LABELS[task.agentTeamsOrigin] ?? '来源未记录';
  const choice = `选择「${requested ? '开启' : '关闭'}」· ${origin}`;
  const team = task.team;
  if (team === null || team === undefined) {
    return `${choice}；本次运行尚未回报实际生效结果。`;
  }
  if (team.applied === true) {
    return `${choice}；DSH 已确认本次会话实际为「${team.enabled === true ? '开启' : '关闭'}」。`;
  }
  if (team.reason === 'service-absent-default-off') {
    // The one case that proceeds without the capability: the operator's implicit off
    // default on a host that has no agent-teams service. It must NOT read as "off".
    return `${choice}；当前 DSH 没有智能体协作能力，未应用（也没有声称该会话已关闭），任务照常执行。`;
  }
  const reason = typeof team.reason === 'string' && team.reason !== '' ? team.reason : '未说明原因';
  return `${choice}；未能生效（${reason}），该任务不会在旧模式下继续执行。`;
}

/**
 * The full recorded review note of one task, expandable and copyable.
 *
 * The note itself is never shortened — the list shows a preview, this shows the whole text —
 * and a copy that fails says so instead of pretending the clipboard holds it.
 *
 * A COMPACT answer (`noteOmitted`) carries the length but not the body. That case used to
 * dead-end in a sentence that told the operator to read the note "somewhere", with no way
 * to do it — the "查看完整审查意见" click appeared to do nothing. It now reads the whole
 * task through the store and shows the body, with the loading and refusal states visible.
 * @param {object} props - `task`, `store`.
 * @returns {object} the detail control.
 */
function ReviewNoteDetail({ task, store }) {
  const [copyState, setCopyState] = useState(null);
  const [readState, setReadState] = useState('idle');
  const preview = reviewNotePreview(task);
  const noteBody = typeof task?.hostAcceptance?.note === 'string' ? task.hostAcceptance.note : '';
  /**
   * Read the whole task so a compact answer's omitted note becomes readable here.
   * @returns {Promise<void>} resolves after the read (the store publishes the result).
   */
  const readFull = async () => {
    if (store === undefined || store === null || preview === null) return;
    setReadState('loading');
    const outcome = await store.openTask(task.taskId);
    setReadState(outcome?.ok === true ? 'loaded' : 'failed');
  };
  if (preview === null) return '未记录（插件不会自行验收）';
  if (preview.omitted === true) {
    // The body is not in this task object. `store.openTask` fetches the full task, whose
    // `hostAcceptance.note` is the whole text; the same object is re-read on the next
    // render because the page subscribes to the store.
    return (
      <div className="dshdg-note" data-dshdg-note-omitted="">
        <div className="dshdg-row">
          <span className="dshdg-hint">{`审查意见已保存（${preview.chars} 字符），此处省略正文。`}</span>
          <span className="dshdg-spacer" />
          <button type="button" disabled={readState === 'loading'} onClick={() => { void readFull(); }}>
            {readState === 'loading' ? '读取中…' : '读取完整正文'}
          </button>
        </div>
        {readState === 'failed' ? (
          <p className="dshdg-warn">
            {`读取完整审查意见失败（${describeError(store?.getSnapshot?.().taskDetailError ?? null)}）。可再点一次重试。`}
          </p>
        ) : null}
        {readState === 'loading' ? <p className="dshdg-hint">正在读取完整审查意见…</p> : null}
      </div>
    );
  }
  if (preview.chars === 0) return '（无审查意见正文）';
  const full = noteBody;
  const copy = () => {
    const clipboard = globalThis.navigator?.clipboard;
    if (typeof clipboard?.writeText !== 'function') {
      setCopyState('复制失败：浏览器不支持写入剪贴板，请手动选择文本。');
      return;
    }
    void Promise.resolve().then(() => clipboard.writeText(full)).then(
      () => { setCopyState('已复制完整审查意见'); },
      () => { setCopyState('复制失败：浏览器未允许写入剪贴板，请手动选择文本。'); },
    );
  };
  return (
    // The FULL body is rendered in one step: no second "展开全文" click. The operator
    // already asked for the whole note by opening the detail from that button.
    <div className="dshdg-note" data-dshdg-note-full="">
      <div className="dshdg-row">
        <span className="dshdg-hint">{preview.chars} 字符</span>
        <span className="dshdg-spacer" />
        <button type="button" onClick={copy}>复制全文</button>
      </div>
      {copyState === null ? null : <p className="dshdg-hint">{copyState}</p>}
      <pre className="dshdg-mono dshdg-note-full">{full}</pre>
    </div>
  );
}

function OpenTaskSession({ store, taskId }) {
  const navigation = useContext(SessionNavigation);
  const [opening, setOpening] = useState(false);
  const [feedback, setFeedback] = useState(null);
  // The list can restore a legacy record's session through its saved identity.
  const recorded = store.getSnapshot().tasks?.find((row) => row.taskId === taskId);
  const sessionId = taskSessionId(recorded);
  if (navigation === null) return null;

  async function open() {
    setOpening(true);
    setFeedback(null);
    try {
      const outcome = await locateSession(
        resolveService(navigation.uiWorkspace), sessionId, resolveService(navigation.workspaces),
      );
      if (!outcome.ok) setFeedback(outcome.message);
    } finally {
      setOpening(false);
    }
  }

  return (
    <div className="dshdg-row">
      <button type="button" data-dshdg-open-session={taskId} disabled={opening || sessionId === null}
        onClick={() => { void open(); }}>
        打开会话
      </button>
      {sessionId === null ? <span className="dshdg-hint">这条记录没有可定位的会话。</span> : null}
      {feedback === null ? null : <span className="dshdg-warn" role="status">{feedback}</span>}
    </div>
  );
}

function TaskVerification({ store, task }) {
  const [running, setRunning] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const verification = task.execution?.verification;
  const pending = task.state === 'awaiting-host-verification';
  const plan = verification?.hostVerification?.plan;
  const candidate = task.diff?.candidate?.digest;
  if (!pending && verification?.source !== 'host'
    && !verification?.checks?.some((check) => check.sandboxEnforcement === 'partial')) return null;

  async function verify() {
    setRunning(true);
    setFeedback(null);
    try {
      const result = await store.verifyOnHost(task.taskId, candidate);
      if (result.status === 'stale') setFeedback('复验期间候选或检查输入发生变化。');
      if (result.status === 'blocked') setFeedback('宿主复验仍受阻，原因见检查结果。');
    } catch (error) {
      setFeedback(describeError(error));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="dshdg-card" data-dshdg-host-verification="">
      <h4>登记验收</h4>
      {(verification?.checks ?? []).map((check, index) => (
        <p key={index}>
          <code>{check.command}</code>{' · '}
          {check.status === 'passed' ? '通过' : check.status === 'failed' ? '失败' : '受阻'}
          {Number.isInteger(check.passed) ? ' · 通过 ' + check.passed + ' 项' : ''}
          {check.sandboxEnforcement === 'partial' ? ' · 部分隔离' : ''}
          {check.diagnostic ? ' · ' + check.diagnostic : ''}
        </p>
      ))}
      {pending && Array.isArray(plan) && candidate ? (
        <>
          <p>确认后，以下登记检查会在 DSH Desktop 当前用户权限下运行。</p>
          <p className="dshdg-mono">{task.executionWorkspacePath}</p>
          <p className="dshdg-mono">{candidate}</p>
          <ul>
            {plan.map((check, index) => (
              <li key={index}><code>{JSON.stringify(check.argv)}</code>{' · '}{check.cwd}</li>
            ))}
          </ul>
          <button type="button" disabled={running} onClick={() => { void verify(); }}>
            {running ? '正在复验…' : '确认运行宿主复验'}
          </button>
        </>
      ) : null}
      {feedback ? <p role="status">{feedback}</p> : null}
    </div>
  );
}

function TaskPlacementDetail({ task }) {
  const placement = task?.placement ?? null;
  if (placement === null && task?.isolation !== 'isolated') return null;
  const promo = task?.promotion ?? placement?.promotion ?? null;
  const changed = Array.isArray(promo?.changedFiles) ? promo.changedFiles : [];
  const conflicts = Array.isArray(promo?.conflictingPaths) ? promo.conflictingPaths : [];
  const preserved = Array.isArray(promo?.preservedUserPaths) ? promo.preservedUserPaths : [];
  const skipped = Array.isArray(placement?.snapshotSkipped) ? placement.snapshotSkipped : [];
  const sensitive = Array.isArray(placement?.sensitiveTouched) ? placement.sensitiveTouched : [];
  const carriedTouched = Array.isArray(placement?.carriedTouched) ? placement.carriedTouched : [];
  const violations = Array.isArray(placement?.boundaryViolations) ? placement.boundaryViolations : [];
  const warnings = Array.isArray(placement?.boundaryWarnings) ? placement.boundaryWarnings : [];
  const promoStateLabel = promo?.state ? (PROMOTION_STATE_LABELS[promo.state] ?? promo.state) : '尚未写回';
  const promoReasonLabel = promo?.reason ? (PROMOTION_REASON_LABELS[promo.reason] ?? promo.reason) : null;
  return (
    <div className="dshdg-card" data-dshdg-task-placement="">
      <h4>隔离工作区与写回状态</h4>
      {promo?.applied === true && (task.reviewPersistence?.state !== 'saved' || task.reviewPersistence?.durable !== true)
        && <p className="dshdg-warn" role="status">已写回，签收记录尚未确认。请先核对原任务并补记原决定，避免重复派工。</p>}
      <dl className="dshdg-kv">
        <dt>执行环境状态</dt>
        <dd>{placement?.envSetupNote ?? (placement?.envSetupStatus === 'ready' ? '已就绪' : '—')}</dd>
        <dt>写回状态</dt>
        <dd>
          {promoStateLabel}
          {promoReasonLabel ? ` · ${promoReasonLabel}` : ''}
          {promo?.alreadyPresent === true ? '（改动已存在于源仓）' : ''}
          {promo?.rolledBack === true ? '（已安全回滚）' : ''}
        </dd>
      </dl>
      {changed.length > 0 ? (
        <>
          <p className="dshdg-hint">{`已写回文件（${changed.length}）`}</p>
          <ul className="dshdg-mono">{changed.map((file) => <li key={file}>{file}</li>)}</ul>
        </>
      ) : null}
      {conflicts.length > 0 ? (
        <div data-dshdg-placement-conflicts="">
          <p className="dshdg-warn">{`合并冲突路径（${conflicts.length}，源仓未写入；可用 continueFromTaskId 续接解决）：`}</p>
          <ul className="dshdg-mono">{conflicts.map((file) => <li key={file}>{file}</li>)}</ul>
        </div>
      ) : null}
      {preserved.length > 0 ? (
        <div data-dshdg-placement-preserved="">
          <p className="dshdg-fail">{`保留用户现场路径（${preserved.length}，遇到第三状态改动，已保留未覆盖，请人工检查）：`}</p>
          <ul className="dshdg-mono">{preserved.map((file) => <li key={file}>{file}</li>)}</ul>
        </div>
      ) : null}
      {skipped.length > 0 ? (
        <div data-dshdg-placement-skipped="">
          <p className="dshdg-hint">{`快照跳过路径（${skipped.length}，超限或不支持的类型）：`}</p>
          <ul className="dshdg-mono">{skipped.map((file) => <li key={file}>{file}</li>)}</ul>
        </div>
      ) : null}
      {sensitive.length > 0 ? (
        <div data-dshdg-placement-sensitive="">
          <p className="dshdg-warn">{`触及敏感路径（${sensitive.length}，内容从未进入 Store）：`}</p>
          <ul className="dshdg-mono">{sensitive.map((file) => <li key={file}>{file}</li>)}</ul>
        </div>
      ) : null}
      {carriedTouched.length > 0 ? (
        <p className="dshdg-hint">{`携带文件在执行环境中被改动（未写回源仓）：${carriedTouched.join('、')}`}</p>
      ) : null}
      {violations.length > 0 ? (
        <div data-dshdg-placement-boundary="">
          <p className="dshdg-fail">{`检测到越界访问（${violations.length} 次）：`}</p>
          <ul className="dshdg-mono">
            {violations.map((item, idx) => (
              <li key={idx}>{`${item.tool ?? 'tool'} · ${item.kind ?? 'violation'} · ${item.target ?? item.area ?? ''}`}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {warnings.length > 0 ? (
        <p className="dshdg-warn">{`疑似越界提示：${warnings.length} 条（命令文本提及源仓路径）`}</p>
      ) : null}
    </div>
  );
}

/**
 * One task's details: effective config, diff, evidence, usage, review outcome.
 * @param {object} props - `store`, `task`.
 * @returns {object} the detail card.
 */
function TaskDetail({ store, task }) {
  const outcome = taskOutcome(task);
  const files = changedFiles(task);
  // A bounded read of the task's own activity metadata. `available: false` means the
  // record carries none (an old record, or a task that never reached execution), and
  // that is stated as "未采集到" rather than as "idle" or "healthy".
  const progress = taskProgress(task);
  const activity = taskActivity(task);
  // `view()` freezes the configuration that actually ran; a later settings edit
  // does not retroactively change what a finished task reports.
  const worker = task.effective?.worker ?? {};
  const legacyReview = task.review;
  const legacyReviewState = legacyReview?.state;
  const legacyVerdict = typeof legacyReview?.verdict === 'string' ? legacyReview.verdict : legacyReview?.verdict?.verdict;
  const showLegacyReview = legacyReviewState === 'completed' || legacyReviewState === 'failed'
    || legacyReviewState === 'cancelled';
  const diff = task.diff ?? null;
  const execution = task.execution ?? null;
  const error = task.error ?? execution?.error ?? null;
  const permission = permissionSummary(task);
  const evidence = Array.isArray(task.permission?.evidence) ? task.permission.evidence : [];
  return (
    <div className="dshdg-item">
      <div className="dshdg-item-head">
        {task.connectionId && <span className="dshdg-hint">{({
          'local-mcp': 'Codex / 旧版', 'local-mcp:antigravity': 'Antigravity',
          'local-mcp:claude-code': 'Claude Code',
        })[task.connectionId] ?? '本地'}</span>}
        <strong>{task.title || task.taskId}</strong>
        <Badge tone={outcome.tone}>
          {outcome.label}
        </Badge>
        <span className="dshdg-spacer" />
        <button
          type="button"
          className="dshdg-danger"
          disabled={!isCancellable(task.state)}
          onClick={() => { void store.cancelTask(task.taskId); }}
        >
          取消任务
        </button>
      </div>
      <p className="dshdg-muted">{outcome.note}</p>
      <OpenTaskSession key={task.taskId} store={store} taskId={task.taskId} />
      <TaskVerification key={'verification-' + task.taskId} store={store} task={task} />
      <TaskPlacementDetail task={task} />

      <div className="dshdg-card" data-dshdg-task-progress="">
        <h4>进展</h4>
        <p className="dshdg-mono">{progress.headline}</p>
        <p className="dshdg-hint">{progress.detail}</p>
      </div>

      <dl className="dshdg-kv">
        <dt>项目</dt>
        <dd>{projectDisplayName(task.sourcePath ?? task.workspacePath) || '—'}</dd>
        <dt>生效提供方</dt>
        <dd className="dshdg-mono">{worker.providerId ?? '—'}</dd>
        <dt>生效模型</dt>
        <dd className="dshdg-mono">{worker.model ?? '—'}</dd>
        <dt>推理强度</dt>
        <dd className="dshdg-mono">{worker.reasoningEffort ?? '（不指定）'}</dd>
        <dt>工作区模式</dt>
        <dd>{ISOLATION_LABELS[task.isolation ?? worker.isolation] ?? task.isolation ?? worker.isolation ?? '—'}</dd>
        <dt>阶段</dt>
        <dd>
          {/* A finished/reviewed run never says "waiting for host review" here: that is the
              headline's job. What remains true is that the execution is over. */}
          {outcome.decided || task.state === 'awaiting-host-review' ? '执行已结束' : taskPhaseLabel(task.phase)}
        </dd>
        <dt>最近进展</dt>
        <dd>
          {activity === null || activity.lastActivityAt === null
            ? '未采集到'
            : `${formatTime(activity.lastActivityAt)}（距上次进展 ${formatDuration(activity.idleForMs)}）`}
        </dd>
        <dt>当前工具</dt>
        <dd>
          {activity === null || activity.currentTool === null
            ? (activity === null ? '未采集到' : '当前没有正在运行的工具')
            : `${activity.currentTool.name} · 已运行 ${formatDuration(activity.currentTool.elapsedMs)}`}
        </dd>
        <dt>无进展诊断</dt>
        <dd>
          {activity === null || activity.selfCheck === null || activity.selfCheck.verdict === null
            ? (activity === null ? '未采集到' : '尚未触发程序自检（开始运行时间还没到自检间隔，或已关闭自检）')
            : `${SELF_CHECK_LABELS[activity.selfCheck.verdict] ?? activity.selfCheck.verdict}`
              + (activity.selfCheck.checkedAt === null ? '' : `（${formatTime(activity.selfCheck.checkedAt)}）`)}
        </dd>
        <dt>监控间隔</dt>
        <dd>
          {activity === null || activity.selfCheckSeconds === null
            ? '未采集到'
            : `自检 ${formatDuration(activity.selfCheckSeconds * 1000)} · 提醒 ${formatDuration((activity.attentionSeconds ?? 0) * 1000)}`}
        </dd>
        <dt>重复失败提醒</dt>
        <dd>{repeatFailureLine(activity)}</dd>
        <dt>智能体协作</dt>
        <dd data-dshdg-task-team="">
          {teamLine(task)}
        </dd>
        <dt>创建</dt>
        <dd>{formatTime(task.createdAt)}</dd>
        <dt>结束</dt>
        <dd>{formatTime(task.endedAt)}</dd>
        <dt>用量</dt>
        <dd>{execution?.usage === null || execution?.usage === undefined ? '不可用' : boundedText(execution.usage, 600)}</dd>
        <dt>宿主验收</dt>
        <dd>{hostReviewLine(task, formatTime)}</dd>
        <dt>完整审查意见</dt>
        <dd><ReviewNoteDetail key={task.taskId} task={task} store={store} /></dd>
      </dl>

      <details className="dshdg-card" data-dshdg-task-technical-details="">
        <summary>技术详情（路径与编号）</summary>
        <dl className="dshdg-kv">
          <dt>任务编号</dt>
          <dd className="dshdg-mono">{task.taskId}</dd>
          <dt>源仓库路径</dt>
          <dd className="dshdg-mono">{task.sourcePath ?? task.workspacePath ?? '—'}</dd>
          <dt>执行目录</dt>
          <dd className="dshdg-mono">{task.executionWorkspacePath ?? task.workspacePath ?? '—'}</dd>
          {task.placement?.slotId ? (
            <>
              <dt>执行环境编号</dt>
              <dd className="dshdg-mono">{task.placement.slotId}</dd>
            </>
          ) : null}
          <dt>对话与工作区标识</dt>
          <dd className="dshdg-mono">
            {execution?.conversation === null || execution?.conversation === undefined
              ? (task.continueFromTaskId === null || task.continueFromTaskId === undefined
                ? '（未放置对话）'
                : `（未放置对话；本任务声明续接 ${task.continueFromTaskId}）`)
              : (execution.conversation.reused === true
                ? `续接 ${execution.conversation.continuedFromTaskId ?? '上一任务'} · 工作区 ${execution.conversation.workspaceId ?? '—'}`
                : `新开 · 工作区 ${execution.conversation.workspaceId ?? '—'}`)}
          </dd>
        </dl>
      </details>

      <h4>改动文件</h4>
      {files === null
        ? <p className="dshdg-faint">宿主未回报可识别的文件摘要，请以下方原始 diff 为准。</p>
        : <ul className="dshdg-mono">{files.map((file) => <li key={file}>{file}</li>)}</ul>}
      {diff?.patchWithheld === true
        ? <p className="dshdg-fail">宿主判定这批改动不宜展示内容（命中敏感路径或超出上限），只给出说明。</p>
        : null}
      {diff?.patchTruncated === true ? <p className="dshdg-hint">diff 已截断。</p> : null}

      <h4>diff</h4>
      <pre className="dshdg-pre">{boundedText(diff?.patchText ?? '（无 diff 内容）')}</pre>

      <h4>验证证据</h4>
      <pre className="dshdg-pre">{boundedText(execution?.text ?? execution ?? '（无验证证据）')}</pre>

      {error === null ? null : (
        <>
          <h4>错误</h4>
          <pre className="dshdg-pre">{boundedText(error, 4000)}</pre>
        </>
      )}

      {showLegacyReview ? (
        <details>
          <summary>历史模型复审 · {REVIEW_STATE_LABELS[legacyReviewState] ?? legacyReviewState}</summary>
          {legacyVerdict ? <p>{REVIEW_VERDICT_LABELS[legacyVerdict] ?? legacyVerdict}</p> : null}
          {legacyReview.text ? <pre className="dshdg-pre">{boundedText(legacyReview.text, 8000)}</pre> : null}
        </details>
      ) : null}

      <h4>执行端保护与宿主决策</h4>
      {(task.execution?.nativeReview ?? task.permission?.nativeReview) ? (() => {
        const nr = task.execution?.nativeReview ?? task.permission?.nativeReview;
        return (
          <p className="dshdg-hint" data-dshdg-native-review-summary="">
            {nr.autoReview ? '执行端审查：DSH Auto Review (auto + never)' : `执行端保护：${nr.mode ?? 'workspace-write'} + never`}
            {` · 审查拒绝 ${nr.autoReviewDenied ?? 0} 次 · 复核失败 ${nr.autoReviewFailed ?? 0} 次`}
            {nr.drifted ? ` · 策略漂移中断（${nr.driftReason ?? 'policy-drift'}）` : ''}
          </p>
        );
      })() : null}
      {task.decisions && task.decisions.totalCount > 0 ? (
        <p className="dshdg-hint" data-dshdg-decision-summary="">
          宿主决策记录：总计 {task.decisions.totalCount} 条 · 待处理 {task.decisions.openCount ?? 0} 条
          {task.decisions.unknownCount > 0 ? ` · 状态未知需核实 ${task.decisions.unknownCount} 条` : ''}
          {task.decisions.corrupted ? ' · 待办文件损坏（已阻断自动并入）' : ''}
        </p>
      ) : null}
      {task.scopeEvaluation ? (
        <p className="dshdg-hint" data-dshdg-scope-evaluation="">
          文件范围核查：{task.scopeEvaluation.mode === 'manual-review-only'
            ? '仅人工核对范围'
            : (task.scopeEvaluation.passed === true ? '在声明范围内' : `需宿主处理（${task.scopeEvaluation.status}）`)}
        </p>
      ) : null}
      {evidence.length === 0 ? null : (
        <>
          <h4>历史旧版审批记录（只读）</h4>
          {permission.note ? <p className="dshdg-faint">{permission.note}</p> : null}
          {permission.detail ? <p className="dshdg-faint dshdg-mono">{permission.detail}</p> : null}
          <ul className="dshdg-mono">
            {evidence.slice().reverse().map((entry) => (
              <li key={entry.requestId}>
                {`${entry.requestId} · ${entry.toolName ?? '—'} · `
                  + `${PERMISSION_STATE_LABELS[entry.state] ?? entry.state ?? '—'} · `
                  + `${PERMISSION_OUTCOME_LABELS[entry.outcome] ?? entry.outcome ?? '—'}`
                  + `${entry.decidedBy === 'commander' ? ` · ${PERMISSION_DECISION_LABELS[entry.outcome === 'allowed-once' ? 'allow-once' : 'reject'] ?? '宿主端'}` : ''}`
                  + (entry.decidedBy === 'taskbridge-read' ? ' · 只读自动批准' : '')
                  + `${entry.decidedBy === 'policy-auto-full-access' ? ' · TaskBridge 自动放行' : ''}`}
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="dshdg-hint">
        普通工具风险由 DSH 在执行端独立判断，本界面不提供 Worker 逐调用审批按钮；任务需要宿主决策时由派工宿主通过问答与决策待办处理。
      </p>

      <p className="dshdg-hint">
        重试前请确认顶部的本机调用开关已开启，然后在 MCP 宿主重新提交任务。本界面不会直接提交任务。
      </p>
    </div>
  );
}

function IsolationCleanupCard({ store, snapshot }) {
  useEffect(() => { void store.loadIsolationSlots?.(); }, [store]);
  const storage = snapshot.isolationStorage;
  const busy = snapshot.loading?.isolationCleanup === true;
  const refreshing = snapshot.loading?.isolationSlots === true;
  const [confirmStoreDir, setConfirmStoreDir] = useState(null);
  if (storage === null && snapshot.isolationStorageError === null) return null;
  const repos = Array.isArray(storage?.repositories) ? storage.repositories : [];
  return (
    <section className="dshdg-card" aria-labelledby="dshdg-iso-cleanup-title" data-dshdg-isolation-cleanup="">
      <div className="dshdg-row">
        <h3 id="dshdg-iso-cleanup-title">清理：隔离工作区（执行环境与审查存储）</h3>
        <span className="dshdg-spacer" />
        <button type="button" disabled={refreshing || busy} onClick={() => { void store.loadIsolationSlots(); }}>
          {refreshing ? '扫描中…' : '刷新隔离工作区'}
        </button>
      </div>
      <p className="dshdg-hint">
        「删除执行环境」仅释放隔离工作树与依赖目录，不影响审查存储中的候选与历史写回记录；「删除审查存储」会永久清除尚未写回的候选与冲突记录（不可逆），与「移除空工作区登记」相互独立。
      </p>
      {snapshot.isolationStorageError ? <p className="dshdg-warn">{snapshot.isolationStorageError}</p> : null}
      {repos.length === 0 ? <p className="dshdg-faint">当前没有已创建的隔离工作区目录。</p> : (
        <div className="dshdg-list">
          {repos.map((repo) => {
            const hasLeased = repo.slots.some((slot) => slot.state === 'leased');
            const confirming = confirmStoreDir === repo.repoDir;
            return (
              <div className="dshdg-item" key={repo.repoDir} data-dshdg-isolation-repo={repo.repoKey}>
                <div className="dshdg-item-head">
                  <strong className="dshdg-mono">{repo.sourcePath ?? repo.repoKey}</strong>
                  {repo.sourceMissing && <span>源仓路径已不存在，请确认后再清理</span>}
                  <Badge tone={hasLeased ? 'on' : 'off'}>{`审查存储 ${formatBytes(repo.storeBytes)}`}</Badge>
                  <span className="dshdg-spacer" />
                  {confirming ? (
                    <>
                      <span className="dshdg-warn">{`不可逆操作：未写回候选与冲突记录将一并永久删除，确认删除审查存储（${repo.sourcePath ?? repo.repoKey}）？`}</span>
                      <button
                        type="button"
                        className="dshdg-danger"
                        data-dshdg-isolation-store-confirm={repo.repoKey}
                        disabled={busy || hasLeased || repo.applyingTx}
                        onClick={async () => {
                          await store.deleteIsolationStore(repo.repoDir);
                          setConfirmStoreDir(null);
                        }}
                      >
                        确认删除审查存储
                      </button>
                      <button type="button" onClick={() => setConfirmStoreDir(null)}>取消</button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="dshdg-danger"
                      data-dshdg-isolation-store-delete={repo.repoKey}
                      disabled={busy || hasLeased || repo.applyingTx}
                      title={hasLeased || repo.applyingTx ? '仍有运行中的执行环境或未结束的写回事务' : undefined}
                      onClick={() => setConfirmStoreDir(repo.repoDir)}
                    >
                      删除审查存储
                    </button>
                  )}
                </div>
                {repo.slots.length === 0 ? <p className="dshdg-faint">无执行环境目录。</p> : (
                  <ul className="dshdg-list">
                    {repo.slots.map((slot) => (
                      <li className="dshdg-item-head" key={slot.slotId} data-dshdg-isolation-slot={`${repo.repoKey}:${slot.slotId}`}>
                        <span className="dshdg-mono">{slot.slotId}</span>
                        <Badge tone={slot.state === 'leased' ? 'on' : (slot.state === 'broken' ? 'warn' : 'off')}>
                          {slot.state === 'leased' ? `占用中（${slot.leasedBy ?? '任务'}）` : (slot.state === 'broken' ? '待重建' : '空闲')}
                        </Badge>
                        <span className="dshdg-faint">{formatBytes(slot.bytes)}</span>
                        <span className="dshdg-spacer" />
                        <button
                          type="button"
                          className="dshdg-danger"
                          data-dshdg-isolation-slot-delete={`${repo.repoKey}:${slot.slotId}`}
                          disabled={busy || slot.state === 'leased'}
                          onClick={() => { void store.deleteIsolationSlot(repo.repoDir, slot.slotId); }}
                        >
                          删除执行环境
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** @param {object} props @returns {object} the task records panel. */
/** Refresh the task list while this panel is mounted and the document is visible. */
function useTaskAutoRefresh({ store, snapshot }) {
  const plan = recordRefreshPlan({ tasks: snapshot.tasks, selectedTask: snapshot.taskDetail });
  const latest = useRef({
    tasks: snapshot.tasks,
    selectedTask: snapshot.taskDetail,
    loading: snapshot.loading?.tasks === true,
    hydrated: snapshot.tasksLoaded === true,
  });
  latest.current = {
    tasks: snapshot.tasks,
    selectedTask: snapshot.taskDetail,
    loading: snapshot.loading?.tasks === true,
    hydrated: snapshot.tasksLoaded === true,
  };
  const [refreshError, setRefreshError] = useState(null);

  useEffect(() => {
    return startRecordsReadLoop({
      store,
      readState: () => latest.current,
      onError: (error) => { setRefreshError(error === null ? null : describeError(error)); },
    });
  }, [store]);
  return { ...plan, refreshError };
}

/**
 * The one line that tells the operator what the automatic save is doing.
 *
 * A failure is never hidden behind "已保存": the refusals are shown verbatim (the host
 * is the authority, and the local precheck names the exact field), and an invalid
 * draft says plainly that the LAST VALID document is still in force.
 * @param {object} snapshot - store snapshot.
 * @param {string[]} problems - current local precheck problems.
 * @returns {string} operator-facing status line.
 */
function autosaveLine(snapshot, problems) {
  const state = snapshot.saveState ?? 'idle';
  const problemText = problems.length === 0
    ? ''
    : ` 待修正：${problems[0]}${problems.length > 1 ? ` 等 ${problems.length} 项` : ''}`;
  switch (state) {
    case 'saving':
      return '保存中…';
    case 'saved':
      return '已保存。';
    case 'invalid':
      return `未保存：${(snapshot.saveProblems ?? problems).slice(0, 2).join('；')}。上次有效配置仍然生效。${problemText}`;
    case 'failed': {
      const described = snapshot.saveError === null || snapshot.saveError === undefined
        ? '未知错误'
        : describeError(snapshot.saveError);
      return `保存失败：${described}。草稿已保留，可继续修正或重试。${problemText}`;
    }
    case 'pending':
      return snapshot.dirty === true ? '有改动，准备保存…' : '所有修改已保存。';
    default:
      return snapshot.dirty === true ? '有未保存的修改。' : '所有修改已保存。';
  }
}

/**
 * The review-note preview of one task row: at most 200 code points, plus a clear way to
 * read the whole note. The preview is a display cut; the saved body is untouched.
 *
 * `onOpen` takes the TASK ID, exactly like every other "open the detail" entry point on
 * this page. The row passes its own id (a bound call), so the link can never end up
 * reading whatever detail happens to be selected at click time.
 * @param {object} props - `task`, `onOpen(taskId)`.
 * @returns {object | null} the preview line, or null when there is no conclusion.
 */
function TaskListNote({ task, onOpen }) {
  const preview = reviewNotePreview(task);
  if (preview === null) return null;
  if (preview.omitted === true) {
    return (
      <p className="dshdg-hint">
        {`审查意见已保存（${preview.chars} 字符），此处省略正文。`}
        <button type="button" className="dshdg-link" onClick={onOpen}>查看完整审查意见</button>
      </p>
    );
  }
  if (preview.chars === 0) return null;
  return (
    <p className="dshdg-hint dshdg-note-preview">
      {`审查意见：${preview.text}${preview.truncated ? '…' : ''}（${preview.chars} 字符）`}
      {preview.truncated
        ? <button type="button" className="dshdg-link" onClick={onOpen}>查看完整审查意见</button>
        : null}
    </p>
  );
}

// ---------------------------------------------------------------------------
// Task tree (G09: visualise the host's projection) and plan creation (G02/G05)
// ---------------------------------------------------------------------------
//
// Everything below renders the host's `/tasks` projection. It is deliberately a
// READER: no relation is re-derived from titles, times, prompts or list order, and
// no status is computed here — `nodeStatus`, `orphan`, `depth`, `executions` and
// each chain's `rounds` all arrive from `src/jobs/task-tree.js` on the server. The
// only additions are display text, and a Set of node ids the operator expanded.
//
// The one interaction the tree offers is a per-round "详情"/"取消", which reuse the
// EXISTING store actions and the EXISTING `TaskDetail` panel. Every click carries a
// stable `taskId`, so a later background refresh (which replaces the whole tree)
// cannot re-point a button at a different task.
//
// "清理记录" adds ONE more: selection mode. While it is on, every execution chain
// of the tree gets a checkbox whose state comes from the host's own `cleanup` block
// (`eligible` + `blockers`). The selection holds the chain's EXACT task ids, the bar
// counts them before anything is sent, and only a confirmed batch is written. Cancel
// sends nothing, and the panel never deletes on render, on refresh or on open.

/** How many rounds of one chain are listed without expanding that chain further. */
const CHAIN_ROUNDS_VISIBLE = 3;

/**
 * Whether `node` is visible, given the set of COLLAPSED keys.
 *
 * The model is "expanded by default, minus what the operator collapsed", not "a
 * fresh set of open ids". A background refresh replaces every node object, so an
 * expansion state kept as "open ids" would silently re-collapse everything the
 * operator had opened (the bug this shape prevents): a retained set of CLOSED keys
 * survives the replacement and keeps the tree exactly as the operator left it.
 * @param {object} node - projected node (its `nodeId` is the identity).
 * @param {Set<string>} collapsed - keys the operator closed.
 * @returns {boolean} true when the node itself should be drawn.
 */
function treeNodeTitle(node) {
  if (typeof node.displayTitle === 'string' && node.displayTitle !== '') return node.displayTitle;
  if (typeof node.title === 'string' && node.title !== '') return node.title;
  return '未命名节点';
}

/**
 * The node ids a create form may offer as a parent, in tree order.
 *
 * It lists exactly what the host returned: a node id from the projection, with its
 * title as the label. The SELECTED value is the real id, so "same title in two
 * projects" stays two distinct choices, and nothing is inferred from a title.
 * @param {object | null} view - `taskTreeView(...)`.
 * @returns {object[]} `{ nodeId, label, depth }` entries.
 */
function planParentChoices(view) {
  if (view === null || view === undefined) return [];
  const choices = [];
  const walk = (node, depth) => {
    if (node === null || typeof node !== 'object' || typeof node.nodeId !== 'string') return;
    if (node.kind === 'plan') choices.push({ nodeId: node.nodeId, label: treeNodeTitle(node), depth });
    for (const child of Array.isArray(node.children) ? node.children : []) walk(child, depth + 1);
  };
  for (const root of Array.isArray(view.roots) ? view.roots : []) walk(root, 0);
  return choices;
}

function chainsOfTreeNode(node) {
  if (node.kind === 'plan') return node.executions ?? [];
  return node.chain ? [node.chain] : [];
}

/**
 * One execution chain: its rounds, plus — in selection mode — its cleanup checkbox.
 *
 * The checkbox is the ONLY control that changes the cleanup selection, and it is
 * driven entirely by the host's `cleanup` block on this chain: a chain the host says
 * is ineligible is drawn disabled with the reason, so a refusal can never be produced
 * by a row the page offered as removable.
 * @param {object} props - `chain`, `store`, `snapshot`, `onOpen`, `expanded`, `onToggle`,
 *   `cleanup` (`{ active, selection, candidates, onToggle }` or null), `forceExpanded`,
 *   `newestFirst` (draw the last round, i.e. the one carrying the live session, first).
 * @returns {object} the chain block.
 */
function ChainRounds({ chain, store, snapshot, onOpen, expanded, onToggle, cleanup, forceExpanded, newestFirst = false }) {
  const ordered = chain.rounds ?? [];
  // The NEWEST round is the only one that can still own a live native session, so the
  // 最近任务 detail lists it first; the PROJECT TREE keeps the recorded order (first
  // round, then rectification rounds), which is what the operator reads there.
  const rounds = newestFirst ? [...ordered].reverse() : ordered;
  const roundOf = (task) => (ordered.findIndex((entry) => entry.taskId === task.taskId) + 1);
  const candidate = cleanup?.candidates?.find((entry) => entry.chainId === chain.chainId) ?? null;
  const checked = candidate !== null
    && Array.isArray(cleanup?.selection?.[chain.chainId]);
  return (
    <div className="dshdg-tree-execution" data-dshdg-chain={chain.chainId}>
      {cleanup?.active === true && candidate !== null ? (
        <div className="dshdg-cleanup-row" data-dshdg-cleanup-row={chain.chainId}>
          <label className="dshdg-cleanup-check">
            <input
              type="checkbox"
              data-dshdg-cleanup-check={chain.chainId}
              checked={checked}
              disabled={!candidate.selectable || snapshot.loading?.cleanup === true}
              onChange={() => cleanup.onToggle(candidate)}
            />
            {`勾选整条执行链（${candidate.taskIds.length} 轮）`}
          </label>
          {candidate.selectable ? null : (
            <span className="dshdg-faint" data-dshdg-cleanup-blocked={chain.chainId}>{candidate.reason}</span>
          )}
        </div>
      ) : null}
      <ul className="dshdg-tree-rounds">
        {rounds.map((task, index) => (newestFirst
          || expanded || forceExpanded || index >= rounds.length - CHAIN_ROUNDS_VISIBLE
          || task.taskId === snapshot.taskDetail?.taskId ? (
            <ChainRoundRow key={task.taskId} store={store} round={{ task, round: roundOf(task),
              position: roundOf(task) === 1 ? 'first' : 'rectification' }} snapshot={snapshot} onOpen={onOpen} />
          ) : null))}
      </ul>
      {!forceExpanded && !newestFirst && rounds.length > CHAIN_ROUNDS_VISIBLE ? <button type="button" data-dshdg-chain-more={chain.chainId}
        onClick={onToggle} aria-expanded={expanded}>
        {expanded ? '只看最近三轮' : '显示全部 ' + rounds.length + ' 轮'}
      </button> : null}
    </div>
  );
}

function InlineTaskDetail({ store, task, view, onClose }) {
  const detailRef = useRef(null);
  useLayoutEffect(() => {
    const element = detailRef.current;
    element?.focus({ preventScroll: true });
    element?.scrollIntoView?.({ block: 'nearest' });
  }, [view]);
  return (
    <div ref={detailRef} tabIndex={-1} data-dshdg-task-detail="" aria-label="任务详情">
      <div className="dshdg-row">
        <button type="button" onClick={onClose}>收起详情</button>
      </div>
      <TaskDetail store={store} task={task} />
    </div>
  );
}

function ChainRoundRow({ store, round, snapshot, onOpen }) {
  const task = round.task ?? {};
  const outcome = taskOutcome(task);
  const progress = taskProgress(task);
  const model = task.route?.model ?? task.effective?.worker?.model ?? null;
  const activityAt = task.activity?.lastActivityAt;
  const detailButton = useRef(null);
  const detail = snapshot.taskDetail?.taskId === task.taskId ? snapshot.taskDetail : null;
  return (
    <li className="dshdg-tree-round" data-dshdg-round={`${task.taskId ?? ''}`}>
      <div className="dshdg-tree-round-head">
        <span className="dshdg-faint dshdg-mono">{`第 ${round.round} 轮`}</span>
        <span>{task.title || task.taskId || '未记录标题'}</span>
        <Badge tone={outcome.tone}>{outcome.label}</Badge>
        <span className="dshdg-spacer" />
        {round.position === 'first' ? <span className="dshdg-faint">首轮</span> : <span className="dshdg-faint">整改轮次</span>}
        <button
          type="button"
          ref={detailButton}
          aria-expanded={detail !== null}
          data-dshdg-round-detail={task.taskId ?? ''}
          disabled={snapshot.taskDetailLoading === true}
          onClick={() => { void onOpen(task.taskId); }}
        >
          详情
        </button>
        <button
          type="button"
          className="dshdg-danger"
          data-dshdg-round-cancel={task.taskId ?? ''}
          disabled={!isCancellable(task.state)}
          onClick={() => { void store.cancelTask(task.taskId); }}
        >
          取消
        </button>
      </div>
      {detail ? null : (
        <p className="dshdg-hint">
          {[progress.headline, model, Number.isFinite(activityAt) ? `最近活动 ${formatTime(activityAt)}` : null].filter(Boolean).join(' · ')}
        </p>
      )}
      {typeof task.hostAcceptance?.note === 'string' && task.hostAcceptance.note !== ''
        ? <p className="dshdg-hint dshdg-note-preview">{`审查意见：${boundedText(task.hostAcceptance.note, 200)}`}</p>
        : null}
      {detail === null ? null : (
        <InlineTaskDetail store={store} task={detail} view={snapshot.taskDetailView} onClose={() => {
          store.closeTask();
          detailButton.current?.focus({ preventScroll: true });
        }} />
      )}
    </li>
  );
}

/**
 * One projected node: header, goals, completion, children and every chain round.
 *
 * Accessibility/behaviour choices that are load-bearing:
 *   * the expand/collapse control is a real `<button>` with `aria-expanded` and
 *     `aria-controls`, so it is reachable and operable by keyboard; Enter and Space
 *     both reach it through the native button behaviour;
 *   * the indented child list is a `<ul role="group">`, which is the structure a
 *     screen reader announces as a nested group;
 *   * nothing focuses itself on render, so a refresh cannot steal focus;
 *   * a `plan` node with no execution and no execution anywhere below it is drawn
 *     as unexecuted, and the page never labels it "done".
 * @param {object} props - `node`, `store`, `snapshot`, `collapsed`, `setCollapsed`,
 *   `expandedRounds`, `setExpandedRounds`, `onOpen`.
 * @returns {object} the node.
 */
function TaskTreeItem({ node, store, snapshot, collapsed, setCollapsed, expandedRounds, setExpandedRounds, onOpen, onArchive, forceOpen, cleanup }) {
  const children = Array.isArray(node.children) ? node.children : [];
  const key = node.nodeId;
  const open = forceOpen || !collapsed.has(key);
  const status = typeof node.nodeStatus === 'string' ? node.nodeStatus : 'unknown';
  const chains = chainsOfTreeNode(node);
  const orphanLabel = node.orphan === null || node.orphan === undefined
    ? null
    : (TREE_ORPHAN_LABELS[node.orphan.kind] ?? '关系不完整，暂列在此');
  const goal = typeof node.goalDescription === 'string' && node.goalDescription.trim() !== ''
    ? node.goalDescription.trim()
    : null;
  const completion = typeof node.completionSummary === 'string' && node.completionSummary.trim() !== ''
    ? node.completionSummary.trim()
    : null;
  const toggle = () => {
    const next = new Set(collapsed);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setCollapsed(next);
  };
  return (
    <li className="dshdg-tree-node" data-dshdg-tree-node={key} data-dshdg-node-kind={node.kind ?? 'unknown'}>
      <div className="dshdg-tree-row">
        <button
          type="button"
          className="dshdg-tree-toggle"
          data-dshdg-tree-toggle={key}
          aria-expanded={open}
          aria-controls={`dshdg-tree-children-${key}`}
          disabled={forceOpen}
          onClick={toggle}
        >
          {open ? '收起' : '展开'}
        </button>
        <span className="dshdg-tree-title">{treeNodeTitle(node)}</span>
        <Badge tone={TREE_STATUS_TONES[status] ?? 'off'}>{TREE_STATUS_LABELS[status] ?? status}</Badge>
        {node.kind === 'plan' && node.executed !== true
          ? <span className="dshdg-faint">尚未执行</span>
          : null}
        {node.kind === 'task' && node.standalone === true ? <span className="dshdg-faint">独立任务</span> : null}
        {node.childProgress?.total > 0 ? <span className="dshdg-faint">{`子任务 ${node.childProgress.total} · ${node.childProgress.accepted} 已通过`}</span> : null}
        {onArchive && !node.displayArchiveInherited && (node.displayArchived || status === 'accepted') ? (
          <button type="button" disabled={snapshot.loading?.displayArchive === true}
            onClick={() => { void onArchive(node, !node.displayArchived); }}>
            {node.displayArchived ? '恢复显示' : '归档'}
          </button>
        ) : null}
        {typeof node.roundCount === 'number' && node.roundCount > 0
          ? <span className="dshdg-faint">{`${node.roundCount} 轮`}</span>
          : null}
      </div>
      {orphanLabel === null ? null : <p className="dshdg-warn">{orphanLabel}</p>}
      {open ? (
        <div id={`dshdg-tree-children-${key}`} className="dshdg-tree-body">
          {goal === null ? null : <p className="dshdg-hint">{`目标：${boundedText(goal, 400)}`}</p>}
          {completion === null ? null : <p className="dshdg-hint">{`已完成：${boundedText(completion, 400)}`}</p>}
          {chains.map((chain) => <ChainRounds key={chain.chainId} chain={chain} store={store} snapshot={snapshot}
            onOpen={onOpen} expanded={expandedRounds.has(chain.chainId)} forceExpanded={forceOpen}
            cleanup={cleanup} onToggle={() => setExpandedRounds((old) => {
              const next = new Set(old);
              if (next.has(chain.chainId)) next.delete(chain.chainId);
              else next.add(chain.chainId);
              return next;
            })} />)}
          {children.length === 0 ? null : (
            <ul className="dshdg-tree-children" role="group" aria-label={`${treeNodeTitle(node)} 的子节点`}>
              {children.map((child) => (
                <TaskTreeItem
                  key={child.nodeId}
                  node={child}
                  store={store}
                  snapshot={snapshot}
                  collapsed={collapsed}
                  setCollapsed={setCollapsed}
                  expandedRounds={expandedRounds}
                  setExpandedRounds={setExpandedRounds}
                  onOpen={onOpen}
                  onArchive={onArchive}
                  forceOpen={forceOpen}
                  cleanup={cleanup}
                />
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </li>
  );
}

function TaskTreePanel({ store, snapshot, onOpen }) {
  const nav = useContext(SessionNavigation);
  const view = snapshot.tree ?? null;
  const [foldedProjects, setFoldedProjects] = useState(new Set());
  const [recordView, setRecordView] = useState('recent');
  const [collapsed, setCollapsed] = useState(() => new Set());
  const [expandedRounds, setExpandedRounds] = useState(() => new Set());
  const [projectKey, setProjectKey] = useState('');
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [fromDay, setFromDay] = useState('');
  const [toDay, setToDay] = useState('');
  const [archiveError, setArchiveError] = useState(null);
  // Selection mode. `cleanupSelection` maps a chain id to the EXACT task ids that
  // were ticked; `cleanupConfirm` opens the confirmation, which is the only place a
  // batch is sent. Leaving the mode (or cancelling) clears both.
  const [cleanupMode, setCleanupMode] = useState(false);
  const [cleanupSelection, setCleanupSelection] = useState({});
  const [cleanupConfirm, setCleanupConfirm] = useState(false);
  const [cleanupOptions, setCleanupOptions] = useState({
    archiveSessions: false,
    cleanPlans: false,
    cleanSlots: false,
  });
  const [emptyWsOpen, setEmptyWsOpen] = useState(false);
  const [emptyWsSelected, setEmptyWsSelected] = useState({});
  const [emptyWsConfirm, setEmptyWsConfirm] = useState(false);
  const [emptyWsOutcome, setEmptyWsOutcome] = useState(null);
  if (view === null) {
    return <p className="dshdg-faint" data-dshdg-tree-unavailable="">
      {snapshot.tasksError ? '任务树读取失败，下面显示已有记录。' : '当前宿主按列表显示任务。'}
    </p>;
  }
  const counts = view.counts ?? {};
  const canArchive = view.displayArchiveAvailable === true;
  const dateRange = { from: fromDay, to: toDay };
  const { groups, recent, archiveCount, dateError, dateRangeText } = projectTaskView(view, {
    projectKey, filter: canArchive ? filter : (filter === 'archive' ? 'all' : filter), search,
    selectedTaskId: snapshot.taskDetail?.taskId ?? null,
    dateRange,
  });
  // A reversed range is stated and NOT applied: the page keeps showing what it
  // showed before rather than answering a different question than the one asked.
  // The projection has already applied exactly the same rule to the same values.
  const rangeActive = dateError === null && (dateRange.from !== '' || dateRange.to !== '');
  const roots = recordView === 'recent'
    ? recent.map(({ chain, node }) => ({ nodeId: node.nodeId, kind: node.kind, chain }))
    : groups.flatMap((group) => group.roots);
  const candidates = cleanupCandidates({ roots });
  const canCleanup = view.cleanupAvailable === true && (view.counts?.taskChains ?? 0) > 0;
  const canSweepOrphans = view.cleanupAvailable === true && typeof store?.cleanupOrphans === 'function';
  const canPreviewEmptyWs = typeof store?.previewEmptyWorkspaces === 'function'
    && typeof store?.cleanupEmptyWorkspaces === 'function';
  const emptyWsPreviewBusy = snapshot.loading?.emptyWorkspacesPreview === true;
  const emptyWsCleanupBusy = snapshot.loading?.emptyWorkspacesCleanup === true;
  const emptyWsPreview = snapshot.emptyWorkspacesPreview ?? null;
  const emptyWsRemovable = Array.isArray(emptyWsPreview?.removable) ? emptyWsPreview.removable : [];
  const emptyWsRetained = Array.isArray(emptyWsPreview?.retained) ? emptyWsPreview.retained : [];
  const emptyWsSelectedIds = emptyWsRemovable
    .map((entry) => entry.workspaceId)
    .filter((id) => emptyWsSelected[id] === true);
  async function toggleEmptyWsPreview() {
    if (emptyWsOpen) {
      setEmptyWsOpen(false);
      setEmptyWsConfirm(false);
      return;
    }
    setEmptyWsOpen(true);
    setEmptyWsConfirm(false);
    setEmptyWsOutcome(null);
    const res = await store.previewEmptyWorkspaces();
    if (res?.ok && Array.isArray(res.preview?.removable)) {
      const nextSel = {};
      for (const entry of res.preview.removable) nextSel[entry.workspaceId] = true;
      setEmptyWsSelected(nextSel);
    }
  }
  async function confirmEmptyWsCleanup() {
    if (emptyWsCleanupBusy || emptyWsSelectedIds.length === 0) return;
    const res = await store.cleanupEmptyWorkspaces(emptyWsSelectedIds);
    if (res?.ok) {
      setEmptyWsOutcome(res.outcome ?? null);
      setEmptyWsSelected({});
      setEmptyWsConfirm(false);
    }
  }
  const cleanupActive = cleanupMode && canCleanup;
  const cleanupBusy = snapshot.loading?.cleanup === true;
  const orphanSweepBusy = snapshot.loading?.cleanupOrphans === true;
  const summary = cleanupSelectionSummary(cleanupSelection, candidates);
  const mayDelete = dateError === null && !cleanupBusy && summary.executable;
  function clearSelection() {
    setCleanupSelection({});
    setCleanupConfirm(false);
  }
  function applyPresetSelection(preset) {
    setCleanupSelection(selectCleanupCandidatesByPreset(candidates, preset));
    setCleanupConfirm(false);
  }
  function toggleCleanupOption(key) {
    setCleanupOptions((prev) => ({ ...prev, [key]: !prev[key] }));
    setCleanupConfirm(false);
  }
  async function runOrphanSweep() {
    if (orphanSweepBusy || cleanupBusy) return;
    await store.cleanupOrphans({ hostWorkspaces: nav?.workspaces });
  }
  const updateFilter = (setter) => (event) => {
    setter(event.target.value);
    clearSelection();
    store.closeTask();
  };
  const clearDays = () => {
    setFromDay('');
    setToDay('');
    clearSelection();
    store.closeTask();
  };
  async function archive(node, archived) {
    setArchiveError(null);
    const result = await store.setDisplayArchive(node.nodeId, archived);
    if (!result.ok) setArchiveError(describeError(result.error));
    else if (archived && snapshot.taskDetail) store.closeTask();
  }
  function leaveCleanup() {
    setCleanupMode(false);
    clearSelection();
    setCleanupOptions({ archiveSessions: false, cleanPlans: false, cleanSlots: false });
  }
  function onToggleChain(candidate) {
    setCleanupSelection((old) => toggleCleanupSelection(old, withSelectionState(candidate, old[candidate.chainId])));
    setCleanupConfirm(false);
  }
  async function confirmCleanup() {
    if (!mayDelete) return;
    const result = await store.cleanupTasks(cleanupSelection, {
      ...cleanupOptions,
      hostWorkspaces: nav?.workspaces,
    });
    if (result.ok) leaveCleanup();
    setCleanupConfirm(false);
  }
  const cleanup = cleanupActive ? { active: true, selection: cleanupSelection, candidates, onToggle: onToggleChain } : null;
  function changeView(next) {
    if (recordView === next) return;
    setRecordView(next);
    clearSelection();
    store.closeTask();
  }
  /**
   * A 最近任务 row was just expanded: read ITS most recent round through the same
   * `store.openTask` every other 详情 entry uses, so the row's detail block shows the
   * existing `TaskDetail` — including the existing 打开会话 control and the rounds a
   * continuation chain has. A collapsed row reads nothing.
   * @param {object} chain - the row's execution chain.
   * @returns {void}
   */
  function openRecentDetail(chain) {
    const rounds = Array.isArray(chain?.rounds) ? chain.rounds : [];
    const latest = rounds[rounds.length - 1];
    const taskId = latest?.taskId;
    if (typeof taskId === 'string' && taskId !== '') void store.openTask(taskId);
  }
  function renderRecordDetails({ chain, node, archiveInherited }) {
    const mayArchive = canArchive && node.kind === 'task' && !archiveInherited
      && (node.displayArchived || chain.nodeStatus === 'accepted');
    return (
      <div className="dshdg-record-detail">
        {chain.goalDescription ? <p className="dshdg-hint">{'目标：' + boundedText(chain.goalDescription, 400)}</p> : null}
        {chain.completionSummary ? <p className="dshdg-hint">{'已完成：' + boundedText(chain.completionSummary, 400)}</p> : null}
        {/* The chain's rounds, newest LAST round first so 打开会话 is in reach without
            scrolling past every older round; the row above already shows the count. */}
        <ChainRounds chain={chain} store={store} snapshot={snapshot} onOpen={onOpen} forceExpanded newestFirst />
        {mayArchive ? (
          <button type="button" disabled={snapshot.loading?.displayArchive === true}
            onClick={() => { void archive(node, !node.displayArchived); }}>
            {node.displayArchived ? '恢复显示' : '归档'}
          </button>
        ) : null}
      </div>
    );
  }
  return (
    <section className="dshdg-card" aria-labelledby="dshdg-tree-title" data-dshdg-task-tree="">
      <div className="dshdg-row">
        <h3 id="dshdg-tree-title">任务中心</h3>
        <span className="dshdg-spacer" />
        <div className="dshdg-record-views" role="group" aria-label="显示方式">
          <button type="button" aria-pressed={recordView === 'recent'} onClick={() => changeView('recent')} data-dshdg-record-view="recent">
            最近任务
          </button>
          <button type="button" aria-pressed={recordView === 'tree'} onClick={() => changeView('tree')} data-dshdg-record-view="tree">
            按仓库
          </button>
        </div>
        {canPreviewEmptyWs ? (
          <button
            type="button"
            data-dshdg-empty-ws-toggle=""
            aria-pressed={emptyWsOpen}
            disabled={emptyWsPreviewBusy || emptyWsCleanupBusy || cleanupBusy}
            title="预览已核实为空的隔离工作区登记（仅移除 DSH 侧栏登记，绝不删除磁盘文件、源仓、执行环境缓存、任务记录或任何对话）"
            onClick={() => { void toggleEmptyWsPreview(); }}
          >
            {emptyWsPreviewBusy ? '正在扫描空工作区…' : (emptyWsOpen ? '收起空工作区登记' : '移除空工作区登记')}
          </button>
        ) : null}
        {canSweepOrphans ? (
          <button
            type="button"
            data-dshdg-cleanup-orphans=""
            disabled={orphanSweepBusy || cleanupBusy}
            title="归档任务记录已删除的派工对话，并移除已清空的 TaskBridge 派工工作区分组（绝不触碰共享工作区与源码）"
            onClick={() => { void runOrphanSweep(); }}
          >
            {orphanSweepBusy ? '正在清理残留…' : '清理残留派工对话'}
          </button>
        ) : null}
        {canCleanup ? (
          <button
            type="button"
            className={cleanupActive ? 'dshdg-danger' : undefined}
            data-dshdg-cleanup-toggle=""
            aria-pressed={cleanupActive}
            disabled={cleanupBusy || (!cleanupActive && dateError !== null)}
            onClick={() => {
              if (cleanupActive) leaveCleanup();
              else {
                setCleanupMode(true);
                setCleanupConfirm(false);
              }
            }}
          >
            {cleanupActive ? '退出清理' : '清理记录'}
          </button>
        ) : null}
      </div>
      <div className="dshdg-tree-filters">
        <label>项目<select value={projectKey} onChange={updateFilter(setProjectKey)}>
          <option value="">所有项目</option>
          {view.projects.map((p) => <option key={p.projectKey} value={p.projectKey}>{p.shortPath ? `${p.name} · ${p.shortPath}` : p.name}</option>)}
        </select></label>
        <label>状态<select value={filter} onChange={updateFilter(setFilter)}>
          <option value="all">全部</option>
          <option value="attention">需要处理</option>
          <option value="active">执行中</option>
          <option value="done">已完成</option>
          {canArchive ? <option value="archive">{`已归档（${archiveCount}）`}</option> : null}
        </select></label>
        <label>搜索<input type="search" value={search} onChange={updateFilter(setSearch)} placeholder="项目、标题或任务编号" /></label>
        <label>创建日期（起）<input type="date" value={fromDay} data-dshdg-tree-day-from="" max={toDay === '' ? undefined : toDay}
          aria-invalid={dateError !== null} onChange={updateFilter(setFromDay)} /></label>
        <label>创建日期（止）<input type="date" value={toDay} data-dshdg-tree-day-to="" min={fromDay === '' ? undefined : fromDay}
          aria-invalid={dateError !== null} onChange={updateFilter(setToDay)} /></label>
        <span className="dshdg-tree-day-actions">
          <button type="button" data-dshdg-tree-day-clear="" disabled={!rangeActive && dateError === null}
            onClick={clearDays}>清除日期</button>
        </span>
      </div>
      <p className="dshdg-hint" data-dshdg-tree-day-hint="">
        {rangeActive
          ? `按创建日期筛选：${dateRangeText.from ?? '不限'} 至 ${dateRangeText.to ?? '不限'}（两端都含当天；任一整改轮次创建于该范围时保留整条链）`
          : '按创建日期筛选：可只填开始或结束日期。两端相同时查询当天。'}
      </p>
      {dateError === null ? null : <p className="dshdg-warn" role="alert" data-dshdg-tree-day-error="">{`${dateError}。日期筛选未生效，任务树仍按其它条件显示。`}</p>}
      {filter === 'archive' ? <p className="dshdg-hint">归档只影响任务的显示。会话和历史仍按原规则保留。</p> : null}
      {view.displayArchiveError ? <p className="dshdg-warn" role="alert">归档记录暂不可读，已显示全部任务。</p> : null}
      {archiveError ? <p className="dshdg-warn" role="alert">{`更新归档失败。${archiveError}`}</p> : null}
      {view.cleanupError && view.cleanupError !== 'CLEANUP_UNAVAILABLE' ? (
        <p className="dshdg-warn" role="alert">清理状态暂不可用，任务树照常显示。</p>
      ) : null}
      {emptyWsOpen ? (
        <div className="dshdg-cleanup-bar" data-dshdg-empty-ws-panel="">
          <div className="dshdg-row">
            <strong>空工作区登记预览</strong>
            <span className="dshdg-spacer" />
            <button
              type="button"
              data-dshdg-empty-ws-refresh=""
              disabled={emptyWsPreviewBusy || emptyWsCleanupBusy}
              onClick={() => { void store.previewEmptyWorkspaces(); setEmptyWsConfirm(false); }}
            >
              重新扫描
            </button>
          </div>
          <p className="dshdg-hint">
            仅列出已核实由 TaskBridge 新建且完全为空（无活跃对话、无归档对话、无活动租约、无保留任务引用）的隔离工作区登记。移除登记绝不删除磁盘目录、源仓、槽位缓存、Store、Git 元数据、任务记录或任何对话。
          </p>
          {snapshot.emptyWorkspacesError ? (
            <p className="dshdg-warn" role="alert">{snapshot.emptyWorkspacesError}</p>
          ) : null}
          {emptyWsPreview && emptyWsPreview.snapshotAvailable === false ? (
            <p className="dshdg-warn" role="alert">{emptyWsPreview.reasonLabel ?? '当前无法读取完整的 DSH 工作区快照，暂不清理。'}</p>
          ) : null}
          {emptyWsPreview && emptyWsPreview.snapshotAvailable !== false ? (
            <>
              {emptyWsRemovable.length === 0 ? (
                <p className="dshdg-faint" data-dshdg-empty-ws-none="">当前没有可移除的空隔离工作区登记。</p>
              ) : (
                <div data-dshdg-empty-ws-removable="">
                  {emptyWsRemovable.map((entry) => (
                    <label key={entry.workspaceId} className="dshdg-row" style={{ gap: '8px', marginBottom: '4px' }}>
                      <input
                        type="checkbox"
                        checked={emptyWsSelected[entry.workspaceId] === true}
                        disabled={emptyWsCleanupBusy}
                        onChange={(event) => {
                          setEmptyWsSelected((prev) => ({ ...prev, [entry.workspaceId]: event.target.checked }));
                          setEmptyWsConfirm(false);
                        }}
                      />
                      <span>
                        <strong>{entry.title || entry.workspaceId}</strong>
                        {entry.path ? <span className="dshdg-faint">{` · ${entry.path}`}</span> : null}
                      </span>
                    </label>
                  ))}
                  <div className="dshdg-row" style={{ marginTop: '8px' }}>
                    {!emptyWsConfirm ? (
                      <button
                        type="button"
                        className="dshdg-danger"
                        data-dshdg-empty-ws-confirm-step=""
                        disabled={emptyWsCleanupBusy || emptyWsSelectedIds.length === 0}
                        onClick={() => setEmptyWsConfirm(true)}
                      >
                        {`移除所选 ${emptyWsSelectedIds.length} 个空工作区登记`}
                      </button>
                    ) : (
                      <>
                        <span className="dshdg-warn">
                          {`确认仅移除 ${emptyWsSelectedIds.length} 个空工作区登记？（不动磁盘、源仓、任务记录与对话）`}
                        </span>
                        <button
                          type="button"
                          className="dshdg-danger"
                          data-dshdg-empty-ws-execute=""
                          disabled={emptyWsCleanupBusy}
                          onClick={() => { void confirmEmptyWsCleanup(); }}
                        >
                          {emptyWsCleanupBusy ? '正在移除…' : '确认移除'}
                        </button>
                        <button
                          type="button"
                          disabled={emptyWsCleanupBusy}
                          onClick={() => setEmptyWsConfirm(false)}
                        >
                          取消
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
              {emptyWsRetained.length > 0 ? (
                <details style={{ marginTop: '8px' }} data-dshdg-empty-ws-retained="">
                  <summary className="dshdg-faint">{`保留原位的工作区（${emptyWsRetained.length} 个）`}</summary>
                  <ul className="dshdg-hint" style={{ marginTop: '4px', paddingLeft: '18px' }}>
                    {emptyWsRetained.map((entry) => (
                      <li key={entry.workspaceId}>
                        {`${entry.title || entry.workspaceId}：${entry.reasonLabel ?? entry.reason}`}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </>
          ) : null}
          {emptyWsOutcome ? (
            <p className="dshdg-hint" data-dshdg-empty-ws-outcome="">
              {`本次结果：已移除 ${emptyWsOutcome.removed?.length ?? 0} 个，跳过 ${emptyWsOutcome.skipped?.length ?? 0} 个，失败 ${emptyWsOutcome.failed?.length ?? 0} 个。`}
            </p>
          ) : null}
        </div>
      ) : null}
      {cleanupActive ? (
        <div className="dshdg-cleanup-bar" data-dshdg-cleanup-bar="">
          <p className="dshdg-hint" data-dshdg-cleanup-counts="">
            {`已选 ${summary.chains} 条执行链 / 共 ${summary.rounds} 轮`}
          </p>
          <div className="dshdg-row" data-dshdg-cleanup-presets="">
            <span className="dshdg-hint">快捷选择（当前筛选视图）：</span>
            <button
              type="button"
              data-dshdg-cleanup-preset="all"
              disabled={cleanupBusy}
              onClick={() => applyPresetSelection('all')}
            >
              全选可清理
            </button>
            <button
              type="button"
              data-dshdg-cleanup-preset="accepted"
              disabled={cleanupBusy}
              onClick={() => applyPresetSelection('accepted')}
            >
              全选已审查通过
            </button>
            <button
              type="button"
              data-dshdg-cleanup-preset="failed-cancelled"
              disabled={cleanupBusy}
              onClick={() => applyPresetSelection('failed-cancelled')}
            >
              全选已失败/已取消
            </button>
          </div>
          <div className="dshdg-cleanup-options" data-dshdg-cleanup-options="">
            <label className="dshdg-check">
              <input
                type="checkbox"
                data-dshdg-cleanup-opt="archiveSessions"
                checked={cleanupOptions.archiveSessions}
                disabled={cleanupBusy}
                onChange={() => toggleCleanupOption('archiveSessions')}
              />
              <span>同时归档对应的 DSH 派工对话（空掉的 TaskBridge 派工工作区分组也会从侧栏移除，不影响磁盘文件与你自己的普通对话）</span>
            </label>
            <label className="dshdg-check">
              <input
                type="checkbox"
                data-dshdg-cleanup-opt="cleanPlans"
                checked={cleanupOptions.cleanPlans}
                disabled={cleanupBusy}
                onChange={() => toggleCleanupOption('cleanPlans')}
              />
              <span>同时清理已无关联任务的空规划节点</span>
            </label>
            <label className="dshdg-check">
              <input
                type="checkbox"
                data-dshdg-cleanup-opt="cleanSlots"
                checked={cleanupOptions.cleanSlots}
                disabled={cleanupBusy}
                onChange={() => toggleCleanupOption('cleanSlots')}
              />
              <span>同时删除已空闲的关联隔离槽位目录（仅删隔离副本槽位，绝不触碰源码仓；有保留任务或租用中自动跳过）</span>
            </label>
          </div>
          {cleanupConfirm ? null : <p className="dshdg-warn">{cleanupWarningText()}</p>}
          {Object.keys(cleanupSelection).length === 0 ? null : summary.problems.map((problem) => (
            <p className="dshdg-warn" role="alert" key={problem} data-dshdg-cleanup-problem="">{problem}</p>
          ))}
          {cleanupConfirm ? (
            <div className="dshdg-row" data-dshdg-cleanup-confirm-dialog="" role="alertdialog" aria-label="确认永久删除记录">
              <span>
                {cleanupConfirmText(summary, cleanupOptions)}
              </span>
              <button
                type="button"
                className="dshdg-danger"
                data-dshdg-cleanup-confirm=""
                disabled={!mayDelete}
                onClick={() => { void confirmCleanup(); }}
              >
                {snapshot.loading?.cleanup === true ? '正在删除…' : '确认删除'}
              </button>
              <button type="button" data-dshdg-cleanup-cancel="" disabled={cleanupBusy} onClick={() => setCleanupConfirm(false)}>取消</button>
            </div>
          ) : (
            <div className="dshdg-row">
              <button
                type="button"
                className="dshdg-danger"
                data-dshdg-cleanup-review=""
                disabled={!mayDelete}
                onClick={() => setCleanupConfirm(true)}
              >
                下一步：确认删除
              </button>
              <button type="button" data-dshdg-cleanup-reset="" onClick={clearSelection}>
                清空选择
              </button>
            </div>
          )}
        </div>
      ) : null}
      {recordView === 'recent' ? (
        <TaskRecordsTable records={recent} hasPlans={counts.planNodes > 0} hasRecords={counts.taskChains > 0}
          cleanup={cleanup} cleanupBusy={cleanupBusy} renderDetails={renderRecordDetails} onToggleExpand={openRecentDetail} />
      ) : groups.length === 0 ? (
        <p className="dshdg-faint" data-dshdg-tree-empty="">{view.roots.length === 0 ? '还没有规划节点或执行记录。' : '没有符合当前条件的任务。'}</p>
      ) : groups.map((group) => (
        <section className="dshdg-tree-project" key={group.projectKey} data-dshdg-project={group.projectKey}>
          <h4><button type="button" aria-expanded={!foldedProjects.has(group.projectKey)}
            onClick={() => setFoldedProjects(previous => {
              const next = new Set(previous);
              if (!next.delete(group.projectKey)) next.add(group.projectKey);
              return next;
            })}>
            {foldedProjects.has(group.projectKey) ? '▸ ' : '▾ '}{group.name} {group.shortPath ? <small>{group.shortPath}</small> : null}
          </button></h4>
          <p className="dshdg-hint">{`任务 ${group.count.total} · 需要处理 ${group.count.attention}`}</p>
          <ul className="dshdg-tree-roots" hidden={foldedProjects.has(group.projectKey)}>
            {group.roots.map((node) => <TaskTreeItem key={node.nodeId} node={node} store={store} snapshot={snapshot}
              collapsed={collapsed} setCollapsed={setCollapsed} expandedRounds={expandedRounds} setExpandedRounds={setExpandedRounds}
              onOpen={onOpen} onArchive={canArchive ? archive : null}
              forceOpen={search.trim() !== '' || filter !== 'all' || rangeActive || cleanupActive}
              cleanup={cleanup} />)}
          </ul>
        </section>
      ))}
    </section>
  );
}

function TasksPanel({ store, snapshot }) {
  const tasks = snapshot.tasks ?? [];
  const detail = snapshot.taskDetail;
  const plan = useTaskAutoRefresh({ store, snapshot });
  const liveCount = tasks.filter(isLiveTask).length;
  const detailRef = useRef(null);
  /**
   * Open one task's detail from ANYWHERE in this panel (tree round, flat row, note).
   *
   * One handler for every entry point, so the tree cannot grow a second, subtly
   * different way of opening a task. It is the store's existing action: the same
   * request, the same refusal reporting, the same focus/scroll counter.
   * @param {string} taskId - stable task identity from the projection.
   * @returns {void}
   */
  const openTask = useCallback((taskId) => {
    if (typeof taskId !== 'string' || taskId === '') return;
    void store.openTask(taskId);
  }, [store]);
  const treeView = snapshot.tree ?? null;
  const flatOnly = treeView === null;
  // The dependency is the count of SUCCESSFUL opens, not the task object: a background
  // list refresh recomposes `taskDetail` (same task, merged row) and must NOT steal the
  // operator's focus. A first open, a repeat open of the SAME task and a switch to a
  // DIFFERENT task each bump the counter, so each one focuses and scrolls.
  const detailView = snapshot.taskDetailView ?? 0;
  useLayoutEffect(() => {
    if (detailView === 0 || !flatOnly) return;
    const node = detailRef.current;
    if (node === null || node === undefined) return;
    try {
      node.focus({ preventScroll: true });
    } catch {
      // A non-focusable environment (or a test double) is not a reason to break render.
    }
    try {
      node.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    } catch {
      // Scrolling is best-effort; focus already moved the operator's reading point.
    }
  }, [detailView, flatOnly]);
  const changing = hasChangingRecords([
    ...tasks,
    ...(detail === null || detail === undefined ? [] : [detail]),
  ]);
  return (
    <div className="dshdg-panel">
      <div className="dshdg-row">
        <p className="dshdg-muted">这里只记录执行事实。执行完成不等于被接受：“等待宿主审查”要由宿主端单独给出结论。</p>
        <span className="dshdg-spacer" />
        <span className="dshdg-hint" data-dshdg-refresh-hint="">
          {changing !== true
            ? '当前没有会变化的记录。页面打开且可见时，每 15 秒只读检查一次，新派发的任务会自动出现；切回本页会立即刷新。'
            : `${liveCount > 0 ? `有 ${liveCount} 个进行中的任务；` : ''}有记录可能变化（待审或结论保存中），页面可见时每 5 秒只读刷新一次（不调用模型）。`}
        </span>
        <button type="button" disabled={snapshot.loading?.tasks === true} onClick={() => { void store.refreshTasks('manual'); }}>
          {snapshot.loading?.tasks === true ? '读取中…' : '刷新'}
        </button>
      </div>
      {plan.refreshError !== null && plan.refreshError !== undefined ? (
        <p className="dshdg-warn">
          自动刷新失败（{String(plan.refreshError)}），下面仍是上次读取的内容；可点“刷新”重试。
        </p>
      ) : null}
      {/* A read that FAILED is stated once, here, right above what it could not
          refresh. It is separate from "no records": an empty list must never stand in
          for a refused read. */}
      {snapshot.tasksError !== null && snapshot.tasksError !== undefined ? (
        <p className="dshdg-warn" role="alert" data-dshdg-tasks-error="">
          {`读取任务记录失败：${describeError(snapshot.tasksError)}。下面仍是上次读取的内容，可能已经过时；可点“刷新”重试。`}
        </p>
      ) : null}
      {snapshot.taskDetailError !== null && snapshot.taskDetailError !== undefined ? (
        <p className="dshdg-warn" role="alert">
          {`打开任务详情失败：${describeError(snapshot.taskDetailError)}。可再点一次“详情”重试。`}
        </p>
      ) : null}
      {detail === null && snapshot.taskDetailLoading === true ? (
        <p className="dshdg-hint" role="status">正在读取任务详情…</p>
      ) : null}
      {/* Legacy hosts keep the list's original detail presentation. */}
      {detail === null || !flatOnly ? null : (
        <div
          ref={detailRef}
          tabIndex={-1}
          data-dshdg-task-detail=""
          aria-label="任务详情"
        >
          <TaskDetail store={store} task={detail} />
        </div>
      )}
      <TaskTreePanel store={store} snapshot={snapshot} onOpen={openTask} />
      <IsolationCleanupCard store={store} snapshot={snapshot} />
      {flatOnly && tasks.length === 0 ? <p className="dshdg-faint">还没有任务记录。</p> : null}
      {flatOnly ? (
        <div className="dshdg-list" data-dshdg-flat-list="">
          {tasks.map((task) => {
            const progress = taskProgress(task);
            // The ONE headline for this task: it already reflects a recorded review, so
            // the raw state label can never sit next to a "审查通过" badge contradicting it.
            const outcome = taskOutcome(task);
            // Only a phase that says something DIFFERENT is shown (a live run); a finished
            // or reviewed task would otherwise repeat its own headline.
            const phase = outcome.phaseLabel;
            return (
              <div className="dshdg-item" key={task.taskId}>
                <div className="dshdg-item-head">
                  <span>{task.title || task.taskId}</span>
                  <Badge tone={outcome.tone}>
                    {outcome.label}
                  </Badge>
                  {phase === null ? null : <Badge tone={progress.tone}>{phase}</Badge>}
                  <span className="dshdg-mono dshdg-faint">
                    {task.config?.worker?.model ?? task.effective?.worker?.model ?? '—'}
                    {' / '}
                    {task.config?.worker?.reasoningEffort ?? task.effective?.worker?.reasoningEffort ?? '不指定'}
                  </span>
                  <span className="dshdg-spacer" />
                  <span className="dshdg-faint">{formatTime(task.createdAt)}</span>
                  <button
                    type="button"
                    disabled={snapshot.taskDetailLoading === true}
                    onClick={() => openTask(task.taskId)}
                  >
                    {snapshot.taskDetailLoading === true && snapshot.taskDetail?.taskId !== task.taskId
                      ? '读取中…'
                      : '详情'}
                  </button>
                  <button
                    type="button"
                    className="dshdg-danger"
                    disabled={!isCancellable(task.state)}
                    onClick={() => { void store.cancelTask(task.taskId); }}
                  >
                    取消
                  </button>
                </div>
                <p className="dshdg-hint">{progress.headline}</p>
                <TaskListNote task={task} onOpen={() => openTask(task.taskId)} />
              </div>
            );
          })}
        </div>
      ) : null}
      <p className="dshdg-faint">{`状态集合：${TASK_STATES.map(taskStateLabel).join(' / ')}`}</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Codex integration
// ---------------------------------------------------------------------------

/**
 * One target row: a single fact, with its own badge.
 *
 * The three targets are separate rows because they are separate facts. The page
 * must never let an operator read "agent installed" as "delegation authorized".
 * @param {object} props - `view`, a value from `codexTargetView`.
 * @returns {object} the row.
 */
function CodexTargetRow({ view }) {
  const paths = Array.isArray(view.paths) ? view.paths : [];
  return (
    <div className="dshdg-item">
      <div className="dshdg-item-head">
        <strong>{view.label}</strong>
        <Badge tone={view.tone}>{view.detail}</Badge>
        <span className="dshdg-spacer" />
        <span className="dshdg-mono dshdg-faint">{paths[0] ?? ''}</span>
      </div>
      {paths.length > 1 ? <p className="dshdg-mono dshdg-faint">{paths.slice(1).join('；')}</p> : null}
    </div>
  );
}

/**
 * The Codex integration card.
 *
 * Only explicit clicks write anything: `install` / `repair` / `remove` are the
 * plugin's own buttons and nothing else in `init()` or a save calls them. The card
 * also states, in the panel itself, what Codex has to do afterwards (reload) and
 * that the plugin does not claim any particular `@`-selection behaviour for a Codex
 * surface.
 * @param {object} props - `store`, `snapshot`.
 * @returns {object} the card.
 */
function CodexPanel({ store, snapshot }) {
  const codex = snapshot.codex ?? null;
  const error = snapshot.codexError ?? null;
  const busy = snapshot.loading?.codexAction === true;
  const refreshing = snapshot.loading?.codexStatus === true;
  const agentView = codexTargetView(codex, null, 'agent');
  const mcpView = codexTargetView(codex, null, 'mcp');
  // The switch is reported from the delegation posture the page already reads. It
  // is displayed here so "files installed" is never confused with "dispatch allowed";
  // this card never turns it on.
  const switchAuthorized = snapshot.status?.delegation?.authorized === true
    || snapshot.settings?.delegationEnabled === true;
  const switchView = codexTargetView(codex, { authorized: switchAuthorized }, 'switch');
  const ready = codex?.ready === true;
  const notes = Array.isArray(codex?.notes) ? codex.notes : [];
  const disabled = busy || refreshing || codex === null;
  return (
    <section className="dshdg-card" aria-labelledby="dshdg-codex-title">
      <div className="dshdg-row">
        <h3 id="dshdg-codex-title">Codex 集成（技能 Skill + MCP）</h3>
        <span className="dshdg-spacer" />
        <Badge tone={ready ? 'on' : 'off'}>{ready ? '已就绪' : '未就绪'}</Badge>
      </div>
      <p className="dshdg-muted">
        {'点下面的按钮，把原生技能 '}
        <span className="dshdg-mono">skills/dsh-taskbridge/SKILL.md</span>
        {' 及同目录规则附页 '}
        <span className="dshdg-mono">rules-reference-*.md</span>
        {' 装进 Codex 目录，并在 Codex 的 '}
        <span className="dshdg-mono">config.toml</span>
        {' 里登记本插件的 stdio MCP 服务（全套 10 个 delegate_* 工具：delegate_status / delegate_preflight / delegate_plan / delegate_submit / delegate_wait / delegate_decision / delegate_question_answer / delegate_result / delegate_review / delegate_cancel）。'
          + '首次安装只会由你点击触发：打开本页、安装或升级本插件都不会自动创建技能文件或 MCP 条目。'
          + '若目录里存在早期版本写入且未经你改动的旧子智能体文件（agents/dsh-taskbridge.toml / agents/dsh-delegate.toml），'
          + '插件会在升级或安装时自动迁移为原生技能并安全移除旧文件；你手动改过的旧文件会原样保留不删。'
          + '已经安装过的情况下，插件下次启动也会把本插件自己写入的过期托管 MCP 条目就地更新（例如补上 tool_timeout_sec），'
          + '不触碰非托管条目或 Codex 的其他设置。'}
      </p>
      {error === null ? null : <p className="dshdg-fail">{error}</p>}
      {codex === null ? (
        <p className="dshdg-faint">正在读取 Codex 状态…</p>
      ) : (
        <>
          <p className="dshdg-faint">
            {'Codex 目录：'}
            <span className="dshdg-mono">{String(codex.codexHome ?? '')}</span>
            {'（设置环境变量 CODEX_HOME 可改到别处）'}
          </p>
          <div className="dshdg-list" data-dshdg-codex-targets="">
            <CodexTargetRow view={agentView} />
            <CodexTargetRow view={mcpView} />
            <CodexTargetRow view={switchView} />
          </div>
          {codex.mcp?.state === 'outdated' ? (
            <p className="dshdg-hint" data-dshdg-codex-drift="">
              {'这个托管 MCP 条目已经过期：'}
              {codexMcpDriftText(codex.mcp)}
              {'。插件下次启动会自动在原地更新；也可以点上面的「安装 / 更新 TaskBridge 技能」。'}
            </p>
          ) : null}
          {notes.length === 0 ? null : (
            <ul className="dshdg-hint">
              {notes.map((note) => <li key={note.code}>{note.text}</li>)}
            </ul>
          )}
          <div className="dshdg-row">
            <button type="button" disabled={busy || refreshing} onClick={() => { void store.refreshCodexStatus(); }}>
              {refreshing ? '读取中…' : '刷新状态'}
            </button>
            <button type="button" className="dshdg-primary" disabled={disabled} onClick={() => { void store.runCodexAction('install'); }}>
              {busy ? '处理中…' : '安装 / 更新 TaskBridge 技能'}
            </button>
            <button type="button" disabled={disabled} onClick={() => { void store.runCodexAction('repair'); }}>
              仅修复 MCP 配置
            </button>
            <button type="button" className="dshdg-danger" disabled={disabled} onClick={() => { void store.runCodexAction('remove'); }}>
              移除插件托管项
            </button>
          </div>
          {snapshot.codexOutcome === null || snapshot.codexOutcome === undefined
            ? null
            : <p className="dshdg-hint">{describeCodexOutcome(snapshot.codexOutcome)}</p>}
        </>
      )}
      <p className="dshdg-hint">
        {'安装后需要让 Codex 重新载入：新开会话或重启 Codex，才会读到新的原生技能和 MCP 条目。'
          + 'Codex 会话在明确指派时（例如 $dsh-taskbridge 或明确要求交给 DSH / TaskBridge）会按技能规则由当前会话直接调用 delegate_submit 与单链 delegate_wait（利用 tool_timeout_sec = 3660 静默长等，不再派生子智能体并做 wait_agent 短轮询）。'
          + '技能只在明确指派时派发任务，并在提交前先检查上面的本机调用开关；本页不会替你打开该开关。'
          + '请勿在 DSH Desktop 的「连接器 / MCP 服务」里将 Codex 的 dsh-delegate（或任何指向本插件的 MCP 入口）反向导入并启用，否则执行端可能看到宿主派工工具。'
          + '同名的自定义技能文件或你手动改过的旧 agents/*.toml 都会被保留而不被覆盖或删除；没有本插件托管标记注释的同名 MCP 条目也视为你自己写的，不会被覆盖或删除。'}
      </p>
    </section>
  );
}

/**
 * The Antigravity integration card: manages the self-contained plugin bundle under
 * `<ANTIGRAVITY_CONFIG_DIR>/plugins/dsh-taskbridge/` without touching global config.
 * @param {object} props - `store`, `snapshot`.
 * @returns {object} the card.
 */
function AntigravityPanel({ store, snapshot }) {
  const antigravity = snapshot.antigravity ?? null;
  const error = snapshot.antigravityError ?? null;
  const busy = snapshot.loading?.antigravityAction === true;
  const refreshing = snapshot.loading?.antigravityStatus === true;
  const pluginView = antigravityTargetView(antigravity, null, 'plugin');
  const mcpView = antigravityTargetView(antigravity, null, 'mcp');
  const switchAuthorized = snapshot.status?.delegation?.authorized === true
    || snapshot.settings?.delegationEnabled === true;
  const switchView = antigravityTargetView(antigravity, { authorized: switchAuthorized }, 'switch');
  const ready = antigravity?.ready === true;
  const notes = Array.isArray(antigravity?.notes) ? antigravity.notes : [];
  const disabled = busy || refreshing || antigravity === null;
  return (
    <section className="dshdg-card" aria-labelledby="dshdg-antigravity-title">
      <div className="dshdg-row">
        <h3 id="dshdg-antigravity-title">Antigravity 集成（插件包 + Skill + 子智能体 + MCP）</h3>
        <span className="dshdg-spacer" />
        <Badge tone={ready ? 'on' : 'off'}>{ready ? '已就绪' : '未就绪'}</Badge>
      </div>
      <p className="dshdg-muted">
        {'点下面的按钮，把独立的 TaskBridge 插件装进 Antigravity 插件目录（'}
        <span className="dshdg-mono">plugins/dsh-taskbridge/</span>
        {'），内含 '}
        <span className="dshdg-mono">plugin.json</span>
        {'、按需加载的 '}
        <span className="dshdg-mono">skills/dsh-taskbridge/SKILL.md</span>
        {'、只读后台等待与控制包装（'}
        <span className="dshdg-mono">bin/wait.*</span>
        {' / '}
        <span className="dshdg-mono">bin/control.*</span>
        {'）、兜底子智能体 '}
        <span className="dshdg-mono">agents/dsh-taskbridge.md</span>
        {' 以及插件内独立 '}
        <span className="dshdg-mono">mcp_config.json</span>
        {'。不会修改 Antigravity 全局 '}
        <span className="dshdg-mono">mcp_config.json</span>
        {' 或 '}
        <span className="dshdg-mono">config.json</span>
        {'。首次安装只会由你点击触发；已安装且未被手动修改的文件会在插件升级后自动刷新。'}
      </p>
      {error === null ? null : <p className="dshdg-fail">{error}</p>}
      {antigravity === null ? (
        <p className="dshdg-faint">正在读取 Antigravity 状态…</p>
      ) : (
        <>
          <p className="dshdg-faint">
            {'Antigravity 配置目录：'}
            <span className="dshdg-mono">{String(antigravity.antigravityHome ?? '')}</span>
            {'（设置环境变量 ANTIGRAVITY_CONFIG_DIR 可改到别处）'}
          </p>
          <div className="dshdg-list" data-dshdg-antigravity-targets="">
            <CodexTargetRow view={pluginView} />
            <CodexTargetRow view={mcpView} />
            <CodexTargetRow view={switchView} />
          </div>
          {notes.length === 0 ? null : (
            <ul className="dshdg-hint">
              {notes.map((note) => <li key={note.code}>{note.text}</li>)}
            </ul>
          )}
          <div className="dshdg-row">
            <button type="button" disabled={busy || refreshing} onClick={() => { void store.refreshAntigravityStatus(); }}>
              {refreshing ? '读取中…' : '刷新状态'}
            </button>
            <button type="button" className="dshdg-primary" disabled={disabled} onClick={() => { void store.runAntigravityAction('install'); }}>
              {busy ? '处理中…' : '安装 / 更新 Antigravity 插件'}
            </button>
            <button type="button" disabled={disabled} onClick={() => { void store.runAntigravityAction('repair'); }}>
              仅修复 MCP 配置
            </button>
            <button type="button" className="dshdg-danger" disabled={disabled} onClick={() => { void store.runAntigravityAction('remove'); }}>
              移除插件托管项
            </button>
          </div>
          {snapshot.antigravityOutcome === null || snapshot.antigravityOutcome === undefined
            ? null
            : <p className="dshdg-hint">{describeAntigravityOutcome(snapshot.antigravityOutcome)}</p>}
        </>
      )}
      <p className="dshdg-hint">
        {'安装后 Antigravity 会自动发现插件（或在重启 / 新开对话后加载新的 MCP 工具与技能）。'
          + '你可以在 Antigravity 对话中直接说明“用 TaskBridge 交给 DSH 执行”（自动按需加载技能），或输入 @ 选择 @[plugin:dsh-taskbridge] 触发派工：默认由主控直调 MCP 并挂只读 CLI 后台零 Token 等待（无终端权限时回退轻量后台子智能体，多阶段托管可按需启用预审工作流）。'
          + '本页不会替你打开顶部的本机调用开关；请勿将本插件的 dsh-taskbridge / dsh-delegate MCP 入口再次导入 DSH Desktop 连接器。'
          + '被你手动编辑过的 SKILL.md、工作流、包装脚本、子智能体或 MCP 配置会被保留并报告，不会被覆盖或删除。'}
      </p>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Root page
// ---------------------------------------------------------------------------

function ClaudeCodePanel({ store, snapshot }) {
  const status = snapshot.claudeCode;
  const busy = snapshot.loading?.claudeCode;
  const labels = { current: '已就绪', missing: '未安装', 'managed-outdated': '可更新', custom: '用户定制，保留原样' };
  return (
    <section className="dshdg-card" aria-labelledby="dshdg-claude-code-title">
      <div className="dshdg-row">
        <h3 id="dshdg-claude-code-title">Claude Code 集成</h3>
        <span className="dshdg-spacer" />
        <button type="button" disabled={busy} onClick={() => void store.claudeCode()}>刷新状态</button>
      </div>
      {snapshot.status?.runtime && <p className="dshdg-hint">
        DSH {snapshot.status.runtime.desktopVersion ?? '版本未知'} · 本机通道{snapshot.status.runtime.hostPort ? '已启动' : '未启动'}
        {' · '}原生审批{snapshot.status.runtime.approvalAvailable ? '服务可用' : '服务不可用'}
      </p>}
      <p>为本机 Claude Code 安装个人技能和 MCP 服务。项目配置、全局派工开关和其他服务保持原样。</p>
      {snapshot.claudeError && <p role="alert">{snapshot.claudeError}</p>}
      {status && <>
        <div className="dshdg-list">
          <p>Skill · {labels[status.skillState]} <code>{status.skill}</code></p>
          <p>MCP · {labels[status.mcpState]} <code>{status.config}</code></p>
        </div>
        <div className="dshdg-row">
          {[['install', '安装 / 更新 Claude Code'], ['repair', '仅修复 MCP 配置'], ['remove', '移除托管项']].map(([action, text]) =>
            <button key={action} type="button" disabled={busy}
              className={action === 'install' ? 'dshdg-primary' : action === 'remove' ? 'dshdg-danger' : ''}
              onClick={() => void store.claudeCode(action)}>{text}</button>)}
        </div>
      </>}
      <p className="dshdg-hint">新开本地 Claude Code 会话，通过 /mcp 检查 dsh-delegate，使用 /dsh-taskbridge 派工。若启用 Git Worktree，请先确认并入目标。</p>
    </section>
  );
}

/** Tab definitions: authorization is not a tab — it renders above the host tabs. */
function HostIntegrations({ snapshot, store }) {
  const hosts = [
    ['Codex', snapshot.codex, CodexPanel, () => store.refreshCodexStatus()],
    ['Antigravity', snapshot.antigravity, AntigravityPanel, () => store.refreshAntigravityStatus()],
    ['Claude Code', snapshot.claudeCode, ClaudeCodePanel, () => store.claudeCode()],
  ];
  return <div className="dshdg-list">
    <p className="dshdg-hint">配置状态仅表示本机安装检查结果。更新后请重载对应宿主的 MCP，并通过 delegate_status 确认连接。</p>
    {hosts.map(([name, status, Panel, refresh]) => <details key={name} onToggle={e => { if (e.currentTarget.open) void refresh(); }} className="dshdg-card">
      <summary><strong>{name}</strong> · {status == null ? '状态待检查' : status.ready ? '配置就绪' : '待安装或修复'}</summary>
      <Panel store={store} snapshot={snapshot} />
    </details>)}
  </div>;
}

const TABS = Object.freeze([
  { key: 'execution', label: '执行设置' },
  { key: 'tasks', label: '任务记录' },
  { key: 'hosts', label: '宿主集成' },
]);

/**
 * The page registered as this bundle's configuration in the Plugins manager.
 *
 * Props arrive from the slot registration's `inject` face: `{ store }`, plus the
 * slot owner props `{ view }` (always `'page'` here) and the optional host
 * `form`, which this page deliberately ignores — its save control belongs to
 * the plugin's own user-plane store, not to the host config form.
 * @param {object} props - `store`, and the slot owner props.
 * @returns {object} the page.
 */
export function DelegateConfigPage(props) {
  const store = props.store;
  const snapshot = useSyncExternalStore(
    useCallback((listener) => store.subscribe(listener), [store]),
    useCallback(() => store.getSnapshot(), [store]),
    useCallback(() => store.getSnapshot(), [store]),
  );
  const [tab, setTab] = useState(TABS[0].key);
  const loaded = useRef(false);

  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void store.init();
  }, [store]);

  const problems = useMemo(
    () => (snapshot.draft === null ? [] : precheckDraft(snapshot.draft)),
    [snapshot.draft],
  );
  const tabRefs = useRef(new Map());

  return (
    <div className="dshdg-root">
      <Notices store={store} notices={snapshot.notices ?? []} />

      <AuthorizationPanel store={store} snapshot={snapshot} />
      <IsolationMigrationBanner store={store} snapshot={snapshot} />

      {snapshot.saveState === 'invalid' || snapshot.saveState === 'failed' ? (
        <div className="dshdg-notice dshdg-notice-error" role="alert" data-dshdg-autosave-alert="">
          <span>{autosaveLine(snapshot, problems)}</span>
        </div>
      ) : null}

      <div className="dshdg-tabs" role="tablist" aria-label="DSH 委托设置">
        {TABS.map((entry) => (
          <button
            key={entry.key}
            type="button"
            role="tab"
            className="dshdg-tab"
            id={`dshdg-tab-${entry.key}`}
            aria-selected={tab === entry.key}
            aria-controls={`dshdg-panel-${entry.key}`}
            tabIndex={tab === entry.key ? 0 : -1}
            ref={(node) => {
              if (node === null) tabRefs.current.delete(entry.key);
              else tabRefs.current.set(entry.key, node);
            }}
            onClick={() => setTab(entry.key)}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
              event.preventDefault();
              const index = TABS.findIndex((candidate) => candidate.key === tab);
              const step = event.key === 'ArrowRight' ? 1 : -1;
              const next = TABS[(index + step + TABS.length) % TABS.length];
              setTab(next.key);
              tabRefs.current.get(next.key)?.focus?.();
            }}
          >
            {entry.label}
          </button>
        ))}
      </div>

      <div
        className="dshdg-panel"
        role="tabpanel"
        id={`dshdg-panel-${tab}`}
        aria-labelledby={`dshdg-tab-${tab}`}
        tabIndex={-1}
      >
        {tab === 'execution' ? <ExecutionPanel store={store} snapshot={snapshot} /> : null}
        {tab === 'tasks' ? (
          <SessionNavigation.Provider value={props.uiWorkspace || props.workspaces ? props : null}>
            <TasksPanel store={store} snapshot={snapshot} />
          </SessionNavigation.Provider>
        ) : null}
        {tab === 'hosts' ? <HostIntegrations store={store} snapshot={snapshot} /> : null}
      </div>

      <div className="dshdg-row" data-dshdg-autosave="">
        <span className="dshdg-hint" role="status" aria-live="polite">
          {autosaveLine(snapshot, problems)}
        </span>
        <span className="dshdg-spacer" />
        <button
          type="button"
          disabled={snapshot.dirty !== true || snapshot.loading?.save === true}
          title={snapshot.loading?.save === true ? '正在保存，稍后可放弃修改' : undefined}
          onClick={() => { store.resetDraft(); }}
        >
          放弃修改
        </button>
      </div>
      <p className="dshdg-faint">
        修改会自动保存：开关与下拉立即保存，文本输入停顿后合并保存。保存会整体替换设置文档；正在运行的任务保留它自己的快照。密钥从不随设置保存。
      </p>
    </div>
  );
}

/** Re-exported so the documented contract and tests share one name for the body document. */
export {
  ANTIGRAVITY_ACTIONS,
  CODEX_ACTIONS,
  ROUTES,
  antigravityTargetView,
  codexTargetView,
  describeAntigravityOutcome,
  describeCodexOutcome,
  describeError,
  documentFromDraft,
  planCreateRequest,
};

export {
  CLEANUP_PRESETS,
  MAX_CLEANUP_CHAINS,
  cleanupBlockerLabel,
  cleanupCandidates,
  cleanupConfirmText,
  cleanupOutcome,
  cleanupProjection,
  cleanupRequest,
  cleanupSelectionKey,
  cleanupSelectionSummary,
  cleanupWarningText,
  describeCleanupOutcome,
  describeOrphanCleanupOutcome,
  pruneCleanupSelection,
  selectCleanupCandidatesByPreset,
  toggleCleanupSelection,
  withSelectionState,
} from './task-cleanup.js';


/**
 * Session navigation helpers used by the Settings page's 「任务记录」 tab.
 */
export {
  hostService,
  knownSessionIds,
  locateSession,
  resolveService,
  resolveUiWorkspace,
  resolveWorkspaces,
  sessionPlacement,
  shortSessionId,
  taskSessionId,
  workspacesSnapshot,
} from './session-nav.js';

/**
 * Per-row dispatched-session marker registered into the host's published child slot.
 */
export {
  DispatchedSessionMarker,
  SESSION_ROW_ACTION_ID,
  SESSION_ROW_ACTION_ORDER,
  SESSION_ROW_ACTION_SLOT,
  dispatchProof,
  loadSessionMap,
  registerSessionRowMarker,
} from './workspaces-browser.jsx';
