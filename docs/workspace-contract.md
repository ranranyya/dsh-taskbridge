# Workspace contract: preflight, audit evidence and placement

## Linked SOURCE confirmation

When preflight reports `facts.gitFile`, inspect `facts.writeTarget`. After confirming this exact checkout, pass `facts.checkoutConfirmation` as `checkoutConfirmation` with automatic preflight disabled, or inside the managed run. A replaced gitfile, a different root or a different host requires a fresh preflight.


The workspace layer (`src/workspace/preflight.js`, `src/workspace/audit.js`, and
`src/workspace/locks.js`) provides read-only Git checks and an in-process lease
for the job engine (`src/jobs/engine.js`). In 1.9.6, tasks run directly in the
authorized checkout. See the [release notes](releases/1.9.6.zh.md) for migration.

## Isolated placement and shared execution

The default `isolated` mode requires `danger-full-access`. TaskBridge snapshots the authorized Git root, including supported uncommitted changes, into a separate Store. Workers use reusable slots. The plugin leaves the source worktree and Git metadata untouched during execution. A full-access worker is not OS-confined. Review the sealed Store diff by task ID, never a reused slot. Acceptance three-way merges into the source worktree without staging or committing. Confirm `promotion.applied === true`, `reviewPersistence.state === "saved"` and `reviewPersistence.durable === true` before reporting success. Resume conflicts only with `resumable: true`. Preserve files on `needs-attention`. A failed receipt after application requires retrying the same acceptance.

Choose `shared` globally or per project for direct serialized edits, including restricted `workspace-write` sessions. Combined preflight requires confirmation of existing changes in shared mode (`facts.sharedChangeConfirmation`, covering working-tree and staged index entries, re-verified inside the source lock; distinct from `checkoutConfirmation` for linked worktrees). Settings read failure blocks preflight (`PREFLIGHT_SETTINGS_UNAVAILABLE`) rather than falling back to `shared`. Review records a decision there (no empty `seal`/`promote` stubs). `delegate_result({ taskId, view: "auto" })` projects the delivery shape from the task's frozen `isolation`. Use an initialized checkout root with at least one commit in either mode.

Isolated mode requires SHA-1 repositories and support for Git merge-tree --merge-base and diff --default-prefix. Linked worktrees require a slot root separated from both Git directories. Before writing or restoring a path, the engine checks its fingerprint. External edits during an individual filesystem operation remain possible. Seven-day cleanup retains active or unresolved candidates, continuation parents and objects needed by slot alternates. An unreadable backup or uncertain process ownership defers cleanup.

### Repository root

A **workspace** in this contract is a repository **root** — the directory
`git rev-parse --show-toplevel` reports — not merely a directory inside one.

Preflight and baseline capture require that root. For a subdirectory,
`preflightWorkspace` returns `block` / `PREFLIGHT_NOT_A_REPOSITORY_ROOT` and
identifies the measured root in its guidance.

`git rev-parse --is-inside-work-tree` answers `true` for *any* directory inside a
work tree, so it is a necessary fact but never a sufficient one. An unmeasurable
top level is a refusal, never an assumed root: "could not tell" must not read as
"this is the root".

---

## 1. Audit evidence

Sections 1–3 describe the shared checkout audit. For isolated tasks, review the Store diff from the pinned baseline B to the sealed candidate T. The current contents of a reusable slot can belong to a different task.

The claim this layer supports is narrow and checkable:

> The diff the host reviews was produced by git, against a commit that was
> recorded before the run started, with credential material excluded before git
> read it.

It does **not** claim the run is sandboxed, that the agent could not write
elsewhere on disk, or that the evidence is complete when a bound was hit. Bounds
are reported, not hidden.

### Fixed comparison point

`captureBaseline` records `head` as a resolved 40-hex commit id. Every later
`captureDiff` compares against **that commit**, never against the string `HEAD`.
This matters because a delegated run can commit: with a mutable `HEAD`, a run
that commits its work would diff to nothing and appear to have done nothing.

A baseline without a pinned `head` is refused (`AUDIT_BASELINE_INVALID`) rather
than defaulted to `HEAD`.

### NUL parsing

