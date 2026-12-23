// Local machine-private trusted project authorization store (`runtime-policy.json`).
//
// Design invariants (test17 §5.1, §5.2, §8.3):
//  * Created on demand inside TaskBridge's private data directory; never written
//    into user repositories, carryPaths, MCP payloads, or exportable templates.
//  * Bound strictly to: canonical realpath + resolved Git directory + Git directory
//    (dev, ino) + initial root commit SHA. Rejects repo-name/remote/prefix inheritance,
//    symlink/junction aliases, same-path recreated repositories, separate clones, and
//    separate linked worktrees.
//  * Scope is strictly `desktop-isolated-only` (shared mode NEVER inherits full access).
//  * Writable ONLY via authenticated user-plane operations with revision-checked
//    atomic persistence. Corrupted files fail closed and never imply trust.

import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { writeFileAtomic } from './store.js';
import { createGitRunner } from '../workspace/audit.js';

export const RUNTIME_POLICY_FILE = 'runtime-policy.json';
export const RUNTIME_POLICY_SCHEMA_VERSION = 1;
export const TRUSTED_FULL_ACCESS_SCOPE = 'desktop-isolated-only';

export const RUNTIME_POLICY_CODES = Object.freeze({
  corrupted: 'RUNTIME_POLICY_CORRUPTED',
  schemaUnsupported: 'RUNTIME_POLICY_SCHEMA_UNSUPPORTED',
  revisionConflict: 'RUNTIME_POLICY_REVISION_CONFLICT',
  identityUnverifiable: 'RUNTIME_POLICY_IDENTITY_UNVERIFIABLE',
  persistFailed: 'RUNTIME_POLICY_PERSIST_FAILED',
  gateDisabled: 'RUNTIME_POLICY_FULL_ACCESS_GATE_DISABLED',
});

export class RuntimePolicyError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'RuntimePolicyError';
    this.code = code;
    this.details = details;
  }
}

function normalizePathKey(p) {
  const cleaned = String(p).replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

/**
 * Resolve the cryptographic identity of a local Git checkout so authorization is
 * bound to this exact repository worktree instance (not repo name, remote, prefix,
 * separate clone, new linked worktree, or recreated repo at the same path).
 * @param {string} sourcePath - candidate repository root path.
 * @param {Function} [runGit] - read-only Git runner `(cwd, args) => Promise<{ code, stdout, stderr }>`.
 * @returns {Promise<object>} verified repository identity object.
 */
export async function inspectRepositoryTrustIdentity(sourcePath, runGit = null) {
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.identityUnverifiable, 'sourcePath must be a non-empty absolute path');
  }
  const canonicalRoot = await realpath(sourcePath).catch(() => null);
  if (!canonicalRoot) {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.identityUnverifiable, 'sourcePath does not exist or cannot be resolved');
  }
  const rootStat = await stat(canonicalRoot).catch(() => null);
  if (!rootStat?.isDirectory()) {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.identityUnverifiable, 'sourcePath is not a directory');
  }
  const dotGitPath = join(canonicalRoot, '.git');
  const dotGitMeta = await lstat(dotGitPath, { bigint: true }).catch(() => null);
  if (!dotGitMeta) {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.identityUnverifiable, 'sourcePath is not a Git repository root');
  }
  let isLinkedWorktree = false;
  let gitDir = dotGitPath;
  if (dotGitMeta.isFile()) {
    isLinkedWorktree = true;
    const text = await readFile(dotGitPath, 'utf8').catch(() => '');
    const m = /^gitdir:\s*(.+)$/mu.exec(text.trim());
    if (!m) {
      throw new RuntimePolicyError(RUNTIME_POLICY_CODES.identityUnverifiable, 'invalid .git pointer file');
    }
    gitDir = resolve(canonicalRoot, m[1].trim());
  } else if (!dotGitMeta.isDirectory()) {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.identityUnverifiable, 'unsupported .git entry type');
  }
  const canonicalGitDir = await realpath(gitDir).catch(() => null);
  if (!canonicalGitDir) {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.identityUnverifiable, 'Git metadata directory could not be resolved');
  }
  const gitDirMeta = await stat(canonicalGitDir, { bigint: true }).catch(() => null);
  if (!gitDirMeta?.isDirectory()) {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.identityUnverifiable, 'Git metadata path is not a directory');
  }

  const git = typeof runGit === 'function' ? runGit : createGitRunner();
  const [topRes, rootsRes] = await Promise.all([
    git(canonicalRoot, ['rev-parse', '--show-toplevel']),
    git(canonicalRoot, ['rev-list', '--max-parents=0', 'HEAD']),
  ]);
  if (topRes.code !== 0) {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.identityUnverifiable, 'Git top-level check failed');
  }
  const topReal = await realpath(topRes.stdout.trim()).catch(() => topRes.stdout.trim());
  if (normalizePathKey(topReal) !== normalizePathKey(canonicalRoot)) {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.identityUnverifiable, 'sourcePath must be the Git worktree root');
  }
  if (rootsRes.code !== 0 || rootsRes.stdout.trim() === '') {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.identityUnverifiable, 'repository has no verifiable root commit');
  }
  const rootCommits = rootsRes.stdout.trim().split(/\r?\n/u).map((s) => s.trim()).filter(Boolean).sort();
  const rootCommit = rootCommits[0];

  const pathKey = normalizePathKey(canonicalRoot);
  const gitDirKey = normalizePathKey(canonicalGitDir);
  const gitDirDev = String(gitDirMeta.dev);
  const gitDirIno = String(gitDirMeta.ino);
  const repoIdentityKey = createHash('sha256').update(JSON.stringify([
    'tb-repo-trust-v1',
    pathKey,
    gitDirKey,
    gitDirDev,
    gitDirIno,
    rootCommit,
    isLinkedWorktree,
  ])).digest('hex');

  return {
    repoIdentityKey,
    pathKey,
    sourcePath: canonicalRoot,
    gitDir: canonicalGitDir,
    gitDirKey,
    gitDirDev,
    gitDirIno,
    rootCommit,
    isLinkedWorktree,
  };
}

