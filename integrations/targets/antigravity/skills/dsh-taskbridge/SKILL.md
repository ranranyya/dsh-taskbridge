---
name: dsh-taskbridge
description: >-
  通过 DSH TaskBridge MCP 服务将明确指派的实现或验证任务派发给 DSH 执行，完成静默等待、任务决策问答、离线待办处理与交付审查。
  仅在用户明确要求交给 DSH / TaskBridge 执行或提及 dsh-taskbridge 时激活。
---
<!-- Generated from integrations/core/* + integrations/adapters/antigravity-skill.adapter.md — run `npm run build:integrations` after editing layered sources. -->

# DSH TaskBridge 指挥端调用规范

DSH TaskBridge 对本端而言是一个**黑盒代码执行服务**：底层 API 提供方、执行模型、思考强度、执行模式与槽位租约与 DSH 原生会话放置均由 DSH 插件内部管理。
你作为**顶层指挥官**，负责理解需求、拆分子任务、指明工作方向与边界、处理运行中的重大任务决策，并在交付后务实审查验收；普通工具风险由 DSH 原生 Auto Review 在执行端处理，不要代写具体实现代码，也不要自行改写正在由 DSH 执行的目标代码。

## 1. 触发边界与前置条件
- 仅在用户明确要求由 DSH 执行代码实现或验证任务（例如“交给 DSH 做”、“用 TaskBridge 派工”或 `@dsh-taskbridge`）时进入派工流程。
- **非代码/非验证类的普通问答**（如查时间、普通聊天、概念咨询，哪怕带了 `@dsh-taskbridge`）以及状态查询、方案讨论：先于预检直接在当前指挥端回答，并简短说明 TaskBridge 仅面向 Git 仓库的代码实现与验证任务，不要调用 `delegate_preflight` / `delegate_submit`。
- **仓库硬性前提**：授权目标目录必须是**已初始化且至少有 1 次 commit 的 Git 仓库根目录**（执行位置以预检返回的 isolation 为准）。真正的代码/验证任务若因目录不合规被预检拦截，必须停止并向用户报告原因码，严禁指挥端擅自绕过 TaskBridge 在本地接管修改。

## 2. 派工前准备（拆大任务 + 指方向防跑偏）
1. **大任务先拆包（按执行端承载力动态切分，拒绝过碎切包）**：
   - **能单包稳吃就不碎切**：只要目标在单一内聚上下文内、执行端（DSH）单次能高把握写完并一次性跑通验证（无论涉及几个文件），直接 **1 个工作包**提交，无需调用 `delegate_plan`，减少多轮调度往返开销。
   - **跨层易超载或跨仓可并行才拆细（手动逐包派发时，重型单仓优先 1–2 粗包，上限 3 包；托管 start-run 单独采用 2–12 阶段）**：当任务跨多个子系统/分层、一锅端塞给执行端容易顾头不顾尾引发连环报错，或存在多个独立仓库可并行加速时，指挥端须**先统一画好总图纸（首轮仅通读总架构、跨包共享契约并盘点完整缺口/受影响文件清单交给执行端防漏改，各子模块详细规范在派发对应子包前按需读取，避免首轮一次性撑大上下文）**，再调用 `delegate_plan`（`action: "create"`；批量传 `nodes` 时勿同传顶层 `title`/`goalDescription`，节点内 `parentKey` 与 `parentNodeId` 二选一）按**“每个子包都能独立跑通一组轻量定向验证闭环”**的边界拆解（中间阶段不强求编写大量易过期的过渡测试或反复跑全仓回归，把全量回归与端到端构建测试集中在最终收官包统一闭环），按依赖顺序通过 `planNodeId`（或 `parentNodeId`）关联并派发；上游签收已持久化且隔离任务已成功写回后，下游子包直接用同一授权 `workspacePath` 提交即可开启全新 DSH 会话承接前序改动；全部必选子任务通过审查后，调用 `delegate_plan`（`action: "review"`）记录总目标结论。
2. **指明方向与边界（Tech Lead 边界就绪核实），不代写实现细节**：用 **1–3 轮并行只读工具**快速完成入口、规范与边界核实（严禁在派工前写多轮脚本全仓扫源码或替执行端做细节排错，但必须先把真实边界摸清再发单）：
   - **直接依赖看实不看名**：核实目标文件直接导入的同模块支撑文件/导出当前是完整可用还是空壳缺口（严禁仅凭符号搜索看到类名就假定已实现），据此把真实允许改动清单提前写准；
   - **验收命令自洽红线与派工前锁定清单**：用户指定的回归测试原样列入；宿主自行额外补充的仓库既有测试，**必须确认契合范围且精确到具体文件/用例**，严禁把未经核实健康度的整个测试目录写进硬性必过命令（未核实的旧套件仅可标为参考，遇范围外基线缺口严禁越界补修）。**派工前把可阻断签收的验收条件固定成可执行清单**（每项写明测试命令或操作步骤、预期结果与通过标准），高风险不变量若需阻断签收必须对应具体检查项，**后续审查沿用同一份清单**；
   - **目标结果、架构骨架与防坑要点**：指明仓库规范/源码路径、模块分层职责、精确导出签名/默认返回字段契约，以及关键算法、数值精度、防溢出或边界不变量等高风险防坑要点（允许附 3–5 行精确不变量，需阻断验收的部分须落入上述可执行清单）；
   - 如需空白检查，先用 `git ls-files --eol` 核对目标文件。仓库采用 CRLF 时用 `git -c core.whitespace=cr-at-eol diff --check`，保留原有行尾及 Git 配置。
   - **修改范围红线与灰度边界先拍板**：明确允许顺带补齐的直接依赖 vs 禁止触碰的外围模块或只读数据，并指令执行端**先完成范围内实现与新增单测，若遇未预料的范围外大缺口立即止损汇报**，不闷头跨模块重构。工程排错由执行端在范围内自主处理。
3. **禁止代写具体实现**：不要在 `prompt` 中替执行端手写逐行实现代码、冗长函数体、内部变量名、大段伪代码或单元测试代码，也不要把整份规范文档原文照抄进去；把大量繁琐的具体业务编码、样板逻辑、测试编写与反复跑测试排错全部交由 DSH 自主完成。

## 3. Antigravity 宿主适配：默认主控直调 + 只读 CLI 后台零 Token 等待（无终端权限时回退子智能体）
- **默认主路（推荐：0 辅助子智能体、0 轮询、0 等待 Token）**：主智能体完成第 2 节拆包与方向规划后，直接调用 MCP 工具完成预检与派工，再用插件内置的只读等待脚本通过 `run_command` 挂后台异步等待——等待期间直接结束当前回合，任务产生可操作事件或完成时系统自动唤醒主控：
  1. **内联 MCP 速查（`ServerName: "dsh-taskbridge_dsh-taskbridge"`，无需提前读取懒加载 schema 文件，仅报错时按需查阅）**：
     - `delegate_status`: `{}`
     - `delegate_preflight`: `{ workspacePath }`
     - `delegate_submit`: `{ workspacePath, title, prompt, taskScope?, verificationPlan?, requestId?, autoPreflight?: true, goalDescription?, planNodeId?, parentNodeId?, continueFromTaskId?, agentTeams? }`（普通单包默认省略 `verificationPlan`，可按需附 `taskScope: { revision, writeRoots?, protectedPaths? }`。**切勿传 `wait: true`**，立即取得 `taskId` 与回执）
     - `delegate_result` 共享模式用 `{ taskId, compact: true, includeDiff: false }`，隔离模式用 `{ taskId, includeDiff: true }`（出现 `detailsOmitted` 时，缺哪项再按需查询）
     - `delegate_question_answer`: `{ taskId, requestId, decisionId?, revision?, idempotencyKey?, answers: [{ id, selected?, custom? }], waitAfterAnswer: false }`（答完后立即再挂后台 CLI wait；仅用于原计划内澄清）
     - `delegate_decision`: `{ action: "list" | "get" | "resolve", taskId?, decisionId?, revision?, resolution?: "record_decision" | "stop_for_redispatch" | "terminate" | "mark_non_blocking" | "link_followup", note?, idempotencyKey?, followUpTaskId? }`（低频离线待办查询与结案，或扩圈前停止旧轮）
     - `delegate_review`: `{ taskId, decision: "accepted" | "changes-requested", note, completionSummary?, candidate?, receiptOnly: true }`
     - `delegate_plan`: `{ action: "create" | "review" | "start-run", workspacePath?, title?, goalDescription?, nodes?, nodeId?, decision?, note?, run? }`
  2. **后台零 Token 阻塞等待（核心）**：拿到 `taskId` 后，用 `run_command`（设 `WaitMsBeforeAsync: 5000`, `NotificationTimeoutSeconds: 2700`）运行插件托管的只读等待包装脚本，然后**立即停止调用其他工具并结束当前回合**被动等待唤醒：
     - Windows（PowerShell）：`& "$HOME\.gemini\config\plugins\dsh-taskbridge\bin\wait.cmd" <taskId>`
     - macOS / Linux：`"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/wait.sh" <taskId>`
     - （若设置了 `ANTIGRAVITY_CONFIG_DIR` / `GEMINI_CONFIG_DIR` 则替换 `$HOME/.gemini/config` 前缀；确认重复失败提醒时追加 `--ack-failure-event-id <eventId>`。）
     - 该包装脚本内部只读调用同一本地回环 `/dsh-delegate/x/tasks/observe`（最长单次 3600s），退出时在 stdout 打印一条紧凑 JSON（`reason`: `ready` / `question` / `attention` / `needs-verification` / `failed` / `cancelled` / `interrupted` / `wait-limit`）。
     - 若到达 45 分钟 `NotificationTimeoutSeconds` 通知「仍在运行」，后台等待进程依然存活，向用户简短同步后继续被动等待，**切勿杀掉它或重复启动第二个 wait 进程**；若满 1 小时退出并输出 `reason: "wait-limit"`，对同一 `taskId` 再次挂后台等待即可。
  3. **多包并行**：需要跨不同授权工作区并行派发多个互不冲突的子包时（同一工作区自动串行互斥），逐个 `delegate_submit` 后分别 `run_command` 挂后台 `wait.cmd`/`wait.sh`，各自完成时系统自动分别唤醒，同样零辅助 Token。
- **纯 MCP 兜底路径（仅当当前会话无 `run_command` 权限、终端命令审批受限导致无法无人值守，或用户明确要求走后台子智能体时）**：
  - 调用 `invoke_subagent({ TypeName: "dsh-taskbridge", Model: "flash", Role: "...", Prompt: "..." })` 由后台子智能体走纯 MCP `delegate_wait`（内置 150s 软超时返回精简 `wait-limit`）。
  - **严格省流与防上下文滚雪球边界**：走子智能体兜底时，主控派工前不要读取 `delegate_status`、`delegate_preflight`、`delegate_submit`、`delegate_wait`、`delegate_question_answer`、`delegate_decision`、`delegate_result` 的 MCP schema 文件，也不要读取 `agents/dsh-taskbridge.md`；**仅同一阶段内的短返工可通过 `send_message` 复用同一子智能体，切换新阶段或经历长等待（> 15 分钟）后必须新建干净的 `dsh-taskbridge` 子智能体**，严禁跨阶段无限热复用导致上下文滚雪球。

### 托管阶段链与 Flash 预审

阶段检查能够提前固定，且中间审查可以阻止错误推进时，使用 Flash 预审。

- **策略契约**：传入 `run: { runId, planId, workspacePath, reviewPolicy: { final: "off" | "advisory", reviewerReadyId? }, stages, integrationChecks }`（2 至 12 阶段，整链检查非空，末阶段与整链检查合计最多五项）。
  - `reviewPolicy.final` 默认为 `"off"`（整链机器检查通过后直接进入 `ready` 由主控终审）；仅在明确需要终包建议时设为 `"advisory"`。
  - 中间必审（`stage.prereview: true`，末阶段禁止设为 `true`）与 `reviewPolicy.final` 独立配置，且**必须预先提供 `stage.acceptanceCriteria`**（1–8 条 `{ id, text }`，ID 匹配 `[A-Za-z0-9][A-Za-z0-9._-]{0,31}` 且阶段内唯一，文本 1–240 Unicode 码点）。
  - **旧格式兼容**：既有 `flash: true`（终包建议与 `finalFlashReview`）仍兼容，但**严禁混用 `flash` 与 `reviewPolicy`**。
- **Python 运行前提与回退**：按 Antigravity 继承的 `PATH` 确认 `python3 >= 3.8` 可执行。不可用时，可省略中间预审并以 `final: "off"` 启动托管运行，通过只读的 `wait.cmd --run <runId>` / `wait.sh --run <runId>` 等待，也可逐包派发。
- **可信就绪握手与工作流启动**：具备可用 `python3 >= 3.8` 时，通过插件托管控制包装（`control.cmd reviewer-ready <runId>` / `control.sh reviewer-ready <runId>`）或在 `workflows/taskbridge-review.py` 中启用就绪握手获取短时一次性的 `reviewerReadyId`（凭据与租约令牌仅留本地后台进程，严禁写入 MCP 输出、日志或提示词），随后带 `reviewPolicy` 启动 `start-run`，并调用 `run_workflow(ScriptPath, Description, Args)` 启动固定脚本 `workflows/taskbridge-review.py`（`Args` 传入 `{ runId, mcpConfig }`，可附加 `ackFailureEventId`、`registerReadiness` 或 `reattach`）。按宿主提示批准固定脚本后，由该后台流跨 `wait-limit` 静默等待整项运行；正常通过或一次条款内返工通过时自动推进，仅遇人工接管、权限、提问、无法验证或整链交付时唤醒主模型。
- 启动前冻结各阶段范围、验证计划和验收条款。Worker 与预审员使用同一份条款。每条阻塞性发现都须引用本阶段登记过的 `criterionId`，每阶段最多自动返工一次。
- 有实证的条款外崩溃、数据丢失、安全问题或越界修改，以 `needs-host` 和 `out-of-contract-critical` 交主控裁决。风格及可读性意见只写 `suggestions`。
- 验收依据绑定当前候选摘要。终包预审仅提供建议，正式验收由主控通过 `delegate_review` 落盘。

- **受管控制入口与主控接管**：受管控制包装统一使用插件目录绝对路径（默认 Windows 为 `%USERPROFILE%\.gemini\config\plugins\dsh-taskbridge\bin\control.cmd`，macOS / Linux 为 `"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/control.sh"`；若设置了 `ANTIGRAVITY_CONFIG_DIR` / `GEMINI_CONFIG_DIR` 则替换前缀）。
  - 收到 `needs-host-prereview`（材料截断/扣留、Flash 不可用、条款外硬风险、一次返工后仍不满足或审查租约失效）时：先运行受管 `control.cmd review-material <runId> <eventId>` 读取同一候选的冻结条款、累计补丁、阶段变更摘要与遗漏原因；核对后运行 `control.cmd host-prereview <runId>`（stdin 传入含绑定字段与 `decision: "pass" | "changes-requested" | "block"`、`note` 的紧凑 UTF-8 JSON）。
  - 无 Flash 手动回退接管 `needs-prereview` 时：先以受管 `control.cmd prereview <runId>` 显式提交 `verdict: "needs-host"`、`invoked: false` 与有界 `skipReason`（如 `"host-manual-takeover"`）；中间关口会生成新的 `needs-host-prereview` 事件，再按新事件调用 `control.cmd host-prereview <runId>` 决策（终包建议关口则会直接收敛至 `ready`）。
  - 收到 `paused` 时停止等待。主动暂停可运行 `control.cmd pause-run <runId>` 取得 `pauseId`。确认原生停止后，通过 `control.cmd resume-run <runId> <pauseId>` 恢复同一 `runId`。
- **最终验收**：最终 `ready` 携带 `finalPrereview`（含 `mode`、调用或跳过原因和发现项）。主控独立核对最终 `taskId` 并通过 `delegate_review` 落盘。

## 4. 标准 MCP 调用流（统一状态机）
1. **检查与预检（每个新任务链首轮执行；同链 `continueFromTaskId` 续接可直接沿用已验证事实）**：
   - 调用 `delegate_status` 确认本机调用开关已开启；若开关关闭或前置能力缺失，直接向用户说明原因并暂停，不要自行开启开关。
   - 调用 `delegate_preflight({ workspacePath })`（常规单仓新任务也可在 `delegate_submit` 直接传 `autoPreflight: true` 合并预检与提交）：
     - 返回 `isolation: "isolated"`（2.0 默认隔离工作区模式）：兼容性与权限通过后干净仓和脏仓均返回 `ok: true` 且 `autoPreflight: true` 直接放行（无需脏仓确认）；Worker 在隔离槽位执行，审查通过调用 `delegate_review(accepted)` 时三方合并写回源仓工作树（不触碰源仓 Git 索引）。
     - 返回 `isolation: "shared"` 且 `reason: "PREFLIGHT_CLEAN_REPOSITORY"`：仓库干净，直接提交（省略 `overrides`）。
     - 脏仓确认流程（**仅在 `isolation: "shared"` 模式下出现**，`reason: "PREFLIGHT_DIRTY_REPOSITORY"`）：组合调用会返回 `submitted: false`。检查 `facts.changedPaths` / `facts.sensitivePaths`，有需要时用独立预检补足路径信息；确认原地执行安全后直接提交，省略 `autoPreflight` 和 `overrides`，并要求 Worker 保留无关改动；风险或归属不明确时先向用户确认。
     - 其他 `block` 原因（如 `PREFLIGHT_NOT_A_REPOSITORY`、`PREFLIGHT_NOT_A_REPOSITORY_ROOT`、`PREFLIGHT_NO_COMMITS`）：停止并向用户报告原因码（不要擅自在本地接管编码）。
2. **提交工作包（先秒返 `taskId`，再进入等待）**：
   - 调用 `delegate_submit({ workspacePath, title, prompt, ... })`（可按需附带 `goalDescription` 与 `autoPreflight: true`；**在 Antigravity 下切勿传 `wait: true`**，确保立刻拿到 `taskId` 与回执，避免撞上宿主 180 秒 MCP 工具超时导致丢失 `taskId`；若在手动传 `wait: true` 的兼容路径返回 `submitted: true` 且附带 `waitError`，说明任务已创建，切勿重复 `delegate_submit`，直接用 `submitReceipt.taskId` 调 `delegate_wait` 续等）。
   - `title` 使用简短自然语言描述实际工作；不要覆盖插件配置的提供方、模型、思考强度，也不要随意传 `overrides.timeoutSeconds`（默认无总时长上限）。
   - 普通单包默认省略 `verificationPlan`（由 Worker 自检、主控交付后验收并落盘 `delegate_review`）；仅在明确要求交付后机器门禁，或使用 `delegate_plan` 的 `start-run` 托管阶段时（普通计划树仍可独立使用），才附上 `verificationPlan`（每项登记准确的 `argv`、仓库相对 `cwd` 和适用的 `minPassed` 或 `maxSkipped`，由执行器在交付后运行）。
   - `agentTeams`：仅在用户明确为本次派工指定开启或关闭时传 `true`/`false`，否则省略以沿用插件默认或原任务链选择。若宿主不支持团队协作，显式传 `true` 或 `false` 均会被直接拒绝，须原样回报拒派原因，切勿改传另一值重试；默认关闭且未生效时报告 `applied: false`（切勿表述为已显式关闭团队）。
   - **单包优先与 `start-run` 门槛**：单包能交付就走单包；只有确实需要分阶段且依赖、范围和验收条件都能在启动前全部冻结确定时，才使用 `delegate_plan` 的 `start-run`（依赖前包调查、产品决策或交付证据来定义下一步的任务，按原身份逐包续接；阶段数本身不构成启用理由）。职责划分：登记的机器检查负责客观回归门禁，可选中间阶段预审只核对已冻结的阶段验收条款（每逻辑阶段最多一次条款内自动返工，条款外硬风险一律转主控），主控始终负责独立终审并通过 `delegate_review` 落盘（遵循第 5 节务实验收标准）。
   - **区分新任务、下游子包与返工**：独立工作包或承接上游已通过改动的下游子包均不传 `continueFromTaskId`（在预检指定的模式下开启全新 DSH 会话）；同一任务审查后的返工修正必须传最新 `continueFromTaskId` 与原授权 `workspacePath`（复用原会话）。满足上述门槛的多阶段任务可走托管任务链，中间包凭机器验收（及可选中间预审）推进，整链完成后由主控终审。
   - **核对派工回执**：从 `delegate_submit` 与首个可操作 `delegate_wait` / `delegate_result` 回执（切勿为此轮询运行中任务）核对来源仓库、实际执行目录（`executionWorkspacePath`）、实际模式（`isolation: "isolated"` 或 `isolation: "shared"`）、DSH 工作区与会话归属（续接须确认沿用原会话），以及实际生效的 `agentTeams` / `agentTeamsOrigin` / `team.applied` / `team.enabled`；发现归属不符立即暂停后续依赖派工并回报。
3. **静默等待与事件响应**：
   - **默认主路（只读 CLI 后台零 Token 等待）**：调用 `run_command` 挂后台运行插件托管的 `wait.cmd`（Windows）/ `wait.sh`（macOS/Linux）传入 `<taskId>`（`WaitMsBeforeAsync: 5000, NotificationTimeoutSeconds: 2700`），并立即结束当前回合等待退出唤醒；仅当无 `run_command` 权限或走纯 MCP 兜底时，才循环调用 `delegate_wait({ taskId })`（省略 `waitSeconds`；Antigravity 插件 `mcp_config.json` 已默认配置 150 秒软超时返回 `wait-limit`，落在 180 秒宿主工具上限内）。等待期间保持静默，不循环轮询 `delegate_result` 或 `delegate_status`，不自行修改目标代码（单写者红线）。
   - 按返回 `reason` 响应：
     - `wait-limit`、`heartbeat`、`interrupted`（`terminal: false` 且 `state` 为 `pending`/`running`）或宿主单次工具调用超时：任务仍在后台运行，直接对**同一 `taskId`** 再次挂后台 `wait.cmd`/`wait.sh`（或纯 MCP 兜底续调 `delegate_wait`），切勿重复提交、取消或本地接管。若 `interrupted` 为 `terminal: true` 且 `state: "interrupted"`，任务记录已因重启中断不会恢复，调一次 `delegate_result({ taskId, compact: true, includeDiff: false })` 后停止等待；若状态缺失或矛盾（unknown），先调一次 `delegate_result({ taskId, compact: true, includeDiff: false })` 核实，切勿盲目假设。
     - `question`：普通工具权限由 DSH 原生 Auto Review（`never` 终态拒绝）处理，已退役逐调用审批工具 `delegate_permission_decide`。当 Worker 因真实任务决策（需求澄清、关键方案变更、范围变化、用户选择、受阻替代方案）暂停时，核对任务归属、`decisionId`、`decisionRevision`、`liveDeadlineAt` 与 `questionAnswerable: true`（不完整的残缺或脱敏问题严禁作答；缺少用户偏好或授权时先询问用户）：
       - **原计划内澄清**：调 `delegate_question_answer({ taskId, requestId, decisionId?, revision?, idempotencyKey?, answers, waitAfterAnswer: false })`（默认主路设 `waitAfterAnswer: false` 后再挂后台 CLI wait；纯 MCP 兜底可传 `waitAfterAnswer: true`）。问答绝不授予权限；若 `answerReceipt.applied === true` 且附带 `waitError`，切勿重发回答，直接继续等待；若 `confirmation === "unknown"` 先调 `delegate_result` 或 `delegate_decision({ action: "get", taskId })` 核实。
       - **扩圈、改方案或终止**：不得用实时回答放宽范围；先调用 `delegate_decision({ action: "resolve", taskId, decisionId, revision, resolution: "stop_for_redispatch" | "terminate", note })` 停止旧轮并确认停止，再按新边界提交后续任务。
       - **离线/超时/交付待办**（返回 `decisionRequired: true`、`answerable: false` 或断线重连后发现 `openDecisionCount > 0`）：使用 `delegate_decision({ action: "list" | "get" | "resolve" })` 拉取并结案，绝不重放已过期实时调用。
     - `needs-verification` 表示候选的登记检查待验证。先核对环境阻塞和候选摘要。原生沙箱能重新执行登记检查后，使用插件托管控制包装的绝对路径（Windows 为 `%USERPROFILE%\.gemini\config\plugins\dsh-taskbridge\bin\control.cmd reverify <taskId>`，macOS / Linux 为 `"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/control.sh" reverify <taskId>`；设置了 `ANTIGRAVITY_CONFIG_DIR` / `GEMINI_CONFIG_DIR` 则替换前缀），从标准输入传入 `{"candidate":"<digest>"}`。持续环境错误请操作者在 DSH Desktop 确认宿主复验，沿用原任务、候选和检查。通过后对同一 `taskId` 或 `runId` 续等。
     - `wait.cmd --run <runId>` 和对应的 `wait.sh` 还会返回 `needs-prereview`、`needs-host-prereview` 和 `paused`。分别进入预审、主控接管或暂停流程，处理后沿用同一 `runId`。
     - `JOB_VERIFICATION_COUNT_MISMATCH` / `AUTO_REVIEW_DRIFT` / `AUTO_REVIEW_FAILED`：核对实际计数、审查故障或策略漂移回执，不降级为无保护重试，交由主控决定修复或重派。
     - 遇到 `JOB_LOCAL_EXECUTION_BLOCKED`，用回执核对阻塞、工作区和所需决定。
     - `attention`：`checkpoint: "failure"`（按插件配置的重复失败提醒）时决策后通过后台 CLI wait 追加 `--ack-failure-event-id <eventId>`（或纯 MCP `delegate_wait({ taskId, ackFailureEventId })`）确认事件 ID；`checkpoint: "progress"`（按插件配置的「运行进度检查」间隔未收到新成果回传，可调可关；DSH 内部仍在运行或本机自检不会重置该计时）时查看 `progress` 确认无实质异常则继续等待。
     - **瞬时断线与故障恢复**：遇瞬时 DSH 故障或传输断线，在失败阶段最多顺序重试 3 次；提交回执丢失时，已知 taskId 就继续等待；持有原 requestId 时用同一 ID 和原执行参数重放；其余情况先查只读事实，仍不明确就暂停；3 次仍失败时，先将检查点事实（目标与验收、各次报错、`taskId`、来源/执行路径、工作区模式、DSH 工作区与会话 ID、已完成与剩余工作）保存到工作区再暂停。

## 5. 务实审查与验收闭环
指定检查通过且匹配当前快照时，先看 `diff.incremental`、上轮尚未关闭的问题及受影响的契约。前包已持久接受且内容和相关依赖未变时沿用其审查结论。接口、数据格式、依赖或验收配置变化，或增量缺失、截断时，复查受影响的部分。先确认中间包凭证已落盘，再推进依赖它的包。
复验后的通过决定须在 `delegate_review` 的 `candidate` 中传入当前 `diff.candidate.digest`。
1. **获取交付证据**：在后台等待返回 `ready`（执行结束，不等于验收通过）或 `failed` / `cancelled` / 终态 `interrupted` 后按模式取证。隔离任务用 `delegate_result({ taskId, includeDiff: true })` 核对 Store 封存的 `base..T` 或托管 `B₀..T_N`。槽位可复用，禁止用执行目录读取或测试旧候选。材料截断或检查凭证缺失时补取完整材料或使用受保护的候选检出，无法核实时暂停签收。仅共享任务调用一次 `delegate_result({ taskId, compact: true, includeDiff: false })`（控制返回 `< 4 KB` 避免触发宿主截断重读；若不直接读 `executionWorkspacePath` 而需在回执内看补丁可省略 `compact` 与 `includeDiff`；如 `noteOmitted: true` 可按 `reviewNoteOffset`/`reviewNoteLimit` 分页读取；如 `completionSummaryOmitted: true` 可按 `completionSummaryOffset`/`completionSummaryLimit` 分页读取）。**若使用纯 MCP 子智能体兜底且子智能体已回报完整结构化交付证据（含 `taskId`、`executionWorkspacePath`、隔离模式、DSH 归属、`agentTeams` 生效状态、delivery.handoff、审批摘要、变更文件列表与测试结果），主智能体无需重复调用 `delegate_result`**；仅当回报缺失关键字段、出现审批拒绝/异常中断或需核查详情时再补调。
2. **务实独立审查与轻量落盘**：先核对执行端的结构化交付摘要与客观故障证据（`delivery.handoff` 中的 `summary`、`problems`、`needsHostDecision`，以及引擎自动采集的 `execution.observedFailures`、`execution.verification`；若无结构化交接单或标记 `stale: true`，读 `execution.text`；兼容旧版 `completed/checks`），按模式核查封存差量或共享工作树。`execution.verification` 的 `snapshot` 等于当前 `diff.candidate.digest` 且覆盖指定检查时，直接用凭证核对状态、失败数和异常跳过。仅共享模式缺少有效凭证时，在核实归属的执行工作区补跑一次范围明确的验收检查。通过必须满足 0 失败且**无异常跳过用例**；仅在出现失败或异常跳过时定向查看日志。**若执行端遵守红线停手并汇报了范围外缺口、`scopeEvaluation` 越界、未结 `decisions` 待办、`problems` 或 `needsHostDecision` 阻断总目标/端到端测试，主智能体必须先通过 `delegate_decision` 显式裁决**（存在未结待办、`unknown` 回执或越界阻断时服务端会统一拒绝签收与并入）：确认属总目标真实依赖时，在返工（`continueFromTaskId`）或下一子包中明确扩圈授权并给出修复方向与边界；确属无关基线问题才显式标为非阻塞（保留理由，不可据此跳过强制验证或追认越界写入）。
   - **务实验收标准**：严格沿用**派工前锁定的可执行验收清单**、目标测试套件及规范明文契约；**仅当**有具体证据指向某条已约定的验收条件（检查失败/缺失或异常跳过、明确需求/契约违背、越界修改或遗留临时垃圾文件——若普通共享任务已停止且仅剩本任务新建的临时文件清理，按下方“临时文件与复审边界”可逆移出并复验，勿重开任务）时，才判为 `changes-requested`。**指定检查全绿且证据对应当前候选时，停止编写临时脚本或探针去探索清单外的新状态组合**（清单内缺证检查仍可补跑，已有失败仍可做最小复现），严禁自行构造规范未要求的超纲对抗性 Fuzz 探针打回已通过测试的交付。**锁定返工范围**：首轮审查一次性合并列出全部已证实阻塞项；复审仅按原清单与约定回归收口（原条件仍失败则保持未验收，清单外新组合、代码风格偏好、与预设写法不同但结果正确或假设性极端场景，一律记为非阻塞备注直接 `accepted`，不开启第 2 轮新增项返工）。**条款外重大风险按角色区分处理**：小模型预审（如 Flash）若发现条款外且证据确凿的崩溃、丢数据、安全漏洞或越界修改，统一判 `needs-host` 交主控裁决；主控自己复审时，此类条款外例外**仅限从现有 diff 或既有测试输出中直接证实的重大缺陷**，严禁在约定清单全绿后再新写临时脚本去构造新组合。
   - **临时文件与复审边界**：普通共享任务已停止且只剩清理时，宿主可按精确路径可逆移出已证实由本任务新建、基线不存在的未跟踪普通文件。核实解析后的路径仍在授权仓库内，保留其他改动。先核对增量，用插件 `control reverify <taskId>` 从标准输入传原验收 `verificationPlan`、省略 `candidate`，通过后使用返回的摘要签收。复验阻断时保留可逆备份并报告，托管任务沿用其冻结候选流程。首审记录不变量与已约定的上限，复审验证同一契约。生产和消费的上限仍不一致时继续核对原契约，超过已约定上限的新样例记为后续发现。
   - **轻量落盘（默认传 `receiptOnly: true`）**：**必须**调用 `delegate_review({ taskId, decision: "accepted" | "changes-requested", note, completionSummary?, candidate?, receiptOnly: true })` 写回审查结论（`completionSummary` 为可选字符串，不填时直接省略该字段、切勿传 `null`；传 `receiptOnly: true` 仅返回精简持久化回执，避免全量任务快照触发大文件落盘重读；完整参数签名已在此给出可直接调用，仅在需核对 schema 细则或调用报错时再读 `delegate_review.json`），确认返回 `reviewPersistence.state === "saved"` 且 `reviewPersistence.durable === true`（若为 `saving` / `timed-out` 须如实报告落盘未确认；若为 `failed` 可重试）；绝不跳过审查直接宣告完成。
   - **通过快车道 vs 返工阻断处理**：
     - **若当前包通过（`accepted`）**：共享模式下改动已直接留在共享工作区（不自动 `git commit`）；若为隔离工作区模式，签收时会自动三方合并写回源仓工作树（同样不自动 `git commit`），并在回执返回 `promotion`。两种模式均须确认 `reviewPersistence.state === "saved"` 且 `reviewPersistence.durable === true`，隔离模式另须确认 `promotion.applied === true` 后再提交下游或直接结案汇报；有下游包时取得新 `taskId` 后挂后台等待。
     - **隔离写回与越界拒签处理（`JOB_PROMOTION_*` / `JOB_BOUNDARY_VIOLATION`）**：遇 `JOB_PROMOTION_CONFLICT`，仅 `resumable: true` 且固定 `conflictO` 时按 `conflictingPaths` 用 `continueFromTaskId` 续接，其他落盘冲突交用户处理后重试签收；遇 `JOB_PROMOTION_RETRY` 稍后重试签收；遇 `JOB_PROMOTION_SENSITIVE` 驳回或人工确认；遇 `JOB_PROMOTION_UNSUPPORTED`（子模块/符号链接/LFS）告知用户手动处理或对该项目改用 `shared`；遇 `JOB_PROMOTION_BASE_LOST` 重新派工；遇 `JOB_PROMOTION_REVERIFY_FAILED` 续接修复；遇 `JOB_PROMOTION_FAILED`（含 `needs-attention` / `rollbackIncomplete` 与 `preservedUserPaths`）保留现场并按列出路径交人工检查；遇 `JOB_BOUNDARY_VIOLATION`（Worker 越界触碰源仓/Store）默认驳回，仅在人工确认安全后带 `acknowledgeBoundaryViolation: true` 签收。
     - **若当前包需返工（`changes-requested`）**：**立即冻结所有依赖该包的后续子包**（绝不推进尚未通过验收的下游任务）；基于单次验收测试输出与核心改动文件快速汇总失败用例名、报错栈要点、违约点与契约预期，在同回合发出 `delegate_review(..., decision: "changes-requested", note, receiptOnly: true)` 并以 **`continueFromTaskId: taskId` + 原授权 `workspacePath`（及同一 `planNodeId`）** 发起合并返工的 `delegate_submit`（若走纯 MCP 子智能体兜底，仅同阶段短返工可 `send_message` 复用，长等待后新建干净子智能体）；**严禁主智能体在自身高上下文会话中连续运行 `python -c` / `node -e` 交互探针替 Worker 单步调试内部逻辑**（把报错与预期交回 DSH 自主定位修复，并明确要求已通过的接口与测试不得退化）；待当前包返工复验拿到 `accepted` 后才可解锁推进下游子包（若同一难点经 1–2 轮返工仍原地打转，再拆细或向用户汇报）。

The host reads the source, fixes scope, dependencies and acceptance criteria before dispatch,
then reviews evidence and decides whether to merge. DSH implements, runs checks and repairs
within that packet. Escalate scope, product, interface and architectural decisions to the host.
Never dispatch a second copy after a timeout. Resume the same taskId or runId.
For long isolated diffs use delegate_result with patchPage: 0, then nextPage with the same
patchDigest until nextPage is null. Missing or withheld evidence requires independent review.

预检返回 facts.gitFile 时先确认 facts.writeTarget。显式提交或启动 run 时将 facts.checkoutConfirmation 传入 checkoutConfirmation，关闭 autoPreflight。outcomeConfirmed=false 时先按原 ID 对账。
