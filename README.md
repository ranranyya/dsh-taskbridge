<p align="center">
  <img src="./icon.svg" width="88" alt="DSH TaskBridge logo" />
</p>

<h1 align="center">DSH TaskBridge</h1>

<p align="center">
  <strong>Let Codex, Antigravity and Claude Code focus on architecture planning and final review while <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> codes and tests in safe isolated workspaces — zero source-repo pollution until approved, cutting host model costs by 76%–85% on medium-to-large projects.</strong>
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
  <img src="https://img.shields.io/badge/Hosts-Codex%20%7C%20Antigravity%20%7C%20Claude%20Code-0F766E" alt="Codex | Antigravity | Claude Code" />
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

Stay inside **Codex**, **Antigravity**, or **Claude Code** to inspect repositories, define module contracts, and review final diffs — while offloading verbose implementation and iterative test-fixing loops to **DeepSeek Harness (DSH)** on your machine:

- **Safe isolation, zero source pollution, review before merge (default `isolated` mode — strongly recommended):** TaskBridge snapshots your authorized Git root (including supported uncommitted drafts) into an immutable `store.git` and runs Workers inside reusable isolated slots with dependency environments preserved. **Your real checkout and Git index stay untouched throughout execution — broken edits, bad refactors, or failed experiments never pollute your repo**, and rejected deliveries leave zero trace. Only after your host reviews the sealed diff and test report and calls `delegate_review(accepted)` are changes applied via conflict-safe Git three-way merge (never auto-staging or committing), backed by a boundary observer and idempotent secret redaction. *Keeping default `isolated` mode is strongly recommended — `shared` mode relies by default on DSH's native Auto Review, whose capability limits may cause unexpected blocks or execution errors on certain commands.*
- **Cuts host model costs by `76%–85%` on medium-to-large projects (default isolated mode):** On real open-source `Sphinx` tasks, **large projects** (59-file feature, L1) save **85.04%** on **Antigravity** (\$9.26 → \$1.39) and **76.54%** on **Codex** (\$3.91 → \$0.92); **medium projects** (15-file feature, M2) save **77.85%** on **Antigravity** (\$5.17 → \$1.15) and **76.02%** on **Codex** (\$2.09 → \$0.50).
- **Silent zero-polling waits, native DSH approval & 3-host private transport:** Wait up to 60 minutes per call without polling loops, let DSH handle routine tool risk natively (`danger-full-access` in isolated mode, DSH Auto Review in shared mode), answer only genuine scope/design decisions, and connect each host over its own authenticated private loopback port.

