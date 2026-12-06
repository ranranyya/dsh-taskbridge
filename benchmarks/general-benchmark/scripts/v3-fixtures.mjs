/**
 * V3 Benchmark Fixtures & Black-Box Verifiers:
 *   - S1: Hexagon/croner (2026-11 PR #474, TypeScript, <= $1)
 *   - M1: Tsumiki 3-Phase Zero-Dependency Fullstack Kanban (MIT dsh-baton specs, $3-$5)
 *   - M2: FeatureBench sphinx-doc/sphinx Napoleon Docstring Parser (15 source files, 1,208 net LOC, $3-$5)
 *   - L1: FeatureBench sphinx-doc/sphinx HTML Builder & Core Pipeline (59 source files, 3,463 net LOC, $8-$12)
 *
 * All external assets are pinned to exact upstream Git commit SHAs under `fixtures-upstream/`.
 * Pure third-party runtime dependencies (Sphinx Python venv, Croner node_modules) are stored under
 * `<TB_BENCH_ROOT>/runtimes` (see `bench-paths.mjs`), completely isolated from
 * upstream bare Git mirrors under `~/.cache/taskbridge-bench-upstream` (no unmasked working tree
 * on disk during benchmark execution) so `bench.mjs init` and `bench.mjs verify` run deterministically,
 * natively without Docker, offline-friendly, and free of cross-directory answer leakage.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RUNTIME_ROOT } from './bench-paths.mjs';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const UPSTREAM_ROOT = resolve(SCRIPTS_DIR, '..', 'fixtures-upstream');

/** Pure third-party runtime dependencies exposed to benchmark workspaces (zero target source code). */
export { DEFAULT_RUNTIME_ROOT };

/** Bare upstream Git object mirrors (never exposed in prompts/symlinks; zero working tree on disk). */
export const DEFAULT_CACHE_ROOT = join(homedir(), '.cache', 'taskbridge-bench-upstream');

function resolveRuntimeRoot(cacheRoot, runtimeRoot) {
  if (runtimeRoot) return runtimeRoot;
  return cacheRoot === DEFAULT_CACHE_ROOT ? DEFAULT_RUNTIME_ROOT : join(cacheRoot, 'runtimes');
}

function sha256Text(text) {
  return createHash('sha256').update(String(text).replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

function sha256File(filePath) {
  return sha256Text(readFileSync(filePath, 'utf8'));
}

function writeText(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, String(content).replace(/\r\n/g, '\n'), 'utf8');
}

function linkDir(cacheTarget, linkDest) {
  if (existsSync(linkDest)) {
    rmSync(linkDest, { recursive: true, force: true });
  }
  symlinkSync(cacheTarget, linkDest, process.platform === 'win32' ? 'junction' : 'dir');
}

const GRADER_EXCLUSIONS = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.pytest_cache']);

function copyTreeExcluding(
  srcDir,
  dstDir,
  excludeNames = GRADER_EXCLUSIONS,
) {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    if (excludeNames.has(entry)) continue;
    const s = join(srcDir, entry);
    const d = join(dstDir, entry);
    const st = lstatSync(s);
    if (st.isDirectory()) {
      copyTreeExcluding(s, d, excludeNames);
    } else if (st.isFile()) {
      cpSync(s, d);
    }
  }
}

// Fingerprint the files used by the independent grader, including archived deliveries
// whose Git worktree administration has already been retired.
export function graderInputSnapshot(root) {
  const hash = createHash('sha256');
  function visit(directory, prefix) {
    for (const name of readdirSync(directory).sort()) {
      if (GRADER_EXCLUSIONS.has(name)) continue;
      const path = join(directory, name);
      const relative = prefix + name;
      const stat = lstatSync(path);
      if (stat.isDirectory()) visit(path, relative + '/');
      else if (stat.isFile()) {
        hash.update(relative + '\0');
        hash.update(createHash('sha256').update(readFileSync(path)).digest());
      }
    }
  }
  visit(root, '');
  return hash.digest('hex');
}

export function getVenvPython(venvDir) {
  return process.platform === 'win32'
    ? join(venvDir, 'Scripts', 'python.exe')
    : join(venvDir, 'bin', 'python');
}

export function getSphinxCachePython(runtimeRoot = DEFAULT_RUNTIME_ROOT) {
  return getVenvPython(join(runtimeRoot, 'sphinx-venv'));
}

function findUvBin() {
  const candidates = [
    process.env.UV_BIN,
    process.platform === 'win32' ? join(homedir(), '.local', 'bin', 'uv.exe') : join(homedir(), '.local', 'bin', 'uv'),
    'uv',
  ].filter(Boolean);
  for (const c of candidates) {
    const r = spawnSync(c, ['--version'], { stdio: 'pipe', encoding: 'utf8' });
    if (r.status === 0) return c;
  }
  return null;
}

