---
name: dsh-taskbridge
description: Delegate explicitly assigned Git implementation or verification to DSH, then review the sealed result in Claude Code. Use only for explicit TaskBridge / DSH requests.
---
<!-- dsh-taskbridge-version: 1.9.8 -->
# Claude Code · TaskBridge

Treat /dsh-taskbridge as explicit delegation only for Git implementation or verification.
For planning, ordinary questions, review or status, answer directly. Never send secrets.
Use the registered dsh-delegate MCP tools (mcp__dsh-delegate__delegate_*).
If unavailable, report the integration error and stop. No nested agents.

Read companion rules on demand (never preload both):
- [shared.md](./shared.md): when `preflight.isolation === "shared"` with uncommitted changes, or on first review of a `shared` task.
- [isolated.md](./isolated.md): when planning same-repo parallel isolated packets, or on first review of an `isolated` task.

The host reads the source, fixes scope, dependencies and acceptance criteria before dispatch,
then reviews evidence and decides whether to merge. DSH implements, runs checks and repairs
within that packet. Escalate scope, product, interface and architectural decisions to the host.
Never dispatch a second copy after a timeout. Resume the same taskId.
For isolated review call delegate_result with compact: true and includeDiff: true; if the diff is
still truncated, page with patchPage: 0 (reading totalPages and patchDigest), then nextPage until
nextPage is null. Missing or withheld evidence requires independent review.

1. Read project instructions and inspect the Git root and branch. For a linked worktree,
   verify the intended authorized SOURCE and merge target. Never substitute the common Git
   directory or another checkout. Call `delegate_preflight` when unsure, planning parallel
   isolated packets, or handling dirty `shared` edits. Stop on `isolation: "block"`.
2. Call `delegate_submit` once with `workspacePath`, a concise `title` in the user's language
   (verb + object, without project prefix), `prompt`, `autoPreflight: true` (for ordinary single
   packets), a unique stable `requestId`, optional `expectedIsolation` when mode matters, and
   `verificationPlan` only when a post-delivery machine gate is required. Never edit global
   settings or invent force flags. For dirty `shared` repos (`PREFLIGHT_DIRTY_REPOSITORY`), read
   [shared.md](./shared.md) and echo `facts.sharedChangeConfirmation` with `autoPreflight: false`.
   Read the actual frozen `isolation` from the receipt.
3. Wait on a single `delegate_wait` chain. On `wait-limit` silently renew the same `taskId`.
   Do not poll `delegate_result`, logs, or start parallel waiters. If disconnected, restore the
   same `taskId`. Routine tool permissions follow the frozen `reviewPolicy` natively (isolated runs
   use full access by default; shared runs use DSH Auto Review unless explicitly project-trusted for
   full access by the operator); on `question` answer
   in-scope clarifications with `delegate_question_answer`; use `delegate_decision` for offline
   decisions (`get` requires `taskId`; `resolve` requires `taskId`, `decisionId`, `resolution`
   and `revision`). Copy all IDs verbatim. Cancel only on explicit instruction. Never launch a
   replacement while `nativeStopped === false` or `stopUnconfirmed === true`; follow
   `recovery.recoveryAction`.
4. At delivery, read the matching companion ([shared.md](./shared.md) or [isolated.md](./isolated.md))
   on first review and call `delegate_result({ taskId, view: "auto" })` once (older MCP fallback:
   `compact: true and includeDiff: true` for isolated, `compact: true and includeDiff: false` for shared).
   - For `shared`: inspect the live source checkout, verify `diff.attribution` so preexisting user
     edits are never credited to the worker, check `verificationConclusion`, and record
     `delegate_review` (`receiptOnly: true`; omit `candidate` unless passing the 64-hex
     `diff.candidate.digest` string after explicit reverify) requiring
     `reviewPersistence.state === "saved"` and `reviewPersistence.durable === true` (no `promotion`
     required).
   - For `isolated`: inspect the sealed Store diff (on `patchDeferred`/`patchTruncated`, omit
     `view` and sample core source/test files with `patchPaths` or paginate with `patchPage` +
     `patchDigest`; never inspect a reused slot), verify `verificationConclusion`, and record
     `delegate_review` (`receiptOnly: true`; omit `candidate` unless passing the 64-hex
     `diff.candidate.digest` string after explicit reverify) requiring
     `reviewPersistence.state === "saved"`, `reviewPersistence.durable === true`, AND
     `promotion.applied === true`.
   - Record concrete blockers with `changes-requested` (never on a `failed` task) and consolidate
     rework via `continueFromTaskId`. Resume only conflicts with `resumable: true`. Report task
     ID, verification conclusion/exceptions, changed paths, and limitations. Do not commit or push
     without explicit instruction.
5. For dependent work, review and settle each delivery before dispatching the next task.

## DO NOT IMPLEMENT LOCALLY WHILE A DELEGATED WORKER RUNS
Never commit, stash, branch, reset or edit locally while a delegated task is running, waiting or
awaiting review (single-writer guarantee). The ONLY exception is an explicit user-authorized
takeover — never a long silence, a permission refusal, a failed run or your own judgement. While
you are waiting, stay silent and do NOT narrate snapshots that have not changed (except for work
INDEPENDENT of the delegated task, an inspection the operator explicitly asked for, or a blocked
diagnosis).

When preflight reports `facts.gitFile`, confirm `facts.writeTarget` with the operator and pass `facts.checkoutConfirmation` as `checkoutConfirmation` with `autoPreflight: false` (separate from `sharedChangeConfirmation`). On `outcomeConfirmed=false` reconcile by ID before retrying.
