# DSH conversation placement and task threads

In 2.0, `workspacePath` identifies the source repository. A DSH Session runs in a leased slot for `isolated` tasks and in the source checkout for `shared` tasks.

Which DSH **Workspace** a delegated run appears in, and which conversation it
drives. Implementation: `src/runtime/session-placement.js`, wired in
`src/index.js`, called by `src/runtime/agent-runner.js` and
`src/jobs/engine.js`.

The [workspace contract](./workspace-contract.md) defines where edits occur. This guide covers the DSH Workspace group and the task thread a Session continues.

## The rule, in one paragraph

**A new submission is a new conversation. A follow-up continues exactly one named
task thread.** There is no directory-level `new`/`reuse` setting and no
directory-keyed identity map. `delegate_submit` accepts the optional field
`continueFromTaskId`; omitting it always creates a fresh DSH Session in the
Workspace for the run's execution path, and supplying it continues the DSH
Workspace and Session that *that* task drove. Supplying it is the only way any
conversation is ever continued.

## Workspace display names

`delegate_submit.title` is an optional, short description of the actual work in
the operator's language (recommended ~8–18 Chinese characters, verb + object,
without project prefixes). The engine derives a title from the prompt's goal when
a caller omits it (`src/jobs/title.js`).

- **Isolated mode (`isolated`)**: After execution identity, slot path, non-legacy-parent
  checks, Session creation, and Agent `cwd` verification all succeed (and before the
  first prompt is sent), TaskBridge names the Workspace `[TB] <short-summary> · <repoName>`,
  where `<repoName>` is the authorized source repository basename with original casing
  (never `slot-N`). Duplicate prefixes, repeated project names, paths, secrets, and
  technical IDs are stripped; fallback is `[TB] 委派任务 · <repoName>`. Only when DSH
  explicitly returns `workspace/name-conflict` does TaskBridge try readable suffixes
  `（重名 2）`..`（重名 5）` — never slot numbers, task IDs, or hashes.
- **Safe reuse & protection**: Reusing an isolated slot for a new independent task updates
  the Workspace title only when `SessionStore` holds a matching creation credential
  (`workspaceCredentials`), disk metadata confirms the managed slot, the live snapshot
  title still equals `expectedTitle`, and every session in the Workspace belongs to
  TaskBridge. Manual renames (even keeping `[TB]`), mixed ordinary sessions, missing
  credentials, or unconfirmed initial renames pause automatic renaming and credential-gated
  cleanup. Continuations (`continueFromTaskId`) keep the original Workspace title and
  session. Late callbacks and terminal saves never overwrite a newer `expectedTitle`.
- **Shared mode (`shared`)**: Keeps the native DSH Workspace name untouched on both
  creation and reuse; never calls `workspaceController.rename`.
- **Retired parent directory registration**: Legacy `workspace-parents/` receipts are
  checked read-only and refused as execution workspaces or cleanup targets; TaskBridge
  never writes `workspace-parents/` or registers ancestor directories.

## The two questions, and the two services that answer them

| Question | Native service | Dependency key |
| --- | --- | --- |
| Which Workspace group? | `ctx.workspaceController` | `deps.workspaces` |
| Which Session, and its Agent? | `ctx.sessionController` | `deps.sessionController` |