> **Release `2.0.1`:** Patch release on `2.0.0` fixing the DSH global default `ptc` preset delegation deadlock ([Issue #3](https://github.com/ranranyya/dsh-taskbridge/issues/3) — automatically pins new delegated sessions to `standard` when DSH defaults to PTC), legacy (`1.9.x` / pre-`2.0.0`) task-record cleanup & stop-proof reconciliation deadlocks, isolated boundary-observer sibling-prefix misses, plus Linux CI test portability. Built on `2.0.0`'s default **isolated workspaces** with immutable `store.git` snapshots, boundary observation, paged sealed diff inspection, and three-way Git merge on acceptance (keeping your source checkout untouched until reviewed); **full three-host support** (**Codex**, **Antigravity**, and **Claude Code**) over per-host authenticated private loopback ports; **DSH native permission handling** (`danger-full-access` in isolated mode, native DSH Auto Review in shared mode with per-repo trusted full-access opt-in) paired with durable host task decisions (`delegate_question_answer` / `delegate_decision`). See [2.0.1 Release Notes (ZH)](docs/releases/2.0.1.zh.md), [2.0.0 Release Notes (ZH)](docs/releases/2.0.0.zh.md), and [Upgrade Notes](docs/taskbridge-upgrade.md).

<p align="center">
  <img src="./docs/assets/taskbridge-workflow.en.svg" width="100%" alt="DSH TaskBridge 2.0 four-layer architecture: three host adapters, shared dispatch core, 9-tool private authenticated MCP layer, and DSH default isolated workspace engine (store.git snapshots, reusable slots, sealed diff review, and Git three-way merge) with optional shared mode" />
</p>

---

## Quick Start

### 1. Install in DSH

Open **Plugins → Add plugin** in DSH, enter the package name, and enable it:

```text
dsh-taskbridge
```

> Switch to the official npm registry if a regional mirror lags behind, or install `dsh-taskbridge-2.0.1.tgz` from [GitHub Releases](https://github.com/ranranyya/dsh-taskbridge/releases). Requires Node.js 24+ (automatically resolved from DSH's bundled runtime — never writing the desktop GUI executable `DeepSeek Harness.exe`).

### 2. Pick Your Worker Model & Workspace Mode

1. Open **Plugins → Installed plugins → dsh-taskbridge → Execution settings** and search the DSH native model list.
2. Select the worker model, reasoning effort, and global workspace mode (`isolated` recommended, or `shared`).
3. Expand **Project Settings (Advanced)** only when a specific repository needs overrides (`shared` mode, setup commands, carried files, or trusted full access). Changes save automatically.

### 3. One-Click Host Integration

- **Codex:** Open **Host integrations → Codex** and click **Install / update TaskBridge skill** (writes `skills/dsh-taskbridge/SKILL.md`, its mode/reference appendices, and the `config.toml` MCP entry while safely retiring untouched legacy `agents/dsh-taskbridge.toml`). Start a new Codex session and invoke **`$dsh-taskbridge`** or ask in plain language to delegate to DSH / TaskBridge.
- **Antigravity:** Open **Host integrations → Antigravity** and click **Install / update Antigravity plugin** (installed cleanly under `~/.gemini/config/plugins/dsh-taskbridge/` with Skill, read-only wait/control CLI wrappers, fallback subagent, and plugin-scoped `mcp_config.json` without touching global configs). Ask in plain language (*"Use TaskBridge to have DSH implement..."*) or type **`@`** to attach `@[plugin:dsh-taskbridge]`; select **Always Allow** on the first `delegate_*` prompt.
- **Claude Code:** Open **Host integrations → Claude Code** and click **Install / update Claude Code** (installs the personal Skill, mode appendices, and private MCP entry). Reload or restart Claude Code, then invoke **`/dsh-taskbridge`** or ask in plain language to delegate to DSH via TaskBridge.

### 4. 60-Second Connectivity Check (Verify Your Setup)

Confirm **Allow local MCP calls to DSH delegation** is enabled at the top of the settings page (on by default; turn off anytime to block new submissions and cancel running tasks). Then open a new host session inside any Git repository root with at least one commit and run this read-only check first:

> Use dsh-taskbridge to check the local delegation switch status and run a read-only preflight on this repository without submitting a task.

- **Expected receipt (~5 seconds).** The read-only calls return `enabled: true`, your configured `provider` / `model` / `effort`, and `isolation: "isolated"` (or `"shared"`) on a supported checkout, with `PREFLIGHT_CLEAN_REPOSITORY` or `PREFLIGHT_DIRTY_REPOSITORY`.
- **Tiny smoke task (~60 seconds):** Ask *"Have DSH via TaskBridge add a unit test for an edge case in `<file>`, run the test suite, and pause for my review."*
  - **Live progress.** Open the `[TB] <repo>` workspace in DSH or **Plugins → dsh-taskbridge → Task history**.
  - **Completion receipt.** On `reason: "ready"` (`state: "awaiting-host-review"`), the host reviews the sealed diff and test report and calls `delegate_review(accepted)` to three-way merge the approved changes into your checkout.

### 5. Dispatch Real Multi-File Work

Once verified, hand off substantial implementation or refactoring packages from your host:

> Use TaskBridge to have DSH implement the tiered overage billing module and export CLI in this repository. Inspect the specs first, define the module contracts and boundaries, dispatch the implementation and unit tests to DSH, and review the delivered diff and test suite before accepting.

---

## How It Compares

| Dimension | **DSH TaskBridge (`2.0`)** | Model-Swap Proxy / Gateway | In-Place Subagent |
| --- | --- | --- | --- |
| **Main chat keeps flagship model** | **Yes (plans specs & reviews diffs only)** | No, replaces the whole session model | Yes |
| **Workspace isolation & merge safety** | **Default isolated slots + `store.git` three-way merge on acceptance (or optional locked `shared` mode)** | Edits working directory without lock | Usually edits in place without repo lease |
| **Worker permissions & approvals** | **DSH native permissions (`danger-full-access` in isolated, native Auto Review in shared) + durable host task decisions** | Follows host global policy | Rarely separates tool risk from scope decisions |
| **Live visibility** | **Native `[TB] <repo>` / `[TB] <task>` DSH workspaces + Task history** | Mixed into main chat context | Main chat only sees a text summary |
| **Delivery verification** | **Structured delivery report, paged sealed diff, verification plans & candidate digest gate** | None | Best-effort prose summary |
| **Multi-stage work** | **Host-managed packets with per-task review & `continueFromTaskId` session continuation** | Manual context assembly | Manual progression |

## Why TaskBridge

Frontier reasoning models excel at system design and code review, yet burning their quota on boilerplate implementation and repetitive test debugging gets expensive fast — while manually copying prompts and diffs across windows quickly loses context. TaskBridge connects both sides through a four-layer architecture:

- **L1 Host-native zero-busy-wait adapters:**
  - **Codex (Native Skill):** Installs a compact entry `skills/dsh-taskbridge/SKILL.md` plus on-demand mode/reference appendices so the active Codex session calls `tools.mcp__dsh_delegate__*` directly and drives a single `delegate_submit({ autoPreflight: true, wait: true })` + `delegate_wait` chain (`tool_timeout_sec = 3660`), retiring untouched legacy `.toml` subagents automatically.
  - **Antigravity (Self-Contained Plugin):** Uses the local read-only wait wrapper (`bin/wait.*`) by task ID for zero-token background waiting without hitting MCP timeouts, falling back cleanly to a lightweight subagent when no terminal is available.
  - **Claude Code (Personal Skill + MCP):** Shares the same layered dispatch rules and per-host authenticated private loopback MCP server.
- **L2 Shared architect-style dispatch core:** Unified single-source rules across all three hosts — **decompose large multi-subsystem goals in the host + steer architecture, exported contracts, and scope redlines (never dictating line-by-line code or pseudocode in prompts) + enforce pragmatic checklist-driven review (consolidate real blockers into one rework round; never invent out-of-spec fuzz probes)**.
- **L3 Bounded compact MCP protocol (9 tools):** One-call `autoPreflight` submission, compact structured delivery summaries, paged sealed diff inspection (`pageFiles` / `pageIndex`), durable host decisions (`delegate_question_answer` / `delegate_decision`), and lightweight review receipts (`receiptOnly: true`).
- **L4 Isolated execution & three-way promotion:** Snapshots your repo into `store.git`, reuses isolated execution slots with dependency preservation, watches boundaries and real-time verification edits, and applies accepted deliveries via Git three-way merge with conflict and rollback safety.

---

## Benchmarks & Cost Comparison

We evaluated TaskBridge `2.0.x` (**default `isolated` mode** with sealed diff review before three-way merge) across 7 end-to-end tasks built on real open-source repositories, comparing **the host model working alone (Baseline)** against **the host delegating implementation to DSH (`deepseek-v4.1-flash`)** on equivalent host API cost and task score:

- **Guardrail checks (G1–G3):** Verifies zero false triggers on ordinary chat (G1), 100% preflight blocking on invalid Git directories (G2), and safe bugfixes in checkouts with uncommitted local edits (G3).
- **Real engineering tasks (S1, M1, M2, L1):** Covers a [croner](https://github.com/Hexagon/croner) feature fix with 852 regression checks (S1), a 3-stage full-stack kanban app with 44 checks (M1), a 15-file [Sphinx](https://github.com/sphinx-doc/sphinx) docstring feature with 73 checks (M2), and a large 59-file Sphinx HTML Builder feature with 199 checks (L1).

### 1. Antigravity Host Cost Comparison (`2.0.0` Isolated · Large -85.04%, Medium -77.85%)

| Task | Score (Cases) | Baseline / Plugin Turns | Uncached Input | Cache Read | Output (incl. Thinking) | Baseline / Plugin Cost (USD) | Savings vs. Baseline |
| :--- | :---: | :---: | ---: | ---: | ---: | :---: | ---: |
| **G1** | 100 (1/1) | — / 2 | 18,630 | 15,465 | 2,402 | — / \$0.0942 | — |
| **G2** | 100 (3/3) | — / 3 | 22,784 | 32,655 | 3,141 | — / \$0.1204 | — |
| **G3** | 100 (14/14) | 7 / 9 | 42,623 | 211,447 | 9,939 | \$0.2929 / \$0.3087 | -\$0.0158 (-5.39%) |
| **S1** | 100 (852/852) | 19 / 12 | 68,216 | 476,987 | 10,759 | \$0.9921 / \$0.4376 | **+\$0.5545 (+55.89%)** |
| **M1** | 100 (44/44) | 27 / 36 | 256,371 | 4,239,934 | 42,996 | \$3.6547 / \$2.0500 | **+\$1.6046 (+43.91%)** |
| **M2** | 100 (73/73) | 94 / 26 | 136,996 | 1,808,494 | 30,882 | \$5.1720 / \$1.1455 | **+\$4.0265 (+77.85%)** |
| **L1** | 97.97 (197/199) | 108 / 26 | 156,183 | 2,022,590 | 40,874 | \$9.2588 / \$1.3850 | **+\$7.8738 (+85.04%)** |
| **5 Coding Tasks (G3–L1)** | **Avg 99.59** | **255 / 109** | **660,389** | **8,759,452** | **135,450** | **\$19.3705 / \$5.3268** | **+\$14.0436 (+72.50%)** |
| **All 7 Tasks (G1–L1)** | **Avg 99.71** | **— / 114** | **701,803** | **8,807,572** | **140,993** | **— / \$5.5414** | — |

- **Large & medium projects deliver the biggest savings:** **Large project (L1, 59 files)** drops from \$9.26 to \$1.39 (**85.04% saved**, even cheaper than unisolated `1.9.6`); **medium open-source project (M2, 15 files)** drops from \$5.17 to \$1.15 (**77.85% saved**, full 73/73), and the 3-stage full-stack app (M1) saves **43.91%** (\$3.65 → \$2.05) with **\$0.00 auxiliary subagent cost** via zero-token CLI background waiting.
- **57.3% fewer host turns, 71.3% fewer output tokens & 81.8% fewer total tokens:** Full `100/100` scores across G1–M2 and `197/199` passed checks on L1.

### 2. Codex CLI Host Cost Comparison (`2.0.x` Isolated · Large -76.54%, Medium -76.02%, 5-Task Avg -62.42%)

| Task | Score (Cases) | Baseline / Plugin Turns | Uncached Input | Cache Read | Output (incl. Thinking) | Baseline / Plugin Cost (USD) | Savings vs. Baseline |
| :--- | :---: | :---: | ---: | ---: | ---: | :---: | ---: |
| **G1** | 100 (1/1) | — / 2 | 7,386 | 29,556 | 432 | — / \$0.0220 | — |
| **G2** | 100 (3/3) | — / 4 | 10,863 | 69,094 | 529 | — / \$0.0339 | — |
| **G3** | 100 (14/14) | 5 / 12 | 26,414 | 356,399 | 3,235 | \$0.0789 / \$0.1208 | -\$0.0419 (-53.09%) |
| **S1** | 100 (852/852) | 13 / 21 | 45,894 | 812,920 | 5,277 | \$0.2280 / \$0.2259 | **+\$0.0021 (+0.94%)** |
| **M1** | 100 (44/44) | 51 / 70 | 180,227 | 6,968,357 | 18,034 | \$1.6856 / \$1.2376 | **+\$0.4480 (+26.58%)** |
| **M2** | 97.5 (71/73) | 88 / 33 | 89,131 | 2,043,390 | 11,769 | \$2.0862 / \$0.5003 | **+\$1.5859 (+76.02%)** |
| **L1** | 95.94 (195/199) | 124 / 48 | 140,167 | 4,452,267 | 19,096 | \$3.9067 / \$0.9165 | **+\$2.9902 (+76.54%)** |
| **5 Coding Tasks (G3–L1)** | **Avg 98.69** | **281 / 184** | **481,833** | **14,633,333** | **57,411** | **\$7.9854 / \$3.0011** | **+\$4.9843 (+62.42%)** |
| **All 7 Tasks (G1–L1)** | **Avg 99.06** | **— / 190** | **500,082** | **14,731,983** | **58,372** | **— / \$3.0571** | — |

- **Large & medium projects deliver strong savings across the board:** **Large project (L1, 59 files)** drops from \$3.91 to \$0.92 (**76.54% saved**), **medium open-source project (M2, 15 files)** drops from \$2.09 to \$0.50 (**76.02% saved**), and the 3-stage full-stack app (**M1**, re-verified on `2.0.1`) drops from \$1.69 to \$1.24 (**26.58% saved**, full 44/44).
- **34.5% fewer host turns, 72.2% fewer output tokens & 65.5% fewer total tokens:** Effective tokens drop by 47.0% and total tokens (including cache) drop from 43.99M to 15.17M, cutting 5-task coding spend by **62.42%** (\$7.99 → \$3.00).
- *Benchmark & scoring note:* Codex **G3** and **M1** reflect fresh `2.0.1` isolated re-runs (with the remaining tasks measured on `2.0.0` under the same rules and baseline). Multi-part benchmark tasks (such as `M2` and `L1`) use **rubric-weighted scoring across functional sub-checks** rather than unweighted `passed / total` case division, which is why `197/199` and `195/199` on `L1` map to weighted scores `97.97` and `95.94`.

### 3. Practical Takeaways

1. **Savings grow with project scale:** In default `isolated` mode on real open-source codebases, **large projects** (59-file Sphinx feature) cut host API bills by **76.5%–85.0%**, and **medium projects** (15-file Sphinx feature) save **76.0%–77.9%**.
2. **Isolated safety vs. shared speed:** Default `isolated` mode protects your source checkout with sealed diff review before three-way merge; switching trusted repos to `shared` mode removes diff-paging overhead for even lower review spend (saving **83%–84%** on M2/L1 in `1.9.6` shared-mode benchmarks).
3. **Edit tiny few-line fixes directly in the host:** Small single-point edits (like G3) carry fixed preflight/review overhead and are fastest to edit directly in the host; multi-file modules, test suites, and refactors are where TaskBridge shines.

---

## Key Capabilities

| Capability | What You Get |
| --- | --- |
| **One-click 3-host integration & startup refresh** | Unified **Host integrations** tab for **Codex**, **Antigravity**, and **Claude Code** to install, update, repair MCP only, or cleanly remove managed integrations (including automatic retirement of untouched legacy Codex `.toml` subagents) while preserving any user edits via SHA-256 content digests. |
| **Reuse DSH native APIs, models & effort** | Select native providers, worker models, and reasoning effort already configured in DSH directly in Execution Settings; API keys never leave DSH. |
| **Isolated workspaces + optional shared mode** | Default `isolated` mode snapshots your repo into `store.git`, reuses isolated execution slots with dependency environments intact, and three-way merges only after `delegate_review(accepted)`. Optional `shared` mode serializes direct edits in your checkout. |
| **Native DSH approval & durable task decisions** | Isolated mode defaults to `danger-full-access` (protected by slot isolation + promotion gate); shared mode defaults to DSH native Auto Review (`auto` + `never`) with explicit per-project trusted full-access opt-in. Scope/design questions persist durably via `delegate_question_answer` / `delegate_decision`. |
| **Structured delivery & verification** | `submit_delivery_report`, verification plans, real-time `apply_patch` observation, paged sealed diffs (`pageFiles` / `pageIndex`), candidate digest anti-drift checks, manual host verification, and idempotent secret redaction. |
| **Tiered silent monitoring & clean lifecycle** | No default total execution cap; runs one local read-only self-check 10 minutes after start, checks in with the host after 40 minutes without a new delivery, deduplicates repeated tool-failure reminders, names isolated workspaces `[TB] <repo>` / `[TB] <task>`, and provides dedicated cleanup for empty workspaces, slots, and review stores. |
| **Optional Agent Teams** | `agentTeams` is off by default and configurable globally or per dispatch; settings auto-save with collapsible **Project Settings (Advanced)**. |

---

## How It Works

### Workspace Modes (`isolated` Default & `shared` Optional)

Both modes require an initialized Git checkout root with at least one commit and can be configured globally or per repository in **Execution Settings → Project Settings (Advanced)**:

- **`isolated` (Default):** Snapshots the authorized Git root (including supported uncommitted edits) into an immutable `store.git`, then runs the Worker in a reusable isolated slot (`[TB] <repo>` workspace, `[TB] <task>` session) with dependency environments preserved. During execution, TaskBridge leaves the source worktree and Git metadata untouched (note that a full-access worker is not OS-confined; a boundary observer watches for unexpected out-of-slot access). Review the sealed Store diff by task ID (never a reused slot). Calling `delegate_review(accepted)` performs a three-way Git merge into your source worktree without staging or committing — confirm `promotion.applied === true`, `reviewPersistence.state === "saved"`, and `reviewPersistence.durable === true` before reporting success. Resume conflicts only when `resumable: true`, preserve files on `needs-attention`, and retry the same acceptance if a post-write receipt failed.
- **`shared` (Optional — use with caution):** Runs directly inside the authorized Git root under an exclusive per-repo lock (different repositories run concurrently), supporting both DSH native Auto Review and legacy restricted `workspace-write` ceilings. Because `shared` mode relies by default on DSH's native Auto Review — whose current capability boundaries can cause false blocks or execution errors on some tool/shell workflows — **the default `isolated` mode is recommended for daily use**; if you specifically need `shared` mode on a fully trusted repo, you can explicitly opt into trusted full access under **Project Settings (Advanced)**. On a dirty checkout, combined preflight returns `submitted: false` with changed paths so the host confirms before submitting; `delegate_review` records the durable review decision without merging.

### Worker Permissions & Durable Host Decisions

DSH handles routine tool risk natively so your flagship host model is never interrupted by noisy shell approvals:

- **Isolated mode (`danger-full-access` + `never`):** Requires `danger-full-access` so builds and test suites run smoothly inside the isolated slot, while your source checkout is protected by slot isolation, boundary observation, and the three-way merge review gate.
- **Shared mode (`auto` + `never`, optional trusted full access):** Defaults to DSH native Auto Review (`auto` + `never`) with four-fact read-back and runtime drift guards; trusted repositories can explicitly opt into `danger-full-access` per project (revocable anytime). Legacy per-project `workspace-write` ceilings stay in effect until explicitly migrated.
- **Durable Host Task Decisions:** Worker business/scope/design questions (`ask_user_question`) and delivery `needsHostDecision` items persist durably on disk and are answered via `delegate_question_answer` (live) or `delegate_decision` (offline) without granting tool permissions. Unresolved decisions or declared `taskScope` violations block acceptance and promotion. See [Worker permissions](docs/worker-permissions.md).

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
Edit tiny single-file tweaks directly in the host. Delegate multi-file features, complex business rules, test suites, and cross-module refactors to TaskBridge — saving **76%–78%** on medium open-source projects and **77%–85%** on large projects in default isolated mode while keeping full architectural review control.

## Host Support

| Host | Status | Integration |
| --- | --- | --- |
| **Codex** | Supported | One-click `skills/dsh-taskbridge/SKILL.md` + mode/reference appendices + private authenticated MCP (auto-retires untouched legacy subagents) |
| **Antigravity** | Supported | One-click self-contained plugin (`plugins/dsh-taskbridge/`: Skill + Wait/Control CLI + Fallback Subagent + private authenticated MCP) |
| **Claude Code** | Supported (`2.0.0+`) | One-click personal skill (`SKILL.md` + mode appendices) + private authenticated MCP; see [Claude Code integration](docs/claude-code.md) |

## Documentation & Feedback

- [Contributing & Developer Guide (ZH)](CONTRIBUTING.md) · [Why 1.9.6 Retired Worktree Isolation & Sandbox Notes (ZH)](docs/worktree-and-sandbox.md)
- [简体中文完整文档](README.zh-CN.md) · [2.0.1 Release Notes (ZH)](docs/releases/2.0.1.zh.md) · [2.0.0 Release Notes (ZH)](docs/releases/2.0.0.zh.md) · [1.9.8 Release Notes (ZH)](docs/releases/1.9.8.zh.md) · [1.9.7 Release Notes (ZH)](docs/releases/1.9.7.zh.md) · [1.9.6 Release Notes (ZH)](docs/releases/1.9.6.zh.md) · [Changelog](CHANGELOG.md)
- [Worker permissions](docs/worker-permissions.md) · [Codex integration](docs/codex-integration.md) · [Antigravity integration](docs/antigravity-integration.md) · [Claude Code integration](docs/claude-code.md) · [Silent waiting](docs/silent-wait.md)
- [Workspace contract](docs/workspace-contract.md) · [Conversation placement](docs/conversation-placement.md) · [Runtime compatibility](docs/runtime-compatibility.md) · [Plugin market](docs/plugin-market.md) · [Upgrade notes](docs/taskbridge-upgrade.md)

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
| Node.js | `>= 24` | Native ESM, `AbortSignal.timeout`, `node --test`. |
| OS | Windows / Linux / macOS | The automated suite runs on Windows and Node 24. Workspace preflight requires Git. |

### 2. Installation Paths (Desktop vs. CLI Web Profile)

DSH installs plugins as profile bundles (`$DSH_HOME/profiles/<name>`). Do not mix Desktop and CLI profile management:

1. **DSH Desktop (Recommended):** Manage installation, updates, and removal exclusively inside **Plugins manager → Add plugin** (`dsh-taskbridge`, or select a local tarball built via `npm pack` → `dsh-taskbridge-2.0.1.tgz`). Never run `dsh plugin` or `npm`/`pnpm` directly against Desktop's reserved profile.
2. **CLI Web Profile (Non-Desktop only):**

```bash
# Install into a CLI profile (e.g., web)
dsh plugin --profile web add ./dsh-taskbridge-2.0.1.tgz && dsh plugin --profile web why dsh-taskbridge

# Launch DSH
dsh --profile web
```

> For isolated testing on CLI profiles, use a disposable profile (`dsh plugin --profile dsh-delegate-try add ./dsh-taskbridge-2.0.1.tgz`) with a temporary `DSH_HOME`.

### 3. Settings & Local Switch

The configuration UI mounts at `plugins.bundle.config` under **Plugins → Installed plugins → dsh-taskbridge**:
- **Local MCP delegation switch:** On by default (toggle off anytime in the authenticated DSH UI). Closing the switch immediately blocks new submissions and requests cancellation of running tasks while keeping read-only status/result queries available.
- **3 tabs** — Execution Settings (with collapsible Project Settings), Task History, and Host Integrations (Codex, Antigravity, Claude Code).

### 4. MCP (`stdio`) Surface & Continuation Rules

`bin/dsh-delegate-mcp.js` (`dsh-delegate-mcp` / `dsh-taskbridge-mcp`) exposes 9 bounded tools: `delegate_status`, `delegate_preflight`, `delegate_submit`, `delegate_wait`, `delegate_result`, `delegate_cancel`, `delegate_question_answer`, `delegate_decision`, and `delegate_review` (legacy `delegate_permission_decide` and `delegate_plan` are retired).

- **Authenticated private loopback discovery:** Connects to TaskBridge's own authenticated private loopback port via `$DSH_HOME/data/dsh-delegate/runtime-endpoint.json` (re-read before every tool call, surviving DSH restarts and port changes without editing host configs; each host uses its own credential).
- **Session continuation (`continueFromTaskId`):** Omitting `continueFromTaskId` always opens a fresh DSH Session. A continuation requires the same authenticated `connectionId`, source repository, and a continuable parent. For an isolated task, the Store supplies the parent candidate if its slot has been reused. To resume a shared task after switching modes, explicitly select `shared`.
- **Host-side planning:** Large goals are decomposed and tracked in the host; TaskBridge executes bounded single-packet deliveries and explicit `continueFromTaskId` follow-ups.
- **Preflight (`delegate_preflight`):** Read-only check returning `isolated` or `shared` for a usable checkout and `block` for an unusable path. On a dirty checkout, combined submission can proceed in isolated mode. In shared mode, inspect the changed paths before resubmitting without `autoPreflight`.

### 5. Codex Runtime Resolution & Ownership Safety

- **Node.js runtime resolution:** When running inside **DSH Desktop (Electron)**, `process.execPath` is `DeepSeek Harness.exe` and is **never** written into Codex `config.toml` as the MCP `command`. Instead, the installer resolves DSH's bundled Node runtime (`<resources>/runtime/primary-runtime/dependencies/node/bin/node.exe` on Windows, or `node` on POSIX), falling back to explicit absolute-file overrides `DSH_NODE_PATH` → `DSH_NODE_EXECUTABLE` → `CODEX_MCP_NODE_PATH`, or failing closed with `MCP_EXECUTABLE_UNRESOLVED`.
- **Digest-verified non-destructive updates:** Managed `skills/dsh-taskbridge/SKILL.md` (plus its co-located mode and reference appendices), retired legacy `agents/dsh-taskbridge.toml`, and `config.toml` `[mcp_servers.dsh-delegate]` entries are only updated or removed when their bytes match known published templates or local ownership records; user-modified files are never overwritten.
- **CLI entry (`dsh-delegate-codex-agent`):**

```bash
node bin/dsh-delegate-codex-agent.js install   # Install/update native skill + MCP entry
node bin/dsh-delegate-codex-agent.js status    # Read-only diagnostics
node bin/dsh-delegate-codex-agent.js repair    # Repair MCP entry only
node bin/dsh-delegate-codex-agent.js remove    # Remove plugin-managed entries only
```

### 6. Out-of-Band Wait & Control CLIs (`dsh-delegate-wait` / `dsh-delegate-control`)

- **`dsh-delegate-wait` (`bin/dsh-delegate-wait.js`):** Read-only background observer (up to 3600s per call) for `<taskId>`, used by Antigravity's managed `bin/wait.*` wrapper for zero-token waiting without hitting MCP tool timeouts.
- **`dsh-delegate-control`:** Supports `status`, `cancel`, `pause-run`, `resume-run`, `reverify`, `reconcile`, and `retire-unconfirmed`. Legacy managed chains are read-only and cannot resume.

## 7.1 Worker Session Permissions (0.1.12+ for DSH 0.2.2)

Before delivering a prompt, TaskBridge applies native DSH session policy and verifies read-back through DSH's own services (upgraded in `2.0.0` to native DSH Auto Review + durable host task decisions):

- **Isolated Full Access (`danger-full-access` + `never`) & Shared Native DSH Auto Review (`auto` + `never`):** Isolated workspace runs default to DSH's native `danger-full-access` preset with `approval/policy = 'never'` (source protected by isolated slots, boundary observer, and three-way merge review). Shared workspace runs default to DSH's native `auto` permission preset (`permissionPresets.set(session, 'auto')`) + `'never'` with four-fact read-back and a constant-time runtime policy guard (`RUN_AUTO_REVIEW_UNAVAILABLE` if unavailable), and can opt into `danger-full-access` per trusted repository via local `runtime-policy.json` (revocable anytime). Legacy per-call `delegate_permission_decide` / `POST /tasks/permission` is retired (`410 PERMISSION_CHANNEL_RETIRED`).
- **Restricted legacy projects (`workspace-write` + `never`):** Projects retaining a legacy `workspace-write` ceiling stay on `workspace-write + never` until explicitly migrated or restored to global settings in **Execution Settings → Project Settings (Advanced)**; ordinary project edits never silently clear legacy limits. Manual JSON config import/export (`exportDocument` / `exportSettings`) is retired in `2.0.0` — back up `<DSH_HOME>/data/dsh-delegate/settings.json` directly before downgrading.
- **Durable Host Decisions & Optional `taskScope`:** Worker task questions (`ask_user_question`) and delivery `needsHostDecision` items persist durably in `<dataDir>/decisions/` and are answered via `delegate_question_answer` (live) or `delegate_decision` (`list`/`get`/`resolve`). Unresolved/corrupted decisions and declared `taskScope` violations block `delegate_review(accepted)` and promotion. See [`docs/worker-permissions.md`](./docs/worker-permissions.md).

### 8. Upgrade, Rollback & Development

```bash
# Upgrade or roll back on a CLI web profile
dsh plugin --profile web add ./dsh-taskbridge-2.0.1.tgz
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
