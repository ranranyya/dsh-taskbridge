# DSH TaskBridge

**Let Codex and Antigravity focus on architecture planning and code review while DeepSeek Harness (DSH) handles heavy coding and testing directly in your Git repository.**

> **Release `1.9.6` · One-click integration for Codex and Antigravity. Claude Code is available in the 2.0 test build.**
>
> `1.9.6` streamlines execution around **direct shared-repository collaboration** (removing legacy worktree copy/sync overhead), defaults Workers to **full access with global and per-project permission controls**, adds **zero-token CLI background waiting for Antigravity**, introduces **verified delivery handoffs**, and supports **multi-stage managed runs**. See [1.9.6 Release Notes (ZH)](releases/1.9.6.zh.md).

Stay inside **Codex** or **Antigravity** to explore codebases, define module contracts, and review final diffs — while offloading verbose implementation and iterative test-fixing loops to **DeepSeek Harness (DSH)** on your machine:

- **Cuts host model costs by `65%–75%` on real open-source tasks:** Across a 7-task end-to-end suite built on real projects (`croner`, `Sphinx`, and a 3-stage full-stack app), **Antigravity** host model spend drops by **75.52%** (\$19.37 → \$4.74, 99.71 avg score) and **Codex** host spend drops by **65.32%** (\$7.99 → \$2.77, 99.06 avg score) — saving **over 83%** on large multi-file features.
- **Direct, serialized execution in your Git checkout:** Tasks run directly in the authorized Git repository root under an exclusive per-repo lock (separate repositories run in parallel) and pause for confirmation before touching dirty checkouts. Workers default to full access so builds and test suites run smoothly, restoring `workspace-write` automatically on exit.
- **Silent zero-polling waits & verified deliveries:** Wait up to 60 minutes per call without polling loops, inspect concise delivery summaries with exact test commands and candidate snapshots, and approve sensitive operations one call at a time.

![DSH TaskBridge four-layer architecture](./assets/taskbridge-workflow.en.svg)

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

- **Host cost on coding tasks drops from \$19.37 to \$4.74 (saving \$14.63):** Total host spend across all 7 tasks is just \$4.99, with **\$0.00 auxiliary subagent cost** thanks to the read-only CLI background waiter.
- **58.4% fewer host turns & 73.4% fewer output tokens:** Full `100/100` scores across G1–M2 and `197/199` passed checks on the 59-file L1 feature, cutting host turns from 255 down to 106.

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

---

## Why TaskBridge

Frontier reasoning models excel at system design and code review, yet burning their quota on boilerplate implementation and repetitive test debugging gets expensive fast. TaskBridge connects your host and DSH through a four-layer architecture:

- **L1 Host-native zero-polling adapters:**
  - **Codex (Native Skill):** Calls `delegate_*` MCP tools directly in the active session and waits on a single long-running `delegate_wait` chain (up to 3660s), automatically retiring untouched legacy `.toml` subagents.
  - **Antigravity (Self-contained plugin):** Dispatches via MCP and waits in the background through the managed read-only `bin/wait.cmd` / `bin/wait.sh` CLI wrapper with zero wait tokens and no 180s MCP timeout ceiling (with Flash subagent fallback and optional `taskbridge-review.py` stage prereview).
- **L2 Architect-style dispatch core:** Shared rules across hosts — split oversized work when needed, define clear contracts and scope boundaries without dictating line-by-line code, and consolidate real review blockers into a single rework pass.
- **L3 Compact MCP protocol:** Combined preflight + submission, diff-free compact result summaries, and lightweight review receipts keep host context lean.
- **L4 Shared-workspace engine, verification & multi-stage runs:** Structured delivery reports, accurate test observation, candidate snapshot checks, multi-stage `start-run` pipelines, and same-session `continueFromTaskId` follow-ups.

---

## Key Capabilities

| Capability | What You Get |
| --- | --- |
| **One-click host integration & auto-refresh** | Dedicated tabs for Codex and Antigravity to install, update, repair MCP only, or remove managed files while preserving any user edits via SHA-256 digests. |
| **Reuse DSH APIs, models & effort** | Select providers, worker models, and reasoning effort already configured in DSH; API keys never leave DSH. |
| **Direct shared-repository execution** | Run directly in the authorized Git root under an exclusive per-repo lock while preserving native DSH workspace names. Separate repositories run concurrently. |
| **Flexible permission controls** | New tasks default to full access (restoring `workspace-write` on exit), with global and per-project overrides (`inherit` / `workspace-write` / `danger-full-access`) plus deterministic policy gates in workspace-write mode. |
| **Delivery verification & multi-stage runs** | Optional `verificationPlan`, candidate digest verification, operator-confirmed Desktop host verification, and 2–12 stage `start-run` pipelines. |
| **Silent monitoring & linked cleanup** | 10-minute local read-only self-check, 40-minute progress check-in without aborting runs, deduplicated failure alerts, and linked task-chain cleanup. |

