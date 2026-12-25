<!-- dsh-taskbridge-version: 2.0.0 -->

# TaskBridge — Isolated Mode (`isolated`) On-Demand Rules

Read this companion file ONLY when planning same-repo parallel isolated packets, or on the first review of an `isolated` task.

## 1. Planning & Parallel Dispatch
- **Parallelism**: only dispatch multiple isolated packets in the same repository when interfaces and file scopes are disjoint, respecting `maxSlotsPerRepo` and total `maxParallelism`. Dependent packets must wait until upstream `promotion.applied === true`.
- **Expected mode guard**: when planning parallel isolated work, pass `expectedIsolation: "isolated"`; on `JOB_ISOLATION_MISMATCH`, reconcile settings rather than forcing or editing global config.
- **Dirty source**: supported preexisting changes are snapshotted into base commit `B` automatically — do NOT block isolated submission merely for normal uncommitted changes. Unsupported repo features (e.g. Git LFS, shallow/partial clone) refuse cleanly without falling back to `shared`.
- **Execution isolation & permissions**: isolated runs use full access by default (`reviewPolicy: "full"`, `danger-full-access + never`; source protected by isolated slot, boundary observer, and three-way merge review). The worker operates only inside its leased slot directory. Never inspect, edit, or run tests inside a reusable slot directory as a substitute for the sealed candidate.

## 2. Sealed Diff Review & Large Patch Sampling (P1-02)
- Call `delegate_result({ taskId, view: "auto" })` to read the compact summary and sealed Store diff (`base..T`, pinned to `diff.candidate.commit` / `diff.candidate.digest`).
- **Large / deferred / truncated patches**:
  - First check `diff.files`, `diff.truncatedFiles`, `diff.patchDeferred`, `diff.patchTruncated`, and `diff.patchWithheld`.
  - When `patchDeferred: true` or `patchTruncated: true`, **omit `view`** and fetch targeted core behavior, public interface,配套 tests, and suspicious out-of-scope files via `delegate_result({ taskId, patchPaths: [...] })` (check `pageFiles` on each page, `pageIndex` on page 0, and `nextPage` / `patchDigest` if a filtered subset still pages), or page sequentially via `patchPage: 0` then `patchPage: 1..N` with the exact 64-hex `patchDigest`.
  - Never accept on a zero-body summary alone, never mix pages across different `patchDigest`/candidates, never claim a file as reviewed unless it appeared in `pageFiles` of a page you actually read, and verify test assertions against the agreed spec rather than trusting self-written tests blindly.
  - Record checked paths, basis, and any uncovered scope/risk in the review note.
- **Verification & exceptions (P1-03)**: check `verificationConclusion` and verify `snapshot === diff.candidate.digest` covers the required checks. Mandatory registered gates (`verificationPlan`) cannot be waived by `mark_non_blocking`. Optional check exceptions must preserve raw failures/exit codes and explicitly state the exception instead of claiming all gates passed.

## 3. Isolated Acceptance, Promotion & Conflicts
- **Accept (`delegate_review`)**: require ALL THREE before reporting success or dispatching dependent stages:
  1. `reviewPersistence.state === "saved"`
  2. `reviewPersistence.durable === true`
  3. `promotion.applied === true` (three-way merge of `B..T` into current source `O` succeeded, preserving source index and concurrent user edits).
- **Post-promotion check (no redundant full rerun)**: when `verificationConclusion` already passed on the sealed candidate (`snapshot === diff.candidate.digest`) and promotion returned `applied === true`, `sourceChangedSinceSnapshot === false`, and empty `conflictingPaths`, only verify `git status` (and key preexisting drafts if dirty) in source — do NOT redundantly re-run slow full test suites; re-run in source only when source drifted, a conflict was merged, or verification evidence was incomplete.
- **Partial promotion recovery**: if `promotion.applied === true` already landed on disk but `reviewPersistence` failed/timed out, retry the SAME `delegate_review` decision to persist the record without applying the merge a second time.
- **Conflicts & errors (`JOB_PROMOTION_*`)**:
  - Only resume a merge conflict via `continueFromTaskId` when `resumable === true`.
  - On `needs-attention` or non-resumable promotion errors, preserve backups and user files and report the exact paths/error.
  - On `failed`/`cancelled` tasks or `stopUnconfirmed: true`, never send `changes-requested` and never launch a replacement for the same work packet before `nativeStopped === true`; follow `recovery.recoveryAction`.
