# TaskBridge 分层集成规范（单一真源）

Permission events report the standing Worker sandbox and native request source. Native Auto Review denials and unknown sources use one-call review. See [Worker permissions](../docs/worker-permissions.md).

本目录是所有顶层 Agent 宿主（Codex、Antigravity 及后续接入的宿主）派工规则的**唯一维护入口**。修改跨平台派工原则、规划理念、状态机或审查标准时，只修改本目录源文件，再运行 `npm run build:integrations` 自动生成各端安装产物；**禁止直接手改产物文件**（单测 `tests/integrations-layering.test.js` 会校验逐字节一致）。

## 四层整体架构（自底向上）

| 层级 | 名称 | 源码位置 | 负责什么 | 给上层提供什么服务 |
| --- | --- | --- | --- | --- |
| **L4** | DSH 共享工作区执行与验证引擎 | `src/jobs/`、`src/runtime/`、`src/workspace/` | 底层模型路由、默认完全权限与三态门控、同仓串行互斥锁、`start-run` 多阶段协调、结构化交接与候选防漂移验证 | 受控代码执行车间：原地串行执行并交付结构化摘要与真实测试证据，遇审批/复验可挂起恢复 |
| **L3** | MCP 协议与状态机契约层 | `bin/dsh-delegate-mcp.js`、`bin/dsh-delegate-wait.js`、`bin/dsh-delegate-control.js`、`src/mcp/server.js` | 权限开关检查、仓库预检、`delegate_wait` 阻塞事件归并、独立等待/运行控制 CLI、幂等回执与审查持久化 | 平台无关的 11 个标准 `delegate_*` MCP 原语、等待/控制 CLI 与阻塞事件流 |
| **L2** | **跨平台共享派工指挥内核层** | **`integrations/core/`** | 统一触发边界、任务拆分、派工状态机、验收与托管预审规则 | 新宿主复用统一的派工和验收规则 |
| **L1** | **顶层宿主平台适配层** | **`integrations/adapters/`** | Codex 主会话直等，Antigravity 主控直调、只读 CLI 后台等待与预审工作流 | 装配为各宿主的原生安装文件 |

## 目录结构

- `integrations/core/` 包含 5 份共享规则。
  1. `01-activation-and-redlines.md` — 触发边界、非代码普通问答直答、Git 仓库根目录与至少 1 次 Commit 硬前提、零本地越权接管。
  2. `02-planning-philosophy.md` — 核心指挥哲学：大任务拆小包（`delegate_plan`）+ 指明方向、接口契约与范围红线（防跑偏），**禁止代写具体实现代码或逐行伪代码**。
  3. `03-dispatch-state-machine.md` — 统一派工状态机：`preflight` → `submit`（`agentTeams` / `continueFromTaskId` / 回执核对）→ `wait`（`wait-limit` / `heartbeat` / `permission` / `question` / `attention` / `interrupted` / 3 次瞬时断线重试 / 单写者禁令）。
  4. `04-pragmatic-review.md` — 务实审查标准：独立核查真实改动与测试；仅对违背需求/规范、真 Bug、测试失败/缺失、越界修改或遗留临时文件合并一轮打回；风格偏好与超纲假设记为非阻塞备注直接 `accepted`，并验证 `reviewPersistence.state === "saved"`。
  5. `05-managed-run-prereview.md` — 托管运行的冻结条款、预审返工、风险升级和候选绑定规则。
- `integrations/adapters/`（L1 极薄宿主适配壳）与 `integrations/targets/`（生成的随包宿主模板产物）：
  - `codex-skill.adapter.md` 和 `codex-reference.adapter.md` → 组装生成 `integrations/targets/codex/skills/dsh-taskbridge/SKILL.md` 及同目录 `rules-reference-<sha256>.md`。入口提供常规流程，多阶段规划和低频事件按需读取同源附页。构建为 Codex 首读入口设置 16,000 UTF-8 字节预算、为按需附页设置 24,000 UTF-8 字节预算。
  - `antigravity-skill.adapter.md` 和 `antigravity-reference.adapter.md` → 组装生成 `integrations/targets/antigravity/skills/dsh-taskbridge/SKILL.md`（入口预算 15,000 UTF-8 字节）及同目录按需参考手册 `rules-reference.md`（预算 24,000 UTF-8 字节）
  - `antigravity-subagent.adapter.md` → 组装生成 `integrations/targets/antigravity/agents/dsh-taskbridge.md`
  - `antigravity-review-workflow.py` → 同步生成 `integrations/targets/antigravity/workflows/taskbridge-review.py`（Antigravity 托管运行后台长等待与 Flash 阶段预审固定工作流）

## 维护命令

```bash
# 从 integrations/core + integrations/adapters 重新组装各端安装产物
npm run build:integrations

# 检查各端安装产物是否与分层源文件一致
npm run check:integrations
```
