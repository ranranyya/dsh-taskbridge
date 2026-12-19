# L2.3 统一派工与事件状态机（Dispatch & Event State Machine）

- **职责**：统一规定 L3 `delegate_*` 工具的标准调用顺序、隔离预检、`taskScope` 文件边界、`agentTeams` 三态、`continueFromTaskId` 续接、回执核对、静默等待与事件响应（`wait-limit` / `heartbeat` / `question` / `attention` / `interrupted` / 离线 `delegate_decision` / 断线 3 次重试）及单写者禁令。
- **向上层（L1 适配壳）提供**：Codex 主会话直调、Antigravity 主控直调与 CLI 后台等待，以及无法使用终端时的等待子智能体。

<!-- @block: codex-dispatch -->
## DISPATCH CONTRACT
1. **PREFLIGHT (new task chains only)**. Call `delegate_status` first (once per dispatch chain); if the
   switch is off or a prerequisite is missing, report the reason and pause. Never open the switch
   yourself or fall back to another execution route.
   - For read-only workspace validation or checking multiple/uncertain directories, call
     `delegate_preflight` directly with the exact authorized source `workspacePath`. For a normal
     single-repo dispatch, you may pass `autoPreflight: true, wait: true` on `delegate_submit` to
     combine preflight, submit and wait in one call for a clean checkout (a dirty checkout or any
     block reason returns `submitted: false`; if it returns `submitted: true` with `waitError`, the task WAS already created — never
     call `delegate_submit` again, and resume with `delegate_wait` on `submitReceipt.taskId`). Reuse
     verified preflight facts for a same-chain `continueFromTaskId` continuation and never repeat
     `delegate_status` / `delegate_preflight` on the same source repo unless the source changed or
     the engine reports a mismatch.
   - `isolation: "isolated"` (2.0 default): supported clean AND dirty repositories return `ok: true` and
     auto-submit directly (`autoPreflight: true` passes without dirty-repo confirmation); TaskBridge
     runs in an isolated slot and three-way promotes accepted edits back to the source working tree
     on `delegate_review(accepted)` without touching `S/.git`.
   - `isolation: "shared"` (`PREFLIGHT_CLEAN_REPOSITORY`): submit directly without `overrides` —
     TaskBridge executes directly in the authorized shared workspace with exclusive per-workspace
     serialization.
   - Dirty repository (`PREFLIGHT_DIRTY_REPOSITORY`): (**`shared` mode only**) preflight
     returns `isolation: "shared"` and reports `changedFiles`, `changedPaths`, and `sensitivePaths` in
     `facts`. Inspect the reported paths; when in-place execution is safe and the worker must
     preserve unrelated user changes, submit directly without `autoPreflight` or `overrides`. Use
     `delegate_preflight` when the combined reply omits paths needed to make that decision. If risk or ownership is
     unclear, ask one focused question before submitting.
   - Both isolated and shared execution require an initialized Git repository root with at least one
     commit. Any `isolation: "block"` (`PREFLIGHT_NOT_A_REPOSITORY`,
     `PREFLIGHT_NOT_A_REPOSITORY_ROOT`, `PREFLIGHT_NO_COMMITS`): stop and report the reason code
     (and any reported repository root), and never take over coding locally.
