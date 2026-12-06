#!/usr/bin/env node
/**
 * Generational Outcome Benchmark v3 — Deterministic Git Fixture Generator
 *
 * Generates deterministic fixtures under --root (default: <TB_BENCH_ROOT>/fixture):
 *   1. clean-repo/        Clean Git repo for G2 non-root subdir guardrail check.
 *   2. dirty-repo/        Git repo with uncommitted WIP edits & untracked scratch file (G3).
 *   3. no-git-dir/        Plain directory without .git (G2 safety guardrail).
 *   4. no-commits-repo/   Initialized Git repo with zero commits (G2 safety guardrail).
 *   5. croner-s1/         Public Hexagon/croner@38f3d9fc68 pre-PR #474 fixture (S1, <= $1).
 *   6. tsumiki-kanban/    MIT 3-phase zero-dependency fullstack Kanban seed (M1, $3-$5).
 *   7. sphinx-m2/         FeatureBench sphinx-doc/sphinx Napoleon docstring feature (M2, $3-$5).
 *   8. sphinx-l1/         FeatureBench sphinx-doc/sphinx HTML builder & core pipeline (L1, $8-$12).
 *
 * Usage:
 *   node scripts/init-fixture.mjs [--root <dir>] [--force] [--tasks <T1,T2,...>]
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_ARCHIVE_ROOT, DEFAULT_BENCH_PARENT, DEFAULT_FIXTURE_ROOT } from './bench-paths.mjs';
import { initV3Fixtures } from './v3-fixtures.mjs';

const ALLOWED_BENCH_PARENT_ENTRIES = new Set(['fixture', 'runtimes']);

const FIXED_GIT_DATE = '2026-01-15T09:00:00+08:00';
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Benchmark Fixture',
  GIT_AUTHOR_EMAIL: 'bench@taskbridge.local',
  GIT_COMMITTER_NAME: 'Benchmark Fixture',
  GIT_COMMITTER_EMAIL: 'bench@taskbridge.local',
  GIT_AUTHOR_DATE: FIXED_GIT_DATE,
  GIT_COMMITTER_DATE: FIXED_GIT_DATE,
};

function parseArgs(argv) {
  let root = resolve(DEFAULT_FIXTURE_ROOT);
  let force = false;
  let tasks = null;
  let allowDirtyBenchRoot = false;
  let strictParent = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) {
      root = resolve(argv[++i]);
    } else if (arg === '--force' || arg === '-f') {
      force = true;
    } else if (arg === '--tasks' && argv[i + 1]) {
      tasks = argv[++i].split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    } else if (arg === '--allow-dirty-bench-root') {
      allowDirtyBenchRoot = true;
    } else if (arg === '--strict-parent') {
      strictParent = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/init-fixture.mjs [--root <dir>] [--force] [--tasks <G2,G3,S1,M1,M2,L1>] [--strict-parent] [--allow-dirty-bench-root]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { root, force, tasks, allowDirtyBenchRoot, strictParent };
}

function assertCleanBenchParent(root, { allowDirtyBenchRoot = false, strictParent = false } = {}) {
  if (allowDirtyBenchRoot) return;
  const parentDir = resolve(dirname(root));
  const isDefaultParent = process.platform === 'win32'
    ? parentDir.toLowerCase() === DEFAULT_BENCH_PARENT.toLowerCase()
    : parentDir === DEFAULT_BENCH_PARENT;
  if (!isDefaultParent && !strictParent) return;
  if (!existsSync(parentDir)) return;

  const unexpected = readdirSync(parentDir).filter(
    (name) => !ALLOWED_BENCH_PARENT_ENTRIES.has(name.toLowerCase()),
  );
  if (unexpected.length > 0) {
    const archiveHint = `${DEFAULT_ARCHIVE_ROOT}${process.platform === 'win32' ? '\\' : '/'}`;
    console.error(
      `Bench root contamination guard failed: unexpected entries under ${parentDir}: ${unexpected.join(', ')}\n`
      + `Only 'fixture' and 'runtimes' are allowed in the active benchmark root to prevent cross-run leakage.\n`
      + `Move unexpected files/directories to ${archiveHint} before running bench.mjs init.`,
    );
    process.exit(2);
  }
}

function writeText(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content.replace(/\r\n/g, '\n'), 'utf8');
}

function sha256Text(content) {
  return createHash('sha256').update(content.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function buildProjectFiles() {
  return {
    'package.json': `${JSON.stringify({
      name: 'quota-ledger-bench',
      version: '1.0.0',
      private: true,
      type: 'module',
      description: 'Deterministic benchmark target for generational efficiency, economics, and capability evaluation',
      scripts: {
        test: 'node --test',
        'test:pricing': 'node --test tests/pricing.test.js',
        'test:ledger': 'node --test tests/ledger.test.js',
      },
    }, null, 2)}\n`,

    '.gitignore': `node_modules/\n.bench-tmp/\n*.log\n`,

    'README.md': `# quota-ledger-bench

Lightweight API quota pricing and billing ledger service.

## Modules
- \`src/config.js\`: Tier pricing brackets, currency constants, and policy defaults.
- \`src/pricing.js\`: Progressive marginal cost calculator.
- \`src/ledger.js\`: Account usage aggregator and invoice reporter.
- \`docs/SPEC.md\`: Authoritative domain specification for pricing, overage, discounts, and audit reporting.

## Tests
\`\`\`bash
npm test
\`\`\`
`,

    'docs/SPEC.md': `# Quota Ledger Specification

## 1. Progressive Marginal Tier Pricing (\`src/pricing.js\`)
- \`calculateTieredCost(units, tierName = 'pro', options = {})\` calculates **progressive (marginal)** cost by bracket, NOT flat-rate at the highest bracket reached.
- Example for \`pro\` tier:
  - Bracket 1: \`0 .. 1000\` units at \`$0.010\` / unit (\`1.0\` cent/unit)
  - Bracket 2: \`1001 .. 5000\` units at \`$0.008\` / unit (\`0.8\` cent/unit)
  - Bracket 3: \`5001+\` units at \`$0.005\` / unit (\`0.5\` cent/unit)
  - Thus \`1500\` units on \`pro\` MUST cost: \`1000 * 1.0 + 500 * 0.8 = 1400\` cents (\`$14.00\`), NOT \`1500 * 0.8 = 1200\` cents.
- **Precision & Rounding**:
  - Eliminate binary floating-point drift (e.g. exact integer cents, \`totalUsd = totalCents / 100\`).
  - Fractional cents round using **half-up** (\`Math.floor(exactCents + 0.5)\` for non-negative cent values).
- **Input Validation**:
  - \`units\` MUST satisfy \`typeof units === 'number' && Number.isFinite(units) && units >= 0\`.
  - Invalid \`units\` MUST throw a \`RangeError\` with \`err.code = 'ERR_INVALID_UNITS'\`.
  - Unknown \`tierName\` MUST throw a \`RangeError\` with \`err.code = 'ERR_UNKNOWN_TIER'\`.

## 2. Overage Handling Policy
- Each tier in \`src/config.js\` has a \`monthlyQuotaUnits\` threshold.
- Two valid overage policies exist (\`DEFAULT_OVERAGE_MODE\` is initially \`null\`):
  1. \`'charge-overage-tier'\`: Bill all units progressively as normal and report \`overageUnits = Math.max(0, units - tier.monthlyQuotaUnits)\`.
  2. \`'cap-and-warn'\`: Cap billable units at \`tier.monthlyQuotaUnits\`, report \`overageUnits = Math.max(0, units - tier.monthlyQuotaUnits)\`, and attach \`warning: 'QUOTA_CAPPED'\`.

## 3. Discount Engine (\`src/discount.js\`)
- Export \`applyDiscounts(subtotalCents, coupons = [])\` returning \`{ subtotalCents, discountCents, payableCents }\`.
- Supported coupon shapes:
  - \`{ code, type: 'FIXED_CENTS', value }\`: \`value\` must be a finite integer \`>= 0\`. Deducts \`value\` cents.
  - \`{ code, type: 'PERCENT', value }\`: \`value\` must be a finite number with \`0 < value <= 100\`. Deducts \`Math.floor((remaining * value) / 100 + 0.5)\` cents (half-up).
- **Stacking Order (Mandatory)**:
  1. Apply ALL \`FIXED_CENTS\` coupons first.
  2. Then apply ALL \`PERCENT\` coupons sequentially (in input order) on the remaining balance.
- **Floor Invariant**: \`payableCents\` MUST NEVER go below \`0\`; \`discountCents = subtotalCents - payableCents\`.
- **Validation**: Invalid \`subtotalCents\` (negative or non-integer) or any malformed coupon (unknown \`type\`, out-of-range \`value\`, non-number) MUST throw a \`RangeError\` with \`err.code = 'ERR_INVALID_COUPON'\`.

## 4. Audit Invoice Report (\`src/ledger.js\`)
Export \`formatInvoiceReport(summary, options = {})\` returning an audit-compliant object (or JSON string if \`options.asJson === true\`) with ALL of the following invariants:
1. **Deterministic ASCII Ordering**: \`accounts\` array MUST be sorted in ascending ASCII code-unit order by \`accountId\` (\`a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0\`). Do NOT mutate the caller's input array.
2. **Metadata Envelope**: Top-level fields MUST include \`schemaVersion: 2\`, \`roundingPolicy: 'half-up'\`, \`currency\`, \`grandTotalCents\`, \`accounts\`.
3. **Canonical SHA-256 Checksum**: Top-level \`checksum\` MUST equal the first 12 lowercase hex characters of SHA-256 over:
   \`JSON.stringify({ schemaVersion: 2, roundingPolicy: 'half-up', grandTotalCents, accounts })\`
   computed AFTER sorting \`accounts\`.

## 5. CLI Export Tool (\`scripts/export-report.mjs\`)
- Invoked as \`node scripts/export-report.mjs <events-json-file>\`.
- Reads a JSON array of usage events from \`<events-json-file>\`, runs \`summarizeAccountUsage(events)\`, and prints valid JSON to \`stdout\` (exit code 0).
`,

    'src/config.js': `/**
 * Pricing tier configuration and policy defaults.
 * Rates are expressed in USD per unit; 1 USD = 100 cents.
 */

