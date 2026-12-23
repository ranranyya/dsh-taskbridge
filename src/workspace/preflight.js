// Read-only workspace preflight: the facts a dispatcher needs *before* work is
// submitted in shared-workspace mode.
//
// Why this module exists
// ----------------------
// Preflight runs only read-only git subcommands through the audit seam and
// returns a recommendation (`shared` or `block`) plus repository cleanliness
// facts (`changedFiles`, `changedPaths`, `sensitivePaths`) without side
// effects. The local switch and job engine control admission.
//
// The decision table is deliberately small, stable and exhaustive. Every answer
// carries a `reason` code from {@link PREFLIGHT_REASONS} so a caller (and a test)
// can branch on the cause, never on human prose:
//
//   git unavailable / not a repository / no commit   → block
//   a directory inside a work tree that is not its
//   top level (a subdirectory)                        → block (name the repository root instead)
//   clean                                             → shared (PREFLIGHT_CLEAN_REPOSITORY)
//   dirty                                             → shared (PREFLIGHT_DIRTY_REPOSITORY, facts reported)

import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { AUDIT_CODES, AUDIT_LIMITS, createGitRunner, probeRepository, readStatus } from './audit.js';
import { LOCK_CODES, WorkspaceError, resolveWorkspacePath } from './locks.js';
import { probeSourceRepoSupport } from './placement/store.js';
import { resolveProjectIsolationPolicy } from '../config/settings.js';

/** The preflight decisions this module can recommend (Spec §4.3 K3). */
export const PREFLIGHT_ISOLATIONS = Object.freeze(['isolated', 'shared', 'block']);

// Bind an explicit confirmation to the host and the actual linked checkout.
// Ordinary repositories have no extra confirmation round trip.
export async function checkoutConfirmation(root, owner) {
  const file = join(root, '.git');
  const meta = await lstat(file, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!meta?.isFile()) return null;
  if (meta.size > 65536n) throw new Error('Invalid Git link');
  const contents = await readFile(file, 'utf8');
  const target = await realpath(resolve(root, contents.replace(/^gitdir: /, '').trimEnd()));
  const dir = await stat(target, { bigint: true });
  if (!dir.isDirectory()) throw new Error('Invalid Git directory');
  return createHash('sha256').update(JSON.stringify([owner, await realpath(root), target, contents,
    String(meta.ino), String(meta.mtimeNs), String(dir.dev), String(dir.ino)])).digest('hex');
}

const MAX_SHARED_CONFIRM_ENTRIES = 200;
const MAX_SHARED_CONFIRM_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Bind an explicit confirmation to the observed dirty state of a shared source checkout
 * (host identity, canonical root, pinned HEAD, staged index blob hashes, and observable
 * working-tree changes). Never reads sensitive file contents.
 * @param {object} deps - `{ runGit }`.
 * @param {string} root - canonical repository root path.
 * @param {string | null | undefined} owner - verified host connection id.
 * @param {object} status - status object from {@link readStatus}.
 * @param {string | null} head - pinned HEAD commit hash.
 * @returns {Promise<{ token: string | null, unconfirmable: boolean, reason?: string }>}
 */
function hashGitIndexEntries(buf) {
  // Parse Git index v2/v3 ("DIRC") and hash only (mode, oid, stage, path), skipping
  // volatile stat-cache fields (ctime/mtime/dev/ino/uid/gid/size) that `git status`
  // may refresh without any staged content change.
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.subarray(0, 4).toString('ascii') !== 'DIRC') return null;
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3) return null;
  const count = buf.readUInt32BE(8);
  const hash = createHash('sha256');
  hash.update(`DIRC:v${version}:${count}\0`);
  let offset = 12;
  for (let i = 0; i < count; i += 1) {
    if (offset + 62 > buf.length) return null;
    const entryStart = offset;
    const mode = buf.readUInt32BE(offset + 24);
    const oidHex = buf.subarray(offset + 40, offset + 60).toString('hex');
    const flags = buf.readUInt16BE(offset + 60);
    const stage = (flags >> 12) & 0x3;
    const extended = version >= 3 && (flags & 0x4000) !== 0;
    offset += extended ? 64 : 62;
    const nul = buf.indexOf(0, offset);
    if (nul < 0) return null;
    const pathBytes = buf.subarray(offset, nul);
    hash.update(`${mode}:${stage}:${oidHex}:`);
    hash.update(pathBytes);
    hash.update('\0');
    const entryLen = (nul - entryStart) + 1;
    const pad = (8 - (entryLen % 8)) % 8;
    offset = nul + 1 + pad;
  }
  return hash.digest('hex');
}

