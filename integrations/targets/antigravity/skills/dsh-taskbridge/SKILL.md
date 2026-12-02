---
name: dsh-taskbridge
description: >-
  通过 DSH TaskBridge MCP 服务将明确指派的实现或验证任务派发给 DSH 执行，完成静默等待、单次权限审批、提问答复与交付审查。
  仅在用户明确要求交给 DSH / TaskBridge 执行或提及 dsh-taskbridge 时激活。
---
<!-- Generated from integrations/core/* + integrations/adapters/antigravity-skill.adapter.md — run `npm run build:integrations` after editing layered sources. -->

# DSH TaskBridge 指挥端调用规范

DSH TaskBridge 对本端而言是一个**黑盒代码执行服务**：底层 API 提供方、执行模型、思考强度、Git 工作树隔离与 DSH 原生会话放置均由 DSH 插件内部管理。
你作为**顶层指挥官**，负责理解需求、拆分子任务、指明工作方向与边界、处理运行中的权限/提问决策，并在交付后务实审查验收；不要代写具体实现代码，也不要自行改写正在由 DSH 执行的目标代码。

## 1. 触发边界与前置条件
- 仅在用户明确要求由 DSH 执行代码实现或验证任务（例如“交给 DSH 做”、“用 TaskBridge 派工”或 `@dsh-taskbridge`）时进入派工流程。
- **非代码/非验证类的普通问答**（如查时间、普通聊天、概念咨询，哪怕带了 `@dsh-taskbridge`）以及状态查询、方案讨论：先于预检直接在当前指挥端回答，并简短说明 TaskBridge 仅面向 Git 仓库的代码实现与验证任务，不要调用 `delegate_preflight` / `delegate_submit`。
- **仓库硬性前提**：无论是默认隔离工作区（`worktree`）还是共享工作区（`shared`），都要求授权目标目录是**已初始化且至少有 1 次 commit 的 Git 仓库根目录**。真正的代码/验证任务若因目录不合规被预检拦截，必须停止并向用户报告原因码，严禁指挥端擅自绕过 TaskBridge 在本地接管修改。

## 2. 派工前准备（拆大任务 + 指方向防跑偏）
1. **大任务先拆包（按执行端承载力动态切分，拒绝过碎切包）**：
   - **能单包稳吃就不碎切**：只要目标在单一内聚上下文内、执行端（DSH）单次能高把握写完并一次性跑通验证（无论涉及几个文件），直接 **1 个工作包**提交，无需调用 `delegate_plan`，减少多轮调度往返开销。
   - **跨层易超载或可并行才拆细（重型单仓优先 1–2 粗包，上限不超过 3 包）**：当任务跨多个子系统/分层、一锅端塞给执行端容易顾头不顾尾引发连环报错，或存在互不冲突模块可并行加速时，指挥端须**先统一画好总图纸（首轮仅通读总架构、跨包共享契约并盘点完整缺口/受影响文件清单交给执行端防漏改，各子模块详细规范在派发对应子包前按需读取，避免首轮一次性撑大上下文）**，再调用 `delegate_plan`（`action: "create"`；批量传 `nodes` 时勿同传顶层 `title`/`goalDescription`，节点内 `parentKey` 与 `parentNodeId` 二选一）按**“每个子包都能独立跑通一组轻量定向验证闭环”**的边界拆解（中间阶段不强求编写大量易过期的过渡测试或反复跑全仓回归，把全量回归与端到端构建测试集中在最终收官包统一闭环），按依赖顺序通过 `planNodeId`（或 `parentNodeId`）关联并派发；若下游依赖子包需承接上游已通过的隔离 `worktree` 产物，直接传 **`reuseWorktreeFromTaskId`** 复用同一隔离工作树并开启全新 DSH 会话（无需把产物拷回或合入源仓库，更不要降级为 `shared`）；全部必选子任务通过审查后，调用 `delegate_plan`（`action: "review"`）记录总目标结论。
2. **指明方向与边界（Tech Lead 边界就绪核实），不代写实现细节**：用 **1–3 轮并行只读工具**快速完成入口、规范与边界核实（严禁在派工前写多轮脚本全仓扫源码或替执行端做细节排错，但必须先把真实边界摸清再发单）：
   - **直接依赖看实不看名**：核实目标文件直接导入的同模块支撑文件/导出当前是完整可用还是空壳缺口（严禁仅凭符号搜索看到类名就假定已实现），据此把真实允许改动清单提前写准；
   - **验收命令自洽红线**：用户指定的回归测试原样列入；宿主自行额外补充的仓库既有测试，**必须确认契合范围且精确到具体文件/用例**，严禁把未经核实健康度的整个测试目录写进硬性必过命令（未核实的旧套件仅可标为参考，遇范围外基线缺口严禁越界补修）；
   - **目标结果、架构骨架与防坑要点**：指明仓库规范/源码路径、模块分层职责、精确导出签名/默认返回字段契约，以及关键算法、数值精度、防溢出或边界不变量等高风险防坑要点（允许附 3–5 行精确不变量）；
   - **修改范围红线与灰度边界先拍板**：明确允许顺带补齐的直接依赖 vs 禁止触碰的外围模块或只读数据，并指令执行端**先完成范围内实现与新增单测，若遇未预料的范围外大缺口立即止损汇报**，不闷头跨模块重构。工程排错由执行端在范围内自主处理。
3. **禁止代写具体实现**：不要在 `prompt` 中替执行端手写逐行实现代码、冗长函数体、内部变量名、大段伪代码或单元测试代码，也不要把整份规范文档原文照抄进去；把大量繁琐的具体业务编码、样板逻辑、测试编写与反复跑测试排错全部交由 DSH 自主完成。

## 3. Antigravity 宿主适配：默认主控直调 + 只读 CLI 后台零 Token 等待（无终端权限时回退子智能体）
- **默认主路（推荐：0 辅助子智能体、0 轮询、0 等待 Token）**：主智能体完成第 2 节拆包与方向规划后，直接调用 MCP 工具完成预检与派工，再用插件内置的只读等待脚本通过 `run_command` 挂后台异步等待——等待期间直接结束当前回合，任务产生可操作事件或完成时系统自动唤醒主控：
  1. **内联 MCP 速查（`ServerName: "dsh-taskbridge_dsh-taskbridge"`，无需提前读取懒加载 schema 文件，仅报错时按需查阅）**：
     - `delegate_status`: `{}`
     - `delegate_preflight`: `{ workspacePath, allowShared? }`
     - `delegate_submit`: `{ workspacePath, title, prompt, verificationPlan?, autoPreflight?: true, allowShared?, goalDescription?, planNodeId?, parentNodeId?, continueFromTaskId?, reuseWorktreeFromTaskId?, intermediateStage?, verifiedParent?, agentTeams?, overrides?: { isolation: "shared" } }`（指定验收时填 `verificationPlan`。**切勿传 `wait: true`**，立即取得 `taskId` 与回执）
     - `delegate_result`: `{ taskId, compact: true, includeDiff: false }`（出现 `detailsOmitted` 时，缺哪项再按需查询）
     - `delegate_permission_decide`: `{ taskId, requestId, decision: "allow-once" | "reject", fingerprint?, reason?, scope?: "once" | "task-command", waitAfterDecision: false }`（批完后立即再挂后台 CLI wait）
     - `delegate_question_answer`: `{ taskId, requestId, answers: [{ id, selected?, custom? }], waitAfterAnswer: false }`（答完后立即再挂后台 CLI wait）
     - `delegate_review`: `{ taskId, decision: "accepted" | "changes-requested", note, completionSummary?, candidate?, receiptOnly: true }`
     - `delegate_plan`: `{ action: "create" | "review" | "start-run", workspacePath?, title?, goalDescription?, nodes?, nodeId?, decision?, note?, run? }`
  2. **后台零 Token 阻塞等待（核心）**：拿到 `taskId` 后，用 `run_command`（设 `WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 2700`）运行插件托管的只读等待包装脚本，然后**立即停止调用其他工具并结束当前回合**被动等待唤醒：
     - Windows（PowerShell）：`& "$HOME\.gemini\config\plugins\dsh-taskbridge\bin\wait.cmd" <taskId>`
     - macOS / Linux：`"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/wait.sh" <taskId>`
     - （若设置了 `ANTIGRAVITY_CONFIG_DIR` / `GEMINI_CONFIG_DIR` 则替换 `$HOME/.gemini/config` 前缀；确认重复失败提醒时追加 `--ack-failure-event-id <eventId>`。）
     - 该包装脚本内部只读调用同一本地回环 `/dsh-delegate/x/tasks/observe`（最长单次 3600s），退出时在 stdout 打印一条紧凑 JSON（`reason`: `ready` / `permission` / `question` / `attention` / `needs-verification` / `failed` / `cancelled` / `interrupted` / `wait-limit`）。
     - 若到达 45 分钟 `NotificationTimeoutSeconds` 通知「仍在运行」，后台等待进程依然存活，向用户简短同步后继续被动等待，**切勿杀掉它或重复启动第二个 wait 进程**；若满 1 小时退出并输出 `reason: "wait-limit"`，对同一 `taskId` 再次挂后台等待即可。
  3. **多包并行**：需要并行派发多个互不冲突的子包时，逐个 `delegate_submit` 后分别 `run_command` 挂后台 `wait.cmd`/`wait.sh`，各自完成时系统自动分别唤醒，同样零辅助 Token。
- **纯 MCP 兜底路径（仅当当前会话无 `run_command` 权限、终端命令审批受限导致无法无人值守，或用户明确要求走后台子智能体时）**：
  - 调用 `invoke_subagent({ TypeName: "dsh-taskbridge", Model: "flash", Role: "...", Prompt: "..." })` 由后台子智能体走纯 MCP `delegate_wait`（内置 150s 软超时返回精简 `wait-limit`）。
  - **严格省流与防上下文滚雪球边界**：走子智能体兜底时，主控派工前不要读取 `delegate_status`、`delegate_preflight`、`delegate_submit`、`delegate_wait`、`delegate_permission_decide`、`delegate_question_answer`、`delegate_result` 的 MCP schema 文件，也不要读取 `agents/dsh-taskbridge.md`；**仅同一阶段内的短返工可通过 `send_message` 复用同一子智能体，切换新阶段（`reuseWorktreeFromTaskId`）或经历长等待（> 15 分钟）后必须新建干净的 `dsh-taskbridge` 子智能体**，严禁跨阶段无限热复用导致上下文滚雪球。

### Flash + CLI 试点

用户启用 Flash 试点时，用 `delegate_plan` 的 `start-run` 授权同一 SOURCE 上的串行计划。传入 `run: { runId, planId, workspacePath, stages, integrationChecks, flash: true }`，每一项 `stages` 填 `nodeId`、`prompt`、`verificationPlan`，最后一包与整链检查合计最多五项。只在确实需要先审的中间包设 `prereview: true`。没有前置关口时，默认只在整链检查通过之后调用一次 Flash。

用 Antigravity `/run-workflow` 启动插件目录内固定的 `workflows/taskbridge-review.py`，传入 `runId` 和同一插件目录内 `mcp_config.json` 的绝对路径作为 `mcpConfig`。按宿主提示批准固定脚本。由这一路等待整项运行。遇权限、提问或阻断按回执里的 `taskId` 处理，随后重挂同一 `runId`。宿主无法运行脚本时，用 `wait.cmd --run <runId>` 主控接管。收到预审关口时，用受管 control 的 `review-material <runId> <eventId>` 取得同一候选材料，用 `prereview <runId>` 从 stdin 回传绑定字段和结构化结论，前置关口须有有效通过回执。整链集中预审无法运行时可用 `needs-host` 交回主控直审。最终 `ready` 由主模型核对并在最终 `taskId` 落盘终审。

## 4. 标准 MCP 调用流（统一状态机）
1. **检查与预检（每个新任务链首轮执行；同链 `continueFromTaskId` 续接或 `reuseWorktreeFromTaskId` 子包可直接沿用已验证事实）**：
   - 调用 `delegate_status` 确认本机调用开关已开启；若开关关闭或前置能力缺失，直接向用户说明原因并暂停，不要自行开启开关。
   - 调用 `delegate_preflight({ workspacePath })`（常规单仓新任务也可在 `delegate_submit` 直接传 `autoPreflight: true` 合并预检与提交）：
     - 返回 `isolation: "worktree"`：提交时省略 `overrides`，沿用插件当前配置的隔离模式与项目覆盖。
     - 返回 `isolation: "block"` 且 `decisionRequired: true`（`PREFLIGHT_DIRTY_NEEDS_DECISION`，工作区已有未提交改动）：检查变更路径列表；确认原地执行安全且不会破坏现有改动时，说明理由并再次调用 `delegate_preflight({ workspacePath, allowShared: true })`，提交时仅传 `overrides: { isolation: "shared" }`；若风险不明确则先向用户确认。
     - 其他 `block` 原因（如 `PREFLIGHT_NOT_A_REPOSITORY`、`PREFLIGHT_NOT_A_REPOSITORY_ROOT`、`PREFLIGHT_NO_COMMITS`）：停止并向用户报告原因码（不要擅自在本地接管编码）。
2. **提交工作包（先秒返 `taskId`，再进入等待）**：
   - 调用 `delegate_submit({ workspacePath, title, prompt, ... })`（可按需附带 `goalDescription` 与 `autoPreflight: true`；**在 Antigravity 下切勿传 `wait: true`**，确保立刻拿到 `taskId` 与回执，避免撞上宿主 180 秒 MCP 工具超时导致丢失 `taskId`；若在手动传 `wait: true` 的兼容路径返回 `submitted: true` 且附带 `waitError`，说明任务已创建，切勿重复 `delegate_submit`，直接用 `submitReceipt.taskId` 调 `delegate_wait` 续等）。
   - `title` 使用简短自然语言描述实际工作；不要覆盖插件配置的提供方、模型、思考强度，也不要随意传 `overrides.timeoutSeconds`（默认无总时长上限）。
   - 任务指定验收命令时附上 `verificationPlan`。每项登记准确的 `argv`、仓库相对 `cwd` 和适用的 `minPassed` 或 `maxSkipped`。Worker 完成交付单后由执行器运行登记的检查。
   - `agentTeams`：仅在用户明确为本次派工指定开启或关闭时传 `true`/`false`，否则省略以沿用插件默认或原任务链选择。若宿主不支持团队协作，显式传 `true` 或 `false` 均会被直接拒绝，须原样回报拒派原因，切勿改传另一值重试；默认关闭且未生效时报告 `applied: false`（切勿表述为已显式关闭团队）。
   - **区分新任务、跨包复用工作树与返工**：独立工作包不传 `continueFromTaskId`（开启新 DSH 会话）；同一任务审查后的返工修正必须传最新 `continueFromTaskId` 与原授权 `workspacePath`；多阶段优先使用托管任务链，中间包凭机器验收推进，整链完成后终审。手动串行时，在提交中间包时标记 `intermediateStage: true`（同包续接自动继承），下游提交传 `reuseWorktreeFromTaskId`（开启全新 DSH 会话并复用同一工作树，切勿与 `continueFromTaskId` 同传）。
   - **核对派工回执**：从 `delegate_submit` 与首个可操作 `delegate_wait` / `delegate_result` 回执（切勿为此轮询运行中任务）核对来源仓库、实际执行目录（`executionWorkspacePath`）、隔离模式、DSH 工作区与会话归属（续接须确认沿用原会话），以及实际生效的 `agentTeams` / `agentTeamsOrigin` / `team.applied` / `team.enabled`；发现归属不符立即暂停后续依赖派工并回报。
3. **静默等待与事件响应**：
   - **默认主路（只读 CLI 后台零 Token 等待）**：调用 `run_command` 挂后台运行插件托管的 `wait.cmd`（Windows）/ `wait.sh`（macOS/Linux）传入 `<taskId>`（`WaitMsBeforeAsync: 5000, NotificationTimeoutSeconds: 2700`），并立即结束当前回合等待退出唤醒；仅当无 `run_command` 权限或走纯 MCP 兜底时，才循环调用 `delegate_wait({ taskId })`（省略 `waitSeconds`；Antigravity 插件 `mcp_config.json` 已默认配置 150 秒软超时返回 `wait-limit`，落在 180 秒宿主工具上限内）。等待期间保持静默，不循环轮询 `delegate_result` 或 `delegate_status`，不自行修改目标代码（单写者红线）。
   - 按返回 `reason` 响应：
     - `wait-limit`、`heartbeat`、`interrupted`（`terminal: false` 且 `state` 为 `pending`/`running`）或宿主单次工具调用超时：任务仍在后台运行，直接对**同一 `taskId`** 再次挂后台 `wait.cmd`/`wait.sh`（或纯 MCP 兜底续调 `delegate_wait`），切勿重复提交、取消或本地接管。若 `interrupted` 为 `terminal: true` 且 `state: "interrupted"`，任务记录已因重启中断不会恢复，调一次 `delegate_result({ taskId, compact: true, includeDiff: false })` 后停止等待；若状态缺失或矛盾（unknown），先调一次 `delegate_result({ taskId, compact: true, includeDiff: false })` 核实，切勿盲目假设。
     - `permission`（旧版运行时）：核查完整命令、路径与边界（`argumentsComplete: true`、`completeness: "complete"`、`allowBlocked: null`）；将 worker 的 `reason` 仅视作待核实声明而非授权依据。常规安全单测/类型检查/只读 Git 与明显行内探针已由 TaskBridge 本地门禁自动分流，上报到宿主的请求通常为非常规自定义脚本或修改过配置后的首次执行；对工作区内必需且证据完整的测试/构建/代码生成命令授予 `allow-once`（同一无覆盖写副作用的自定义构建/测试命令可传 `scope: "task-command"`，桥接器会自动绑定引用脚本 SHA-256 哈希，文件未改时免唤醒复批，文件一改自动失效重审）；对行内探针（`node -e`/`python -c`）、越界路径或重定向、破坏性命令、未授权外网/外传、改动凭据或配置、证据不完整或存在 `allowBlocked` 的申请立即 `reject` 并写明原因。传精确 `fingerprint` 调用 `delegate_permission_decide({ taskId, requestId, decision: "allow-once" | "reject", fingerprint, reason, scope?, waitAfterDecision: false })`（默认主路设 `waitAfterDecision: false` 立刻返回后再挂后台 CLI wait；纯 MCP 兜底可传 `waitAfterDecision: true`）。若 `decisionReceipt.applied === true` 且附带 `waitError`，表示决定已生效，切勿重发决定，直接继续等待；若 `decisionReceipt.confirmation === "unknown"`（`applied: null`），先调 `delegate_result({ taskId, compact: true, includeDiff: false })` 核实真实状态，切勿自动重发。
     - `needs-verification` 表示候选已交付，登记检查受沙箱阻断。完整隔离恢复后用 `dsh-delegate-control reverify <taskId>`，从标准输入传入 `{"candidate":"<digest>"}`。隔离暂不可用时请操作者在 DSH Desktop 确认宿主复验。通过后对同一 `taskId` 或 `runId` 续等。
     - 当前工作区任务在 DSH 内处置执行权限。遇到 `JOB_LOCAL_EXECUTION_BLOCKED`，用回执核对阻塞、工作树和所需决定。
     - `question`：逐题回答 `question.questions[]`，调用 `delegate_question_answer({ taskId, requestId, answers, waitAfterAnswer: false })`（默认主路设 `waitAfterAnswer: false` 后再挂后台 CLI wait；纯 MCP 兜底可传 `waitAfterAnswer: true`）；问答不授予权限，若 `questionAnswerable: false` 则拒绝回答。若 `answerReceipt.applied === true` 且附带 `waitError`，表示回答已生效，切勿重发回答，直接继续等待；若 `confirmation === "unknown"` 则先调 `delegate_result({ taskId, compact: true, includeDiff: false })` 核实。
     - `attention`：`checkpoint: "failure"`（按插件配置的重复失败提醒）时决策后通过后台 CLI wait 追加 `--ack-failure-event-id <eventId>`（或纯 MCP `delegate_wait({ taskId, ackFailureEventId })`）确认事件 ID；`checkpoint: "progress"`（按插件配置的「运行进度检查」间隔未收到新成果回传，可调可关；DSH 内部仍在运行或本机自检不会重置该计时）时查看 `progress` 确认无实质异常则继续等待。
     - **瞬时断线与故障恢复**：遇瞬时 DSH 故障或传输断线，在失败阶段最多顺序重试 3 次；若提交回执丢失，先查只读事实确认任务是否已创建或在跑（在跑则直接 `delegate_wait` 同 `taskId`，不确定先暂停，切勿盲目重发导致重复派工）；3 次仍失败时，先将检查点事实（目标与验收、各次报错、`taskId`、来源/执行路径、隔离模式、DSH 工作区与会话 ID、已完成与剩余工作）保存到工作区再暂停。

指定检查通过且匹配当前快照时，先看 `diff.incremental`、上轮尚未关闭的问题及受影响的契约。前包已持久接受且内容和相关依赖未变时沿用其审查结论。接口、数据格式、依赖或验收配置变化，或增量缺失、截断时，复查受影响的部分。先确认中间包凭证已落盘，再推进依赖它的包。
复验后的通过决定须在 `delegate_review` 的 `candidate` 中传入当前 `diff.candidate.digest`。
## 5. 务实审查与验收闭环
1. **获取交付证据**：在后台等待返回 `ready`（执行结束，不等于验收通过）或 `failed` / `cancelled` / 终态 `interrupted` 后，调用一次 `delegate_result({ taskId, compact: true, includeDiff: false })`（控制返回 `< 4 KB` 避免触发宿主截断重读；若不直接读 `executionWorkspacePath` 而需在回执内看补丁可省略 `compact` 与 `includeDiff`；如 `noteOmitted: true` 可按 `reviewNoteOffset`/`reviewNoteLimit` 分页读取；如 `completionSummaryOmitted: true` 可按 `completionSummaryOffset`/`completionSummaryLimit` 分页读取）。**若使用纯 MCP 子智能体兜底且子智能体已回报完整结构化交付证据（含 `taskId`、`executionWorkspacePath`、隔离模式、DSH 归属、`agentTeams` 生效状态、审批摘要、变更文件列表与测试结果），主智能体无需重复调用 `delegate_result`**；仅当回报缺失关键字段、出现审批拒绝/异常中断或需核查详情时再补调。
2. **务实独立审查与轻量落盘**：先核对执行端的结构化交付单与客观故障证据（`delivery` / `execution.handoff` 中的 `completed`、`checks`、`problems`、`needsHostDecision`，以及引擎自动采集的 `execution.observedFailures`、`execution.verification`；若无结构化交接单则读 `execution.text`），再基于 `executionWorkspacePath` 核查核心业务改动。`execution.verification` 的 `snapshot` 等于当前 `diff.candidate.digest` 且覆盖指定检查时，直接用凭证核对状态、失败数和异常跳过。仅在缺少有效凭证时，才在执行工作区补跑一次范围明确的验收检查。通过必须满足 0 失败且**无异常跳过用例**；仅在出现失败或异常跳过时定向查看日志。**若执行端遵守红线停手并汇报了范围外缺口、`problems` 或 `needsHostDecision` 阻断总目标/端到端测试，主智能体必须显式裁决**：确认属总目标真实依赖时，在返工（`continueFromTaskId`）或下一子包中明确扩圈授权并给出修复方向与边界，切勿无视汇报仍要求死守旧范围；确属无关基线问题才显式标为非阻塞。
   - **务实验收标准（杜绝洁癖返工）**：以目标测试套件通过及规范明文列出的功能、边界和错误码为准；**仅当**存在违背明确需求/规范、真实功能或边界 Bug、测试失败/缺失或异常跳过、越界修改或遗留临时垃圾文件时，才判为 `changes-requested`。**严禁自行构造规范未要求的超纲对抗性 Fuzz 探针**（如规范未要求的极端构造输入或人为超纲边界）去打回已通过测试的交付；对于代码风格偏好、与预设写法不同但结果正确、或规范未要求的假设性极端场景，记为非阻塞备注直接 `accepted`。首轮审查须一次性列全全部实质违约点，常规任务返工收敛在 **1 轮以内**，杜绝挤牙膏式多轮打回。
   - **轻量落盘（默认传 `receiptOnly: true`）**：**必须**调用 `delegate_review({ taskId, decision: "accepted" | "changes-requested", note, completionSummary?, receiptOnly: true })` 写回审查结论（`completionSummary` 为可选字符串，不填时直接省略该字段、切勿传 `null`；传 `receiptOnly: true` 仅返回精简持久化回执与可选 `sourceSync`，避免全量任务快照触发大文件落盘重读；完整参数签名已在此给出可直接调用，仅在需核对 schema 细则或调用报错时再读 `delegate_review.json`），确认返回 `reviewPersistence.state === "saved"` 且 `reviewPersistence.durable === true`（若为 `saving` / `timed-out` 须如实报告落盘未确认；若为 `failed` 可重试）；绝不跳过审查直接宣告完成。
   - **通过快车道 vs 返工止血车道**：
     - **若当前包通过（`accepted`）**：确认当前包审查已落盘后再提交下游。登记了程序验收的链可用 `verifiedParent: true` 校验重用前包的已测快照。取得新 `taskId` 后挂后台等待。最终包确认 `sourceSync.applied` 后再结案。
     - **隔离工作树收官与自动写回（`worktree` 模式）**：单任务或整条任务链最终 `accepted` 后，TaskBridge 自动执行零破坏冲突预检并将已验收改动安全同步回 `sourcePath`（不自动 `git commit`）。**严禁宿主端另起脚本拷贝、打补丁或回 `sourcePath` 重跑测试**。若回执 `sourceSync.applied === true`，直接汇报已安全写回原工作目录与 `executionWorkspacePath`；若 `sourceSync.applied === false`，如实汇报 `sourceSync.reason`、`conflictingPaths` 与 `executionWorkspacePath` 供用户决定。
     - **若当前包需返工（`changes-requested`）**：**立即冻结所有依赖该包的后续子包**（绝不带病往下派）；基于单次验收测试输出与核心改动文件快速汇总失败用例名、报错栈要点、违约点与契约预期，在同回合发出 `delegate_review(..., decision: "changes-requested", note, receiptOnly: true)` 并以 **`continueFromTaskId: taskId` + 原授权 `workspacePath`（及同一 `planNodeId`）** 发起合并返工的 `delegate_submit`（若走纯 MCP 子智能体兜底，仅同阶段短返工可 `send_message` 复用，长等待后新建干净子智能体）；**严禁主智能体在自身高上下文会话中连续运行 `python -c` / `node -e` 交互探针替 Worker 单步调试内部逻辑**（把报错与预期交回 DSH 自主定位修复，并明确要求已通过的接口与测试不得退化）；待当前包返工复验拿到 `accepted` 后才可解锁推进下游子包（若同一难点经 1–2 轮返工仍原地打转，再拆细或向用户汇报）。
