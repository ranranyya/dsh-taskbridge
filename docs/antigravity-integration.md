# Antigravity integration contract

## test5

Reload MCP and refresh managed wait/control wrappers together. Both commands must report the Antigravity identity. Follow [checkout confirmation](workspace-contract.md) for linked roots.

The default `isolated` mode requires `danger-full-access`. TaskBridge snapshots the authorized Git root, including supported uncommitted changes, into a separate Store. Workers use reusable slots. The plugin leaves the source worktree and Git metadata untouched during execution. A full-access worker is not OS-confined. Review the sealed Store diff by task ID, never a reused slot. Acceptance three-way merges into the source worktree without staging or committing. Confirm `promotion.applied === true`, `reviewPersistence.state === "saved"` and `reviewPersistence.durable === true` before reporting success. Resume conflicts only with `resumable: true`. Preserve files on `needs-attention`. A failed receipt after application requires retrying the same acceptance.

Choose `shared` globally or per project for direct serialized edits, including restricted `workspace-write` sessions. Combined preflight requires confirmation of existing changes in shared mode. Review records a decision there. Use an initialized checkout root with at least one commit in either mode.

Permission events report the standing Worker sandbox and native request source. Native Auto Review denials and unknown sources use one-call review. See [Worker permissions](worker-permissions.md).

The Antigravity integration was introduced in 1.8.0. In 1.9.6 it uses the shared Git
checkout and supports silent background waits through the plugin's CLI wrappers.

This document defines the contract between the TaskBridge settings page (**Antigravity integration** tab), the host-side installer (`src/antigravity/installer.js`, `src/antigravity/seam.js`), and the self-contained Antigravity plugin bundle it manages.

## 1. Managed directory & files

TaskBridge installs a single self-contained plugin under `<ANTIGRAVITY_CONFIG_DIR>/plugins/dsh-taskbridge/` (default `~/.gemini/config/plugins/dsh-taskbridge/`):

```text
plugins/dsh-taskbridge/
├── plugin.json                     # Antigravity plugin manifest
├── mcp_config.json                 # Plugin-scoped stdio MCP entry (`dsh-taskbridge`)
├── assets/logo.svg                 # TaskBridge icon
├── skills/dsh-taskbridge/
│   ├── SKILL.md                    # Progressive-disclosure commander entry manual
│   └── rules-reference.md          # On-demand low-frequency & managed-run reference
├── agents/dsh-taskbridge.md        # Background dispatcher & watcher subagent
├── workflows/taskbridge-review.py  # Fixed Flash + CLI background run observer
└── bin/
    ├── wait.cmd / wait.sh          # Managed read-only background wait CLI wrapper
    └── control.cmd / control.sh    # Managed local control CLI wrapper (prereview/host-prereview/pause-run/resume-run)
```

TaskBridge **never modifies** `~/.gemini/config/mcp_config.json` or `~/.gemini/config/config.json`. Enabling or disabling the `dsh-taskbridge` plugin inside Antigravity controls the entire bundle (MCP tools, Skill, Subagent, Workflow, and CLI wrappers) as one unit. Do **not** import or enable TaskBridge's own MCP server (`dsh-taskbridge` / `dsh-delegate` / `bin/dsh-delegate-mcp.js`) inside DSH Desktop's Connectors / MCP Servers settings; host dispatch, approval, and review tools belong exclusively to the outer host (Codex / Antigravity).

Actual managed control wrapper paths (replace the config root when `ANTIGRAVITY_CONFIG_DIR` or `GEMINI_CONFIG_DIR` is set):

- Windows: `%USERPROFILE%\.gemini\config\plugins\dsh-taskbridge\bin\control.cmd`
- macOS / Linux: `~/.gemini/config/plugins/dsh-taskbridge/bin/control.sh`

Both `bin/control.cmd` and `bin/control.sh` pin the same DSH instance's absolute Node binary, package `dsh-delegate-control.js`, and `DSH_DELEGATE_DISCOVERY_FILE`, and clear any inherited `DSH_DELEGATE_BASE_URL`. On Windows, `control.cmd` forwards `%*` directly so exact argument counts (2 or 3 arguments), stdin JSON payloads, JSON stdout, and exit codes are preserved.

Status reports MCP and wait readiness in `ready` (`plugin.installed && mcp.configured && waitWrapper.configured`) and Flash control wrapper readiness in `flashControlReady` (`ready && controlWrapper.configured`). A customized `control.cmd` or `control.sh` sets `flashControlReady: false` and skips control-wrapper writes during same-instance refresh. A wrapper managed by a different DSH instance requires repair.