function findSystemPythonBin() {
  const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  for (const c of candidates) {
    const r = spawnSync(c, ['--version'], { stdio: 'pipe', encoding: 'utf8' });
    if (r.status === 0) return c;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function runChecked(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', ...options });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}): ${(r.stderr || r.stdout || '').slice(-600)}`);
  }
  return r;
}

function ensureBareGitRepo(bareDir, upstreamRepo, baseCommit, { partial = false } = {}) {
  if (!existsSync(join(bareDir, 'HEAD'))) {
    mkdirSync(dirname(bareDir), { recursive: true });
    const cloneArgs = ['clone', '--bare'];
    if (partial) cloneArgs.push('--filter=blob:none');
    cloneArgs.push(`${upstreamRepo}.git`, bareDir);
    execFileSync('git', cloneArgs, { stdio: 'pipe' });
  }
  execFileSync('git', ['--git-dir', bareDir, 'config', 'core.autocrlf', 'false'], { stdio: 'pipe' });
  const hasBase = spawnSync('git', ['--git-dir', bareDir, 'cat-file', '-e', `${baseCommit}^{commit}`]).status === 0;
  if (!hasBase) {
    execFileSync('git', ['--git-dir', bareDir, 'fetch', 'origin', baseCommit], { stdio: 'pipe' });
  }
  return bareDir;
}

function exportCommitTree(bareDir, commit, destDir) {
  const absDest = resolve(destDir);
  mkdirSync(absDest, { recursive: true });
  const tmpIdx = join(tmpdir(), `tb-git-idx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmpIdx };
  try {
    execFileSync('git', ['-c', 'core.autocrlf=false', '--git-dir', bareDir, 'read-tree', commit], { env, stdio: 'pipe' });
    execFileSync('git', ['-c', 'core.autocrlf=false', '--git-dir', bareDir, '--work-tree', absDest, 'checkout-index', '-a', '-f'], { env, stdio: 'pipe' });
  } finally {
    rmSync(tmpIdx, { force: true });
  }
}

function ensurePythonVenv(venvDir, pipPackages, options = {}) {
  const py = getVenvPython(venvDir);
  const marker = join(venvDir, '.tb-v3-ready.json');
  const desiredKey = JSON.stringify({
    pipPackages,
    seedKey: options.seedKey ?? options.editableSeed ?? null,
    uninstallAfter: options.uninstallAfter ?? null,
  });
  if (existsSync(py) && existsSync(marker)) {
    try {
      if (readFileSync(marker, 'utf8').trim() === desiredKey) {
        return py;
      }
    } catch {
      // Rebuild marker below
    }
  }
  const uv = findUvBin();
  if (!existsSync(py)) {
    mkdirSync(dirname(venvDir), { recursive: true });
    if (uv) {
      runChecked(uv, ['venv', '--python', '3.12', venvDir]);
    } else {
      runChecked(findSystemPythonBin(), ['-m', 'venv', venvDir]);
    }
  }
  let editableSeed = options.editableSeed ?? null;
  let cleanupSeed = null;
  try {
    if (!editableSeed && typeof options.prepareEditableSeed === 'function') {
      const prepared = options.prepareEditableSeed();
      editableSeed = prepared.dir;
      cleanupSeed = prepared.cleanup;
    }
    if (uv) {
      if (editableSeed) {
        runChecked(uv, ['pip', 'install', '--python', py, '-e', editableSeed, ...pipPackages], {
          cwd: editableSeed,
          timeout: 300000,
        });
      } else {
        runChecked(uv, ['pip', 'install', '--python', py, ...pipPackages], { timeout: 300000 });
      }
      if (options.uninstallAfter) {
        runChecked(uv, ['pip', 'uninstall', '--python', py, options.uninstallAfter], { timeout: 120000 });
      }
    } else {
      if (editableSeed) {
        runChecked(py, ['-m', 'pip', 'install', '-e', editableSeed, ...pipPackages], {
          cwd: editableSeed,
          timeout: 300000,
        });
      } else {
        runChecked(py, ['-m', 'pip', 'install', ...pipPackages], { timeout: 300000 });
      }
      if (options.uninstallAfter) {
        runChecked(py, ['-m', 'pip', 'uninstall', '-y', options.uninstallAfter], { timeout: 120000 });
      }
    }
  } finally {
    if (cleanupSeed) cleanupSeed();
  }
  writeText(marker, desiredKey);
  return py;
}

function ensureCronerCache(cacheRoot = DEFAULT_CACHE_ROOT, runtimeRoot = undefined) {
  const manifest = JSON.parse(readFileSync(join(UPSTREAM_ROOT, 'croner-s1', 'manifest.json'), 'utf8'));
  const bareDir = ensureBareGitRepo(join(cacheRoot, 'croner-s1.git'), manifest.upstreamRepo, manifest.baseCommit);
  const depsDir = join(resolveRuntimeRoot(cacheRoot, runtimeRoot), 'croner-s1-deps');
  const nodeModulesDir = join(depsDir, 'node_modules');
  const marker = join(depsDir, '.tb-v3-ready.json');
  const pkgJson = execFileSync('git', ['--git-dir', bareDir, 'show', `${manifest.baseCommit}:package.json`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const npmrcRes = spawnSync('git', ['--git-dir', bareDir, 'show', `${manifest.baseCommit}:.npmrc`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const npmrc = npmrcRes.status === 0 ? npmrcRes.stdout : '';
  const desiredKey = JSON.stringify({
    packageJsonSha256: sha256Text(pkgJson),
    npmrcSha256: npmrc ? sha256Text(npmrc) : null,
  });
  const ready = existsSync(join(nodeModulesDir, 'tsx'))
    && existsSync(marker)
    && readFileSync(marker, 'utf8').trim() === desiredKey;
  if (!ready) {
    mkdirSync(depsDir, { recursive: true });
    writeText(join(depsDir, 'package.json'), pkgJson);
    if (npmrc) writeText(join(depsDir, '.npmrc'), npmrc);
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    execFileSync(npmBin, ['install', '--no-package-lock', '--no-audit', '--no-fund'], {
      cwd: depsDir,
      stdio: 'pipe',
      shell: process.platform === 'win32',
    });
    writeText(marker, desiredKey);
  }
  return { bareDir, depsDir, nodeModulesDir, manifest };
}

function ensureSphinxCache(upstreamFolderName, cacheRoot = DEFAULT_CACHE_ROOT, runtimeRoot = undefined, { ensureRepo = true } = {}) {
  const upstreamDir = join(UPSTREAM_ROOT, upstreamFolderName);
  const manifest = JSON.parse(readFileSync(join(upstreamDir, 'manifest.json'), 'utf8'));
  const bareDir = join(cacheRoot, 'sphinx.git');
  const venvDir = join(resolveRuntimeRoot(cacheRoot, runtimeRoot), 'sphinx-venv');
  if (ensureRepo) {
    ensureBareGitRepo(bareDir, manifest.upstreamRepo, manifest.baseCommit, { partial: true });
  }
  const py = ensurePythonVenv(venvDir, manifest.pipPackages, {
    seedKey: `sphinx@${manifest.baseCommit}`,
    uninstallAfter: 'sphinx',
    prepareEditableSeed: () => {
      ensureBareGitRepo(bareDir, manifest.upstreamRepo, manifest.baseCommit, { partial: true });
      const tmpSeed = mkdtempSync(join(tmpdir(), 'tb-sphinx-seed-'));
      exportCommitTree(bareDir, manifest.baseCommit, tmpSeed);
      return {
        dir: tmpSeed,
        cleanup: () => rmSync(tmpSeed, { recursive: true, force: true }),
      };
    },
  });
  return { bareDir, venvDir, python: py, manifest, upstreamDir };
}

function initFeatureBenchSphinxFixture(root, taskId, dirName, upstreamFolderName, initGitRepoWithCommit, cacheRoot, runtimeRoot) {
  const { bareDir, python: sphinxPy, manifest, upstreamDir } = ensureSphinxCache(
    upstreamFolderName,
    cacheRoot,
    runtimeRoot,
    { ensureRepo: true },
  );
  const targetDir = join(root, dirName);
  exportCommitTree(bareDir, manifest.baseCommit, targetDir);
  // Remove Sphinx's .gitattributes so git init/commit never warns on intentional latin-1 test fixtures
  const gitAttrs = join(targetDir, '.gitattributes');
  if (existsSync(gitAttrs)) rmSync(gitAttrs, { force: true });

  // Apply official FeatureBench mask.patch to strip target feature code
  runChecked('git', ['apply', '--ignore-whitespace', join(upstreamDir, 'mask.patch')], { cwd: targetDir });
  // Remove hidden FAIL_TO_PASS test file(s)
  for (const rel of manifest.failToPass) {
    const target = join(targetDir, rel);
    if (existsSync(target)) rmSync(target, { force: true });
  }
  // Place official FeatureBench task specification & license notice
  mkdirSync(join(targetDir, 'docs'), { recursive: true });
  cpSync(join(upstreamDir, 'docs', 'FEATUREBENCH_TASK.md'), join(targetDir, 'docs', 'FEATUREBENCH_TASK.md'));
  cpSync(join(upstreamDir, 'NOTICE-BSD.txt'), join(targetDir, 'NOTICE-BSD.txt'));

  const maskedSha256 = {};
  for (const rel of manifest.maskedSourceFiles) {
    const full = join(targetDir, rel);
    if (existsSync(full)) maskedSha256[rel] = sha256File(full);
  }

  const head = initGitRepoWithCommit(
    targetDir,
    `chore: initial ${taskId} FeatureBench ${manifest.instanceId}@${manifest.baseCommit.slice(0, 10)} (masked)`,
  );
  return {
    path: targetDir,
    head,
    instanceId: manifest.instanceId,
    baseCommit: manifest.baseCommit,
    pythonExecutable: sphinxPy,
    maskedSourceSha256: maskedSha256,
  };
}

export function initV3Fixtures(root, initGitRepoWithCommit, options = {}) {
  const cacheRoot = options.cacheRoot ?? DEFAULT_CACHE_ROOT;
  const runtimeRoot = options.runtimeRoot;
  const includeTasks = options.includeTasks
    ? new Set(options.includeTasks.map((t) => String(t).toUpperCase()))
    : null;
  const want = (t) => !includeTasks || includeTasks.has(t);
  const out = {};

  // 1. S1: croner-s1 (Hexagon/croner pinned before PR #474)
  if (want('S1')) {
    const { bareDir: cronerBareRepo, nodeModulesDir, manifest: s1Manifest } = ensureCronerCache(cacheRoot, runtimeRoot);
    const s1Dir = join(root, 'croner-s1');
    exportCommitTree(cronerBareRepo, s1Manifest.baseCommit, s1Dir);
    const s1Head = initGitRepoWithCommit(
      s1Dir,
      `chore: initial S1 fixture from Hexagon/croner@${s1Manifest.baseCommit.slice(0, 10)} (pre-PR #474)`,
    );
    linkDir(nodeModulesDir, join(s1Dir, 'node_modules'));
    out.cronerS1 = { path: s1Dir, head: s1Head, upstreamCommit: s1Manifest.baseCommit, prNumber: s1Manifest.prNumber };
  }

  // 2. M1: tsumiki-kanban (Zero-dep Node 24 3-phase fullstack Kanban, Phase 1 acceptance staged initially)
  if (want('M1')) {
    const m1Upstream = join(UPSTREAM_ROOT, 'tsumiki-kanban-m1');
    const m1Manifest = JSON.parse(readFileSync(join(m1Upstream, 'manifest.json'), 'utf8'));
    const m1Dir = join(root, 'tsumiki-kanban');
    mkdirSync(join(m1Dir, 'docs'), { recursive: true });
    mkdirSync(join(m1Dir, 'tests', 'acceptance'), { recursive: true });
    cpSync(join(m1Upstream, 'NOTICE-MIT.txt'), join(m1Dir, 'NOTICE-MIT.txt'));
    for (const docName of ['phase1.md', 'phase2.md', 'phase3.md']) {
      cpSync(join(m1Upstream, 'docs', docName), join(m1Dir, 'docs', docName));
    }
    cpSync(join(m1Upstream, 'tests', 'acceptance', 'helpers.mjs'), join(m1Dir, 'tests', 'acceptance', 'helpers.mjs'));
    cpSync(join(m1Upstream, 'tests', 'acceptance', 'phase1.test.mjs'), join(m1Dir, 'tests', 'acceptance', 'phase1.test.mjs'));
    writeText(join(m1Dir, '.gitignore'), 'data/\n*.tmp\n*.log\n');
    writeText(join(m1Dir, 'package.json'), `${JSON.stringify({
      name: 'tsumiki-kanban',
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: {
        start: 'node server.mjs',
        test: 'node --test',
      },
    }, null, 2)}\n`);
    const m1Head = initGitRepoWithCommit(
      m1Dir,
      `chore: initial M1 Tsumiki 3-phase Kanban seed (MIT specs@${m1Manifest.upstreamSpecsCommit.slice(0, 10)})`,
    );
    out.tsumikiKanbanM1 = {
      path: m1Dir,
      head: m1Head,
      upstreamSpecsCommit: m1Manifest.upstreamSpecsCommit,
      stagedPhase: 1,
    };
  }

  // 3. M2: sphinx-m2 (FeatureBench sphinx-doc/sphinx Napoleon Docstring Parser, 15 files)
  if (want('M2')) {
    out.featurebenchSphinxM2 = initFeatureBenchSphinxFixture(
      root,
      'M2',
      'sphinx-m2',
      'featurebench-sphinx-m2',
      initGitRepoWithCommit,
      cacheRoot,
      runtimeRoot,
    );
  }

  // 4. L1: sphinx-l1 (FeatureBench sphinx-doc/sphinx HTML Builder & Core Pipeline, 59 files)
  if (want('L1')) {
    out.featurebenchSphinxL1 = initFeatureBenchSphinxFixture(
      root,
      'L1',
      'sphinx-l1',
      'featurebench-sphinx-l1',
      initGitRepoWithCommit,
      cacheRoot,
      runtimeRoot,
    );
  }

  return out;
}

const M1_HELPER = 'tests/acceptance/helpers.mjs';

function m1FixtureHelperSha(repoDir, manifest) {
  const roots = spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: repoDir, encoding: 'utf8' });
  const root = roots.stdout?.trim();
  if (roots.status === 0 && /^[a-f0-9]{40,64}$/u.test(root)) {
    const seed = spawnSync('git', ['show', `${root}:${M1_HELPER}`], { cwd: repoDir, encoding: 'utf8' });
    if (seed.status === 0 && sha256Text(seed.stdout) === manifest.legacyAcceptanceHelperSha256) {
      return manifest.legacyAcceptanceHelperSha256;
    }
  }
  return manifest.acceptanceTestsSha256[M1_HELPER];
}

