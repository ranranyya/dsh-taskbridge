// Verification command inspection and baseline build-configuration fingerprinting.
//
// Extracted from the retired per-call permission-policy module so TaskBridge's own
// direct verification execution, build-config drift detection, and workspace path
// containment remain intact independent of DSH native tool review.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';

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

const MAX_HASH_BYTES = 512 * 1024;

const BASELINE_CONFIG_FILES = Object.freeze([
  'package.json',
  '.npmrc',
  'Makefile',
  'GNUmakefile',
  'justfile',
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

export function canonicalizePath(targetPath) {
  const abs = resolve(String(targetPath));
  try {
    return realpathSync.native(abs);
  } catch {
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

function normalizeBinaryName(rawToken) {
  if (typeof rawToken !== 'string' || rawToken.trim() === '') return '';
  const unquoted = rawToken.trim().replace(/^["']|["']$/gu, '');
  const base = basename(unquoted.replace(/\\/gu, '/')).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/u, '');
}

function hashConfigFile(workspacePath, relPath) {
  const full = join(workspacePath, relPath);
  if (!existsSync(full)) return null;
  try {
    const st = statSync(full);
    if (!st.isFile() || st.size > MAX_HASH_BYTES) return 'unhashable';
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

function evaluateVerificationArgv(argv, workspacePath, cwd) {
  const rawExec = argv[0];
  const bin = normalizeBinaryName(rawExec);
  const args = argv.slice(1);

  for (const arg of [rawExec, ...args]) {
    if (isSensitivePathToken(arg.replace(/^--?[\w-]+=/u, ''))) {
      return {
        reject: true,
        code: 'POLICY_REJECT_SENSITIVE_PATH',
        reason: 'Do not read or expose credentials, tokens, .env files, or git hooks/config.',
      };
    }
    const envMatch = arg.match(/^(?:\$env:|set\s+)([A-Za-z_][A-Za-z0-9_]*)/iu);
    if (envMatch && DANGEROUS_ENV_NAMES.has(envMatch[1].toUpperCase())) {
      return {
        reject: true,
        code: 'POLICY_REJECT_ENV_OVERRIDE',
        reason: 'Use the existing execution environment for verification commands.',
      };
    }
  }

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
          reason: 'Do not register inline `python -c` probes as verification commands.',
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
          reason: 'Do not register inline `node -e` / `--eval` probes as verification commands.',
        };
      }
    }
  }
  if ((bin === 'perl' || bin === 'ruby') && args.some((a) => a === '-e' || a === '-E')) {
    return {
      reject: true,
      code: 'POLICY_REJECT_INLINE_PROBE',
      reason: 'Do not register inline script probes as verification commands.',
    };
  }
  if (bin === 'invoke-expression' || bin === 'iex'
    || ((bin === 'pwsh' || bin === 'powershell') && args.some((a) => /^-(?:enc|encodedcommand|ec)$/iu.test(a)))) {
    return {
      reject: true,
      code: 'POLICY_REJECT_ENCODED_EVAL',
      reason: 'Do not register encoded or dynamic PowerShell evaluation as verification commands.',
    };
  }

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

  return { reject: false };
}

/** Review the original argv of a registered check without interpreting shell syntax. */
export function inspectVerificationCommand(argv, workspacePath, cwd) {
  const executable = normalizeBinaryName(argv[0]);
  if (!isAbsolute(argv[0]) && /[/\\]/u.test(argv[0])
    && !isInsideWorkspace(workspacePath, resolve(cwd, argv[0]))) {
    return {
      reject: true,
      code: 'POLICY_REJECT_OUTSIDE_EXECUTABLE',
      reason: 'Keep relative executable paths inside the workspace.',
    };
  }
  if (SHELL_TOOL_NAMES.has(executable) || executable === 'busybox') {
    return {
      reject: true,
      code: 'POLICY_REJECT_SHELL_WRAPPER',
      reason: 'Register the executable and its arguments directly.',
    };
  }
  const rejected = evaluateVerificationArgv(argv, workspacePath, cwd);
  if (rejected.reject) return rejected;
  for (const argument of argv.slice(1)) {
    const path = argument.replace(/^--?[\w-]+=/u, '');
    if ((isAbsolute(path) || /^(?:[a-z]:|~[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)/iu.test(path))
      && !isInsideWorkspace(workspacePath, resolve(cwd, path))) {
      return {
        reject: true,
        code: 'POLICY_REJECT_OUTSIDE_ARGUMENT',
        reason: 'Keep explicit check input and output paths inside the workspace.',
      };
    }
  }
  if (DESTRUCTIVE_OR_OVERWRITING_COMMANDS.has(executable)) {
    return {
      reject: true,
      code: 'POLICY_REJECT_DESTRUCTIVE_COMMAND',
      reason: 'Register a verification command that preserves the candidate.',
    };
  }
  return { reject: false };
}