`ctx.sessions` is the native **persistence** service (`flush`). It cannot create
or resolve a Session, so `deps.sessions` is never used for placement. Reading it
there was a real defect: it reported a fully composed harness as having no
session controller, and every worker run failed with
`SESSION_CONTROLLER_UNAVAILABLE`. The wiring is asserted directly in
`tests/session-placement.test.js` ("placement reads the session CONTROLLER,
never the native sessions service").

## Verified native signatures

Read from the installed runtime declarations, not guessed:

- `WorkspaceController.create(request: { path }): Promise<{ workspace:
  WorkspaceView, created: boolean }>` — create-or-reuse over an existing
  directory; `WorkspaceView` carries `workspaceId` and the canonical `path`.
- `SessionController.create(request: { workspaceId?, cwd?, sessionId?,
  agentPreset? }): Promise<{ sessionId, agentPreset? }>`.
- `SessionController.resolveAgent(sessionId): Promise<{ agent } | { error }>`,
  where the error is a `RemoteError` of `session/not-found`,
  `session/agent-busy`, `session/writer-held` or `gateway/internal`.
- `Agent` carries `id`, `session`, a live `ctx: Context` (`ctx.on(...)`), plus
  `followup`, `cancel`, `whenIdle`.

## Flow

1. **Capability checks first.** A missing controller is a stated refusal
   (`SESSION_WORKSPACES_UNAVAILABLE` / `SESSION_CONTROLLER_UNAVAILABLE`), never a
   fallback to an ungrouped session.
2. **Workspace.** `workspaceController.create({ path })` uses the resolved
   source checkout. Later tasks in the same checkout reuse the Workspace.
3. **Session.**
   - `continueFromTaskId` **omitted** — `sessionController.create({ workspaceId })`
     creates a fresh Session, then `resolveAgent` attaches its Agent. Nothing is
     read from the identity map, so a directory with a long history still gets a
     new conversation.
   - `continueFromTaskId` **supplied** — that task's recorded identity is loaded
     and every fact a continuation depends on is re-checked (below), including the
     connection that submitted it (from the live record, or from the durable job
     history after a restart), then `resolveAgent` returns the live Agent of the
     *same* Session, so the next turn lands in the same native session log. A
     parent whose ownership cannot be proven is refused before this step.
4. **Drive.** Both paths return a resolved `agent`, and the runner drives it.
   `agents.create` is not used for a placed run: the Session already exists, so
   creating an Agent that way would create a *second* Session beside the placed
   one. The runner installs this run's provider/model/effort on the resolved
   Agent's own context, so a per-task selection still governs a continued
   conversation.
5. **Cancellation before placement.** An already-aborted signal returns
   `cancelled` before any Workspace or Session is created, so a run that never
   starts cannot leave an orphan group or an empty conversation.

## Validating a continuation (fail-closed)

Every check below refuses. None of them falls back to creating a new Session,
because that would report a continued conversation the operator is not in.

Two vocabularies, in this order:

- **Ownership.** While it cannot be proven that this caller submitted the parent,
  every answer is the same `JOB_TASK_NOT_FOUND`, with no cause and no thread hint:
  an unknown id, a pruned or truncated record, a record with no owner, a caller
  with no verified identity, no durable history at all, and another connection's
  task are deliberately indistinguishable, so the answer cannot enumerate tasks.
- **Joinability.** Only a caller that has proven the same owner ever learns *why*
  a chain cannot be joined: `JOB_CONTINUATION_REFUSED` at the job boundary, with
  the specific `SESSION_*` code in `error.details.session`.

## Who owns a task thread (survives a restart)

The execution plane assigns the fixed `local-mcp` identity. A continuation
requires its parent's recorded `connectionId` to match that identity exactly.

Two authorities answer this, depending on where the parent came from:

| Parent | Authority for ownership | Authority for outcome |
| --- | --- | --- |
| Admitted by this process | the live task record's `connectionId`, verified when it was admitted | the live record's state, plus its recorded conversation |
| Recovered from `sessions.json` after a restart | the durable job history (`history.json`) `connectionId` | the durable record's `state` and its `execution.conversation` block |

`sessions.json` is deliberately **not** an authority for either. It records
where a thread lives — task id, paths, Workspace/Session ids and isolation — and
nothing about who asked for the work or how the run ended. That is
why resuming from it alone was a defect: after a restart the in-memory check
disappeared and the map would have answered "yes" to any caller that knew the
task id. The durable job history is the second authority; the two are checked in
sequence, and both must agree with the caller.

Both checks run **before** placement, and admission runs them **before settings
are read and before a concurrency slot is claimed**, so a refusal never resolves
or drives a native Session: the conversation of a task that is not yours is never
touched. The engine's authority is `JobEngine.assertContinuation`, which decides
ownership and joinability in one pass; `JobEngine.assertAdmissible` is the same
rule applied synchronously to a live record, and placement calls it as a re-check
of a chain admission already proved — including the exact execution directory, so
placement never resumes a thread whose Workspace id merely looks familiar.

## TaskBridge in the DSH Workspace Tree

DSH shows delegated sessions in the source Workspace's native session list.
TaskBridge marks the linked session and provides task records in its settings.

## The admission gate, in order

A `continueFromTaskId` submission is decided by one pass in `admit()`, before
step 3 (settings) and before step 4 (effective config and the concurrency slot):

1. **Ownership first, with one refusal.** The caller must present a verified
   connection id, and it must equal the parent's owner exactly. A live parent
   record states its own `connectionId`; a parent this process no longer holds is
   proven by the **durable job history** row's `connectionId`. No verified caller,
   no history store, an unreadable or malformed history document, no record for
   the id, a truncated record and a record with no owner all answer the same
   `JOB_TASK_NOT_FOUND`.
2. **Verify the parent.** The live task or durable history must establish the source, execution directory, isolation, owner and conversation. Managed conflict rework also checks the saved review decision and original verification plan.
3. **The identity map** (`sessions.json`) is read exactly once and judged together
   with that snapshot. Its Workspace id, execution dir, source repository and
   isolation must agree with the snapshot; a missing row or an empty Session id is
   refused.
4. **Preserve the mode.** An isolated parent resumes in isolation under its permission ceiling. A shared parent requires `shared`. After a mode switch, explicitly restore shared mode or submit a fresh isolated task. A legacy worktree parent remains unavailable.

| Check | Refusal |
| --- | --- |
| Parent task id is unknown, pruned, or was never recorded here | `JOB_TASK_NOT_FOUND` |
| Parent was submitted by another connection — in this process or, after a restart, according to the durable history | `JOB_TASK_NOT_FOUND` |
| Ownership cannot be proven at all (no verified caller identity, no durable history, no history record, a truncated record, a record that states no owner) | `JOB_TASK_NOT_FOUND` |
| Parent has not ended: `pending`/`running` (still running), `interrupted` (live when a previous process stopped), or a state this build does not know | `JOB_CONTINUATION_REFUSED` + `SESSION_CONTINUATION_STATE` |
| Parent ended without a placement that reached a Session (`kind` not `new`/`continuation`, or an empty Workspace id or Workspace path) — including an admission refusal or policy failure | `JOB_CONTINUATION_REFUSED` + `SESSION_CONTINUATION_STATE` |
| Parent ran for another source repository, in the snapshot or in the identity map — including a masked or missing source path, which cannot prove which repository it names | `JOB_CONTINUATION_REFUSED` + `SESSION_CONTINUATION_WORKSPACE_MISMATCH` |
| Snapshot or identity execution path is missing, empty or masked; the snapshot names no recognized isolation | `JOB_CONTINUATION_REFUSED` + `SESSION_CONTINUATION_UNAVAILABLE` |
| Identity map has no row, no Session id, or a Workspace id / execution dir / isolation that contradicts the snapshot | `JOB_CONTINUATION_REFUSED` + `SESSION_CONTINUATION_UNKNOWN` (no row) / `SESSION_CONTINUATION_UNAVAILABLE` (row contradicts the snapshot) |
| Parent's execution directory or Workspace differs from this run's resolved placement | `JOB_CONTINUATION_REFUSED` + `SESSION_CONTINUATION_PATH_MISMATCH` / `SESSION_CONTINUATION_WORKSPACE_MISMATCH` |
| The build cannot resolve a Session at all | `JOB_CONTINUATION_REFUSED` + `SESSION_RESUME_UNAVAILABLE` |
| The Session no longer exists | `JOB_CONTINUATION_REFUSED` + `SESSION_RESUME_FAILED` with `cause: session/not-found` |
| The resolved Agent's own `cwd` header names another directory | `JOB_CONTINUATION_REFUSED` + `SESSION_RESUME_PATH_MISMATCH` |

The engine validates the parent before claiming a concurrency slot, so a live
parent yields `SESSION_CONTINUATION_STATE` even when every slot is busy.

**Fail closed, always.** Missing history, an unreadable or malformed history
document, a truncated record, a record with no owner, a pruned record, an
`interrupted` run (the job was live when a previous process stopped), a failed or
cancelled run that never drove a conversation, and a record naming another
repository are all refusals. None of them falls back to "the map says the thread
is there, so it must be yours".

**Path identity: the operator's spelling plus a canonical digest.** Each stored row
carries its paths in the operator's real spelling — that value can be handed back to the
runtime as a directory to open, so it is never a comparison key — and, beside each, a
`sha256:` digest of the canonical key. Two facts, and every fact a record states must
agree before it proves anything:

- two readable canonical paths are compared exactly. The canonical rule is the session
  layer's own (`sessionPathKey`): trailing separators stripped, case folded on Windows
  at every level, case kept on POSIX. Slash direction is *not* unified, exactly as that
  layer does not unify it, so this module never calls two directories equal that the
  harness treats as different;
- when redaction shortened one of them, its **digest** is compared instead — a digest is
  opaque to redaction, so it survives the same projection the path did not;
- a record that states both a path and a digest must have them name the SAME directory.
  A digest that contradicts the readable path beside it is refused **as a whole**:
  neither half is believed. (An earlier version let the readable path win that case,
  which admitted a row whose own two proofs disagreed.)
- a side with no readable path and no digest proves nothing and is refused.

**A digest is a proof, not a reverser.** It can confirm that a recorded directory is
this directory; it can never reconstruct the original spelling. So when the identity
store itself is masked there is no trustworthy original to open, and the follow-up is
refused — the mask is never substituted as a directory. A legacy row written before
digests existed still continues when its path is readable, and is refused when it is not.

`src/jobs/continuation-identity.js` is the single definition; the live re-check in
`assertAdmissible` and the session layer's `recordedSessionPathIs` both delegate to it,
so no second comparison rule exists.

**Masked paths are a refusal, never a wildcard — and masking is narrow.** The durable
documents are projected through redaction, which rewrites a per-user profile directory
under a *temporary root* (`…/Temp/dsh-VG1MVl/…`, `~/.cache/dsh-SoexNz/…`) to
`masks-user-profile-segment`. That placeholder is never a pattern, never equals
anything, and a path carrying it **without a digest** is refused exactly like a missing
one.

Redaction keys on the location, not on the shape of a name, because a shape-based rule
was the defect: an earlier pattern masked every segment starting `dsh-`/`profile-` plus
six alphanumerics, which is also the shape of an ordinary repository — this product's
own checkout `dsh-delegate` and its installed package `dsh-taskbridge` were both
rewritten, so a cancelled task could not be continued after a restart. A name outside a
temporary root (`dsh-delegate`, `dsh-taskbridge`, `dsh-development`, `profile-settings`,
`dsh-abc123`, `v2-tools`) now keeps its path; a real per-profile temporary directory is
still masked. See `docs/redaction-contract.md`.

**Equal Workspace ids are not proof of equal placement.** A recorded conversation
must name a real Workspace *and* a directory this run resolved, and a live parent
must have executed in this run's directory. A row that keeps the parent's
Workspace id while pointing the conversation at another directory is refused, and
so is a parent whose execution dir differs from the one this run resolved.

**Task locking.** A continuation needs the original slot or an exclusive shared lease. Two follow-ups cannot drive the same thread at once.

## Preserving workspace state for a follow-up

The caller supplies the original authorized `workspacePath`. Shared follow-ups capture a fresh source baseline. When a slot has been reused, an isolated follow-up restores the parent candidate from the Store. A resumable merge conflict starts from its pinned source snapshot. Legacy worktree records are retained for history. See the
[upgrade guide](taskbridge-upgrade.md) for pending worktree changes.

## Settings: what was removed, and what remains

`conversation.mode` is **retired**. It is still accepted on read so an existing
document keeps loading, and it is inert: no code path consults it, so a stored
`"reuse"` cannot cause an implicit reuse. The settings page no longer offers the
control, `setConversation` refuses with `CONVERSATION_MODE_REMOVED` rather than
silently accepting a value with no effect, and the effective snapshot carries
`conversation.policy: "per-task"` — the rule, not a stored choice.

## What is stored

`sessions.json` beside the settings document, **one row per task**:

```json
{
  "taskId": "task-…",
  "sourcePath": "E:\\work\\repo",
  "executionPath": "E:\\work\\repo",
  "workspaceId": "…",
  "sessionId": "session-…",
  "isolation": "shared",
  "updatedAt": 1767225600000
}
```

No prompt, transcript, output, credential or token count. The native session log
stays the sole owner of conversation content.

**Migration.** Rows written by the previous build were keyed by canonical
execution directory and carried no task id (`{ path, workspaceId, sessionId,
updatedAt }`). They cannot name a task thread, so they are ignored on read: there
is nothing to continue and nothing that could act as an implicit source of reuse.
The document is rewritten as schema 2 on the next save.

**After a plugin restart** a continuation still works when all of the following
hold: the identity map and the native Session both exist, the durable job
history still has a record for the parent, that record names the SAME connection
and a terminal state that has a conversation, and its recorded repository agrees
with this submission. When any of these fails the answer is an explicit
`JOB_TASK_NOT_FOUND` (ownership) or `SESSION_CONTINUATION_UNKNOWN` /
`SESSION_CONTINUATION_STATE` / `SESSION_CONTINUATION_UNAVAILABLE` /
`SESSION_RESUME_FAILED` (placement failures).

## Ownership and disposal

A resolved Agent belongs to its Session, so the runner never disposes one:
disposal would end the conversation and make a later `continueFromTaskId`
follow-up unable to resolve it. The runner disposes only Agents it creates itself.
