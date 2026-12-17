# Claude Code 本地集成

## test5 安装恢复

安装、修复和移除会复查个人配置和所有权。中途失败时仅恢复仍与本次写入匹配的文件。若出现 `CLAUDE_ROLLBACK_CONFLICT`，请保留当前配置，确认并发编辑已结束，再检查技能与 MCP 状态。不要覆盖用户自定义条目。


2.0 测试版支持 Claude Code 本地终端。Claude Desktop 的普通聊天、远程和云端会话另行规划。

## 安装和检查

1. 在 DSH Desktop 的 TaskBridge 设置中打开 Claude Code 集成，选择安装或更新。全局派工授权由用户单独控制。
2. 新开终端并执行 `claude mcp get dsh-delegate`，或在 Claude Code 中用 `/mcp` 查看。检查状态里的运行版本和 Claude Code 归属。
3. 在目标 Git 根目录使用 `/dsh-taskbridge` 明确指定需求、范围和检查项。遇到 Git Worktree 时先核对回写目录。默认隔离，授权后才可共享。
4. 宿主自行规划、制定验收标准并审查实际改动。等待中断后继续原任务。缺少封存材料时停止验收。长补丁从 `delegate_result({taskId, patchPage: 0})` 开始，后续以 `patchPage: nextPage` 携带首份 `patchDigest`，直到 `nextPage` 为 null。分页保留敏感信息排除和脱敏。
5. 隔离任务须看到 `promotion.applied` 为真。两种模式都须等到 `reviewPersistence.state` 为 saved 且 `durable` 为真。

个人技能路径为 `~/.claude/skills/dsh-taskbridge/SKILL.md`，个人 MCP 条目位于 `~/.claude.json` 的 `mcpServers.dsh-delegate`。如 DSH 进程设置了 `CLAUDE_CONFIG_DIR`，二者分别位于该目录的 `skills/` 与 `.claude.json`。已有目录内配置优先。关闭正在改写配置的会话后再升级。仅修复 MCP 会跳过技能。移除只处理所有权记录匹配的内容，手动修改的文件和同名自定义条目保留。

## 多阶段审查

Claude Code 适配器可复用托管运行接口和[共享预审规则](../integrations/core/05-managed-run-prereview.md)。

1. **可信就绪握手与活性租约**：通过受管控制入口或可信用户面登记短时一次性的 `reviewerReadyId`（`POST /runs/reviewer/ready`），后台运行期通过有界 `POST /runs/reviewer/heartbeat` 续租，退出或异常时通过 `POST /runs/reviewer/revoke` 立即释放，使服务端及时收敛关口至 `needs-host-prereview` 或终包 `ready`。凭据与租约令牌严禁写入 MCP 输出、日志、提示词或公开的 `runtime-endpoint.json`。
2. **计划与条款冻结**：启动多阶段任务链时使用 `delegate_plan` `start-run` 的 `reviewPolicy: { final: "off" | "advisory", reviewerReadyId }`，并为每个 `prereview: true` 的中间阶段提供 1–8 条冻结的 `acceptanceCriteria: [{ id, text }]`（默认 `final: "off"`，整链检查通过后由主控直接终审）。
3. **后台等待与轻量预审（如 Haiku）**：适配器绑定同一 `runId` 跨 `wait-limit` 静默等待；遇到 `needs-prereview` 时读取 `review-material`（含完整 `stageContext.acceptanceCriteria`、累计补丁与遗漏标记），在 32 KiB UTF-8 预算内通过 `prereview` 提交结构化回执：
   - 中间阻塞 `changes-requested` 的每条 finding 必须引用本阶段已登记的 `criterionId`（每逻辑阶段最多自动返工 1 次）；
   - 条款外有实证的崩溃、数据丢失、安全问题或越界修改统一提交 `verdict: "needs-host"` 与 `escalationReason: "out-of-contract-critical"` 交主控决断；
   - 风格/可读性建议仅放入可选 `suggestions`，不触发返工。
4. **候选绑定与主控终审**：任何中间接管（`host-prereview`）和最终验收（`delegate_review`）均沿用既有同候选与权属核验，`finalPrereview` 仅作为建议/元数据，不替代主控正式终审。

当前安装步骤请查看 [TaskBridge 中文介绍](INTRODUCTION.zh.md)、[Codex 集成说明](codex-integration.md) 与 [Antigravity 集成说明](antigravity-integration.md)。