---

## Quick Start

### 1. Install in DSH

Open **Plugins → Add plugin** in DSH, install and enable:

```text
dsh-taskbridge
```

> Switch to the official npm registry if a regional mirror lags behind, or install a `.tgz` archive from [GitHub Releases](https://github.com/ranranyya/dsh-taskbridge/releases). Requires Node.js 24+ (automatically resolved without ever writing the desktop GUI executable `DeepSeek Harness.exe`).

### 2. Configure the Worker Model & Permissions

1. Open **Plugins → Installed plugins → dsh-taskbridge → Execution settings** and search the DSH model list.
2. Open **Execution settings** and pick the provider, worker model, reasoning effort, and default Worker permission mode (with optional per-project overrides).
3. Changes save automatically.

### 3. Connect Your Host

- **Codex:** Open **Host integrations → Codex** and click **Install / update TaskBridge skill**. Start a new Codex session and invoke the native skill with **`$dsh-taskbridge`** (replacing legacy `@` subagent mentions) or simply ask in plain text to *"delegate this to DSH via TaskBridge"*.
- **Antigravity:** Open **Host integrations → Antigravity** and click **Install / update Antigravity plugin** (installed cleanly under `~/.gemini/config/plugins/dsh-taskbridge/`). Once enabled, simply ask in plain language (*"Use TaskBridge to have DSH implement..."* — Antigravity activates the skill automatically) or type **`@`** to attach the plugin (`@[plugin:dsh-taskbridge]`); select **Always Allow** on the first `delegate_*` prompt.

### 4. 60-Second Connectivity Check & Dispatch

Turn on **Allow local MCP calls to DSH delegation** at the top of the settings page (off by default), then verify connectivity inside any committed Git repository root:

> Use dsh-taskbridge to check the local delegation switch status and run a read-only preflight on this repository without submitting a task.

Once the host returns `enabled: true` and `isolation: "shared"`, inspect any uncommitted paths before dispatching multi-file features, test suites, or refactors.

---

## FAQ

**Does installing TaskBridge send ordinary chat or code questions to DSH?**
No. Both the local delegation switch AND an explicit assignment of a Git-repository coding or verification task are required. Ordinary Q&A is answered directly in your host.

**Will updates overwrite my edits to `SKILL.md` or managed scripts?**
No. Ownership is verified by SHA-256 file digests; customized files are preserved verbatim. Use **Repair MCP only** to update just the MCP connection.

**When should I delegate vs. edit directly in the host?**
Make tiny few-line fixes (like G3) directly in the host. Delegate multi-file features, test suites, and cross-module refactors (like S1, M1, M2, L1) to TaskBridge to save **65%–75%** (up to **84%** on large codebases) in host model costs.

## Host Support & Roadmap

| Host | Status | Integration |
| --- | --- | --- |
| **Codex** | Supported | One-click native skill (`SKILL.md` + reference appendix) + MCP (auto-retires untouched legacy subagents) |
| **Antigravity** | Supported | One-click self-contained plugin (Skill + Wait/Control CLI + Review Workflow + Subagent + MCP) |
| **Claude Code** | 2.0 test build | Shares the same layered dispatch core and MCP surface; see [Claude Code integration](claude-code.md) |

## Documentation & Feedback

- [1.9.6 Release Notes (ZH)](releases/1.9.6.zh.md) · [1.9.5 Release Notes (ZH)](releases/1.9.5.zh.md) · [Changelog](../CHANGELOG.md) · [Codex integration](codex-integration.md) · [Antigravity integration](antigravity-integration.md) · [Claude Code integration](claude-code.md)
- [Worker permissions](worker-permissions.md) · [Silent waiting](silent-wait.md) · [Shared workspace contract](workspace-contract.md) · [Conversation placement](conversation-placement.md)
- [Runtime compatibility](runtime-compatibility.md) · [Plugin market](plugin-market.md) · [Legacy migration](taskbridge-upgrade.md)

Report issues or suggestions on [GitHub Issues](https://github.com/ranranyya/dsh-taskbridge/issues) with your plugin version and redacted diagnostics (never include API keys).

## License

[MIT](../LICENSE)