function emptyDocument() {
  return {
    schemaVersion: RUNTIME_POLICY_SCHEMA_VERSION,
    revision: 0,
    projects: {},
  };
}

function validateDocument(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.corrupted, 'runtime-policy.json must be a JSON object');
  }
  if (parsed.schemaVersion !== RUNTIME_POLICY_SCHEMA_VERSION) {
    throw new RuntimePolicyError(
      RUNTIME_POLICY_CODES.schemaUnsupported,
      `unsupported runtime-policy schemaVersion: ${String(parsed.schemaVersion)}`,
      { schemaVersion: parsed.schemaVersion },
    );
  }
  if (!Number.isSafeInteger(parsed.revision) || parsed.revision < 0) {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.corrupted, 'runtime-policy revision must be a non-negative integer');
  }
  if (parsed.projects === null || typeof parsed.projects !== 'object' || Array.isArray(parsed.projects)) {
    throw new RuntimePolicyError(RUNTIME_POLICY_CODES.corrupted, 'runtime-policy projects must be an object');
  }
  for (const [key, rec] of Object.entries(parsed.projects)) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      throw new RuntimePolicyError(RUNTIME_POLICY_CODES.corrupted, `malformed project grant entry "${key}"`);
    }
    if (rec.status !== 'granted' && rec.status !== 'revoked') {
      throw new RuntimePolicyError(RUNTIME_POLICY_CODES.corrupted, `invalid project grant status for "${key}"`);
    }
    if (rec.scope !== TRUSTED_FULL_ACCESS_SCOPE) {
      throw new RuntimePolicyError(RUNTIME_POLICY_CODES.corrupted, `invalid project grant scope for "${key}"`);
    }
    if (!Number.isSafeInteger(rec.authRevision) || rec.authRevision < 1) {
      throw new RuntimePolicyError(RUNTIME_POLICY_CODES.corrupted, `invalid authRevision for "${key}"`);
    }
  }
  return parsed;
}

export class RuntimePolicyStore {
  /**
   * @param {string} dataDir - private TaskBridge data directory.
   * @param {object} [options] - `{ runGit, now }`.
   */
  constructor(dataDir, options = {}) {
    if (typeof dataDir !== 'string' || dataDir.trim() === '') {
      throw new TypeError('RuntimePolicyStore requires a non-empty dataDir');
    }
    this.dataDir = dataDir;
    this.filePath = join(dataDir, RUNTIME_POLICY_FILE);
    this.runGit = typeof options.runGit === 'function' ? options.runGit : null;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.queue = Promise.resolve();
    this.blockedPaths = new Set(); // Immediate in-memory admission deny during revoke.
  }

  enqueue(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(() => {}, () => {});
    return run;
  }

