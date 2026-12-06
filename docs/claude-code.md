# Claude Code / Claude Desktop 接入计划

**当前版本已支持 Codex 与 Antigravity 宿主端一键接入；Claude Code 与 Claude Desktop 接入计划于 2.0 版本上线。**

TaskBridge 目前在插件设置页中提供 **Codex 集成** 与 **Antigravity 集成** 的一键安装、更新、仅修复 MCP 与卸载入口。Claude Code 与 Claude Desktop 尚未作为当前版本的正式宿主端提供；请先在已支持的宿主端中使用现有的派工、等待、审批和审查流程。

## 宿主端支持路线

| 宿主端 | 当前状态 | 预计版本 |
| --- | --- | --- |
| Codex | 已支持 | 当前版本可用 |
| Antigravity | 已支持 | 当前版本可用 |
| Claude Code | 接入尚未上线 | 2.0 |
| Claude Desktop | 接入尚未上线 | 2.0 |

2.0 的目标是让 Claude Code 和 Claude Desktop 也复用同一套标准 MCP 服务接口，作为上层宿主端调用 DSH 插件中配置的执行 API、模型与思考强度。

## 通用多阶段审查协议接入点（未来仅需补 L1）

Claude Code 适配器可复用托管运行接口和[共享预审规则](../integrations/core/05-managed-run-prereview.md)。

1. **可信就绪握手与活性租约**：通过受管控制入口或可信用户面登记短时一次性的 `reviewerReadyId`（`POST /runs/reviewer/ready`），后台运行期通过有界 `POST /runs/reviewer/heartbeat` 续租，退出或异常时通过 `POST /runs/reviewer/revoke` 立即释放，使服务端及时收敛关口至 `needs-host-prereview` 或终包 `ready`。凭据与租约令牌严禁写入 MCP 输出、日志、提示词或公开的 `runtime-endpoint.json`。
2. **计划与条款冻结**：启动多阶段任务链时使用 `delegate_plan` `start-run` 的 `reviewPolicy: { final: "off" | "advisory", reviewerReadyId }`，并为每个 `prereview: true` 的中间阶段提供 1–8 条冻结的 `acceptanceCriteria: [{ id, text }]`（默认 `final: "off"`，整链检查通过后由主控直接终审）。
3. **后台等待与轻量预审（如 Haiku）**：适配器绑定同一 `runId` 跨 `wait-limit` 静默等待；遇到 `needs-prereview` 时读取 `review-material`（含完整 `stageContext.acceptanceCriteria`、累计补丁与遗漏标记），在 32 KiB UTF-8 预算内通过 `prereview` 提交结构化回执：
   - 中间阻塞 `changes-requested` 的每条 finding 必须引用本阶段已登记的 `criterionId`（每逻辑阶段最多自动返工 1 次）；
   - 条款外有实证的崩溃、数据丢失、安全问题或越界修改统一提交 `verdict: "needs-host"` 与 `escalationReason: "out-of-contract-critical"` 交主控决断；
   - 风格/可读性建议仅放入可选 `suggestions`，不触发返工。
4. **候选绑定与主控终审**：任何中间接管（`host-prereview`）和最终验收（`delegate_review`）均沿用既有同候选与权属核验，`finalPrereview` 仅作为建议/元数据，不替代主控正式终审。

当前安装步骤请查看 [TaskBridge 中文介绍](INTRODUCTION.zh.md)、[Codex 集成说明](codex-integration.md) 与 [Antigravity 集成说明](antigravity-integration.md)。
