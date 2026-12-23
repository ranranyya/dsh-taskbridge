// TaskBridge-only task-record cleanup selection & request projection (S3).
//
// Zero Node-only imports and no React. The backend is the sole authority for
// cleanup eligibility; this module projects the server-supplied execution chains
// onto selectable checkboxes and closed `{ chains: [{ chainId, taskIds }] }`
// batches without coupled native-session, plan, or slot options.

export const CLEANUP_BLOCKER_LABELS = Object.freeze({
  CLEANUP_CHAIN_LIVE: '仍在执行或未正常结束，不能清理',
  CLEANUP_NOT_DURABLE: '记录尚未写入，不能清理',
  CLEANUP_STOP_UNCONFIRMED: '原生执行尚未确认停止，不能清理',
  CLEANUP_UNREVIEWED_CANDIDATE: '隔离候选提交尚未完成宿主审查，不能清理',
  CLEANUP_RELATION_ANOMALY: '任务续接关系存在异常（缺父/跨连接/跨仓库/环），不能自动清理',
  CLEANUP_LEGACY_PLAN_UNREADABLE: '历史规划文件不可读或已损坏，暂不能清理',
  CLEANUP_OPTION_RETIRED: '联动清理选项已退役，请在对应界面分别管理',
  CLEANUP_NEXT_ROUND: '还有续接记录，不能清理',
  CLEANUP_PLAN_CHILDREN: '有历史规划子节点引用此记录，不能清理',
  CLEANUP_HIERARCHY_CHILDREN: '有子任务引用此记录，不能清理',
  CLEANUP_PROMOTION_UNRESOLVED: '写回事务尚未完成，请先补记签收或核对保留的文件',
  CLEANUP_REVIEW_WRITE: '审查意见正在写入，请稍后重试',
  CLEANUP_UNAVAILABLE: '清理暂不可用',
  CLEANUP_STALE: '任务记录已变化，请重新选择',
  unknown: '暂时无法确认这条记录可以清理',
  'selection-stale': '任务记录已变化，请重新选择',
});

export function cleanupBlockerLabel(code) {
  if (typeof code !== 'string' || code === '') return CLEANUP_BLOCKER_LABELS.unknown;
  return CLEANUP_BLOCKER_LABELS[code] ?? String(code);
}

export const MAX_CLEANUP_CHAINS = 100;
export const CLEANUP_PRESETS = Object.freeze(['all', 'accepted', 'failed-cancelled']);

function selectableChain(chain) {
  if (chain === null || typeof chain !== 'object') return null;
  const chainId = typeof chain.chainId === 'string' && chain.chainId !== '' ? chain.chainId : null;
  const taskIds = Array.isArray(chain.taskIds) ? chain.taskIds.filter((id) => typeof id === 'string' && id !== '') : [];
  if (chainId === null || taskIds.length === 0) return null;
  return { chainId, taskIds };
}

/**
 * Project server-supplied execution chains (array or `{ chains }`) onto cleanup candidates.
 * @param {object[] | { chains?: object[] } | null} source
 */
export function cleanupCandidates(source) {
  const list = Array.isArray(source)
    ? source
    : (Array.isArray(source?.chains) ? source.chains : []);
  const out = [];
  const seen = new Set();
  for (const chain of list) {
    const identity = selectableChain(chain);
    if (identity === null || seen.has(identity.chainId)) continue;
    seen.add(identity.chainId);
    const blockers = Array.isArray(chain.cleanup?.blockers)
      ? chain.cleanup.blockers.filter((code) => typeof code === 'string' && code !== '')
      : [];
    const eligible = chain.cleanup?.eligible === true;
    const selectable = eligible && blockers.length === 0;
    out.push({
      chainId: identity.chainId,
      taskIds: identity.taskIds,
      roundCount: Number.isFinite(chain.roundCount) ? chain.roundCount : identity.taskIds.length,
      title: typeof chain.displayTitle === 'string' && chain.displayTitle !== ''
        ? chain.displayTitle
        : (typeof chain.title === 'string' && chain.title !== '' ? chain.title : '未记录标题'),
      planNodeId: typeof chain.planNodeId === 'string' ? chain.planNodeId : null,
      parentNodeId: typeof chain.parentNodeId === 'string' ? chain.parentNodeId : null,
      nodeStatus: typeof chain.nodeStatus === 'string' ? chain.nodeStatus : null,
      isolation: typeof chain.isolation === 'string'
        ? chain.isolation
        : (Array.isArray(chain.rounds) && typeof chain.rounds[0]?.isolation === 'string' ? chain.rounds[0].isolation : null),
      selectable,
      blockers,
      reason: selectable
        ? null
        : (blockers.length > 0 ? blockers.map(cleanupBlockerLabel).join('；') : cleanupBlockerLabel('unknown')),
    });
  }
  return out;
}

export function withSelectionState(candidate, selectedTaskIds) {
  if (!Array.isArray(selectedTaskIds) || !candidate.selectable) return candidate;
  const same = selectedTaskIds.length === candidate.taskIds.length
    && selectedTaskIds.every((id, index) => id === candidate.taskIds[index]);
  if (same) return candidate;
  const blockers = [...candidate.blockers, 'selection-stale'];
  return {
    ...candidate,
    selectable: false,
    blockers,
    reason: blockers.map(cleanupBlockerLabel).join('；'),
  };
}

