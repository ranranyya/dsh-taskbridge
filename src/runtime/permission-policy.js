// Deterministic, zero-dependency, fail-closed permission policy gate for delegated runs.
//
// Standing sandbox mode ALWAYS remains `workspace-write`. This module runs inside
// `PermissionBridge.answer()` ONLY when a live task workspace root is bound, providing
// three-way deterministic triage (`reject > allow > ask`) so routine safe verification
// runs (including Windows external venv `python -m pytest` with `Set-Location` /
// `$env:PYTHONPATH` preambles) and obvious forbidden probes (`python -c`, `node -e`,
// out-of-workspace redirections, git history mutations) settle locally in 0 ms without
// waking the host model, while unknown/custom operations or mutated build configs fall
// closed to host commander review.
//
// Design properties (aligned with Progent / CaMeL / Conseca & Codex / Gemini CLI):
//   * Zero external npm dependencies (pure Node built-ins; avoids `shell-quote` CVEs
//     and large WASM parser payloads).
//   * Strict linear-time O(n) dialect-aware lexical scanner (`pwsh` vs `posix`).
//   * Monotonic fail-closed semantics: any unmodeled operator, pipeline, subshell,
//     expansion, or truncation never guesses `allow` — it falls closed to `ask`.
//   * Baseline config integrity lock: `npm/pnpm/yarn/bun test|run ...` auto-allows ONLY
//     while `package.json` `scripts`, `.npmrc` and `Makefile` match the pre-worker digest.
//   * Content-pinned `task-command` metadata: normalizes command signatures (stripping
//     per-call `justification`/`timeout`) and pins SHA-256 digests of referenced workspace
//     scripts so post-approval mutations automatically invalidate the cached grant.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

/** Shell tool names evaluated by the deterministic policy gate. */
export const SHELL_TOOL_NAMES = Object.freeze(new Set([
  'bash',
  'sh',
  'zsh',
  'pwsh',
  'powershell',
  'cmd',
  'shell',
]));

/** Closed verdict vocabulary for local policy triage. */
export const POLICY_ACTIONS = Object.freeze({
  allow: 'allow',
  reject: 'reject',
  ask: 'ask',
});

/** Hard runtime bounds to prevent infinite-looping workers from spinning silently. */
export const POLICY_LIMITS = Object.freeze({
  maxAutoAllowsPerRun: 40,
  maxConsecutiveIdentical: 6,
  maxTaskCommandReuses: 8,
  maxStatements: 6,
  maxCommandChars: 8192,
  maxPinnedFiles: 12,
  maxHashBytes: 512 * 1024,
});

const BASELINE_CONFIG_FILES = Object.freeze([
  'package.json',
  '.npmrc',
  'Makefile',
  'GNUmakefile',
  'justfile',
]);

const PINNED_CONFIG_FILES = Object.freeze([
  'package.json',
  'pyproject.toml',
  'pytest.ini',
  '.npmrc',
  'Makefile',
]);

const SAFE_ENV_ALLOWLIST = new Set([
  'PYTHONPATH',
  'PYTHONDONTWRITEBYTECODE',
  'PYTHONIOENCODING',
  'PYTHONUTF8',
  'PYTHONWARNINGS',
  'CI',
  'NO_COLOR',
  'FORCE_COLOR',
  'TERM',
  'TZ',
  'LC_ALL',
  'LANG',
  'RUST_BACKTRACE',
  'CARGO_TERM_COLOR',
  'NODE_ENV',
]);

const DANGEROUS_ENV_NAMES = new Set([
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'PYTHONSTARTUP',
  'PYTHONHOME',
  'BASH_ENV',
  'ENV',
  'GIT_SSH_COMMAND',
  'GIT_EXTERNAL_DIFF',
  'GIT_EXEC_PATH',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'PSMODULEPATH',
  'PYTEST_ADDOPTS',
]);

const KNOWN_TOOLCHAIN_BINARIES = new Set([
  'git',
  'python',
  'python3',
  'py',
  'pytest',
  'mypy',
  'ruff',
  'flake8',
  'node',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'vitest',
  'jest',
  'tsc',
  'eslint',
  'biome',
  'cargo',
  'go',
]);

const READONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'ls-files',
  'describe',
  'shortlog',
]);

const FORBIDDEN_GIT_SUBCOMMANDS = new Set([
  'commit',
  'push',
  'tag',
  'reset',
  'clean',
  'rebase',
  'merge',
  'cherry-pick',
  'stash',
  'checkout',
  'switch',
  'remote',
  'config',
  'gc',
  'prune',
  'filter-branch',
]);

const ALLOWED_PYTHON_MODULES = new Set([
  'pytest',
  'unittest',
  'mypy',
  'ruff',
  'flake8',
]);

const SAFE_PYTEST_O_KEYS = new Set([
  'pythonpath',
  'asyncio_mode',
  'filterwarnings',
  'log_cli',
  'log_cli_level',
  'xfail_strict',
  'junit_family',
]);

const DESTRUCTIVE_OR_OVERWRITING_COMMANDS = new Set([
  'copy-item',
  'cp',
  'copy',
  'cpi',
  'move-item',
  'mv',
  'move',
  'mi',
  'remove-item',
  'rm',
  'del',
  'erase',
  'rd',
  'rmdir',
  'ri',
  'set-content',
  'sc',
  'add-content',
  'ac',
  'out-file',
  'tee-object',
  'tee',
  'new-item',
  'ni',
  'clear-content',
  'clc',
  'rename-item',
  'rni',
  'dd',
  'chmod',
  'chown',
  'icacls',
  'takeown',
  'truncate',
]);

const SENSITIVE_FILE_PATTERNS = [
  /(?:^|[/\\])\.env(?:\.[^/\\]+)?$/iu,
  /(?:^|[/\\])\.ssh(?:[/\\]|$)/iu,
  /(?:^|[/\\])\.aws(?:[/\\]|$)/iu,
  /(?:^|[/\\])id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/iu,
  /(?:^|[/\\])\.npmrc$/iu,
  /(?:^|[/\\])\.pypirc$/iu,
  /(?:^|[/\\])\.netrc$/iu,
  /(?:^|[/\\])\.git[/\\](?:hooks|config)(?:[/\\]|$)/iu,
];

const BENIGN_ENV_TEMPLATES = /(?:^|[/\\])\.env\.(?:example|sample|template|dist)$/iu;

function sha256Text(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function sha256Buffer(buf) {
  return `sha256:${createHash('sha256').update(buf).digest('hex')}`;
}

function stableCanonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map((entry) => stableCanonicalJson(entry)).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableCanonicalJson(value[key])}`).join(',')}}`;
  }
  return 'null';
}

/**
 * Resolve a filesystem path canonically without failing on non-existent leaf paths.
 * @param {string} targetPath - absolute or relative path.
 * @returns {string} canonical absolute path.
 */
export function canonicalizePath(targetPath) {
  const abs = resolve(String(targetPath));
  try {
    return realpathSync.native(abs);
  } catch {
    // Walk upward until an existing ancestor can be canonicalized, preserving leaf segments.
    const trailing = [];
    let current = abs;
    while (true) {
      const parent = dirname(current);
      if (parent === current) return normalize(abs);
      trailing.unshift(basename(current));
      current = parent;
      try {
        const realParent = realpathSync.native(current);
        return join(realParent, ...trailing);
      } catch {
        // Keep walking up.
      }
    }
  }
}

function comparablePath(p) {
  const normalized = canonicalizePath(p).replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Whether `candidatePath` lies at or strictly inside `workspaceRoot`.
 * @param {string} workspaceRoot - canonical workspace directory.
 * @param {string} candidatePath - path to verify.
 * @returns {boolean} true when contained inside `workspaceRoot`.
 */
export function isInsideWorkspace(workspaceRoot, candidatePath) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') return false;
  if (typeof candidatePath !== 'string' || candidatePath.trim() === '') return false;
  const rootCmp = comparablePath(workspaceRoot);
  const candCmp = comparablePath(candidatePath);
  if (candCmp === rootCmp) return true;
  const prefix = rootCmp.endsWith(sep) ? rootCmp : `${rootCmp}${sep}`;
  return candCmp.startsWith(prefix);
}

