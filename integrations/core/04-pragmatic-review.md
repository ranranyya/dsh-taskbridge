# L2.4 务实审查与验收闭环（Pragmatic Review & Closure）

- **职责**：定义统一的独立验收标准——**严守规范与真实缺陷，拒绝因个人代码洁癖或超纲假设反复打回返工**，并确保审查结论持久化落盘。
- **向上层（L1 适配壳）提供**：跨平台一致的审查尺度、返工合并策略与持久化验收契约。

<!-- @block: codex -->
## REVIEW BOUNDARY (PRAGMATIC ACCEPTANCE)
When the specified checks passed for the current candidate, start with `diff.incremental`,
open review findings and affected contracts. Carry forward a durably accepted packet when its
contents and relevant dependencies are unchanged. Revisit affected areas when interfaces, data
formats, dependencies or test configuration change, or when the diff is missing or truncated.
Reuse passing checks only for the recorded snapshot. Confirm the final `sourceSync`.
For a reverified delivery, pass its current `diff.candidate.digest` as `candidate` when accepting it.
1. Report task state, actual provider/model/effort from the result, confirmed `agentTeams` /
   `agentTeamsOrigin` / `team.applied` / `team.enabled`, actual execution directory, DSH
   workspace/session identity, changed-file summary, verification evidence and limitations. Codex
   remains responsible for reviewing changes/tests, accepting or requesting changes, and deciding
   any follow-up. Never commit, push, or read/store/relay credentials or connection tokens.
2. **Pragmatic acceptance bar (prevent nitpick rework)**: judge against the designated test suite,
   explicit spec contracts, error codes and documented boundaries. Request changes
   (`changes-requested`, consolidated into ONE follow-up via `continueFromTaskId`, freezing
   dependent downstream packets) ONLY for genuine spec/requirement violations, real functional or
   edge-case bugs, failing/missing required tests, out-of-scope edits, or leftover temp/junk files.
   **Do NOT invent adversarial out-of-spec fuzz probes** (e.g. contrived out-of-spec extremes or
   artificial edge cases not implied by the specification) to reject passing deliveries. Focus
   review on core changed implementation files, the structured delivery report and objective failure
   evidence (`execution.handoff`, `execution.observedFailures`, `execution.verification`, and
   `execution.text` / `execution.finalText`). Run a bounded check when the candidate lacks valid
   verification evidence. Confirm 0 failures and no unexpected skips, without reading lengthy boilerplate test files or
   truncated log dumps line-by-line unless diagnosing a failure or skip. If the worker stopped and
   reported a verified out-of-scope blocker or `needsHostDecision` item that blocks the overall goal
   or end-to-end checks, explicitly decide it: authorize an expanded scope with clear boundaries and
   direction in the follow-up (`continueFromTaskId`) or next packet, or explicitly note it as
   non-blocking rather than silently ignoring it. If verification fails,
   send the failing test names, traceback/assertion summary, and contract expectation back via
   `continueFromTaskId` rather than running multi-turn `python -c` / `node -e` interactive
   debugging loops in Codex. Consolidate all defects in
   the first review (converging within 1 rework round); record minor style preferences or
   out-of-spec extremes as non-blocking notes and accept (`accepted`).
<!-- @endblock -->