Status and numstat are read with `-z`. In that form git never quotes or escapes a
path, so a filename containing a space, a quote, a backslash, `*`, `[` or
non-ASCII bytes is reported as itself.

```
$ git status --porcelain=v1 -z --untracked-files=all
XY <path>\0            regular record
R  <new path>\0<old path>\0    rename/copy: one extra token, new path first
```

A status read that returns no NUL delimiter at all is refused
(`AUDIT_GIT_FAILED`, `details.step = "status"`): filenames in that output have
been rewritten, and re-parsing them would mis-attribute a change to a file that
does not exist. The layer does not guess.

Rename and copy records keep **both** paths. `sensitive` is true when either side
is sensitive, because a rename *from* `.env` to `notes.txt` is exactly how
credential content would otherwise enter a patch under a harmless name.

### Sensitive paths

Sensitivity is decided by `isSensitivePath` in `src/config/redact.js` (`.env*`,
`credentials*`, `secret*`, `id_rsa*`, `id_ed25519*`, `*.pem`, `*.key`, `*.pfx`,
`*.p12` — matched per path segment, case-insensitive).

The order of operations is the security property:

1. `git status -z` lists what changed;
2. sensitive paths are collected from **both** sides of every rename, for
   **tracked and untracked** entries, and checked against
   `AUDIT_LIMITS.sensitivePaths`;
3. those paths are handed to `git diff` as literal exclusion pathspecs
   (`:(exclude,literal)<path>`);
4. untracked non-sensitive files are `lstat`-described and only then rendered;
5. resulting text passes through `redactText` as a safety net.

So the content of a sensitive path is never read by this process, and a sensitive
untracked file is never opened at all. `literal` is mandatory in step 3: a
filename containing `[` would otherwise be interpreted as a glob that matches a
different file — either leaking the excluded file back in or excluding the wrong
one.

If more sensitive paths were touched than `sensitivePaths` (100), the patch is
**withheld entirely** and `patchWithheld: true` is set. A partially filtered diff
over an unbounded set is precisely the leak the bound exists to prevent.

### Bounds

| Bound | Value | Effect when exceeded |
|---|---|---|
| `files` | 500 | `files` list truncated; `fileCount` keeps the true total; `truncatedFiles: true` |
| `statusEntries` | 2000 | extra entries not parsed; `truncatedFiles: true` |
| `patchBytes` | 64 KiB | patch cut on a byte boundary with a truncation marker; `patchTruncated: true` |
| `patchFiles` | 50 | further untracked files not rendered; `patchTruncated: true` |
| `sensitivePaths` | 100 | patch withheld (above) |
| `statLines` | 200 | `changes` truncated |
| `gitTimeoutMs` | 8000 | the invocation is killed; refusal |
| `gitMaxBytes` | 8 MiB | stdout/stderr capture refuses rather than truncating |

A file larger than `patchBytes` is skipped with an explicit
`diff -- omitted <path>: <n> bytes exceeds the patch budget` marker, so its
absence is visible in the evidence rather than silent.

### Git hardening

Every diff invocation carries `--no-ext-diff --no-textconv`, and every
invocation is an argv array with `shell: false`. `--no-ext-diff` stops a
repository-configured diff driver and `--no-textconv` stops a textconv filter
from running against a file being excluded — both are configured *inside the
audited repository*, so neither can be trusted to be absent.

Nothing in `audit.js` runs a mutating git command: no `add`, `commit`,
`checkout`, `reset`, `switch`, `stash`, `merge`, `rebase`, `clean`, `worktree`.

### Fail closed

Every git read either succeeds or throws an `AuditError`. The codes:

| Code | Meaning |
|---|---|
| `AUDIT_GIT_UNAVAILABLE` | git cannot be executed here (missing or denied by the sandbox) |
| `AUDIT_NOT_A_REPOSITORY` | not inside a git work tree |
| `AUDIT_NOT_A_REPOSITORY_ROOT` | inside a work tree but not its top level; used by the preflight, which maps it to `PREFLIGHT_NOT_A_REPOSITORY_ROOT` |
| `AUDIT_NO_COMMITS` | repository exists but has no commit |
| `AUDIT_GIT_FAILED` | a git read failed; `details.step` / `details.exitCode` / bounded `details.stderr` |
| `AUDIT_BASELINE_INVALID` | the baseline has no pinned `head` |

