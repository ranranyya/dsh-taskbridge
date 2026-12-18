<!-- Generated from integrations/core/* + integrations/adapters/antigravity-reference.adapter.md — run `npm run build:integrations` after editing layered sources. -->

# DSH TaskBridge — Antigravity 按需参考手册

仅在遇到以下低频场景时读取对应章节，常规单包派工无需加载本文件。

{{CORE:02-planning-philosophy:antigravity-reference}}

### 托管阶段链（`start-run`）与 Flash 预审

阶段检查能够提前固定，且中间审查可以阻止错误推进时，使用 Flash 预审。

- **策略契约**：传入 `run: { runId, planId, workspacePath, reviewPolicy: { final: "off" | "advisory", reviewerReadyId? }, stages, integrationChecks }`（2 至 12 阶段，整链检查非空，末阶段与整链检查合计最多五项）。
  - `reviewPolicy.final` 默认为 `"off"`（整链机器检查通过后直接进入 `ready` 由主控终审）；仅在明确需要终包建议时设为 `"advisory"`。
  - 中间必审（`stage.prereview: true`，末阶段禁止设为 `true`）与 `reviewPolicy.final` 独立配置，且**必须预先提供 `stage.acceptanceCriteria`**（1–8 条 `{ id, text }`，ID 匹配 `[A-Za-z0-9][A-Za-z0-9._-]{0,31}` 且阶段内唯一，文本 1–240 Unicode 码点）。
- **Python 运行前提与回退**：按 Antigravity 继承的 `PATH` 确认 `python3 >= 3.8` 可执行。不可用时省略中间预审并以 `final: "off"` 启动托管运行，通过只读 `wait.cmd --run <runId>` / `wait.sh --run <runId>` 等待，或改为逐包派发。
- **可信就绪握手与工作流启动**：具备 `python3 >= 3.8` 时，通过插件托管控制包装（`control.cmd reviewer-ready <runId>` / `control.sh reviewer-ready <runId>`）或在 `workflows/taskbridge-review.py` 中启用就绪握手获取短时一次性 `reviewerReadyId`（凭据与租约令牌严禁写入 MCP 输出、日志或提示词），随后带 `reviewPolicy` 启动 `start-run`，并调用 `run_workflow(ScriptPath, Description, Args)` 启动固定脚本 `workflows/taskbridge-review.py`（`Args` 传入 `{ runId, mcpConfig }`，可附加 `ackFailureEventId`、`registerReadiness` 或 `reattach`）。正常通过或一次条款内返工通过时自动推进，仅遇人工接管、提问、无法验证或整链交付时唤醒主模型。
{{CORE:05-managed-run-prereview:rules}}
- **受管控制入口与主控接管**：受管控制包装统一使用插件目录绝对路径（Windows 为 `%USERPROFILE%\.gemini\config\plugins\dsh-taskbridge\bin\control.cmd`，macOS/Linux 为 `"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/control.sh"`；设置了 `ANTIGRAVITY_CONFIG_DIR`/`GEMINI_CONFIG_DIR` 则替换前缀）。
  - 收到 `needs-host-prereview` 时：先运行 `control.cmd review-material <runId> <eventId>` 读取冻结条款、累计补丁与遗漏原因，核对后运行 `control.cmd host-prereview <runId>`（stdin 传入含绑定字段与 `decision: "pass" | "changes-requested" | "block"`、`note` 的紧凑 UTF-8 JSON）。
  - 无 Flash 手动回退接管 `needs-prereview` 时：先运行 `control.cmd prereview <runId>` 提交 `verdict: "needs-host"`、`invoked: false` 与有界 `skipReason`（如 `"host-manual-takeover"`）；中间关口生成新的 `needs-host-prereview` 后再调用 `host-prereview` 决策（终包建议关口直接收敛至 `ready`）。
  - 收到 `paused` 时停止等待；主动暂停运行 `control.cmd pause-run <runId>` 获取 `pauseId`，确认停止后运行 `control.cmd resume-run <runId> <pauseId>` 恢复同一 `runId`。
  - `wait.cmd --run <runId>` / `wait.sh --run <runId>` 会返回 `needs-prereview`、`needs-host-prereview`、`paused` 与最终 `ready`（携带 `finalPrereview`，终审仍由主控经 `delegate_review` 落盘）。

### 纯 MCP 子智能体兜底路径（仅无终端权限或用户指定时）
- 仅当当前会话无 `run_command` 权限、终端命令审批受限无法无人值守，或用户明确要求走后台子智能体时使用：
  - 调用 `invoke_subagent({ TypeName: "dsh-taskbridge", Model: "flash", Role: "...", Prompt: "..." })`，由后台子智能体循环调用 `delegate_wait({ taskId })`（省略 `waitSeconds`；Antigravity 插件 `mcp_config.json` 已默认配置 150 秒软超时返回 `wait-limit`，落在 180 秒宿主工具上限内）。
  - **省流与防上下文滚雪球红线**：走子智能体兜底时，主控派工前不要读取 `delegate_status`、`delegate_preflight`、`delegate_submit`、`delegate_wait`、`delegate_question_answer`、`delegate_decision`、`delegate_result` 的 MCP schema 文件，也不要读取 `agents/dsh-taskbridge.md`；**仅同一阶段内的短返工可通过 `send_message` 复用同一子智能体，切换新阶段或经历长等待（> 15 分钟）后必须新建干净的 `dsh-taskbridge` 子智能体**，严禁跨阶段无限热复用导致上下文滚雪球。

{{CORE:03-dispatch-state-machine:antigravity-reference}}

{{CORE:04-pragmatic-review:antigravity-reference}}
