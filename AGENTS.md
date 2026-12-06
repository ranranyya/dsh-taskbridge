# Repository & Execution Rules

This repository builds **DSH TaskBridge** (`dsh-taskbridge`). Human contributors and AI coding agents working in this checkout must follow the conventions below (see [`CONTRIBUTING.md`](./CONTRIBUTING.md) for the full developer guide).

For delegated DSH worker runs inside this repository: implement only the assigned work unit and adhere to [`docs/SPEC.md`](./docs/SPEC.md). Do not delegate recursively or spawn subagents, do not modify installed DSH profiles, user credentials, or external repositories, and do not commit or push unless explicitly instructed. Preserve concurrent uncommitted edits when present, and report changed files, executed checks, and any remaining limitations.

## Architecture, Build & Hygiene Conventions

- **Host integrations (single source of truth):** Edit `integrations/core/` and `integrations/adapters/` only, then run `npm run build:integrations` to generate `integrations/targets/{codex,antigravity}/` (`npm run check:integrations` verifies byte-for-byte sync). Never hand-edit `integrations/targets/**` or recreate top-level `codex/` or `antigravity/` directories.
- **Client bundle sync:** After editing `src/client/**`, run `npm run build:client` to rebuild `lib/client.js` (`npm run check:client` verifies sync).
- **Installer template hash rule:** When building local `test` / `preview` candidate tarballs, **never** append temporary candidate digests to `src/codex/installer.js` or `src/antigravity/installer.js`. Consecutive local test installs are handled automatically by `$DSH_HOME/data/dsh-delegate/*-ownership` ledgers; only officially published release digests are registered on subsequent version upgrades.
- **Shared-workspace design (no legacy worktree copy/sync):** `1.9.6+` executes directly in the authorized Git checkout root under an exclusive per-repo lock rather than detached `git worktree` copies; read [`docs/worktree-and-sandbox.md`](./docs/worktree-and-sandbox.md) before proposing workspace isolation changes.
- **Root & secret hygiene:** Maintain `package-lock.json` only (`npm ci`, no `pnpm-lock.yaml`). Never place scratch probes (`.probe-*`), handoff notes, credentials, or machine-local user paths (`C:\Users\...`) in tracked or packed files (`npm test` and `npm run pack:dry` enforce this).
