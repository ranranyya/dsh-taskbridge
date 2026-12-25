# Claude Code 本地集成

## 安装恢复与冲突保护

安装、修复和移除会复查个人配置和所有权。中途失败时仅恢复仍与本次写入匹配的文件。若出现 `CLAUDE_ROLLBACK_CONFLICT`，请保留当前配置，确认并发编辑已结束，再检查技能与 MCP 状态。不要覆盖用户自定义条目。

TaskBridge 2.0 正式支持 Claude Code 本地终端。Claude Desktop 的普通聊天、远程和云端会话另行规划。

## 安装和检查

1. 在 DSH Desktop 的 TaskBridge 设置中打开 Claude Code 集成，选择安装或更新。全局派工授权由用户单独控制。
2. 新开终端并执行 `claude mcp get dsh-delegate`，或在 Claude Code 中用 `/mcp` 查看。检查状态里的运行版本和 Claude Code 归属。
3. 在目标 Git 根目录使用 `/dsh-taskbridge` 明确指定需求、范围和检查项。遇到 Git Worktree 时先核对回写目录。默认隔离，授权后才可共享。
4. 宿主自行规划、制定验收标准并审查实际改动。等待中断后继续原任务。缺少封存材料时停止验收。长补丁从 `delegate_result({taskId, patchPage: 0})` 开始，后续以 `patchPage: nextPage` 携带首份 `patchDigest`，直到 `nextPage` 为 null。分页保留敏感信息排除和脱敏。
5. 隔离任务须看到 `promotion.applied` 为真。两种模式都须等到 `reviewPersistence.state` 为 saved 且 `durable` 为真。

个人技能路径为 `~/.claude/skills/dsh-taskbridge/SKILL.md`，个人 MCP 条目位于 `~/.claude.json` 的 `mcpServers.dsh-delegate`。如 DSH 进程设置了 `CLAUDE_CONFIG_DIR`，二者分别位于该目录的 `skills/` 与 `.claude.json`。已有目录内配置优先。关闭正在改写配置的会话后再升级。仅修复 MCP 会跳过技能。移除只处理所有权记录匹配的内容，手动修改的文件和同名自定义条目保留。

## 多阶段审查

Claude Code 负责拆分和逐包验收。通过 delegate_submit 提交后按 taskId 等待，核对候选和交付证据，处理待决策问题，再决定返工、签收或派发下一包。
