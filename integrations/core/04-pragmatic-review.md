# L2.4 务实审查与验收闭环（Pragmatic Review & Closure）

Check the candidate and the source of each test result. Confirm required project commands and counts, scope of changes, and any scratch files left in the workspace.

- **职责**：定义统一的独立验收标准——**严守规范与真实缺陷，拒绝因个人代码洁癖或超纲假设反复打回返工**，并确保审查结论持久化落盘。
- **向上层（L1 适配壳）提供**：跨平台一致的审查尺度、返工合并策略与持久化验收契约。

<!-- @block: codex -->
## REVIEW BOUNDARY (PRAGMATIC ACCEPTANCE)
When the specified checks passed for the current candidate, start with `diff.incremental`,
open review findings and affected contracts. Carry forward a durably accepted packet when its
contents and relevant dependencies are unchanged. Revisit affected areas when interfaces, data
formats, dependencies or test configuration change, or when the diff is missing or truncated.
1. Report task state, actual provider/model/effort from the result, confirmed `agentTeams` /
   `agentTeamsOrigin` / `team.applied` / `team.enabled`, actual execution directory, DSH
   workspace/session identity, changed-file summary, verification evidence and limitations. Codex
   remains responsible for reviewing changes/tests, accepting or requesting changes, and deciding
   any follow-up. Never commit, push, or read/store/relay credentials or connection tokens.
2. **Pragmatic acceptance bar (prevent nitpick rework)**: review against the fixed pre-dispatch
   acceptance checklist, explicit spec contracts, error codes and documented boundaries. Request
   changes (`changes-requested`, consolidated into ONE follow-up via `continueFromTaskId`, freezing
   downstream packets) ONLY with concrete evidence tied to an agreed acceptance criterion (failing/missing
   required checks, spec/contract violations, out-of-scope edits, or leftover temp files — except when
   scratch cleanup is the only remaining issue on a settled ordinary shared task, in which case read the
   reference to reversibly move task-created scratch files and reverify instead of reopening a task).
   **Do NOT invent adversarial out-of-spec fuzz probes**: once agreed checks pass for the current
   candidate, stop writing ad-hoc scripts/heredocs to explore unlisted state combinations (only run
   missing checklist checks or minimal repros of existing failures). Focus on core changed files,
   `delivery.handoff` (`summary`, `problems`, `needsHostDecision`), `execution.observedFailures`,
   `execution.verification`, and (when the handoff is absent or marked `stale: true`) `execution.text`/`finalText`. Confirm 0 failures and no unexpected skips without reading lengthy
   test boilerplate or logs line-by-line unless diagnosing a failure. Explicitly decide any verified
   out-of-scope blocker, `scopeEvaluation` finding, open `decisions` item (via `delegate_decision`),
   or `needsHostDecision` reported by the worker before accepting (unresolved decisions, `unknown`
   receipts, or blocking scope violations block acceptance and promotion server-side). On failure, send failing names, traceback
   summary and contract expectation via `continueFromTaskId` instead of multi-turn `python -c` /
   `node -e` debugging in Codex. **Lock rework scope**: consolidate all confirmed blockers in round
   1 with the failing invariant and any agreed limit. Re-reviews verify that invariant and its regressions (log unlisted combinations as
   non-blocking notes and accept (`accepted`)). An unlisted critical-risk exception applies ONLY to
   crashes, data loss, security bugs, or out-of-scope edits directly proven by existing diff or test
   output — never by new exploratory scripts after checklist checks pass.
<!-- @endblock -->

<!-- @block: codex-reference -->
## Final cleanup and review boundaries

- For a settled ordinary shared task whose only remaining issue is scratch cleanup, the host may
  reversibly move exact regular files proven to be task-created, untracked and absent from the baseline.
  Confirm their resolved paths are inside the authorized checkout and keep unrelated changes intact.
  Before recording a review decision, use `dsh-taskbridge-control reverify <taskId>` with the original
  checks as `verificationPlan` on stdin and omit `candidate`. Confirm the expected cleanup delta and
  accept with the returned digest after a passing reverify. Report a blocked reverify and retain the
  reversible backup. Managed runs retain their frozen candidates and use their existing review controls.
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
指定检查通过且匹配当前快照时，先看 `diff.incremental`、上轮未关闭问题及受影响契约；前包已持久接受且内容与依赖未变时沿用结论；复验后通过须在 `delegate_review` 传入 `candidate: diff.candidate.digest`。
1. **获取交付证据**：等待返回 `ready`、`failed`、`cancelled` 或终态 `interrupted` 后按模式取证：
   - **隔离模式（默认）**：调用 `delegate_result({ taskId, compact: true, includeDiff: true })` 核对报告、测试凭证与 `diff.files`/`diff.changes`（槽位可复用，禁止用执行目录读取或测试旧候选）。小改动会直接内联完整 diff；若返回 `patchDeferred: true` 或 `patchTruncated: true`，在确认无越界文件与敏感触碰且测试全绿后，优先调用 `delegate_result({ taskId, patchPaths: ["<核心业务文件>"] })` 仅抽查核心源码封存 diff（免将大段测试/样板代码全文拉入上下文）；确需全量查看时用 `patchPage: 0` 取 `patchDigest` 与 `totalPages`，并在同一轮并行拉取 `patchPage: 1..totalPages-1`（**`patchPage >= 1` 必传 `patchDigest`**）。材料被扣留或无法核实时暂停签收。
   - **共享模式**：调用一次 `delegate_result({ taskId, compact: true, includeDiff: false })`；若走纯 MCP 子智能体兜底且已回报完整结构化交付证据，主智能体无需重复调用 `delegate_result`。
