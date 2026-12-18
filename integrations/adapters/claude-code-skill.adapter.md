---
name: dsh-taskbridge
description: Delegate explicitly assigned Git implementation or verification to DSH, then review the sealed result in Claude Code. Use only for explicit TaskBridge / DSH requests.
---
<!-- dsh-taskbridge-version: {{PACKAGE_VERSION}} -->
# Claude Code · TaskBridge

Treat /dsh-taskbridge as explicit delegation only for Git implementation or verification.
For planning, ordinary questions, review or status, answer directly. Never send secrets.
Use the registered dsh-delegate MCP tools (mcp__dsh-delegate__delegate_*).
If unavailable, report the integration error and stop. No nested agents.

{{CORE:03-dispatch-state-machine:host-contract}}

1. Read project instructions and inspect the Git root and branch. For a linked worktree,
   verify the intended authorized SOURCE and merge target. Never substitute the common Git
   directory or another checkout. Call delegate_preflight when unsure. Stop on refusal.
2. Call delegate_submit once with workspacePath, prompt, a unique stable requestId (and
   verificationPlan only when a post-delivery machine gate is required). Prefer isolated. Use shared only on explicit authorization.
   Read the actual placement. Shared writes directly to SOURCE under an exclusive lease.
3. Wait on a single delegate_wait chain. On wait-limit silently renew the same ID.
   A background call is still active. Do not poll result, logs or start parallel waiters.
   If disconnected, restore the same ID. Routine tool risk is handled natively by DSH Auto Review;
   on `question` answer in-scope clarifications with `delegate_question_answer`, and use
   `delegate_decision` for offline decisions or stopping a round before expanding scope. Escalate
   when authority is missing. Cancel only on explicit instruction.
4. At delivery call delegate_result with compact: true and includeDiff: true. Inspect the report,
   checks and sealed Store diff (on patchDeferred/patchTruncated, prefer targeted patchPaths for core
   source files when tests passed, or patchPage: 0 then nextPage with patchDigest). Never read a reused slot.
   Record concrete blockers with delegate_review changes-requested, consolidate rework via
   continueFromTaskId. Use delegate_review accepted only after independent review.
   For isolated, require promotion.applied === true. For both modes require
   reviewPersistence.state === "saved" and reviewPersistence.durable === true.
   Preserve concurrent user edits. Resume only resumable conflicts. Report task ID, checks,
   changed paths and limitations. Do not commit or push without explicit instruction.
5. Use delegate_plan start-run for serial dependent stages, observe by runId and stop at
   host gates. Do not invent a reviewer lease or let a worker perform final acceptance.

{{CORE:05-managed-run-prereview:rules}}

{{CORE:03-dispatch-state-machine:codex-single-writer}}

When preflight reports facts.gitFile, confirm facts.writeTarget with the operator. Use facts.checkoutConfirmation as checkoutConfirmation in explicit submit or run, with autoPreflight off. On outcomeConfirmed=false reconcile by ID before retrying.