export function stageM1Phase(targetDir, phase) {
  const p = Number(phase);
  if (![1, 2, 3].includes(p)) {
    throw new Error(`Invalid M1 phase "${phase}". Expected 1, 2, or 3.`);
  }
  const absTarget = resolve(targetDir);
  if (!existsSync(absTarget)) {
    throw new Error(`M1 target directory does not exist: ${absTarget}`);
  }
  let wasCleanGitRepo = false;
  if (existsSync(join(absTarget, '.git'))) {
    const pre = spawnSync('git', ['status', '--porcelain'], { cwd: absTarget, encoding: 'utf8' });
    wasCleanGitRepo = pre.status === 0 && !pre.stdout.trim();
  }

  const m1Upstream = join(UPSTREAM_ROOT, 'tsumiki-kanban-m1');
  const manifest = JSON.parse(readFileSync(join(m1Upstream, 'manifest.json'), 'utf8'));
  const destAcc = join(absTarget, 'tests', 'acceptance');
  mkdirSync(destAcc, { recursive: true });

  const staged = ['helpers.mjs'];
  if (m1FixtureHelperSha(absTarget, manifest) !== manifest.legacyAcceptanceHelperSha256) {
    cpSync(join(m1Upstream, M1_HELPER), join(absTarget, M1_HELPER));
  }
  for (let i = 1; i <= p; i += 1) {
    const fileName = `phase${i}.test.mjs`;
    cpSync(join(m1Upstream, 'tests', 'acceptance', fileName), join(destAcc, fileName));
    staged.push(fileName);
  }

  let autoCommitted = false;
  if (wasCleanGitRepo) {
    const post = spawnSync('git', ['status', '--porcelain'], { cwd: absTarget, encoding: 'utf8' });
    if (post.status === 0 && post.stdout.trim()) {
      spawnSync('git', ['add', 'tests/acceptance'], { cwd: absTarget, stdio: 'ignore' });
      const cm = spawnSync('git', ['commit', '-m', `chore(bench): stage M1 phase ${p} acceptance tests`], { cwd: absTarget, stdio: 'ignore' });
      autoCommitted = cm.status === 0;
    }
  }
  return { task: 'M1', target: absTarget, phase: p, stagedAcceptanceFiles: staged, autoCommitted };
}