export function pruneCleanupSelection(selection, candidates) {
  const byId = new Map(candidates.map((candidate) => [candidate.chainId, candidate]));
  const next = {};
  const dropped = [];
  for (const [chainId, ids] of Object.entries(selection ?? {})) {
    const candidate = byId.get(chainId);
    if (candidate === undefined || !candidate.selectable || !withSelectionState(candidate, ids).selectable) {
      dropped.push(chainId);
      continue;
    }
    next[chainId] = candidate.taskIds.slice();
  }
  return { selection: next, dropped };
}

export function toggleCleanupSelection(selection, candidate) {
  const next = { ...(selection ?? {}) };
  if (candidate === null || typeof candidate !== 'object' || candidate.selectable !== true) return next;
  if (Array.isArray(next[candidate.chainId])) delete next[candidate.chainId];
  else next[candidate.chainId] = candidate.taskIds.slice();
  return next;
}

export function selectCleanupCandidatesByPreset(candidates, preset = 'all', visibleChainIds = null) {
  const visibleSet = visibleChainIds instanceof Set
    ? visibleChainIds
    : (Array.isArray(visibleChainIds) ? new Set(visibleChainIds) : null);
  const next = {};
  let count = 0;
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    if (count >= MAX_CLEANUP_CHAINS) break;
    if (candidate === null || typeof candidate !== 'object' || candidate.selectable !== true) continue;
    if (visibleSet !== null && !visibleSet.has(candidate.chainId)) continue;
    if (preset === 'accepted' && candidate.nodeStatus !== 'accepted') continue;
    if (
      preset === 'failed-cancelled'
      && candidate.nodeStatus !== 'failed'
      && candidate.nodeStatus !== 'cancelled'
      && candidate.nodeStatus !== 'interrupted'
    ) {
      continue;
    }
    next[candidate.chainId] = candidate.taskIds.slice();
    count += 1;
  }
  return next;
}

export function cleanupSelectionSummary(selection, candidates) {
  const byId = new Map(candidates.map((candidate) => [candidate.chainId, candidate]));
  let chains = 0;
  let rounds = 0;
  const problems = [];
  for (const [chainId, ids] of Object.entries(selection ?? {})) {
    const candidate = byId.get(chainId);
    if (candidate === undefined) {
      problems.push('所选执行链已不在当前任务列表中，请重新选择');
      continue;
    }
    if (!candidate.selectable || !withSelectionState(candidate, ids).selectable) {
      problems.push(`执行链「${candidate.title}」已不能清理：${candidate.reason ?? cleanupBlockerLabel('unknown')}`);
      continue;
    }
    chains += 1;
    rounds += candidate.taskIds.length;
  }
  if (chains > MAX_CLEANUP_CHAINS) {
    problems.push(`一次最多清理 ${MAX_CLEANUP_CHAINS} 条执行链，请分批处理`);
  }
  if (chains === 0 && problems.length === 0) problems.push('请先勾选要清理的执行链');
  return { chains, rounds, empty: chains === 0, executable: problems.length === 0, problems };
}

export function cleanupRequest(selection, candidates) {
  const byId = new Map(candidates.map((candidate) => [candidate.chainId, candidate]));
  const summary = cleanupSelectionSummary(selection, candidates);
  if (!summary.executable) return { body: { chains: [] }, problems: summary.problems };
  const chains = [];
  for (const [chainId] of Object.entries(selection)) {
    const candidate = byId.get(chainId);
    chains.push({ chainId: candidate.chainId, taskIds: candidate.taskIds.slice() });
  }
  return { body: { chains }, problems: [] };
}

export function cleanupSelectionKey(candidates, selection) {
  const parts = [];
  for (const candidate of candidates) {
    if (Array.isArray(selection?.[candidate.chainId])) parts.push(`${candidate.chainId}:${candidate.taskIds.join(',')}`);
  }
  return parts.join('|');
}

export function cleanupOutcome(outcome) {
  const deleted = Array.isArray(outcome?.deletedTaskIds)
    ? outcome.deletedTaskIds.filter((id) => typeof id === 'string' && id !== '')
    : [];
  const chains = Number.isFinite(outcome?.chains) ? outcome.chains : 0;
  return { chains, rounds: deleted.length, deletedTaskIds: deleted };
}

export function describeCleanupOutcome(outcome) {
  const summary = cleanupOutcome(outcome);
  if (summary.chains === 0 && summary.rounds === 0) return '';
  return `已永久删除 ${summary.chains} 条执行链、共 ${summary.rounds} 轮的任务记录与审查意见；`
    + 'DSH 会话、工作区、隔离缓存与源文件均未删除。';
}

export function cleanupConfirmText(summary) {
  return `确认永久删除 ${summary.chains} 条执行链、共 ${summary.rounds} 轮的任务记录及审查意见？`
    + '删除后无法按任务编号查询或续接。DSH 会话、工作区、隔离缓存与源文件不会被删除。';
}

export function cleanupWarningText() {
  return '删除任务记录后不可恢复，也无法按这些任务编号查询或续接。请在 DSH 原生界面管理对话与工作区。';
}

export function cleanupProjection() {
  return {
    candidates: cleanupCandidates,
    request: cleanupRequest,
    outcome: cleanupOutcome,
    describe: describeCleanupOutcome,
    confirmText: cleanupConfirmText,
    selectByPreset: selectCleanupCandidatesByPreset,
    selectionSummary: cleanupSelectionSummary,
    prune: pruneCleanupSelection,
    toggle: toggleCleanupSelection,
    blockerLabel: cleanupBlockerLabel,
    warning: cleanupWarningText,
    MAX_CHAINS: MAX_CLEANUP_CHAINS,
    PRESETS: CLEANUP_PRESETS,
  };
}
