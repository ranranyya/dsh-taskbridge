// Package-content and integration tests.
//
// Shipping is a behavior, not a formality: a package that installs but omits
// `bin/dsh-delegate-mcp.js`, `lib/client.js`, the README or the license is broken
// for every user while every unit test still passes. This file therefore tests the
// *artifact* — the metadata DSH actually reads and the file list npm would publish.
//
// Two layers, deliberately:
//
//   1. **Computed allowlist (always runs).** `package.json#files` is expanded with
//      npm's own semantics (whitelist patterns plus npm's force-included
//      `package.json`/README/LICENSE), so the expected archive contents are derived
//      from the manifest rather than restated by hand. Every path referenced by
//      `exports`, `bin`, `main`, `types`, `dsh.bundle.patch` must exist on disk and
//      be inside that archive; excluded classes (tests, probes, caches,
//      node_modules, secrets) must not be.
//
//   2. **Real `npm pack --dry-run --json` (when spawnable).** The computed set is
//      compared with npm's actual answer, so a wrong glob translation cannot hide a
//      real omission. npm is driven through inherited file descriptors rather than
//      pipes because a piped child stdio call fails with EPERM under the confined
//      sandbox; when the child still cannot be spawned the test skips with the
//      reason instead of asserting a cache/fixture it cannot observe.
//
// No tarball is written: `--dry-run` only reports.

import test from 'node:test';
import { codexRuleText, readCodexRuleFiles } from './helpers/codex-rule-files.js';
import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

/**
 * The package version this build must declare everywhere a human writes it.
 *
 * Pinned rather than derived: `MANIFEST.version` is one of the places checked below,
 * so asserting itself would pass for any value. `1.5.0` adds question handling and combined waits.
 */
const DELIVERABLE_VERSION = '1.9.8';

/**
 * The published build this release upgrades *from*.
 *
 * Kept as its own constant because the release assertions below are relative: the
 * current version must be strictly newer than this baseline,
 * and the two are different versions by construction.
 */
const PREVIOUS_VERSION = '1.9.7';

// Published prior builds are retained only where the migration/ownership contract
// names them. Other operator-facing and shipped code must not carry stale versions.
const HISTORICAL_VERSION_PATHS = new Set([
  'src/codex/installer.js',
  'docs/codex-integration.md',
  'docs/runtime-compatibility.md',
]);

/**
 * Every release whose agent-template digest `KNOWN_AGENT_TEMPLATES` enumerates.
 *
 * A published build may only be named next to a historical-contract document when its
 * bytes are still recognized by the migrator; otherwise the mention is a stale label.
 */
const MIGRATABLE_AGENT_VERSIONS = ['0.1.6', '0.1.7', '0.1.8', '0.1.9', '0.1.10', '0.1.11', '0.1.12', '0.1.13', '0.1.14', '1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.6.0', '1.6.1-test.3'];
/** A semver value: `MAJOR.MINOR.PATCH` with an optional prerelease suffix. */
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/u;

/**
 * Parse a semver string into comparable parts.
 * @param {string} version - semver text.
 * @returns {{ major: number, minor: number, patch: number }} numeric identity.
 */
function semverParts(version) {
  const [core] = version.split('-');
  const [major, minor, patch] = core.split('.').map(Number);
  return { major, minor, patch };
}

/** Directories that are never part of a published archive, at any depth. */
const EXCLUDED_DIRS = new Set(['node_modules', '.git', '.cache', '.pnpm-store', 'coverage', 'artifacts']);

/** Path classes that must never reach a consumer. */
const EXCLUDED_PATTERNS = [
  /(^|\/)(benchmarks?|general-benchmark|taskbridge-benchmark|runs|baselines|fixtures-upstream)(\/|$)/iu,
  /(^|\/)(bench\.mjs|RUNBOOK\.md|leaderboard\.(html|md))$/iu,
  /^tests\//u,
  // Root-level scratch probes (`.probe-leak.mjs`, ...) and any nested `.probe-*`.
  /(^|\/)\.probe[^/]*\.mjs$/u,
  /(^|\/)\.probe-/u,
  /(^|\/)\.env(\.|$)/u,
  /(^|\/)package-lock\.json$/u,
  /(^|\/)[^/]*\.log$/u,
  /(^|\/)(id_rsa|\.npmrc|\.credentials[^/]*)$/u,
];

/**
 * List every file below `root`, skipping never-published directories.
 * @param {string} root - directory to walk.
 * @param {string} [prefix] - accumulated relative prefix.
 * @returns {string[]} POSIX-style relative paths.
 */
function walk(root, prefix = '') {
  const out = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}${sep}${entry.name}`;
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      out.push(...walk(root, rel));
    } else if (entry.isFile()) {
      out.push(rel.split(sep).join('/'));
    }
  }
  return out;
}

/**
 * Escape one glob segment: `*` matches within a segment, everything else is literal.
 * @param {string} segment - one path segment.
 * @returns {string} regular-expression source.
 */
function segmentSource(segment) {
  let out = '';
  for (const char of segment) {
    if (char === '*') out += '[^/]*';
    else if ('\\^$.|?+()[]{}'.includes(char)) out += `\\${char}`;
    else out += char;
  }
  return out;
}

/**
 * Translate one npm `files` pattern to an anchored regular expression.
 *
 * `**` spans zero or more segments — `src/**\/*.js` matches `src/index.js` as well
 * as `src/model/probe.js`, which is the behavior npm's packlist gives and the one
 * this package depends on.
 * @param {string} pattern - allowlist entry from package.json.
 * @returns {RegExp} matcher over POSIX relative paths.
 */
function patternToRegExp(pattern) {
  const parts = pattern.split('/');
  let out = '^';
  parts.forEach((part, index) => {
    const last = index === parts.length - 1;
    if (part === '**') {
      out += last ? '.*' : '(?:[^/]+/)*';
      return;
    }
    out += segmentSource(part) + (last ? '' : '/');
  });
  return new RegExp(`${out}$`, 'u');
}

/**
 * Resolve the published file set from the manifest's allowlist.
 * @param {string[]} files - `package.json#files`.
 * @param {string[]} known - every file in the repository.
 * @returns {string[]} sorted POSIX relative paths.
 */
function expandAllowlist(files, known) {
  const matchers = files.map(patternToRegExp);
  const included = known.filter((path) => matchers.some((matcher) => matcher.test(path)));
  // npm force-includes these regardless of the allowlist; the manifest cannot
  // exclude them, so the expectation must include them too.
  for (const forced of ['package.json']) if (!included.includes(forced)) included.push(forced);
  return included.sort();
}

const KNOWN_FILES = walk(ROOT).filter((path) => !EXCLUDED_PATTERNS.some((pattern) => pattern.test(path)));
const PACKED = expandAllowlist(MANIFEST.files, KNOWN_FILES);

// ---------------------------------------------------------------------------
// 1. Manifest metadata DSH reads at install and client-composition time
// ---------------------------------------------------------------------------

test('the manifest keeps its identity, license and runtime constraints', () => {
  assert.equal(MANIFEST.name, 'dsh-taskbridge');
  assert.match(MANIFEST.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u);
  assert.equal(MANIFEST.license, 'MIT');
  assert.equal(MANIFEST.type, 'module');
  assert.equal(MANIFEST.private, undefined, 'the package must stay publishable');
  // Node 24 is what the tests and both supported DSH runtimes use; a wider claim
  // would be untested.
  assert.equal(MANIFEST.engines.node, '>=24');
  assert.equal(Object.hasOwn(MANIFEST.engines, 'dsh'), false,
    'DSH versions must not be restricted by an engine range');
});

