// Fixtures shaped EXACTLY like the host's `/tasks` flat chain projection (S4).
//
// Built with the real `groupContinuationChains` from `src/jobs/task-tree.js` so
// browser-side tests exercise the actual server contract: `chains`, `rounds`,
// `nodeStatus`, `projectKey`, `projectName`, and per-chain `cleanup` eligibility.

import { groupContinuationChains } from '../../src/jobs/task-tree.js';
import { pathDigest } from '../../src/jobs/continuation-identity.js';

const ACCEPTED = Object.freeze({
  accepted: true,
  state: 'accepted',
  decision: 'accepted',
  acceptedAt: 1_763_200_900_000,
  by: 'commander',
  note: '已验收',
});

function cleanupOf(chain) {
  const running = chain.rounds.some((round) => round.state === 'running' || round.state === 'pending');
  return { eligible: !running, blockers: running ? ['CLEANUP_CHAIN_LIVE'] : [] };
}

function attachCleanup(chains) {
  return chains.map((chain) => ({
    ...chain,
    cleanup: cleanupOf(chain),
  }));
}

export function flatChainProjection() {
  const repoA = process.platform === 'win32' ? 'C:\\org-one\\portal' : '/org-one/portal';
  const repoB = process.platform === 'win32' ? 'C:\\org-two\\console' : '/org-two/console';
  const digestA = pathDigest(repoA);
  const digestB = pathDigest(repoB);

  const task = (overrides) => ({
    state: 'awaiting-host-review',
    phase: 'awaiting-host-review',
    sourcePath: repoA,
    sourcePathDigest: digestA,
    archived: false,
    live: true,
    ...overrides,
  });

  const tasks = [
    task({
      taskId: 'task-debounce',
      title: '实现防抖保存函数',
      planNodeId: 'plan-debounce',
      createdAt: 1_763_200_100_000,
      hostAcceptance: ACCEPTED,
      reviewPersistence: { state: 'saved' },
    }),
    task({
      taskId: 'task-ui-1',
      title: '界面保存状态条',
      planNodeId: 'plan-ui',
      createdAt: 1_763_200_200_000,
      state: 'awaiting-host-review',
      hostAcceptance: {
        accepted: false,
        state: 'changes-requested',
        decision: 'changes-requested',
        acceptedAt: 1_763_200_210_000,
        note: '窄窗口下状态文字未对齐',
      },
      reviewPersistence: { state: 'saved' },
    }),
    task({
      taskId: 'task-ui-2',
      title: '修正窄窗口状态条对齐',
      continueFromTaskId: 'task-ui-1',
      createdAt: 1_763_200_300_000,
      hostAcceptance: {
        accepted: false,
        state: 'changes-requested',
        decision: 'changes-requested',
        acceptedAt: 1_763_200_310_000,
        note: '还需补 aria-live',
      },
      reviewPersistence: { state: 'saved' },
    }),
    task({
      taskId: 'task-ui-3',
      title: '补充状态条 aria-live',
      continueFromTaskId: 'task-ui-2',
      createdAt: 1_763_200_400_000,
      state: 'awaiting-host-review',
      hostAcceptance: null,
    }),
    task({
      taskId: 'task-ui-twin',
      title: '进行中的并行任务',
      sourcePath: repoB,
      sourcePathDigest: digestB,
      createdAt: 1_763_200_500_000,
      state: 'running',
      phase: 'execute',
      hostAcceptance: null,
    }),
    task({
      taskId: 'task-failed-1',
      title: '执行失败的历史任务',
      sourcePath: repoB,
      sourcePathDigest: digestB,
      createdAt: 1_763_200_600_000,
      state: 'failed',
      phase: 'failed',
      hostAcceptance: null,
    }),
  ];

  const chains = attachCleanup(groupContinuationChains(tasks));
  const legacyPlans = [
    { nodeId: 'plan-debounce', title: '历史防抖目标', goalDescription: '合并 300ms 内的连续输入' },
    { nodeId: 'plan-ui', title: '历史界面反馈目标', goalDescription: null },
  ];
  for (const chain of chains) {
    const lp = legacyPlans.find((p) => p.nodeId === chain.planNodeId);
    if (lp) chain.legacyPlan = lp;
  }

  return { tasks, chains, legacyPlans, repoA, repoB };
}

export function tasksBody() {
  const { tasks, chains, legacyPlans } = flatChainProjection();
  return {
    ok: true,
    tasks,
    chains,
    legacyPlans,
    cleanupAvailable: true,
    cleanupError: null,
    history: { available: true, count: tasks.length },
    plans: { available: true, count: legacyPlans.length, readOnly: true },
  };
}

export function tasksBodyWithoutCleanup() {
  const { tasks, chains, legacyPlans } = flatChainProjection();
  return {
    ok: true,
    tasks,
    chains: chains.map(({ cleanup, ...rest }) => rest),
    legacyPlans,
    cleanupAvailable: false,
    cleanupError: 'CLEANUP_UNAVAILABLE',
    history: { available: false, count: 0 },
    plans: { available: false, count: 0, readOnly: true },
  };
}