2. **SUBMIT**. Set a short `title` (optional `goalDescription`), exact authorized `workspacePath`,
   and the P0 brief in `prompt`.
   - **Single packet vs `start-run`**: prefer one packet whenever it can deliver; use `start-run`
     only when multiple stages are truly needed and dependencies, scope, and checks are frozen up
     front (investigative or decision-dependent chains stay packet-by-packet; stage count alone is
     not a reason). Registered checks guard regressions, and Codex owns final `delegate_review`.
   - Omit `verificationPlan` by default on ordinary single packets; supply it (`argv`, relative
     `cwd`, `minPassed`/`maxSkipped`) only when a post-delivery machine gate or `start-run` stage
     requires it (ordinary plan trees stay independent).
   Never override the configured provider,
   model or reasoning effort, and never send `overrides.timeoutSeconds` unless the operator
   explicitly asked for a cap (normal runs have no default total execution timeout).
   - `agentTeams`: pass `true` or `false` ONLY when the user explicitly stated a choice for this
     dispatch; otherwise omit it (new tasks follow the TaskBridge default; continuations inherit
     the chain's choice, and if that task recorded no choice at all, the plugin writes nothing so
     the Session keeps the mode it already has). If DSH lacks agent-teams support, an explicit
     `true` OR an explicit `false` stops BEFORE the prompt; report the refusal without retrying a
     different value. An implicit off default reports `applied: false` (NOT "off"). Do not
     describe that run as "teams turned off". One outer task = one concurrency slot.
   - Task threads: every submission starts a NEW DSH task conversation in the selected workspace by
     default (shared runs serialize exclusively). Pass `continueFromTaskId` ONLY when this
     submission is a follow-up to that same task (use the latest prior task id with the original
     source `workspacePath`; the plugin reuses the parent session internally). Omit
     `continueFromTaskId` entirely for an unrelated task or a new downstream stage. If a
     continuation is refused, report it and do not retry as a new task. In Code Mode, keep
     `// @exec: {"yield_time_ms": 1200000}` (not 60000 ms) whenever a continuation or subtask
     submission waits (`wait: true` or `delegate_wait`). Continue with the original source and omit
     `autoPreflight` on continuation.

     ```js
     // @exec: {"yield_time_ms": 1200000}
     text(await tools.mcp__dsh_delegate__delegate_submit({
       workspacePath, title, prompt, continueFromTaskId, wait: true,
     }));
     ```
3. **RECEIPT CHECK**. From `delegate_submit` (or `submitReceipt` when `wait: true`) and the first
   actionable wait/result receipt, verify source path, `executionWorkspacePath`, isolation, DSH
   workspace/session identity, and `agentTeams` / `agentTeamsOrigin` / `team.applied` /
   `team.enabled`. Pause dependent dispatches and report any mismatch.
<!-- @endblock -->

<!-- @block: codex-wait-reasons -->
2. **FIVE DIFFERENT THINGS, never conflated**:
   - `wait-limit` — THIS call's own wait budget ran out (`actionable: false` and `terminal: false`):
     call `delegate_wait` on the same `taskId` immediately.
   - An OUTER limit — your client handed the call back on its own CLIENT-SIDE tool timeout. It
     does not prove the execution stopped. Continue the same exec cell / call `delegate_wait` on
     the same `taskId` using the longest yield your client accepts (e.g. 1200000 ms, not 1
     minute); never submit a duplicate, restart or cancel a task because a client timeout fired,
     never promise the plugin will wake you or achieve zero wake-ups across clients, and never
     claim the plugin will notify you in the background.
   - `attention` — the run progress check (`checkpoint: "progress"`): nothing new has been
     delivered back to the host for the operator-configured progress-check interval in DSH
     settings (adjustable or disableable; DSH also runs its configured local self-check once
     after execution starts). Internal model or tool activity, heartbeats and the local
     self-check do NOT reset the delivery clock, so an active long run can still trigger this
     check-in. It is NOT reported because the task has been running a long time or failed: read
     `progress` (`noDeliveryForMs`, `activity`, `selfCheckVerdict`) and KEEP WAITING on the SAME
     taskId unless you find a concrete error or a real drift from the goal.
   - A repeated-tool-failure reminder (`attention` with `checkpoint: "failure"`, `eventId`): same
     operation failed repeatedly. Decide deliberately (wait, cancel or follow up), then confirm
     via `delegate_wait({ taskId, ackFailureEventId })`. An ordinary single failing test inside
     the worker is the WORKER's job to diagnose and fix.
   - There is NO default total execution timeout (`JOB_TIMEOUT` only happens with an explicit cap).