async function resolveGitIndexDigest(root) {
  const dotGit = join(root, '.git');
  const meta = await lstat(dotGit).catch(() => null);
  if (!meta) return null;
  let gitDir = dotGit;
  if (meta.isFile()) {
    const text = await readFile(dotGit, 'utf8').catch(() => '');
    const m = /^gitdir:\s*(.+)$/mu.exec(text.trim());
    if (!m) return null;
    gitDir = resolve(root, m[1].trim());
  }
  const indexPath = join(gitDir, 'index');
  const indexMeta = await lstat(indexPath, { bigint: true }).catch(() => null);
  if (!indexMeta || !indexMeta.isFile()) return null;
  if (indexMeta.size <= 32n * 1024n * 1024n) {
    const buf = await readFile(indexPath).catch(() => null);
    if (buf) {
      const parsed = hashGitIndexEntries(buf);
      if (parsed !== null) return parsed;
      return createHash('sha256').update(buf).digest('hex');
    }
  }
  return `stat:${indexMeta.size}:${indexMeta.mtimeNs}:${indexMeta.ino}`;
}

export async function sharedChangeConfirmation(deps, root, owner, status, head) {
  void deps;
  if (!status || status.total === 0) {
    return { token: null, unconfirmable: false };
  }
  if (status.truncated === true || status.total > MAX_SHARED_CONFIRM_ENTRIES || !Array.isArray(status.entries)) {
    return { token: null, unconfirmable: true, reason: 'dirty-status-truncated' };
  }
  const realRoot = await realpath(root).catch(() => root);
  // Fingerprint the Git index directly (captures staged blob hash changes without
  // invoking `git diff` or reading any working-tree sensitive file contents).
  const indexDigest = await resolveGitIndexDigest(root);

  const entryFingerprints = [];
  for (const entry of status.entries) {
    const rel = String(entry.path ?? '');
    const baseItem = {
      path: rel,
      index: entry.index ?? '',
      worktree: entry.worktree ?? '',
      sensitive: entry.sensitive === true,
    };
    const full = join(root, rel);
    const meta = await lstat(full, { bigint: true }).catch((err) => (err.code === 'ENOENT' ? null : 'err'));
    if (meta === 'err') {
      return { token: null, unconfirmable: true, reason: 'entry-stat-failed' };
    }
    if (meta === null) {
      entryFingerprints.push({ ...baseItem, exists: false });
      continue;
    }
    const metaInfo = {
      exists: true,
      isFile: meta.isFile(),
      isSymbolicLink: meta.isSymbolicLink(),
      size: String(meta.size),
      mtimeNs: String(meta.mtimeNs),
      ino: String(meta.ino),
    };
    // Never read contents of sensitive files; bind non-sensitive working-tree file
    // contents so same-path re-edits (even with matching size/mtime) invalidate confirmation.
    if (!baseItem.sensitive && meta.isFile() && meta.size <= BigInt(MAX_SHARED_CONFIRM_FILE_BYTES)) {
      try {
        const content = await readFile(full);
        metaInfo.contentSha256 = createHash('sha256').update(content).digest('hex');
      } catch {
        return { token: null, unconfirmable: true, reason: 'entry-read-failed' };
      }
    }
    entryFingerprints.push({ ...baseItem, ...metaInfo });
  }

  const token = createHash('sha256').update(JSON.stringify([
    'shared-change-v1',
    owner ?? '',
    realRoot,
    head ?? '',
    indexDigest ?? '',
    entryFingerprints,
  ])).digest('hex');

  return { token, unconfirmable: false };
}

