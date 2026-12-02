# DSH TaskBridge — Codex rule reference

Read the complete section for the current decision.

## Multi-stage planning

{{CORE:02-planning-philosophy:codex:reference}}

## Dispatch details

{{CORE:03-dispatch-state-machine:codex-dispatch:reference}}

## Wait events

{{CORE:03-dispatch-state-machine:codex-wait-reasons:reference}}

## Control while a wait blocks the channel

- **WHEN THE HOST CANNOT SEND A SECOND CALL (single-call MCP block)**: only on an explicit
  operator request to inspect or stop that task while `delegate_wait` blocks the channel, run
  `dsh-taskbridge-control` (`dsh-delegate-control.js`) located NEXT TO this plugin's MCP script
  (`status <taskId>` or `cancel <taskId>`); never call an unrelated script. Neither can submit a
  task, change a setting or touch other tasks. Otherwise stay silent and keep waiting.

### Managed serial runs

After recording a single-SOURCE plan, authorize the agreed dependency order once with
`delegate_plan` action `start-run` and `run: { runId, planId, workspacePath, stages, integrationChecks }`.
Each stage has `nodeId`, `prompt` and `verificationPlan`. Keep the total of the final stage checks
and integration checks within five. TaskBridge advances verified stages in the isolated worktree.
Wait via `delegate_wait({ runId })` on the same direct chain. Handle the task Id from a permission,
question or blocking event, then resume the same run wait. The final `ready` is the one delivery
for independent host review. Use the final taskId for `delegate_result` and `delegate_review`.
