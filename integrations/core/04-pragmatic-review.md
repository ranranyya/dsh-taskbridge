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
   `execution.verification`, and (when the handoff is absent or marked `stale: true`) `execution.text`/`finalText`; read legacy `completed`/`checks` when present. Confirm 0 failures and no unexpected skips without reading lengthy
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
指定检查通过且匹配当前快照时，先看 `diff.incremental`、上轮尚未关闭的问题及受影响的契约。前包已持久接受且内容和相关依赖未变时沿用其审查结论。接口、数据格式、依赖或验收配置变化，或增量缺失、截断时，复查受影响的部分。先确认中间包凭证已落盘，再推进依赖它的包。
复验后的通过决定须在 `delegate_review` 的 `candidate` 中传入当前 `diff.candidate.digest`。
1. **获取交付证据**：在后台等待返回 `ready`（执行结束，不等于验收通过）或 `failed` / `cancelled` / 终态 `interrupted` 后按模式取证。隔离任务用 `delegate_result({ taskId, includeDiff: true })` 核对 Store 封存的 `base..T` 或托管 `B₀..T_N`。槽位可复用，禁止用执行目录读取或测试旧候选。材料截断或检查凭证缺失时补取完整材料或使用受保护的候选检出，无法核实时暂停签收。仅共享任务调用一次 `delegate_result({ taskId, compact: true, includeDiff: false })`（控制返回 `< 4 KB` 避免触发宿主截断重读；若不直接读 `executionWorkspacePath` 而需在回执内看补丁可省略 `compact` 与 `includeDiff`；如 `noteOmitted: true` 可按 `reviewNoteOffset`/`reviewNoteLimit` 分页读取；如 `completionSummaryOmitted: true` 可按 `completionSummaryOffset`/`completionSummaryLimit` 分页读取）。**若使用纯 MCP 子智能体兜底且子智能体已回报完整结构化交付证据（含 `taskId`、`executionWorkspacePath`、隔离模式、DSH 归属、`agentTeams` 生效状态、delivery.handoff、审批摘要、变更文件列表与测试结果），主智能体无需重复调用 `delegate_result`**；仅当回报缺失关键字段、出现审批拒绝/异常中断或需核查详情时再补调。
2. **务实独立审查与轻量落盘**：先核对执行端的结构化交付摘要与客观故障证据（`delivery.handoff` 中的 `summary`、`problems`、`needsHostDecision`，以及引擎自动采集的 `execution.observedFailures`、`execution.verification`；若无结构化交接单或标记 `stale: true`，读 `execution.text`；兼容旧版 `completed/checks`），按模式核查封存差量或共享工作树。`execution.verification` 的 `snapshot` 等于当前 `diff.candidate.digest` 且覆盖指定检查时，直接用凭证核对状态、失败数和异常跳过。仅共享模式缺少有效凭证时，在核实归属的执行工作区补跑一次范围明确的验收检查。通过必须满足 0 失败且**无异常跳过用例**；仅在出现失败或异常跳过时定向查看日志。**若执行端遵守红线停手并汇报了范围外缺口、`scopeEvaluation` 越界、未结 `decisions` 待办、`problems` 或 `needsHostDecision` 阻断总目标/端到端测试，主智能体必须先通过 `delegate_decision` 显式裁决**（存在未结待办、`unknown` 回执或越界阻断时服务端会统一拒绝签收与并入）：确认属总目标真实依赖时，在返工（`continueFromTaskId`）或下一子包中明确扩圈授权并给出修复方向与边界；确属无关基线问题才显式标为非阻塞（保留理由，不可据此跳过强制验证或追认越界写入）。
   - **务实验收标准**：严格沿用**派工前锁定的可执行验收清单**、目标测试套件及规范明文契约；**仅当**有具体证据指向某条已约定的验收条件（检查失败/缺失或异常跳过、明确需求/契约违背、越界修改或遗留临时垃圾文件——若普通共享任务已停止且仅剩本任务新建的临时文件清理，按下方“临时文件与复审边界”可逆移出并复验，勿重开任务）时，才判为 `changes-requested`。**指定检查全绿且证据对应当前候选时，停止编写临时脚本或探针去探索清单外的新状态组合**（清单内缺证检查仍可补跑，已有失败仍可做最小复现），严禁自行构造规范未要求的超纲对抗性 Fuzz 探针打回已通过测试的交付。**锁定返工范围**：首轮审查一次性合并列出全部已证实阻塞项；复审仅按原清单与约定回归收口（原条件仍失败则保持未验收，清单外新组合、代码风格偏好、与预设写法不同但结果正确或假设性极端场景，一律记为非阻塞备注直接 `accepted`，不开启第 2 轮新增项返工）。**条款外重大风险按角色区分处理**：小模型预审（如 Flash）若发现条款外且证据确凿的崩溃、丢数据、安全漏洞或越界修改，统一判 `needs-host` 交主控裁决；主控自己复审时，此类条款外例外**仅限从现有 diff 或既有测试输出中直接证实的重大缺陷**，严禁在约定清单全绿后再新写临时脚本去构造新组合。
   - **临时文件与复审边界**：普通共享任务已停止且只剩清理时，宿主可按精确路径可逆移出已证实由本任务新建、基线不存在的未跟踪普通文件。核实解析后的路径仍在授权仓库内，保留其他改动。先核对增量，用插件 `control reverify <taskId>` 从标准输入传原验收 `verificationPlan`、省略 `candidate`，通过后使用返回的摘要签收。复验阻断时保留可逆备份并报告，托管任务沿用其冻结候选流程。首审记录不变量与已约定的上限，复审验证同一契约。生产和消费的上限仍不一致时继续核对原契约，超过已约定上限的新样例记为后续发现。
   - **轻量落盘（默认传 `receiptOnly: true`）**：**必须**调用 `delegate_review({ taskId, decision: "accepted" | "changes-requested", note, completionSummary?, candidate?, receiptOnly: true })` 写回审查结论（`completionSummary` 为可选字符串，不填时直接省略该字段、切勿传 `null`；传 `receiptOnly: true` 仅返回精简持久化回执，避免全量任务快照触发大文件落盘重读；完整参数签名已在此给出可直接调用，仅在需核对 schema 细则或调用报错时再读 `delegate_review.json`），确认返回 `reviewPersistence.state === "saved"` 且 `reviewPersistence.durable === true`（若为 `saving` / `timed-out` 须如实报告落盘未确认；若为 `failed` 可重试）；绝不跳过审查直接宣告完成。
   - **通过快车道 vs 返工阻断处理**：
     - **若当前包通过（`accepted`）**：共享模式下改动已直接留在共享工作区（不自动 `git commit`）；若为隔离工作区模式，签收时会自动三方合并写回源仓工作树（同样不自动 `git commit`），并在回执返回 `promotion`。两种模式均须确认 `reviewPersistence.state === "saved"` 且 `reviewPersistence.durable === true`，隔离模式另须确认 `promotion.applied === true` 后再提交下游或直接结案汇报；有下游包时取得新 `taskId` 后挂后台等待。
     - **隔离写回与越界拒签处理（`JOB_PROMOTION_*` / `JOB_BOUNDARY_VIOLATION`）**：遇 `JOB_PROMOTION_CONFLICT`，仅 `resumable: true` 且固定 `conflictO` 时按 `conflictingPaths` 用 `continueFromTaskId` 续接，其他落盘冲突交用户处理后重试签收；遇 `JOB_PROMOTION_RETRY` 稍后重试签收；遇 `JOB_PROMOTION_SENSITIVE` 驳回或人工确认；遇 `JOB_PROMOTION_UNSUPPORTED`（子模块/符号链接/LFS）告知用户手动处理或对该项目改用 `shared`；遇 `JOB_PROMOTION_BASE_LOST` 重新派工；遇 `JOB_PROMOTION_REVERIFY_FAILED` 续接修复；遇 `JOB_PROMOTION_FAILED`（含 `needs-attention` / `rollbackIncomplete` 与 `preservedUserPaths`）保留现场并按列出路径交人工检查；遇 `JOB_BOUNDARY_VIOLATION`（Worker 越界触碰源仓/Store）默认驳回，仅在人工确认安全后带 `acknowledgeBoundaryViolation: true` 签收。
     - **若当前包需返工（`changes-requested`）**：**立即冻结所有依赖该包的后续子包**（绝不推进尚未通过验收的下游任务）；基于单次验收测试输出与核心改动文件快速汇总失败用例名、报错栈要点、违约点与契约预期，在同回合发出 `delegate_review(..., decision: "changes-requested", note, receiptOnly: true)` 并以 **`continueFromTaskId: taskId` + 原授权 `workspacePath`（及同一 `planNodeId`）** 发起合并返工的 `delegate_submit`（若走纯 MCP 子智能体兜底，仅同阶段短返工可 `send_message` 复用，长等待后新建干净子智能体）；**严禁主智能体在自身高上下文会话中连续运行 `python -c` / `node -e` 交互探针替 Worker 单步调试内部逻辑**（把报错与预期交回 DSH 自主定位修复，并明确要求已通过的接口与测试不得退化）；待当前包返工复验拿到 `accepted` 后才可解锁推进下游子包（若同一难点经 1–2 轮返工仍原地打转，再拆细或向用户汇报）。
<!-- @endblock -->
