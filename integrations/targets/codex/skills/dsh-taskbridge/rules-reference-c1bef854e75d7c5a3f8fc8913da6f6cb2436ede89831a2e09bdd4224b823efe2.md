# DSH TaskBridge — Codex rule reference

Read the complete section for the current decision.

## Multi-stage planning

- For a multi-stage goal, Codex owns the overall goal, packet dependencies, task IDs and per-packet
  receipts in its own session notes (no plugin-side plan tree). Define cross-packet interface
  contracts upfront and load each packet's detailed specification just-in-time. Dispatch each packet
  independently with `delegate_submit`, wait silently, and review each packet with `delegate_review`.
  Once upstream acceptance is durable (`reviewPersistence.durable === true`, and `promotion.applied === true`
  for isolated), submit the next dependent packet directly against the same authorized `workspacePath`
  (without `continueFromTaskId`) so it starts a fresh DSH Session on top of those changes. On
  `changes-requested`, freeze dependent downstream packets until fixed via `continueFromTaskId`.

## Dispatch details

- Switch & routing invariants: Never open the switch yourself or fall back to another execution route. On any `block` outcome, stop and report the reason code. Never override the configured provider, model or reasoning effort; never send `overrides.timeoutSeconds` unless the operator explicitly asked for a cap. When `delegate_submit` returns `submitted: true` with `waitError`, resume via `delegate_wait` on `submitReceipt.taskId` without re-submitting.
- Continuation & review invariants: Pass `continueFromTaskId` ONLY when this submission is a follow-up to the same task, using the latest prior task id. Reuse verified preflight facts for a same-chain `continueFromTaskId` continuation, unless the source changed or the engine reports a mismatch. Omit `continueFromTaskId` entirely for an unrelated task; the plugin reuses the parent session on valid continuations, and on refusal do not retry as a new task. Consolidate verified blockers into ONE follow-up via `continueFromTaskId`. Do NOT invent adversarial out-of-spec fuzz probes. Codex remains responsible for delivery review, reports the actual provider/model/effort from the result, and never prints credentials or connection tokens.

- Dirty repository (`PREFLIGHT_DIRTY_REPOSITORY`): (**`shared` mode only**) preflight
  returns `isolation: "shared"` with `changedPaths`, `sensitivePaths`, and
  `sharedChangeConfirmation` in `facts`. Read the `shared` companion file, verify safety, and
  submit with `autoPreflight: false`, `expectedIsolation: "shared"`, and
  `sharedChangeConfirmation` (or ask user if unclear).
- `agentTeams`: pass `true` or `false` ONLY when the user explicitly stated a choice for this
  dispatch; otherwise omit it (new tasks follow the TaskBridge default; continuations inherit
  the chain's choice, and if that task recorded no choice at all, the plugin writes nothing so
  the Session keeps the mode it already has). If DSH lacks agent-teams support, an explicit
  `true` OR an explicit `false` stops BEFORE the prompt; report the refusal without retrying a
  different value. An implicit off default reports `applied: false` (NOT "off"). Do not
  describe that run as "teams turned off". One outer task = one concurrency slot.
- Task threads: every submission starts a NEW DSH task conversation by default. Pass
  `continueFromTaskId` ONLY for a follow-up to that same task (latest prior taskId + original
  source `workspacePath`, omit `autoPreflight`). In Code Mode, keep
  `// @exec: {"yield_time_ms": 1200000}` (not 60000 ms) whenever a continuation or subtask
  submission waits.

  ```js
  // @exec: {"yield_time_ms": 1200000}
  text(await tools.mcp__dsh_delegate__delegate_submit({
    workspacePath, title, prompt, continueFromTaskId, wait: true,
  }));
  ```

## Wait events

1. **FIVE DIFFERENT THINGS, never conflated**:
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
2. **HANDLE EACH WAIT REASON**:
   - `question`: routine tool permissions follow the frozen `reviewPolicy` natively under `never`
     (isolated defaults to `full`; shared defaults to DSH Auto Review `auto` unless project-trusted for `full`;
     never attempt to approve commands via questions). When a real task decision arrives (`clarification`, `plan_change`, `scope_change`,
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

## Final cleanup and review boundaries

- For a settled ordinary shared task whose only remaining issue is scratch cleanup, the host may
  reversibly move exact regular files proven to be task-created, untracked and absent from the baseline.
  Confirm their resolved paths are inside the authorized checkout and keep unrelated changes intact.
  Before recording a review decision, use `dsh-taskbridge-control reverify <taskId>` with the original
  checks as `verificationPlan` on stdin and omit `candidate`. Confirm the expected cleanup delta and
  accept with the returned digest after a passing reverify. Report a blocked reverify and retain the
  reversible backup. Legacy managed-run records stay strictly read-only.
- Freeze the contract and its accepted limits in the first review. Recheck the original invariant after
  a fix, including any remaining mismatch between producer and consumer limits. Treat a larger case
  beyond an agreed limit as a follow-up observation unless it meets the existing critical-risk exception.
- **Isolated promotion & boundary refusals (`JOB_PROMOTION_*` / `JOB_BOUNDARY_VIOLATION`)**: on
  `delegate_review(accepted)` for an `isolated` delivery, TaskBridge promotes the sealed candidate
  to the source working tree via three-way merge. Handle refusals by code without editing locally:
  `JOB_PROMOTION_CONFLICT` → only with `resumable: true` and pinned `conflictO`, follow up via `continueFromTaskId`
  using `conflictingPaths`. Otherwise report a landing collision for manual resolution; `JOB_PROMOTION_RETRY` (source concurrently edited after
  1 auto-retry, zero writes) → retry review later; `JOB_PROMOTION_SENSITIVE` → reject or ask user;
  `JOB_PROMOTION_UNSUPPORTED` (submodule/symlink/LFS) → report for manual handling or `shared` mode;
  `JOB_PROMOTION_BASE_LOST` → re-dispatch; `JOB_PROMOTION_REVERIFY_FAILED` → follow up to fix;
  `JOB_PROMOTION_FAILED` (including `needs-attention` / `rollbackIncomplete` with `preservedUserPaths`)
  → preserve the listed paths for manual inspection; `JOB_BOUNDARY_VIOLATION` (worker touched
  source/store) → reject by default, or pass `acknowledgeBoundaryViolation: true` only after explicit
  human confirmation.

## Control while a wait blocks the channel

- **WHEN THE HOST CANNOT SEND A SECOND CALL (single-call MCP block)**: only on an explicit
  operator request to inspect or stop that task while `delegate_wait` blocks the channel, run
  `dsh-taskbridge-control` (`dsh-delegate-control.js`) located NEXT TO this plugin's MCP script
  (`status <taskId>` or `cancel <taskId>`); never call an unrelated script. Neither can submit a
  task, change a setting or touch other tasks. Otherwise stay silent and keep waiting.

The host reads the source, fixes scope, dependencies and acceptance criteria before dispatch,
then reviews evidence and decides whether to merge. DSH implements, runs checks and repairs
within that packet. Escalate scope, product, interface and architectural decisions to the host.
Never dispatch a second copy after a timeout. Resume the same taskId.
For isolated review call delegate_result with compact: true and includeDiff: true; if the diff is
still truncated, page with patchPage: 0 (reading totalPages and patchDigest), then nextPage until
nextPage is null. Missing or withheld evidence requires independent review.
