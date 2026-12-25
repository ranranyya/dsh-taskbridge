<!-- dsh-taskbridge-version: 2.0.0 -->

# TaskBridge — Shared Mode (`shared`) On-Demand Rules

Read this companion file ONLY when `preflight.isolation === "shared"` with uncommitted changes, or on the first review of a `shared` task.

## 1. Pre-Dispatch & Dirty Checkout Confirmation
- **Single-writer exclusive lease (`exclusive per-workspace serialization`)**: only one active write task may run in the same authorized source checkout at a time. On `JOB_WORKSPACE_BUSY`, wait or report the blocker — never probe with repeated submits.
- **Dirty source (`PREFLIGHT_DIRTY_REPOSITORY`)**:
  1. Inspect `facts.changedPaths`, `facts.sensitivePaths`, and ownership of existing edits; instruct the worker to preserve unrelated user changes. Call `delegate_preflight` only if facts are missing.
  2. When boundaries are clear and within scope, pass `expectedIsolation: "shared"` and echo `facts.sharedChangeConfirmation` (with `autoPreflight: false`). Ask the user if edit ownership or sensitive risk is unclear.
  3. `sharedChangeConfirmation` is re-verified inside the source lock (covering both working-tree and staged index changes). On `JOB_SHARED_CHANGE_CONFIRMATION_STALE`, re-run `delegate_preflight` and re-confirm. Never substitute `checkoutConfirmation` (linked worktree target confirmation) for `sharedChangeConfirmation`, and never invent force flags.
- **Permissions**: shared mode uses DSH Auto Review (`reviewPolicy: "auto"`) by default, `reviewPolicy: "full"` only when the operator explicitly grants local per-project trust in `runtime-policy.json` (revocable anytime), or `reviewPolicy: "restricted"` (`workspace-write`) for legacy restricted projects.

## 2. Delivery Inspection & Verification (Shared Checkout)
- Fetch compact delivery facts once via `delegate_result({ taskId, view: "auto" })` (omits inline patch by default because edits live in `executionWorkspacePath === sourcePath`).
- Inspect the live checkout directly and check `diff.dirtyBaseline` / `diff.attribution`:
  - Never credit preexisting user edits (`diff.attribution.preexistingPaths`) as worker output.
  - When `diff.attribution.attributionAmbiguous === true` (preexisting edits overlap modified files), explicitly verify what changed and note the overlap in the review.
- **Verification**: check `verificationConclusion` and `execution.verification`. Only run missing required checks once in the verified `executionWorkspacePath` if evidence is missing; never bypass registered mandatory gates.
- **Scratch cleanup**: move or remove task-created scratch files only after confirming they are not preexisting user files, then run `dsh-taskbridge-control reverify <taskId>` if the verified candidate drifted.

## 3. Shared Acceptance, Rework & Cancellation
- **Accept (`delegate_review`)**: require `reviewPersistence.state === "saved"` and `reviewPersistence.durable === true`. Do NOT require `promotion` (edits are already in place in the source checkout without auto-committing).
- **Reject / Failed / Cancelled**: record concrete blockers and observable workspace changes. Never automatically `git reset`, `git checkout --`, stage, or commit user files. For `failed`/`cancelled` tasks, follow `recovery.recoveryAction` (never send `changes-requested` to a `failed` task).
