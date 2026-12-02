---
name: dsh-taskbridge
description: >-
  通过 DSH TaskBridge MCP 服务将明确指派的实现或验证任务派发给 DSH 执行，完成静默等待、单次权限审批、提问答复与交付审查。
  仅在用户明确要求交给 DSH / TaskBridge 执行或提及 dsh-taskbridge 时激活。
---
<!-- Generated from integrations/core/* + integrations/adapters/antigravity-skill.adapter.md — run `npm run build:integrations` after editing layered sources. -->

# DSH TaskBridge 指挥端调用规范

DSH TaskBridge 对本端而言是一个**黑盒代码执行服务**：底层 API 提供方、执行模型、思考强度、Git 工作树隔离与 DSH 原生会话放置均由 DSH 插件内部管理。
你作为**顶层指挥官**，负责理解需求、拆分子任务、指明工作方向与边界、处理运行中的权限/提问决策，并在交付后务实审查验收；不要代写具体实现代码，也不要自行改写正在由 DSH 执行的目标代码。

{{CORE:01-activation-and-redlines:antigravity}}

{{CORE:02-planning-philosophy:antigravity}}

## 3. Antigravity 宿主适配：默认主控直调 + 只读 CLI 后台零 Token 等待（无终端权限时回退子智能体）
- **默认主路（推荐：0 辅助子智能体、0 轮询、0 等待 Token）**：主智能体完成第 2 节拆包与方向规划后，直接调用 MCP 工具完成预检与派工，再用插件内置的只读等待脚本通过 `run_command` 挂后台异步等待——等待期间直接结束当前回合，任务产生可操作事件或完成时系统自动唤醒主控：
  1. **内联 MCP 速查（`ServerName: "dsh-taskbridge_dsh-taskbridge"`，无需提前读取懒加载 schema 文件，仅报错时按需查阅）**：
     - `delegate_status`: `{}`
     - `delegate_preflight`: `{ workspacePath, allowShared? }`
     - `delegate_submit`: `{ workspacePath, title, prompt, verificationPlan?, autoPreflight?: true, allowShared?, goalDescription?, planNodeId?, parentNodeId?, continueFromTaskId?, reuseWorktreeFromTaskId?, intermediateStage?, verifiedParent?, agentTeams?, overrides?: { isolation: "shared" } }`（指定验收时填 `verificationPlan`。**切勿传 `wait: true`**，立即取得 `taskId` 与回执）
     - `delegate_result`: `{ taskId, compact: true, includeDiff: false }`（出现 `detailsOmitted` 时，缺哪项再按需查询）
     - `delegate_permission_decide`: `{ taskId, requestId, decision: "allow-once" | "reject", fingerprint?, reason?, scope?: "once" | "task-command", waitAfterDecision: false }`（批完后立即再挂后台 CLI wait）
     - `delegate_question_answer`: `{ taskId, requestId, answers: [{ id, selected?, custom? }], waitAfterAnswer: false }`（答完后立即再挂后台 CLI wait）
     - `delegate_review`: `{ taskId, decision: "accepted" | "changes-requested", note, completionSummary?, candidate?, receiptOnly: true }`
     - `delegate_plan`: `{ action: "create" | "review" | "start-run", workspacePath?, title?, goalDescription?, nodes?, nodeId?, decision?, note?, run? }`
  2. **后台零 Token 阻塞等待（核心）**：拿到 `taskId` 后，用 `run_command`（设 `WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 2700`）运行插件托管的只读等待包装脚本，然后**立即停止调用其他工具并结束当前回合**被动等待唤醒：
     - Windows（PowerShell）：`& "$HOME\.gemini\config\plugins\dsh-taskbridge\bin\wait.cmd" <taskId>`
     - macOS / Linux：`"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/wait.sh" <taskId>`
     - （若设置了 `ANTIGRAVITY_CONFIG_DIR` / `GEMINI_CONFIG_DIR` 则替换 `$HOME/.gemini/config` 前缀；确认重复失败提醒时追加 `--ack-failure-event-id <eventId>`。）
     - 该包装脚本内部只读调用同一本地回环 `/dsh-delegate/x/tasks/observe`（最长单次 3600s），退出时在 stdout 打印一条紧凑 JSON（`reason`: `ready` / `permission` / `question` / `attention` / `needs-verification` / `failed` / `cancelled` / `interrupted` / `wait-limit`）。
     - 若到达 45 分钟 `NotificationTimeoutSeconds` 通知「仍在运行」，后台等待进程依然存活，向用户简短同步后继续被动等待，**切勿杀掉它或重复启动第二个 wait 进程**；若满 1 小时退出并输出 `reason: "wait-limit"`，对同一 `taskId` 再次挂后台等待即可。
  3. **多包并行**：需要并行派发多个互不冲突的子包时，逐个 `delegate_submit` 后分别 `run_command` 挂后台 `wait.cmd`/`wait.sh`，各自完成时系统自动分别唤醒，同样零辅助 Token。
- **纯 MCP 兜底路径（仅当当前会话无 `run_command` 权限、终端命令审批受限导致无法无人值守，或用户明确要求走后台子智能体时）**：
  - 调用 `invoke_subagent({ TypeName: "dsh-taskbridge", Model: "flash", Role: "...", Prompt: "..." })` 由后台子智能体走纯 MCP `delegate_wait`（内置 150s 软超时返回精简 `wait-limit`）。
  - **严格省流与防上下文滚雪球边界**：走子智能体兜底时，主控派工前不要读取 `delegate_status`、`delegate_preflight`、`delegate_submit`、`delegate_wait`、`delegate_permission_decide`、`delegate_question_answer`、`delegate_result` 的 MCP schema 文件，也不要读取 `agents/dsh-taskbridge.md`；**仅同一阶段内的短返工可通过 `send_message` 复用同一子智能体，切换新阶段（`reuseWorktreeFromTaskId`）或经历长等待（> 15 分钟）后必须新建干净的 `dsh-taskbridge` 子智能体**，严禁跨阶段无限热复用导致上下文滚雪球。

### Flash + CLI 试点

用户启用 Flash 试点时，用 `delegate_plan` 的 `start-run` 授权同一 SOURCE 上的串行计划。传入 `run: { runId, planId, workspacePath, stages, integrationChecks, flash: true }`，每一项 `stages` 填 `nodeId`、`prompt`、`verificationPlan`，最后一包与整链检查合计最多五项。只在确实需要先审的中间包设 `prereview: true`。没有前置关口时，默认只在整链检查通过之后调用一次 Flash。

用 Antigravity `/run-workflow` 启动插件目录内固定的 `workflows/taskbridge-review.py`，传入 `runId` 和同一插件目录内 `mcp_config.json` 的绝对路径作为 `mcpConfig`。按宿主提示批准固定脚本。由这一路等待整项运行。遇权限、提问或阻断按回执里的 `taskId` 处理，随后重挂同一 `runId`。宿主无法运行脚本时，用 `wait.cmd --run <runId>` 主控接管。收到预审关口时，用受管 control 的 `review-material <runId> <eventId>` 取得同一候选材料，用 `prereview <runId>` 从 stdin 回传绑定字段和结构化结论，前置关口须有有效通过回执。整链集中预审无法运行时可用 `needs-host` 交回主控直审。最终 `ready` 由主模型核对并在最终 `taskId` 落盘终审。

{{CORE:03-dispatch-state-machine:antigravity}}

{{CORE:04-pragmatic-review:antigravity}}