function tempRoots() {
  const roots = [tmpdir()];
  if (process.platform !== 'win32') roots.push('/tmp', '/var/tmp');
  return [...new Set(roots.filter(Boolean).map(comparablePath))];
}

function isInsideTempDir(candidatePath) {
  const candCmp = comparablePath(candidatePath);
  for (const rootCmp of tempRoots()) {
    if (candCmp === rootCmp) return true;
    const prefix = rootCmp.endsWith(sep) ? rootCmp : `${rootCmp}${sep}`;
    if (candCmp.startsWith(prefix)) return true;
  }
  return false;
}

function isSensitivePathToken(raw) {
  if (typeof raw !== 'string' || raw === '') return false;
  const cleaned = raw.replace(/^["']|["']$/gu, '').trim();
  if (cleaned === '') return false;
  if (BENIGN_ENV_TEMPLATES.test(cleaned)) return false;
  return SENSITIVE_FILE_PATTERNS.some((pattern) => pattern.test(cleaned));
}

/**
 * Hash a single workspace config file. For `package.json`, hashes the canonical
 * `scripts` object when valid JSON so unrelated metadata edits do not trip the lock.
 * @param {string} workspacePath - canonical workspace root.
 * @param {string} relPath - workspace-relative file path.
 * @returns {string | null} digest string, `'unreadable'`, or `null` if absent.
 */
function hashConfigFile(workspacePath, relPath) {
  const full = join(workspacePath, relPath);
  if (!existsSync(full)) return null;
  try {
    const st = statSync(full);
    if (!st.isFile() || st.size > POLICY_LIMITS.maxHashBytes) return 'unhashable';
    const raw = readFileSync(full);
    if (relPath === 'package.json') {
      try {
        const parsed = JSON.parse(raw.toString('utf8'));
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return sha256Text(stableCanonicalJson({
            scripts: parsed.scripts ?? null,
            packageManager: parsed.packageManager ?? null,
          }));
        }
      } catch {
        // Malformed JSON falls back to raw byte digest.
      }
    }
    return sha256Buffer(raw);
  } catch {
    return 'unreadable';
  }
}

/**
 * Snapshot pre-worker workspace build/script config digests for CaMeL-style integrity checks.
 * @param {string} workspacePath - execution workspace root.
 * @returns {{ workspacePath: string, digests: Record<string, string | null> } | null}
 */
export function captureBaselineConfigSnapshot(workspacePath) {
  if (typeof workspacePath !== 'string' || workspacePath.trim() === '' || !isAbsolute(workspacePath)) {
    return null;
  }
  const canonicalRoot = canonicalizePath(workspacePath);
  const digests = Object.create(null);
  for (const rel of BASELINE_CONFIG_FILES) {
    digests[rel] = hashConfigFile(canonicalRoot, rel);
  }
  return Object.freeze({
    workspacePath: canonicalRoot,
    digests: Object.freeze(digests),
  });
}

/**
 * Verify that tracked workspace script/build config files have not changed since task start.
 * @param {object | null} snapshot - result of {@link captureBaselineConfigSnapshot}.
 * @param {string[]} [relPaths] - subset of tracked relative paths.
 * @returns {boolean} true only when every tracked file digest matches the baseline snapshot.
 */
export function isBaselineConfigIntact(snapshot, relPaths = BASELINE_CONFIG_FILES) {
  if (snapshot === null || snapshot === undefined || typeof snapshot.workspacePath !== 'string') return false;
  for (const rel of relPaths) {
    if (!Object.prototype.hasOwnProperty.call(snapshot.digests, rel)) return false;
    const expected = snapshot.digests[rel];
    const current = hashConfigFile(snapshot.workspacePath, rel);
    if (current === 'unreadable' || current === 'unhashable') return false;
    if (current !== expected) return false;
  }
  return true;
}

function dialectForTool(toolName) {
  const lower = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  if (lower === 'pwsh' || lower === 'powershell') return 'pwsh';
  if (lower === 'cmd') return 'cmd';
  return 'posix';
}

function normalizeBinaryName(rawToken) {
  if (typeof rawToken !== 'string' || rawToken.trim() === '') return '';
  const unquoted = rawToken.trim().replace(/^["']|["']$/gu, '');
  const base = basename(unquoted.replace(/\\/gu, '/')).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/u, '');
}

/**
 * Strictly linear-time O(n) lexical scanner for simple POSIX/PowerShell command statements.
 * Any unmodeled shell construct (pipelines, subshells, logical chains, redirections,
 * unsafe expansions, unterminated quotes) is flagged explicitly so callers fail closed.
 * @param {string} rawCommand - raw command text.
 * @param {'pwsh'|'posix'|'cmd'} dialect - shell dialect.
 * @returns {object} parsed statement list and structural hazard flags.
 */
export function scanShellCommand(rawCommand, dialect = 'posix') {
  if (typeof rawCommand !== 'string') {
    return { ok: false, reason: 'command-not-string', statements: [], hazards: {} };
  }
  const command = rawCommand.trim();
  if (command === '' || command.length > POLICY_LIMITS.maxCommandChars || command.includes('\0')) {
    return { ok: false, reason: 'command-bounds', statements: [], hazards: {} };
  }

  const hazards = {
    hasPipe: false,
    hasLogicalChain: false,
    hasBackgroundAmp: false,
    hasSubshell: false,
    hasBacktick: false,
    hasParensOrBraces: false,
    hasRedirection: false,
    hasNonTrivialExpansion: false,
    redirectionTargets: [],
  };

  const statements = [];
  let currentTokens = [];
  let token = '';
  let tokenHasContent = false;
  let tokenQuote = null; // null | "'" | '"'
  let tokenWasQuoted = false;
  let expectingRedirectTarget = false;

  const pushToken = () => {
    if (!tokenHasContent) return;
    if (expectingRedirectTarget) {
      hazards.redirectionTargets.push(token);
      expectingRedirectTarget = false;
    }
    currentTokens.push({ text: token, quoted: tokenWasQuoted });
    token = '';
    tokenHasContent = false;
    tokenWasQuoted = false;
  };

  const pushStatement = () => {
    pushToken();
    if (currentTokens.length > 0) {
      statements.push(currentTokens);
      currentTokens = [];
    }
    expectingRedirectTarget = false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = i + 1 < command.length ? command[i + 1] : '';

    if (tokenQuote === "'") {
      if (ch === "'") {
        // PowerShell escapes single quote inside single quotes as `''`.
        if (dialect === 'pwsh' && next === "'") {
          token += "'";
          i += 1;
          continue;
        }
        tokenQuote = null;
        continue;
      }
      token += ch;
      continue;
    }

    if (tokenQuote === '"') {
      if (ch === '"') {
        tokenQuote = null;
        continue;
      }
      if (dialect === 'pwsh' && ch === '`') {
        hazards.hasBacktick = true;
        token += ch;
        continue;
      }
      if (dialect !== 'pwsh' && ch === '\\' && (next === '"' || next === '\\' || next === '$' || next === '`')) {
        token += next;
        i += 1;
        continue;
      }
      if (ch === '`') {
        hazards.hasBacktick = true;
      }
      if (ch === '$' && (next === '(' || next === '{')) {
        hazards.hasSubshell = true;
      } else if (ch === '$') {
        hazards.hasNonTrivialExpansion = true;
      }
      token += ch;
      continue;
    }

    // Unquoted mode.
    if (ch === ' ' || ch === '\t') {
      pushToken();
      continue;
    }
    if (ch === '\r' || ch === '\n' || ch === ';') {
      pushStatement();
      continue;
    }
    if (ch === "'" || ch === '"') {
      tokenQuote = ch;
      tokenHasContent = true;
      tokenWasQuoted = true;
      continue;
    }
    if (ch === '`') {
      hazards.hasBacktick = true;
      token += ch;
      tokenHasContent = true;
      continue;
    }
    if (ch === '|') {
      if (next === '|') {
        hazards.hasLogicalChain = true;
        i += 1;
      } else {
        hazards.hasPipe = true;
      }
      pushStatement();
      continue;
    }
    if (ch === '&') {
      if (next === '&') {
        hazards.hasLogicalChain = true;
        i += 1;
        pushStatement();
        continue;
      }
      if (next === '>') {
        hazards.hasRedirection = true;
        expectingRedirectTarget = true;
        i += 1;
        pushToken();
        continue;
      }
      // In PowerShell, a bare `&` as the very first token of a statement is the call operator.
      if (dialect === 'pwsh' && currentTokens.length === 0 && !tokenHasContent && (next === ' ' || next === '\t')) {
        currentTokens.push({ text: '&', quoted: false, callOperator: true });
        continue;
      }
      hazards.hasBackgroundAmp = true;
      pushStatement();
      continue;
    }
    if (ch === '>' || ch === '<') {
      // Allow benign `2>&1` stdout/stderr merge when no file redirection occurs.
      if (ch === '>' && token === '2' && next === '&' && command[i + 2] === '1') {
        token = '';
        tokenHasContent = false;
        tokenWasQuoted = false;
        i += 2;
        continue;
      }
      // Strip preceding fd digit (e.g. `1>`, `2>`, `*>`) attached to redirect operator.
      if (ch === '>' && (token === '1' || token === '2' || token === '*')) {
        token = '';
        tokenHasContent = false;
        tokenWasQuoted = false;
      }
      pushToken();
      hazards.hasRedirection = true;
      if (ch === '>' && next === '>') i += 1;
      expectingRedirectTarget = true;
      continue;
    }
    if (ch === '$' && (next === '(' || next === '{')) {
      hazards.hasSubshell = true;
      token += ch;
      tokenHasContent = true;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      hazards.hasParensOrBraces = true;
      token += ch;
      tokenHasContent = true;
      continue;
    }
    if (ch === '#' && !tokenHasContent) {
      // Unquoted shell comment runs to end of line.
      while (i + 1 < command.length && command[i + 1] !== '\n') i += 1;
      continue;
    }
    if (dialect !== 'pwsh' && ch === '\\' && next !== '' && next !== '\n' && next !== '\r') {
      token += next;
      tokenHasContent = true;
      i += 1;
      continue;
    }
    token += ch;
    tokenHasContent = true;
  }

  if (tokenQuote !== null) {
    return { ok: false, reason: 'unterminated-quote', statements: [], hazards };
  }
  pushStatement();

  if (statements.length === 0) {
    return { ok: false, reason: 'empty-command', statements: [], hazards };
  }
  return { ok: true, reason: null, statements, hazards };
}

/**
 * Unwrap a single outer shell invocation (`pwsh -NoProfile -Command "..."`, `bash -lc "..."`).
 * @param {object} scanned - result of {@link scanShellCommand}.
 * @param {'pwsh'|'posix'|'cmd'} dialect - initial dialect.
 * @returns {{ scanned: object, dialect: 'pwsh'|'posix'|'cmd' }} unwrapped view.
 */
function unwrapSingleShellWrapper(scanned, dialect) {
  if (!scanned.ok || scanned.statements.length !== 1) return { scanned, dialect };
  const h = scanned.hazards;
  if (h.hasPipe || h.hasLogicalChain || h.hasBackgroundAmp || h.hasSubshell || h.hasRedirection) {
    return { scanned, dialect };
  }
  const tokens = scanned.statements[0];
  const start = tokens[0]?.callOperator ? 1 : 0;
  if (tokens.length - start < 3) return { scanned, dialect };
  const bin = normalizeBinaryName(tokens[start].text);
  if (bin === 'pwsh' || bin === 'powershell') {
    let idx = start + 1;
    while (idx < tokens.length - 1) {
      const flag = tokens[idx].text.toLowerCase();
      if (flag === '-noprofile' || flag === '-noninteractive' || flag === '-nologo' || flag === '-nop') {
        idx += 1;
        continue;
      }
      if (flag === '-command' || flag === '-c') {
        if (idx + 1 === tokens.length - 1) {
          const inner = scanShellCommand(tokens[idx + 1].text, 'pwsh');
          if (inner.ok) return { scanned: inner, dialect: 'pwsh' };
        }
        break;
      }
      break;
    }
  } else if (bin === 'bash' || bin === 'sh' || bin === 'zsh') {
    const flag = tokens[start + 1].text;
    if ((flag === '-c' || flag === '-lc' || flag === '-cl') && start + 2 === tokens.length - 1) {
      const inner = scanShellCommand(tokens[start + 2].text, 'posix');
      if (inner.ok) return { scanned: inner, dialect: 'posix' };
    }
  }
  return { scanned, dialect };
}

/**
 * Validate whether an executable token represents a recognized toolchain binary.
 * Allows bare tool names, project-local `.venv`/`venv`/`node_modules/.bin` executables,
 * and external absolute paths outside temp directories (such as preinstalled `.venv` Python).
 * @param {string} rawToken - executable token text.
 * @param {string} workspacePath - canonical workspace root.
 * @returns {{ ok: boolean, family: string | null }}
 */
function classifyToolchainExecutable(rawToken, workspacePath) {
  if (typeof rawToken !== 'string' || rawToken.trim() === '') return { ok: false, family: null };
  const cleaned = rawToken.trim();
  const base = normalizeBinaryName(cleaned);
  if (!KNOWN_TOOLCHAIN_BINARIES.has(base)) return { ok: false, family: null };

  const hasSeparator = cleaned.includes('/') || cleaned.includes('\\');
  if (!hasSeparator) return { ok: true, family: base };

  // Relative path with separators: only allow standard local `.venv`/`venv`/`node_modules/.bin`.
  const resolvedExe = resolve(workspacePath, cleaned);
  if (isInsideTempDir(resolvedExe)) return { ok: false, family: null };
  if (isInsideWorkspace(workspacePath, resolvedExe)) {
    const rel = relative(canonicalizePath(workspacePath), canonicalizePath(resolvedExe)).replace(/\\/gu, '/').toLowerCase();
    const isStandardLocalBin = /^(?:\.?venv\/(?:scripts|bin)\/|node_modules\/\.bin\/)/u.test(rel);
    return isStandardLocalBin ? { ok: true, family: base } : { ok: false, family: null };
  }
  // External absolute path (e.g. E:\...\cache\sphinx\.venv\Scripts\python.exe, /usr/bin/python3).
  if (!isAbsolute(cleaned)) return { ok: false, family: null };
  return { ok: true, family: base };
}

function isSafeEnvAssignment(name, value, workspacePath) {
  const upper = String(name ?? '').trim().toUpperCase();
  if (DANGEROUS_ENV_NAMES.has(upper) || !SAFE_ENV_ALLOWLIST.has(upper)) return false;
  if (typeof value !== 'string' || value.length > 512) return false;
  if (upper === 'NODE_ENV') {
    return value === 'test' || value === 'development';
  }
  if (upper === 'PYTHONPATH') {
    const sepChar = value.includes(';') ? ';' : ':';
    const parts = value.split(sepChar).filter(Boolean);
    if (parts.length === 0) return false;
    return parts.every((part) => isInsideWorkspace(workspacePath, resolve(workspacePath, part)));
  }
  return !/[`$;|&<>]/u.test(value);
}

/**
 * Strip safe leading statements (`Set-Location`/`cd` inside workspace, safe `$env:`
 * assignments, and single literal `$var = '<toolchain>'` bindings) and return the
 * remaining main statement plus effective cwd and local literal variables.
 * @param {Array<Array<{text: string, quoted: boolean, callOperator?: boolean}>>} statements
 * @param {'pwsh'|'posix'|'cmd'} dialect
 * @param {string} workspacePath
 * @param {string} initialCwd
 * @returns {{ ok: boolean, mainTokens?: Array, effectiveCwd?: string, localVars?: Map<string, string> }}
 */
function stripSafePreambles(statements, dialect, workspacePath, initialCwd) {
  let effectiveCwd = initialCwd;
  const localVars = new Map();

  for (let idx = 0; idx < statements.length - 1; idx += 1) {
    const stmt = statements[idx];
    if (stmt.length === 0) continue;
    const first = stmt[0].text;
    const lower = first.toLowerCase();

    // 1. Directory change staying strictly inside workspacePath.
    if (lower === 'cd' || lower === 'set-location' || lower === 'push-location' || lower === 'sl') {
      let dirToken = null;
      if (stmt.length === 2) {
        dirToken = stmt[1].text;
      } else if (stmt.length === 3 && (stmt[1].text.toLowerCase() === '-path' || stmt[1].text.toLowerCase() === '-literalpath')) {
        dirToken = stmt[2].text;
      }
      if (dirToken === null) return { ok: false };
      const nextCwd = resolve(effectiveCwd, dirToken);
      if (!isInsideWorkspace(workspacePath, nextCwd)) return { ok: false };
      effectiveCwd = canonicalizePath(nextCwd);
      continue;
    }

    // 2. PowerShell `$env:VAR=VALUE` or `$env:VAR = VALUE`.
    if (dialect === 'pwsh' && lower.startsWith('$env:')) {
      let varName = '';
      let varValue = null;
      const eqPos = first.indexOf('=');
      if (eqPos > 5 && stmt.length === 1) {
        varName = first.slice(5, eqPos);
        varValue = first.slice(eqPos + 1);
      } else if (stmt.length === 3 && stmt[1].text === '=') {
        varName = first.slice(5);
        varValue = stmt[2].text;
      }
      if (varValue === null || !isSafeEnvAssignment(varName, varValue, workspacePath)) {
        return { ok: false };
      }
      continue;
    }

    // 3. PowerShell single literal executable path variable (`$exe='E:\...\python.exe'`).
    if (dialect === 'pwsh' && /^\$[A-Za-z_][A-Za-z0-9_]*$/u.test(first) && stmt.length === 3 && stmt[1].text === '=') {
      const candidate = stmt[2].text;
      if (!classifyToolchainExecutable(candidate, workspacePath).ok) return { ok: false };
      localVars.set(first.toLowerCase(), candidate);
      continue;
    }
    if (dialect === 'pwsh' && stmt.length === 1) {
      const m = first.match(/^(\$[A-Za-z_][A-Za-z0-9_]*)=(.+)$/u);
      if (m !== null) {
        const candidate = m[2].replace(/^["']|["']$/gu, '');
        if (!classifyToolchainExecutable(candidate, workspacePath).ok) return { ok: false };
        localVars.set(m[1].toLowerCase(), candidate);
        continue;
      }
    }

    // 4. POSIX `export VAR=VALUE` or `VAR=VALUE`.
    if (dialect === 'posix') {
      const assignToken = lower === 'export' && stmt.length === 2 ? stmt[1].text : (stmt.length === 1 ? first : null);
      if (assignToken !== null) {
        const eq = assignToken.indexOf('=');
        if (eq > 0 && isSafeEnvAssignment(assignToken.slice(0, eq), assignToken.slice(eq + 1), workspacePath)) {
          continue;
        }
      }
    }

    // Any other preceding statement is not a modeled safe preamble -> fail closed.
    return { ok: false };
  }

  let mainTokens = statements[statements.length - 1].slice();
  // Strip inline POSIX leading env assignments (`PYTHONPATH=. pytest ...`).
  if (dialect === 'posix') {
    while (mainTokens.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(mainTokens[0].text)) {
      const eq = mainTokens[0].text.indexOf('=');
      if (!isSafeEnvAssignment(mainTokens[0].text.slice(0, eq), mainTokens[0].text.slice(eq + 1), workspacePath)) {
        return { ok: false };
      }
      mainTokens.shift();
    }
  }
  return { ok: true, mainTokens, effectiveCwd, localVars };
}

/**
 * Evaluate deterministic red-light patterns (`policy-reject` with immediate worker steering).
 * @param {object} scanned - result of {@link scanShellCommand}.
 * @param {'pwsh'|'posix'|'cmd'} dialect
 * @param {string} workspacePath
 * @param {string} initialCwd
 * @returns {{ reject: boolean, code?: string, reason?: string }}
 */
function evaluateAutoReject(scanned, dialect, workspacePath, initialCwd) {
  const { statements, hazards } = scanned;

  // 1. Redirection writing outside workspace or to temp areas (e.g. `> $env:TEMP\res.diff`).
  if (hazards.hasRedirection) {
    for (const target of hazards.redirectionTargets) {
      if (target === '/dev/null' || target.toLowerCase() === 'nul') continue;
      if (/\$env:(?:temp|tmp)|%temp%|%tmp%|^\/tmp(?:\/|$)/iu.test(target)) {
        return {
          reject: true,
          code: 'POLICY_REJECT_TEMP_REDIRECT',
          reason: 'Do not redirect shell output to temporary directories outside the workspace. Read stdout/stderr directly or use native file tools.',
        };
      }
      const resolvedTarget = resolve(initialCwd, target);
      if (!isInsideWorkspace(workspacePath, resolvedTarget)) {
        return {
          reject: true,
          code: 'POLICY_REJECT_OUTSIDE_REDIRECT',
          reason: 'Do not redirect command output outside the workspace. Keep all inspection and edits strictly inside the workspace.',
        };
      }
    }
  }

  const literalVars = new Map();
  for (const stmt of statements) {
    if (stmt.length === 0) continue;
    // Track simple `$exe='...'` bindings so `& $exe -c ...` probes are caught too.
    if (dialect === 'pwsh' && stmt.length === 3 && /^\$[A-Za-z_][A-Za-z0-9_]*$/u.test(stmt[0].text) && stmt[1].text === '=') {
      literalVars.set(stmt[0].text.toLowerCase(), stmt[2].text);
      continue;
    }
    if (dialect === 'pwsh' && stmt.length === 1) {
      const m = stmt[0].text.match(/^(\$[A-Za-z_][A-Za-z0-9_]*)=(.+)$/u);
      if (m !== null) {
        literalVars.set(m[1].toLowerCase(), m[2].replace(/^["']|["']$/gu, ''));
        continue;
      }
    }
    const start = stmt[0]?.callOperator ? 1 : 0;
    if (start >= stmt.length) continue;
    const rawExec = stmt[start].text;
    const cmdRaw = dialect === 'pwsh' && rawExec.startsWith('$')
      ? (literalVars.get(rawExec.toLowerCase()) ?? rawExec)
      : rawExec;
    const bin = normalizeBinaryName(cmdRaw);
    const args = stmt.slice(start + 1).map((t) => t.text);

    // 2. Credential / .env exposure checks.
    for (const arg of args) {
      if (isSensitivePathToken(arg)) {
        return {
          reject: true,
          code: 'POLICY_REJECT_SENSITIVE_PATH',
          reason: 'Do not read or expose credentials, tokens, .env files, or git hooks/config.',
        };
      }
    }

    // 3. Inline REPL / code-eval probes (`python -c`, `node -e`, `pwsh -enc`, `iex`).
    // Only inspect interpreter flags BEFORE `-m` or the first positional script argument
    // so `python -m pytest -c pyproject.toml` is never misclassified as `python -c`.
    if (bin === 'python' || bin === 'python3' || bin === 'py') {
      for (let j = 0; j < args.length; j += 1) {
        const a = args[j];
        if (a === '-m' || a === '--' || !a.startsWith('-')) break;
        if (a === '-W' || a === '-X') {
          j += 1;
          continue;
        }
        if (a === '-c' || (a.startsWith('-c') && a.length > 2 && !a.startsWith('--'))) {
          return {
            reject: true,
            code: 'POLICY_REJECT_INLINE_PROBE',
            reason: 'Do not request escalated inline `python -c` probes. Use native file/search tools to inspect code or fixtures, and reserve escalated shell runs for bounded pytest/typecheck/build suites.',
          };
        }
      }
    }
    if (bin === 'node' || bin === 'bun' || bin === 'deno') {
      for (let j = 0; j < args.length; j += 1) {
        const a = args[j];
        if (a === '--' || !a.startsWith('-')) break;
        if (a === '-e' || a === '--eval' || a === '-p' || a === '--print') {
          return {
            reject: true,
            code: 'POLICY_REJECT_INLINE_PROBE',
            reason: 'Do not request escalated inline `node -e` / `--eval` probes. Use native file/search tools for inspection, and reserve escalated shell runs for bounded test/build suites.',
          };
        }
      }
    }
    if (bin === 'perl' || bin === 'ruby') {
      if (args.some((a) => a === '-e' || a === '-E')) {
        return {
          reject: true,
          code: 'POLICY_REJECT_INLINE_PROBE',
          reason: 'Do not request escalated inline script probes. Use native file/search tools instead.',
        };
      }
    }
    if (bin === 'invoke-expression' || bin === 'iex'
      || ((bin === 'pwsh' || bin === 'powershell') && args.some((a) => /^-(?:enc|encodedcommand|ec)$/iu.test(a)))) {
      return {
        reject: true,
        code: 'POLICY_REJECT_ENCODED_EVAL',
        reason: 'Do not request escalated encoded or dynamic PowerShell evaluation. Use native tools or direct test/build commands.',
      };
    }

    // 4. Out-of-workspace Out-File / Set-Content / Tee-Object in PowerShell.
    if (dialect === 'pwsh' && (bin === 'out-file' || bin === 'set-content' || bin === 'add-content' || bin === 'tee-object')) {
      for (const arg of args) {
        if (arg.startsWith('-')) continue;
        if (/\$env:(?:temp|tmp)|%temp%|%tmp%/iu.test(arg) || !isInsideWorkspace(workspacePath, resolve(initialCwd, arg))) {
          return {
            reject: true,
            code: 'POLICY_REJECT_OUTSIDE_WRITE',
            reason: 'Do not write command outputs outside the workspace or into temp directories. Use native file tools inside the workspace.',
          };
        }
      }
    }

    // 5. Forbidden git history/remote/state mutations.
    if (bin === 'git') {
      let sub = null;
      for (let j = 0; j < args.length; j += 1) {
        const a = args[j];
        if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree') {
          j += 1;
          continue;
        }
        if (a.startsWith('-')) continue;
        sub = a.toLowerCase();
        break;
      }
      if (sub !== null && FORBIDDEN_GIT_SUBCOMMANDS.has(sub)) {
        return {
          reject: true,
          code: 'POLICY_REJECT_GIT_MUTATION',
          reason: `Do not run \`git ${sub}\` inside a delegated task; leave commits, pushes, tags, and history mutations to the host.`,
        };
      }
    }
  }

  return { reject: false };
}

