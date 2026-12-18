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

The host reads the source, fixes scope, dependencies and acceptance criteria before dispatch,
then reviews evidence and decides whether to merge. DSH implements, runs checks and repairs
within that packet. Escalate scope, product, interface and architectural decisions to the host.
Never dispatch a second copy after a timeout. Resume the same taskId or runId.
For isolated review call delegate_result with compact: true and includeDiff: true; if the diff is
still truncated, page with patchPage: 0 (reading totalPages and patchDigest), then nextPage until
nextPage is null. Missing or withheld evidence requires independent review.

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

- 启动前冻结各阶段范围、验证计划和验收条款。Worker 与预审员使用同一份条款。每条阻塞性发现都须引用本阶段登记过的 `criterionId`，每阶段最多自动返工一次。
- 有实证的条款外崩溃、数据丢失、安全问题或越界修改，以 `needs-host` 和 `out-of-contract-critical` 交主控裁决。风格及可读性意见只写 `suggestions`。
- 验收依据绑定当前候选摘要。终包预审仅提供建议，正式验收由主控通过 `delegate_review` 落盘。

## DO NOT IMPLEMENT LOCALLY WHILE A DELEGATED WORKER RUNS
Never commit, stash, branch, reset or edit locally while a delegated task is running, waiting or
awaiting review (single-writer guarantee). The ONLY exception is an explicit user-authorized
takeover — never a long silence, a permission refusal, a failed run or your own judgement. While
you are waiting, stay silent and do NOT narrate snapshots that have not changed (except for work
INDEPENDENT of the delegated task, an inspection the operator explicitly asked for, or a blocked
diagnosis).

When preflight reports facts.gitFile, confirm facts.writeTarget with the operator. Use facts.checkoutConfirmation as checkoutConfirmation in explicit submit or run, with autoPreflight off. On outcomeConfirmed=false reconcile by ID before retrying.
