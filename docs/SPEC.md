# DSH TaskBridge System Specification (2.0)

> For contributor setup, build commands, and local DSH testing, start with [`CONTRIBUTING.md`](../CONTRIBUTING.md). For the architectural rationale behind retiring legacy `git worktree` isolation, see [`docs/worktree-and-sandbox.md`](./worktree-and-sandbox.md).

## 1. Product Role & Scope

**DSH TaskBridge** (`dsh-taskbridge`) is an installable **DeepSeek Harness (DSH) plugin** paired with a bounded local `stdio` MCP server and host integrations for **Codex** and **Antigravity** (with Claude Code / Claude Desktop planned for `2.0`):

- **Host agent = Architect & Reviewer:** Inspects the repository, defines module contracts and verification criteria, dispatches bounded work units, and performs independent final review before recording acceptance.
- **DSH Worker = Executor:** Runs in a leased slot or the authorized checkout according to the selected mode, using DSH's configured provider, model, and reasoning effort, returning structured delivery reports, audited Git diffs, and objective test observations.

## 2. Core Behavioral & Security Invariants

1. **Opt-in local delegation switch (`OFF` by default):**
   - A fresh install starts with delegation **OFF**; persisted state is restored across restarts, and neither installation nor prompt text can auto-enable it.
   - Turning the switch **OFF** immediately closes admission to new tasks and requests cancellation of active runs while keeping read-only status, preflight, result inspection, and cancellation available.
   - Execution routes register only when DSH's webserver binds a loopback address (`src/auth/fence.js`). The switch is an operator capability gate, not per-process OS isolation against other processes running under the same OS account.

2. **Bounded MCP & CLI control surface (11 MCP tools, zero secret/config mutation):**
   - `bin/dsh-delegate-mcp.js` exposes `delegate_status`, `delegate_preflight`, `delegate_submit`, `delegate_wait`, `delegate_result`, `delegate_cancel`, `delegate_permission_decide`, `delegate_question_answer`, `delegate_review`, `delegate_plan`, and `delegate_metrics`.
   - MCP tools never expose configuration writes, switch toggles, or credentials, and never return DSH secrets in public config, MCP, job history or logs (`src/credentials/seam.js`, `src/config/redact.js`, [`docs/redaction-contract.md`](./redaction-contract.md)).
   - Out-of-band local CLIs (`bin/dsh-delegate-wait.js` and `bin/dsh-delegate-control.js`) use the same loopback execution plane and bounded authentication rules.

3. **Explicit DSH provider, model & effort routing (`no silent fallback`):**
   - One saved execution model and effort applies to new tasks across hosts. Project and job settings cannot change the selection. A continuation retains its parent selection.
   - Provider choices come from DSH's native provider registry; model and reasoning-effort capabilities come from exact DSH model metadata.
   - Unsupported model/effort combinations, missing providers, or unavailable routes fail closed — never silently falling back to Harness defaults or another provider.

4. **Execution modes and write boundaries**
   - Authorize a Git root with a commit. Reject subdirectories with `PREFLIGHT_NOT_A_REPOSITORY_ROOT`. Resolve the project override and global mode separately from the permission ceiling.
   - The default `isolated` mode requires `danger-full-access`. Supported dirty roots can pass combined preflight. TaskBridge captures a baseline in a separate Store and runs the Worker in a leased slot. Multiple slots may serve the same source. The plugin leaves the source worktree, index and Git metadata untouched during execution. A full-access Worker can still write outside the slot. See the [workspace contract](./workspace-contract.md).
   - Explicit `shared` mode edits the source checkout under an exclusive lease and supports `workspace-write`. On a dirty shared checkout, `autoPreflight: true` returns `submitted: false`. Inspect existing changes before submitting explicitly. Shared review records a decision without merging.
   - Shared audit pins the initial HEAD and excludes sensitive paths. For isolated tasks, fetch the sealed Store diff by task ID with `includeDiff: true`. A slot can be reused while review is pending. Acceptance merges baseline B, current source O and sealed candidate T into the source worktree without staging or committing. Require `promotion.applied === true` for isolated success and `reviewPersistence.state === "saved"` plus `reviewPersistence.durable === true` in both modes. See [recovery and continuation](./placement-lifecycle.md).

5. **Worker permissions, three-state overrides & bounded approval bridge:**
   - New tasks default to `danger-full-access` (requiring a verified native `ask` approval bridge and restoring `workspace-write` + `never` automatically on task exit), avoiding Windows sandbox `stdio: 'pipe'` and Python `0o700` ACL blocks during standard builds and test runs.
   - Desktop Execution Settings allow switching the global default (`danger-full-access` / `workspace-write`) and configuring three-state per-project overrides (`inherit` / `workspace-write` / `danger-full-access`) keyed by canonical Git root. Continuations and managed stages obey their authorized permission ceiling.
   - `delegate_permission_decide` settles only an already-pending native `tool/call` request verified by exact Session-log arguments and SHA-256 fingerprint (`allow-once` or `reject`, with optional hash-pinned `task-command` reuse for eligible non-destructive commands). See [`docs/worker-permissions.md`](./worker-permissions.md).

6. **Verification gates, structured handoffs & multi-stage `start-run` orchestration:**
   - Workers deliver structured summaries (`submit_delivery_report`) alongside objective test observations that filter OS Temp scratch probes, prevent piped exit-code masking, and flag stale suites.
   - Optional `verificationPlan` and candidate SHA-256 content snapshots prevent post-test drift across single tasks and 2–12 stage `delegate_plan({ action: "start-run" })` pipelines (with pause/resume and optional candidate-bound stage prereview).
   - Eligible deliveries enter `awaiting-host-review`. A pending host check can hold the slot in `awaiting-host-verification`. The host records its decision via `delegate_review`. A task state alone cannot establish durable acceptance.

7. **Proven session continuations & tiered silent waiting:**
   - Fresh submissions always create a new DSH Session in the repository's native Workspace; `continueFromTaskId` resumes the exact prior Session only when proven to belong to the same authenticated `connectionId` and a continuable terminal record ([`docs/conversation-placement.md`](./conversation-placement.md)).
   - Long-running tasks wait silently without polling loops, running one local read-only self-check at 10 minutes and surfacing compact progress check-ins at 40 minutes without new delivery ([`docs/silent-wait.md`](./silent-wait.md)).

8. **Ownership-safe host installers (Codex & Antigravity):**
   - Codex (`src/codex/installer.js`) installs the native skill (`skills/dsh-taskbridge/SKILL.md` + co-located reference appendix), updates `[mcp_servers.dsh-delegate]` structurally without clobbering unrelated `config.toml` content, resolves a real Node.js runtime (never writing `DeepSeek Harness.exe`), and retires untouched legacy `.toml` subagents ([`docs/codex-integration.md`](./codex-integration.md)).
   - Antigravity (`src/antigravity/installer.js`) installs a self-contained plugin under `~/.gemini/config/plugins/dsh-taskbridge/` without mutating global host configs ([`docs/antigravity-integration.md`](./antigravity-integration.md)).
   - Both installers verify SHA-256 content digests and local ownership ledgers before refreshing or removing any file, preserving user-modified files untouched.
