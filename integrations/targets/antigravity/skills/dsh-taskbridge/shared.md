<!-- Generated from integrations/core/05-shared-mode.md — run `npm run build:integrations` after editing layered sources. -->
<!-- dsh-taskbridge-version: 1.9.8 -->

# TaskBridge · 共享模式（`shared`）按需规则

仅当预检确认 `isolation: "shared"` 且存在未提交改动，或首次审查 `shared` 任务交付时读取本页。

## 1. 派工前核对与已有改动确认
- **同一源仓独占单写者**：同一授权源仓同时只允许一个写任务运行。遇 `JOB_WORKSPACE_BUSY` 按返回事实等待或汇报阻塞，禁止连续提交试探。
- **已有未提交改动（`PREFLIGHT_DIRTY_REPOSITORY`）**：
  1. 核对 `facts.changedPaths`、`facts.sensitivePaths` 与既有改动归属；仅缺资料时补调 `delegate_preflight`。
  2. 边界清楚且在授权范围内时，以 `autoPreflight: false`、`expectedIsolation: "shared"` 并原样回传 `facts.sharedChangeConfirmation` 显式提交；归属或敏感风险不明时先问用户。
  3. 引擎会在源仓加锁后重比暂存区与工作树指纹；遇 `JOB_SHARED_CHANGE_CONFIRMATION_STALE` 须重新预检并再次确认。`checkoutConfirmation`（关联工作树目标确认）与 `sharedChangeConfirmation` 互不替代，禁止编造强制覆盖参数。
- **权限边界**：共享模式默认走 DSH 原生 Auto Review（`reviewPolicy: "auto"`）；仅当操作者在本机 `runtime-policy.json` 对该项目显式授信时启用 `reviewPolicy: "full"`（随时可撤销并中止在途共享任务）；旧受限项目保持 `reviewPolicy: "restricted"`。

## 2. 共享交付审查与原地核验
- 交付后调用一次 `delegate_result({ taskId, view: "auto" })` 获取紧凑摘要、原仓路径、`diff.dirtyBaseline`、`diff.attribution` 与 `verificationConclusion`（默认省略内联补丁，直接在授权源仓现场核查）。
- **改动归属**：严禁将 `diff.attribution.preexistingPaths` 中的用户既有改动归功于 Worker；当 `diff.attribution.attributionAmbiguous === true` 时须在审查说明中标明重叠文件与核对范围。
- **补测与临时文件**：仅共享模式缺少有效凭证时，在核实归属的执行工作区补跑缺失必过检查一次；清理任务遗留临时文件前须确认不误删用户文件，候选漂移后执行 `control reverify <taskId>`。

## 3. 共享签收、退回与取消
- **签收（`delegate_review`）**：须确认 `reviewPersistence.state === "saved"` 且 `reviewPersistence.durable === true`。共享模式不要求 `promotion`，改动已直接留在共享工作区（不自动 `git commit`）。
- **退回、失败或取消**：说明原仓已发生的变化与阻断项，禁止自动重置、回滚、暂存或提交现场。不对 `failed` 任务发送 `changes-requested`，严格按 `recovery.recoveryAction` 恢复。