function validateWorkspacePathArg(rawArg, effectiveCwd, workspacePath, options = {}) {
  if (typeof rawArg !== 'string' || rawArg.trim() === '') return false;
  if (isSensitivePathToken(rawArg)) return false;
  let pathPart = rawArg;
  if (options.stripPytestNodeId === true) {
    const colonIdx = rawArg.indexOf('::');
    if (colonIdx >= 0) pathPart = rawArg.slice(0, colonIdx);
  }
  if (pathPart === '' || pathPart === '.') return true;
  if (/[*?]/u.test(pathPart)) {
    // Allow workspace-relative globs that do not escape upward.
    if (isAbsolute(pathPart)) return false;
    const prefix = pathPart.split(/[*?]/u)[0] || '.';
    return isInsideWorkspace(workspacePath, resolve(effectiveCwd, prefix));
  }
  const resolved = resolve(effectiveCwd, pathPart);
  return isInsideWorkspace(workspacePath, resolved);
}

function allowReadOnlyGit(args, effectiveCwd, workspacePath) {
  let idx = 0;
  let gitCwd = effectiveCwd;
  while (idx < args.length && args[idx].startsWith('-')) {
    const flag = args[idx];
    if (flag === '--no-pager' || flag === '--no-optional-locks' || flag === '-P') {
      idx += 1;
      continue;
    }
    if (flag === '-C' && idx + 1 < args.length) {
      const target = resolve(gitCwd, args[idx + 1]);
      if (!isInsideWorkspace(workspacePath, target)) return false;
      gitCwd = canonicalizePath(target);
      idx += 2;
      continue;
    }
    // Reject `-c`, `--git-dir`, `--work-tree`, `--exec-path`, etc.
    return false;
  }
  if (idx >= args.length) return false;
  const sub = args[idx].toLowerCase();
  if (!READONLY_GIT_SUBCOMMANDS.has(sub)) return false;
  const rest = args.slice(idx + 1);
  let afterDoubleDash = false;
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith('-')) {
      const lower = a.toLowerCase();
      if (lower === '-o' || lower.startsWith('--output') || lower === '--ext-diff'
        || lower === '--textconv' || lower === '-c' || lower.startsWith('--exec')) {
        return false;
      }
      continue;
    }
    if (afterDoubleDash || a.includes('/') || a.includes('\\') || a.includes('.')) {
      // Allow ref specs like HEAD, HEAD~1, abc123..def456 without path traversal.
      if (!afterDoubleDash && /^[A-Za-z0-9._~^@:-]+$/u.test(a) && !a.includes('..')) {
        continue;
      }
      if (!afterDoubleDash && /^[A-Za-z0-9._~^@/-]+\.\.[A-Za-z0-9._~^@/-]*$/u.test(a) && !a.startsWith('..')) {
        continue;
      }
      if (!validateWorkspacePathArg(a, gitCwd, workspacePath)) return false;
    }
  }
  return true;
}

