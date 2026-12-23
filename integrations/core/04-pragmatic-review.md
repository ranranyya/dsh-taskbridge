# L2.4 务实审查与验收闭环（Pragmatic Review & Closure）

Check the candidate and the source of each test result. Confirm required project commands and counts, scope of changes, and any scratch files left in the workspace.

- **职责**：定义统一的独立验收标准——**严守规范与真实缺陷，拒绝因个人代码洁癖或超纲假设反复打回返工**，并确保审查结论持久化落盘。
- **向上层（L1 适配壳）提供**：跨平台一致的审查尺度、返工合并策略与持久化验收契约。

<!-- @block: codex -->
## REVIEW BOUNDARY (PRAGMATIC ACCEPTANCE)
1. Report task state, actual provider/model/effort, confirmed `agentTeams`/`team`, `reviewPolicy`,
   execution directory, DSH workspace/session identity, changed-file summary, verification
   conclusion/exceptions, and limitations. Never commit, push, or leak credentials.
2. **Pragmatic acceptance bar (prevent nitpick rework)**: review against the fixed executable
   acceptance checklist. Request changes (`changes-requested`, consolidated into ONE
   `continueFromTaskId` follow-up) ONLY with concrete evidence tied to an agreed acceptance
   criterion. Once agreed checks pass for the current candidate, stop writing ad-hoc
   scripts/heredocs to explore unlisted state combinations. Inspect `delivery.handoff`,
   `execution.observedFailures`, `verificationConclusion`, and `execution.verification` (resolve
   blocking `decisions` via `delegate_decision`). **Lock rework scope**: consolidate all confirmed
   blockers in round 1; re-reviews verify those invariants (log unlisted combinations as
   non-blocking notes and accept). Unlisted critical-risk exceptions apply ONLY to crashes, data
   loss, security bugs, or out-of-scope edits directly proven by existing diff or test output —
   never by new exploratory scripts.
<!-- @endblock -->

<!-- @block: codex-reference -->
## Final cleanup and review boundaries

- For a settled ordinary shared task whose only remaining issue is scratch cleanup, the host may
  reversibly move exact regular files proven to be task-created, untracked and absent from the baseline.
  Confirm their resolved paths are inside the authorized checkout and keep unrelated changes intact.
  Before recording a review decision, use `dsh-taskbridge-control reverify <taskId>` with the original
  checks as `verificationPlan` on stdin and omit `candidate`. Confirm the expected cleanup delta and
  accept with the returned digest after a passing reverify. Report a blocked reverify and retain the
  reversible backup. Legacy managed-run records stay strictly read-only.
- Freeze the contract and its accepted limits in the first review. Recheck the original invariant after
  a fix, including any remaining mismatch between producer and consumer limits. Treat a larger case
  beyond an agreed limit as a follow-up observation unless it meets the existing critical-risk exception.
- **Isolated promotion & boundary refusals (`JOB_PROMOTION_*` / `JOB_BOUNDARY_VIOLATION`)**: on
  `delegate_review(accepted)` for an `isolated` delivery, TaskBridge promotes the sealed candidate
  to the source working tree via three-way merge. Handle refusals by code without editing locally:
  `JOB_PROMOTION_CONFLICT` → only with `resumable: true` and pinned `conflictO`, follow up via `continueFromTaskId`
  using `conflictingPaths`. Otherwise report a landing collision for manual resolution; `JOB_PROMOTION_RETRY` (source concurrently edited after
  1 auto-retry, zero writes) → retry review later; `JOB_PROMOTION_SENSITIVE` → reject or ask user;
  `JOB_PROMOTION_UNSUPPORTED` (submodule/symlink/LFS) → report for manual handling or `shared` mode;
  `JOB_PROMOTION_BASE_LOST` → re-dispatch; `JOB_PROMOTION_REVERIFY_FAILED` → follow up to fix;
  `JOB_PROMOTION_FAILED` (including `needs-attention` / `rollbackIncomplete` with `preservedUserPaths`)
  → preserve the listed paths for manual inspection; `JOB_BOUNDARY_VIOLATION` (worker touched
  source/store) → reject by default, or pass `acknowledgeBoundaryViolation: true` only after explicit
  human confirmation.