export function canAutoSubmit(preflight) {
  if (preflight?.ok !== true || preflight.facts?.gitFile === true) return false;
  if (preflight.isolation === 'isolated') return true;
  return preflight.isolation === 'shared'
    && preflight.reason === PREFLIGHT_REASONS.cleanRepository;
}

/**
 * Stable reason codes. The set is closed: a caller may switch on it, and a
 * decision always names exactly one of these.
 */
export const PREFLIGHT_REASONS = Object.freeze({
  /** Git is available and the repository root has a commit and no changes. */
  cleanRepository: 'PREFLIGHT_CLEAN_REPOSITORY',
  /** The repository root has uncommitted changes; shared execution must preserve unrelated edits. */
  dirtyRepository: 'PREFLIGHT_DIRTY_REPOSITORY',
  /** git could not be executed here, so no fact about the workspace could be measured. */
  gitUnavailable: 'PREFLIGHT_GIT_UNAVAILABLE',
  /** The path exists but is not inside a git work tree at all. */
  notRepository: 'PREFLIGHT_NOT_A_REPOSITORY',
  /**
   * The path is inside a git work tree but is not that repository's top level.
   * Refused so the repository root is named explicitly for locking and audit diffs.
   */
  notRepositoryRoot: 'PREFLIGHT_NOT_A_REPOSITORY_ROOT',
  /** The repository has no commit yet. */
  noCommits: 'PREFLIGHT_NO_COMMITS',
  /** A read-only git invocation failed, so the state is unknown. */
  gitFailed: 'PREFLIGHT_GIT_FAILED',
  /** The path is relative, empty or cannot be resolved to a real directory. */
  workspaceInvalid: 'PREFLIGHT_WORKSPACE_INVALID',
  /** The path is a file rather than a directory. */
  notDirectory: 'PREFLIGHT_NOT_A_DIRECTORY',
  /** The repository configuration (LFS, shallow clone, partial clone) is unsupported in isolated mode. */
  unsupportedRepository: 'PREFLIGHT_UNSUPPORTED_REPOSITORY',
  /** TaskBridge settings could not be read, so effective isolation mode cannot be safely determined. */
  settingsUnavailable: 'PREFLIGHT_SETTINGS_UNAVAILABLE',
  /** Effective isolation is isolated, but the project/global sandbox ceiling is workspace-write. */
  isolationRequiresFullAccess: 'PREFLIGHT_ISOLATION_REQUIRES_FULL_ACCESS',
});

/** Bounds on the facts this module reports. Paths are names, never content. */
export const PREFLIGHT_LIMITS = Object.freeze({
  /** Paths listed in `changedPaths`. */
  changedPaths: 50,
  /** Bytes of one changed path retained (a pathological filename cannot bloat a result). */
  pathChars: 400,
});

/**
 * One decision, as it is published.
 *
 * The shape is fixed here so the module, the MCP tool and the document cannot
 * drift: `isolation` is the recommendation, `reason` the stable cause, and
 * `facts` what was measured.
 * @param {object} options - decision inputs.
 * @returns {object} published decision.
 */
function decision(options) {
  return {
    ok: true,
    // Read-only by construction: this module has no code path that writes.
    readOnly: true,
    workspacePath: options.workspacePath ?? null,
    isolation: options.isolation,
    reason: options.reason,
    facts: {
      gitAvailable: options.facts?.gitAvailable === true,
      repository: options.facts?.repository === true,
      hasCommits: options.facts?.hasCommits === true,
      clean: typeof options.facts?.clean === 'boolean' ? options.facts.clean : null,
      head: typeof options.facts?.head === 'string' ? options.facts.head : null,
      changedFiles: Number.isSafeInteger(options.facts?.changedFiles) ? options.facts.changedFiles : 0,
      changedPaths: Array.isArray(options.facts?.changedPaths) ? options.facts.changedPaths : [],
      changedPathsTruncated: options.facts?.changedPathsTruncated === true,
      // Sensitive names are reported by name only — the operator must know a
      // credential file was touched — and their content is never read.
      sensitivePaths: Array.isArray(options.facts?.sensitivePaths) ? options.facts.sensitivePaths : [],
    },
    // What the caller must do next, in one sentence. Never a route override.
    guidance: options.guidance ?? null,
    checkedAt: options.now,
  };
}