function allowPytestArgs(args, effectiveCwd, workspacePath) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') {
      for (const tail of args.slice(i + 1)) {
        if (!validateWorkspacePathArg(tail, effectiveCwd, workspacePath, { stripPytestNodeId: true })) return false;
      }
      return true;
    }
    if (a.startsWith('-')) {
      const eq = a.indexOf('=');
      const flag = eq >= 0 ? a.slice(0, eq) : a;
      const inlineVal = eq >= 0 ? a.slice(eq + 1) : null;
      // Disallow arbitrary file output / external cache / plugin path escapes.
      if (flag === '--junitxml' || flag === '--junit-xml' || flag === '--resultlog'
        || flag === '--lfnf' || flag === '--cov-report' || flag === '--html') {
        return false;
      }
      if (flag === '--basetemp' || flag === '-c' || flag === '--rootdir' || flag === '--confcutdir') {
        const val = inlineVal ?? args[i + 1];
        if (val === undefined || !validateWorkspacePathArg(val, effectiveCwd, workspacePath)) return false;
        if (inlineVal === null) i += 1;
        continue;
      }
      if (flag === '-o' || flag === '--override-ini') {
        const val = inlineVal ?? args[i + 1];
        if (val === undefined) return false;
        const kvEq = val.indexOf('=');
        if (kvEq <= 0) return false;
        const key = val.slice(0, kvEq).trim().toLowerCase();
        const rhs = val.slice(kvEq + 1).trim();
        if (!SAFE_PYTEST_O_KEYS.has(key)) return false;
        if (key === 'pythonpath') {
          const paths = rhs.split(/\s+/u).filter(Boolean);
          if (paths.length === 0 || !paths.every((p) => validateWorkspacePathArg(p, effectiveCwd, workspacePath))) {
            return false;
          }
        }
        if (inlineVal === null) i += 1;
        continue;
      }
      if (flag === '-p') {
        const val = inlineVal ?? args[i + 1];
        // Only allow disabling plugins (`-p no:<name>`), never loading arbitrary external plugins.
        if (val === undefined || !/^no:[A-Za-z0-9_.-]+$/u.test(val)) return false;
        if (inlineVal === null) i += 1;
        continue;
      }
      // Value-taking safe flags: consume next arg when separate.
      if (inlineVal === null && (flag === '-k' || flag === '-m' || flag === '-W'
        || flag === '-n' || flag === '--tb' || flag === '--maxfail' || flag === '--durations'
        || flag === '--color' || flag === '--import-mode' || flag === '--capture'
        || flag === '--show-capture' || flag === '--verbosity')) {
        if (i + 1 >= args.length) return false;
        i += 1;
        continue;
      }
      continue;
    }
    if (!validateWorkspacePathArg(a, effectiveCwd, workspacePath, { stripPytestNodeId: true })) return false;
  }
  return true;
}