2. **务实独立审查与轻量落盘**：
   - 先核对 `delivery.handoff`（`summary`、`problems`、`needsHostDecision`，无或 `stale: true` 读 `execution.text`）及 `execution.observedFailures`、`execution.verification`：传入了 `verificationPlan` 时须核对 `execution.verification.snapshot === diff.candidate.digest` 且覆盖指定检查；未传 `verificationPlan` 的常规单包结合封存 diff 与执行端完整测试输出独立评估（隔离签收写回源仓且无冲突合并时，无特殊要求无需重跑全量测试）。仅共享模式缺少有效凭证时，在核实归属的执行工作区补跑一次范围明确的验收检查。通过须 0 失败且**无异常跳过用例**。有未结 `decisions`、`scopeEvaluation` 越界或 `needsHostDecision` 阻断时先经 `delegate_decision` 裁决。
   - **务实验收标准**：沿用派工前锁定的可执行验收清单与规范契约；**仅当**有具体证据指向某条已约定的验收条件（检查失败/缺失或异常跳过、明确需求/契约违背、越界修改或遗留临时垃圾文件）时才判 `changes-requested`。指定检查全绿且对应当前候选时，**停止编写临时脚本或探针去探索清单外的新状态组合**。**锁定返工范围**：首轮一次性合并列出全部阻塞项，复审仅收口原阻断项（清单外组合或风格偏好一律记为非阻塞备注直接 `accepted`）。**条款外重大风险按角色区分处理**：主控复审仅限从现有 diff 或既有测试输出直接证实的重大缺陷（崩溃、丢数据、安全漏洞、越界修改）。
   - **轻量落盘**：**必须**调用 `delegate_review({ taskId, decision: "accepted" | "changes-requested", note, completionSummary?, candidate?, receiptOnly: true })`（不填 `completionSummary` 直接省略勿传 `null`），确认 `reviewPersistence.state === "saved"` 且 `reviewPersistence.durable === true`。
   - **通过 vs 返工**：
     - **`accepted`**：共享模式下改动已直接留在共享工作区（不自动 `git commit`）；隔离模式签收时自动三方合并写回源仓工作树（不自动 `git commit`），须同时确认 `promotion.applied === true` 再推进下游或结案（无冲突合并且无特殊要求时无需在本地重跑全量测试）。遇 `JOB_PROMOTION_*` / `JOB_BOUNDARY_VIOLATION` 或普通共享任务仅剩临时文件清理时，先读 [rules-reference.md](./rules-reference.md)。
     - **`changes-requested`**：**立即冻结所有依赖该包的后续子包**；汇总失败要点同回合发起 `delegate_review(..., decision: "changes-requested", receiptOnly: true)` 并以 `continueFromTaskId: taskId` + 原 `workspacePath` 合并返工；**严禁主智能体在自身高上下文会话中连续运行 `python -c` / `node -e` 交互探针替 Worker 单步调试内部逻辑**；待返工复验 `accepted` 后再解锁下游。
<!-- @endblock -->

<!-- @block: antigravity-reference -->
### 审查边界、隔离写回异常与长注分页
- **临时文件与复审边界**：普通共享任务已停止且只剩清理时，宿主可按精确路径可逆移出已证实由本任务新建、基线不存在的未跟踪普通文件。核实解析后的路径仍在授权仓库内，保留其他改动。先核对增量，用插件 `control reverify <taskId>` 从标准输入传原验收 `verificationPlan`、省略 `candidate`，通过后使用返回的摘要签收。复验阻断时保留可逆备份并报告，托管任务沿用其冻结候选流程。首审记录不变量与已约定的上限，复审验证同一契约；超过已约定上限的新样例记为后续发现。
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