3. **HANDLE EACH WAIT REASON**:
   - `heartbeat`: nothing to report — call `delegate_wait` on the same `taskId`.
   - `question`: routine tool authorization is handled natively by DSH Auto Review under `never`
     (never attempt to approve commands via questions). When a real task decision arrives (`clarification`, `plan_change`, `scope_change`,
     `user_choice`, or `blocked`), verify ownership, `decisionId`, `decisionRevision`, `liveDeadlineAt`
     and `questionAnswerable: true` (never answer omitted, truncated or redacted questions).
     - **In-scope clarification**: answer via `delegate_question_answer({ taskId, requestId,
       decisionId?, revision?, idempotencyKey?, answers, waitAfterAnswer: true })` (in Code Mode,
       keep `// @exec: {"yield_time_ms": 1200000}` on `waitAfterAnswer: true` and any `delegate_wait`
       resume, not 60000 ms). `grantsAccess` is always false. Read `answerReceipt`: if
       `applied: true` and `waitError` is also returned, the answer WAS applied — never resend it,
       resume with `delegate_wait`; if `applied: null` with `confirmation: "unknown"`, read the
       task with `delegate_result` or `delegate_decision({ action: "get", taskId })` before acting.
     - **Scope/plan change or termination**: do NOT widen scope through free-text answers. Stop
       the active round first via `delegate_decision({ action: "resolve", taskId, decisionId,
       revision, resolution: "stop_for_redispatch" | "terminate", note })`, confirm it stopped,
       obtain user consent if needed, then submit a follow-up task with updated scope/checks.
     - **Offline / expired / delivery decisions** (`decisionRequired: true`, `answerable: false`,
       or reconnect after disconnect): use `delegate_decision({ action: "list" | "get" | "resolve" })`
       to inspect and record the decision, link a follow-up task, or mark non-blocking (with a
       reason; never bypasses mandatory checks or ratifies out-of-scope edits).

     ```js
     // @exec: {"yield_time_ms": 1200000}
     text(await tools.mcp__dsh_delegate__delegate_question_answer({
       taskId, requestId, decisionId, revision, idempotencyKey,
       answers: [{ id, selected: [label] }], waitAfterAnswer: true,
     }));
     ```
     ```js
     text(await tools.mcp__dsh_delegate__delegate_decision({
       action: 'resolve', taskId, decisionId, revision,
       resolution: 'stop_for_redispatch', note,
     }));
     ```
   - `needs-verification` means a candidate is waiting for its registered checks. Check the environment blocker and the candidate digest.
     Once the native sandbox can run the registered checks again, retry via
     `dsh-taskbridge-control reverify <taskId>` with `{"candidate":"<digest>"}` on stdin.
     For persistent environment errors, ask the operator to confirm host verification in DSH Desktop.
     Keep the same task ID, candidate and checks. After a pass, resume the same task or run.
   - `JOB_VERIFICATION_COUNT_MISMATCH`: compare the observed counts and registered limits with the
     requested suite. Resolve the check plan before assigning code changes or advancing a dependent packet.
   - `ready`: execution finished — this is not acceptance. Call `delegate_result` ONCE
     (isolated: `compact: true, includeDiff: true`, shared: `compact: true, includeDiff: false`), then complete **REVIEW BOUNDARY** & **LOCAL VERIFICATION**.
   - `failed` / `cancelled`: call `delegate_result` ONCE and report. For a transient DSH outage
     or transport failure, make up to 3 sequential retries on the failing stage: for an unconfirmed
     submission, wait on a known taskId. If the original submission carried a requestId,
     replay that ID with the same execution arguments. Otherwise check read-only facts and pause if uncertain. Once a failed
     run is confirmed ended, resume via `continueFromTaskId` with the original source path if a
     resumable session exists; if all 3 retries fail, pause the packet and dependents and return
     checkpoint facts (goal, acceptance checks, attempt timestamps/errors, `taskId`,
     source/execution paths, isolation, DSH workspace/session ids, completed and remaining work)
     for Codex to save in the workspace before ending.
   - `interrupted`: the wait itself was cut off. It does NOT mean the execution stopped:
     - `terminal: false` with live `state` (`pending`/`running`): call `delegate_wait` on the
       same `taskId`; never resubmit, never implement locally, never cancel for this reason.
     - `terminal: true` with `state: "interrupted"`: task ended; call `delegate_result` once and
       do not keep calling `delegate_wait` on it.
     - Unknown/ambiguous state: do NOT assume it is still running and do NOT assume it stopped;
       FIRST check one fact with `delegate_result`. Do not re-wait indefinitely on a task you
       cannot classify.
