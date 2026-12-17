# Coordinator & Contributor Acceptance Checklist (2.0)

Automated coverage lives in `tests/*.test.js` (`npm test`), `npm run check:integrations`, `npm run check:client`, and `npm run pack:dry`. Independent code review and acceptance must verify real diffs and executed check outputs — worker self-claims alone are delivery evidence, not host acceptance.

## Required Verification Gates

- **Fresh install & switch gate (`tests/entry.test.js`, `tests/http.test.js`, `tests/mcp.test.js`):**
  Delegation starts **OFF**; while **OFF**, `delegate_submit` and `delegate_permission_decide` fail closed with `DELEGATION_DISABLED` (creating no native agent and issuing no model call), whereas read-only status, preflight, result reads, and cancellation remain available. Loopback and origin/CSRF fences reject unauthorized mutations.
- **Explicit model routing (`tests/routing.test.js`, `tests/engine.test.js`):**
  Selected provider, model, and reasoning effort reach the native agent verbatim; missing providers, unsupported effort levels, or unavailable models fail closed without falling back to Harness defaults. Active runs retain their frozen admission snapshot.
- **Workspace preflight and locking** (`tests/preflight.test.js`, `tests/concurrent-isolation.test.js`, `tests/placement-engine-gates.test.js`)
  Reject uninitialized roots and subdirectories. Under default `isolated`, a supported dirty root can be submitted directly with `danger-full-access`. A restricted project must fail before creating a Store. Explicit `shared` edits the source under an exclusive lease. On a dirty shared checkout `autoPreflight: true` returns `submitted: false`.
- **Review and recovery** (`tests/placement-promote.test.js`, `tests/placement-test2.test.js`, `tests/placement-test3.test.js`)
  Match the Store diff to the original task after slot reuse. Reject missing seals and mismatched checks. Verify late saves, conflict rework, blocked cleanup and restart recovery. Require `reviewPersistence.state === "saved"` and `reviewPersistence.durable === true` in both modes. Also require `promotion.applied === true` in isolated mode. See the [state diagram](./placement-lifecycle.md).
- **Worker sandbox modes, permission bridge & exit restore (`tests/sandbox.test.js`, `tests/permissions.test.js`, `tests/permission-policy.test.js`):**
  Admission writes and reads back `sandbox/mode` (`danger-full-access` default or `workspace-write`, honoring three-state per-project overrides and continuation ceilings) and `approval/policy`, restoring `workspace-write` + `never` on completion, error, or cancellation. `allow-once` requires a complete, byte-verified Session-log `tool/call` fingerprint; `task-command` reuse invalidates immediately when referenced workspace files or configs change.
- **Verification gates, candidate digests & `start-run` pipelines (`tests/delivery-snapshot.test.js`, `tests/engine.test.js`):**
  `verificationPlan` checks bind to exact candidate content digests, filter OS Temp scratch probes, detect piped exit-code masking, and prevent stage handoff or final acceptance when files drift after tests ran. Inspect the persisted review decision separately from `awaiting-host-review`. The final candidate must pass the original checks after every managed conflict continuation.
- **Host integration layering & installer ownership (`tests/integrations-layering.test.js`, `tests/codex-integration.test.js`, `tests/antigravity-integration.test.js`):**
  Generated files under `integrations/targets/{codex,antigravity,claude-code}/` match `integrations/core/` + `integrations/adapters/` byte-for-byte. Installers never write `DeepSeek Harness.exe` as an MCP command, never overwrite user-edited files, and never carry temporary `test` / `preview` template hashes in source.
- **Secret & package hygiene (`tests/credentials.test.js`, `tests/config.test.js`, `tests/package.test.js`):**
  No credentials, tokens, `node_modules`, test files, scratch probes, or machine-local user paths (`C:\Users\...`) appear in responses, logs, job history, or `npm pack --dry-run` outputs.

## Live host acceptance before a stable release

Use a disposable Git repository with one commit. Record each host and build, package SHA-256, task IDs, preflight result, check outputs, final receipt and remaining changes. Record an unavailable host as pending. A local test harness or MCP handshake alone cannot certify a live session.

| Scenario | Expected result on Codex, Antigravity and Claude Code |
|---|---|
| Isolated task with unrelated uncommitted edits | Preflight permits a supported root. Verify that task execution leaves the source and index unchanged. Inspect the sealed diff by ID after slot reuse. |
| Acceptance after a non-overlapping save | Preserve the save. Confirm the merged content, durable receipt and unchanged index. |
| Overlapping edits, then another conflict | Confirm no partial landing. Resume from the pinned origin, rework if needed and verify the original checks on the final child. |
| Revoke full access before drift verification | No new host check starts. Restore access before retrying. Verify that a failed check leaves the source intact. |
| Restart during review and cleanup | Reconcile the same transaction, preserve any recoverable user edits and refuse deletion while recovery is outstanding. |
| Shared task with an existing edit | Confirm the changed paths before explicit submit. Verify direct edits, exclusive execution and a durable review without another writeback. |

Before release, record the results separately from automated CI and benchmark results.
