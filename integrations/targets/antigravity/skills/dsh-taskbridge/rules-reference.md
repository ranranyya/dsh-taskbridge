<!-- Generated from integrations/core/* + integrations/adapters/antigravity-reference.adapter.md — run `npm run build:integrations` after editing layered sources. -->

# DSH TaskBridge — Antigravity 按需参考手册

仅在遇到以下低频场景时读取对应章节，常规单包派工无需加载本文件。

### 多阶段拆包与 `delegate_plan` 细则
- 跨层易超载或跨仓并行时，指挥端须**先统一画好总图纸（首轮仅通读总架构、跨包共享契约并盘点完整缺口/受影响文件清单防漏改，各子模块详细规范在派发对应子包前按需读取，避免首轮一次性撑大上下文）**。
- 调用 `delegate_plan`（`action: "create"`；批量传 `nodes` 时勿同传顶层 `title`/`goalDescription`，节点内 `parentKey` 与 `parentNodeId` 二选一）按“每个子包能独立跑通轻量定向验证闭环”的边界拆解（全量回归与端到端构建集中在最终收官包统一闭环），按依赖顺序用 `planNodeId`（或 `parentNodeId`）关联派发。
- 上游签收已持久化且隔离任务已成功写回后，下游子包直接用同一授权 `workspacePath` 提交（不传 `continueFromTaskId`）以开启全新 DSH 会话承接前序改动；全部必选子任务通过后调用 `delegate_plan({ action: "review" })` 记录总目标结论。

### 托管阶段链（`start-run`）与 Flash 预审

阶段检查能够提前固定，且中间审查可以阻止错误推进时，使用 Flash 预审。

- **策略契约**：传入 `run: { runId, planId, workspacePath, reviewPolicy: { final: "off" | "advisory", reviewerReadyId? }, stages, integrationChecks }`（2 至 12 阶段，整链检查非空，末阶段与整链检查合计最多五项）。
  - `reviewPolicy.final` 默认为 `"off"`（整链机器检查通过后直接进入 `ready` 由主控终审）；仅在明确需要终包建议时设为 `"advisory"`。
  - 中间必审（`stage.prereview: true`，末阶段禁止设为 `true`）与 `reviewPolicy.final` 独立配置，且**必须预先提供 `stage.acceptanceCriteria`**（1–8 条 `{ id, text }`，ID 匹配 `[A-Za-z0-9][A-Za-z0-9._-]{0,31}` 且阶段内唯一，文本 1–240 Unicode 码点）。
- **Python 运行前提与回退**：按 Antigravity 继承的 `PATH` 确认 `python3 >= 3.8` 可执行。不可用时省略中间预审并以 `final: "off"` 启动托管运行，通过只读 `wait.cmd --run <runId>` / `wait.sh --run <runId>` 等待，或改为逐包派发。
- **可信就绪握手与工作流启动**：具备 `python3 >= 3.8` 时，通过插件托管控制包装（`control.cmd reviewer-ready <runId>` / `control.sh reviewer-ready <runId>`）或在 `workflows/taskbridge-review.py` 中启用就绪握手获取短时一次性 `reviewerReadyId`（凭据与租约令牌严禁写入 MCP 输出、日志或提示词），随后带 `reviewPolicy` 启动 `start-run`，并调用 `run_workflow(ScriptPath, Description, Args)` 启动固定脚本 `workflows/taskbridge-review.py`（`Args` 传入 `{ runId, mcpConfig }`，可附加 `ackFailureEventId`、`registerReadiness` 或 `reattach`）。正常通过或一次条款内返工通过时自动推进，仅遇人工接管、提问、无法验证或整链交付时唤醒主模型。
- 启动前冻结各阶段范围、验证计划和验收条款。Worker 与预审员使用同一份条款。每条阻塞性发现都须引用本阶段登记过的 `criterionId`，每阶段最多自动返工一次。
- 有实证的条款外崩溃、数据丢失、安全问题或越界修改，以 `needs-host` 和 `out-of-contract-critical` 交主控裁决。风格及可读性意见只写 `suggestions`。
- 验收依据绑定当前候选摘要。终包预审仅提供建议，正式验收由主控通过 `delegate_review` 落盘。
- **受管控制入口与主控接管**：受管控制包装统一使用插件目录绝对路径（Windows 为 `%USERPROFILE%\.gemini\config\plugins\dsh-taskbridge\bin\control.cmd`，macOS/Linux 为 `"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/control.sh"`；设置了 `ANTIGRAVITY_CONFIG_DIR`/`GEMINI_CONFIG_DIR` 则替换前缀）。
  - 收到 `needs-host-prereview` 时：先运行 `control.cmd review-material <runId> <eventId>` 读取冻结条款、累计补丁与遗漏原因，核对后运行 `control.cmd host-prereview <runId>`（stdin 传入含绑定字段与 `decision: "pass" | "changes-requested" | "block"`、`note` 的紧凑 UTF-8 JSON）。
  - 无 Flash 手动回退接管 `needs-prereview` 时：先运行 `control.cmd prereview <runId>` 提交 `verdict: "needs-host"`、`invoked: false` 与有界 `skipReason`（如 `"host-manual-takeover"`）；中间关口生成新的 `needs-host-prereview` 后再调用 `host-prereview` 决策（终包建议关口直接收敛至 `ready`）。
  - 收到 `paused` 时停止等待；主动暂停运行 `control.cmd pause-run <runId>` 获取 `pauseId`，确认停止后运行 `control.cmd resume-run <runId> <pauseId>` 恢复同一 `runId`。
  - `wait.cmd --run <runId>` / `wait.sh --run <runId>` 会返回 `needs-prereview`、`needs-host-prereview`、`paused` 与最终 `ready`（携带 `finalPrereview`，终审仍由主控经 `delegate_review` 落盘）。

### 纯 MCP 子智能体兜底路径（仅无终端权限或用户指定时）
- 仅当当前会话无 `run_command` 权限、终端命令审批受限无法无人值守，或用户明确要求走后台子智能体时使用：
  - 调用 `invoke_subagent({ TypeName: "dsh-taskbridge", Model: "flash", Role: "...", Prompt: "..." })`，由后台子智能体循环调用 `delegate_wait({ taskId })`（省略 `waitSeconds`；Antigravity 插件 `mcp_config.json` 已默认配置 150 秒软超时返回 `wait-limit`，落在 180 秒宿主工具上限内）。
  - **省流与防上下文滚雪球红线**：走子智能体兜底时，主控派工前不要读取 `delegate_status`、`delegate_preflight`、`delegate_submit`、`delegate_wait`、`delegate_question_answer`、`delegate_decision`、`delegate_result` 的 MCP schema 文件，也不要读取 `agents/dsh-taskbridge.md`；**仅同一阶段内的短返工可通过 `send_message` 复用同一子智能体，切换新阶段或经历长等待（> 15 分钟）后必须新建干净的 `dsh-taskbridge` 子智能体**，严禁跨阶段无限热复用导致上下文滚雪球。

### 预检、派工特例与事件处置细则
- **共享模式脏仓确认**（仅 `isolation: "shared"` 出现 `PREFLIGHT_DIRTY_REPOSITORY`）：`autoPreflight: true` 返回 `submitted: false`；检查 `facts.changedPaths` / `facts.sensitivePaths`（必要时独立调 `delegate_preflight`），确认原地执行安全后省略 `autoPreflight` 与 `overrides` 直接提交并要求 Worker 保留无关改动；风险不明先问用户。
- **linked worktree / `.git` 文件检出与未确认回执**：预检返回 `facts.gitFile` 时先向用户确认 `facts.writeTarget`，显式提交或启动 run 时将 `facts.checkoutConfirmation` 传入 `checkoutConfirmation` 并关闭 `autoPreflight`。`outcomeConfirmed=false` 时先按原 ID 对账再决定下一步。
- **`agentTeams` 与 `verificationPlan`**：仅在用户明确指定开启或关闭团队时传 `agentTeams: true/false`；宿主不支持时显式传参会被直接拒绝，须原样回报切勿改值重试，默认关闭未生效时报 `applied: false`。仅在明确要求交付后机器门禁或 `start-run` 托管阶段时附 `verificationPlan`（准确 `argv`、仓库相对 `cwd`、`minPassed`/`maxSkipped`）。若兼容路径手动传 `wait: true` 返回 `submitted: true` 伴 `waitError`，切勿重复提交，直接用 `submitReceipt.taskId` 续等。
- **单包优先与 `start-run` 门槛**：单包能交付就走单包；仅在确实需要分阶段且依赖、范围与验收条件全部可提前冻结时才使用 `delegate_plan` 的 `start-run`（依赖前包调查或决策的链条逐包续接）。
- **`question`（任务决策与离线待办）**：普通工具权限由 DSH 原生 Auto Review（`never` 终态拒绝）处理，问答绝不授予权限。Worker 因真实任务决策（需求澄清、关键方案变更、范围变化、用户选择、受阻替代方案）暂停时，核对任务归属、`decisionId`、`decisionRevision`、`liveDeadlineAt` 与 `questionAnswerable: true`（残缺/脱敏问题严禁作答；缺用户授权先问用户）：
  - **原计划内澄清**：调 `delegate_question_answer({ taskId, requestId, decisionId?, revision?, idempotencyKey?, answers, waitAfterAnswer: false })`（纯 MCP 兜底可设 `waitAfterAnswer: true`），答完立即再挂后台 CLI wait；若 `answerReceipt.applied === true` 且附 `waitError`，切勿重发，直接继续等待；若 `confirmation === "unknown"` 先调 `delegate_result` 或 `delegate_decision({ action: "get", taskId })` 核实。
  - **扩圈、改方案或终止**：不得用实时回答放宽范围；先调 `delegate_decision({ action: "resolve", taskId, decisionId, revision, resolution: "stop_for_redispatch" | "terminate", note })` 停止旧轮并确认停止，再按新边界提交后续任务。
  - **离线/超时/交付待办**（`decisionRequired: true`、`answerable: false` 或重连后 `openDecisionCount > 0`）：用 `delegate_decision({ action: "list" | "get" | "resolve" })` 拉取并结案，绝不重放已过期实时调用。
- **`needs-verification` 与计数/策略阻断**：核对环境阻塞与候选摘要；原生沙箱可重跑后，调用插件托管控制脚本（Windows `%USERPROFILE%\.gemini\config\plugins\dsh-taskbridge\bin\control.cmd reverify <taskId>`，macOS/Linux `"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/control.sh" reverify <taskId>`，设置了 `ANTIGRAVITY_CONFIG_DIR`/`GEMINI_CONFIG_DIR` 则替换前缀）经 stdin 传入 `{"candidate":"<digest>"}`。持续环境错误请操作者在 DSH Desktop 确认宿主复验，通过后对同一 `taskId`/`runId` 续等。遇 `JOB_VERIFICATION_COUNT_MISMATCH` / `AUTO_REVIEW_DRIFT` / `AUTO_REVIEW_FAILED` / `JOB_LOCAL_EXECUTION_BLOCKED` 核对回执，不降级重试，由主控决策。
- **`attention`**：`checkpoint: "failure"` 时决策后挂后台等待追加 `--ack-failure-event-id <eventId>`（或纯 MCP `delegate_wait({ taskId, ackFailureEventId })`）；`checkpoint: "progress"` 时查看 `progress` 确认无实质异常则继续等待（DSH 内部运行与本机自检不会重置该计时）。
- **瞬时断线与故障恢复**：失败阶段最多顺序重试 3 次；提交回执丢失时，已知 `taskId` 就续等，持有原 `requestId` 用同一 ID 与原参数重放，其余先查只读事实；3 次仍失败时，将检查点事实（目标与验收、各次报错、`taskId`、来源/执行路径、工作区模式、DSH 工作区与会话 ID、已完成与剩余工作）保存到工作区再暂停。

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
