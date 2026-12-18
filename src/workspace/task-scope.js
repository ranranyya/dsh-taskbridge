// Machine-checkable file boundary (`taskScope`) validation and post-run evaluation.
//
// Design contract (TaskBridge 2.0):
//  - `taskScope` is optional on `delegate_submit` and managed runs:
//      { revision: number, writeRoots?: string[], protectedPaths?: string[] }
//  - Absent `taskScope` is reported as "manual-review-only" — NEVER "passed".
//  - All paths resolve relative to the authorized repository root; absolute paths,
//    parent escapes (`..`), NUL bytes, drive-relative paths and ambiguous wildcards
//    are refused at submission time.
//  - Directory rules match complete path segments; file rules match exact paths;
//    `protectedPaths` always take precedence over `writeRoots`.
//  - Evaluation checks added, modified, deleted, untracked files, BOTH ends of
//    renames, symlinks/junctions, nested git repos, platform case semantics, and
//    shared-mode dirty baseline ownership. Unreliable baselines or truncated diff
//    lists block automatic acceptance and require manual verification.

import { lstatSync, realpathSync, existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const TASK_SCOPE_CODES = Object.freeze({
  invalid: 'TASK_SCOPE_INVALID',
  violation: 'TASK_SCOPE_VIOLATION',
  manualRequired: 'TASK_SCOPE_MANUAL_VERIFICATION_REQUIRED',
});

const MAX_RULES_PER_LIST = 64;
const MAX_RULE_CHARS = 512;
const ALLOWED_KEYS = new Set(['revision', 'writeRoots', 'protectedPaths']);
const AMBIGUOUS_PATTERN_RE = /[\0\r\n*?[\]{}]/u;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/u;

export class TaskScopeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TaskScopeError';
    this.code = code;
    this.details = details;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeRulePath(raw, fieldName) {
  if (typeof raw !== 'string') {
    throw new TaskScopeError(TASK_SCOPE_CODES.invalid, `${fieldName} entries must be strings`, { field: fieldName });
  }
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > MAX_RULE_CHARS) {
    throw new TaskScopeError(TASK_SCOPE_CODES.invalid, `${fieldName} entry is empty or exceeds ${MAX_RULE_CHARS} chars`, { field: fieldName });
  }
  if (AMBIGUOUS_PATTERN_RE.test(trimmed)) {
    throw new TaskScopeError(TASK_SCOPE_CODES.invalid, `${fieldName} entry contains ambiguous wildcard or control characters`, { field: fieldName });
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || WINDOWS_DRIVE_RE.test(trimmed) || isAbsolute(trimmed)) {
    throw new TaskScopeError(TASK_SCOPE_CODES.invalid, `${fieldName} must use repository-relative paths, not absolute paths`, { field: fieldName });
  }
  const slashNorm = trimmed.replace(/\\/gu, '/');
  const isDir = slashNorm.endsWith('/');
  const segments = slashNorm.split('/').filter((seg) => seg !== '');
  if (segments.length === 0) {
    throw new TaskScopeError(TASK_SCOPE_CODES.invalid, `${fieldName} path cannot be root or empty`, { field: fieldName });
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new TaskScopeError(TASK_SCOPE_CODES.invalid, `${fieldName} path cannot contain "." or ".." segments`, { field: fieldName });
    }
  }
  const canonical = segments.join('/');
  return isDir ? `${canonical}/` : canonical;
}

/**
 * Validate and normalize an optional `taskScope` payload from `delegate_submit`
 * or a managed run stage.
 * @param {unknown} input - raw `taskScope` or undefined/null.
 * @returns {object | null} frozen normalized scope, or null when omitted.
 */