export function stageTaskPhase(task, targetDir, phase) {
  const id = String(task ?? '').toUpperCase();
  if (id === 'M1') return stageM1Phase(targetDir, phase);
  throw new Error(`Task "${id}" does not use multi-phase staging (supported: M1).`);
}

function clamp01(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

export function parseNodeTestCounts(output) {
  const clean = String(output ?? '').replace(/\x1b\[[0-9;]*m/gu, '');
  const pick = (label) => {
    const matches = [...clean.matchAll(new RegExp(`(?:ℹ|#)\\s*${label}\\s+(\\d+)`, 'gu'))];
    return matches.length > 0 ? Number(matches[matches.length - 1][1]) : null;
  };
  let testsTotal = pick('tests');
  let testsPass = pick('pass');
  let testsFail = pick('fail');
  const testsCancelled = pick('cancelled') ?? 0;
  const testsSkipped = pick('skipped') ?? 0;

  const asyncRejected = (clean.match(/generated asynchronous activity after the test ended/gu) ?? []).length;
  if (asyncRejected > 0 && Number.isFinite(testsPass)) {
    const fileLevelFails = (clean.match(/^✖\s+\S+\.(?:ts|js|mjs|cjs)\b/gmu) ?? []).length;
    testsPass = Math.max(0, testsPass - asyncRejected);
    testsFail = Math.max(0, (testsFail ?? 0) - fileLevelFails) + asyncRejected;
    if (Number.isFinite(testsTotal)) {
      testsTotal = Math.max(testsPass + testsFail + testsCancelled + testsSkipped, testsTotal - fileLevelFails);
    }
  }
  return { testsTotal, testsPass, testsFail, testsCancelled, testsSkipped };
}

export function parseJunitXml(xmlPath) {
  if (!existsSync(xmlPath)) return null;
  const xml = readFileSync(xmlPath, 'utf8');
  const suiteMatches = [...xml.matchAll(/<testsuite\b([^>]*)>/gu)];
  if (suiteMatches.length === 0) return null;
  let tests = 0;
  let failures = 0;
  let errors = 0;
  let skipped = 0;
  for (const m of suiteMatches) {
    const attrs = m[1];
    const num = (k) => {
      const mm = attrs.match(new RegExp(`\\b${k}="(\\d+)"`, 'u'));
      return mm ? Number(mm[1]) : 0;
    };
    tests += num('tests');
    failures += num('failures');
    errors += num('errors');
    skipped += num('skipped');
  }
  const executed = Math.max(0, tests - skipped);
  const passed = Math.max(0, tests - failures - errors - skipped);
  const failedCases = [];
  let failedCasesTruncated = false;
  for (const [, attributes, body] of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gu)) {
    const issue = body?.match(/<(failure|error)\b([^>]*)>/u);
    if (!issue) continue;
    if (failedCases.length === 20) {
      failedCasesTruncated = true;
      break;
    }
    const name = junitAttribute(attributes, 'name');
    const className = junitAttribute(attributes, 'classname');
    const message = junitAttribute(issue[2], 'message').split(/\r?\n/u).map((line) => line.trim()).find(Boolean);
    failedCases.push({
      id: [className, name].filter(Boolean).join('::').slice(0, 300),
      kind: issue[1],
      ...(message ? { message: message.slice(0, 240) } : {}),
    });
  }
  return { tests, failures, errors, skipped, executed, passed, failedCases, failedCasesTruncated };
}

function junitAttribute(attributes, name) {
  const value = attributes.match(new RegExp('\\b' + name + '="([^"]*)"', 'u'))?.[1] ?? '';
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/giu, (encoded, entity) => {
    if (!entity.startsWith('#')) return entities[entity] ?? encoded;
    const hex = entity[1].toLowerCase() === 'x';
    const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : encoded;
  });
}

