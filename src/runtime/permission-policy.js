// Bounded inspection of explicit permission requests and registered verification commands.

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

/** Shell tool names evaluated by the deterministic policy gate. */
export const SHELL_TOOL_NAMES = Object.freeze(new Set([
  'bash',
  'sh',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'ash',
  'pwsh',
  'powershell',
  'cmd',
  'shell',
]));

/** Closed verdict vocabulary for local policy triage. */
export const POLICY_ACTIONS = Object.freeze({
  reject: 'reject',
  ask: 'ask',
});

export const POLICY_REVIEW_REQUIRED = 'POLICY_REVIEW_REQUIRED';

/** Hard runtime bounds to prevent infinite-looping workers from spinning silently. */
export const POLICY_LIMITS = Object.freeze({
  maxReviewRequests: 2,
  maxAutoFullAccessApprovals: 2,
  maxConsecutiveIdentical: 6,
  maxTaskCommandReuses: 8,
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
  'tsconfig.json',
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
 * Bind the build configuration to a pending host verification.
 * @param {string} workspacePath - execution workspace root.
 * @returns {{ digests: Record<string, string | null> } | null}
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
    digests: Object.freeze(digests),
  });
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

    if (dialect === 'cmd' && (ch === '%' || ch === '!' || ch === '^')) {
      hazards.hasNonTrivialExpansion = true;
    }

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
      if (dialect === 'posix' && ch === '\\' && (next === '"' || next === '\\' || next === '$' || next === '`')) {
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
    if (ch === '"' || (ch === "'" && dialect !== 'cmd')) {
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
    if (ch === '#' && !tokenHasContent && dialect !== 'cmd') {
      // Unquoted shell comment runs to end of line.
      while (i + 1 < command.length && command[i + 1] !== '\n') i += 1;
      continue;
    }
    if (dialect === 'posix' && ch === '\\' && next !== '' && next !== '\n' && next !== '\r') {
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
    let start = stmt[0]?.callOperator ? 1 : 0;
    while (dialect === 'posix' && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(stmt[start]?.text ?? '')) {
      const [name] = stmt[start].text.split('=', 1);
      if (DANGEROUS_ENV_NAMES.has(name.toUpperCase())) {
        return { reject: true, code: 'POLICY_REJECT_ENV_OVERRIDE',
          reason: 'Use the existing execution environment for escalated operations.' };
      }
      start += 1;
    }
    const environmentName = stmt[start]?.text.match(/^(?:\$env:|set\s+)([A-Za-z_][A-Za-z0-9_]*)/iu)?.[1];
    if (environmentName && DANGEROUS_ENV_NAMES.has(environmentName.toUpperCase())) {
      return { reject: true, code: 'POLICY_REJECT_ENV_OVERRIDE',
        reason: 'Use the existing execution environment for escalated operations.' };
    }
    if (start >= stmt.length) continue;
    const rawExec = stmt[start].text;
    const cmdRaw = dialect === 'pwsh' && rawExec.startsWith('$')
      ? (literalVars.get(rawExec.toLowerCase()) ?? rawExec)
      : rawExec;
    const bin = normalizeBinaryName(cmdRaw);
    const args = stmt.slice(start + 1).map((t) => t.text);

    // 2. Credential / .env exposure checks.
    for (const arg of [cmdRaw, ...args]) {
      if (isSensitivePathToken(arg.replace(/^--?[\w-]+=/u, ''))) {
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

/** Review the original argv of a registered check without interpreting shell syntax. */
export function inspectVerificationCommand(argv, workspacePath, cwd) {
  const executable = normalizeBinaryName(argv[0]);
  if (!isAbsolute(argv[0]) && /[/\\]/u.test(argv[0])
    && !isInsideWorkspace(workspacePath, resolve(cwd, argv[0]))) {
    return { reject: true, code: 'POLICY_REJECT_OUTSIDE_EXECUTABLE',
      reason: 'Keep relative executable paths inside the workspace.' };
  }
  if (SHELL_TOOL_NAMES.has(executable) || executable === 'busybox') {
    return { reject: true, code: 'POLICY_REJECT_SHELL_WRAPPER',
      reason: 'Register the executable and its arguments directly.' };
  }
  const rejected = evaluateAutoReject({ statements: [argv.map((text) => ({ text }))], hazards: {} },
    'argv', workspacePath, cwd);
  if (rejected.reject) return rejected;
  for (const argument of argv.slice(1)) {
    const path = argument.replace(/^--?[\w-]+=/u, '');
    if ((isAbsolute(path) || /^(?:[a-z]:|~[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)/iu.test(path))
      && !isInsideWorkspace(workspacePath, resolve(cwd, path))) {
      return { reject: true, code: 'POLICY_REJECT_OUTSIDE_ARGUMENT',
        reason: 'Keep explicit check input and output paths inside the workspace.' };
    }
  }
  if (DESTRUCTIVE_OR_OVERWRITING_COMMANDS.has(executable)) {
    return { reject: true, code: 'POLICY_REJECT_DESTRUCTIVE_COMMAND',
      reason: 'Register a verification command that preserves the candidate.' };
  }
  return { reject: false };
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
  try {
    const st = lstatSync(absPath);
    if (!st.isFile() || st.size > POLICY_LIMITS.maxHashBytes) return 'unhashable';
    const contents = readFileSync(absPath);
    return contents.length <= POLICY_LIMITS.maxHashBytes ? sha256Buffer(contents) : 'unhashable';
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    return 'unreadable';
  }
}

function signatureOf(toolName, parsedArgs, cwd, command) {
  const {
    command: rawCommand, cwd: rawCwd,
    justification, description, timeout, timeout_ms, timeoutMs,
    ...executionOptions
  } = parsedArgs;
  return sha256Text(stableCanonicalJson({
    toolName,
    cwd: comparablePath(cwd),
    command,
    executionOptions,
  }));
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

  const signature = signatureOf(lowerTool, parsedArgs, resolvedCwd, command);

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
  let pinLimitExceeded = false;
  const addPinned = (absFile) => {
    const rel = relative(canonicalRoot, absFile).replace(/\\/gu, '/');
    if (rel === '' || rel.startsWith('..') || Object.prototype.hasOwnProperty.call(pinnedFiles, rel)) return;
    if (Object.keys(pinnedFiles).length >= POLICY_LIMITS.maxPinnedFiles) {
      pinLimitExceeded = true;
      return;
    }
    pinnedFiles[rel] = isInsideWorkspace(canonicalRoot, absFile) ? hashPinnedFile(absFile) : 'unhashable';
  };

  for (const cfg of PINNED_CONFIG_FILES) {
    addPinned(join(canonicalRoot, cfg));
    if (resolvedCwd !== canonicalRoot) addPinned(join(resolvedCwd, cfg));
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
    reusableEligible: !pinLimitExceeded && verifyPinnedFiles(canonicalRoot, pinnedFiles),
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
 * Triage a pending escalation before it reaches the commander.
 * @param {object} input - `{ toolName, parsedArgs, workspacePath }`.
 * @returns {{ action: 'reject'|'ask', code: string, reason: string, commandSignature?: string | null }}
 */
export function evaluatePermissionPolicy(input) {
  const { toolName, parsedArgs, workspacePath } = input ?? {};
  if (typeof workspacePath !== 'string' || workspacePath.trim() === '' || !isAbsolute(workspacePath)) {
    return { action: POLICY_ACTIONS.ask, code: 'POLICY_UNBOUND_WORKSPACE', reason: 'no workspace bound' };
  }
  const lowerTool = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  if (!SHELL_TOOL_NAMES.has(lowerTool)) {
    return { action: POLICY_ACTIONS.ask, code: POLICY_REVIEW_REQUIRED, reason: 'non-shell escalations require commander review' };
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
    return { action: POLICY_ACTIONS.ask, code: `POLICY_PARSE_${scanned.reason.toUpperCase()}`, reason: 'Request one complete shell command.' };
  }

  const commandSignature = signatureOf(lowerTool, parsedArgs, initialCwd, command);

  const rejectVerdict = evaluateAutoReject(scanned, dialect, canonicalRoot, initialCwd);
  if (rejectVerdict.reject) {
    return {
      action: POLICY_ACTIONS.reject,
      code: rejectVerdict.code,
      reason: rejectVerdict.reason,
      commandSignature,
    };
  }

  const h = scanned.hazards;
  const [main] = scanned.statements;
  const executable = main?.[main[0]?.callOperator ? 1 : 0]?.text;
  if (scanned.statements.length !== 1 || rawScanned !== scanned
    || !executable || SHELL_TOOL_NAMES.has(normalizeBinaryName(executable))
    || h.hasPipe || h.hasLogicalChain || h.hasBackgroundAmp || h.hasSubshell
    || h.hasBacktick || h.hasParensOrBraces || h.hasRedirection || h.hasNonTrivialExpansion) {
    return {
      action: POLICY_ACTIONS.ask,
      code: 'POLICY_COMPLEX_SHELL_SYNTAX',
      reason: 'Use a single direct shell command.',
      commandSignature,
    };
  }

  return { action: POLICY_ACTIONS.ask, code: POLICY_REVIEW_REQUIRED,
    reason: 'request requires commander review', commandSignature };
}
