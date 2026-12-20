<!-- Generated from integrations/core/* + integrations/adapters/antigravity-reference.adapter.md — run `npm run build:integrations` after editing layered sources. -->

# DSH TaskBridge — Antigravity 按需参考手册

仅在遇到以下低频场景时读取对应章节，常规单包派工无需加载本文件。

{{CORE:02-planning-philosophy:antigravity-reference}}

### 纯 MCP 子智能体兜底路径（仅无终端权限或用户指定时）
- 仅当当前会话无 `run_command` 权限、终端命令审批受限无法无人值守，或用户明确要求走后台子智能体时使用：
  - 调用 `invoke_subagent({ TypeName: "dsh-taskbridge", Model: "flash", Role: "...", Prompt: "..." })`，由后台子智能体循环调用 `delegate_wait({ taskId })`（省略 `waitSeconds`；Antigravity 插件 `mcp_config.json` 已默认配置 150 秒软超时返回 `wait-limit`，落在 180 秒宿主工具上限内）。
  - **省流与防上下文滚雪球红线**：走子智能体兜底时，主控派工前不要读取 `delegate_status`、`delegate_preflight`、`delegate_submit`、`delegate_wait`、`delegate_question_answer`、`delegate_decision`、`delegate_result` 的 MCP schema 文件，也不要读取 `agents/dsh-taskbridge.md`；**仅同一阶段内的短返工可通过 `send_message` 复用同一子智能体，切换新阶段或经历长等待（> 15 分钟）后必须新建干净的 `dsh-taskbridge` 子智能体**，严禁跨阶段无限热复用导致上下文滚雪球。

{{CORE:03-dispatch-state-machine:antigravity-reference}}

{{CORE:04-pragmatic-review:antigravity-reference}}