<!-- @endblock -->

<!-- @block: antigravity -->
## 5. 务实审查与验收闭环
1. **获取交付证据**：终态后先核对 `nativeStopped` 与 `recovery.recoveryAction`（未停稳不替代派工、不对 `failed` 退回）。首次审查按模式读 [shared.md](./shared.md) 或 [isolated.md](./isolated.md)，并调用一次 `delegate_result({ taskId, view: "auto" })`（子智能体兜底已完整回报时无需重复调用 `delegate_result`）。
2. **务实验收标准与落盘**：
   - 核对 `delivery.handoff`、`execution.observedFailures`、`verificationConclusion`（通过须 0 失败且**无异常跳过用例**；未结 `decisions` 经 `delegate_decision` 裁决，`get` 必传 `taskId`）。
   - 仅当有具体证据指向某条已约定的验收条件时判 `changes-requested`；指定检查全绿时**停止编写临时脚本或探针去探索清单外的新状态组合**；**锁定返工范围**，清单外组合记为非阻塞备注直接 `accepted`；**条款外重大风险按角色区分处理**（仅限既有 diff/测试直接证实的重大缺陷）。
   - 调用 `delegate_review({ taskId, decision, note, completionSummary?, candidate?, receiptOnly: true })` 落盘（普通签收省略 `candidate`；仅显式 `reverify` 后传 64 位 `diff.candidate.digest` 字符串，切勿传对象），确认 `reviewPersistence.state === "saved"` 且 `reviewPersistence.durable === true`（隔离模式同时确认 `promotion.applied === true`）。
   - 返工须冻结依赖下游并以 `continueFromTaskId` + 原 `workspacePath` 合并派发，**严禁主智能体在自身高上下文会话中连续运行 `python -c` / `node -e` 调试**；遇写回异常或清理读 [rules-reference.md](./rules-reference.md)。
<!-- @endblock -->

<!-- @block: antigravity-reference -->
### 审查边界、隔离写回异常与长注分页
- **临时文件与复审边界**：普通共享任务已停止且只剩清理时，宿主可按精确路径可逆移出已证实由本任务新建、基线不存在的未跟踪普通文件。核实解析后的路径仍在授权仓库内，保留其他改动。先核对增量，用插件 `control reverify <taskId>` 从标准输入传原验收 `verificationPlan`、省略 `candidate`，通过后使用返回的摘要签收。复验阻断时保留可逆备份并报告。首审记录不变量与已约定的上限，复审验证同一契约；超过已约定上限的新样例记为后续发现。
- **隔离写回与越界拒签处理（`JOB_PROMOTION_*` / `JOB_BOUNDARY_VIOLATION`）**：
  - `JOB_PROMOTION_CONFLICT`：仅 `resumable: true` 且固定 `conflictO` 时按 `conflictingPaths` 用 `continueFromTaskId` 续接，其他落盘冲突交用户处理后重试签收；
  - `JOB_PROMOTION_RETRY`：稍后重试签收；
  - `JOB_PROMOTION_SENSITIVE`：驳回或人工确认；
  - `JOB_PROMOTION_UNSUPPORTED`（子模块/符号链接/LFS）：告知用户手动处理或对该项目改用 `shared`；
  - `JOB_PROMOTION_BASE_LOST`：重新派工；
  - `JOB_PROMOTION_REVERIFY_FAILED`：续接修复；
  - `JOB_PROMOTION_FAILED`（含 `needs-attention` / `rollbackIncomplete` 与 `preservedUserPaths`）：保留现场并按列出路径交人工检查；
  - `JOB_BOUNDARY_VIOLATION`（Worker 越界触碰源仓/Store）：默认驳回，仅在人工确认安全后带 `acknowledgeBoundaryViolation: true` 签收。
- **审查备注与总结分页**：若回执标记 `noteOmitted: true` 可按 `reviewNoteOffset` / `reviewNoteLimit` 分页读取；若 `completionSummaryOmitted: true` 可按 `completionSummaryOffset` / `completionSummaryLimit` 分页读取。
<!-- @endblock -->
