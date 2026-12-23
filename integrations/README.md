# TaskBridge 分层集成规范（单一真源）

Permission events report the standing Worker sandbox and native request source. DSH handles tool approvals locally. See [Worker permissions](../docs/worker-permissions.md).

本目录是所有顶层 Agent 宿主（Codex、Antigravity 及后续接入的宿主）派工规则的**唯一维护入口**。修改跨平台派工原则、规划理念、状态机或审查标准时，只修改本目录源文件，再运行 `npm run build:integrations` 自动生成各端安装产物；**禁止直接手改产物文件**（单测 `tests/integrations-layering.test.js` 会校验逐字节一致）。

## 四层整体架构（自底向上）

| 层级 | 名称 | 源码位置 | 负责什么 | 给上层提供什么服务 |
| --- | --- | --- | --- | --- |
| **L4** | DSH 双工作区执行、停稳与验证引擎 | `src/jobs/`、`src/runtime/`、`src/workspace/`、`src/config/runtime-policy.js` | 统一模式解析（`shared` / `isolated`）、统一权限策略（`restricted` / `auto` / `full`）、子代理级联停稳确认与租约保护、共享独占与隔离 Store 封存/三方写回、五态验证结论 | 受控代码执行与交付引擎：按冻结模式执行并交付可核验的差异、停稳与验证证据 |
| **L3** | MCP 协议与状态机契约层 | `bin/dsh-delegate-mcp.js`、`bin/dsh-delegate-wait.js`、`bin/dsh-delegate-control.js`、`src/mcp/server.js` | 权限开关检查、仓库预检与确认绑定（`expectedIsolation` / `sharedChangeConfirmation` / `checkoutConfirmation`）、`delegate_result({ view: "auto" })`、按动作校验的 `delegate_decision`、幂等回执与审查持久化 | 平台无关的 10 个标准 `delegate_*` MCP 原语、等待/控制 CLI 与阻塞事件流 |
| **L2** | **跨平台共享派工指挥内核层** | **`integrations/core/`** | 统一触发边界、任务拆分、派工状态机、务实审查与双模式按需规则（`05-shared-mode.md` / `06-isolated-mode.md`） | 三宿主（Codex / Antigravity / Claude Code）复用单一真源业务规则 |
| **L1** | **顶层宿主平台适配层** | **`integrations/adapters/`** | Codex 主会话直等，Antigravity 主控直调与只读 CLI 后台等待，Claude Code 技能入口与双模式附页 | 装配为三宿主的原生安装文件（12 份清单产物） |

## 目录结构

- `integrations/core/` 包含 6 份共享规则：
  1. `01-activation-and-redlines.md` — 触发边界、非代码普通问答直答、Git 仓库根目录与至少 1 次 Commit 硬前提、零本地越权接管。
  2. `02-planning-philosophy.md` — 核心指挥哲学：在宿主端拆小包并规划阶段顺序 + 指明方向、接口契约与范围红线（防跑偏），**禁止代写具体实现代码或逐行伪代码**。
  3. `03-dispatch-state-machine.md` — 统一派工状态机：`status` → `preflight` → `submit`（`agentTeams` / `continueFromTaskId` / 回执核对）→ `wait`（`wait-limit` / `heartbeat` / `question` / `attention` / `interrupted` / 3 次瞬时断线重试 / 单写者禁令）。
  4. `04-pragmatic-review.md` — 务实审查标准：固定验收清单、防返工吹毛求疵、`verificationConclusion` 五态核对、必过门禁保护与 `reviewPersistence` 确认。
  5. `05-shared-mode.md` — `shared`（原地直改）按需规则：脏仓 `sharedChangeConfirmation` 确认、既有改动归属（`diff.attribution`）、原地核验与无自动回滚约定。
  6. `06-isolated-mode.md` — `isolated`（隔离工作区）按需规则：同仓并行上限、不可变 Store 候选审阅、补丁按路径抽查/分页、三方写回与冲突续接（`promotion.applied === true`）。
- `integrations/adapters/`（L1 极薄宿主适配壳）与 `integrations/targets/`（生成的随包宿主模板产物，共 12 份）：
  - Codex：`SKILL.md` + `rules-reference-<sha256>.md` + `shared-<sha256>.md` + `isolated-<sha256>.md`。
  - Antigravity：`skills/dsh-taskbridge/{SKILL.md, rules-reference.md, shared.md, isolated.md}` + `agents/dsh-taskbridge.md`。
  - Claude Code：`skills/dsh-taskbridge/{SKILL.md, shared.md, isolated.md}`。

## 维护命令

```bash
# 从 integrations/core + integrations/adapters 重新组装各端安装产物
npm run build:integrations

# 检查各端安装产物是否与分层源文件一致
npm run check:integrations
```
