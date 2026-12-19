---
name: dsh-taskbridge
description: >-
  通过 DSH TaskBridge MCP 服务将明确指派的实现或验证任务派发给 DSH 执行，完成静默等待、任务决策问答、离线待办处理与交付审查。
  仅在用户明确要求交给 DSH / TaskBridge 执行或提及 dsh-taskbridge 时激活。
---
<!-- Generated from integrations/core/* + integrations/adapters/antigravity-skill.adapter.md — run `npm run build:integrations` after editing layered sources. -->

# DSH TaskBridge 指挥端调用规范

DSH TaskBridge 是黑盒代码执行服务（模型、思考强度与会话槽位由 DSH 插件管理）。你作为**顶层指挥官**，负责规划、边界与独立验收；普通工具风险由 DSH 原生 Auto Review 处理，不要代写实现代码，也不要自行改写正在由 DSH 执行的目标代码。

> 仅在确认命中以下低频场景后再读取同目录 [rules-reference.md](./rules-reference.md)（**切勿在预检前提前读取**）：多阶段 `delegate_plan`/`start-run` 与 Flash 预审、无终端权限子智能体兜底、预检确认 `isolation: "shared"` 脏仓、`facts.gitFile`、`question`/`delegate_decision`/`needs-verification`/`attention`/断线恢复、`JOB_PROMOTION_*` 拒签或临时文件清理。

## 1. 触发边界与前置条件
- 仅在用户明确要求由 DSH 执行代码实现或验证任务（例如“交给 DSH 做”、“用 TaskBridge 派工”或 `@dsh-taskbridge`）时进入派工流程。
- **非代码/非验证类的普通问答**（如查时间、普通聊天、概念咨询，哪怕带了 `@dsh-taskbridge`）以及状态查询、方案讨论：先于预检直接在当前指挥端回答，并简短说明 TaskBridge 仅面向 Git 仓库的代码实现与验证任务，不要调用 `delegate_preflight` / `delegate_submit`。
- **仓库硬性前提**：授权目标目录必须是**已初始化且至少有 1 次 commit 的 Git 仓库根目录**（执行位置以预检返回的 isolation 为准）。真正的代码/验证任务若因目录不合规被预检拦截，必须停止并向用户报告原因码，严禁指挥端擅自绕过 TaskBridge 在本地接管修改。

## 2. 派工前准备（拆大任务 + 指方向防跑偏）
1. **大任务先拆包（能单包稳吃就不碎切）**：目标在单一内聚上下文内、DSH 单次能高把握写完并验证时，直接 **1 个工作包**提交，无需调用 `delegate_plan`；仅在跨子系统易超载或跨仓可并行时才拆包（手动逐包派发时，重型单仓优先 1–2 粗包，上限 3 包；托管 start-run 单独采用 2–12 阶段；拆包、`delegate_plan` 与多阶段编排细则见 [rules-reference.md](./rules-reference.md)）。
2. **指明方向与边界（Tech Lead 边界就绪核实）**：用 **1–3 轮并行只读工具**完成入口、规范与边界核实（严禁派工前多轮脚本全仓扫源码或替执行端细节排错）：
   - **直接依赖看实不看名**：核实直接导入的同模块支撑文件/导出是完整可用还是空壳缺口，写准允许改动清单；
   - **验收命令自洽红线与派工前锁定清单**：用户指定的回归测试原样列入；额外补充既有测试须确认契合范围且精确到具体文件/用例，严禁把未核实健康度的整个测试目录写进必过门禁。**派工前把可阻断签收的验收条件固定成可执行清单**（命令/步骤、预期结果与通过标准），高风险不变量须对应检查项，**后续审查沿用同一份清单**；
   - **目标结果、架构骨架与防坑要点**：指明规范/源码路径、导出签名与返回契约、3–5 行高风险不变量；如需空白检查，先用 `git ls-files --eol` 核对，CRLF 仓库用 `git -c core.whitespace=cr-at-eol diff --check` 并保留原有行尾；
   - **修改范围红线**：明确允许改动与禁止触碰边界，指令执行端先完成范围内实现与单测，遇范围外大缺口立即止损汇报。
3. **禁止代写具体实现**：不要在 `prompt` 中替执行端手写逐行实现代码、冗长函数体、内部变量名、大段伪代码或单元测试代码，也不要照抄整份规范文档；具体编码、测试编写与调测循环全部交由 DSH 自主完成。

## 3. Antigravity 宿主适配：主控直调 + 只读 CLI 后台零 Token 等待
1. **内联 MCP 速查（`ServerName: "dsh-taskbridge_dsh-taskbridge"`，无需提前读取懒加载 schema 文件，仅报错时按需查阅）**：
   - `delegate_status`: `{}`
   - `delegate_preflight`: `{ workspacePath }`
   - `delegate_submit`: `{ workspacePath, title, prompt, taskScope?, verificationPlan?, requestId?, autoPreflight?: true, goalDescription?, planNodeId?, parentNodeId?, continueFromTaskId?, agentTeams? }`（**切勿传 `wait: true`**）
   - `delegate_result`: 隔离模式用 `{ taskId, compact: true, includeDiff: true }`（小改动直接内联完整 diff；若返回 `patchDeferred: true` / `patchTruncated: true`，优先按 `{ taskId, patchPaths: ["<核心文件>"] }` 抽查核心业务 diff，或按 `{ taskId, patchPage: 0 }` 取 `patchDigest`/`totalPages` 后同轮并行拉取 `patchPage: 1..N`，**`patchPage >= 1` 必传 `patchDigest`**）；共享模式用 `{ taskId, compact: true, includeDiff: false }`
   - `delegate_question_answer`: `{ taskId, requestId, decisionId?, revision?, idempotencyKey?, answers: [{ id, selected?, custom? }], waitAfterAnswer: false }`
   - `delegate_decision`: `{ action: "list" | "get" | "resolve", taskId?, decisionId?, revision?, resolution?: "record_decision" | "stop_for_redispatch" | "terminate" | "mark_non_blocking" | "link_followup", note?, idempotencyKey?, followUpTaskId? }`
   - `delegate_review`: `{ taskId, decision: "accepted" | "changes-requested", note, completionSummary?, candidate?, receiptOnly: true }`
   - `delegate_plan`: `{ action: "create" | "review" | "start-run", workspacePath?, title?, goalDescription?, nodes?, nodeId?, decision?, note?, run? }`
2. **后台零 Token 阻塞等待**：拿到 `taskId` 后，用 `run_command`（设 `WaitMsBeforeAsync: 5000, NotificationTimeoutSeconds: 2700`）挂后台运行插件只读等待脚本，随后**立即结束当前回合**被动等待唤醒（若设置了 `ANTIGRAVITY_CONFIG_DIR` / `GEMINI_CONFIG_DIR` 则替换 `$HOME/.gemini/config` 前缀）：
   - Windows（PowerShell）：`& "$HOME\.gemini\config\plugins\dsh-taskbridge\bin\wait.cmd" <taskId>`
   - macOS / Linux：`"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/wait.sh" <taskId>`
   - 达 45 分钟通知「仍在运行」时进程仍存活，向用户简短同步后继续等待，**切勿杀掉或重复启动第二个 wait**；满 1 小时退出返回 `reason: "wait-limit"` 时对同一 `taskId` 再次挂后台即可。多包跨不同授权仓并行时，逐个提交后分别挂后台 `wait.cmd`/`wait.sh`。
   - 无 `run_command` 权限时回退纯 MCP 子智能体兜底（细则见 [rules-reference.md](./rules-reference.md)）。

## 4. 标准派工状态机
1. **检查与预检**（新任务链首轮执行；同链 `continueFromTaskId` 沿用已验证事实）：
   - 调用 `delegate_status` 确认总开关已开启；开关关闭或前置能力缺失时说明原因并暂停，勿自行开启。
   - 调用 `delegate_preflight({ workspacePath })`（常规单仓新任务也可省略独立预检，直接在 `delegate_submit` 传 `autoPreflight: true` 合并预检与提交；**已先调 `delegate_preflight` 时提交省略 `autoPreflight`**）：
     - `isolation: "isolated"`（2.0 默认隔离模式）：干净仓和脏仓均返回 `ok: true` 且 `autoPreflight: true` 直接放行（勿为隔离模式脏仓提前读 `rules-reference.md`）；Worker 在隔离槽位执行，签收时三方合并写回源仓工作树（不触碰源仓索引）。
     - `isolation: "shared"`：`PREFLIGHT_CLEAN_REPOSITORY` 直接提交（省略 `overrides`）；仅在预检确认 `isolation: "shared"` 且脏仓（`PREFLIGHT_DIRTY_REPOSITORY`）或返回 `facts.gitFile` 时再读 [rules-reference.md](./rules-reference.md)。
     - `block`（`PREFLIGHT_NOT_A_REPOSITORY`、`PREFLIGHT_NOT_A_REPOSITORY_ROOT`、`PREFLIGHT_NO_COMMITS` 等）：停止并向用户报告原因码，严禁本地接管编码。
2. **提交与核对回执**：
   - 调用 `delegate_submit({ workspacePath, title, prompt, ... })`（**切勿传 `wait: true`**，避免撞 180 秒 MCP 超时丢 `taskId`）；不覆盖插件模型/思考强度，不随意传 `overrides.timeoutSeconds`。
   - 普通单包默认省略 `verificationPlan` 与 `agentTeams`（仅在明确需要机器门禁、显式指定团队开关或启动托管 `start-run` 时按 [rules-reference.md](./rules-reference.md) 配置）。
   - 独立包与承接上游的下游子包不传 `continueFromTaskId`；同一任务的返工修正必须传最新 `continueFromTaskId` 与原授权 `workspacePath`。
   - 从 `delegate_submit` 与首个可操作回执核对来源仓、`executionWorkspacePath`、`isolation`、DSH 工作区/会话归属与 `agentTeams`/`agentTeamsOrigin`/`team.applied`/`team.enabled`；归属不符立即暂停并回报。
3. **静默等待与事件分流**：
   - 拿到 `taskId` 后按第 3 节挂后台只读 `wait.cmd`/`wait.sh` 并结束回合等待唤醒；期间保持静默、不轮询 `delegate_result`/`delegate_status`、不改目标代码（单写者红线）。
   - `ready` / `failed` / `cancelled` / 终态 `interrupted`（`terminal: true`）：进入第 5 节取证审查或报告；
   - `wait-limit` / `heartbeat` / 非终态 `interrupted`（`terminal: false`）：对同一 `taskId` 再次挂后台等待，切勿重复提交、取消或本地接管；状态不明（unknown）先调一次 `delegate_result({ taskId, compact: true, includeDiff: false })` 核实；
   - `question` / `needs-verification` / `attention` / 离线 `delegate_decision` / `outcomeConfirmed=false` / 托管运行事件 / 瞬时断线恢复：**先读取同目录 [rules-reference.md](./rules-reference.md) 对应章节再执行**。

## 5. 务实审查与验收闭环
指定检查通过且匹配当前快照时，先看 `diff.incremental`、上轮未关闭问题及受影响契约；前包已持久接受且内容与依赖未变时沿用结论；复验后通过须在 `delegate_review` 传入 `candidate: diff.candidate.digest`。
1. **获取交付证据**：等待返回 `ready`、`failed`、`cancelled` 或终态 `interrupted` 后按模式取证：
   - **隔离模式（默认）**：调用 `delegate_result({ taskId, compact: true, includeDiff: true })` 核对报告、测试凭证与 `diff.files`/`diff.changes`（槽位可复用，禁止用执行目录读取或测试旧候选）。小改动会直接内联完整 diff；若返回 `patchDeferred: true` 或 `patchTruncated: true`，在确认无越界文件与敏感触碰且测试全绿后，优先调用 `delegate_result({ taskId, patchPaths: ["<核心业务文件>"] })` 仅抽查核心源码封存 diff（免将大段测试/样板代码全文拉入上下文）；确需全量查看时用 `patchPage: 0` 取 `patchDigest` 与 `totalPages`，并在同一轮并行拉取 `patchPage: 1..totalPages-1`（**`patchPage >= 1` 必传 `patchDigest`**）。材料被扣留或无法核实时暂停签收。
   - **共享模式**：调用一次 `delegate_result({ taskId, compact: true, includeDiff: false })`；若走纯 MCP 子智能体兜底且已回报完整结构化交付证据，主智能体无需重复调用 `delegate_result`。
2. **务实独立审查与轻量落盘**：
   - 先核对 `delivery.handoff`（`summary`、`problems`、`needsHostDecision`，无或 `stale: true` 读 `execution.text`）及 `execution.observedFailures`、`execution.verification`：传入了 `verificationPlan` 时须核对 `execution.verification.snapshot === diff.candidate.digest` 且覆盖指定检查；未传 `verificationPlan` 的常规单包结合封存 diff 与执行端完整测试输出独立评估（隔离签收写回源仓且无冲突合并时，无特殊要求无需重跑全量测试）。仅共享模式缺少有效凭证时，在核实归属的执行工作区补跑一次范围明确的验收检查。通过须 0 失败且**无异常跳过用例**。有未结 `decisions`、`scopeEvaluation` 越界或 `needsHostDecision` 阻断时先经 `delegate_decision` 裁决。
   - **务实验收标准**：沿用派工前锁定的可执行验收清单与规范契约；**仅当**有具体证据指向某条已约定的验收条件（检查失败/缺失或异常跳过、明确需求/契约违背、越界修改或遗留临时垃圾文件）时才判 `changes-requested`。指定检查全绿且对应当前候选时，**停止编写临时脚本或探针去探索清单外的新状态组合**。**锁定返工范围**：首轮一次性合并列出全部阻塞项，复审仅收口原阻断项（清单外组合或风格偏好一律记为非阻塞备注直接 `accepted`）。**条款外重大风险按角色区分处理**：主控复审仅限从现有 diff 或既有测试输出直接证实的重大缺陷（崩溃、丢数据、安全漏洞、越界修改）。
   - **轻量落盘**：**必须**调用 `delegate_review({ taskId, decision: "accepted" | "changes-requested", note, completionSummary?, candidate?, receiptOnly: true })`（不填 `completionSummary` 直接省略勿传 `null`），确认 `reviewPersistence.state === "saved"` 且 `reviewPersistence.durable === true`。
   - **通过 vs 返工**：
     - **`accepted`**：共享模式下改动已直接留在共享工作区（不自动 `git commit`）；隔离模式签收时自动三方合并写回源仓工作树（不自动 `git commit`），须同时确认 `promotion.applied === true` 再推进下游或结案（无冲突合并且无特殊要求时无需在本地重跑全量测试）。遇 `JOB_PROMOTION_*` / `JOB_BOUNDARY_VIOLATION` 或普通共享任务仅剩临时文件清理时，先读 [rules-reference.md](./rules-reference.md)。
     - **`changes-requested`**：**立即冻结所有依赖该包的后续子包**；汇总失败要点同回合发起 `delegate_review(..., decision: "changes-requested", receiptOnly: true)` 并以 `continueFromTaskId: taskId` + 原 `workspacePath` 合并返工；**严禁主智能体在自身高上下文会话中连续运行 `python -c` / `node -e` 交互探针替 Worker 单步调试内部逻辑**；待返工复验 `accepted` 后再解锁下游。
