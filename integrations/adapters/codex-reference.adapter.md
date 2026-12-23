# DSH TaskBridge — Codex rule reference

Read the complete section for the current decision.

## Multi-stage planning

{{CORE:02-planning-philosophy:codex-reference}}

## Dispatch details

- Switch & routing invariants: Never open the switch yourself or fall back to another execution route. On any `block` outcome, stop and report the reason code. Never override the configured provider, model or reasoning effort; never send `overrides.timeoutSeconds` unless the operator explicitly asked for a cap. When `delegate_submit` returns `submitted: true` with `waitError`, resume via `delegate_wait` on `submitReceipt.taskId` without re-submitting.
- Continuation & review invariants: Pass `continueFromTaskId` ONLY when this submission is a follow-up to the same task, using the latest prior task id. Reuse verified preflight facts for a same-chain `continueFromTaskId` continuation, unless the source changed or the engine reports a mismatch. Omit `continueFromTaskId` entirely for an unrelated task; the plugin reuses the parent session on valid continuations, and on refusal do not retry as a new task. Consolidate verified blockers into ONE follow-up via `continueFromTaskId`. Do NOT invent adversarial out-of-spec fuzz probes. Codex remains responsible for delivery review, reports the actual provider/model/effort from the result, and never prints credentials or connection tokens.

{{CORE:03-dispatch-state-machine:codex-dispatch:reference}}

## Wait events

{{CORE:03-dispatch-state-machine:codex-wait-reasons:reference}}

{{CORE:04-pragmatic-review:codex-reference}}

## Control while a wait blocks the channel

- **WHEN THE HOST CANNOT SEND A SECOND CALL (single-call MCP block)**: only on an explicit
  operator request to inspect or stop that task while `delegate_wait` blocks the channel, run
  `dsh-taskbridge-control` (`dsh-delegate-control.js`) located NEXT TO this plugin's MCP script
  (`status <taskId>` or `cancel <taskId>`); never call an unrelated script. Neither can submit a
  task, change a setting or touch other tasks. Otherwise stay silent and keep waiting.

{{CORE:03-dispatch-state-machine:host-contract}}