The Flash workflow requires a working `python3 >= 3.8` on Antigravity's inherited `PATH`. The Windows Store `WindowsApps\python3.exe` alias can exit with code 9009, and a working `python` alone does not establish `python3` availability. If Python is unavailable, start managed runs with no intermediate prereview and `final: "off"`. Use `bin/wait.cmd --run <runId>` or `bin/wait.sh --run <runId>` for read-only waiting. For a run already waiting on prereview, use the control wrapper to hand the pending candidate to the host.

For v2 managed runs (`reviewPolicy: { final?: "off" | "advisory", reviewerReadyId? }` with per-stage `acceptanceCriteria`), `final` defaults to `"off"` and intermediate `prereview: true` requires a short-lived one-shot readiness handshake registered via the trusted DSH user plane (`POST /api/dsh-delegate/runs/reviewer/ready`) or the local managed `control` CLI (`reviewer-ready`, `reviewer-heartbeat`, `reviewer-revoke`). Local execution-plane handshake verification uses a `0o600` per-activation `reviewer-auth.json` beside `runtime-endpoint.json`; neither `registrationSecret` nor per-run `leaseToken` is ever placed in `runtime-endpoint.json`, MCP outputs, workflow logs, or review prompts.

## 2. Config directory resolution & link boundaries

- Precedence: `ANTIGRAVITY_CONFIG_DIR` → `GEMINI_CONFIG_DIR` → remembered successful install directory → default `~/.gemini/config`.
- Relative overrides are refused with `ANTIGRAVITY_HOME_INVALID`.
- If the config root itself is a normal symlink or Windows junction pointing to a real directory, the installer pins its `realpath` once and operates under that target without modifying the alias.
- Any symlink, junction, or non-directory inside `plugins/dsh-taskbridge/` is refused as `conflict`.

## 3. Ownership, actions, and startup refresh

- Ownership is proved by LF-normalized SHA-256 content digests recorded in `<DSH_HOME>/data/dsh-delegate/antigravity-plugin-ownership/`.
- **Status (`GET /api/dsh-delegate/antigravity`)**: strictly read-only; never creates directories or files.
- **Install / Update (`POST { action: "install" }`)**: writes or updates unmodified managed plugin files and `mcp_config.json`. Operator-edited files are classified as `modified`/`conflict` and preserved verbatim.
- **Repair MCP only (`POST { action: "repair" }`)**: repairs `mcp_config.json` (and ensures `plugin.json` exists if missing/outdated) without touching `SKILL.md` or `agents/dsh-taskbridge.md`.
- **Remove (`POST { action: "remove" }`)**: removes only verified plugin-managed files and cleans empty subdirectories inside `plugins/dsh-taskbridge/`.
- **Startup refresh**: when DSH starts, an already-installed, unmodified outdated Antigravity plugin bundle is refreshed automatically in place. Startup never performs a first-time install and never touches customized files.
- **Local delegation switch**: reported read-only; installing the Antigravity integration never turns on the DSH local-call switch.

## 4. First-time MCP tool authorization in Antigravity

- Antigravity gates newly installed external MCP tools by default, so the first delegated task prompts for approval on each `delegate_*` call (`delegate_status`, `delegate_preflight`, `delegate_submit`, `delegate_wait`, `delegate_result`, `delegate_review`, etc.).
- Operators can choose **Always Allow** (or add Permission Grants for `dsh-taskbridge_dsh-taskbridge` in Antigravity Settings) to avoid repeated prompts during routine dispatches. The **Allow local MCP calls to DSH delegation** switch still controls TaskBridge admission. Workers execute in a leased slot for `isolated` tasks or directly in the authorized checkout for `shared` tasks.

## 5. Layered rule maintenance (source repository)

- `integrations/targets/antigravity/skills/dsh-taskbridge/SKILL.md`, `integrations/targets/antigravity/skills/dsh-taskbridge/rules-reference.md`, `integrations/targets/antigravity/agents/dsh-taskbridge.md`, and `integrations/targets/antigravity/workflows/taskbridge-review.py` (along with `integrations/targets/codex/skills/dsh-taskbridge/SKILL.md` and its co-located `rules-reference-<sha256>.md`) are generated from the layered single-source definitions under `integrations/core/` (Layer 2 shared commander core `01–05`: activation redlines, decompose-and-steer planning philosophy, dispatch state machine, pragmatic review, and managed-run frozen criteria & stage prereview) and `integrations/adapters/` (Layer 1 host-specific thin adapters and review workflow).
- After editing layered sources, run `npm run build:integrations`; `npm run check:integrations` and `tests/integrations-layering.test.js` verify byte-for-byte sync.