export function normalizeTaskScope(input) {
  if (input === undefined || input === null) return null;
  if (!isPlainObject(input)) {
    throw new TaskScopeError(TASK_SCOPE_CODES.invalid, 'taskScope must be an object');
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new TaskScopeError(TASK_SCOPE_CODES.invalid, `taskScope does not accept unknown field "${key}"`, { field: key });
    }
  }
  const revision = input.revision;
  if (!Number.isInteger(revision) || revision < 1) {
    throw new TaskScopeError(TASK_SCOPE_CODES.invalid, 'taskScope.revision must be a positive integer', { field: 'revision' });
  }

  let writeRoots = [];
  if (input.writeRoots !== undefined) {
    if (!Array.isArray(input.writeRoots) || input.writeRoots.length > MAX_RULES_PER_LIST) {
      throw new TaskScopeError(TASK_SCOPE_CODES.invalid, `taskScope.writeRoots must be an array of at most ${MAX_RULES_PER_LIST} paths`, { field: 'writeRoots' });
    }
    writeRoots = [...new Set(input.writeRoots.map((entry) => normalizeRulePath(entry, 'writeRoots')))];
  }

  let protectedPaths = [];
  if (input.protectedPaths !== undefined) {
    if (!Array.isArray(input.protectedPaths) || input.protectedPaths.length > MAX_RULES_PER_LIST) {
      throw new TaskScopeError(TASK_SCOPE_CODES.invalid, `taskScope.protectedPaths must be an array of at most ${MAX_RULES_PER_LIST} paths`, { field: 'protectedPaths' });
    }
    protectedPaths = [...new Set(input.protectedPaths.map((entry) => normalizeRulePath(entry, 'protectedPaths')))];
  }

  if (writeRoots.length === 0 && protectedPaths.length === 0) {
    throw new TaskScopeError(TASK_SCOPE_CODES.invalid, 'taskScope must declare at least one writeRoots or protectedPaths entry');
  }

  return Object.freeze({
    revision,
    writeRoots: Object.freeze(writeRoots),
    protectedPaths: Object.freeze(protectedPaths),
  });
}

function toComparePath(relPath, caseInsensitive) {
  const norm = String(relPath ?? '').replace(/\\/gu, '/').replace(/^\/+/u, '').replace(/\/+$/u, '');
  return caseInsensitive ? norm.toLowerCase() : norm;
}

function matchesRule(candidateRel, rule, caseInsensitive) {
  const cand = toComparePath(candidateRel, caseInsensitive);
  if (cand === '') return false;
  const isDirRule = rule.endsWith('/');
  const ruleBase = toComparePath(rule, caseInsensitive);
  if (isDirRule) {
    return cand === ruleBase || cand.startsWith(`${ruleBase}/`);
  }
  return cand === ruleBase;
}

function normalizeObservedPath(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\\/gu, '/').replace(/^\.\//u, '');
  if (trimmed === '' || trimmed.startsWith('/') || WINDOWS_DRIVE_RE.test(trimmed)) return null;
  const segments = trimmed.split('/').filter((s) => s !== '');
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..')) return null;
  return segments.join('/');
}

