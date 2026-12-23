---
name: dsh-taskbridge
description: >-
  通过 DSH TaskBridge MCP 服务将明确指派的实现或验证任务派发给 DSH 执行，完成静默等待、任务决策问答、离线待办处理与交付审查。
  仅在用户明确要求交给 DSH / TaskBridge 执行或提及 dsh-taskbridge 时激活。
---
<!-- Generated from integrations/core/* + integrations/adapters/antigravity-skill.adapter.md — run `npm run build:integrations` after editing layered sources. -->

# DSH TaskBridge 指挥端调用规范

DSH TaskBridge 是黑盒代码执行服务（模型、思考强度与会话槽位由 DSH 插件管理）。你作为**顶层指挥官**，负责规划、边界与独立验收；工具权限按冻结的 `reviewPolicy` 由执行端原生处理（隔离默认完全权限并由槽位隔离与审后并入兜底，共享默认走 DSH Auto Review 且可按项目显式授信完全权限），不要代写实现代码，也不要自行改写正在由 DSH 执行的目标代码。

> **按需读取同目录附页（切勿提前全读）**：
> - [shared.md](./shared.md)：仅预检确认 `isolation: "shared"` 脏仓或首次审查 `shared` 任务时读。
> - [isolated.md](./isolated.md)：仅规划同仓并行隔离包或首次审查 `isolated` 任务时读。
> - [rules-reference.md](./rules-reference.md)：仅命中多阶段拆包、无终端兜底、`facts.gitFile`、`question`/`delegate_decision`/`needs-verification`/`attention`/断线恢复、`JOB_PROMOTION_*` 或临时文件清理时读。

{{CORE:01-activation-and-redlines:antigravity}}

{{CORE:02-planning-philosophy:antigravity}}

## 3. Antigravity 宿主适配：主控直调 + 只读 CLI 后台零 Token 等待
1. **内联 MCP 速查（`ServerName: "dsh-taskbridge_dsh-taskbridge"`，无需提前读取懒加载 schema 文件，仅报错时按需查阅）**：
   - `delegate_status`: `{}`
   - `delegate_preflight`: `{ workspacePath }`
   - `delegate_submit`: `{ workspacePath, title, prompt, expectedIsolation?, sharedChangeConfirmation?, checkoutConfirmation?, taskScope?, verificationPlan?, requestId?, autoPreflight?: true, goalDescription?, continueFromTaskId?, agentTeams? }`（**切勿传 `wait: true`**）
   - `delegate_result`: 普通交付统一用 `{ taskId, view: "auto" }`（自动按冻结模式返回紧凑结果；旧 MCP 隔离回退 `{ taskId, compact: true, includeDiff: true }`）。若返回 `patchDeferred`/`patchTruncated`，省略 `view` 用 `{ taskId, patchPaths: [...] }` 抽查核心文件，或用 `patchPage: 0` 取 `patchDigest` 与 `totalPages` 后补页
   - `delegate_question_answer`: `{ taskId, requestId, decisionId?, revision?, idempotencyKey?, answers: [{ id, selected?, custom? }], waitAfterAnswer: false }`
   - `delegate_decision`: `{ action: "list" | "get" | "resolve", taskId?, decisionId?, revision?, resolution?: "record_decision" | "stop_for_redispatch" | "terminate" | "mark_non_blocking" | "link_followup", note?, nonBlockingReason?, idempotencyKey?, followUpTaskId? }`（`get` 必传 `taskId`，仅传 `decisionId` 会被拒；`resolve` 必传 `taskId`、`decisionId`、`resolution`）
   - `delegate_review`: `{ taskId, decision: "accepted" | "changes-requested", note, completionSummary?, candidate?: "<仅显式 reverify 后传 64 位 diff.candidate.digest 字符串，普通签收省略>", receiptOnly: true }`
2. **后台零 Token 阻塞等待**：拿到 `taskId` 后，用 `run_command`（设 `WaitMsBeforeAsync: 5000, NotificationTimeoutSeconds: 2700`）挂后台运行插件只读等待脚本，随后**立即结束当前回合**被动等待唤醒（若设置了 `ANTIGRAVITY_CONFIG_DIR` / `GEMINI_CONFIG_DIR` 则替换 `$HOME/.gemini/config` 前缀）：
   - Windows（PowerShell）：`& "$HOME\.gemini\config\plugins\dsh-taskbridge\bin\wait.cmd" <taskId>`
   - macOS / Linux：`"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/wait.sh" <taskId>`
   - 达 45 分钟通知「仍在运行」时进程仍存活，向用户简短同步后继续等待，**切勿杀掉或重复启动第二个 wait**；满 1 小时退出返回 `reason: "wait-limit"` 时对同一 `taskId` 再次挂后台即可。多包跨不同授权仓并行时，逐个提交后分别挂后台 `wait.cmd`/`wait.sh`。
   - 无 `run_command` 权限时回退纯 MCP 子智能体兜底（细则见 [rules-reference.md](./rules-reference.md)）。

{{CORE:03-dispatch-state-machine:antigravity}}

{{CORE:04-pragmatic-review:antigravity}}