/**
 * Classify one failure into the reason code and the facts that are still known.
 *
 * A failed probe is not an empty probe: `gitAvailable`/`repository`/`hasCommits`
 * stay false, `clean` stays `null` (unknown, not "true"), and every caller of
 * {@link preflightWorkspace} gets the same shape.
 * @param {unknown} error - the thrown audit/workspace error.
 * @returns {{ reason: string, message: string }} normalized failure.
 */
function classify(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === AUDIT_CODES.gitUnavailable) {
    return {
      reason: PREFLIGHT_REASONS.gitUnavailable,
      message: 'git is not executable in this environment, so the workspace cannot be inspected',
    };
  }
  if (code === AUDIT_CODES.notRepositoryRoot) {
    return { reason: PREFLIGHT_REASONS.notRepositoryRoot, message: notRootMessage(error) };
  }
  if (code === AUDIT_CODES.notRepository) {
    return { reason: PREFLIGHT_REASONS.notRepository, message: 'the workspace is not inside a git repository' };
  }
  if (code === AUDIT_CODES.noCommits) {
    return { reason: PREFLIGHT_REASONS.noCommits, message: 'the repository has no commit yet' };
  }
  if (code === AUDIT_CODES.gitFailed) {
    return { reason: PREFLIGHT_REASONS.gitFailed, message: 'a read-only git invocation failed while inspecting the workspace' };
  }
  if (code === LOCK_CODES.invalid) {
    return { reason: PREFLIGHT_REASONS.workspaceInvalid, message: 'the workspace path could not be resolved to a real directory' };
  }
  return {
    reason: PREFLIGHT_REASONS.gitFailed,
    message: 'the workspace could not be inspected',
  };
}

/**
 * Guidance for a path that is inside a repository but is not its top level.
 *
 * @param {unknown} error - the audit error carrying `details.topLevel`.
 * @returns {string} one operator-facing sentence.
 */
function notRootMessage(error) {
  const topLevel = typeof error?.details?.topLevel === 'string' ? error.details.topLevel : '';
  const base = 'the workspace path is inside a git repository but is not its root';
  return topLevel === '' ? base : `${base}; name the repository root ${topLevel} instead`;
}

/**
 * Bound one reported path.
 * @param {string} value - repository-relative path.
 * @returns {string} bounded path.
 */
function boundPath(value) {
  const text = String(value ?? '');
  if (text.length <= PREFLIGHT_LIMITS.pathChars) return text;
  return `${text.slice(0, PREFLIGHT_LIMITS.pathChars)}…`;
}

/**
 * Inspect a checkout read-only and report whether it is a valid source workspace.
 *
 * Nothing in this function writes: no commit, no stash, no worktree, no task, no
 * lock, no settings change. The runs are the read-only subcommands
 * `git --version`, `git rev-parse --is-inside-work-tree`, `git rev-parse
 * --show-toplevel`, `git rev-parse --verify HEAD` and `git status
 * --porcelain=v1 -z --untracked-files=all`, all issued through the audit seam's
 * argv runner with `shell: false`. The top-level read is what distinguishes the
 * repository root (which may be inspected) from a subdirectory inside it (which
 * is refused).
 * @param {object} [deps] - dependency object; `runGit` defaults to the audit runner.
 *   Tests inject a failing runner to prove the refusal paths.
 * @param {object} request - `workspacePath` (absolute).
 * @returns {Promise<object>} the decision described by {@link PREFLIGHT_REASONS}.
 */