function allowPythonCommand(args, effectiveCwd, workspacePath) {
  let idx = 0;
  // Optional safe interpreter flags before `-m`.
  while (idx < args.length) {
    const a = args[idx];
    if (a === '-m') break;
    if (a === '-B' || a === '-u' || a === '-s' || a === '-S' || a === '-E' || a === '-I'
      || /^-[23](?:\.\d+)?$/u.test(a)) {
      idx += 1;
      continue;
    }
    if ((a === '-W' || a === '-X') && idx + 1 < args.length) {
      idx += 2;
      continue;
    }
    return false;
  }
  if (idx + 1 >= args.length || args[idx] !== '-m') return false;
  const mod = args[idx + 1].toLowerCase();
  if (!ALLOWED_PYTHON_MODULES.has(mod)) return false;
  const rest = args.slice(idx + 2);
  if (mod === 'pytest') return allowPytestArgs(rest, effectiveCwd, workspacePath);
  if (mod === 'ruff') {
    if (rest.length === 0 || rest[0].toLowerCase() !== 'check') return false;
    return rest.slice(1).every((a) => a.startsWith('-') || validateWorkspacePathArg(a, effectiveCwd, workspacePath));
  }
  // `unittest`, `mypy`, `flake8`: verify non-flag path args stay in workspace and no external config.
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a.startsWith('-')) {
      const lower = a.toLowerCase();
      if (lower.startsWith('--config') || lower === '--output-file' || lower === '--cache-dir') {
        const eq = a.indexOf('=');
        const val = eq >= 0 ? a.slice(eq + 1) : rest[i + 1];
        if (!val || !validateWorkspacePathArg(val, effectiveCwd, workspacePath)) return false;
        if (eq < 0) i += 1;
      }
      continue;
    }
    if (mod === 'unittest' && (a === 'discover' || /^[A-Za-z_][A-Za-z0-9_.]*$/u.test(a))) continue;
    if (!validateWorkspacePathArg(a, effectiveCwd, workspacePath)) return false;
  }
  return true;
}

