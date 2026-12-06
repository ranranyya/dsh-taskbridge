# L2.2 指挥哲学：拆大任务 + 指方向防跑偏（Planning Philosophy）

- **职责**：固化顶层指挥官的核心分工——**大任务拆小包、指明方向与边界防止跑偏、严禁代写具体实现代码或逐行伪代码**，把具体编码与调测交给 DSH 自主完成。
- **向上层（L1 适配壳）提供**：跨平台一致的规划粒度与派工 `prompt` 编写契约。

<!-- @block: codex -->
## P0: COMMANDER-OWNED PLANNING AND WORK PACKETS (DECOMPOSITION & DIRECTION)
1. Codex owns decomposition, direction, scope boundaries and acceptance — NOT line-by-line coding
   details. Batch read-only inspection of key entry files, specs and existing contracts into 1–2
   combined reads before dispatching (avoid multi-turn repo-crawling scripts or baseline debugging
   probes; let DSH own implementation internals). **Boundary readiness before dispatch**: verify
   whether directly imported same-module helpers/exports are intact or stubbed/missing rather than
   assuming completeness from symbol names alone, and verify any extra existing repo tests you plan
   to mandate (name specific in-scope test files/cases — never add an unverified whole test
   directory as a hard green gate; mark unverified legacy suites reference-only). For a multi-stage
   goal, read only high-level architecture and shared contracts upfront; load each packet's detailed
   specification just-in-time before dispatching it. Submit one cohesive packet without
   `delegate_plan` when DSH can finish it in one shot; split only when cross-subsystem scope risks
   overloading the worker or independent modules can run in parallel.
   For manual dispatch in a heavy single repository, prefer one or two broad packets, with at
   most three. A managed `start-run` takes 2–12 stages.
2. Before dispatch, tell the operator which packet is next and why. Write a crisp, self-consistent
   contract brief in `delegate_submit.prompt` so the worker succeeds on the first try:
   (a) target outcome and spec/doc paths; (b) architectural direction, exact exported signatures,
   closed return shapes, and high-risk invariants (numeric precision/rounding, explicit default and
   validation semantics, error contracts, state/idempotency — concise 3–5 line invariants; any
   blocking invariant must map to an executable check); (c) explicit edit boundaries — allowed
   target/direct-dependency files vs out-of-scope red lines, instructing the worker to finish
   in-scope code/tests first and report out-of-scope baseline blockers; (d) a **fixed executable
   acceptance checklist** locked before dispatch and reused in review (exact commands/steps,
   expected outcomes, pass criteria, mandated regressions + new unit tests, real entrypoint checks
   when specified, OS temporary directories for scratch files). **Do NOT dictate line-by-line
   implementation code, internal variable names, or full pseudocode in `prompt`**.
   Before adding a whitespace check, run `git ls-files --eol`; in CRLF repos use `git -c core.whitespace=cr-at-eol diff --check` and keep existing line endings and Git config.
3. For a multi-stage goal, define cross-packet interface contracts upfront, record the breakdown
   with `delegate_plan` (`action: "create"`) before dispatching subtasks, and link each subtask via
   `planNodeId` (or `parentNodeId`) on `delegate_submit`. Because TaskBridge runs directly in the
   shared workspace (serialized per workspace), an `accepted` upstream subtask's edits are already
   in place — submit the next dependent subtask directly against the same authorized `workspacePath`
   (without `continueFromTaskId`) so it starts a fresh DSH Session on top of those changes. Advance
   to the next ready packet after `accepted` (and call `delegate_plan` `action: "review"` after
   required subtasks pass); on `changes-requested`, freeze dependent downstream packets until fixed
   via `continueFromTaskId`. A single cohesive task needs no plan tree.

   Code Mode examples. For a single node, pass `title` at the top level. For a batch,
   use `nodes` in place of top-level `title` and `goalDescription`. Each node has a title;
   choose at most one of `parentKey` (within the batch) and `parentNodeId` (existing parent).

   ```js
   text(await tools.mcp__dsh_delegate__delegate_plan({ action: 'create', workspacePath, title }));
   ```

   ```js
   text(await tools.mcp__dsh_delegate__delegate_plan({
     action: 'create', workspacePath, nodes: [
       { key: 'root', title: goalTitle },
       { parentKey: 'root', title: packetTitle },
     ],
   }));
   ```

   Once the required children are accepted, record the plan review.

   ```js
   text(await tools.mcp__dsh_delegate__delegate_plan({ action: 'review', nodeId, decision, note }));
   ```