<!-- @block: antigravity -->
指定检查通过且匹配当前快照时，先看 `diff.incremental`、上轮尚未关闭的问题及受影响的契约。前包已持久接受且内容和相关依赖未变时沿用其审查结论。接口、数据格式、依赖或验收配置变化，或增量缺失、截断时，复查受影响的部分。先确认中间包凭证已落盘，再推进依赖它的包。
复验后的通过决定须在 `delegate_review` 的 `candidate` 中传入当前 `diff.candidate.digest`。
## 5. 务实审查与验收闭环
1. **获取交付证据**：在后台等待返回 `ready`（执行结束，不等于验收通过）或 `failed` / `cancelled` / 终态 `interrupted` 后，调用一次 `delegate_result({ taskId, compact: true, includeDiff: false })`（控制返回 `< 4 KB` 避免触发宿主截断重读；若不直接读 `executionWorkspacePath` 而需在回执内看补丁可省略 `compact` 与 `includeDiff`；如 `noteOmitted: true` 可按 `reviewNoteOffset`/`reviewNoteLimit` 分页读取；如 `completionSummaryOmitted: true` 可按 `completionSummaryOffset`/`completionSummaryLimit` 分页读取）。**若使用纯 MCP 子智能体兜底且子智能体已回报完整结构化交付证据（含 `taskId`、`executionWorkspacePath`、隔离模式、DSH 归属、`agentTeams` 生效状态、审批摘要、变更文件列表与测试结果），主智能体无需重复调用 `delegate_result`**；仅当回报缺失关键字段、出现审批拒绝/异常中断或需核查详情时再补调。
2. **务实独立审查与轻量落盘**：先核对执行端的结构化交付单与客观故障证据（`delivery` / `execution.handoff` 中的 `completed`、`checks`、`problems`、`needsHostDecision`，以及引擎自动采集的 `execution.observedFailures`、`execution.verification`；若无结构化交接单则读 `execution.text`），再基于 `executionWorkspacePath` 核查核心业务改动。`execution.verification` 的 `snapshot` 等于当前 `diff.candidate.digest` 且覆盖指定检查时，直接用凭证核对状态、失败数和异常跳过。仅在缺少有效凭证时，才在执行工作区补跑一次范围明确的验收检查。通过必须满足 0 失败且**无异常跳过用例**；仅在出现失败或异常跳过时定向查看日志。**若执行端遵守红线停手并汇报了范围外缺口、`problems` 或 `needsHostDecision` 阻断总目标/端到端测试，主智能体必须显式裁决**：确认属总目标真实依赖时，在返工（`continueFromTaskId`）或下一子包中明确扩圈授权并给出修复方向与边界，切勿无视汇报仍要求死守旧范围；确属无关基线问题才显式标为非阻塞。
   - **务实验收标准（杜绝洁癖返工）**：以目标测试套件通过及规范明文列出的功能、边界和错误码为准；**仅当**存在违背明确需求/规范、真实功能或边界 Bug、测试失败/缺失或异常跳过、越界修改或遗留临时垃圾文件时，才判为 `changes-requested`。**严禁自行构造规范未要求的超纲对抗性 Fuzz 探针**（如规范未要求的极端构造输入或人为超纲边界）去打回已通过测试的交付；对于代码风格偏好、与预设写法不同但结果正确、或规范未要求的假设性极端场景，记为非阻塞备注直接 `accepted`。首轮审查须一次性列全全部实质违约点，常规任务返工收敛在 **1 轮以内**，杜绝挤牙膏式多轮打回。
   - **轻量落盘（默认传 `receiptOnly: true`）**：**必须**调用 `delegate_review({ taskId, decision: "accepted" | "changes-requested", note, completionSummary?, receiptOnly: true })` 写回审查结论（`completionSummary` 为可选字符串，不填时直接省略该字段、切勿传 `null`；传 `receiptOnly: true` 仅返回精简持久化回执与可选 `sourceSync`，避免全量任务快照触发大文件落盘重读；完整参数签名已在此给出可直接调用，仅在需核对 schema 细则或调用报错时再读 `delegate_review.json`），确认返回 `reviewPersistence.state === "saved"` 且 `reviewPersistence.durable === true`（若为 `saving` / `timed-out` 须如实报告落盘未确认；若为 `failed` 可重试）；绝不跳过审查直接宣告完成。
   - **通过快车道 vs 返工止血车道**：
     - **若当前包通过（`accepted`）**：确认当前包审查已落盘后再提交下游。登记了程序验收的链可用 `verifiedParent: true` 校验重用前包的已测快照。取得新 `taskId` 后挂后台等待。最终包确认 `sourceSync.applied` 后再结案。
     - **隔离工作树收官与自动写回（`worktree` 模式）**：单任务或整条任务链最终 `accepted` 后，TaskBridge 自动执行零破坏冲突预检并将已验收改动安全同步回 `sourcePath`（不自动 `git commit`）。**严禁宿主端另起脚本拷贝、打补丁或回 `sourcePath` 重跑测试**。若回执 `sourceSync.applied === true`，直接汇报已安全写回原工作目录与 `executionWorkspacePath`；若 `sourceSync.applied === false`，如实汇报 `sourceSync.reason`、`conflictingPaths` 与 `executionWorkspacePath` 供用户决定。
     - **若当前包需返工（`changes-requested`）**：**立即冻结所有依赖该包的后续子包**（绝不带病往下派）；基于单次验收测试输出与核心改动文件快速汇总失败用例名、报错栈要点、违约点与契约预期，在同回合发出 `delegate_review(..., decision: "changes-requested", note, receiptOnly: true)` 并以 **`continueFromTaskId: taskId` + 原授权 `workspacePath`（及同一 `planNodeId`）** 发起合并返工的 `delegate_submit`（若走纯 MCP 子智能体兜底，仅同阶段短返工可 `send_message` 复用，长等待后新建干净子智能体）；**严禁主智能体在自身高上下文会话中连续运行 `python -c` / `node -e` 交互探针替 Worker 单步调试内部逻辑**（把报错与预期交回 DSH 自主定位修复，并明确要求已通过的接口与测试不得退化）；待当前包返工复验拿到 `accepted` 后才可解锁推进下游子包（若同一难点经 1–2 轮返工仍原地打转，再拆细或向用户汇报）。
<!-- @endblock -->