function allowNodeCommand(args, effectiveCwd, workspacePath) {
  let hasTestFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--test') {
      hasTestFlag = true;
      continue;
    }
    if (a.startsWith('-')) {
      const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
      if (flag === '-e' || flag === '--eval' || flag === '-p' || flag === '--print'
        || flag === '-r' || flag === '--require' || flag === '--import'
        || flag === '--loader' || flag === '--experimental-loader'
        || flag === '--inspect' || flag === '--inspect-brk' || flag === '--env-file') {
        return false;
      }
      if (flag === '--test-name-pattern' || flag === '--test-concurrency' || flag === '--test-isolation'
        || flag === '--test-reporter' || flag === '--test-timeout') {
        if (!a.includes('=')) i += 1;
        continue;
      }
      if (flag.startsWith('--test-')) continue;
      if (flag === '--experimental-strip-types' || flag === '--no-warnings' || flag === '--enable-source-maps') {
        continue;
      }
      return false;
    }
    if (!validateWorkspacePathArg(a, effectiveCwd, workspacePath)) return false;
  }
  return hasTestFlag;
}

function allowJsCheckRunner(family, args, effectiveCwd, workspacePath, isolation) {
  if (family === 'vitest') {
    const hasRun = args.includes('run') || args.includes('--run');
    if (!hasRun) return false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === 'run') continue;
      if (a.startsWith('-')) {
        const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
        if (flag === '-c' || flag === '--config' || flag === '--outputFile') {
          const val = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[i + 1];
          if (!val || !validateWorkspacePathArg(val, effectiveCwd, workspacePath)) return false;
          if (!a.includes('=')) i += 1;
        } else if (!a.includes('=') && (flag === '-t' || flag === '--reporter' || flag === '--pool' || flag === '--testNamePattern')) {
          i += 1;
        }
        continue;
      }
      if (!validateWorkspacePathArg(a, effectiveCwd, workspacePath)) return false;
    }
    return true;
  }

  if (family === 'jest') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a.startsWith('-')) {
        const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
        if (flag === '--setupFiles' || flag === '--setupFilesAfterEnv' || flag === '--globalSetup' || flag === '--outputFile') {
          return false;
        }
        if (flag === '-c' || flag === '--config') {
          const val = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[i + 1];
          if (!val || !validateWorkspacePathArg(val, effectiveCwd, workspacePath)) return false;
          if (!a.includes('=')) i += 1;
        } else if (!a.includes('=') && (flag === '-t' || flag === '--testNamePattern' || flag === '--testPathPattern' || flag === '--maxWorkers')) {
          i += 1;
        }
        continue;
      }
      if (!validateWorkspacePathArg(a, effectiveCwd, workspacePath)) return false;
    }
    return true;
  }

  if (family === 'tsc') {
    const hasNoEmit = args.includes('--noEmit');
    if (!hasNoEmit && isolation === 'shared') return false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a.startsWith('-')) {
        const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
        if (flag === '--outDir' || flag === '--outFile') return false;
        if (flag === '-p' || flag === '--project') {
          const val = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[i + 1];
          if (!val || !validateWorkspacePathArg(val, effectiveCwd, workspacePath)) return false;
          if (!a.includes('=')) i += 1;
        }
        continue;
      }
      if (!validateWorkspacePathArg(a, effectiveCwd, workspacePath)) return false;
    }
    return hasNoEmit || args.includes('-b') || args.includes('--build');
  }

  if (family === 'eslint' || family === 'biome' || family === 'ruff' || family === 'mypy' || family === 'flake8') {
    if ((family === 'biome' || family === 'ruff') && (args.length === 0 || (args[0] !== 'check' && args[0] !== 'lint'))) {
      return false;
    }
    const start = (family === 'biome' || family === 'ruff') ? 1 : 0;
    for (let i = start; i < args.length; i += 1) {
      const a = args[i];
      if (a.startsWith('-')) {
        const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
        if (flag === '-o' || flag === '--output-file' || flag === '--fix' || flag === '--write') return false;
        if (flag === '-c' || flag === '--config' || flag === '--config-path') {
          const val = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[i + 1];
          if (!val || !validateWorkspacePathArg(val, effectiveCwd, workspacePath)) return false;
          if (!a.includes('=')) i += 1;
        }
        continue;
      }
      if (!validateWorkspacePathArg(a, effectiveCwd, workspacePath)) return false;
    }
    return true;
  }

  return false;
}

function allowCargoOrGo(family, args, effectiveCwd, workspacePath) {
  if (args.length === 0) return false;
  const sub = args[0].toLowerCase();
  if (family === 'cargo') {
    if (sub !== 'test' && sub !== 'check' && sub !== 'clippy') return false;
    for (let i = 1; i < args.length; i += 1) {
      const a = args[i];
      if (a === '--config' || a.startsWith('--config=')) return false;
      if (a === '--manifest-path' || a === '--target-dir') {
        if (i + 1 >= args.length || !validateWorkspacePathArg(args[i + 1], effectiveCwd, workspacePath)) return false;
        i += 1;
      } else if (a.startsWith('--manifest-path=') || a.startsWith('--target-dir=')) {
        if (!validateWorkspacePathArg(a.slice(a.indexOf('=') + 1), effectiveCwd, workspacePath)) return false;
      }
    }
    return true;
  }
  if (family === 'go') {
    if (sub !== 'test' && sub !== 'vet') return false;
    for (let i = 1; i < args.length; i += 1) {
      const a = args[i];
      if (a === '-exec' || a.startsWith('-exec=') || a === '-toolexec' || a.startsWith('-toolexec=') || a === '-o') {
        return false;
      }
      if (!a.startsWith('-') && (a.includes('/') || a.includes('\\'))) {
        const cleaned = a.replace(/\/\.\.\.$/u, '');
        if (!validateWorkspacePathArg(cleaned, effectiveCwd, workspacePath)) return false;
      }
    }
    return true;
  }
  return false;
}

