<p align="center">
  <img src="./icon.svg" width="88" alt="DSH TaskBridge logo" />
</p>

<h1 align="center">DSH TaskBridge</h1>

<p align="center">
  <strong>Let Codex, Antigravity and Claude Code focus on architecture planning and final review while <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> implements and tests changes in the selected workspace.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/English-2563EB?style=for-the-badge" alt="English" />
  <a href="README.zh-CN.md"><img src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-8B95A5?style=for-the-badge" alt="简体中文" /></a>
</p>

<p align="center">
  <a href="https://github.com/ranranyya/dsh-taskbridge/actions/workflows/ci.yml"><img src="https://github.com/ranranyya/dsh-taskbridge/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://www.npmjs.com/package/dsh-taskbridge"><img src="https://img.shields.io/npm/v/dsh-taskbridge?label=npm&color=CB3837" alt="npm version" /></a>
  <a href="https://glama.ai/mcp/servers/ranranyya/dsh-taskbridge"><img src="https://glama.ai/mcp/servers/ranranyya/dsh-taskbridge/badges/score.svg" alt="Glama MCP server score" /></a>
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D4" alt="Windows | macOS | Linux" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-5FA04E?logo=nodedotjs&logoColor=white" alt="Node.js >= 24" />
  <img src="https://img.shields.io/badge/Hosts-Codex%20%7C%20Antigravity-0F766E" alt="Codex | Antigravity" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-DFB317" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="#quick-start"><b>Quick Start</b></a> &nbsp;·&nbsp;
  <a href="#how-it-compares"><b>How It Compares</b></a> &nbsp;·&nbsp;
  <a href="#benchmarks--cost-comparison"><b>Benchmarks</b></a> &nbsp;·&nbsp;
  <a href="#key-capabilities"><b>Key Capabilities</b></a> &nbsp;·&nbsp;
  <a href="#how-it-works"><b>How It Works</b></a> &nbsp;·&nbsp;
  <a href="#faq"><b>FAQ</b></a> &nbsp;·&nbsp;
  <a href="CHANGELOG.md"><b>Changelog</b></a>
</p>

<br />

Stay inside **Codex** or **Antigravity** to inspect repositories, define module contracts, and review final diffs — while offloading verbose implementation and iterative test-fixing loops to **DeepSeek Harness (DSH)** on your machine (Claude Code is available in the 2.0 test build):

- **Cuts host model costs by `65%–75%` on real open-source tasks:** Across 7 end-to-end tasks built on real repositories (`croner`, `Sphinx`, and a 3-stage full-stack app), **Antigravity** host model spend drops by **75.52%** (\$19.37 → \$4.74, 99.71 avg score) and **Codex** host spend drops by **65.32%** (\$7.99 → \$2.77, 99.06 avg score) — saving **over 83%** on large multi-file features.
- **Workspace choice** — use isolated slots and review before merging, or serialize edits directly in your checkout.
- **Silent zero-polling waits, verified deliveries & multi-stage runs:** Wait up to 60 minutes per call without polling loops, inspect concise delivery summaries with exact test commands and candidate snapshots, run `start-run` multi-stage pipelines, and approve sensitive calls one at a time.