There is no "empty diff" fallback. A workspace that cannot be audited refuses
job execution; the engine maps this to `JOB_AUDIT_UNAVAILABLE`.

Bounded, redacted stderr is the only diagnostic text kept — never file content,
never a full git error dump.

---

## 2. `captureBaseline(deps, workspacePath)`

`deps` must expose `runGit(cwd, argv) => Promise<{ stdout: string, stderr: string, code: number }>`.
`src/workspace/audit.js` exports `createGitRunner()` as the production
implementation. A runner that throws `EPERM`/`EACCES`/`ENOENT` (or throws
synchronously) is normalised to `AUDIT_GIT_UNAVAILABLE`.

```json
{
  "head": "5d0f…(40 hex, the pinned comparison commit)",
  "dirtyBaseline": true,
  "preexistingChanges": 3,
  "preexistingPaths": ["src/a.js", "notes.txt", ".env"],
  "statusTruncated": false,
  "statusFormat": "porcelain-v1-z",
  "capturedAt": 1792400000000
}
```

`preexistingPaths` is names only, bounded to 100: the host needs to know the
checkout was already dirty, not what was already in it.

## 3. `captureDiff(deps, workspacePath, baseline)`

Optional `deps.statPath(absolutePath) => { kind, size }` overrides the file
inspector used for untracked files (default `describePath`, which uses `lstat`).

```json
{
  "head": "5d0f…",
  "baseHead": "5d0f…",
  "dirtyBaseline": false,
  "preexistingChanges": 0,
  "files": [{ "code": " M", "path": "src/a.js", "from": null, "status": "modified", "sensitive": false }],
  "fileCount": 1,
  "truncatedFiles": false,
  "changes": [{ "added": "3", "removed": "1", "path": "src/a.js", "from": null }],
  "sensitivePaths": [],
  "sensitiveTouchedCount": 0,
  "sensitiveContentWithheld": true,
  "patchWithheld": false,
  "patchText": "diff --git a/src/a.js b/src/a.js\n…",
  "patchTruncated": false,
  "patchBytes": 412,
  "capturedAt": 1792400000000
}
```

`files[].path` is always a string; `status` is one of `added`, `modified`,
`deleted`, `renamed`, `copied`, `conflicted`, `changed`. Sensitive paths appear in
`files` and in `sensitivePaths` by name — that is the point, an operator must know
a credential file was touched — but never in `patchText`.

`changes` is `[]` and `patchWithheld` is `true` when the sensitive bound was
exceeded; in that case no diff invocation was issued at all.

`captureDiff` is safe to call after a failed or cancelled run: the engine always
records whatever it can measure.

---

## 3.5 `preflightWorkspace(deps, request)` — the pre-admission check

`src/workspace/preflight.js` verifies that the authorized directory is a usable
Git root and measures existing edits. It performs read-only checks and consumes
no execution slot.

```js
const decision = await preflightWorkspace({ runGit }, { workspacePath });
```

`runGit` is the same argv runner the audit layer uses (`createGitRunner()` when
omitted). `workspacePath` must be absolute. Preflight and job admission use
`resolveWorkspacePath` to resolve it with `realpath`.

Only these five invocations are ever issued, in this order, and the ordered list
is asserted by `tests/preflight.test.js`:

```
git --version
git rev-parse --is-inside-work-tree
git rev-parse --show-toplevel
git rev-parse --verify HEAD
git status --porcelain=v1 -z --untracked-files=all
```

`rev-parse --show-toplevel` is the root measurement: its output is compared
against the resolved workspace path (case-folded on Windows) to decide whether
the named path *is* the repository root or merely sits inside one. The status read
is not attempted at all for a path that fails that comparison.

### Answer

```json
{
  "ok": true,
  "readOnly": true,
  "workspacePath": "<resolved path>",
  "isolation": "isolated | shared | block",
  "reason": "PREFLIGHT_…",
  "facts": {
    "gitAvailable": true,
    "repository": true,
    "hasCommits": true,
    "clean": false,
    "head": "5d0f…",
    "changedFiles": 3,
    "changedPaths": ["src/a.js", "notes.txt", ".env"],
    "changedPathsTruncated": false,
    "sensitivePaths": [".env"]
  },
  "guidance": "one sentence naming the next action",
  "checkedAt": 1792400000000
}
```