  async readRawDocument() {
    let text;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { exists: false, doc: emptyDocument() };
      throw new RuntimePolicyError(RUNTIME_POLICY_CODES.corrupted, 'runtime-policy.json could not be read', {
        cause: error?.code ?? 'read-error',
      });
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new RuntimePolicyError(RUNTIME_POLICY_CODES.corrupted, 'runtime-policy.json is not valid JSON');
    }
    return { exists: true, doc: validateDocument(parsed) };
  }

  async writeAtomic(doc) {
    const payload = `${JSON.stringify(doc, null, 2)}\n`;
    try {
      await writeFileAtomic(this.filePath, payload);
    } catch (error) {
      throw new RuntimePolicyError(RUNTIME_POLICY_CODES.persistFailed, 'runtime-policy.json could not be persisted', {
        cause: error?.code ?? error?.message ?? 'write-error',
      });
    }
  }

  /**
   * Read the current runtime-policy snapshot for UI/status display.
   * Never throws on corrupted file when `tolerateCorrupted: true`; reports `corrupted: true`.
   */
  async snapshot({ tolerateCorrupted = false } = {}) {
    try {
      const { exists, doc } = await this.readRawDocument();
      return {
        ok: true,
        exists,
        corrupted: false,
        revision: doc.revision,
        projects: Object.values(doc.projects).map((entry) => ({
          repoIdentityKey: entry.repoIdentityKey,
          sourcePath: entry.sourcePath,
          pathKey: entry.pathKey,
          isLinkedWorktree: entry.isLinkedWorktree === true,
          scope: entry.scope,
          status: entry.status,
          authRevision: entry.authRevision,
          grantedAt: entry.grantedAt ?? null,
          revokedAt: entry.revokedAt ?? null,
          revokeReason: entry.revokeReason ?? null,
        })),
      };
    } catch (error) {
      if (!tolerateCorrupted) throw error;
      return {
        ok: false,
        exists: true,
        corrupted: true,
        errorCode: error?.code ?? RUNTIME_POLICY_CODES.corrupted,
        errorMessage: error?.message ?? 'runtime-policy.json is unreadable or corrupted',
        revision: null,
        projects: [],
      };
    }
  }

  /**
   * Verify whether `sourcePath` currently holds a valid, unrevoked, identity-matched
   * trusted full-access authorization for local Desktop isolated tasks.
   * Never mutates disk. Never infers trust on corruption or mismatch.
   * @param {string} sourcePath - repository root path.
   * @param {object} [options] - `{ runGit }`.
   * @returns {Promise<object>}
   */
  async inspectProjectGrant(sourcePath, options = {}) {
    let raw;
    try {
      raw = await this.readRawDocument();
    } catch (error) {
      return {
        trusted: false,
        status: 'corrupted',
        errorCode: error?.code ?? RUNTIME_POLICY_CODES.corrupted,
        errorMessage: error?.message ?? 'runtime-policy.json is corrupted',
        authRevision: null,
        scope: null,
      };
    }

    if (!raw.exists) {
      return {
        trusted: false,
        status: 'none',
        authRevision: null,
        scope: null,
      };
    }

    let identity;
    try {
      identity = await inspectRepositoryTrustIdentity(sourcePath, options.runGit ?? this.runGit);
    } catch (error) {
      return {
        trusted: false,
        status: 'identity-unverifiable',
        errorCode: error?.code ?? RUNTIME_POLICY_CODES.identityUnverifiable,
        errorMessage: error?.message ?? 'repository identity could not be verified',
        authRevision: null,
        scope: null,
      };
    }

    if (this.blockedPaths.has(identity.pathKey)) {
      return {
        trusted: false,
        status: 'revoking',
        authRevision: null,
        scope: null,
        sourcePath: identity.sourcePath,
      };
    }

    const exact = raw.doc.projects[identity.repoIdentityKey] ?? null;
    if (exact === null) {
      // Check if an older grant existed at the same pathKey (e.g. recreated repo at same path).
      const staleSamePath = Object.values(raw.doc.projects).find(
        (entry) => entry.pathKey === identity.pathKey && entry.status === 'granted',
      );
      if (staleSamePath) {
        return {
          trusted: false,
          status: 'identity-mismatch',
          reason: 'repository identity changed (recreated repo, different gitdir, or different root commit)',
          authRevision: null,
          scope: null,
          sourcePath: identity.sourcePath,
        };
      }
      return {
        trusted: false,
        status: 'none',
        authRevision: null,
        scope: null,
        sourcePath: identity.sourcePath,
      };
    }

    if (exact.status !== 'granted') {
      return {
        trusted: false,
        status: 'revoked',
        authRevision: exact.authRevision,
        revokedAt: exact.revokedAt ?? null,
        revokeReason: exact.revokeReason ?? null,
        scope: exact.scope,
        sourcePath: identity.sourcePath,
      };
    }

    if (exact.pathKey !== identity.pathKey
      || exact.gitDirKey !== identity.gitDirKey
      || exact.gitDirDev !== identity.gitDirDev
      || exact.gitDirIno !== identity.gitDirIno
      || exact.rootCommit !== identity.rootCommit
      || exact.isLinkedWorktree !== identity.isLinkedWorktree
      || exact.scope !== TRUSTED_FULL_ACCESS_SCOPE) {
      return {
        trusted: false,
        status: 'identity-mismatch',
        reason: 'stored grant does not match verified repository identity',
        authRevision: null,
        scope: null,
        sourcePath: identity.sourcePath,
      };
    }

    return {
      trusted: true,
      status: 'granted',
      repoIdentityKey: identity.repoIdentityKey,
      sourcePath: identity.sourcePath,
      scope: exact.scope,
      authRevision: exact.authRevision,
      grantedAt: exact.grantedAt ?? null,
    };
  }

  /**
   * Grant trusted shared full-access to one verified repository worktree.
   * Only succeeds after durable atomic write completes.
   */
  async grantProject(sourcePath, options = {}) {
    const identity = await inspectRepositoryTrustIdentity(sourcePath, options.runGit ?? this.runGit);
    return await this.enqueue(async () => {
      const { doc } = await this.readRawDocument();
      if (options.expectedRevision !== undefined && options.expectedRevision !== doc.revision) {
        throw new RuntimePolicyError(
          RUNTIME_POLICY_CODES.revisionConflict,
          `runtime-policy revision conflict: expected ${options.expectedRevision}, found ${doc.revision}`,
          { expectedRevision: options.expectedRevision, actualRevision: doc.revision },
        );
      }
      const prev = doc.projects[identity.repoIdentityKey] ?? null;
      const now = this.now();
      const nextRevision = doc.revision + 1;
      const nextAuthRevision = (prev?.authRevision ?? 0) + 1;
      // Supersede any stale same-path entry with a different repoIdentityKey so one
      // real target never holds two conflicting active grants.
      for (const [k, entry] of Object.entries(doc.projects)) {
        if (k !== identity.repoIdentityKey && entry.pathKey === identity.pathKey && entry.status === 'granted') {
          doc.projects[k] = {
            ...entry,
            status: 'revoked',
            revokedAt: now,
            revokeReason: 'superseded-by-reverified-identity',
            authRevision: entry.authRevision + 1,
          };
        }
      }
      doc.revision = nextRevision;
      doc.projects[identity.repoIdentityKey] = {
        repoIdentityKey: identity.repoIdentityKey,
        pathKey: identity.pathKey,
        sourcePath: identity.sourcePath,
        gitDir: identity.gitDir,
        gitDirKey: identity.gitDirKey,
        gitDirDev: identity.gitDirDev,
        gitDirIno: identity.gitDirIno,
        rootCommit: identity.rootCommit,
        isLinkedWorktree: identity.isLinkedWorktree,
        scope: TRUSTED_FULL_ACCESS_SCOPE,
        status: 'granted',
        authRevision: nextAuthRevision,
        grantedAt: now,
        revokedAt: null,
        revokeReason: null,
      };
      await this.writeAtomic(doc);
      this.blockedPaths.delete(identity.pathKey);
      return {
        ok: true,
        revision: doc.revision,
        grant: structuredClone(doc.projects[identity.repoIdentityKey]),
      };
    });
  }

  /**
   * Revoke trusted shared full-access for a repository (by canonical path or identity).
   * Immediately blocks new admissions in memory before writing to disk; if disk write
   * fails, keeps the in-memory block active and throws so the old grant cannot keep running.
   */
  async revokeProject(sourcePath, options = {}) {
    const canonical = await realpath(sourcePath).catch(() => resolve(sourcePath));
    const targetPathKey = normalizePathKey(canonical);
    this.blockedPaths.add(targetPathKey);

    return await this.enqueue(async () => {
      const { exists, doc } = await this.readRawDocument();
      if (options.expectedRevision !== undefined && options.expectedRevision !== doc.revision) {
        this.blockedPaths.delete(targetPathKey);
        throw new RuntimePolicyError(
          RUNTIME_POLICY_CODES.revisionConflict,
          `runtime-policy revision conflict: expected ${options.expectedRevision}, found ${doc.revision}`,
          { expectedRevision: options.expectedRevision, actualRevision: doc.revision },
        );
      }
      const now = this.now();
      const reason = typeof options.reason === 'string' && options.reason.trim() !== ''
        ? options.reason.trim().slice(0, 160)
        : 'operator-revoked';
      let revokedCount = 0;
      for (const [k, entry] of Object.entries(doc.projects)) {
        if (entry.pathKey === targetPathKey && entry.status === 'granted') {
          doc.projects[k] = {
            ...entry,
            status: 'revoked',
            revokedAt: now,
            revokeReason: reason,
            authRevision: entry.authRevision + 1,
          };
          revokedCount += 1;
        }
      }
      if (revokedCount > 0 || exists) {
        if (revokedCount > 0) doc.revision += 1;
        await this.writeAtomic(doc);
      }
      this.blockedPaths.delete(targetPathKey);
      return {
        ok: true,
        revoked: revokedCount > 0,
        revokedCount,
        revision: doc.revision,
        sourcePath: canonical,
      };
    });
  }
}
