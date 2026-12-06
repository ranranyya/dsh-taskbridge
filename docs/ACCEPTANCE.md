# Coordinator & Contributor Acceptance Checklist (1.9.6+)

Automated coverage lives in `tests/*.test.js` (`npm test`), `npm run check:integrations`, `npm run check:client`, and `npm run pack:dry`. Independent code review and acceptance must verify real diffs and executed check outputs — worker self-claims alone are delivery evidence, not host acceptance.

## Required Verification Gates

- **Fresh install & switch gate (`tests/entry.test.js`, `tests/http.test.js`, `tests/mcp.test.js`):**
  Delegation starts **OFF**; while **OFF**, `delegate_submit` and `delegate_permission_decide` fail closed with `DELEGATION_DISABLED` (creating no native agent and issuing no model call), whereas read-only status, preflight, result reads, and cancellation remain available. Loopback and origin/CSRF fences reject unauthorized mutations.
- **Explicit model routing (`tests/routing.test.js`, `tests/engine.test.js`):**
  Selected provider, model, and reasoning effort reach the native agent verbatim; missing providers, unsupported effort levels, or unavailable models fail closed without falling back to Harness defaults. Active runs retain their frozen admission snapshot.
- **Shared workspace & exclusive locking (`tests/preflight.test.js`, `tests/audit.test.js`, `tests/locks.test.js`):**
  Only initialized Git repository roots (`git rev-parse --show-toplevel` with `>= 1` commit) pass preflight (`isolation: "shared"`). Concurrent tasks against the same repository root serialize or refuse with `JOB_WORKSPACE_BUSY`, while separate repositories can run in parallel. `autoPreflight: true` stops with `submitted: false` on dirty checkouts instead of mutating uncommitted work silently.
- **Worker sandbox modes, permission bridge & exit restore (`tests/sandbox.test.js`, `tests/permissions.test.js`, `tests/permission-policy.test.js`):**
  Admission writes and reads back `sandbox/mode` (`danger-full-access` default or `workspace-write`, honoring three-state per-project overrides and continuation ceilings) and `approval/policy`, restoring `workspace-write` + `never` on completion, error, or cancellation. `allow-once` requires a complete, byte-verified Session-log `tool/call` fingerprint; `task-command` reuse invalidates immediately when referenced workspace files or configs change.
- **Verification gates, candidate digests & `start-run` pipelines (`tests/delivery-snapshot.test.js`, `tests/engine.test.js`):**
  `verificationPlan` checks bind to exact candidate content digests, filter OS Temp scratch probes, detect piped exit-code masking, and prevent stage handoff or final acceptance when files drift after tests ran. Completed runs stay `awaiting-host-review` until `delegate_review` persists `accepted` or `changes-requested`.
- **Host integration layering & installer ownership (`tests/integrations-layering.test.js`, `tests/codex-integration.test.js`, `tests/antigravity-integration.test.js`):**
  Generated files under `integrations/targets/{codex,antigravity}/` match `integrations/core/` + `integrations/adapters/` byte-for-byte. Installers never write `DeepSeek Harness.exe` as an MCP command, never overwrite user-edited files, and never carry temporary `test` / `preview` template hashes in source.
- **Secret & package hygiene (`tests/credentials.test.js`, `tests/config.test.js`, `tests/package.test.js`):**
  No credentials, tokens, `node_modules`, test files, scratch probes, or machine-local user paths (`C:\Users\...`) appear in responses, logs, job history, or `npm pack --dry-run` outputs.