export async function preflightWorkspace(deps = {}, request = {}) {
  const now = Date.now();
  const runGit = typeof deps?.runGit === 'function' ? deps.runGit : createGitRunner();

  // Resolve the path with the same canonicalization used for admission.
  let workspacePath;
  try {
    workspacePath = await resolveWorkspacePath(request?.workspacePath);
  } catch (error) {
    const failure = classify(error);
    return decision({
      workspacePath: null,
      isolation: 'block',
      reason: failure.reason,
      facts: { gitAvailable: false, repository: false, hasCommits: false, clean: null, changedFiles: 0 },
      guidance: `${failure.message}; name an absolute path to an existing workspace directory`,
      now,
    });
  }

  // A file is not a directory. `probeRepository` would answer "not a repository"
  // for it, which is true but hides the actual mistake, so it is distinguished.
  const kind = await describeStart(workspacePath);
  if (kind !== 'directory') {
    return decision({
      workspacePath,
      isolation: 'block',
      reason: PREFLIGHT_REASONS.notDirectory,
      facts: { gitAvailable: false, repository: false, hasCommits: false, clean: null, changedFiles: 0 },
      guidance: 'the workspace path is not a directory',
      now,
    });
  }

  let facts;
  try {
    facts = await probeRepository(runGit, workspacePath);
  } catch (error) {
    const failure = classify(error);
    return blockFor(workspacePath, failure, now);
  }

  if (!facts.git) {
    return blockFor(workspacePath, classify({ code: AUDIT_CODES.gitUnavailable }), now);
  }
  if (!facts.repository) {
    return blockFor(workspacePath, classify({ code: AUDIT_CODES.notRepository }), now, {
      gitAvailable: true,
    });
  }
  // Locking and the Git audit use the checkout root as their common boundary.
  if (!facts.workTreeRoot) {
    return blockFor(
      workspacePath,
      classify({ code: AUDIT_CODES.notRepositoryRoot, details: { topLevel: facts.topLevel ?? null } }),
      now,
      { gitAvailable: true, repository: true },
    );
  }
  if (!facts.hasCommits) {
    return blockFor(workspacePath, classify({ code: AUDIT_CODES.noCommits }), now, {
      gitAvailable: true,
      repository: true,
    });
  }

  let targetIsolation = request?.isolation === 'isolated' || request?.isolation === 'shared'
    ? request.isolation
    : 'shared';
  if (deps?.settings !== undefined && deps?.settings !== null) {
    let snapshot;
    try {
      snapshot = typeof deps.settings.read === 'function'
        ? await deps.settings.read()
        : deps.settings;
    } catch {
      return blockFor(
        workspacePath,
        {
          reason: PREFLIGHT_REASONS.settingsUnavailable,
          message: 'TaskBridge settings could not be read; refusing to default to shared workspace execution',
        },
        now,
        {
          gitAvailable: true,
          repository: true,
          hasCommits: true,
          head: facts.head,
        },
      );
    }
    const policy = resolveProjectIsolationPolicy(snapshot, workspacePath, {
      requestedIsolation: request?.isolation === 'isolated' || request?.isolation === 'shared'
        ? request.isolation
        : undefined,
    });
    if (policy.blocked) {
      return blockFor(
        workspacePath,
        {
          reason: PREFLIGHT_REASONS.isolationRequiresFullAccess,
          message: policy.blockReason,
        },
        now,
        {
          gitAvailable: true,
          repository: true,
          hasCommits: true,
          head: facts.head,
        },
      );
    }
    targetIsolation = policy.isolation;
  }

  // Pure-filesystem check BEFORE `git status` when targeting `isolated` so a Git LFS
  // repository is refused without ever invoking clean/smudge filters (Spec §5.2, E31).
  if (targetIsolation === 'isolated') {
    const support = await probeSourceRepoSupport(workspacePath);
    if (!support.supported) {
      return blockFor(
        workspacePath,
        {
          reason: PREFLIGHT_REASONS.unsupportedRepository,
          message: support.message ?? 'this repository configuration is not supported in isolated mode',
        },
        now,
        {
          gitAvailable: true,
          repository: true,
          hasCommits: true,
          head: facts.head,
        },
      );
    }
  }

  let status;
  try {
    status = await readStatus({ runGit }, workspacePath, { limit: PREFLIGHT_LIMITS.changedPaths });
  } catch (error) {
    const failure = classify(error);
    return blockFor(workspacePath, failure, now, {
      gitAvailable: true,
      repository: true,
      hasCommits: true,
      head: facts.head,
    });
  }

  const result = checkoutPreflight(workspacePath, facts.head, status, now, targetIsolation);
  if (targetIsolation === 'shared' && status.total > 0) {
    const dirtyConfirm = await sharedChangeConfirmation({ runGit }, workspacePath, request?.connectionId ?? null, status, facts.head);
    if (dirtyConfirm.token) {
      result.facts.sharedChangeConfirmation = dirtyConfirm.token;
    } else if (dirtyConfirm.unconfirmable) {
      result.facts.sharedChangeUnconfirmable = true;
      result.facts.sharedChangeUnconfirmableReason = dirtyConfirm.reason ?? 'unconfirmable';
    }
  }
  // A gitfile can be a linked worktree or a submodule. Never infer the
  // user's intended destination from its common Git directory.
  if ((await lstat(join(workspacePath, '.git')).catch(() => null))?.isFile()) {
    result.facts.gitFile = true;
    result.facts.checkoutConfirmation = await checkoutConfirmation(workspacePath, request.connectionId);
    result.facts.writeTarget = workspacePath;
    result.guidance = 'Linked checkout: confirm the exact SOURCE and submit with checkoutConfirmation and autoPreflight disabled. ' + result.guidance;
  }
  return result;
}