Every branch returns exactly this key set, so a caller never has to guard a field.
`facts.clean` is `null` — **unknown**, not "clean" — whenever the state could not
be measured; `changedFiles` is the true status total and `changedPaths` is the
bounded list, with `changedPathsTruncated: true` when they differ. Paths are names
only: content is never read (`git diff` and `git show` are never invoked), and a
sensitive name appears in `sensitivePaths` by name alone.

### Decision table

| Facts | `isolation` | `reason` |
|---|---|---|
| not a directory / relative / unresolvable path | `block` | `PREFLIGHT_WORKSPACE_INVALID` or `PREFLIGHT_NOT_A_DIRECTORY` |
| git cannot be executed | `block` | `PREFLIGHT_GIT_UNAVAILABLE` |
| not inside a git work tree | `block` | `PREFLIGHT_NOT_A_REPOSITORY` |
| inside a repository but not its root (a subdirectory) | `block` | `PREFLIGHT_NOT_A_REPOSITORY_ROOT` |
| repository with no commit | `block` | `PREFLIGHT_NO_COMMITS` |
| a read-only git read failed | `block` | `PREFLIGHT_GIT_FAILED` |
| supported clean or dirty isolated root | `isolated` | `PREFLIGHT_CLEAN_REPOSITORY` or `PREFLIGHT_DIRTY_REPOSITORY` |
| clean shared repository root | `shared` | `PREFLIGHT_CLEAN_REPOSITORY` |
| dirty shared repository root | `shared` | `PREFLIGHT_DIRTY_REPOSITORY` |

**In shared mode combined `autoPreflight` only auto-submits clean repositories.** When
`delegate_submit({ autoPreflight: true })` sees `PREFLIGHT_DIRTY_REPOSITORY`, it
returns `submitted: false` together with the changed path facts so the host can
inspect existing uncommitted edits and decide whether to submit explicitly in
shared mode.

**A subdirectory is not a workspace.** It has its own reason
(`PREFLIGHT_NOT_A_REPOSITORY_ROOT`), decided before `git status` is read, so
exclusive workspace locks and audit diffs always anchor to the measured
repository root (`git rev-parse --show-toplevel`).

### Surfaces

| Surface | Shape |
|---|---|
| MCP tool | `delegate_preflight { workspacePath }`, `additionalProperties: false` |
| execution plane | `POST /dsh-delegate/x/workspace/preflight` → `200` with the decision, `400 WORKSPACE_PATH_REQUIRED` for a missing path |

The loopback transport fence applies to this route. Preflight remains available
when delegation is off or every slot is busy.

---

## 5. Engine integration contract

In `shared` mode the authorized repository root serves as both the source and
execution path. Once admission reserves a slot, it acquires an exclusive
workspace lease before capturing the baseline or starting the worker. A
conflicting task gets `JOB_WORKSPACE_BUSY`. Separate repositories can run
concurrently within the configured task limit.

The engine captures the repository baseline and subsequent diff in the same
checkout. Worker edits are present there during execution. Host acceptance
records a decision about the delivered candidate. The lease is released after
execution is confirmed stopped.

In `isolated` mode the source identifies the repository and the leased slot is the execution directory. Managed stages retain their lease until the run can safely release it. Once sealed, a candidate is reviewed by task ID even after slot reuse. Acceptance merges the baseline B, current source O and candidate T. A resumable merge conflict pins O. Resolve a non-resumable landing collision in the source before retrying acceptance. If application succeeded but the receipt was lost, retry the same decision to record it without reapplying the patch.

## 6. Known limits

1. **In-process exclusivity.** The lease coordinates jobs within one DSH
   process. The dispatcher must avoid other writers in the same checkout.
2. **Sensitivity is name-based.** A secret inside a file with an ordinary name is
   caught only by the `redactText` safety net, not by exclusion.
3. **Renames are detected by git's own similarity heuristic.** A move that git
   reports as delete+add yields two records; both sides are still inspected for
   sensitivity, so the outcome is the same.