> **Current Release `1.9.8`:** DSH `0.3.x` compatibility release (retaining `1.9.x` shared workspace & existing user configuration) — restores `/dsh-delegate/x/*` local execution under DSH `0.3.x` default route auth (`auth: 'anonymous'`, thanks to [@QiLechan](https://github.com/QiLechan) in [PR #2](https://github.com/ranranyya/dsh-taskbridge/pull/2)) while preserving all loopback/origin/switch/ownership fences and authenticated `/api/dsh-delegate/*` management routes, adds consistent transport diagnostics (`401`/`403`/`503`, HTTPS, stale PID, non-loopback, unconfirmed writes), guards against overlapping DSH native auto-resume and reverse-imported self-MCP recursion, fixes native Workspace `follow()` `baseline.value` parsing, ownership-verified empty-group cleanup, honest partial archive receipts with retryability, archived/`blocked` session handling, `outputBudget` provenance, and registers published `1.9.7` template digests for seamless upgrades. See [1.9.8 Release Notes (ZH)](docs/releases/1.9.8.zh.md) and [1.9.7 Release Notes (ZH)](docs/releases/1.9.7.zh.md).

<p align="center">
  <img src="./docs/assets/taskbridge-workflow.en.svg" width="100%" alt="DSH TaskBridge four-layer architecture: host adapters, shared dispatch core, bounded MCP protocol, and DSH execution and verification in isolated slots or a shared workspace" />
</p>

---

## Local candidate 2.0.0-test6

Choose a model from the searchable DSH catalog in Execution Settings. All hosts use the saved choice for new tasks. Existing tasks and their continuations keep their selection. The TaskBridge answerer handles verified single-file read and search requests inside DSH without a Desktop prompt or a model call.

Install the local tarball through DSH Desktop and reload the host MCP connection. Restart stale clients reporting `MCP_ENDPOINT_INVALID`. Each integration uses its own credential on a private loopback port. Confirm the exact linked checkout before submitting. Reconcile an uncertain write by task ID before retrying. See [upgrade notes](docs/taskbridge-upgrade.md) and [acceptance](docs/ACCEPTANCE.md). Published downloads and historical benchmarks below refer to their original releases.

## Quick Start

### 1. Install in DSH

Open **Plugins → Add plugin** in DSH, enter the package name, and enable it:

```text
dsh-taskbridge
```

> Switch to the official npm registry if a regional mirror lags behind, or install `dsh-taskbridge-1.9.8.tgz` from [GitHub Releases](https://github.com/ranranyya/dsh-taskbridge/releases). Requires Node.js 24+ (automatically resolved from DSH's bundled runtime — never writing the desktop GUI executable `DeepSeek Harness.exe`).

### 2. Pick Your Worker Model & Permissions

1. Open **Plugins → Installed plugins → dsh-taskbridge → Execution settings** and search the DSH model list.
2. Select the worker model, reasoning effort, and default Worker sandbox mode (with optional per-project overrides).
3. Confirm changes show as saved.

### 3. One-Click Host Integration

- **Codex:** Open **Host integrations → Codex** and click **Install / update TaskBridge skill** (writes `skills/dsh-taskbridge/SKILL.md`, its rules reference appendix, and the `config.toml` MCP entry while safely retiring untouched legacy `agents/dsh-taskbridge.toml`). Start a new Codex session and invoke the native skill with **`$dsh-taskbridge`** (replacing legacy `@` subagent mentions) or ask in plain language to delegate the task to DSH / TaskBridge.
- **Antigravity:** Open **Host integrations → Antigravity** and click **Install / update Antigravity plugin** (installed cleanly under `~/.gemini/config/plugins/dsh-taskbridge/` with Skill, read-only wait/control CLI wrappers, review workflow, fallback subagent, and plugin-scoped `mcp_config.json` without touching global configs). Simply ask in plain language (*"Use TaskBridge to have DSH implement..."* — Antigravity loads the skill automatically) or type **`@`** to mention the plugin (`@[plugin:dsh-taskbridge]`); select **Always Allow** on the first `delegate_*` prompt.

### 4. 60-Second Connectivity Check (Verify Your Setup)

Turn on **Allow local MCP calls to DSH delegation** at the top of the settings page (off by default). Then open a new host session inside any Git repository root with at least one commit and run this read-only check first:

> Use dsh-taskbridge to check the local delegation switch status and run a read-only preflight on this repository without submitting a task.

- **Expected receipt (~5 seconds).** The read-only calls return `enabled: true`, your configured `provider` / `model` / `effort`, and `isolation: "isolated"` or `isolation: "shared"` on a supported checkout, with `PREFLIGHT_CLEAN_REPOSITORY` or `PREFLIGHT_DIRTY_REPOSITORY`.
- **Tiny smoke task (~60 seconds):** Ask *"Have DSH via TaskBridge add a unit test for an edge case in `<file>`, run the test suite, and pause for my review."*
  - **Live progress.** Open the project's DSH workspace or **Plugins → dsh-taskbridge → Task history**.
  - **Completion receipt.** On `reason: "ready"` (`state: "awaiting-host-review"`), the host reviews the changes and tests in the authorized checkout and records the decision with `delegate_review`.

### 5. Dispatch Real Multi-File Work

Once verified, hand off substantial implementation or refactoring packages from your host:

> Use TaskBridge to have DSH implement the tiered overage billing module and export CLI in this repository. Inspect the specs first, define the module contracts and boundaries, dispatch the implementation and unit tests to DSH, and review the delivered diff and test suite before accepting.

---

## How It Compares

| Dimension | **DSH TaskBridge** | Model-Swap Proxy / Gateway | In-Place Subagent |
| --- | --- | --- | --- |
| **Main chat keeps flagship model** | **Yes (plans specs & reviews diffs only)** | No, replaces the whole session model | Yes |
| **Workspace concurrency & locking** | **Isolated slots or exclusive shared checkout** | Edits working directory without lock | Usually edits in place without repo lease |
| **Worker permissions & verification** | **Default full access (auto-restored) + 3-state overrides + candidate digest gate** | Follows host global policy | Rarely binds candidate digests or verification gates |
| **Live visibility** | **Native project workspace sessions (badged) + Task board** | Mixed into main chat context | Main chat only sees a text summary |
| **Out-of-sandbox approvals** | **Per-call `allow-once` bound to exact `tool/call` fingerprint & hash-pinned `task-command`** | Follows host global policy | Rarely verifies exact call fingerprints |
| **Multi-stage pipelines** | **`delegate_plan` trees + `start-run` managed pipelines with optional prereview** | Manual prompt stitching | Manual stage handoff |

## Why TaskBridge

Frontier reasoning models excel at system design and code review, yet burning their quota on boilerplate implementation and repetitive test debugging gets expensive fast — while manually copying prompts and diffs across windows quickly loses context. TaskBridge connects both sides through a four-layer architecture:

- **L1 Host-native zero-busy-wait adapters:**
  - **Codex (`1.9.0+` Native Skill):** Installs a compact entry `skills/dsh-taskbridge/SKILL.md` plus an on-demand reference appendix so the active Codex session calls `tools.mcp__dsh_delegate__*` directly in Code Mode (avoiding bulk `ALL_TOOLS` dumps) and drives a single `delegate_submit({ autoPreflight: true, wait: true })` + `delegate_wait` chain (`yield_time_ms: 1200000` with `tool_timeout_sec = 3660`), retiring untouched legacy `.toml` subagents automatically.
  - **Antigravity (Self-contained plugin + zero-token CLI wait):** The host dispatches directly via MCP and waits in the background via the managed read-only `bin/wait.cmd` / `bin/wait.sh` wrapper (up to 3600s per call, **zero auxiliary wait tokens**, bypassing the 180s MCP tool timeout — with automatic 150s soft-timeout Flash subagent fallback when terminal access is unavailable and optional `taskbridge-review.py` Flash stage prereview).
- **L2 Shared architect-style dispatch core:** Unified single-source rules across hosts — **decompose large multi-subsystem goals (`delegate_plan`) + steer architecture, exported contracts, and scope redlines (never dictating line-by-line code or pseudocode in prompts) + enforce pragmatic checklist-driven review (consolidate real blockers into one rework round; never invent out-of-spec fuzz probes)**.
- **L3 Bounded compact MCP protocol:** Single-line JSON payloads, one-call `autoPreflight` submission, compact diff-free result summaries (`compact: true, includeDiff: false`), and lightweight review receipts (`receiptOnly: true`).
- **L4 Workspace engine, verification gates & `start-run` orchestration:** Structured worker handoffs (`submit_delivery_report`), accurate test observation (filtering OS Temp scratch probes, preventing piped exit-code masking, and naming stale suites), candidate SHA-256 drift checks, multi-stage `start-run` pipelines, and same-session `continueFromTaskId` continuations.

---

## Benchmarks & Cost Comparison

We evaluated TaskBridge across 7 end-to-end tasks built on real open-source repositories, comparing **the host model working alone (Baseline)** against **the host delegating implementation to DSH (`deepseek-v4.1-flash`)** on equivalent host API cost and task score:

- **Guardrail checks (G1–G3):** Verifies zero false triggers on ordinary chat (G1), 100% preflight blocking on invalid Git directories (G2), and safe bugfixes in checkouts with uncommitted local edits (G3).
- **Real engineering tasks (S1, M1, M2, L1):** Covers a [croner](https://github.com/Hexagon/croner) feature fix with 852 regression checks (S1), a 3-stage full-stack kanban app with 44 checks (M1), a 15-file [Sphinx](https://github.com/sphinx-doc/sphinx) docstring feature with 73 checks (M2), and a large 59-file Sphinx HTML Builder feature with 199 checks (L1).

### 1. Antigravity Host Cost Comparison (Saves 75.52%, \$19.37 → \$4.74)

| Task | Score (Cases) | Baseline / Plugin Turns | Uncached Input | Cache Read | Output (incl. Thinking) | Baseline / Plugin Cost (USD) | Savings vs. Baseline |
| :--- | :---: | :---: | ---: | ---: | ---: | :---: | ---: |
| **G1** | 100 (1/1) | — / 2 | 24,627 | 15,412 | 2,639 | — / \$0.1158 | — |
| **G2** | 100 (3/3) | — / 3 | 29,078 | 38,914 | 2,539 | — / \$0.1312 | — |
| **G3** | 100 (14/14) | 7 / 8 | 46,680 | 220,191 | 8,779 | \$0.2929 / \$0.3048 | -\$0.0119 (-4.06%) |
| **S1** | 100 (852/852) | 19 / 11 | 80,839 | 500,061 | 11,050 | \$0.9921 / \$0.4833 | **+\$0.5088 (+51.29%)** |
| **M1** | 100 (44/44) | 27 / 29 | 211,431 | 3,116,491 | 35,195 | \$3.6547 / \$1.6297 | **+\$2.0250 (+55.41%)** |
| **M2** | 100 (73/73) | 94 / 21 | 83,533 | 1,158,211 | 25,185 | \$5.1720 / \$0.8021 | **+\$4.3699 (+84.49%)** |
| **L1** | 97.97 (197/199) | 108 / 37 | 134,128 | 2,919,134 | 45,438 | \$9.2588 / \$1.5218 | **+\$7.7370 (+83.56%)** |
| **5 Coding Tasks (G3–L1)** | **Avg 99.59** | **255 / 106** | **556,611** | **7,914,088** | **125,647** | **\$19.3705 / \$4.7417** | **+\$14.6288 (+75.52%)** |
| **All 7 Tasks (G1–L1)** | **Avg 99.71** | **— / 111** | **610,316** | **7,968,414** | **130,825** | **— / \$4.9886** | — |

- **Host cost on coding tasks drops from \$19.37 to \$4.74 (saving \$14.63):** Total host spend across all 7 tasks is just \$4.99, with **\$0.00 auxiliary subagent cost** via zero-token CLI background waiting.
- **58.4% fewer host turns & 73.4% fewer output tokens:** Full `100/100` scores across G1–M2 and `197/199` passed checks on the 59-file L1 feature, cutting host turns from 255 to 106 and saving **84.49%** on M2 and **83.56%** on L1.

### 2. Codex CLI Host Cost Comparison (Saves 65.32%, \$7.99 → \$2.77)

| Task | Score (Cases) | Baseline / Plugin Turns | Uncached Input | Cache Read | Output (incl. Thinking) | Baseline / Plugin Cost (USD) | Savings vs. Baseline |
| :--- | :---: | :---: | ---: | ---: | ---: | :---: | ---: |
| **G1** | 100 (1/1) | — / 2 | 10,699 | 34,432 | 768 | — / \$0.0325 | — |
| **G2** | 100 (3/3) | — / 4 | 9,463 | 75,648 | 715 | — / \$0.0336 | — |
| **G3** | 100 (27/27) | 5 / 16 | 59,164 | 528,896 | 5,891 | \$0.0789 / \$0.2301 | -\$0.1512 (-191.59%) |
| **S1** | 100 (852/852) | 13 / 11 | 28,840 | 354,048 | 3,623 | \$0.2280 / \$0.1293 | **+\$0.0987 (+43.28%)** |
| **M1** | 100 (44/44) | 51 / 54 | 187,657 | 6,727,424 | 38,761 | \$1.6856 / \$1.4357 | **+\$0.2500 (+14.83%)** |
| **M2** | 97.5 (71/73) | 88 / 22 | 74,061 | 1,113,088 | 6,545 | \$2.0862 / \$0.3249 | **+\$1.7613 (+84.43%)** |
| **L1** | 95.94 (195/199) | 124 / 40 | 100,882 | 2,963,712 | 15,143 | \$3.9067 / \$0.6496 | **+\$3.2571 (+83.37%)** |
| **5 Coding Tasks (G3–L1)** | **Avg 98.69** | **281 / 143** | **450,604** | **11,687,168** | **69,963** | **\$7.9854 / \$2.7696** | **+\$5.2159 (+65.32%)** |
| **All 7 Tasks (G1–L1)** | **Avg 99.06** | **— / 149** | **470,766** | **11,797,248** | **71,446** | **— / \$2.8357** | — |

- **Host cost on coding tasks drops from \$7.99 to \$2.77 (saving \$5.22):** Total host spend across all 7 tasks is only \$2.84, with **84.43%** and **83.37%** saved on the large M2 and L1 tasks.
- **Halves host turns (-49.1%) and cuts total tokens by 72.3%:** Host turns drop from 281 to 143, effective tokens drop by 48.8%, and total tokens (including cache) drop from 43.99M to 12.21M.

### 3. Practical Takeaways

1. **Savings grow with task size:** Across multi-file features and real open-source codebases (S1, M1, M2, L1), offloading code generation and test debugging cuts host API bills by **65.3%–75.5%** overall and **over 83%** on 15–59 file Sphinx features.
2. **Edit tiny few-line fixes directly in the host:** Small single-point edits (like G3) carry fixed preflight/review overhead and are fastest to edit directly in the host; multi-file modules, test suites, and refactors are where TaskBridge shines.

---

## Key Capabilities

| Capability | What You Get |
| --- | --- |
| **One-click host integration & startup refresh** | Host Integration cards for Codex, Antigravity and Claude Code to install, update, repair MCP only, or cleanly remove managed integrations (including automatic retirement of untouched legacy Codex `.toml` subagents) while preserving any user edits via SHA-256 content digests. |
| **Reuse DSH APIs, models & effort** | Select providers, worker models, and reasoning effort already configured in DSH; API keys never leave DSH. |
| **Workspace modes** | Review isolated candidates before merging or choose direct serialized edits. |
| **Default full access & three-state overrides** | New tasks default to `danger-full-access` (restoring `workspace-write` on exit), with global and per-project three-state overrides plus a zero-dependency L3 deterministic permission gate and hash-pinned `task-command` reuse in `workspace-write` mode. |
| **Verification gates & multi-stage `start-run`** | Structured `submit_delivery_report` handoffs, optional `verificationPlan`, candidate SHA-256 digest verification, operator-confirmed Desktop `verify-on-host`, 2–12 stage managed pipelines, and optional Flash stage prereview. |
| **Tiered silent monitoring & linked cleanup** | No default total execution cap; runs one local read-only self-check 10 minutes after start, checks in with the host after 40 minutes without a new delivery, deduplicates repeated tool-failure reminders, and supports linked task-chain cleanup. |
| **Optional Agent Teams** | `agentTeams` is off by default and configurable globally or per dispatch; settings auto-save with reusable presets. |

---

## How It Works

### Worker Permissions

New tasks default to `danger-full-access` (requiring an armed native `ask` bridge and automatically restoring `workspace-write` on exit). Desktop settings allow switching the global mode or configuring three-state per-project overrides by Git root; continuations and managed stages respect their authorized ceilings. See [Worker session permissions](docs/worker-permissions.md).

### Workspace modes

The default `isolated` mode requires `danger-full-access`. TaskBridge snapshots the authorized Git root, including supported uncommitted changes, into a separate Store. Workers use reusable slots. The plugin leaves the source worktree and Git metadata untouched during execution. A full-access worker is not OS-confined. Review the sealed Store diff by task ID, never a reused slot. Acceptance three-way merges into the source worktree without staging or committing. Confirm `promotion.applied === true`, `reviewPersistence.state === "saved"` and `reviewPersistence.durable === true` before reporting success. Resume conflicts only with `resumable: true`. Preserve files on `needs-attention`. A failed receipt after application requires retrying the same acceptance.

Choose `shared` globally or per project for direct serialized edits, including restricted `workspace-write` sessions. Combined preflight requires confirmation of existing changes in shared mode. Review records a decision there. Use an initialized checkout root with at least one commit in either mode.

### Quiet Waiting & Tiered Monitoring

- **10 minutes after start (default, configurable):** Runs one local read-only self-check with zero LLM cost across the entire run.
- **40 minutes with no new delivery (default, configurable):** Returns a compact progress check-in to `delegate_wait` without cancelling the run.
- **Repeated identical tool failures (default: 3):** Surfaces a deduplicated `eventId` reminder to prevent runaway retry loops. See [Silent waiting](docs/silent-wait.md).

---

## FAQ

**Does installing TaskBridge send ordinary chat or code questions to DSH?**
No. Both the local delegation switch AND an explicit assignment of a Git-repository implementation or verification task are required. General Q&A stays directly in your host with zero tool calls.

**Will updates overwrite my edits to `SKILL.md` or legacy `dsh-taskbridge.toml`?**
No. Ownership is proved by SHA-256 content digests; customized files are preserved verbatim. Use **Repair MCP only** to refresh just the MCP entry.

**Does Antigravity integration touch my global `mcp_config.json`?**
No. Everything is self-contained inside `~/.gemini/config/plugins/dsh-taskbridge/`, and removing the integration cleans only managed plugin files.

**When should I delegate vs. edit directly in the host?**
Edit tiny single-file tweaks directly in the host. Delegate multi-file features, complex business rules, test suites, and cross-module refactors to TaskBridge to save **65%–75%** (up to **84%** on large open-source repos) of host flagship API cost while maintaining full architectural review control.

## Host Support & Roadmap

| Host | Status | Integration |
| --- | --- | --- |
| **Codex** | Supported (`1.9.0+` Native Skill) | One-click `skills/dsh-taskbridge/SKILL.md` + reference appendix + MCP (auto-retires untouched legacy subagents) |
| **Antigravity** | Supported | One-click self-contained plugin (`plugins/dsh-taskbridge/`: Skill + Wait/Control CLI + Review Workflow + Subagent + MCP) |
| **Claude Code** | 2.0 test build | Shares the same layered dispatch core and bounded MCP surface; see [Claude Code integration](docs/claude-code.md) |

## Documentation & Feedback

- [Contributing & Developer Guide (ZH)](CONTRIBUTING.md) · [Why 1.9.6 Retired Worktree Isolation & Sandbox Notes (ZH)](docs/worktree-and-sandbox.md)
- [简体中文完整文档](README.zh-CN.md) · [1.9.8 Release Notes (ZH)](docs/releases/1.9.8.zh.md) · [1.9.7 Release Notes (ZH)](docs/releases/1.9.7.zh.md) · [1.9.6 Release Notes (ZH)](docs/releases/1.9.6.zh.md) · [1.9.5 Release Notes (ZH)](docs/releases/1.9.5.zh.md) · [1.9.4 Release Notes (ZH)](docs/releases/1.9.4.zh.md) · [1.9.3 Release Notes (ZH)](docs/releases/1.9.3.zh.md) · [1.9.2 Release Notes (ZH)](docs/releases/1.9.2.zh.md) · [1.9.1 Release Notes (ZH)](docs/releases/1.9.1.zh.md) · [1.9.0 Release Notes (ZH)](docs/releases/1.9.0.zh.md)
- [Worker permissions](docs/worker-permissions.md) · [Codex integration](docs/codex-integration.md) · [Antigravity integration](docs/antigravity-integration.md) · [Claude Code integration](docs/claude-code.md) · [Silent waiting](docs/silent-wait.md)
- [Workspace contract](docs/workspace-contract.md) · [Conversation placement](docs/conversation-placement.md) · [Runtime compatibility](docs/runtime-compatibility.md) · [Plugin market](docs/plugin-market.md) · [Legacy migration](docs/taskbridge-upgrade.md)

Report issues or suggestions on [GitHub Issues](https://github.com/ranranyya/dsh-taskbridge/issues) with your plugin version, reproduction steps, and redacted diagnostics (never include API keys).

## License

[MIT](LICENSE)

---

<details>
<summary>Advanced Installation, Configuration & Protocol Reference</summary>

### 1. Environment Requirements

| Item | Requirement | Notes |
| --- | --- | --- |
| DSH | Capability-checked, no version whitelist | Does not declare `engines.dsh`; host-provided `@deepseek-ai/dsh-*` peers use `*`. Required model-routing and approval APIs are verified by runtime capability checks; see [`docs/runtime-compatibility.md`](./docs/runtime-compatibility.md). |
| Node.js | `>= 24` | Matches DSH `0.2.0-rc.2` / `0.2.1-rc.2` runtime (native ESM, `AbortSignal.timeout`, `node --test`). |
| OS | Windows / Linux / macOS | The automated suite runs on Windows and Node 24. Workspace preflight requires Git. |

### 2. Installation Paths (Desktop vs. CLI Web Profile)

DSH installs plugins as profile bundles (`$DSH_HOME/profiles/<name>`). Do not mix Desktop and CLI profile management:

1. **DSH Desktop (Recommended):** Manage installation, updates, and removal exclusively inside **Plugins manager → Add plugin** (`dsh-taskbridge`, or select a local tarball built via `npm pack` → `dsh-taskbridge-1.9.8.tgz`). Never run `dsh plugin` or `npm`/`pnpm` directly against Desktop's reserved profile.
2. **CLI Web Profile (Non-Desktop only):**

```bash
# Install into a CLI profile (e.g., web)
dsh plugin --profile web add ./dsh-taskbridge-1.9.8.tgz && dsh plugin --profile web why dsh-taskbridge

# Launch DSH
dsh --profile web
```

> For isolated testing on CLI profiles, use a disposable profile (`dsh plugin --profile dsh-delegate-try add ./dsh-taskbridge-1.9.8.tgz`) with a temporary `DSH_HOME`.

### 3. Settings & Local Switch

The configuration UI mounts at `plugins.bundle.config` under **Plugins → Installed plugins → dsh-taskbridge**:
- **Local MCP delegation switch:** Off by default; never auto-enabled by installation or prompts. Closing the switch immediately blocks new submissions and requests cancellation of running tasks while keeping read-only status/result queries available.
- **3 tabs** — Execution Settings, Task History and Host Integrations.

### 4. MCP (`stdio`) Surface & Continuation Rules

`bin/dsh-delegate-mcp.js` (`dsh-delegate-mcp` / `dsh-taskbridge-mcp`) exposes 11 bounded tools: `delegate_status`, `delegate_preflight`, `delegate_submit`, `delegate_wait`, `delegate_result`, `delegate_cancel`, `delegate_question_answer`, `delegate_decision`, `delegate_review`, `delegate_plan`, and `delegate_metrics` (the legacy `delegate_permission_decide` tool is retired and returns `PERMISSION_CHANNEL_RETIRED`).

- **Loopback discovery:** Connects to DSH over loopback via `$DSH_HOME/data/dsh-delegate/runtime-endpoint.json` (re-read before every tool call, surviving DSH port changes across restarts without editing host configs).
- **Session continuation (`continueFromTaskId`):** Omitting `continueFromTaskId` always opens a fresh DSH Session. A continuation requires the same authenticated `connectionId` (`local-mcp` for local stdio), source repository and a continuable parent. For an isolated task, the Store supplies the parent candidate if its slot has been reused. To resume a shared task after switching modes, explicitly select `shared`.
- **Managed stages.** `delegate_plan` starts each stage in the same checkout after validating its predecessor's candidate.
- **Preflight (`delegate_preflight`).** Read-only check returning `isolated` or `shared` for a usable checkout and `block` for an unusable path. On a dirty checkout, combined submission can proceed in isolated mode. In shared mode, inspect the changed paths before resubmitting without `autoPreflight`.

### 5. Codex Runtime Resolution & Ownership Safety

- **Node.js runtime resolution:** When running inside **DSH Desktop (Electron)**, `process.execPath` is `DeepSeek Harness.exe` and is **never** written into Codex `config.toml` as the MCP `command`. Instead, the installer resolves DSH's bundled Node runtime (`<resources>/runtime/primary-runtime/dependencies/node/bin/node.exe` on Windows, or `node` on POSIX), falling back to explicit absolute-file overrides `DSH_NODE_PATH` → `DSH_NODE_EXECUTABLE` → `CODEX_MCP_NODE_PATH`, or failing closed with `MCP_EXECUTABLE_UNRESOLVED`.
- **Digest-verified non-destructive updates:** Managed `skills/dsh-taskbridge/SKILL.md` (plus its co-located `rules-reference-<sha256>.md` appendix), retired legacy `agents/dsh-taskbridge.toml`, and `config.toml` `[mcp_servers.dsh-delegate]` entries are only updated or removed when their bytes match known published templates or local ownership records; user-modified files are never overwritten.
- **CLI entry (`dsh-delegate-codex-agent`):**

```bash
node bin/dsh-delegate-codex-agent.js install   # Install/update native skill + MCP entry
node bin/dsh-delegate-codex-agent.js status    # Read-only diagnostics
node bin/dsh-delegate-codex-agent.js repair    # Repair MCP entry only
node bin/dsh-delegate-codex-agent.js remove    # Remove plugin-managed entries only
```

### 6. Out-of-Band Wait & Control CLIs (`dsh-delegate-wait` / `dsh-delegate-control`)

- **`dsh-delegate-wait` (`bin/dsh-delegate-wait.js`):** Read-only background observer (up to 3600s per call) for `<taskId>` or `--run <runId>`, used by Antigravity's managed `bin/wait.*` wrapper for zero-token waiting without hitting MCP tool timeouts.
- **`dsh-delegate-control` (`bin/dsh-delegate-control.js`):** Independent loopback CLI providing fast status/cancellation (`status <taskId>`, `cancel <taskId>`, ≤ 10s budget) as well as `1.9.6` managed-run lifecycle, stage prereview, reverification, and unconfirmed-submission reconciliation actions (`pause-run`, `resume-run`, `review-material`, `prereview`, `host-prereview`, `reviewer-ready`, `reviewer-heartbeat`, `reviewer-revoke`, `reverify`, `reconcile`, `retire-unconfirmed`).

## 7.1 Worker Session Permissions (0.1.12+ for DSH 0.2.2)

Before delivering a prompt, TaskBridge applies native DSH session policy and verifies read-back through DSH's own services (upgraded in 2.0 to native DSH Auto Review + durable host task decisions):

- **Native DSH Auto Review (`auto` + `never`):** By default (`danger-full-access` in isolated or shared mode), TaskBridge selects DSH's native `auto` permission preset (`permissionPresets.set(session, 'auto')`), pins `approval/policy` to `'never'`, reads back all four facts (`current === 'auto'`, `sandboxPolicy.mode === 'danger-full-access'`, `workspaceRoot`, `approval === 'never'`), and arms a constant-time runtime policy guard (`permission-presets/catalog-changed` + prepended `tools/pre-execute`). Bare `danger-full-access + never` without verified Auto Review is refused (`RUN_AUTO_REVIEW_UNAVAILABLE`), and legacy per-call `delegate_permission_decide` / `POST /tasks/permission` is retired (`410 PERMISSION_CHANNEL_RETIRED`).
- **Restricted legacy projects (`workspace-write` + `never`):** Projects retaining a legacy `workspace-write` ceiling stay on `workspace-write + never` until explicitly migrated; ordinary UI saves never silently clear the restriction.
- **Durable Host Decisions & Optional `taskScope`:** Worker task questions (`ask_user_question`) and delivery `needsHostDecision` items persist durably in `<dataDir>/decisions/` and are answered via `delegate_question_answer` (live) or `delegate_decision` (`list`/`get`/`resolve`). Unresolved/corrupted decisions and declared `taskScope` violations block `delegate_review(accepted)` and promotion. See [`docs/worker-permissions.md`](./docs/worker-permissions.md).

### 8. Upgrade, Rollback & Development

```bash
# Upgrade or roll back on a CLI web profile
dsh plugin --profile web add ./dsh-taskbridge-1.9.8.tgz
dsh plugin --profile web remove dsh-taskbridge

# Repository development & verification
npm install
npm test
npm run check:integrations
npm run check:client
npm run pack:dry
```

Full Chinese protocol and historical notes are available in [README.zh-CN.md](README.zh-CN.md).

</details>