function inspectFilesystemIdentity(executionPath, relPath, caseInsensitive) {
  if (typeof executionPath !== 'string' || executionPath.trim() === '') {
    return { escaped: false, symlink: false, nestedRepo: false, resolvedRel: null };
  }
  const rootReal = (() => {
    try { return realpathSync(executionPath); } catch { return resolve(executionPath); }
  })();

  const segments = relPath.split('/');
  let current = executionPath;
  let sawSymlink = false;
  let nestedRepo = false;

  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]);
    if (segments[i].toLowerCase() === '.git') {
      nestedRepo = true;
    }
    try {
      const lst = lstatSync(current);
      if (lst.isSymbolicLink()) {
        sawSymlink = true;
      }
      if (i < segments.length - 1 && lst.isDirectory()) {
        if (existsSync(join(current, '.git'))) {
          nestedRepo = true;
        }
      }
    } catch {
      // File may be deleted on disk; continue walking remaining checks.
      break;
    }
  }

  let resolvedRel = null;
  let escaped = false;
  if (sawSymlink) {
    try {
      const targetReal = realpathSync(join(executionPath, relPath));
      const delta = relative(
        caseInsensitive ? rootReal.toLowerCase() : rootReal,
        caseInsensitive ? targetReal.toLowerCase() : targetReal,
      );
      if (isAbsolute(delta) || /^\.\.(?:$|[/\\])/u.test(delta)) {
        escaped = true;
      } else {
        resolvedRel = relative(rootReal, targetReal).replace(/\\/gu, '/');
      }
    } catch {
      // Dangling symlink — treat target identity as unknown/escaped.
      escaped = true;
    }
  }

  // Also detect nested repo right at the parent directory of a deleted/new file.
  if (!nestedRepo && segments.length > 1) {
    let dir = executionPath;
    for (let i = 0; i < segments.length - 1; i += 1) {
      dir = join(dir, segments[i]);
      try {
        if (existsSync(join(dir, '.git'))) {
          nestedRepo = true;
          break;
        }
      } catch {
        break;
      }
    }
  }

  return { escaped, symlink: sawSymlink, nestedRepo, resolvedRel };
}

/**
 * Evaluate observed workspace changes against a task's `taskScope`.
 *
 * @param {object} params
 * @param {object | null} params.taskScope - normalized `taskScope` or null.
 * @param {string} [params.executionPath] - workspace/slot directory for symlink & nested-repo checks.
 * @param {string[]} [params.changedFiles] - modified/added/deleted/untracked relative paths.
 * @param {Array<{ path?: string, oldPath?: string, newPath?: string, status?: string }>} [params.changes]
 * @param {string[]} [params.untrackedFiles]
 * @param {boolean} [params.hasReliableBaseline] - defaults to true when omitted.
 * @param {boolean} [params.truncated] - true when git diff or file listing was truncated.
 * @param {string} [params.placementMode] - 'isolated' | 'shared'.
 * @param {string[]} [params.preexistingDirtyPaths] - shared mode pre-existing dirty files.
 * @param {boolean} [params.caseInsensitive] - defaults to `process.platform === 'win32'`.
 * @returns {object} structured evaluation report.
 */