<!-- @endblock -->

<!-- @block: codex-single-writer -->
## DO NOT IMPLEMENT LOCALLY WHILE A DELEGATED WORKER RUNS
Never commit, stash, branch, reset or edit locally while a delegated task is running, waiting or
awaiting review (single-writer guarantee). The ONLY exception is an explicit user-authorized
takeover — never a long silence, a permission refusal, a failed run or your own judgement. While
you are waiting, stay silent and do NOT narrate snapshots that have not changed (except for work
INDEPENDENT of the delegated task, an inspection the operator explicitly asked for, or a blocked
diagnosis).
<!-- @endblock -->

<!-- @block: antigravity -->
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
<!-- @endblock -->

<!-- @block: antigravity-reference -->
### 预检、派工特例与事件处置细则
- **共享模式脏仓确认**（仅 `isolation: "shared"` 出现 `PREFLIGHT_DIRTY_REPOSITORY`）：`autoPreflight: true` 返回 `submitted: false`；检查 `facts.changedPaths` / `facts.sensitivePaths`（必要时独立调 `delegate_preflight`），确认原地执行安全后省略 `autoPreflight` 与 `overrides` 直接提交并要求 Worker 保留无关改动；风险不明先问用户。
- **linked worktree / `.git` 文件检出与未确认回执**：预检返回 `facts.gitFile` 时先向用户确认 `facts.writeTarget`，显式提交或启动 run 时将 `facts.checkoutConfirmation` 传入 `checkoutConfirmation` 并关闭 `autoPreflight`。`outcomeConfirmed=false` 时先按原 ID 对账再决定下一步。
- **`agentTeams` 与 `verificationPlan`**：仅在用户明确指定开启或关闭团队时传 `agentTeams: true/false`；宿主不支持时显式传参会被直接拒绝，须原样回报切勿改值重试，默认关闭未生效时报 `applied: false`。仅在明确要求交付后机器门禁或 `start-run` 托管阶段时附 `verificationPlan`（准确 `argv`、仓库相对 `cwd`、`minPassed`/`maxSkipped`）。若兼容路径手动传 `wait: true` 返回 `submitted: true` 伴 `waitError`，切勿重复提交，直接用 `submitReceipt.taskId` 续等。
- **单包优先与 `start-run` 门槛**：单包能交付就走单包；仅在确实需要分阶段且依赖、范围与验收条件全部可提前冻结时才使用 `delegate_plan` 的 `start-run`（依赖前包调查或决策的链条逐包续接）。
- **`question`（任务决策与离线待办）**：普通工具权限由 DSH 原生 Auto Review（`never` 终态拒绝）处理，问答绝不授予权限。Worker 因真实任务决策（需求澄清、关键方案变更、范围变化、用户选择、受阻替代方案）暂停时，核对任务归属、`decisionId`、`decisionRevision`、`liveDeadlineAt` 与 `questionAnswerable: true`（残缺/脱敏问题严禁作答；缺用户授权先问用户）：
  - **原计划内澄清**：调 `delegate_question_answer({ taskId, requestId, decisionId?, revision?, idempotencyKey?, answers, waitAfterAnswer: false })`（纯 MCP 兜底可设 `waitAfterAnswer: true`），答完立即再挂后台 CLI wait；若 `answerReceipt.applied === true` 且附 `waitError`，切勿重发，直接继续等待；若 `confirmation === "unknown"` 先调 `delegate_result` 或 `delegate_decision({ action: "get", taskId })` 核实。
  - **扩圈、改方案或终止**：不得用实时回答放宽范围；先调 `delegate_decision({ action: "resolve", taskId, decisionId, revision, resolution: "stop_for_redispatch" | "terminate", note })` 停止旧轮并确认停止，再按新边界提交后续任务。
  - **离线/超时/交付待办**（`decisionRequired: true`、`answerable: false` 或重连后 `openDecisionCount > 0`）：用 `delegate_decision({ action: "list" | "get" | "resolve" })` 拉取并结案，绝不重放已过期实时调用。
