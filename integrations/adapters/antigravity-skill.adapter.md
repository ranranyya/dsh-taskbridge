---
name: dsh-taskbridge
description: >-
  通过 DSH TaskBridge MCP 服务将明确指派的实现或验证任务派发给 DSH 执行，完成静默等待、任务决策问答、离线待办处理与交付审查。
  仅在用户明确要求交给 DSH / TaskBridge 执行或提及 dsh-taskbridge 时激活。
---
<!-- Generated from integrations/core/* + integrations/adapters/antigravity-skill.adapter.md — run `npm run build:integrations` after editing layered sources. -->

# DSH TaskBridge 指挥端调用规范

DSH TaskBridge 对本端而言是一个**黑盒代码执行服务**：底层 API 提供方、执行模型、思考强度、执行模式与槽位租约与 DSH 原生会话放置均由 DSH 插件内部管理。
你作为**顶层指挥官**，负责理解需求、拆分子任务、指明工作方向与边界、处理运行中的重大任务决策，并在交付后务实审查验收；普通工具风险由 DSH 原生 Auto Review 在执行端处理，不要代写具体实现代码，也不要自行改写正在由 DSH 执行的目标代码。

{{CORE:01-activation-and-redlines:antigravity}}

{{CORE:02-planning-philosophy:antigravity}}

## 3. Antigravity 宿主适配：默认主控直调 + 只读 CLI 后台零 Token 等待（无终端权限时回退子智能体）
- **默认主路（推荐：0 辅助子智能体、0 轮询、0 等待 Token）**：主智能体完成第 2 节拆包与方向规划后，直接调用 MCP 工具完成预检与派工，再用插件内置的只读等待脚本通过 `run_command` 挂后台异步等待——等待期间直接结束当前回合，任务产生可操作事件或完成时系统自动唤醒主控：
  1. **内联 MCP 速查（`ServerName: "dsh-taskbridge_dsh-taskbridge"`，无需提前读取懒加载 schema 文件，仅报错时按需查阅）**：
     - `delegate_status`: `{}`
     - `delegate_preflight`: `{ workspacePath }`
     - `delegate_submit`: `{ workspacePath, title, prompt, taskScope?, verificationPlan?, requestId?, autoPreflight?: true, goalDescription?, planNodeId?, parentNodeId?, continueFromTaskId?, agentTeams? }`（普通单包默认省略 `verificationPlan`，可按需附 `taskScope: { revision, writeRoots?, protectedPaths? }`。**切勿传 `wait: true`**，立即取得 `taskId` 与回执）
     - `delegate_result` 共享模式用 `{ taskId, compact: true, includeDiff: false }`，隔离模式用 `{ taskId, includeDiff: true }`（出现 `detailsOmitted` 时，缺哪项再按需查询）
     - `delegate_question_answer`: `{ taskId, requestId, decisionId?, revision?, idempotencyKey?, answers: [{ id, selected?, custom? }], waitAfterAnswer: false }`（答完后立即再挂后台 CLI wait；仅用于原计划内澄清）
     - `delegate_decision`: `{ action: "list" | "get" | "resolve", taskId?, decisionId?, revision?, resolution?: "record_decision" | "stop_for_redispatch" | "terminate" | "mark_non_blocking" | "link_followup", note?, idempotencyKey?, followUpTaskId? }`（低频离线待办查询与结案，或扩圈前停止旧轮）
     - `delegate_review`: `{ taskId, decision: "accepted" | "changes-requested", note, completionSummary?, candidate?, receiptOnly: true }`
     - `delegate_plan`: `{ action: "create" | "review" | "start-run", workspacePath?, title?, goalDescription?, nodes?, nodeId?, decision?, note?, run? }`
  2. **后台零 Token 阻塞等待（核心）**：拿到 `taskId` 后，用 `run_command`（设 `WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 2700`）运行插件托管的只读等待包装脚本，然后**立即停止调用其他工具并结束当前回合**被动等待唤醒：
     - Windows（PowerShell）：`& "$HOME\.gemini\config\plugins\dsh-taskbridge\bin\wait.cmd" <taskId>`
     - macOS / Linux：`"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/wait.sh" <taskId>`
     - （若设置了 `ANTIGRAVITY_CONFIG_DIR` / `GEMINI_CONFIG_DIR` 则替换 `$HOME/.gemini/config` 前缀；确认重复失败提醒时追加 `--ack-failure-event-id <eventId>`。）
     - 该包装脚本内部只读调用同一本地回环 `/dsh-delegate/x/tasks/observe`（最长单次 3600s），退出时在 stdout 打印一条紧凑 JSON（`reason`: `ready` / `question` / `attention` / `needs-verification` / `failed` / `cancelled` / `interrupted` / `wait-limit`）。
     - 若到达 45 分钟 `NotificationTimeoutSeconds` 通知「仍在运行」，后台等待进程依然存活，向用户简短同步后继续被动等待，**切勿杀掉它或重复启动第二个 wait 进程**；若满 1 小时退出并输出 `reason: "wait-limit"`，对同一 `taskId` 再次挂后台等待即可。
  3. **多包并行**：需要跨不同授权工作区并行派发多个互不冲突的子包时（同一工作区自动串行互斥），逐个 `delegate_submit` 后分别 `run_command` 挂后台 `wait.cmd`/`wait.sh`，各自完成时系统自动分别唤醒，同样零辅助 Token。
- **纯 MCP 兜底路径（仅当当前会话无 `run_command` 权限、终端命令审批受限导致无法无人值守，或用户明确要求走后台子智能体时）**：
  - 调用 `invoke_subagent({ TypeName: "dsh-taskbridge", Model: "flash", Role: "...", Prompt: "..." })` 由后台子智能体走纯 MCP `delegate_wait`（内置 150s 软超时返回精简 `wait-limit`）。
  - **严格省流与防上下文滚雪球边界**：走子智能体兜底时，主控派工前不要读取 `delegate_status`、`delegate_preflight`、`delegate_submit`、`delegate_wait`、`delegate_question_answer`、`delegate_decision`、`delegate_result` 的 MCP schema 文件，也不要读取 `agents/dsh-taskbridge.md`；**仅同一阶段内的短返工可通过 `send_message` 复用同一子智能体，切换新阶段或经历长等待（> 15 分钟）后必须新建干净的 `dsh-taskbridge` 子智能体**，严禁跨阶段无限热复用导致上下文滚雪球。

### 托管阶段链与 Flash 预审

阶段检查能够提前固定，且中间审查可以阻止错误推进时，使用 Flash 预审。

- **策略契约**：传入 `run: { runId, planId, workspacePath, reviewPolicy: { final: "off" | "advisory", reviewerReadyId? }, stages, integrationChecks }`（2 至 12 阶段，整链检查非空，末阶段与整链检查合计最多五项）。
  - `reviewPolicy.final` 默认为 `"off"`（整链机器检查通过后直接进入 `ready` 由主控终审）；仅在明确需要终包建议时设为 `"advisory"`。
  - 中间必审（`stage.prereview: true`，末阶段禁止设为 `true`）与 `reviewPolicy.final` 独立配置，且**必须预先提供 `stage.acceptanceCriteria`**（1–8 条 `{ id, text }`，ID 匹配 `[A-Za-z0-9][A-Za-z0-9._-]{0,31}` 且阶段内唯一，文本 1–240 Unicode 码点）。
  - **旧格式兼容**：既有 `flash: true`（终包建议与 `finalFlashReview`）仍兼容，但**严禁混用 `flash` 与 `reviewPolicy`**。
- **Python 运行前提与回退**：按 Antigravity 继承的 `PATH` 确认 `python3 >= 3.8` 可执行。不可用时，可省略中间预审并以 `final: "off"` 启动托管运行，通过只读的 `wait.cmd --run <runId>` / `wait.sh --run <runId>` 等待，也可逐包派发。
- **可信就绪握手与工作流启动**：具备可用 `python3 >= 3.8` 时，通过插件托管控制包装（`control.cmd reviewer-ready <runId>` / `control.sh reviewer-ready <runId>`）或在 `workflows/taskbridge-review.py` 中启用就绪握手获取短时一次性的 `reviewerReadyId`（凭据与租约令牌仅留本地后台进程，严禁写入 MCP 输出、日志或提示词），随后带 `reviewPolicy` 启动 `start-run`，并调用 `run_workflow(ScriptPath, Description, Args)` 启动固定脚本 `workflows/taskbridge-review.py`（`Args` 传入 `{ runId, mcpConfig }`，可附加 `ackFailureEventId`、`registerReadiness` 或 `reattach`）。按宿主提示批准固定脚本后，由该后台流跨 `wait-limit` 静默等待整项运行；正常通过或一次条款内返工通过时自动推进，仅遇人工接管、权限、提问、无法验证或整链交付时唤醒主模型。
{{CORE:05-managed-run-prereview:rules}}

- **受管控制入口与主控接管**：受管控制包装统一使用插件目录绝对路径（默认 Windows 为 `%USERPROFILE%\.gemini\config\plugins\dsh-taskbridge\bin\control.cmd`，macOS / Linux 为 `"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/control.sh"`；若设置了 `ANTIGRAVITY_CONFIG_DIR` / `GEMINI_CONFIG_DIR` 则替换前缀）。
  - 收到 `needs-host-prereview`（材料截断/扣留、Flash 不可用、条款外硬风险、一次返工后仍不满足或审查租约失效）时：先运行受管 `control.cmd review-material <runId> <eventId>` 读取同一候选的冻结条款、累计补丁、阶段变更摘要与遗漏原因；核对后运行 `control.cmd host-prereview <runId>`（stdin 传入含绑定字段与 `decision: "pass" | "changes-requested" | "block"`、`note` 的紧凑 UTF-8 JSON）。
  - 无 Flash 手动回退接管 `needs-prereview` 时：先以受管 `control.cmd prereview <runId>` 显式提交 `verdict: "needs-host"`、`invoked: false` 与有界 `skipReason`（如 `"host-manual-takeover"`）；中间关口会生成新的 `needs-host-prereview` 事件，再按新事件调用 `control.cmd host-prereview <runId>` 决策（终包建议关口则会直接收敛至 `ready`）。
  - 收到 `paused` 时停止等待。主动暂停可运行 `control.cmd pause-run <runId>` 取得 `pauseId`。确认原生停止后，通过 `control.cmd resume-run <runId> <pauseId>` 恢复同一 `runId`。
- **最终验收**：最终 `ready` 携带 `finalPrereview`（含 `mode`、调用或跳过原因和发现项）。主控独立核对最终 `taskId` 并通过 `delegate_review` 落盘。

{{CORE:03-dispatch-state-machine:antigravity}}

{{CORE:04-pragmatic-review:antigravity}}

{{CORE:03-dispatch-state-machine:host-contract}}

预检返回 facts.gitFile 时先确认 facts.writeTarget。显式提交或启动 run 时将 facts.checkoutConfirmation 传入 checkoutConfirmation，关闭 autoPreflight。outcomeConfirmed=false 时先按原 ID 对账。