export function evaluateTaskScope(params = {}) {
  const scope = params.taskScope ?? null;
  if (scope === null) {
    return {
      mode: 'manual-review-only',
      checked: false,
      passed: null,
      blocking: false,
      status: 'manual_only',
      label: '仅人工核对范围',
      revision: null,
      violations: [],
      manualReviewReasons: [],
      ambiguousDirtyPaths: [],
    };
  }

  const caseInsensitive = typeof params.caseInsensitive === 'boolean'
    ? params.caseInsensitive
    : process.platform === 'win32';

  const manualReviewReasons = [];
  if (params.hasReliableBaseline === false) {
    manualReviewReasons.push('unreliable_baseline');
  }
  if (params.truncated === true) {
    manualReviewReasons.push('diff_truncated');
  }

  // Collect all observed paths, including BOTH ends of renames.
  const observed = new Map();
  const addObserved = (raw, kind) => {
    const norm = normalizeObservedPath(raw);
    if (norm === null) {
      manualReviewReasons.push(`unnormalizable_path:${String(raw ?? '').slice(0, 80)}`);
      return;
    }
    const key = toComparePath(norm, caseInsensitive);
    if (!observed.has(key)) observed.set(key, { path: norm, kinds: new Set() });
    observed.get(key).kinds.add(kind);
  };

  const addObservedItem = (item, defaultKind) => {
    if (typeof item === 'string') {
      addObserved(item, defaultKind);
      return;
    }
    if (!isPlainObject(item)) {
      addObserved(item, defaultKind);
      return;
    }
    let addedAny = false;
    if (item.oldPath) { addObserved(item.oldPath, 'rename-from'); addedAny = true; }
    if (item.from) { addObserved(item.from, 'rename-from'); addedAny = true; }
    if (item.newPath) { addObserved(item.newPath, 'rename-to'); addedAny = true; }
    if (item.to) { addObserved(item.to, 'rename-to'); addedAny = true; }
    if (item.path) { addObserved(item.path, item.status ?? defaultKind); addedAny = true; }
    if (!addedAny) {
      addObserved(item, defaultKind);
    }
  };

  if (Array.isArray(params.changedFiles)) {
    for (const f of params.changedFiles) addObservedItem(f, 'changed');
  }
  if (Array.isArray(params.untrackedFiles)) {
    for (const f of params.untrackedFiles) addObservedItem(f, 'untracked');
  }
  if (Array.isArray(params.changes)) {
    for (const item of params.changes) addObservedItem(item, 'change');
  }

  const preexistingSet = new Set(
    (Array.isArray(params.preexistingDirtyPaths) ? params.preexistingDirtyPaths : [])
      .map((p) => normalizeObservedPath(p))
      .filter(Boolean)
      .map((p) => toComparePath(p, caseInsensitive)),
  );

  const violations = [];
  const ambiguousDirtyPaths = [];

  const checkSinglePath = (relPath, kinds, viaSymlinkTarget = false) => {
    const hitProtected = scope.protectedPaths.find((rule) => matchesRule(relPath, rule, caseInsensitive));
    if (hitProtected !== undefined) {
      violations.push({
        kind: viaSymlinkTarget ? 'symlink_protected_path' : 'protected_path',
        path: relPath,
        rule: hitProtected,
        operations: [...kinds],
      });
      return;
    }
    if (scope.writeRoots.length > 0) {
      const inWriteRoot = scope.writeRoots.some((rule) => matchesRule(relPath, rule, caseInsensitive));
      if (!inWriteRoot) {
        violations.push({
          kind: viaSymlinkTarget ? 'symlink_outside_write_roots' : 'outside_write_roots',
          path: relPath,
          operations: [...kinds],
        });
      }
    }
  };

  for (const [compareKey, entry] of observed.entries()) {
    const fsInfo = inspectFilesystemIdentity(params.executionPath, entry.path, caseInsensitive);
    if (fsInfo.escaped) {
      violations.push({
        kind: 'symlink_escape',
        path: entry.path,
        operations: [...entry.kinds],
      });
      continue;
    }
    if (fsInfo.nestedRepo) {
      manualReviewReasons.push(`nested_repo:${entry.path}`);
    }
    checkSinglePath(entry.path, entry.kinds, false);
    if (fsInfo.symlink && fsInfo.resolvedRel) {
      const targetNorm = normalizeObservedPath(fsInfo.resolvedRel);
      if (targetNorm && toComparePath(targetNorm, caseInsensitive) !== compareKey) {
        checkSinglePath(targetNorm, entry.kinds, true);
      }
    }
    if (params.placementMode === 'shared' && preexistingSet.has(compareKey)) {
      ambiguousDirtyPaths.push(entry.path);
    }
  }

  if (ambiguousDirtyPaths.length > 0) {
    manualReviewReasons.push('shared_dirty_ownership_ambiguous');
  }

  const uniqueReasons = [...new Set(manualReviewReasons)];
  const passed = violations.length === 0 && uniqueReasons.length === 0;
  const status = violations.length > 0
    ? 'out_of_scope'
    : (uniqueReasons.length > 0 ? 'manual_verification_required' : 'within_scope');

  return {
    mode: 'enforced',
    checked: true,
    passed,
    blocking: !passed,
    status,
    revision: scope.revision,
    writeRoots: [...scope.writeRoots],
    protectedPaths: [...scope.protectedPaths],
    observedCount: observed.size,
    violations,
    manualReviewReasons: uniqueReasons,
    ambiguousDirtyPaths,
  };
}