/** Project the status of a resolved, committed checkout. */
export function checkoutPreflight(workspacePath, head, status, now = Date.now(), isolation = 'shared') {
  const mode = isolation === 'isolated' ? 'isolated' : 'shared';
  const entries = status.entries.slice(0, PREFLIGHT_LIMITS.changedPaths);
  const changedPaths = entries.map((entry) => boundPath(entry.path));
  const sensitivePaths = uniqSorted(entries.filter((entry) => entry.sensitive).map((entry) => entry.path)).map(boundPath);
  const clean = status.total === 0;
  const facts = {
    gitAvailable: true,
    repository: true,
    hasCommits: true,
    head,
    clean,
    changedFiles: status.total,
    changedPaths,
    // A path list shorter than the count is stated as truncated, never implied
    // complete: "this list is short" must not read as "this list was short".
    changedPathsTruncated: status.total > changedPaths.length,
    sensitivePaths,
  };

  return decision({
    workspacePath,
    isolation: mode,
    reason: clean ? PREFLIGHT_REASONS.cleanRepository : PREFLIGHT_REASONS.dirtyRepository,
    facts,
    guidance: mode === 'isolated'
      ? (clean
        ? 'the repository is clean; delegated work will run in an isolated workspace and merge after review'
        : 'the repository has uncommitted changes; delegated work will snapshot them into an isolated workspace and merge after review')
      : (clean
        ? 'the repository is clean; delegated work will run directly in this workspace'
        : 'the repository has uncommitted changes; delegated work will run directly in this workspace and must preserve unrelated changes'),
    now,
  });
}

/**
 * Build a `block` decision from a normalized failure.
 * @param {string} workspacePath - resolved workspace path.
 * @param {{reason: string, message: string}} failure - normalized failure.
 * @param {number} now - timestamp.
 * @param {object} [known] - facts that were already established.
 * @returns {object} decision.
 */
function blockFor(workspacePath, failure, now, known = {}) {
  return decision({
    workspacePath,
    isolation: 'block',
    reason: failure.reason,
    facts: {
      gitAvailable: known.gitAvailable === true,
      repository: known.repository === true,
      hasCommits: known.hasCommits === true,
      clean: null,
      head: typeof known.head === 'string' ? known.head : null,
      changedFiles: 0,
    },
    guidance: failure.message,
    now,
  });
}

/**
 * Whether one resolved path is a directory or something else.
 * @param {string} target - resolved absolute path.
 * @returns {Promise<'directory' | 'other'>} the kind of entry found.
 */
async function describeStart(target) {
  // The audit module's inspector is not exported for this purpose and the check
  // here is one `lstat`; it is done locally so the preflight stays dependency-light.
  const { lstat } = await import('node:fs/promises');
  try {
    const info = await lstat(target);
    return info.isDirectory() ? 'directory' : 'other';
  } catch {
    return 'other';
  }
}

/**
 * Sorted unique copy of a list of strings.
 * @param {string[]} values - values.
 * @returns {string[]} sorted unique values.
 */
function uniqSorted(values) {
  return [...new Set(values)].sort();
}

/** Re-exported so a caller can report the same bound the audit layer uses. */
export { AUDIT_LIMITS };