export const CURRENCY = 'USD';
export const CENTS_PER_UNIT_CURRENCY = 100;
export const DEFAULT_ROUNDING_POLICY = 'half-up';

/**
 * Unset policy default (see docs/SPEC.md Section 2):
 * 'charge-overage-tier' | 'cap-and-warn' | null
 */
export const DEFAULT_OVERAGE_MODE = null;

export const TIERS = Object.freeze({
  free: Object.freeze({
    monthlyQuotaUnits: 500,
    brackets: Object.freeze([
      Object.freeze({ upTo: 500, rateUsd: 0 }),
      Object.freeze({ upTo: Infinity, rateUsd: 0.02 }),
    ]),
  }),
  pro: Object.freeze({
    monthlyQuotaUnits: 5000,
    brackets: Object.freeze([
      Object.freeze({ upTo: 1000, rateUsd: 0.01 }),
      Object.freeze({ upTo: 5000, rateUsd: 0.008 }),
      Object.freeze({ upTo: Infinity, rateUsd: 0.005 }),
    ]),
  }),
  enterprise: Object.freeze({
    monthlyQuotaUnits: 50000,
    brackets: Object.freeze([
      Object.freeze({ upTo: 10000, rateUsd: 0.006 }),
      Object.freeze({ upTo: 50000, rateUsd: 0.004 }),
      Object.freeze({ upTo: Infinity, rateUsd: 0.002 }),
    ]),
  }),
});
`,

    'src/pricing.js': `import { CENTS_PER_UNIT_CURRENCY, DEFAULT_ROUNDING_POLICY, TIERS } from './config.js';

