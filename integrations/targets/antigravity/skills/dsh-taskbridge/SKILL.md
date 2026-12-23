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

## 1. 触发边界与前置条件
- 仅在用户明确要求由 DSH 执行代码实现或验证任务（例如“交给 DSH 做”、“用 TaskBridge 派工”或 `@dsh-taskbridge`）时进入派工流程。
- **非代码/非验证类的普通问答**（如查时间、普通聊天、概念咨询，哪怕带了 `@dsh-taskbridge`）以及状态查询、方案讨论：先于预检直接在当前指挥端回答，并简短说明 TaskBridge 仅面向 Git 仓库的代码实现与验证任务，不要调用 `delegate_preflight` / `delegate_submit`。
- **仓库硬性前提**：授权目标目录必须是**已初始化且至少有 1 次 commit 的 Git 仓库根目录**（执行位置以预检返回的 isolation 为准）。真正的代码/验证任务若因目录不合规被预检拦截，必须停止并向用户报告原因码，严禁指挥端擅自绕过 TaskBridge 在本地接管修改。

## 2. 派工前准备（拆大任务 + 指方向防跑偏）
1. **大任务先拆包**：单一内聚上下文内直接 **1 个工作包**提交；仅跨子系统易超载或跨仓并行才由宿主自行拆包并跟踪总计划与依赖（手动逐包派发时，重型单仓优先 1–2 粗包，上限 3 包；细则见 [rules-reference.md](./rules-reference.md)）。
2. **Tech Lead 边界就绪核实**（1–3 轮并行只读）：
   - **直接依赖看实不看名**：核实直接导入的同模块支撑文件是否完整，写准允许改动范围；
   - **验收命令自洽红线**：用户指定测试原样列入，额外既有测试精确到文件/用例，禁将未核实的整个测试目录设为必过门禁；**派工前把可阻断签收的验收条件固定成可执行清单**并沿用至审查；
   - **架构骨架与防坑**：指明规范路径、导出签名与 3–5 行关键不变量；空白检查先 `git ls-files --eol`，CRLF 仓用 `git -c core.whitespace=cr-at-eol diff --check`。
3. **禁止代写具体实现**：严禁在 `prompt` 中手写逐行实现代码、冗长函数体或伪代码，编码与调测交由 DSH 自主完成。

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

## 4. 标准派工状态机
1. **检查与预检**（新任务链首轮；同链续接沿用已验证事实）：调 `delegate_status` 确认总开关开启；普通单仓新任务直接在 `delegate_submit` 传 `autoPreflight: true` 合并预检（已先调 `delegate_preflight` 则提交省略 `autoPreflight`）。仅确认 `shared` 脏仓读 [shared.md](./shared.md)；遇 `block`（如 `PREFLIGHT_NOT_A_REPOSITORY`、`PREFLIGHT_NO_COMMITS` 等）立即停止回报。
2. **提交与核对回执**：调 `delegate_submit({ workspacePath, title, prompt, ... })`（用户语言动词+对象短标题，**切勿传 `wait: true`**，不覆写模型/思考强度；普通单包省略 `verificationPlan` 与 `agentTeams`）。核对来源仓、`executionWorkspacePath`、`isolation`、`reviewPolicy`、DSH 会话与 `team` 归属。未停稳（`nativeStopped: false` / `stopUnconfirmed: true`）严禁重复派工。
3. **静默等待与分流**：按第 3 节挂后台 `wait.cmd`/`wait.sh` 并结束回合，期间不轮询、不改目标代码（单写者红线）。`ready`/`failed`/`cancelled`/终态 `interrupted` 进入第 5 节；`wait-limit`/`heartbeat`/非终态 `interrupted` 对同一 `taskId` 续等；`question`/`needs-verification`/`attention`/`delegate_decision`/断线恢复先读 [rules-reference.md](./rules-reference.md)。

## 5. 务实审查与验收闭环
1. **获取交付证据**：终态后先核对 `nativeStopped` 与 `recovery.recoveryAction`（未停稳不替代派工、不对 `failed` 退回）。首次审查按模式读 [shared.md](./shared.md) 或 [isolated.md](./isolated.md)，并调用一次 `delegate_result({ taskId, view: "auto" })`（子智能体兜底已完整回报时无需重复调用 `delegate_result`）。
2. **务实验收标准与落盘**：
   - 核对 `delivery.handoff`、`execution.observedFailures`、`verificationConclusion`（通过须 0 失败且**无异常跳过用例**；未结 `decisions` 经 `delegate_decision` 裁决，`get` 必传 `taskId`）。
   - 仅当有具体证据指向某条已约定的验收条件时判 `changes-requested`；指定检查全绿时**停止编写临时脚本或探针去探索清单外的新状态组合**；**锁定返工范围**，清单外组合记为非阻塞备注直接 `accepted`；**条款外重大风险按角色区分处理**（仅限既有 diff/测试直接证实的重大缺陷）。
   - 调用 `delegate_review({ taskId, decision, note, completionSummary?, candidate?, receiptOnly: true })` 落盘（普通签收省略 `candidate`；仅显式 `reverify` 后传 64 位 `diff.candidate.digest` 字符串，切勿传对象），确认 `reviewPersistence.state === "saved"` 且 `reviewPersistence.durable === true`（隔离模式同时确认 `promotion.applied === true`）。
   - 返工须冻结依赖下游并以 `continueFromTaskId` + 原 `workspacePath` 合并派发，**严禁主智能体在自身高上下文会话中连续运行 `python -c` / `node -e` 调试**；遇写回异常或清理读 [rules-reference.md](./rules-reference.md)。