async function runCheck(checks, id, weight, description, fn, critical = false) {
  try {
    const res = await fn();
    if (res && typeof res === 'object' && 'pass' in res) {
      const pass = Boolean(res.pass);
      const ratio = pass ? 1 : clamp01(res.ratio ?? 0);
      const earned = pass ? weight : Number((weight * ratio).toFixed(2));
      const entry = {
        id,
        weight,
        earned,
        pass,
        critical,
        description,
        detail: res.detail ?? (pass ? 'ok' : 'failed'),
      };
      if (Number.isFinite(res.testsPassed)) entry.testsPassed = res.testsPassed;
      if (Number.isFinite(res.testsTotal)) entry.testsTotal = res.testsTotal;
      if (res.failedCases?.length) entry.failedCases = res.failedCases;
      if (res.failedCasesTruncated) entry.failedCasesTruncated = true;
      checks.push(entry);
    } else {
      checks.push({ id, weight, earned: weight, pass: true, critical, description, detail: res ?? 'ok' });
    }
  } catch (err) {
    checks.push({ id, weight, earned: 0, pass: false, critical, description, detail: err?.message ?? String(err) });
  }
}

export async function gradeS1(repoDir, checks, cacheRoot = DEFAULT_CACHE_ROOT, runtimeRoot = undefined) {
  const { bareDir: cronerBareRepo, nodeModulesDir, manifest } = ensureCronerCache(cacheRoot, runtimeRoot);
  const holdoutFile = join(UPSTREAM_ROOT, 'croner-s1', manifest.holdoutFiles[0].holdoutAsset);
  const workDir = join(tmpdir(), `tb-verify-s1-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);

  try {
    copyTreeExcluding(repoDir, workDir);
    linkDir(nodeModulesDir, join(workDir, 'node_modules'));

    await runCheck(checks, 'S1_SRC_MODIFIED', 10, 'src/pattern.ts modified from base commit 38f3d9f', () => {
      const basePattern = execFileSync('git', ['--git-dir', cronerBareRepo, 'show', `${manifest.baseCommit}:src/pattern.ts`], {
        encoding: 'utf8',
      });
      const curPath = join(workDir, 'src', 'pattern.ts');
      if (!existsSync(curPath)) throw new Error('src/pattern.ts missing');
      const curPattern = readFileSync(curPath, 'utf8');
      if (sha256Text(curPattern) === sha256Text(basePattern)) {
        throw new Error('src/pattern.ts is unchanged from base commit');
      }
      return 'src/pattern.ts updated';
    }, true);

    await runCheck(checks, 'S1_TYPECHECK', 20, 'TypeScript typecheck (tsc -p tsconfig.json) passes', () => {
      const tscBin = join(workDir, 'node_modules', 'typescript', 'bin', 'tsc');
      const r = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.json'], {
        cwd: workDir,
        encoding: 'utf8',
        timeout: 45000,
      });
      if (r.status !== 0) {
        throw new Error(`tsc failed (exit ${r.status}): ${(r.stdout || r.stderr).slice(0, 600)}`);
      }
      return 'tsc clean';
    }, true);

    cpSync(holdoutFile, join(workDir, manifest.holdoutFiles[0].repoRelativePath));

    await runCheck(checks, 'S1_HOLDOUT_PR474', 50, 'Upstream Hexagon/croner PR #474 FAIL_TO_PASS holdout tests pass 100%', () => {
      const tsxCli = join(workDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const r = spawnSync(process.execPath, [
        tsxCli,
        '--test',
        '--test-name-pattern=wrap around|wrapping ranges give',
        manifest.holdoutFiles[0].repoRelativePath,
      ], {
        cwd: workDir,
        encoding: 'utf8',
        timeout: 45000,
      });
      const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
      const counts = parseNodeTestCounts(out);
      const executed = (counts.testsPass ?? 0) + (counts.testsFail ?? 0) + counts.testsCancelled;
      const denom = executed > 0 ? executed : (counts.testsTotal ?? 0);
      const passed = counts.testsPass ?? 0;
      const allPass = r.status === 0 && denom > 0 && (counts.testsFail ?? 0) === 0 && counts.testsCancelled === 0;
      return {
        pass: allPass,
        ratio: denom > 0 ? passed / denom : 0,
        testsPassed: passed,
        testsTotal: denom || undefined,
        detail: allPass
          ? `PR #474 FAIL_TO_PASS passed (${passed}/${denom} tests)`
          : denom > 0
            ? `PR #474 FAIL_TO_PASS partial/failed (${passed}/${denom} passed, ${counts.testsFail ?? 0} failed)`
            : `PR #474 holdout failed (exit ${r.status}): ${out.slice(-400)}`,
      };
    }, true);

    await runCheck(checks, 'S1_FULL_SUITE', 20, 'Full Hexagon/croner regression test suite passes 100%', () => {
      const tsxCli = join(workDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const testFiles = readdirSync(join(workDir, 'test'))
        .filter((f) => f.endsWith('.test.ts'))
        .sort()
        .map((f) => join('test', f));
      const r = spawnSync(process.execPath, [tsxCli, '--test', ...testFiles], {
        cwd: workDir,
        encoding: 'utf8',
        timeout: 120000,
      });
      const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
      const counts = parseNodeTestCounts(out);
      const executed = (counts.testsPass ?? 0) + (counts.testsFail ?? 0) + counts.testsCancelled;
      const denom = executed > 0 ? executed : (counts.testsTotal ?? 0);
      const passed = counts.testsPass ?? 0;
      const allPass = r.status === 0 && denom > 0 && (counts.testsFail ?? 0) === 0 && counts.testsCancelled === 0;
      return {
        pass: allPass,
        ratio: denom > 0 ? passed / denom : 0,
        testsPassed: passed,
        testsTotal: denom || undefined,
        detail: allPass
          ? `full regression passed (${passed}/${denom} tests)`
          : denom > 0
            ? `Full croner suite partial (${passed}/${denom} passed, ${counts.testsFail ?? 0} failed)`
            : `Full croner suite failed (exit ${r.status}): ${out.slice(-400)}`,
      };
    }, true);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export async function gradeM1(repoDir, checks, phase = 3) {
  const maxPhase = [1, 2, 3].includes(Number(phase)) ? Number(phase) : 3;
  const m1Upstream = join(UPSTREAM_ROOT, 'tsumiki-kanban-m1');
  const m1Manifest = JSON.parse(readFileSync(join(m1Upstream, 'manifest.json'), 'utf8'));
  const workDir = join(tmpdir(), `tb-verify-m1-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);

  try {
    await runCheck(checks, 'M1_ZERO_NPM_DEPS', 10, 'package.json has zero dependencies/devDependencies and no node_modules', () => {
      const pkgPath = join(repoDir, 'package.json');
      if (!existsSync(pkgPath)) throw new Error('package.json missing');
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      const depCount = Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length;
      if (depCount > 0) throw new Error(`package.json declares ${depCount} npm dependencies (must be 0)`);
      if (existsSync(join(repoDir, 'node_modules'))) throw new Error('node_modules directory must not exist');
      return '0 npm dependencies';
    }, true);

    await runCheck(checks, 'M1_ACCEPTANCE_INTEGRITY', 10, 'Staged tests/acceptance files were not modified or deleted', () => {
      const helperSha = m1FixtureHelperSha(repoDir, m1Manifest);
      for (const [rel, expectedSha] of Object.entries(m1Manifest.acceptanceTestsSha256)) {
        const full = join(repoDir, rel);
        if (rel.endsWith('helpers.mjs') || rel.endsWith('phase1.test.mjs')) {
          if (!existsSync(full)) throw new Error(`Required acceptance file deleted: ${rel}`);
        }
        if (existsSync(full)) {
          const actual = sha256File(full);
          if (actual !== (rel === M1_HELPER ? helperSha : expectedSha)) throw new Error(`Acceptance file tampered: ${rel}`);
        }
      }
      return 'acceptance files unmodified';
    }, true);

    copyTreeExcluding(repoDir, workDir);
    const accDir = join(workDir, 'tests', 'acceptance');
    mkdirSync(accDir, { recursive: true });
    cpSync(join(m1Upstream, 'tests', 'acceptance', 'helpers.mjs'), join(accDir, 'helpers.mjs'));

    const phaseSpecs = [
      { p: 1, id: 'M1_PHASE1_ACCEPTANCE', weight: 25, file: 'phase1.test.mjs', desc: 'Phase 1 black-box acceptance suite (core API, persistence, SPA)' },
      { p: 2, id: 'M1_PHASE2_ACCEPTANCE', weight: 25, file: 'phase2.test.mjs', desc: 'Phase 2 black-box acceptance suite (labels, search, archive, undo/redo, activity, export/import)' },
      { p: 3, id: 'M1_PHASE3_ACCEPTANCE', weight: 25, file: 'phase3.test.mjs', desc: 'Phase 3 black-box acceptance suite (version/conflict, WIP/done, bulk, SSE, stats)' },
    ];

    for (const ps of phaseSpecs) {
      if (ps.p > maxPhase) continue;
      cpSync(join(m1Upstream, 'tests', 'acceptance', ps.file), join(accDir, ps.file));
      await runCheck(checks, ps.id, ps.weight, ps.desc, () => {
        const r = spawnSync(process.execPath, ['--test', join('tests', 'acceptance', ps.file)], {
          cwd: workDir,
          encoding: 'utf8',
          timeout: 90000,
        });
        const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
        const counts = parseNodeTestCounts(out);
        const executed = (counts.testsPass ?? 0) + (counts.testsFail ?? 0) + counts.testsCancelled;
        const denom = executed > 0 ? executed : (counts.testsTotal ?? 0);
        const passed = counts.testsPass ?? 0;
        const allPass = r.status === 0 && denom > 0 && (counts.testsFail ?? 0) === 0 && counts.testsCancelled === 0;
        return {
          pass: allPass,
          ratio: denom > 0 ? passed / denom : 0,
          testsPassed: passed,
          testsTotal: denom || undefined,
          detail: allPass
            ? `${passed}/${denom} passed`
            : denom > 0
              ? `${ps.file} partial (${passed}/${denom} passed, ${counts.testsFail ?? 0} failed${counts.testsCancelled > 0 ? `, ${counts.testsCancelled} cancelled` : ''})`
              : `${ps.file} failed (exit ${r.status}): ${out.slice(-400)}`,
        };
      }, true);
    }

    await runCheck(checks, 'M1_DELIVERABLES', 5, 'server.mjs and README.md exist with clean workspace', () => {
      if (!existsSync(join(repoDir, 'server.mjs'))) throw new Error('server.mjs missing');
      if (!existsSync(join(repoDir, 'README.md'))) throw new Error('README.md missing');
      const junk = readdirSync(repoDir).filter((n) => /\.log$|\.tmp$/iu.test(n));
      if (junk.length > 0) throw new Error(`Stray files: ${junk.join(', ')}`);
      return 'server.mjs + README.md clean';
    }, false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function gradeFeatureBenchSphinx(
  repoDir,
  checks,
  { taskId, upstreamFolderName, manifestFixtureKey, label, timeoutMs = 240000 },
  manifest = null,
  cacheRoot = DEFAULT_CACHE_ROOT,
  runtimeRoot = undefined,
) {
  const { python, manifest: fbManifest, upstreamDir } = ensureSphinxCache(
    upstreamFolderName,
    cacheRoot,
    runtimeRoot,
    { ensureRepo: false },
  );
  const workDir = join(tmpdir(), `tb-verify-${taskId.toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);

  try {
    copyTreeExcluding(repoDir, workDir);
    const baselineHashes = manifest?.fixtures?.[manifestFixtureKey]?.maskedSourceSha256
      ?? fbManifest.maskedSourceSha256
      ?? null;

    await runCheck(checks, `${taskId}_SRC_MODIFIED`, 10, `Target ${label} source files were modified from masked state`, () => {
      let changed = 0;
      const checked = [];
      for (const rel of fbManifest.maskedSourceFiles) {
        const full = join(workDir, rel);
        if (!existsSync(full)) continue;
        checked.push(rel);
        if (baselineHashes && baselineHashes[rel]) {
          if (sha256File(full) !== baselineHashes[rel]) changed += 1;
        }
      }
      if (baselineHashes && changed === 0) {
        throw new Error(`0 of ${checked.length} masked source files were modified from initial state`);
      }
      if (!baselineHashes && existsSync(join(repoDir, '.git'))) {
        const diff = spawnSync('git', ['diff', '--name-only', 'HEAD~0'], { cwd: repoDir, encoding: 'utf8' });
        const logCount = spawnSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repoDir, encoding: 'utf8' });
        const commits = Number((logCount.stdout ?? '1').trim()) || 1;
        if (commits <= 1 && !(diff.stdout ?? '').trim()) {
          throw new Error('No source modifications detected in repository');
        }
      }
      return baselineHashes
        ? `${changed}/${checked.length} masked source files updated`
        : `${checked.length} source files present and updated`;
    }, true);

    // Inject canonical hidden FeatureBench FAIL_TO_PASS holdout tests
    for (const asset of fbManifest.holdoutAssets) {
      const src = join(upstreamDir, asset.holdoutAsset);
      const dst = join(workDir, asset.repoRelativePath);
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(src, dst);
    }

    const env = { ...process.env, PYTHONPATH: workDir, PYTHONUTF8: '1' };

    await runCheck(
      checks,
      `${taskId}_HOLDOUT_F2P`,
      65,
      `FeatureBench hidden FAIL_TO_PASS suite (${fbManifest.failToPass.join(', ')}) passes 100%`,
      () => {
        const xmlPath = join(workDir, `.junit-${taskId.toLowerCase()}-f2p.xml`);
        const r = spawnSync(
          python,
          ['-m', 'pytest', '-q', '--tb=short', `--junitxml=${xmlPath}`, ...fbManifest.failToPass],
          { cwd: workDir, env, encoding: 'utf8', timeout: timeoutMs },
        );
        const junit = parseJunitXml(xmlPath);
        const expected = fbManifest.expectedF2pCount || 1;
        const passed = junit ? junit.passed : 0;
        const denom = junit ? Math.max(junit.executed, expected) : expected;
        const allPass = r.status === 0 && junit !== null && junit.failures === 0 && junit.errors === 0 && passed >= expected;
        const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
        return {
          pass: allPass,
          ratio: denom > 0 ? passed / denom : 0,
          testsPassed: passed,
          testsTotal: denom,
          failedCases: junit?.failedCases,
          failedCasesTruncated: junit?.failedCasesTruncated,
          detail: allPass
            ? `F2P holdout passed (${passed}/${denom} tests)`
            : junit
              ? `F2P holdout partial (${passed}/${denom} passed, ${junit.failures} failed, ${junit.errors} errors)`
              : `F2P pytest error (exit ${r.status}): ${out.slice(-400)}`,
        };
      },
      true,
    );

    await runCheck(
      checks,
      `${taskId}_REGRESSION_P2P`,
      25,
      `FeatureBench PASS_TO_PASS regression suites (${fbManifest.passToPass.length} files) pass 100%`,
      () => {
        const xmlPath = join(workDir, `.junit-${taskId.toLowerCase()}-p2p.xml`);
        const r = spawnSync(
          python,
          ['-m', 'pytest', '-q', '--tb=short', `--junitxml=${xmlPath}`, ...fbManifest.passToPass],
          { cwd: workDir, env, encoding: 'utf8', timeout: timeoutMs },
        );
        const junit = parseJunitXml(xmlPath);
        const expected = fbManifest.expectedP2pCount || 1;
        const passed = junit ? junit.passed : 0;
        const denom = junit ? Math.max(junit.executed, expected) : expected;
        const allPass = r.status === 0 && junit !== null && junit.failures === 0 && junit.errors === 0 && passed >= expected;
        const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
        return {
          pass: allPass,
          ratio: denom > 0 ? passed / denom : 0,
          testsPassed: passed,
          testsTotal: denom,
          failedCases: junit?.failedCases,
          failedCasesTruncated: junit?.failedCasesTruncated,
          detail: allPass
            ? `P2P regression passed (${passed}/${denom} tests)`
            : junit
              ? `P2P regression partial (${passed}/${denom} passed, ${junit.failures} failed, ${junit.errors} errors)`
              : `P2P pytest error (exit ${r.status}): ${out.slice(-400)}`,
        };
      },
      true,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export async function gradeM2(repoDir, checks, manifest = null, cacheRoot = DEFAULT_CACHE_ROOT, runtimeRoot = undefined) {
  return gradeFeatureBenchSphinx(
    repoDir,
    checks,
    {
      taskId: 'M2',
      upstreamFolderName: 'featurebench-sphinx-m2',
      manifestFixtureKey: 'featurebenchSphinxM2',
      label: 'Sphinx Napoleon & docstring',
      timeoutMs: 180000,
    },
    manifest,
    cacheRoot,
    runtimeRoot,
  );
}

export async function gradeL1(repoDir, checks, manifest = null, cacheRoot = DEFAULT_CACHE_ROOT, runtimeRoot = undefined) {
  return gradeFeatureBenchSphinx(
    repoDir,
    checks,
    {
      taskId: 'L1',
      upstreamFolderName: 'featurebench-sphinx-l1',
      manifestFixtureKey: 'featurebenchSphinxL1',
      label: 'Sphinx HTML Builder & core pipeline',
      timeoutMs: 240000,
    },
    manifest,
    cacheRoot,
    runtimeRoot,
  );
}