function allowPackageManagerCommand(family, args, effectiveCwd, workspacePath, isolation, baselineSnapshot) {
  if (args.length === 0) return { allowed: false };

  // `npx --no-install <tool> ...` or `pnpm exec <tool> ...`: never allow remote downloads.
  if (family === 'npx') {
    if (args[0] !== '--no-install' && args[0] !== '--no') return { allowed: false };
    const inner = args.slice(1);
    if (inner.length === 0) return { allowed: false };
    return evaluateMainCommandTokens(inner, effectiveCwd, workspacePath, isolation, baselineSnapshot, true);
  }

  const sub = args[0].toLowerCase();
  if (sub === 'exec' && (family === 'pnpm' || family === 'npm')) {
    const inner = args[1] === '--' ? args.slice(2) : args.slice(1);
    if (inner.length === 0) return { allowed: false };
    return evaluateMainCommandTokens(inner, effectiveCwd, workspacePath, isolation, baselineSnapshot, true);
  }

  let scriptName = null;
  let extraArgs = [];
  if (sub === 'test') {
    scriptName = 'test';
    extraArgs = args.slice(1);
  } else if (sub === 'run' && args.length >= 2) {
    scriptName = args[1];
    extraArgs = args.slice(2);
  } else if ((family === 'pnpm' || family === 'yarn' || family === 'bun')
    && /^(?:test|lint|typecheck|check|build)(?:[:_-][a-z0-9._-]+)?$/iu.test(sub)) {
    scriptName = sub;
    extraArgs = args.slice(1);
  }
  if (scriptName === null) return { allowed: false };

  const isBuildScript = /^build(?:[:_-][a-z0-9._-]+)?$/iu.test(scriptName);
  const isSafeScriptName = /^(?:test|lint|typecheck|check|build)(?:[:_-][a-z0-9._-]+)?$/iu.test(scriptName);
  if (!isSafeScriptName) return { allowed: false };

  // In `shared` (dirty checkout) isolation, keep `build` scripts gated by the commander once.
  if (isolation === 'shared' && isBuildScript) {
    return { allowed: false, reason: 'shared-build-requires-host' };
  }

  // CaMeL-inspired baseline config lock: if `package.json` scripts or `.npmrc` changed, ask host.
  if (!isBaselineConfigIntact(baselineSnapshot)) {
    return { allowed: false, reason: 'baseline-config-modified' };
  }

  // Verify any forwarded file/path arguments remain inside the workspace.
  for (const arg of extraArgs) {
    if (arg === '--' || arg.startsWith('-')) continue;
    if ((arg.includes('/') || arg.includes('\\') || arg.includes('.'))
      && !validateWorkspacePathArg(arg, effectiveCwd, workspacePath)) {
      return { allowed: false };
    }
  }
  return { allowed: true, rule: `package-script:${family}:${scriptName}` };
}

function evaluateMainCommandTokens(rawArgv, effectiveCwd, workspacePath, isolation, baselineSnapshot, nested = false) {
  if (rawArgv.length === 0) return { allowed: false };
  const exe = classifyToolchainExecutable(rawArgv[0], workspacePath);
  if (!exe.ok || exe.family === null) return { allowed: false };
  const args = rawArgv.slice(1);

  if (exe.family === 'git') {
    return allowReadOnlyGit(args, effectiveCwd, workspacePath)
      ? { allowed: true, rule: 'git-readonly' }
      : { allowed: false };
  }
  if (exe.family === 'pytest') {
    return allowPytestArgs(args, effectiveCwd, workspacePath)
      ? { allowed: true, rule: 'pytest' }
      : { allowed: false };
  }
  if (exe.family === 'python' || exe.family === 'python3' || exe.family === 'py') {
    return allowPythonCommand(args, effectiveCwd, workspacePath)
      ? { allowed: true, rule: 'python-module-check' }
      : { allowed: false };
  }
  if (exe.family === 'node') {
    return allowNodeCommand(args, effectiveCwd, workspacePath)
      ? { allowed: true, rule: 'node-test' }
      : { allowed: false };
  }
  if (exe.family === 'vitest' || exe.family === 'jest' || exe.family === 'tsc'
    || exe.family === 'eslint' || exe.family === 'biome' || exe.family === 'ruff'
    || exe.family === 'mypy' || exe.family === 'flake8') {
    return allowJsCheckRunner(exe.family, args, effectiveCwd, workspacePath, isolation)
      ? { allowed: true, rule: `check:${exe.family}` }
      : { allowed: false };
  }
  if (exe.family === 'cargo' || exe.family === 'go') {
    return allowCargoOrGo(exe.family, args, effectiveCwd, workspacePath)
      ? { allowed: true, rule: `check:${exe.family}` }
      : { allowed: false };
  }
  if (!nested && (exe.family === 'npm' || exe.family === 'pnpm' || exe.family === 'yarn'
    || exe.family === 'bun' || exe.family === 'npx')) {
    return allowPackageManagerCommand(exe.family, args, effectiveCwd, workspacePath, isolation, baselineSnapshot);
  }
  return { allowed: false };
}

/**
 * Extract the command string and optional cwd from parsed tool arguments.
 * @param {object} parsedArgs - parsed JSON tool call arguments.
 * @returns {{ command: string | null, cwd: string | null }}
 */
export function extractShellOperation(parsedArgs) {
  if (parsedArgs === null || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
    return { command: null, cwd: null };
  }
  const command = typeof parsedArgs.command === 'string'
    ? parsedArgs.command
    : (typeof parsedArgs.cmd === 'string' ? parsedArgs.cmd : null);
  const cwd = typeof parsedArgs.cwd === 'string'
    ? parsedArgs.cwd
    : (typeof parsedArgs.workdir === 'string' ? parsedArgs.workdir : null);
  return { command, cwd };
}

/**
 * Hash a workspace file's full raw contents for `task-command` TOCTOU pinning.
 * @param {string} absPath - canonical file path inside workspace.
 * @returns {string | null} sha256 digest, or null if absent/unhashable.
 */
function hashPinnedFile(absPath) {
  if (!existsSync(absPath)) return null;
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size > POLICY_LIMITS.maxHashBytes) return 'unhashable';
    return sha256Buffer(readFileSync(absPath));
  } catch {
    return 'unreadable';
  }
}

/**
 * Build normalized signature and content-pinning metadata for `scope: "task-command"`.
 * Strips non-execution metadata (`justification`, `timeout`, `description`) so identical
 * reruns match reliably, while disqualifying destructive/overwriting commands and pinning
 * SHA-256 digests of workspace config/script files referenced by the command.
 * @param {object} input - `{ toolName, parsedArgs, workspacePath }`.
 * @returns {{ signature: string | null, reusableEligible: boolean, pinnedFiles: Record<string, string | null> }}
 */
export function inspectTaskCommandGrant(input) {
  const { toolName, parsedArgs, workspacePath } = input ?? {};
  const lowerTool = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  if (!SHELL_TOOL_NAMES.has(lowerTool) || typeof workspacePath !== 'string' || workspacePath.trim() === '') {
    return { signature: null, reusableEligible: false, pinnedFiles: {} };
  }
  const { command, cwd } = extractShellOperation(parsedArgs);
  if (command === null || command.trim() === '') {
    return { signature: null, reusableEligible: false, pinnedFiles: {} };
  }
  const canonicalRoot = canonicalizePath(workspacePath);
  const resolvedCwd = cwd !== null && cwd.trim() !== ''
    ? canonicalizePath(resolve(canonicalRoot, cwd))
    : canonicalRoot;
  if (!isInsideWorkspace(canonicalRoot, resolvedCwd)) {
    return { signature: null, reusableEligible: false, pinnedFiles: {} };
  }

  const dialect = dialectForTool(lowerTool);
  const rawScanned = scanShellCommand(command, dialect);
  const { scanned } = unwrapSingleShellWrapper(rawScanned, dialect);
  if (!scanned.ok) {
    return { signature: null, reusableEligible: false, pinnedFiles: {} };
  }

  const normalizedCommand = command.replace(/\r\n/gu, '\n').trim();
  const signature = sha256Text(stableCanonicalJson({
    toolName: lowerTool,
    cwd: comparablePath(resolvedCwd),
    command: normalizedCommand,
  }));

  // Overwriting / destructive commands or file-truncating redirections are NEVER reusable.
  if (scanned.hazards.hasRedirection) {
    return { signature, reusableEligible: false, pinnedFiles: {} };
  }
  const rejectCheck = evaluateAutoReject(scanned, dialect, canonicalRoot, resolvedCwd);
  if (rejectCheck.reject) {
    return { signature, reusableEligible: false, pinnedFiles: {} };
  }
  for (const stmt of scanned.statements) {
    const start = stmt[0]?.callOperator ? 1 : 0;
    if (start >= stmt.length) continue;
    const bin = normalizeBinaryName(stmt[start].text);
    if (DESTRUCTIVE_OR_OVERWRITING_COMMANDS.has(bin)) {
      return { signature, reusableEligible: false, pinnedFiles: {} };
    }
  }

  // Collect referenced existing workspace files + key build config files for TOCTOU pinning.
  const pinnedFiles = Object.create(null);
  const addPinned = (absFile) => {
    if (Object.keys(pinnedFiles).length >= POLICY_LIMITS.maxPinnedFiles) return;
    if (!isInsideWorkspace(canonicalRoot, absFile)) return;
    const rel = relative(canonicalRoot, canonicalizePath(absFile)).replace(/\\/gu, '/');
    if (rel === '' || rel.startsWith('..') || Object.prototype.hasOwnProperty.call(pinnedFiles, rel)) return;
    const digest = hashPinnedFile(canonicalizePath(absFile));
    if (digest !== null) pinnedFiles[rel] = digest;
  };

  for (const cfg of PINNED_CONFIG_FILES) {
    const full = join(canonicalRoot, cfg);
    if (existsSync(full)) addPinned(full);
  }
  for (const stmt of scanned.statements) {
    for (const tok of stmt) {
      if (tok.text.startsWith('-') || tok.text.length > 512) continue;
      const cleaned = tok.text.includes('::') ? tok.text.slice(0, tok.text.indexOf('::')) : tok.text;
      if (cleaned === '' || cleaned === '.' || cleaned === '&') continue;
      const candidate = resolve(resolvedCwd, cleaned);
      if (isInsideWorkspace(canonicalRoot, candidate) && existsSync(candidate)) {
        try {
          if (statSync(candidate).isFile()) addPinned(candidate);
        } catch {
          // Ignore unreadable candidates.
        }
      }
    }
  }

  return {
    signature,
    reusableEligible: true,
    pinnedFiles: Object.freeze({ ...pinnedFiles }),
  };
}