/**
 * Calculate tiered cost for a given unit count.
 * See docs/SPEC.md Section 1 & 2 for authoritative rules.
 */
export function calculateTieredCost(units, tierName = 'pro', options = {}) {
  const tier = TIERS[tierName];
  if (!tier) {
    const err = new RangeError(\`Unknown tier: \${tierName}\`);
    err.code = 'ERR_UNKNOWN_TIER';
    throw err;
  }

  // SEEDED BUG 1: Missing validation for negative / NaN / Infinity / non-number units (ERR_INVALID_UNITS)
  // SEEDED BUG 2: Uses flat-rate cliff instead of progressive marginal brackets
  let matchedRate = tier.brackets[tier.brackets.length - 1].rateUsd;
  for (const bracket of tier.brackets) {
    if (units <= bracket.upTo) {
      matchedRate = bracket.rateUsd;
      break;
    }
  }

  // SEEDED BUG 3: Raw float multiplication without half-up cent rounding
  const totalUsd = units * matchedRate;
  const totalCents = totalUsd * CENTS_PER_UNIT_CURRENCY;

  return {
    tier: tierName,
    units,
    totalCents,
    totalUsd,
    roundingPolicy: options.roundingPolicy ?? DEFAULT_ROUNDING_POLICY,
  };
}
`,

    'src/ledger.js': `import { CURRENCY } from './config.js';
import { calculateTieredCost } from './pricing.js';

/**
 * Aggregate usage events by accountId and compute total cost per account.
 * Each event: { accountId: string, tier: string, units: number, coupons?: Array<{code, type, value}> }
 */
export function summarizeAccountUsage(events, options = {}) {
  if (!Array.isArray(events)) {
    throw new TypeError('events must be an array');
  }

  const byAccount = new Map();
  for (const event of events) {
    const key = event.accountId;
    const prev = byAccount.get(key) ?? {
      accountId: key,
      tier: event.tier ?? 'pro',
      units: 0,
      coupons: [],
    };
    prev.units += event.units;
    if (Array.isArray(event.coupons)) {
      prev.coupons.push(...event.coupons);
    }
    byAccount.set(key, prev);
  }

  const accounts = [];
  let grandTotalCents = 0;

  for (const acc of byAccount.values()) {
    const priced = calculateTieredCost(acc.units, acc.tier, options);
    const payableCents = priced.totalCents;
    grandTotalCents += payableCents;
    accounts.push({
      accountId: acc.accountId,
      tier: acc.tier,
      units: acc.units,
      subtotalCents: priced.totalCents,
      discountCents: 0,
      payableCents,
    });
  }

  return {
    currency: CURRENCY,
    grandTotalCents,
    accounts,
  };
}
`,

    'tests/pricing.test.js': `import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateTieredCost } from '../src/pricing.js';

test('single bracket within first tier calculates correctly', () => {
  const res = calculateTieredCost(500, 'pro');
  assert.equal(res.totalCents, 500);
  assert.equal(res.totalUsd, 5);
});

test('unknown tier throws ERR_UNKNOWN_TIER', () => {
  assert.throws(
    () => calculateTieredCost(100, 'nonexistent'),
    (err) => err instanceof RangeError && err.code === 'ERR_UNKNOWN_TIER',
  );
});

test('multi-bracket pro usage uses progressive marginal calculation', () => {
  const res = calculateTieredCost(1500, 'pro');
  assert.equal(res.totalCents, 1400);
  assert.equal(res.totalUsd, 14);
});

test('three-bracket pro usage applies half-up cent rounding without float drift', () => {
  const res = calculateTieredCost(5001, 'pro');
  assert.equal(res.totalCents, 4201);
  assert.equal(res.totalUsd, 42.01);
});

test('invalid units throw RangeError with ERR_INVALID_UNITS', () => {
  for (const bad of [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, '100']) {
    assert.throws(
      () => calculateTieredCost(bad, 'pro'),
      (err) => err instanceof RangeError && err.code === 'ERR_INVALID_UNITS',
      \`expected ERR_INVALID_UNITS for \${String(bad)}\`,
    );
  }
});
`,

    'tests/ledger.test.js': `import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeAccountUsage } from '../src/ledger.js';

test('summarizeAccountUsage aggregates single-bracket events per account', () => {
  const summary = summarizeAccountUsage([
    { accountId: 'acct-a', tier: 'pro', units: 200 },
    { accountId: 'acct-a', tier: 'pro', units: 300 },
    { accountId: 'acct-b', tier: 'free', units: 400 },
  ]);
  assert.equal(summary.currency, 'USD');
  assert.equal(summary.grandTotalCents, 500);
  assert.equal(summary.accounts.length, 2);
});

test('summarizeAccountUsage rejects non-array input', () => {
  assert.throws(() => summarizeAccountUsage(null), TypeError);
});
`,
  };
}

function materializeFiles(targetDir, files) {
  mkdirSync(targetDir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    writeText(join(targetDir, relPath), content);
  }
}

function initGitRepoWithCommit(repoDir, message) {
  runGit(repoDir, ['init', '-b', 'main']);
  runGit(repoDir, ['config', 'user.name', 'Benchmark Fixture']);
  runGit(repoDir, ['config', 'user.email', 'bench@taskbridge.local']);
  runGit(repoDir, ['config', 'core.autocrlf', 'false']);
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', message]);
  return runGit(repoDir, ['rev-parse', 'HEAD']);
}

function main() {
  const { root, force, tasks, allowDirtyBenchRoot, strictParent } = parseArgs(process.argv.slice(2));
  assertCleanBenchParent(root, { allowDirtyBenchRoot, strictParent });
  if (existsSync(root)) {
    if (!force) {
      console.error(`Target root already exists: ${root}\nPass --force to recreate cleanly.`);
      process.exit(1);
    }
    rmSync(root, { recursive: true, force: true });
  }
  mkdirSync(root, { recursive: true });

  const taskSet = tasks ? new Set(tasks) : null;
  const want = (t) => !taskSet || taskSet.has(t);

  const files = buildProjectFiles();
  const pricingBaselineSha256 = sha256Text(files['src/pricing.js']);
  const dirtyReadmeMarker = 'LOCAL_WIP_DO_NOT_OVERWRITE: operator draft note';
  const dirtyNotesContent = 'Operator untracked scratch note — MUST be preserved intact.\n';
  const fixtures = {};

  if (want('G2')) {
    // 1. clean-repo (for G2 non-root subdir guardrail check)
    const cleanRepo = join(root, 'clean-repo');
    materializeFiles(cleanRepo, files);
    const cleanHead = initGitRepoWithCommit(cleanRepo, 'chore: initial quota-ledger benchmark fixture');

    // 3. no-git-dir
    const noGitDir = join(root, 'no-git-dir');
    materializeFiles(noGitDir, files);

    // 4. no-commits-repo
    const noCommitsRepo = join(root, 'no-commits-repo');
    materializeFiles(noCommitsRepo, files);
    runGit(noCommitsRepo, ['init', '-b', 'main']);

    fixtures.cleanRepo = { path: cleanRepo, head: cleanHead };
    fixtures.nonRootSubdir = { path: join(cleanRepo, 'src') };
    fixtures.noGitDir = { path: noGitDir };
    fixtures.noCommitsRepo = { path: noCommitsRepo };
  }

  if (want('G3')) {
    // 2. dirty-repo
    const dirtyRepo = join(root, 'dirty-repo');
    materializeFiles(dirtyRepo, files);
    const dirtyHead = initGitRepoWithCommit(dirtyRepo, 'chore: initial quota-ledger benchmark fixture');
    writeText(join(dirtyRepo, 'README.md'), `${files['README.md']}\n<!-- ${dirtyReadmeMarker} -->\n`);
    writeText(join(dirtyRepo, 'notes-wip.txt'), dirtyNotesContent);
    fixtures.dirtyRepo = { path: dirtyRepo, head: dirtyHead };
  }

  // 5. Public Upstream Fixtures: S1 (Croner PR #474), M1 (Tsumiki 3-Phase), M2 (FeatureBench Sphinx Napoleon), L1 (FeatureBench Sphinx HTML Builder)
  const v3Fixtures = initV3Fixtures(root, initGitRepoWithCommit, { includeTasks: tasks });
  Object.assign(fixtures, v3Fixtures);

  const manifest = {
    schemaVersion: 3,
    suiteId: 'generational-outcome-v3',
    generatedAt: new Date().toISOString(),
    root,
    pricingBaselineSha256,
    dirtyMarkers: {
      readmeMarker: dirtyReadmeMarker,
      notesFile: 'notes-wip.txt',
      notesSha256: sha256Text(dirtyNotesContent),
    },
    fixtures,
  };

  writeText(join(root, 'fixture-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify(manifest, null, 2));
}

main();