test('the plugin half declares a bundle patch, which exists inside the archive', () => {
  assert.equal(MANIFEST.dsh.manifestVersion, 1);
  assert.equal(MANIFEST.dsh.bundle.patch, './cordis.patch.yml');
  assert.ok(PACKED.includes('cordis.patch.yml'), 'cordis.patch.yml must be published');
  const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8');
  // Comments are prose and may mention authorization; only the YAML structure is
  // configuration, so the assertions below run against the comment-stripped body.
  const body = patch.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n').trim();
  // The patch mounts exactly one row, id `dsh-delegate`, with no config block and
  // nothing that looks like a pre-issued authorization or a disabled row.
  assert.match(body, /^[- ]*insert:$/mu);
  assert.match(body, /^\s+- id: dsh-taskbridge$/mu);
  assert.match(body, /^\s+name: dsh-taskbridge$/mu);
  assert.doesNotMatch(body, /\bconfig\b|\bdisabled\b|\bgrant|\btoken|\bauthoriz/iu);
  // Exactly one inserted row: a second would mount the service twice.
  assert.equal(body.match(/^\s+- id:/gmu)?.length, 1);
});

test('the client half declares platform web and a resolvable ./client export', () => {
  assert.deepEqual(MANIFEST.dsh.client, {
    // `ui-renderer` provides the `slots` service this registration uses;
    // `ui-plugin-manager` owns (and declares) `plugins.bundle.config`, so naming
    // it in `inject` is how the manifest orders this bundle after the manager.
    // `settings-general` is gone with the old Settings section.
    inject: ['@deepseek-ai/dsh-client-ui-renderer', '@deepseek-ai/dsh-client-ui-plugin-manager'],
    platform: 'web',
  });

  const clientExport = MANIFEST.exports['./client'];
  assert.equal(typeof clientExport, 'object');
  assert.equal(clientExport.default, './lib/client.js');
  assert.equal(clientExport.types, './lib/client.d.ts');
  assert.ok(existsSync(join(ROOT, 'lib', 'client.js')), 'the built bundle must exist');
  assert.ok(PACKED.includes('lib/client.js'), 'the built bundle must be published');
  assert.ok(PACKED.includes('lib/client.d.ts'), 'the client declarations must be published');

  // The bundle is a module-table *registration* under this package's id, which is
  // how client-modules indexes it; a bundle registered under another id would be
  // served but never composed for this package.
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');
  assert.match(bundle, /__ModuleLoader__\.load\(/u);
  assert.match(bundle, /id: "dsh-taskbridge"/u);
  assert.match(bundle, /factory: \(require\) =>/u);

  // Every module the registration requests must be in the frozen platform table,
  // otherwise composition rejects the row at boot.
  const requested = new Set(bundle.match(/require\("([^"]+)"\)/gu)?.map((call) => call.slice(9, -2)) ?? []);
  for (const specifier of requested) {
    assert.ok(['react', 'react/jsx-runtime'].includes(specifier), `unexpected client module request: ${specifier}`);
  }

  // The client source ships as-is: it is the artifact the built bundle is
  // generated from, so it must be present in the archive (`src/**/*.jsx`) for the
  // published source to match the published `lib/client.js`.
  assert.ok(PACKED.includes('src/client/index.jsx'), 'JSX source must be published');
});

test('the client bundle registers the bundle configuration page, keyed exactly dsh-delegate', () => {
  // Contract source: installed `@deepseek-ai/dsh-client-ui-plugin-manager`
  // 0.2.1-rc.2, `lib/types/client/slot-contract.d.ts`:
  //
  //     'plugins.bundle.config': { kind: 'keyed'; scope: 'root'; ... }
  //
  // The manager's bundle detail page renders it with
  // `renderSlot("plugins.bundle.config", { view: "page" }, { entryKey: pkg.name })`
  // and decides whether to render at all from `ledger.bundles.has(pkg.name)`.
  // A registration under any other key or slot name is invisible, which is a
  // defect no type checker in this repository would catch.
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');
  const source = readFileSync(join(ROOT, 'src/client/index.jsx'), 'utf8');
  // The constants belong to the source. tests/client.test.js evaluates the shipped
  // registration with the host slot API, independent of generated names.
  assert.match(source, /\bPLUGIN_CONFIG_SLOT\s*=\s*['"]plugins\.bundle\.config['"]/u);
  assert.match(source, /\bPLUGIN_BUNDLE_KEY\s*=\s*['"]dsh-taskbridge['"]/u);
  assert.match(source, /return ctx\.slots\.inject\(PLUGIN_CONFIG_SLOT,/u);

  // The key must be the package name the manager matches on, not a bundle id
  // from the patch row (`dsh-delegate` happens to be both here; the assertion is
  // against the manifest so a rename of either side fails loudly).
  assert.equal(MANIFEST.name, 'dsh-taskbridge');

  // The old Settings page must not linger: a second full page inside the
  // Settings dialog would duplicate the same controls with a second store.
  assert.doesNotMatch(bundle, /settings\.section/u);
  assert.doesNotMatch(bundle, /registerSettingsSection/u);
  assert.doesNotMatch(bundle, /SETTINGS_SECTION_/u);
});

test('the package exports only real files, and each is in the archive', () => {
  const expectedExports = {
    '.': { types: './src/index.d.ts', default: './src/index.js' },
    './client': { types: './lib/client.d.ts', default: './lib/client.js' },
    './mcp': { types: './bin/dsh-delegate-mcp.d.ts', default: './bin/dsh-delegate-mcp.js' },
    './package.json': './package.json',
  };
  assert.deepEqual(MANIFEST.exports, expectedExports);

  const referenced = [];
  for (const [subpath, value] of Object.entries(MANIFEST.exports)) {
    if (typeof value === 'string') {
      referenced.push({ subpath, path: value });
      continue;
    }
    for (const [condition, target] of Object.entries(value)) referenced.push({ subpath, condition, path: target });
  }

  for (const entry of referenced) {
    const normalized = entry.path.replace(/^\.\//u, '');
    assert.ok(existsSync(join(ROOT, normalized)), `exports["${entry.subpath}"] points at a missing file: ${entry.path}`);
    assert.ok(PACKED.includes(normalized), `exports["${entry.subpath}"] target is not published: ${entry.path}`);
  }

  // `main` and `types` are read by consumers that ignore `exports`.
  assert.equal(MANIFEST.main, 'src/index.js');
  assert.equal(MANIFEST.types, 'src/index.d.ts');
  for (const path of [MANIFEST.main, MANIFEST.types]) {
    assert.ok(PACKED.includes(path), `${path} must be published`);
  }
});

test('the stdio MCP executable is declared as a bin and points at a real script', () => {
  assert.deepEqual(MANIFEST.bin, {
    'dsh-delegate-mcp': 'bin/dsh-delegate-mcp.js',
    'dsh-delegate-codex-agent': 'bin/dsh-delegate-codex-agent.js',
    'dsh-delegate-control': 'bin/dsh-delegate-control.js',
    'dsh-delegate-wait': 'bin/dsh-delegate-wait.js',
    'dsh-taskbridge-mcp': 'bin/dsh-delegate-mcp.js',
    'dsh-taskbridge-codex-agent': 'bin/dsh-delegate-codex-agent.js',
    'dsh-taskbridge-control': 'bin/dsh-delegate-control.js',
    'dsh-taskbridge-wait': 'bin/dsh-delegate-wait.js',
  });
  const binPath = MANIFEST.bin['dsh-delegate-mcp'];
  assert.ok(existsSync(join(ROOT, binPath)), 'the bin target must exist');
  assert.ok(PACKED.includes(binPath), 'the bin target must be published');
  assert.ok(PACKED.includes('bin/dsh-delegate-mcp.d.ts'), 'the bin declarations must be published');

  const waitBinPath = MANIFEST.bin['dsh-delegate-wait'];
  assert.ok(existsSync(join(ROOT, waitBinPath)), 'the wait CLI bin target must exist');
  assert.ok(PACKED.includes(waitBinPath), 'the wait CLI bin target must be published');
  assert.ok(PACKED.includes('bin/dsh-delegate-wait.d.ts'), 'the wait CLI declarations must be published');

  const codexBinPath = MANIFEST.bin['dsh-delegate-codex-agent'];
  assert.ok(existsSync(join(ROOT, codexBinPath)), 'the Codex companion bin target must exist');
  assert.ok(PACKED.includes(codexBinPath), 'the Codex companion bin target must be published');

  // The independent control channel (1.2.0). It exists so an operator can query and
  // stop ONE task while a host blocks the MCP connection on a long wait; it is
  // published as its own bin, next to the MCP script it talks to the same plane as.
  const controlBinPath = MANIFEST.bin['dsh-delegate-control'];
  assert.ok(existsSync(join(ROOT, controlBinPath)), 'the control bin target must exist');
  assert.ok(PACKED.includes(controlBinPath), 'the control bin target must be published');
  const controlSource = readFileSync(join(ROOT, controlBinPath), 'utf8');
  assert.match(controlSource, /^#!\/usr\/bin\/env node/u, 'a bin needs a shebang');
  assert.match(controlSource, /CONTROL_ACTIONS = Object\.freeze\(\['status', 'cancel', 'pause-run', 'resume-run'/u,
    'the control channel retains status, scoped cancellation and guarded run recovery');
  assert.ok(PACKED.includes('integrations/targets/antigravity/workflows/taskbridge-review.py'));
  // The status read is the smallest POSITIVE wait: 0 is read downstream as "no bound
  // requested" and replaced by the 25 s long-poll default, which is what made a status
  // command outlive its own 10 s budget against a real plane.
  assert.match(controlSource, /export const STATUS_WAIT_MS = 1;/u,
    'status must ask for the smallest positive observation bound');
  // No CODE path may request a zero wait: the comments are allowed to explain why, the
  // request is not allowed to do it.
  const controlCode = controlSource
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/^\s*\/\/.*$/gmu, '')
    .replace(/^\s*\*.*$/gmu, '');
  assert.equal(/waitMs: 0\b/u.test(controlCode), false, 'the shipped CLI must never request a zero wait');
  // One whole-command budget, enforced through the caller signal, with the observation
  // retry disabled so nothing sleeps out a backoff schedule after the answer.
  assert.match(controlSource, /export const CONTROL_TIMEOUT_MS = 10_000;/u,
    'the documented whole-command budget is ten seconds');
  assert.match(controlSource, /retry: false/u, 'the control call must opt out of the observation retry');
  assert.ok(PACKED.includes('integrations/targets/codex/skills/dsh-taskbridge/SKILL.md'), 'the native Codex skill template must be published');
  const { referencePath } = readCodexRuleFiles();
  const packedReferences = PACKED.filter((path) => path.startsWith('integrations/targets/codex/skills/dsh-taskbridge/rules-reference-'));
  assert.deepEqual(packedReferences, [`integrations/targets/codex/skills/dsh-taskbridge/${basename(referencePath)}`]);
  const codexSkill = codexRuleText().replace(/\s+/gu, ' ');
  assert.match(codexSkill, /name:\s*dsh-taskbridge/u);
  const codexSkillRaw = readFileSync(join(ROOT, 'integrations/targets/codex/skills/dsh-taskbridge/SKILL.md'), 'utf8');
  // The managed copy is stamped with the package version, so an upgrade can tell an
  // older file of ours (safe to refresh) from an operator's edit (never touched).
  assert.match(codexSkillRaw, new RegExp(`^<!-- dsh-taskbridge-version: ${MANIFEST.version.replace(/\./gu, '\\.')} -->$`, 'mu'));
  // Dispatch rules: explicit selection only, switch checked first, shared-workspace
  // execution with per-workspace serialization, one direct wait chain, evidence returned to Codex.
  assert.match(codexSkill, /is NOT a dispatch request/u);
  assert.match(codexSkill, /delegate_status/u);
  assert.match(codexSkill, /PREFLIGHT_DIRTY_REPOSITORY/u);
  assert.match(codexSkill, /Never override the configured provider, model or reasoning effort/u);
  assert.match(codexSkill, /exclusive per-workspace serialization/u);
  assert.match(codexSkill, /actual provider\/model\/effort from the result/u);
  assert.match(codexSkill, /Codex remains responsible/u);
  // The pre-dispatch workspace check and shared-only dispatch contract.
  assert.match(codexSkill, /delegate_preflight/u);
  assert.match(codexSkill, /preserve unrelated user changes/u);
  assert.doesNotMatch(codexSkill, /allowShared|reuseWorktreeFromTaskId|sourceSync/u);
  assert.doesNotMatch(codexSkill, /workbuddy|deepseek-v4\.1-flash/u, 'the skill must follow DSH plugin routing');
  assert.doesNotMatch(codexSkillRaw, /^\[mcp_servers\./mu, 'the skill inherits MCP tools from the parent session');

  // The preflight module is imported by the execution plane, which the MCP
  // executable reaches, so it has to be in the archive for the tool to exist.
  for (const path of ['src/workspace/preflight.js', 'src/workspace/audit.js', 'src/workspace/locks.js']) {
    assert.ok(PACKED.includes(path), `the preflight module must be published: ${path}`);
  }

  // The Codex integration ships as source plus the template: the settings page
  // imports `src/codex/installer.js` at runtime, so it must be inside the archive.
  for (const path of ['src/codex/installer.js', 'src/codex/toml.js', 'src/codex/seam.js']) {
    assert.ok(PACKED.includes(path), `the Codex integration module must be published: ${path}`);
    assert.ok(
      readFileSync(join(ROOT, path), 'utf8').length > 0,
      `${path} must not be empty`,
    );
  }

  const source = readFileSync(join(ROOT, binPath), 'utf8');
  assert.match(source, /^#!\/usr\/bin\/env node/u, 'a bin needs a shebang');
  // The executable must import only files this package ships.
  for (const specifier of source.match(/from '(\.[^']+)'/gu)?.map((match) => match.slice(6, -1)) ?? []) {
    const resolved = relative(ROOT, resolve(ROOT, 'bin', specifier)).split(sep).join('/');
    assert.ok(PACKED.includes(resolved), `the MCP executable imports an unpublished file: ${resolved}`);
  }
});

test('host-provided DSH peers have no version whitelist', () => {
  const peers = MANIFEST.peerDependencies;
  // With engines.dsh absent, DSH falls back to checking its native peer ranges,
  // including prereleases. Those peers must not reintroduce the old whitelist.
  for (const [name, range] of Object.entries(peers)) {
    if (!name.startsWith('@deepseek-ai/dsh')) continue;
    assert.equal(range, '*', `${name} must not gate DSH versions`);
  }
  assert.equal(peers['@earendil-works/pi-ai'], '^0.87.1 || ^1.1.0');
});

test('devDependencies pin the development runtime, not the widened peer range', () => {
  // Peers advertise what the host may provide; devDependencies are what this
  // repository itself installs and tests against. The suite therefore keeps the
  // single pinned development runtime while the host-provided peers stay unrestricted.
  for (const name of [
    '@deepseek-ai/dsh-agent',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-llm-pi-ai',
  ]) {
    assert.equal(MANIFEST.devDependencies[name], '0.2.0-rc.2', `${name} must stay pinned to the development runtime`);
    assert.ok(name in MANIFEST.peerDependencies, `${name} must remain a peer`);
  }
  assert.equal(MANIFEST.devDependencies['@earendil-works/pi-ai'], '^0.87.1');
  assert.equal(MANIFEST.devDependencies['@deepseek-ai/schemastery'], '~3.18.4');
});

test('the client build toolchain is a pinned devDependency, so npm ci is enough', () => {
  // `scripts/build-client.mjs` drives an esbuild CLI. It must not rely on a
  // machine-local or `.cache/` copy: a clean checkout has to be buildable with
  // exactly `npm ci` + `npm run build:client`. Pinning the version (not a caret)
  // keeps the generated `lib/client.js` reproducible.
  assert.equal(MANIFEST.devDependencies.esbuild, '0.25.11');
  assert.ok(!('esbuild' in MANIFEST.dependencies), 'esbuild is a build-time tool, not a runtime dependency');
  assert.ok(!('esbuild' in MANIFEST.peerDependencies), 'esbuild is not provided by the host');

  // Build scripts must resolve to the documented commands.
  assert.equal(MANIFEST.scripts['build:client'], 'node scripts/build-client.mjs');
  assert.equal(MANIFEST.scripts['check:client'], 'node scripts/build-client.mjs --check');

  // The build itself must stay out of the published package and out of git.
  assert.ok(!PACKED.includes('scripts/build-client.mjs'), 'the build script is not a consumer artifact');
  const gitignore = readFileSync(join(ROOT, '.gitignore'), 'utf8').split('\n').map((line) => line.trim());
  assert.ok(gitignore.includes('node_modules/'), 'node_modules must be ignored');
});

test('the lockfile pins the same dependency set the manifest declares', () => {
  // `npm ci` refuses to run when package.json and package-lock.json disagree, so a
  // manifest edit that forgets the lockfile is an install-time failure for every
  // clean checkout. The lockfile's root entry must mirror the manifest, and every
  // direct dependency must have a resolved, integrity-checked entry.
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(lock.lockfileVersion, 3);
  assert.equal(lock.name, MANIFEST.name);
  assert.equal(lock.version, MANIFEST.version);

  const root = lock.packages[''];
  assert.ok(root !== undefined, 'the lockfile must describe the root package');
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    assert.deepEqual(root[field] ?? {}, MANIFEST[field] ?? {}, `lockfile root ${field} drifted from package.json`);
  }

  /** Every direct dependency must be a real, pinned lockfile entry. */
  const expectEntry = (name, field) => {
    const entry = lock.packages[`node_modules/${name}`];
    if (field === 'peerDependencies' && entry === undefined) return; // supplied by the host
    assert.ok(entry !== undefined, `${field} ${name} is missing from the lockfile`);
    assert.equal(typeof entry.version, 'string', `${name} has no locked version`);
    assert.equal(typeof entry.integrity, 'string', `${name} has no locked integrity`);
  };
  for (const name of Object.keys(MANIFEST.dependencies)) expectEntry(name, 'dependencies');
  for (const name of Object.keys(MANIFEST.devDependencies)) expectEntry(name, 'devDependencies');

  // The build tool must be locked at exactly the pinned version, and its platform
  // binary (the executable `build-client.mjs` actually spawns) must be locked too.
  assert.equal(lock.packages['node_modules/esbuild'].version, '0.25.11');
  const platformBinary = `node_modules/@esbuild/${process.platform}-${process.arch}`;
  assert.ok(lock.packages[platformBinary] !== undefined, `missing platform binary entry: ${platformBinary}`);
});


test('the only runtime dependency is the config-schema library the entry imports', () => {
  // A plugin's non-peer imports must resolve from its own tree when installed from
  // a tarball, where devDependencies are absent. `@deepseek-ai/schemastery` is the
  // one module the entry imports directly rather than receiving as an injected
  // service; Cordis validates `Config` through its Standard Schema interface.
  assert.deepEqual(MANIFEST.dependencies, { '@deepseek-ai/schemastery': '~3.18.4' });

  // Anything the harness supplies as a service is a peer, so a consumer cannot end
  // up with a second copy of the runtime's own state.
  for (const name of Object.keys(MANIFEST.dependencies)) {
    assert.ok(!(name in MANIFEST.peerDependencies), `${name} must not be both a dependency and a peer`);
  }
});

test('scripts expose the build check, the MCP entry and the test command', () => {
  assert.equal(MANIFEST.scripts.test, 'node --test --test-concurrency=1 tests/*.test.js');
  assert.equal(MANIFEST.scripts['check:client'], 'node scripts/build-client.mjs --check');
  assert.equal(MANIFEST.scripts.mcp, 'node bin/dsh-delegate-mcp.js');
  assert.equal(MANIFEST.scripts['codex-agent'], 'node bin/dsh-delegate-codex-agent.js');
});

test('the release metadata is one version everywhere it is written by hand', () => {
  // The version appears in several places that no tool keeps in sync for us. A release
  // that disagrees with itself produces an artifact whose reported version is wrong,
  // so the duplication is asserted rather than trusted.
  //
  // Two of the surfaces used to DUPLICATE the number as a source literal. They now
  // READ the manifest instead (`src/version.js`), which is the one thing that cannot
  // drift: a pre-release build answers with its own prerelease version rather than the
  // last released number. So those two surfaces are asserted to have NO literal, and
  // the version module is asserted to be the single definition.
  const runtimeFacts = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');
  const mcpServer = readFileSync(join(ROOT, 'src', 'mcp', 'server.js'), 'utf8');
  const versionModule = readFileSync(join(ROOT, 'src', 'version.js'), 'utf8');
  const discovery = readFileSync(join(ROOT, 'src', 'runtime', 'endpoint-discovery.js'), 'utf8');
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

  // The runtime facts and the MCP handshake take their version from the manifest — and the
  // entry takes it PER ACTIVATION (a hot update can replace the manifest under a loaded
  // instance), never from a constant frozen at module load.
  assert.match(runtimeFacts, /reportedVersion\(\{ refresh: true \}\)/u);
  assert.equal(/const PLUGIN_VERSION = reportedVersion\(\)/u.test(runtimeFacts), false,
    'src/index.js must not freeze the version at module load');
  assert.equal(/const PLUGIN_VERSION = '/u.test(runtimeFacts), false, 'src/index.js must not hard-code the version');
  assert.match(mcpServer, /version: REPORTED\.version/u);
  assert.equal(new RegExp(`version:\\s*'${escape(MANIFEST.version)}'`, 'u').test(mcpServer), false,
    'src/mcp/server.js must not hard-code the version');
  assert.match(versionModule, /MANIFEST_PATH = join\(PACKAGE_ROOT, 'package\.json'\)/u);
  // The discovery refusal deliberately does *not* restate a release version: it names
  // the plugin and the recovery path instead. That is asserted below and in the
  // dedicated message tests, so it is not turned back into a version literal here.
  assert.match(discovery, /dsh-delegate build/u, 'the discovery refusal must name the plugin build');
  assert.doesNotMatch(discovery, /\b0\.1\.\d+\b/u, 'the discovery refusal must not pin a release version');
  assert.match(readme, new RegExp(`dsh-taskbridge-${escape(MANIFEST.version)}\\.tgz`, 'u'));
  // Every *release* literal in the package is this version. The 0.2.x references are
  // DSH runtime versions quoted in comments, not this package's own version.
  for (const path of ['src/index.js', 'src/mcp/server.js', 'src/version.js', 'src/runtime/endpoint-discovery.js']) {
    const text = readFileSync(join(ROOT, path), 'utf8');
    const literals = (text.match(/\b0\.1\.\d+\b/gu) ?? []);
    for (const literal of literals) {
      assert.equal(literal, MANIFEST.version, `${path} still mentions ${literal}`);
    }
  }
});

test(`the release is ${DELIVERABLE_VERSION}, newer than ${PREVIOUS_VERSION}`, () => {
  // Pinned, not derived: the worker permission build is a new release, and a
  // manifest that still advertised the previous version would label that build as
  // current. `package.json`, the lockfile (both fields), the agent template and the
  // two documents an operator reads must agree.
  assert.match(MANIFEST.version, SEMVER);
  assert.equal(MANIFEST.version, DELIVERABLE_VERSION, 'package.json must declare the released version');
  assert.notEqual(DELIVERABLE_VERSION, PREVIOUS_VERSION, 'a baseline equal to the release asserts nothing');

  const previous = semverParts(PREVIOUS_VERSION);
  const current = semverParts(MANIFEST.version);
  // 1.3.x were patch-only corrections; 1.4.0 is a MINOR release (new behaviours, no
  // breaking change), so the rule is the semantic-versioning one rather than "same minor,
  // patch + 1": the major version is kept, and the release is strictly newer.
  assert.equal(current.major, previous.major, `a release keeps the major version after ${PREVIOUS_VERSION}`);
  const newer = current.minor > previous.minor
    || (current.minor === previous.minor && current.patch > previous.patch);
  assert.ok(newer, `the release must be newer than ${PREVIOUS_VERSION}`);

  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, DELIVERABLE_VERSION, 'package-lock.json#version must match package.json');
  assert.equal(lock.packages[''].version, DELIVERABLE_VERSION, 'the lockfile root entry must match package.json');

  const template = readFileSync(join(ROOT, 'integrations', 'targets', 'codex', 'skills', 'dsh-taskbridge', 'SKILL.md'), 'utf8');
  assert.match(template, new RegExp(`^<!-- dsh-taskbridge-version: ${escape(DELIVERABLE_VERSION)} -->$`, 'mu'));

  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const readmeZh = readFileSync(join(ROOT, 'README.zh-CN.md'), 'utf8');
  assert.match(readme, new RegExp(`dsh-taskbridge-${escape(DELIVERABLE_VERSION)}\\.tgz`, 'u'));
  assert.match(readmeZh, new RegExp(`dsh-taskbridge-${escape(DELIVERABLE_VERSION)}\\.tgz`, 'u'));
  const contract = readFileSync(join(ROOT, 'docs', 'codex-integration.md'), 'utf8');
  assert.match(contract, new RegExp(`implemented in ${escape(DELIVERABLE_VERSION)}`, 'u'), 'the Codex contract names the release it describes');
  assert.match(contract, new RegExp(`"packageVersion": "${escape(DELIVERABLE_VERSION)}"`, 'u'));
  assert.match(contract, /bundled runtime/u, 'the contract must document where the executable comes from');

  // The runtime-compatibility note is the third place a release is named, and it is
  // the one an operator reads to decide whether their DSH can load this build.
  const compatibility = readFileSync(join(ROOT, 'docs', 'runtime-compatibility.md'), 'utf8');
  assert.ok(PACKED.includes('docs/runtime-compatibility.md'), 'the compatibility note must be published');
  assert.match(compatibility, new RegExp(escape(DELIVERABLE_VERSION), 'gu'), 'the compatibility note names this release');
  assert.match(compatibility, /no DSH version whitelist/iu);

  // No stale release literal may survive in code or in the documents an operator
  // reads, except for the explicit historical-contract locations that identify the
  // previous builds whose bytes and migration shape are being handled.
  //
  // Both `README.md` (EN) and `README.zh-CN.md` (ZH) get one narrow exemption and no more:
  // their historical section heading for 0.1.12 / DSH 0.2.2 worker session permissions
  // states when that behaviour was introduced, which is a historical fact and must not be
  // relabelled to this release. Every other older literal still fails.
  const README_HISTORICAL_HEADINGS = new Map([
    ['README.md', ['Worker Session Permissions (0.1.12+ for DSH 0.2.2)']],
    ['README.zh-CN.md', ['Worker 会话权限（0.1.12 起适配 DSH 0.2.2）']],
  ]);
  for (const path of [...HISTORICAL_VERSION_PATHS, 'README.md', 'README.zh-CN.md', 'CHANGELOG.md', ...PACKED.filter((entry) => entry.startsWith('src/') && entry.endsWith('.js'))]) {
    let text = readFileSync(join(ROOT, path), 'utf8');
    const headings = README_HISTORICAL_HEADINGS.get(path);
    if (headings) {
      for (const heading of headings) {
        // Each excluded heading must really be present, so the exemption cannot rot
        // into a silent blanket allowance.
        assert.ok(text.includes(heading), `the ${path} historical heading must still be present: ${heading}`);
        text = text.replace(heading, '');
      }
    }
    for (const literal of new Set(text.match(/\b0\.1\.\d+\b/gu) ?? [])) {
      const historical = MIGRATABLE_AGENT_VERSIONS.includes(literal) && HISTORICAL_VERSION_PATHS.has(path);
      // The changelog is history by definition: every earlier release may appear there.
      const changelog = path === 'CHANGELOG.md';
      assert.ok(
        literal === DELIVERABLE_VERSION || historical || changelog,
        `${path} still mentions ${literal} as if it were current`,
      );
    }
  }
});

test('the runtime policy documents version-independent loading and capability checks', () => {
  const compatibility = readFileSync(join(ROOT, 'docs', 'runtime-compatibility.md'), 'utf8');
  assert.match(compatibility, /no DSH version whitelist/iu);
  assert.match(compatibility, /capabilit/iu, 'required runtime interfaces still need checks');
  assert.doesNotMatch(compatibility, /same exact union|nothing else is admitted/u);
});

test('the Codex MCP command resolves a Node.js runtime, never the desktop executable', () => {
  // The defect this release fixes: in the DSH Desktop (Electron) host, `execPath` is
  // `DeepSeek Harness.exe`. It must never be written as the MCP `command`, and the
  // resolution must name the bundled runtime instead. The behavioural cases live in
  // `tests/codex-integration.test.js`; what is pinned here is that the published
  // module carries the contract and the documents state it.
  const installer = readFileSync(join(ROOT, 'src', 'codex', 'installer.js'), 'utf8');
  assert.ok(PACKED.includes('src/codex/installer.js'), 'the module that implements the resolution must be published');
  for (const marker of ['MCP_NODE_ENV_VARS', 'packagedNodePath', 'hostRuntimeKind', 'MCP_EXECUTABLE_UNRESOLVED']) {
    assert.ok(installer.includes(marker), `src/codex/installer.js must define ${marker}`);
  }
  // The three overrides and the packaged runtime layout are documented for an
  // operator who has to fix a host that cannot resolve its own Node.
  const contract = readFileSync(join(ROOT, 'docs', 'codex-integration.md'), 'utf8');
  for (const name of ['DSH_NODE_PATH', 'DSH_NODE_EXECUTABLE', 'CODEX_MCP_NODE_PATH']) {
    assert.ok(contract.includes(name), `the Codex contract must document ${name}`);
  }
  assert.match(contract, /runtime\/primary-runtime\/dependencies\/node\/bin/u, 'the bundled Node location is documented');
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const readmeZh = readFileSync(join(ROOT, 'README.zh-CN.md'), 'utf8');
  assert.match(readme, /DeepSeek Harness\.exe/u, 'the README must state which executable is never used');
  assert.match(readmeZh, /DeepSeek Harness\.exe/u, 'README.zh-CN.md must state which executable is never used');
});

// ---------------------------------------------------------------------------
// 2. The published archive: required entries present, excluded classes absent
// ---------------------------------------------------------------------------

test('the archive carries every install-critical file', () => {
  const required = [
    'package.json',
    // npm force-includes these two by name; a consumer needs both to install and
    // to understand what it installed.
    'README.md',
    'LICENSE',
    // native plugin entry + the modules it imports
    'src/index.js',
    'src/mcp/server.js',
    'src/jobs/engine.js',
    'src/auth/fence.js',
    // browser half: the built bundle plus the JSX source it is generated from
    'lib/client.js',
    'lib/client.d.ts',
    'src/client/index.jsx',
    // stdio MCP adapter
    'bin/dsh-delegate-mcp.js',
    'bin/dsh-delegate-codex-agent.js',
    'integrations/targets/codex/skills/dsh-taskbridge/SKILL.md',
    'integrations/targets/antigravity/skills/dsh-taskbridge/SKILL.md',
    'integrations/targets/antigravity/skills/dsh-taskbridge/rules-reference.md',
    'integrations/targets/antigravity/agents/dsh-taskbridge.md',
    // bundle composition
    'cordis.patch.yml',
  ];
  for (const path of required) {
    assert.ok(PACKED.includes(path), `missing from the package: ${path}`);
  }

  // Every JS/JSX file under src/ must ship: an import that resolves here but not
  // from the tarball is an install-time crash on a user's machine, and the JSX
  // source is what the published bundle is built from.
  for (const path of KNOWN_FILES) {
    if (!path.startsWith('src/') || !/\.(?:js|jsx)$/u.test(path)) continue;
    assert.ok(PACKED.includes(path), `source module not published: ${path}`);
  }
});

test('the archive publishes the operator-facing contracts, not internal notes', () => {
  for (const path of [
    'docs/auth-contract.md',
    'docs/codex-integration.md',
    'docs/conversation-placement.md',
    'docs/redaction-contract.md',
    'docs/runtime-compatibility.md',
    'docs/worker-permissions.md',
    'docs/workspace-contract.md',
    'docs/assets/taskbridge-workflow.zh.png',
    'docs/assets/taskbridge-workflow.en.svg',
  ]) {
    assert.ok(PACKED.includes(path), `missing doc: ${path}`);
  }
  // The Codex contract describes the two files the installer owns; a packaged
  // build must ship it so an operator can check what was written.
  const contract = readFileSync(join(ROOT, 'docs', 'codex-integration.md'), 'utf8');
  assert.match(contract, /mcp_servers\.dsh-delegate/u);
  assert.match(contract, /CODEX_HOME/u);
  assert.match(contract, /never touch|never overwrite|untouched/u);
  // Build/acceptance scaffolding is for maintainers, not consumers.
  assert.ok(PACKED.every(path => !path.endsWith('.tgz') && !path.startsWith('snapshots/')));
  for (const excluded of ['AGENTS.md', 'docs/SPEC.md', 'docs/ACCEPTANCE.md', 'scripts/build-client.mjs', 'package-lock.json']) {
    assert.ok(!PACKED.includes(excluded), `internal file must not be published: ${excluded}`);
  }
});

test('the archive excludes tests, probes, caches, dependencies and secrets', () => {
  for (const path of PACKED) {
    assert.ok(!EXCLUDED_PATTERNS.some((pattern) => pattern.test(path)), `excluded content published: ${path}`);
    assert.ok(!path.startsWith('tests/'), `test file published: ${path}`);
    assert.ok(!path.startsWith('node_modules/'), `dependency published: ${path}`);
    assert.ok(!path.includes('..'), `path traversal in the allowlist: ${path}`);
  }

  // A credential or a machine-local path in a published file is a leak even when
  // the file itself is legitimate.
  const textFiles = PACKED.filter((path) => /\.(js|json|md|yml|toml|d\.ts)$/u.test(path));
  assert.ok(textFiles.length > 20, 'sanity: the archive should be mostly text');
  for (const path of textFiles) {
    const text = readFileSync(join(ROOT, path), 'utf8');
    assert.doesNotMatch(text, /C:\\+Users\\+/u, `absolute user path published in ${path}`);
    assert.doesNotMatch(text, /\bsk-[A-Za-z0-9]{16,}/u, `credential-shaped string published in ${path}`);
    assert.doesNotMatch(text, /DSH_DELEGATE_TOKEN\s*[:=]\s*['"][^'"]+['"]/u, `token literal published in ${path}`);
  }
});

test('every allowlist literal names a real file, so the manifest cannot drift', () => {
  // Glob entries are proof-reads by the two tests above; literals are checked
  // directly here so a renamed doc fails loudly instead of silently dropping out
  // of the package.
  for (const pattern of MANIFEST.files) {
    if (pattern.includes('*')) continue;
    assert.ok(existsSync(join(ROOT, pattern)), `files entry does not exist: ${pattern}`);
  }
});

test('the packed size stays bounded and contains no single-file outlier', () => {
  let total = 0;
  for (const path of PACKED) total += statSync(join(ROOT, path)).size;
  // Includes the task record services and the browser bundle with TanStack Table.
  const TASK_RECORDS_GROWTH_BYTES = 160_000;
  // The monitoring work (ONE no-progress clock, the progress-check receipt and the
  // retired execution timeout) is a documented, bounded increment: rules, comments and
  // tests, never a dependency. It is a fixed budget, not a growing allowance — a further
  // feature must state its own increment explicitly.
  const MONITORING_GROWTH_BYTES = 80_000;
  // The user-controlled Agent Teams default (EXEC-1.6.1): one settings block, the freeze
  // rule in admission, the origin field on records, the narrow operator route and the
  // settings card. Rules, comments and tests only — no dependency. Like the budget above,
  // this is a fixed increment a further feature must not borrow from.
  const AGENT_TEAMS_DEFAULT_GROWTH_BYTES = 16_000;
  // The two follow-up corrections the host required: the new-task default no longer fills
  // a continuation's absent choice (so its Session keeps its own mode), and a run whose
  // choice cannot be applied is REFUSED unless it is the implicit off default — plus the
  // strict `isEnabled` read-back. Comments, a strict boolean, and the refusal matrix.
  const AGENT_TEAMS_CHOICE_FIDELITY_BYTES = 4_000;
  // Concurrent isolated runs of one source: the preparation queue and its turn, the
  // two lease modes in the lock registry, the explicit-release lease, and the parallel
  // concurrency tests. Rules, comments, tests and one settings hint — no dependency.
  // Like the budgets above, this is a fixed increment a further feature must not borrow
  // from.
  const CONCURRENT_ISOLATION_GROWTH_BYTES = 32_000;
  // The grouped Workspaces browser (sidebar.workspaces): one registration, one pure view
  // model, the identity route and its view field list, and the client tests that drive them.
  // Rules, comments and tests only — no dependency, no host package. Like the budgets above,
  // this is a fixed increment a further feature must not borrow from.
  // (Strict three levels added the project target picker, the record merge and its tests.)
  const GROUPED_WORKSPACES_GROWTH_BYTES = 64_000;
  // Antigravity self-contained plugin integration (installer, seam, templates, UI tab, contract doc).
  const ANTIGRAVITY_INTEGRATION_GROWTH_BYTES = 48_000;
  // Isolation-aware linked cleanup (archiveSessions, removeWorktrees, cleanPlans), preset shortcuts and orphan sweep.
  const LINKED_CLEANUP_GROWTH_BYTES = 80_000;
  // Immediate route registration ahead of startup refreshes, frontend cold-start 404 retry, and 1.9.0 release note.
  const STARTUP_READINESS_GROWTH_BYTES = 16_000;
  // Codex native skill (`skills/dsh-taskbridge/SKILL.md`), skill ownership tracking, and legacy subagent retirement.
  const CODEX_SKILL_MIGRATION_GROWTH_BYTES = 16_000;
  // Layered host-integration rules, R1/R2/R3 redlines, C1 batched Windows boundary checks, U1/U2 UI fixes, and 1.9.0 docs alignment.
  const LAYERED_INTEGRATIONS_AND_REVIEW_FIXES_GROWTH_BYTES = 12_000;
  // Original Chinese PNG and English SVG bundled with the README and introduction pages.
  const WORKFLOW_DIAGRAMS_GROWTH_BYTES = 56_000;
  // Multi-stage isolated worktree reuse (`reuseWorktreeFromTaskId`), per-task safe command permission
  // scope (`scope: "task-command"`), MCP round-trip compression (`autoPreflight`/`wait`/`includeDiff`),
  // usage receipt delta/cumulative counters, and Codex L1 slimming/lightweight review rules.
  const WORKTREE_REUSE_AND_ROUNDTRIP_GROWTH_BYTES = 32_000;
  // 1.9.0 dual-host benchmark tables & conclusions across README/INTRODUCTION/CHANGELOG/release notes
  // plus 1.9.0-test6 upgrade digests and waitError rule guards — prose and hashes only, no dependency.
  const BENCHMARK_DOCS_AND_TEST6_HASHES_GROWTH_BYTES = 24_000;
  // Post-review hardening: exact fingerprint reuse for task-command, pending reuse cleanup guards,
  // and autoPreflight cancellation checks.
  const REVIEW_HARDENING_GROWTH_BYTES = 4_000;
  // 1.9.1 patch: unified host terminology across docs/UI, 1.9.0 skill digests, and 1.9.1 release note.
  const PATCH_191_TERMINOLOGY_AND_NOTES_BYTES = 4_000;
  // 1.9.2 patch: Codex Code Mode direct-call templates, long-yield wait guards, post-review write-back
  // prompt, 1.9.1/test1..4 upgrade digests, refreshed 1.9.1/1.9.2 benchmark tables, and 1.9.2 release notes.
  const PATCH_192_CODEX_CODEMODE_AND_NOTES_BYTES = 16_000;
  // 1.9.3 release: post-acceptance worktree-to-source sync (`src/workspace/sync-source.js`,
  // `applyToSource` on `delegate_review`, zero-destruction conflict precheck), Codex P0/permission
  // refinements, 1.9.2/test1/test2 upgrade digests, refreshed benchmark tables, and 1.9.3 release notes.
  const SOURCE_SYNC_GROWTH_BYTES = 48_000;
  // Bilingual root README split (`README.md` EN landing page + `README.zh-CN.md` full ZH guide,
  // which npm force-includes alongside `README.md`). Prose only, no dependency.
  const BILINGUAL_ROOT_README_GROWTH_BYTES = 48_000;
  // 1.9.6 zero-dependency L3 deterministic permission policy gate (`src/runtime/permission-policy.js`),
  // content-pinned `task-command` reuse, warm Antigravity subagent reuse rules, and 1.9.6 release notes.
  const PERMISSION_POLICY_GATE_GROWTH_BYTES = 48_000;
  // 1.9.6 test4: Antigravity read-only CLI wait (`bin/dsh-delegate-wait.js`), installer wait wrapper,
  // structured delivery report tool + objective failure extraction (`src/jobs/delivery-report.js`),
  // and `delegate_result({ compact: true })` / tail-preserving execution summary.
  const AGY_CLI_WAIT_AND_DELIVERY_REPORT_BYTES = 48_000;
  // Additional headroom for the bounded run ledger and snapshot-bound local checks.
  const EXECUTION_CONTROL_AND_CHECKS_BYTES = 12_000;
  // Managed serial runs, pause/resume control and candidate-bound prereview add runtime and host rules only.
  const MANAGED_RUN_AND_REVIEW_BYTES = 64_000;
  // The Desktop host-verification action, snapshot binding, and two host instructions add no dependency.
  const HOST_VERIFICATION_GROWTH_BYTES = 16_000;
  // SOURCE-scoped Windows verification setting, receipt display and execution gate.
  const WINDOWS_WORKTREE_VERIFICATION_GROWTH_BYTES = 4_000;
  // TaskBridge 2.0 M1 isolated placement (zero-touch store/snapshot, slot pool, unified review diff,
  // merge-after-review promoter, and K1-K8 engine/preflight/history gates) — zero runtime dependencies.
  const ISOLATED_PLACEMENT_M1_GROWTH_BYTES = 160_000;
  // TaskBridge 2.0 M2 & M3 (managed multi-stage K10, conflict continuation, boundary detection,
  // carryPaths/D3 env setup/setupCommand, D7 migration, user-plane isolation cleanup, and M3 UI/rules).
  const ISOLATED_PLACEMENT_M2_M3_GROWTH_BYTES = 160_000;
  // 2.0 test3: lease recovery, multi-round review, Store retention and cleanup
  // gates, client hints and changelog. Fixed allowance, no new dependencies.
  const ISOLATED_RECOVERY_GROWTH_BYTES = 16_000;
  // test4 adds a third generated host integration and installer, private
  // transport, bounded Store pagination and the Desktop permission controls.
  const THREE_HOST_GROWTH_BYTES = 48_000;
  // 1.9.8 native resume, self-MCP, archive receipts and test5 host safeguards.
  const COMPATIBILITY_GROWTH_BYTES = 120_000;
  // 2.0 sidebar 3-level task grouping (credentials, /sidebar-groups, pure model + DOM adapter)
  // and empty-workspace preview/confirm + idle isolated slot cleanup — zero new dependencies.
  const SIDEBAR_GROUPING_AND_EMPTY_WS_CLEANUP_BYTES = 64_000;
  const growth = COMPATIBILITY_GROWTH_BYTES + TASK_RECORDS_GROWTH_BYTES + MONITORING_GROWTH_BYTES
    + AGENT_TEAMS_DEFAULT_GROWTH_BYTES + AGENT_TEAMS_CHOICE_FIDELITY_BYTES
    + CONCURRENT_ISOLATION_GROWTH_BYTES + GROUPED_WORKSPACES_GROWTH_BYTES
    + ANTIGRAVITY_INTEGRATION_GROWTH_BYTES + LINKED_CLEANUP_GROWTH_BYTES
    + STARTUP_READINESS_GROWTH_BYTES + CODEX_SKILL_MIGRATION_GROWTH_BYTES
    + LAYERED_INTEGRATIONS_AND_REVIEW_FIXES_GROWTH_BYTES + WORKFLOW_DIAGRAMS_GROWTH_BYTES
    + WORKTREE_REUSE_AND_ROUNDTRIP_GROWTH_BYTES + BENCHMARK_DOCS_AND_TEST6_HASHES_GROWTH_BYTES
    + REVIEW_HARDENING_GROWTH_BYTES + PATCH_191_TERMINOLOGY_AND_NOTES_BYTES
    + PATCH_192_CODEX_CODEMODE_AND_NOTES_BYTES + SOURCE_SYNC_GROWTH_BYTES
    + BILINGUAL_ROOT_README_GROWTH_BYTES + PERMISSION_POLICY_GATE_GROWTH_BYTES
    + AGY_CLI_WAIT_AND_DELIVERY_REPORT_BYTES + EXECUTION_CONTROL_AND_CHECKS_BYTES + MANAGED_RUN_AND_REVIEW_BYTES
    + HOST_VERIFICATION_GROWTH_BYTES + WINDOWS_WORKTREE_VERIFICATION_GROWTH_BYTES
    + ISOLATED_PLACEMENT_M1_GROWTH_BYTES + ISOLATED_PLACEMENT_M2_M3_GROWTH_BYTES
    + ISOLATED_RECOVERY_GROWTH_BYTES + THREE_HOST_GROWTH_BYTES
    + SIDEBAR_GROUPING_AND_EMPTY_WS_CLEANUP_BYTES;
  assert.ok(total < 3_120_000 + growth, `unpacked size grew unexpectedly: ${total} bytes`);
  const RELEASE_BUDGET_BYTES = 3_080_000;
  const budget = RELEASE_BUDGET_BYTES + growth;
  assert.ok(total <= RELEASE_BUDGET_BYTES + growth,
    `the archive with task record tools must fit ${budget} bytes, saw ${total}`);
  const largest = PACKED.map((path) => ({ path, size: statSync(join(ROOT, path)).size }))
    .sort((left, right) => right.size - left.size)[0];
  assert.ok(largest.size < 500_000, `unexpectedly large packed file: ${largest.path}`);
  assert.ok(['lib/client.js', 'src/jobs/engine.js'].includes(largest.path),
    `the largest file must be one of the two known big sources, saw ${largest.path}`);
});

// ---------------------------------------------------------------------------
// 3. npm's own answer, cross-checked against the computed allowlist
// ---------------------------------------------------------------------------

/**
 * Resolve the npm CLI entry point beside the running Node.js.
 * @returns {string} absolute path, or `''` when npm is not installed beside Node.
 */
function npmCliPath() {
  const candidate = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return existsSync(candidate) ? candidate : '';
}

/**
 * Run `npm pack --dry-run --json` without a tarball and without pipes.
 *
 * stdout/stderr go to files under a temp directory because a piped child fails
 * with EPERM in the confined sandbox; the temp directory is removed afterwards.
 * @returns {{ ok: true, paths: string[] } | { ok: false, reason: string }} result.
 */
function readNpmPackList() {
  const npmCli = npmCliPath();
  if (npmCli === '') return { ok: false, reason: 'npm CLI not found beside Node.js' };
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-delegate-pack-'));
  try {
    const stdout = join(scratch, 'stdout.json');
    const stderr = join(scratch, 'stderr.txt');
    const fd = { out: null, err: null };
    let result;
    try {
      // eslint-disable-next-line no-restricted-syntax -- file descriptors, not pipes
      fd.out = openSyncFallback(stdout);
      fd.err = openSyncFallback(stderr);
      result = spawnSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json', '--cache', join(scratch, 'cache')], {
        cwd: ROOT,
        stdio: ['ignore', fd.out, fd.err],
      });
    } catch (error) {
      return { ok: false, reason: `npm could not be spawned: ${error?.code ?? error?.message}` };
    } finally {
      for (const handle of [fd.out, fd.err]) if (handle !== null) closeFallback(handle);
    }
    if (result.error !== undefined) {
      // EPERM is the documented stdio/spawn boundary of the confined sandbox.
      return { ok: false, reason: `npm spawn failed: ${result.error.code ?? result.error.message}` };
    }
    const text = readFileSync(stdout, 'utf8');
    if (result.status !== 0 || text.trim() === '') {
      const errors = readFileSync(stderr, 'utf8').trim();
      return { ok: false, reason: `npm pack exited ${result.status}: ${errors.slice(0, 400)}` };
    }
    const report = JSON.parse(text);
    const paths = (report[0]?.files ?? []).map((file) => file.path).sort();
    return { ok: true, paths };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// `openSync`/`closeSync` are used directly: a read-only sandbox that forbids them
// makes the spawn attempt throw, and that throw is reported as the skip reason.
/** Open a file for writing, or throw the underlying error. */
function openSyncFallback(path) {
  return openSync(path, 'w');
}

/** Close a file handle, ignoring an already-closed descriptor. */
function closeFallback(handle) {
  try {
    closeSync(handle);
  } catch {
    // nothing to release
  }
}

test('npm pack --dry-run reports exactly the computed archive', (t) => {
  const packed = readNpmPackList();
  if (packed.ok !== true) {
    t.skip(`npm pack not observable here (${packed.reason}); the computed-allowlist tests above still ran`);
    return;
  }

  assert.deepEqual(packed.paths, PACKED, 'npm pack and the manifest-derived expectation disagree');

  for (const path of packed.paths) {
    assert.ok(!path.startsWith('tests/'), `test file packed: ${path}`);
    assert.ok(!path.startsWith('node_modules/'), `dependency packed: ${path}`);
    assert.ok(!/(^|\/)\.probe-/u.test(path), `probe packed: ${path}`);
  }
  for (const path of ['README.md', 'LICENSE', 'bin/dsh-delegate-mcp.js', 'lib/client.js', 'cordis.patch.yml']) {
    assert.ok(packed.paths.includes(path), `npm pack omitted ${path}`);
  }
});
