# L2.2 指挥哲学：拆大任务 + 指方向防跑偏（Planning Philosophy）

- **职责**：固化顶层指挥官的核心分工——**大任务拆小包、指明方向与边界防止跑偏、严禁代写具体实现代码或逐行伪代码**，把具体编码与调测交给 DSH 自主完成。总计划、依赖关系与整体验收由宿主持有。
- **向上层（L1 适配壳）提供**：跨平台一致的规划粒度与派工 `prompt` 编写契约。

<!-- @block: codex -->
## P0: COMMANDER-OWNED PLANNING AND WORK PACKETS (DECOMPOSITION & DIRECTION)
1. Codex owns decomposition, direction, scope boundaries, overall plan tracking and final acceptance —
   NOT line-by-line coding details. Batch read-only inspection of key entry files, specs and existing
   contracts into 1–2 combined reads before dispatching (avoid multi-turn repo-crawling scripts).
   **Boundary readiness before dispatch**: verify directly imported same-module helpers/exports are
   intact rather than assuming completeness from symbol names, and verify extra existing repo tests
   you mandate (name specific files/cases — never add an unverified whole test directory as a hard
   green gate). Submit one cohesive packet when one shot suffices; for manual dispatch in a heavy
   single repository, prefer one or two broad packets, with at most three.
2. Tell the operator which packet is next and why. Write a crisp contract brief in `prompt`:
   (a) target outcome & spec paths; (b) architecture, exact exported signatures, return shapes,
   explicit default and validation semantics, and 3–5 line invariants mapped to checks; (c) edit
   boundaries (in-scope files vs out-of-scope red lines); (d) a **fixed executable acceptance
   checklist** locked before dispatch and reused in review (commands, pass criteria, OS temporary
   directories for scratch files). **Do NOT dictate line-by-line implementation code, internal
   variable names, or full pseudocode in `prompt`**. Before adding a whitespace check, run
   `git ls-files --eol`; in CRLF repos use `git -c core.whitespace=cr-at-eol diff --check` and
   keep existing line endings and Git config.
3. Parallel packets require disjoint scopes/workspaces (shared runs serialize exclusively) and
   permission under AGENTS.md. Never let a verification-only packet modify code or rules.
<!-- @endblock -->

<!-- @block: codex-reference -->
- For a multi-stage goal, Codex owns the overall goal, packet dependencies, task IDs and per-packet
  receipts in its own session notes (no plugin-side plan tree). Define cross-packet interface
  contracts upfront and load each packet's detailed specification just-in-time. Dispatch each packet
  independently with `delegate_submit`, wait silently, and review each packet with `delegate_review`.
  Once upstream acceptance is durable (`reviewPersistence.durable === true`, and `promotion.applied === true`
  for isolated), submit the next dependent packet directly against the same authorized `workspacePath`
  (without `continueFromTaskId`) so it starts a fresh DSH Session on top of those changes. On
  `changes-requested`, freeze dependent downstream packets until fixed via `continueFromTaskId`.
<!-- @endblock -->

<!-- @block: antigravity -->
## 2. 派工前准备（拆大任务 + 指方向防跑偏）
1. **大任务先拆包**：单一内聚上下文内直接 **1 个工作包**提交；仅跨子系统易超载或跨仓并行才由宿主自行拆包并跟踪总计划与依赖（手动逐包派发时，重型单仓优先 1–2 粗包，上限 3 包；细则见 [rules-reference.md](./rules-reference.md)）。
2. **Tech Lead 边界就绪核实**（1–3 轮并行只读）：
   - **直接依赖看实不看名**：核实直接导入的同模块支撑文件是否完整，写准允许改动范围；
   - **验收命令自洽红线**：用户指定测试原样列入，额外既有测试精确到文件/用例，禁将未核实的整个测试目录设为必过门禁；**派工前把可阻断签收的验收条件固定成可执行清单**并沿用至审查；
   - **架构骨架与防坑**：指明规范路径、导出签名与 3–5 行关键不变量；空白检查先 `git ls-files --eol`，CRLF 仓用 `git -c core.whitespace=cr-at-eol diff --check`。
3. **禁止代写具体实现**：严禁在 `prompt` 中手写逐行实现代码、冗长函数体或伪代码，编码与调测交由 DSH 自主完成。
<!-- @endblock -->

<!-- @block: antigravity-reference -->
### 多阶段拆包与逐包验收细则
- 跨层易超载或跨仓并行时，指挥端须**先统一画好总图纸（首轮仅通读总架构、跨包共享契约并盘点完整缺口/受影响文件清单防漏改，各子模块详细规范在派发对应子包前按需读取，避免首轮一次性撑大上下文）**。
- 总目标、工作包依赖、原 `taskId` 与逐包回执由宿主自行维护（不调用插件计划树）。按“每个子包能独立跑通轻量定向验证闭环”的边界拆解（全量回归与端到端构建集中在最终收官包统一闭环），每包独立使用 `delegate_submit` 派发、静默等待并逐包 `delegate_review` 验收。
- 上游签收已持久化且隔离任务已成功写回后，下游子包直接用同一授权 `workspacePath` 提交（不传 `continueFromTaskId`）以开启全新 DSH 会话承接前序改动；若某包需返工，冻结依赖下游并用 `continueFromTaskId` 续接修复。
<!-- @endblock -->
