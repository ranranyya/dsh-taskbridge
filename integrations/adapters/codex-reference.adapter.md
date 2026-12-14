# DSH TaskBridge — Codex rule reference

Read the complete section for the current decision.

## Multi-stage planning

{{CORE:02-planning-philosophy:codex:reference}}

## Dispatch details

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

### Managed serial runs (explicit opt-in)

Ordinary single-packet dispatches keep `delegate_submit`, `delegate_wait({ taskId })`, independent
host verification, and `delegate_review` (omitting `verificationPlan` by default). Only when you
explicitly choose a machine-gated multi-stage chain whose dependencies, scope, and checks are all
frozen up front, authorize it once with `delegate_plan` action `start-run` and
`run: { runId, planId, workspacePath, stages, integrationChecks }` (no Flash or reviewer handshake;
keep `flash` omitted/`false` or `reviewPolicy: { final: "off" }`). Each stage has `nodeId`,
`prompt` and `verificationPlan`, with the final stage checks plus integration checks totaling at
most five. TaskBridge advances verified stages directly in the shared workspace. Wait via
`delegate_wait({ runId })` on the same direct chain, handle any permission/question/blocking event
by its `taskId`, then resume waiting on the same `runId`. Final `ready` is the one delivery for
independent host review via `delegate_result` and `delegate_review` on the final `taskId`.

{{CORE:03-dispatch-state-machine:host-contract}}