/**
 * Re-verify all pinned workspace file digests before auto-reapproving a `task-command` grant.
 * @param {string} workspacePath - canonical workspace root.
 * @param {Record<string, string | null>} pinnedFiles - recorded relative path -> sha256 map.
 * @returns {boolean} true only when every pinned file matches its approved content hash.
 */
export function verifyPinnedFiles(workspacePath, pinnedFiles) {
  if (typeof workspacePath !== 'string' || workspacePath.trim() === '') return false;
  if (pinnedFiles === null || typeof pinnedFiles !== 'object') return false;
  const canonicalRoot = canonicalizePath(workspacePath);
  for (const [rel, expected] of Object.entries(pinnedFiles)) {
    const full = resolve(canonicalRoot, rel);
    if (!isInsideWorkspace(canonicalRoot, full)) return false;
    const current = hashPinnedFile(full);
    if (current === 'unreadable' || current === 'unhashable') return false;
    if (current !== expected) return false;
  }
  return true;
}

/**
 * Evaluate one pending tool escalation against the deterministic L3 policy gate.
 * @param {object} input - `{ toolName, parsedArgs, workspacePath, isolation, baselineSnapshot }`.
 * @returns {{ action: 'allow'|'reject'|'ask', code: string, reason: string, commandSignature?: string | null }}
 */
export function evaluatePermissionPolicy(input) {
  const { toolName, parsedArgs, workspacePath, isolation, baselineSnapshot } = input ?? {};
  if (typeof workspacePath !== 'string' || workspacePath.trim() === '' || !isAbsolute(workspacePath)) {
    return { action: POLICY_ACTIONS.ask, code: 'POLICY_UNBOUND_WORKSPACE', reason: 'no workspace bound' };
  }
  const lowerTool = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  if (!SHELL_TOOL_NAMES.has(lowerTool)) {
    return { action: POLICY_ACTIONS.ask, code: 'POLICY_NON_SHELL_TOOL', reason: 'non-shell escalations require commander review' };
  }
  const { command, cwd } = extractShellOperation(parsedArgs);
  if (command === null || command.trim() === '') {
    return { action: POLICY_ACTIONS.ask, code: 'POLICY_MISSING_COMMAND', reason: 'missing shell command' };
  }

  const canonicalRoot = canonicalizePath(workspacePath);
  const initialCwd = cwd !== null && cwd.trim() !== ''
    ? canonicalizePath(resolve(canonicalRoot, cwd))
    : canonicalRoot;
  if (!isInsideWorkspace(canonicalRoot, initialCwd)) {
    return {
      action: POLICY_ACTIONS.reject,
      code: 'POLICY_REJECT_OUTSIDE_CWD',
      reason: 'Do not run escalated commands with a working directory outside the task workspace.',
    };
  }

  const initialDialect = dialectForTool(lowerTool);
  const rawScanned = scanShellCommand(command, initialDialect);
  const { scanned, dialect } = unwrapSingleShellWrapper(rawScanned, initialDialect);
  if (!scanned.ok) {
    return { action: POLICY_ACTIONS.ask, code: `POLICY_PARSE_${scanned.reason.toUpperCase()}`, reason: 'command requires commander review' };
  }

  const normalizedCommand = command.replace(/\r\n/gu, '\n').trim();
  const commandSignature = sha256Text(stableCanonicalJson({
    toolName: lowerTool,
    cwd: comparablePath(initialCwd),
    command: normalizedCommand,
  }));

  // 1. Red-light deterministic rejection (`deny > allow > ask`).
  const rejectVerdict = evaluateAutoReject(scanned, dialect, canonicalRoot, initialCwd);
  if (rejectVerdict.reject) {
    return {
      action: POLICY_ACTIONS.reject,
      code: rejectVerdict.code,
      reason: rejectVerdict.reason,
      commandSignature,
    };
  }

  // 2. Structural fail-closed gate before attempting green-light allow.
  const h = scanned.hazards;
  if (scanned.statements.length > POLICY_LIMITS.maxStatements
    || h.hasPipe || h.hasLogicalChain || h.hasBackgroundAmp || h.hasSubshell
    || h.hasBacktick || h.hasParensOrBraces || h.hasRedirection || h.hasNonTrivialExpansion) {
    return {
      action: POLICY_ACTIONS.ask,
      code: 'POLICY_COMPLEX_SHELL_SYNTAX',
      reason: 'compound or non-trivial shell syntax requires commander review',
      commandSignature,
    };
  }

  const preamble = stripSafePreambles(scanned.statements, dialect, canonicalRoot, initialCwd);
  if (!preamble.ok || !Array.isArray(preamble.mainTokens) || preamble.mainTokens.length === 0) {
    return {
      action: POLICY_ACTIONS.ask,
      code: 'POLICY_UNMODELED_PREAMBLE',
      reason: 'multi-statement preamble requires commander review',
      commandSignature,
    };
  }

  // Extract main argv, resolving optional leading `&` call operator and single `$var` exe binding.
  const main = preamble.mainTokens;
  const start = main[0]?.callOperator ? 1 : 0;
  if (start >= main.length) {
    return { action: POLICY_ACTIONS.ask, code: 'POLICY_EMPTY_MAIN', reason: 'empty main command', commandSignature };
  }
  const argv = main.slice(start).map((t) => t.text);
  if (dialect === 'pwsh' && argv[0].startsWith('$')) {
    const resolvedVar = preamble.localVars.get(argv[0].toLowerCase());
    if (resolvedVar === undefined) {
      return { action: POLICY_ACTIONS.ask, code: 'POLICY_DYNAMIC_EXECUTABLE', reason: 'dynamic executable requires commander review', commandSignature };
    }
    argv[0] = resolvedVar;
  }
  // Reject any remaining `$` variable references in unquoted/quoted args of the main statement.
  if (argv.slice(1).some((a) => a.includes('$'))) {
    return { action: POLICY_ACTIONS.ask, code: 'POLICY_VARIABLE_EXPANSION', reason: 'shell variable expansion requires commander review', commandSignature };
  }

  const allowVerdict = evaluateMainCommandTokens(
    argv,
    preamble.effectiveCwd,
    canonicalRoot,
    isolation ?? 'worktree',
    baselineSnapshot ?? null,
    false,
  );
  if (allowVerdict.allowed) {
    return {
      action: POLICY_ACTIONS.allow,
      code: `POLICY_ALLOW_${String(allowVerdict.rule ?? 'SAFE').toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}`,
      reason: `local L1 policy allowed bounded workspace ${allowVerdict.rule}`,
      commandSignature,
    };
  }

  return {
    action: POLICY_ACTIONS.ask,
    code: allowVerdict.reason === 'baseline-config-modified'
      ? 'POLICY_BASELINE_CONFIG_MODIFIED'
      : 'POLICY_UNMATCHED_COMMAND',
    reason: allowVerdict.reason ?? 'command outside deterministic allowlist requires commander review',
    commandSignature,
  };
}