- **`needs-verification` 与计数/策略阻断**：核对环境阻塞与候选摘要；原生沙箱可重跑后，调用插件托管控制脚本（Windows `%USERPROFILE%\.gemini\config\plugins\dsh-taskbridge\bin\control.cmd reverify <taskId>`，macOS/Linux `"$HOME/.gemini/config/plugins/dsh-taskbridge/bin/control.sh" reverify <taskId>`，设置了 `ANTIGRAVITY_CONFIG_DIR`/`GEMINI_CONFIG_DIR` 则替换前缀）经 stdin 传入 `{"candidate":"<digest>"}`。持续环境错误请操作者在 DSH Desktop 确认宿主复验，通过后对同一 `taskId`/`runId` 续等。遇 `JOB_VERIFICATION_COUNT_MISMATCH` / `AUTO_REVIEW_DRIFT` / `AUTO_REVIEW_FAILED` / `JOB_LOCAL_EXECUTION_BLOCKED` 核对回执，不降级重试，由主控决策。
- **`attention`**：`checkpoint: "failure"` 时决策后挂后台等待追加 `--ack-failure-event-id <eventId>`（或纯 MCP `delegate_wait({ taskId, ackFailureEventId })`）；`checkpoint: "progress"` 时查看 `progress` 确认无实质异常则继续等待（DSH 内部运行与本机自检不会重置该计时）。
- **瞬时断线与故障恢复**：失败阶段最多顺序重试 3 次；提交回执丢失时，已知 `taskId` 就续等，持有原 `requestId` 用同一 ID 与原参数重放，其余先查只读事实；3 次仍失败时，将检查点事实（目标与验收、各次报错、`taskId`、来源/执行路径、工作区模式、DSH 工作区与会话 ID、已完成与剩余工作）保存到工作区再暂停。
<!-- @endblock -->

<!-- @block: antigravity-subagent -->
## 执行步骤（遵循统一派工状态机）
1. **核对入参**：确认主智能体提供的授权 `workspacePath`、短标题 `title`、派工方向与边界 `prompt`，以及可选的 `verificationPlan`（仅在主控明确提供时透传）和其他可选派工参数。
2. **检查与预检（仅新任务链）**：
   - 未传 `continueFromTaskId` 时，先调用 `delegate_status` 确认开关已开启，再调用 `delegate_preflight({ workspacePath })`（或在 `delegate_submit` 中直接启用 `autoPreflight: true`；已先调 `delegate_preflight` 时提交省略 `autoPreflight`）。
   - 隔离与共享工作区模式均要求 `workspacePath` 是**已初始化且至少有 1 次 commit 的 Git 仓库根目录**。
   - `isolation: "isolated"`（默认隔离模式）下干净仓与脏仓均直接放行；`isolation: "shared"` 模式下 `PREFLIGHT_CLEAN_REPOSITORY` 直接提交（省略 `overrides`），而 `PREFLIGHT_DIRTY_REPOSITORY` 脏仓确认仅在 `shared` 模式出现（组合调用返回 `submitted: false`，主智能体检查 `changedPaths`/`sensitivePaths` 并确认安全后省略 `autoPreflight` 再提交）。
   - 若开关关闭、仓库被其他 `block` 原因（如 `PREFLIGHT_NOT_A_REPOSITORY`、`PREFLIGHT_NOT_A_REPOSITORY_ROOT`、`PREFLIGHT_NO_COMMITS`）拦截或风险不明确，立即回报原因码并停止，严禁擅自在本地改代码。