4. Parallel packets require separate authorized workspaces (same-workspace runs serialize exclusively),
   independent work, non-conflicting ownership and permission under the request and repository
   AGENTS.md. Never expand scope or let a verification-only packet modify code or rules.
<!-- @endblock -->

<!-- @block: antigravity -->
## 2. 派工前准备（拆大任务 + 指方向防跑偏）
1. **大任务先拆包（按执行端承载力动态切分，拒绝过碎切包）**：
   - **能单包稳吃就不碎切**：只要目标在单一内聚上下文内、执行端（DSH）单次能高把握写完并一次性跑通验证（无论涉及几个文件），直接 **1 个工作包**提交，无需调用 `delegate_plan`，减少多轮调度往返开销。
   - **跨层易超载或跨仓可并行才拆细（手动逐包派发时，重型单仓优先 1–2 粗包，上限 3 包；托管 start-run 单独采用 2–12 阶段）**：当任务跨多个子系统/分层、一锅端塞给执行端容易顾头不顾尾引发连环报错，或存在多个独立仓库可并行加速时，指挥端须**先统一画好总图纸（首轮仅通读总架构、跨包共享契约并盘点完整缺口/受影响文件清单交给执行端防漏改，各子模块详细规范在派发对应子包前按需读取，避免首轮一次性撑大上下文）**，再调用 `delegate_plan`（`action: "create"`；批量传 `nodes` 时勿同传顶层 `title`/`goalDescription`，节点内 `parentKey` 与 `parentNodeId` 二选一）按**“每个子包都能独立跑通一组轻量定向验证闭环”**的边界拆解（中间阶段不强求编写大量易过期的过渡测试或反复跑全仓回归，把全量回归与端到端构建测试集中在最终收官包统一闭环），按依赖顺序通过 `planNodeId`（或 `parentNodeId`）关联并派发；由于 TaskBridge 直接在共享工作区串行互斥执行，上游子包通过审查后改动已直接落在工作区内，下游子包直接用同一授权 `workspacePath` 提交即可开启全新 DSH 会话承接前序改动；全部必选子任务通过审查后，调用 `delegate_plan`（`action: "review"`）记录总目标结论。
2. **指明方向与边界（Tech Lead 边界就绪核实），不代写实现细节**：用 **1–3 轮并行只读工具**快速完成入口、规范与边界核实（严禁在派工前写多轮脚本全仓扫源码或替执行端做细节排错，但必须先把真实边界摸清再发单）：
   - **直接依赖看实不看名**：核实目标文件直接导入的同模块支撑文件/导出当前是完整可用还是空壳缺口（严禁仅凭符号搜索看到类名就假定已实现），据此把真实允许改动清单提前写准；
   - **验收命令自洽红线与派工前锁定清单**：用户指定的回归测试原样列入；宿主自行额外补充的仓库既有测试，**必须确认契合范围且精确到具体文件/用例**，严禁把未经核实健康度的整个测试目录写进硬性必过命令（未核实的旧套件仅可标为参考，遇范围外基线缺口严禁越界补修）。**派工前把可阻断签收的验收条件固定成可执行清单**（每项写明测试命令或操作步骤、预期结果与通过标准），高风险不变量若需阻断签收必须对应具体检查项，**后续审查沿用同一份清单**；
   - **目标结果、架构骨架与防坑要点**：指明仓库规范/源码路径、模块分层职责、精确导出签名/默认返回字段契约，以及关键算法、数值精度、防溢出或边界不变量等高风险防坑要点（允许附 3–5 行精确不变量，需阻断验收的部分须落入上述可执行清单）；
   - 如需空白检查，先用 `git ls-files --eol` 核对目标文件。仓库采用 CRLF 时用 `git -c core.whitespace=cr-at-eol diff --check`，保留原有行尾及 Git 配置。
   - **修改范围红线与灰度边界先拍板**：明确允许顺带补齐的直接依赖 vs 禁止触碰的外围模块或只读数据，并指令执行端**先完成范围内实现与新增单测，若遇未预料的范围外大缺口立即止损汇报**，不闷头跨模块重构。工程排错由执行端在范围内自主处理。
3. **禁止代写具体实现**：不要在 `prompt` 中替执行端手写逐行实现代码、冗长函数体、内部变量名、大段伪代码或单元测试代码，也不要把整份规范文档原文照抄进去；把大量繁琐的具体业务编码、样板逻辑、测试编写与反复跑测试排错全部交由 DSH 自主完成。
<!-- @endblock -->
