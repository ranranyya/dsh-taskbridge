# DSH TaskBridge

**Let Codex, Antigravity, and Claude Code focus on architecture planning and final code review while DeepSeek Harness (DSH) codes and tests in safe isolated workspaces — zero source-repo pollution until approved, cutting host model costs by 76%–85% on medium-to-large projects.**

> **Release `2.0.1` · One-click integration for Codex, Antigravity, and Claude Code.**
>
> `2.0.1` fixes the DSH global default `ptc` preset delegation deadlock ([Issue #3](https://github.com/ranranyya/dsh-taskbridge/issues/3) — automatically selects `standard` for new delegated sessions), legacy (`1.9.x` / pre-`2.0.0`) task-record cleanup & stop-proof reconciliation deadlocks, and isolated boundary-observer sibling-prefix misses on top of `2.0.0`: default **isolated workspaces with immutable `store.git` snapshots and three-way Git merge on acceptance**, three-host private loopback transport (**Codex**, **Antigravity**, **Claude Code**), **DSH native permissions** (`danger-full-access` in isolated mode, DSH native Auto Review in shared mode) with durable host task decisions, and unified sidebar naming (`[TB] <repo>` / `[TB] <task>`). See [2.0.1 Release Notes (ZH)](releases/2.0.1.zh.md) and [2.0.0 Release Notes (ZH)](releases/2.0.0.zh.md).

Stay inside **Codex**, **Antigravity**, or **Claude Code** to explore repositories, define module contracts, and review final diffs — while offloading verbose implementation and iterative test-fixing loops to **DeepSeek Harness (DSH)** on your machine:

- **Safe isolation, zero source pollution, review before merge (default `isolated` mode — strongly recommended):** TaskBridge snapshots your authorized Git root (including supported uncommitted drafts) into an immutable `store.git` and runs Workers inside reusable isolated slots with dependency environments preserved. **Your real checkout and Git index stay untouched throughout execution — broken edits or failed experiments never pollute your repo**, and rejected deliveries leave zero trace. Only after your host reviews the sealed diff and test report and calls `delegate_review(accepted)` are changes applied via conflict-safe Git three-way merge, backed by a boundary observer and idempotent secret redaction. *Keeping default `isolated` mode is recommended — `shared` mode relies by default on DSH's native Auto Review, whose capability limits may cause unexpected blocks or execution errors on some commands.*
- **Cuts host model costs by `76%–85%` on medium-to-large projects (default isolated mode):** On real open-source `Sphinx` tasks, **large projects** (59-file feature, L1) save **85.04%** on **Antigravity** (\$9.26 → \$1.39) and **76.54%** on **Codex** (\$3.91 → \$0.92); **medium projects** (15-file feature, M2) save **77.85%** on **Antigravity** (\$5.17 → \$1.15) and **76.02%** on **Codex** (\$2.09 → \$0.50).
- **Silent zero-polling waits & native DSH approval:** Wait up to 60 minutes per call without polling loops, inspect concise delivery reports and paged sealed diffs, let DSH handle routine tool risk natively, and answer only genuine scope/design decisions.

![DSH TaskBridge 2.0 four-layer architecture](./assets/taskbridge-workflow.en.svg)

---

## Benchmarks & Cost Comparison (`2.0.x` Isolated Mode)

We evaluated TaskBridge `2.0.x` (default `isolated` mode with sealed diff review before three-way merge) across 7 end-to-end tasks built on real open-source repositories, comparing **the host model working alone (Baseline)** against **the host delegating implementation to DSH (`deepseek-v4.1-flash`)** on equivalent host API cost and task score:

- **Guardrail checks (G1–G3):** Verifies zero false triggers on ordinary chat (G1), 100% preflight blocking on invalid Git directories (G2), and safe bugfixes in checkouts with uncommitted local edits (G3).
- **Real engineering tasks (S1, M1, M2, L1):** Covers a [croner](https://github.com/Hexagon/croner) feature fix with 852 regression checks (S1), a 3-stage full-stack kanban app with 44 checks (M1), a 15-file [Sphinx](https://github.com/sphinx-doc/sphinx) docstring feature with 73 checks (M2), and a large 59-file Sphinx HTML Builder feature with 199 checks (L1).

### 1. Antigravity Host Cost Comparison (Large -85.04%, Medium -77.85%)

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

- **Large & medium projects deliver the biggest savings:** **Large project (L1, 59 files)** drops from \$9.26 to \$1.39 (**85.04% saved**, even lower than unisolated `1.9.6`); **medium open-source project (M2, 15 files)** drops from \$5.17 to \$1.15 (**77.85% saved**, full 73/73), with **\$0.00 auxiliary subagent cost** via read-only CLI background waiting.
- **57.3% fewer host turns, 71.3% fewer output tokens & 81.8% fewer total tokens:** Full `100/100` scores across G1–M2 and `197/199` on L1.

### 2. Codex CLI Host Cost Comparison (Large -76.54%, Medium -76.02%, 5-Task Avg -62.42%)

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
- *Benchmark & scoring note:* Codex **G3** and **M1** reflect fresh `2.0.1` isolated re-runs (with the remaining tasks measured on `2.0.0` under the same rules and baseline). Multi-part benchmark tasks (such as `M2` and `L1`) use **rubric-weighted scoring across functional sub-checks** rather than unweighted `passed / total` case division, so `197/199` and `195/199` on `L1` map to weighted scores `97.97` and `95.94`.

> *Note on workspace modes:* **The default `isolated` mode is strongly recommended** — it protects your source checkout with sealed-diff review before three-way merge (`76%–85%` saved on medium-to-large repos) and avoids DSH Auto Review blocks. `shared` mode eliminates diff-paging review overhead (`83%–84%` on M2/L1 in `1.9.6`), but its default DSH native Auto Review has capability limits that can cause execution errors on certain commands unless trusted full access is explicitly enabled for a trusted repo.

---

## Why TaskBridge

Frontier reasoning models excel at system design and code review, yet burning their quota on boilerplate implementation and repetitive test debugging gets expensive fast. TaskBridge connects your host and DSH through a four-layer architecture:

- **L1 Host-native zero-polling adapters:**
  - **Codex (Native Skill):** Calls `delegate_*` MCP tools directly in the active session and waits on a single long-running `delegate_wait` chain (up to 3660s), automatically retiring untouched legacy `.toml` subagents.
  - **Antigravity (Self-Contained Plugin):** Uses the local read-only wait wrapper (`bin/wait.*`) for zero-token background waiting without hitting MCP timeouts, with an automatic fallback subagent when no terminal is available.
  - **Claude Code (Personal Skill + MCP):** Shares the same layered dispatch rules and authenticated private loopback MCP channel.
- **L2 Architect-style dispatch core:** Shared rules across all three hosts — split oversized work in the host, define clear contracts and scope boundaries without dictating line-by-line code, and consolidate real review blockers into a single rework pass.
- **L3 Compact bounded MCP protocol (9 tools):** Combined preflight + submission (`autoPreflight`), compact structured delivery summaries, paged sealed diff inspection (`pageFiles` / `pageIndex`), and durable review receipts.
- **L4 Isolated execution & three-way promotion:** Snapshots your repo into `store.git`, reuses isolated execution slots (`[TB] <repo>` / `[TB] <task>`), observes boundaries and verification edits, and applies accepted changes via Git three-way merge with rollback safety.

---

## Key Capabilities

| Capability | What You Get |
| --- | --- |
| **One-click 3-host integration & auto-refresh** | Unified **Host integrations** tab for **Codex**, **Antigravity**, and **Claude Code** to install, update, repair MCP only, or remove managed files while preserving user edits via SHA-256 digests. |
| **Reuse DSH APIs, models & effort** | Select native DSH providers, worker models, and reasoning effort directly in Execution Settings; API keys never leave DSH. |
| **Isolated workspaces + optional shared mode** | Default `isolated` mode preserves dependency environments in reusable slots and merges via three-way Git merge only after review; optional `shared` mode runs directly in your Git root under an exclusive per-repo lock. |
| **Native DSH approval & durable task decisions** | Isolated mode defaults to `danger-full-access` (protected by slot isolation + promotion gate); shared mode defaults to DSH native Auto Review (`auto` + `never`) with explicit per-repo trusted full-access opt-in. Scope/design questions persist durably via `delegate_question_answer` / `delegate_decision`. |
| **Silent monitoring & clean workspace lifecycle** | 10-minute local read-only self-check, 40-minute progress check-in without aborting runs, deduplicated failure alerts, `[TB] <repo>` / `[TB] <task>` naming, and dedicated cleanup for empty workspaces, slots, and review stores. |

---

## Quick Start

### 1. Install in DSH

Open **Plugins → Add plugin** in DSH, install and enable:

```text
dsh-taskbridge
```

> Switch to the official npm registry if a regional mirror lags behind, or install a `.tgz` archive from [GitHub Releases](https://github.com/ranranyya/dsh-taskbridge/releases). Requires Node.js 24+ (automatically resolved without ever writing the desktop GUI executable `DeepSeek Harness.exe`).

### 2. Configure the Worker Model & Workspace Mode

1. Open **Plugins → Installed plugins → dsh-taskbridge → Execution settings** and search the DSH native model list.
2. Pick your worker model, reasoning effort, and global workspace mode (`isolated` recommended, or `shared`).
3. Need per-repo overrides (`shared`, setup commands, carried files, or trusted full access)? Expand **Project Settings (Advanced)**. All changes save automatically.

### 3. Connect Your Host (One Click)

- **Codex:** Open **Host integrations → Codex** and click **Install / update TaskBridge skill**. Start a new Codex session and invoke **`$dsh-taskbridge`** or ask in plain language to *"delegate this to DSH via TaskBridge"*.
- **Antigravity:** Open **Host integrations → Antigravity** and click **Install / update Antigravity plugin** (installed cleanly under `~/.gemini/config/plugins/dsh-taskbridge/`). Ask in plain language (*"Use TaskBridge to have DSH implement..."*) or mention `@[plugin:dsh-taskbridge]`; select **Always Allow** on the first `delegate_*` prompt.
- **Claude Code:** Open **Host integrations → Claude Code** and click **Install / update Claude Code**. Restart or reload Claude Code MCP, then invoke **`/dsh-taskbridge`** or ask in plain language to delegate to DSH via TaskBridge.

### 4. 60-Second Connectivity Check & Dispatch

Confirm **Allow local MCP calls to DSH delegation** is enabled at the top of the settings page (on by default; turn off anytime), then verify connectivity inside any committed Git repository root:

> Use dsh-taskbridge to check the local delegation switch status and run a read-only preflight on this repository without submitting a task.

Once the host returns `enabled: true` and `isolation: "isolated"` (or `"shared"`), dispatch multi-file features, test suites, or refactors and review each sealed delivery before merging.

---

## FAQ

**Does installing TaskBridge send ordinary chat or code questions to DSH?**
No. Both the local delegation switch AND an explicit assignment of a Git-repository coding or verification task are required. Ordinary Q&A is answered directly in your host.

**Will updates overwrite my edits to `SKILL.md` or managed scripts?**
No. Ownership is verified by SHA-256 file digests; customized files are preserved verbatim. Use **Repair MCP only** to update just the MCP connection.

**When should I delegate vs. edit directly in the host?**
Make tiny few-line fixes (like G3) directly in the host. Delegate medium-to-large features, test suites, and cross-module refactors to TaskBridge to save **76%–78%** on medium open-source projects and **77%–85%** on large projects in default isolated mode while keeping full review control.

## Host Support

| Host | Status | Integration |
| --- | --- | --- |
| **Codex** | Supported | One-click native skill (`SKILL.md` + mode/reference appendices) + private authenticated MCP |
| **Antigravity** | Supported | One-click self-contained plugin (Skill + Wait/Control CLI + Fallback Subagent + private authenticated MCP) |
| **Claude Code** | Supported (`2.0.0+`) | One-click personal skill (`SKILL.md` + mode appendices) + private authenticated MCP |

## Documentation & Feedback

- [2.0.1 Release Notes (ZH)](releases/2.0.1.zh.md) · [2.0.0 Release Notes (ZH)](releases/2.0.0.zh.md) · [1.9.8 Release Notes (ZH)](releases/1.9.8.zh.md) · [Changelog](../CHANGELOG.md)
- [Codex integration](codex-integration.md) · [Antigravity integration](antigravity-integration.md) · [Claude Code integration](claude-code.md)
- [Worker permissions](worker-permissions.md) · [Silent waiting](silent-wait.md) · [Workspace contract](workspace-contract.md) · [Conversation placement](conversation-placement.md)
- [Runtime compatibility](runtime-compatibility.md) · [Plugin market](plugin-market.md) · [Upgrade notes](taskbridge-upgrade.md)

Report issues or suggestions on [GitHub Issues](https://github.com/ranranyya/dsh-taskbridge/issues) with your plugin version and redacted diagnostics (never include API keys).

## License

[MIT](../LICENSE)