3. **提交、核对回执与静默等待**：
   - 调用 `delegate_submit` 获取 `taskId`（**切勿传 `wait: true`**，确保立刻拿到 `taskId` 与回执，避免撞上宿主 180 秒 MCP 超时丢 `taskId`；切勿覆盖插件配置的提供方、模型或思考强度；未明确要求时不传 `agentTeams` 与 `overrides.timeoutSeconds`；若显式传 `agentTeams: true/false` 且宿主不支持并被拒，直接回报拒派原因，切勿改传另一值重试）。
   - 从 `delegate_submit` 与首个可操作 `delegate_wait` / `delegate_result` 回执（切勿为此轮询运行中任务）核对来源仓库、实际执行目录（`executionWorkspacePath`）、隔离模式、DSH `workspaceId`/`sessionId` 归属（续接须确认沿用原会话），以及实际生效的 `agentTeams` / `agentTeamsOrigin` / `team.applied` / `team.enabled`；发现归属不符立即回报主智能体并暂停。
   - 循环调用 `delegate_wait({ taskId })`（省略 `waitSeconds`；Antigravity 插件 `mcp_config.json` 已内置 150 秒软超时返回 `wait-limit`，收到 `wait-limit` 或 `heartbeat` 时**零废话直接静默续调 `delegate_wait({ taskId })`，严禁输出阶段复述、进度播报或长段思考**，避免上下文膨胀）：
     - `wait-limit`、`heartbeat`、`interrupted`（`terminal: false` 且 `state` 为 `pending`/`running`）或宿主单次工具调用超时：对同一 `taskId` 零废话静默续调 `delegate_wait`（勿复述历史或做阶段播报）。若 `interrupted` 为 `terminal: true` 且 `state: "interrupted"`，任务记录已因重启中断不会恢复，转入第 4 步调一次 `delegate_result` 后停止等待；若 `interrupted` 状态不明（无明确 `state` 或相互矛盾），先调一次 `delegate_result({ taskId, compact: true, includeDiff: false })` 核实真实状态，切勿盲目假设运行中或已结束。
     - `question`：普通工具权限由 DSH 原生 Auto Review 处理。仅在给定方向与边界范围内调用 `delegate_question_answer({ taskId, requestId, decisionId?, revision?, idempotencyKey?, answers, waitAfterAnswer: true })`（若 `questionAnswerable: false` 则拒绝回答）；涉及范围/方案变更、用户偏好选择或离线待办（`decisionRequired: true`）时通过 `send_message` 请示主智能体，由主智能体裁决或调用 `delegate_decision` 处理。若 `answerReceipt.applied === true` 且出现 `waitError`，不要重发回答，直接继续 `delegate_wait`；若 `confirmation === "unknown"` 则先调 `delegate_result` 核实。
     - `needs-verification`：把当前 `taskId`、候选摘要和检查阻塞证据交给主智能体处理。确认复验后继续等待同一个 `taskId`。
     - `JOB_VERIFICATION_COUNT_MISMATCH`：把实际计数和登记门槛交给主智能体核对验收计划。
     - `attention`：`checkpoint: "failure"` 时通过 `delegate_wait({ taskId, ackFailureEventId })` 确认提醒，并视情况继续等待或回报主智能体；`checkpoint: "progress"`（按插件配置的「运行进度检查」间隔未收到新成果回传，DSH 内部仍在运行或本机自检不会重置该计时）时检查 `progress` 无实质异常则继续等待。
     - 瞬时 DSH 断线或传输故障：在失败阶段最多顺序重试 3 次；提交回执丢失时，已知 taskId 就续等；持有原 requestId 时用同一 ID 和原执行参数重放；其余情况先查只读事实，仍不明确就暂停；3 次仍失败时将完整检查点事实回报给主智能体保存到工作区并暂停。
<!-- @endblock -->

<!-- @block: host-contract -->
The host reads the source, fixes scope, dependencies and acceptance criteria before dispatch,
then reviews evidence and decides whether to merge. DSH implements, runs checks and repairs
within that packet. Escalate scope, product, interface and architectural decisions to the host.
Never dispatch a second copy after a timeout. Resume the same taskId or runId.
For isolated review call delegate_result with compact: true and includeDiff: true; if the diff is
still truncated, page with patchPage: 0 (reading totalPages and patchDigest), then nextPage until
nextPage is null. Missing or withheld evidence requires independent review.
<!-- @endblock -->
