<!-- Generated from integrations/core/06-isolated-mode.md — run `npm run build:integrations` after editing layered sources. -->
<!-- dsh-taskbridge-version: 2.0.1 -->

# TaskBridge · 隔离模式（`isolated`）按需规则

仅当规划同仓并行隔离工作包，或首次审查 `isolated` 任务交付时读取本页。

## 1. 同仓并行与准入约束
- **并发前提**：仅当接口与文件范围互不重叠时才在同一仓库并行派发多个隔离工作包，服从单仓槽位上限与总并发上限；有依赖关系的后续阶段须等上游 `promotion.applied === true` 后再派发。
- **模式断言**：明确依赖隔离或并发拆包时传入 `expectedIsolation: "isolated"`；遇 `JOB_ISOLATION_MISMATCH` 先核对配置分歧，禁止擅自改写用户全局设置。
- **已有改动**：受支持的既有未提交改动自动进入隔离基线快照 `B`，不因常规脏仓阻断隔离提交；不受支持的仓库配置（如 Git LFS、浅克隆）明确拒绝，绝不静默回退共享。
- **权限与槽位边界**：隔离模式默认走完全权限（`reviewPolicy: "full"`，`danger-full-access + never`；由独立槽位、越界哨兵与三方并入审查保护源仓）。严禁把可复用执行槽位目录当作源仓或审查副本；禁止用执行目录读取或测试旧候选。

## 2. 封存差异审查与大补丁抽查（P1-02）
- 交付后调用一次 `delegate_result({ taskId, view: "auto" })` 读取紧凑摘要与 Store 封存差异（`base..T`，绑定 `diff.candidate.commit` 与 `diff.candidate.digest`）。
- **补丁延迟、截断或扣留**：
  - 先核对文件清单是否完整（`diff.files`、`diff.truncatedFiles`、`diff.patchDeferred`、`diff.patchTruncated`、`diff.patchWithheld`）。
  - 命中 `patchDeferred: true` 或 `patchTruncated: true` 时，**省略 `view`**，优先按 `delegate_result({ taskId, patchPaths: ["<核心源码或测试>"] })` 抽查核心行为、公共接口、配套测试及可疑越界改动（若子集仍分页，核对每页 `pageFiles`、第 0 页 `pageIndex` 与 `nextPage` 并带上 `patchDigest`）；或先取 `patchPage: 0` 获取 `patchDigest`、`totalPages` 与 `pageIndex` 后按页补读。
  - 严禁仅凭零正文摘要签收；严禁混用不同候选/摘要的分页结果；严禁把未出现在已读页 `pageFiles` 中的文件写入已审查说明；独立核对测试断言与既定规格，防范自写测试把实现偏差固化成预期；在审查说明中简记已核对路径、依据与未覆盖范围。
- **验证与例外（P1-03）**：核对 `verificationConclusion` 且确认 `snapshot === diff.candidate.digest` 覆盖指定检查。已登记的必过检查（`verificationPlan`）不可由 `mark_non_blocking` 豁免；仅可选检查受阻且在授权内确认例外时，保留原始失败与退出码并在签收摘要中明确注明带例外，不得宣称“全部门禁通过”。

## 3. 隔离签收、三方并入与冲突恢复
- **签收凭证（三者缺一不可）**：调用 `delegate_review` 后，必须同时确认：
  1. `reviewPersistence.state === "saved"`
  2. `reviewPersistence.durable === true`
  3. `promotion.applied === true`（`B..T` 三方并入源仓 `O` 成功且保持源仓索引与用户并发编辑完整）。
- **并入后免重复全量重跑**：若 `verificationConclusion` 已在当前候选通过（`snapshot === diff.candidate.digest`），且 `promotion.applied === true`、`sourceChangedSinceSnapshot === false`、`conflictingPaths` 为空，并入源仓后仅核对 `git status`（脏仓另核对关键草稿），**无需在源仓重复重跑耗时的全量测试套件**；仅当源仓发生漂移、经过冲突合并或验证证据不完整时才在源仓复测。
- **已写回未落盘恢复**：若写回已发生而 `reviewPersistence` 失败或超时，只补记同一 `delegate_review` 决定，绝不二次应用合并。
- **冲突与异常恢复**：仅当 `resumable === true` 时才按原链 `continueFromTaskId` 续接解决冲突；`needs-attention` 须保留备份与用户文件。任务失败或 `stopUnconfirmed: true` 时严禁退回或另起重复替代任务，须先确认 `nativeStopped === true` 并严格按 `recovery.recoveryAction` 处理。
