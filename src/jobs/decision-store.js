// Authoritative durable decision store for TaskBridge 2.0.
//
// Each task with at least one decision keeps one small, schema-versioned JSON
// document under `<dataDir>/decisions/<safeTaskId>.json`. History stores only
// rebuildable summaries and ids so the two stores never overwrite each other.
//
// Invariants:
//  - Writes are serialized per task, guarded by a cross-process lock file, and
//    committed via temp-file + fsync + same-directory atomic rename.
//  - Persistence happens BEFORE a live question is published as answerable.
//  - Conditional updates check `(decisionId, revision)` and idempotency keys.
//  - Corrupted or unknown-schema files are preserved untouched and block
//    automatic continuation, promotion, or acceptance until manually resolved.
//  - Open decisions (`pending_live`, `applying`, `pending_offline`, `unknown`)
//    are never evicted by ordinary history retention limits.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { diagnostic, redactDeep, redactText } from '../config/redact.js';

export const DECISION_SCHEMA_VERSION = 1;
export const DECISIONS_DIR = 'decisions';

export const DECISION_STATUSES = Object.freeze({
  pendingLive: 'pending_live',
  applying: 'applying',
  applied: 'applied',
  pendingOffline: 'pending_offline',
  unknown: 'unknown',
  resolved: 'resolved',
  cancelled: 'cancelled',
});

export const OPEN_DECISION_STATUSES = new Set([
  DECISION_STATUSES.pendingLive,
  DECISION_STATUSES.applying,
  DECISION_STATUSES.pendingOffline,
  DECISION_STATUSES.unknown,
]);

export const CLOSED_DECISION_STATUSES = new Set([
  DECISION_STATUSES.applied,
  DECISION_STATUSES.resolved,
  DECISION_STATUSES.cancelled,
]);

export const DECISION_CATEGORIES = Object.freeze([
  'clarification',
  'plan_change',
  'scope_change',
  'user_choice',
  'blocked',
  'unclassified',
]);

export const DECISION_SOURCES = Object.freeze([
  'live-question',
  'delivery-handoff',
  'delivery-text',
]);

export const OFFLINE_RESOLVE_ACTIONS = Object.freeze([
  'record_decision',
  'stop_for_redispatch',
  'terminate',
  'mark_non_blocking',
  'link_followup',
]);

export const DECISION_CODES = Object.freeze({
  notFound: 'DECISION_NOT_FOUND',
  conflict: 'DECISION_CONFLICT',
  invalid: 'DECISION_INVALID',
  persistFailed: 'DECISION_PERSIST_FAILED',
  corrupted: 'DECISION_STORE_CORRUPTED',
  schemaUnsupported: 'DECISION_SCHEMA_UNSUPPORTED',
  offlineOnly: 'DECISION_OFFLINE_ONLY',
  liveOnly: 'DECISION_LIVE_ONLY',
  stateUnknown: 'DECISION_STATE_UNKNOWN',
  alreadySettled: 'DECISION_ALREADY_SETTLED',
  unanswerable: 'DECISION_UNANSWERABLE',
  lockTimeout: 'DECISION_LOCK_TIMEOUT',
  disposed: 'DECISION_STORE_DISPOSED',
});

const WINDOWS_TRANSIENT_RENAME = new Set(['EACCES', 'EBUSY', 'EPERM']);
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 15;
const LOCK_TIMEOUT_MS = 5_000;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_NOTE_CHARS = 4_000;
const MAX_DECISIONS_PER_TASK = 64;
const MAX_FILE_BYTES = 512 * 1024;
const SAFE_TASK_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;

export class DecisionStoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DecisionStoreError';
    this.code = code;
    this.details = details;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function safeTaskFileName(taskId) {
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    throw new DecisionStoreError(DECISION_CODES.invalid, 'taskId must be a non-empty string');
  }
  const trimmed = taskId.trim();
  if (SAFE_TASK_ID_RE.test(trimmed) && trimmed !== '.' && trimmed !== '..') {
    return `${trimmed}.json`;
  }
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 32);
  return `task-${hash}.json`;
}

function boundedText(value, maxChars = MAX_SUMMARY_CHARS) {
  if (typeof value !== 'string') return null;
  const clean = redactText(value).trim();
  if (clean === '') return null;
  return clean.length <= maxChars ? clean : `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function normalizeCategory(value) {
  if (typeof value === 'string' && DECISION_CATEGORIES.includes(value)) return value;
  return 'unclassified';
}

function normalizeSource(value) {
  if (typeof value === 'string' && DECISION_SOURCES.includes(value)) return value;
  return 'live-question';
}

function hashDigest(value) {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
}

function inferCategoryFromQuestions(questions) {
  if (!Array.isArray(questions) || questions.length === 0) return 'unclassified';
  const text = questions
    .map((q) => [q?.header, q?.question, q?.detail].filter((s) => typeof s === 'string').join(' '))
    .join(' ')
    .toLowerCase();
  if (/\b(scope|write root|protected path|扩大范围|扩圈|范围变化|超出范围)\b/u.test(text)) return 'scope_change';
  if (/\b(plan|architecture|dependency|migration|schema|关键方案|方案变更|替换依赖|数据库结构)\b/u.test(text)) return 'plan_change';
  if (/\b(blocked|cannot verify|unavailable|阻塞|受阻|不可用|替代验收)\b/u.test(text)) return 'blocked';
  if (/\b(prefer|choice|option|choose|用户选择|兼容旧数据|请选择)\b/u.test(text)) return 'user_choice';
  if (/\b(clarif|conflict|ambiguous|澄清|冲突|歧义)\b/u.test(text)) return 'clarification';
  return 'unclassified';
}

function normalizeQuestionsSnapshot(questions) {
  if (!Array.isArray(questions)) return [];
  return questions.slice(0, 24).map((q) => {
    if (!isPlainObject(q)) return null;
    const id = typeof q.id === 'string' ? q.id.trim() : '';
    const question = typeof q.question === 'string' ? redactText(q.question).trim() : '';
    if (id === '' || question === '') return null;
    const out = { id, question };
    if (typeof q.header === 'string' && q.header.trim() !== '') out.header = redactText(q.header).trim();
    if (typeof q.detail === 'string' && q.detail.trim() !== '') out.detail = redactText(q.detail).trim();
    if (q.multiSelect === true) out.multiSelect = true;
    if (Array.isArray(q.options) && q.options.length > 0) {
      out.options = q.options.slice(0, 24).map((opt) => {
        if (typeof opt === 'string') return { label: redactText(opt).trim() };
        if (!isPlainObject(opt)) return null;
        const label = typeof opt.label === 'string' ? redactText(opt.label).trim() : '';
        if (label === '') return null;
        const o = { label };
        if (typeof opt.description === 'string' && opt.description.trim() !== '') {
          o.description = redactText(opt.description).trim();
        }
        return o;
      }).filter(Boolean);
    }
    return out;
  }).filter(Boolean);
}

function validateRecord(record) {
  if (!isPlainObject(record)) return false;
  if (typeof record.decisionId !== 'string' || record.decisionId.trim() === '') return false;
  if (typeof record.taskId !== 'string' || record.taskId.trim() === '') return false;
  if (typeof record.connectionId !== 'string' || record.connectionId.trim() === '') return false;
  if (!Object.values(DECISION_STATUSES).includes(record.status)) return false;
  if (!Number.isInteger(record.revision) || record.revision < 1) return false;
  if (!Number.isFinite(record.createdAt) || !Number.isFinite(record.updatedAt)) return false;
  return true;
}

function validateDocument(doc) {
  if (!isPlainObject(doc)) {
    return { ok: false, code: DECISION_CODES.corrupted, message: 'decision document root must be a JSON object' };
  }
  if (doc.schemaVersion !== DECISION_SCHEMA_VERSION) {
    return {
      ok: false,
      code: DECISION_CODES.schemaUnsupported,
      message: `unsupported decision document schemaVersion: ${String(doc.schemaVersion)}`,
    };
  }
  if (typeof doc.taskId !== 'string' || doc.taskId.trim() === '') {
    return { ok: false, code: DECISION_CODES.corrupted, message: 'decision document is missing taskId' };
  }
  if (typeof doc.connectionId !== 'string' || doc.connectionId.trim() === '') {
    return { ok: false, code: DECISION_CODES.corrupted, message: 'decision document is missing connectionId' };
  }
  if (!Array.isArray(doc.decisions)) {
    return { ok: false, code: DECISION_CODES.corrupted, message: 'decision document decisions field must be an array' };
  }
  for (const item of doc.decisions) {
    if (!validateRecord(item)) {
      return { ok: false, code: DECISION_CODES.corrupted, message: 'decision document contains an invalid decision record' };
    }
  }
  return { ok: true };
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function summaryViewOf(record) {
  return {
    decisionId: record.decisionId,
    taskId: record.taskId,
    ...(record.runId ? { runId: record.runId } : {}),
    ...(record.stage ? { stage: record.stage } : {}),
    ...(record.nodeId ? { nodeId: record.nodeId } : {}),
    ...(Number.isInteger(record.round) ? { round: record.round } : {}),
    requestId: record.requestId ?? null,
    source: record.source,
    category: record.category,
    status: record.status,
    revision: record.revision,
    answerable: record.status === DECISION_STATUSES.pendingLive && record.answerable === true && record.verificationRequired !== true,
    verificationRequired: record.verificationRequired === true,
    requiresRedispatch: record.requiresRedispatch === true,
    ...(record.summary ? { summary: record.summary } : {}),
    ...(record.recommendation ? { recommendation: record.recommendation } : {}),
    ...(record.impact ? { impact: record.impact } : {}),
    ...(record.liveDeadlineAt !== null && record.liveDeadlineAt !== undefined ? { liveDeadlineAt: record.liveDeadlineAt } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.firstReturnedAt !== null && record.firstReturnedAt !== undefined ? { firstReturnedAt: record.firstReturnedAt } : {}),
    ...(record.resolution ? { resolution: cloneJson(record.resolution) } : {}),
    ...(record.receipt ? { receipt: cloneJson(record.receipt) } : {}),
  };
}

export class DecisionStore {
  /**
   * @param {string} dataDir - plugin private data directory.
   * @param {object} [options] - optional fs/clock/logger overrides for testing.
   */
  constructor(dataDir, options = {}) {
    if (typeof dataDir !== 'string' || dataDir.trim() === '') {
      throw new DecisionStoreError(DECISION_CODES.invalid, 'dataDir must be a non-empty string');
    }
    this.dataDir = dataDir;
    this.dir = join(dataDir, DECISIONS_DIR);
    this.fs = options.fs ?? nodeFs;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.logger = options.logger ?? null;
    this.lockTimeoutMs = Number.isInteger(options.lockTimeoutMs) && options.lockTimeoutMs > 0
      ? options.lockTimeoutMs : LOCK_TIMEOUT_MS;
    this.disposed = false;

    /** @type {Map<string, object>} taskId -> loaded document */
    this.docs = new Map();
    /** @type {Map<string, { taskId: string, file: string, code: string, message: string }>} */
    this.corrupted = new Map();
    /** @type {Map<string, Promise<unknown>>} per-task write queue */
    this.queues = new Map();
  }

  dispose() {
    this.disposed = true;
  }

  ensureActive() {
    if (this.disposed) {
      throw new DecisionStoreError(DECISION_CODES.disposed, 'decision store has been disposed');
    }
  }

  filePathForTask(taskId) {
    return join(this.dir, safeTaskFileName(taskId));
  }

  lockPathForTask(taskId) {
    return `${this.filePathForTask(taskId)}.lock`;
  }

  async ensureDir() {
    await this.fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
  }

  async withTaskLock(taskId, fn) {
    this.ensureActive();
    const prev = this.queues.get(taskId) ?? Promise.resolve();
    let releaseQueue;
    const gate = new Promise((resolve) => { releaseQueue = resolve; });
    const nextQueue = prev.then(() => gate, () => gate);
    this.queues.set(taskId, nextQueue);
    await prev.catch(() => {});
    try {
      return await this.withCrossProcessLock(taskId, fn);
    } finally {
      releaseQueue();
      if (this.queues.get(taskId) === nextQueue) {
        this.queues.delete(taskId);
      }
    }
  }

  async withCrossProcessLock(taskId, fn) {
    await this.ensureDir();
    const lockPath = this.lockPathForTask(taskId);
    const deadline = this.now() + this.lockTimeoutMs;
    let handle = null;
    while (handle === null) {
      try {
        handle = await this.fs.open(lockPath, 'wx', 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: this.now() }), 'utf8');
        await handle.close();
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          throw new DecisionStoreError(
            DECISION_CODES.persistFailed,
            `failed to acquire decision lock for task ${taskId}: ${diagnostic(error?.message ?? error, 160)}`,
            { taskId, cause: error?.code ?? null },
          );
        }
        // Check stale lock
        try {
          const st = await this.fs.stat(lockPath);
          if (this.now() - st.mtimeMs > LOCK_STALE_MS) {
            await this.fs.unlink(lockPath).catch(() => {});
            continue;
          }
        } catch {
          // Lock vanished concurrently; retry immediately.
          continue;
        }
        if (this.now() >= deadline) {
          throw new DecisionStoreError(
            DECISION_CODES.lockTimeout,
            `timed out waiting for decision lock on task ${taskId}`,
            { taskId },
          );
        }
        await sleep(LOCK_RETRY_MS);
      }
    }
    try {
      return await fn();
    } finally {
      await this.fs.unlink(lockPath).catch(() => {});
    }
  }

  async writeDocAtomic(taskId, doc) {
    this.ensureActive();
    await this.ensureDir();
    const target = this.filePathForTask(taskId);
    const payload = JSON.stringify(redactDeep(doc), null, 2);
    if (Buffer.byteLength(payload, 'utf8') > MAX_FILE_BYTES) {
      throw new DecisionStoreError(
        DECISION_CODES.persistFailed,
        'decision document exceeds maximum bounded size',
        { taskId, limit: MAX_FILE_BYTES },
      );
    }
    const tmp = join(dirname(target), `.${safeTaskFileName(taskId)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    let fh = null;
    try {
      fh = await this.fs.open(tmp, 'w', 0o600);
      await fh.writeFile(payload, 'utf8');
      if (typeof fh.sync === 'function') {
        await fh.sync();
      }
      await fh.close();
      fh = null;
      await this.renameWithRetry(tmp, target);
    } catch (error) {
      if (fh !== null) {
        await fh.close().catch(() => {});
      }
      await this.fs.unlink(tmp).catch(() => {});
      if (error instanceof DecisionStoreError) throw error;
      throw new DecisionStoreError(
        DECISION_CODES.persistFailed,
        `failed to durably persist decision for task ${taskId}: ${diagnostic(error?.message ?? error, 180)}`,
        { taskId, cause: error?.code ?? null },
      );
    }
  }

  async renameWithRetry(src, dest) {
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await this.fs.rename(src, dest);
        return;
      } catch (error) {
        lastError = error;
        if (!WINDOWS_TRANSIENT_RENAME.has(error?.code) || attempt === 4) {
          throw error;
        }
        await sleep(20 * (attempt + 1));
      }
    }
    throw lastError;
  }

  async readDocFromDisk(filePath) {
    let raw;
    try {
      const st = await this.fs.stat(filePath);
      if (st.size > MAX_FILE_BYTES) {
        return {
          ok: false,
          code: DECISION_CODES.corrupted,
          message: 'decision file exceeds maximum size',
        };
      }
      raw = await this.fs.readFile(filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, doc: null };
      return {
        ok: false,
        code: DECISION_CODES.corrupted,
        message: `decision file unreadable: ${diagnostic(error?.message ?? error, 160)}`,
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, code: DECISION_CODES.corrupted, message: 'decision file is not valid JSON' };
    }
    const valid = validateDocument(parsed);
    if (!valid.ok) return valid;
    return { ok: true, doc: parsed };
  }

  /**
   * Load all persisted decision files on plugin startup and normalize crash states:
   *  - `pending_live` -> `pending_offline` (live native calls never survive restart)
   *  - `applying` -> `unknown` (process crashed between native apply and commit)
   *  - corrupted / unknown-schema files are preserved untouched and flagged blocking.
   */
  async loadOnStartup() {
    this.ensureActive();
    this.docs.clear();
    this.corrupted.clear();
    let entries;
    try {
      entries = await this.fs.readdir(this.dir);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { recoveredCount: 0, offlineCount: 0, unknownCount: 0, corruptedCount: 0, blockingTaskIds: [] };
      }
      throw new DecisionStoreError(
        DECISION_CODES.corrupted,
        `unable to read decisions directory: ${diagnostic(error?.message ?? error, 160)}`,
      );
    }

    const now = this.now();
    let recoveredCount = 0;
    let offlineCount = 0;
    let unknownCount = 0;

    for (const name of entries) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const fullPath = join(this.dir, name);
      const fallbackTaskId = name.slice(0, -'.json'.length);
      const loaded = await this.readDocFromDisk(fullPath);
      if (!loaded.ok) {
        this.corrupted.set(fallbackTaskId, {
          taskId: fallbackTaskId,
          file: name,
          code: loaded.code,
          message: loaded.message,
        });
        continue;
      }
      const doc = loaded.doc;
      if (doc === null) continue;
      let dirty = false;
      for (const item of doc.decisions) {
        if (item.status === DECISION_STATUSES.pendingLive) {
          item.status = DECISION_STATUSES.pendingOffline;
          item.answerable = false;
          item.revision += 1;
          item.updatedAt = now;
          item.offlineReason = item.offlineReason ?? 'plugin-restarted';
          dirty = true;
          offlineCount += 1;
        } else if (item.status === DECISION_STATUSES.applying) {
          item.status = DECISION_STATUSES.unknown;
          item.answerable = false;
          item.revision += 1;
          item.updatedAt = now;
          item.unknownReason = 'interrupted-during-apply';
          dirty = true;
          unknownCount += 1;
        }
      }
      if (dirty) {
        doc.updatedAt = now;
        try {
          await this.withTaskLock(doc.taskId, async () => {
            await this.writeDocAtomic(doc.taskId, doc);
          });
        } catch (error) {
          // Keep the recovered state in memory so blocking stays enforced even if disk write fails.
          this.logger?.warn?.('dsh-delegate: failed to persist startup decision recovery', error?.code ?? '');
        }
      }
      this.docs.set(doc.taskId, doc);
      recoveredCount += 1;
    }

    const blockingTaskIds = [];
    for (const [taskId, doc] of this.docs.entries()) {
      if (doc.decisions.some((d) => OPEN_DECISION_STATUSES.has(d.status))) {
        blockingTaskIds.push(taskId);
      }
    }
    for (const taskId of this.corrupted.keys()) {
      if (!blockingTaskIds.includes(taskId)) blockingTaskIds.push(taskId);
    }

    return {
      recoveredCount,
      offlineCount,
      unknownCount,
      corruptedCount: this.corrupted.size,
      blockingTaskIds,
    };
  }

  assertTaskNotCorrupted(taskId) {
    const fileKey = safeTaskFileName(taskId).slice(0, -'.json'.length);
    const bad = this.corrupted.get(taskId) ?? this.corrupted.get(fileKey) ?? null;
    if (bad !== null) {
      throw new DecisionStoreError(
        bad.code,
        `decision record for task ${taskId} is corrupted or unsupported and was preserved for manual inspection`,
        { taskId, file: bad.file },
      );
    }
  }

  async ensureDocLoadedLocked(taskId, connectionId, meta = {}) {
    this.assertTaskNotCorrupted(taskId);
    if (this.docs.has(taskId)) {
      const existing = this.docs.get(taskId);
      if (connectionId && existing.connectionId !== connectionId) {
        throw new DecisionStoreError(DECISION_CODES.notFound, 'no such task for this connection', { taskId });
      }
      return existing;
    }
    const loaded = await this.readDocFromDisk(this.filePathForTask(taskId));
    if (!loaded.ok) {
      const file = safeTaskFileName(taskId);
      this.corrupted.set(taskId, { taskId, file, code: loaded.code, message: loaded.message });
      throw new DecisionStoreError(loaded.code, loaded.message, { taskId, file });
    }
    if (loaded.doc !== null) {
      if (connectionId && loaded.doc.connectionId !== connectionId) {
        throw new DecisionStoreError(DECISION_CODES.notFound, 'no such task for this connection', { taskId });
      }
      this.docs.set(taskId, loaded.doc);
      return loaded.doc;
    }
    if (!connectionId) {
      return null;
    }
    const now = this.now();
    const fresh = {
      schemaVersion: DECISION_SCHEMA_VERSION,
      taskId,
      connectionId,
      repoId: typeof meta.repoId === 'string' ? meta.repoId : null,
      createdAt: now,
      updatedAt: now,
      decisions: [],
    };
    return fresh;
  }

  /**
   * Durably persist a live worker question BEFORE it is exposed as answerable.
   * Throws `DECISION_PERSIST_FAILED` if disk persistence fails.
   */
  async registerLiveDecision(params) {
    this.ensureActive();
    const taskId = typeof params?.taskId === 'string' ? params.taskId.trim() : '';
    const connectionId = typeof params?.connectionId === 'string' ? params.connectionId.trim() : '';
    const requestId = typeof params?.requestId === 'string' ? params.requestId.trim() : '';
    if (!taskId || !connectionId || !requestId) {
      throw new DecisionStoreError(DECISION_CODES.invalid, 'taskId, connectionId, and requestId are required');
    }

    return await this.withTaskLock(taskId, async () => {
      const doc = await this.ensureDocLoadedLocked(taskId, connectionId, { repoId: params.repoId });
      const existing = doc.decisions.find((d) => d.requestId === requestId && d.source === 'live-question');
      if (existing) {
        return cloneJson(existing);
      }
      if (doc.decisions.length >= MAX_DECISIONS_PER_TASK) {
        throw new DecisionStoreError(DECISION_CODES.persistFailed, 'task reached maximum decision record limit', { taskId });
      }
      const questions = normalizeQuestionsSnapshot(params.questions);
      if (questions.length === 0) {
        throw new DecisionStoreError(DECISION_CODES.invalid, 'live decision requires at least one valid question');
      }
      const now = this.now();
      const summary = boundedText(
        params.summary ?? questions.map((q) => q.question).join(' | '),
        MAX_SUMMARY_CHARS,
      );
      const dedupeKey = typeof params.dedupeKey === 'string' && params.dedupeKey.trim() !== ''
        ? params.dedupeKey.trim()
        : `live:${requestId}:${hashDigest(questions.map((q) => q.question)).slice(0, 16)}`;

      const record = {
        decisionId: typeof params.decisionId === 'string' && params.decisionId.trim() !== ''
          ? params.decisionId.trim()
          : `dec_${randomUUID()}`,
        connectionId,
        taskId,
        runId: typeof params.runId === 'string' ? params.runId : null,
        stage: typeof params.stage === 'string' ? params.stage : null,
        nodeId: typeof params.nodeId === 'string' ? params.nodeId : null,
        round: Number.isInteger(params.round) ? params.round : null,
        requestId,
        sessionId: typeof params.sessionId === 'string' ? params.sessionId : null,
        callId: typeof params.callId === 'string' ? params.callId : null,
        callGeneration: Number.isInteger(params.callGeneration) ? params.callGeneration : 1,
        source: 'live-question',
        dedupeKey,
        repoId: typeof params.repoId === 'string' ? params.repoId : (doc.repoId ?? null),
        scopeRevision: Number.isInteger(params.scopeRevision) ? params.scopeRevision : null,
        candidateDigest: typeof params.candidateDigest === 'string' ? params.candidateDigest : null,
        category: params.category ? normalizeCategory(params.category) : inferCategoryFromQuestions(questions),
        questions,
        summary,
        recommendation: boundedText(params.recommendation, MAX_SUMMARY_CHARS),
        impact: boundedText(params.impact, MAX_SUMMARY_CHARS),
        answerable: params.verificationRequired === true ? false : true,
        verificationRequired: params.verificationRequired === true,
        verificationReason: boundedText(params.verificationReason, 400),
        status: DECISION_STATUSES.pendingLive,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        liveDeadlineAt: Number.isFinite(params.liveDeadlineAt) ? params.liveDeadlineAt : null,
        requiresRedispatch: params.requiresRedispatch === true,
        firstReturnedAt: null,
        offlineReason: null,
        unknownReason: null,
        resolution: null,
        receipt: null,
      };

      const nextDoc = cloneJson(doc);
      nextDoc.updatedAt = now;
      nextDoc.decisions.push(record);
      await this.writeDocAtomic(taskId, nextDoc);
      this.docs.set(taskId, nextDoc);
      return cloneJson(record);
    });
  }

  /**
   * Durably persist an offline decision (e.g. from `needsHostDecision`, expired/unavailable
   * native question, or verification-required handoff fallback) with deduplication.
   */
  async registerOfflineDecision(params) {
    this.ensureActive();
    const taskId = typeof params?.taskId === 'string' ? params.taskId.trim() : '';
    const connectionId = typeof params?.connectionId === 'string' ? params.connectionId.trim() : '';
    if (!taskId || !connectionId) {
      throw new DecisionStoreError(DECISION_CODES.invalid, 'taskId and connectionId are required');
    }

    return await this.withTaskLock(taskId, async () => {
      const doc = await this.ensureDocLoadedLocked(taskId, connectionId, { repoId: params.repoId });
      const summary = boundedText(params.summary, MAX_SUMMARY_CHARS);
      const questions = normalizeQuestionsSnapshot(params.questions);
      const verificationRequired = params.verificationRequired === true || (summary === null && questions.length === 0);
      const dedupeKey = typeof params.dedupeKey === 'string' && params.dedupeKey.trim() !== ''
        ? params.dedupeKey.trim()
        : `offline:${normalizeSource(params.source)}:${params.scopeRevision ?? 0}:${hashDigest(summary ?? questions).slice(0, 20)}`;

      const existing = doc.decisions.find((d) =>
        d.dedupeKey === dedupeKey
        || (params.requestId && d.requestId === params.requestId));
      if (existing) {
        return { created: false, record: cloneJson(existing) };
      }

      if (doc.decisions.length >= MAX_DECISIONS_PER_TASK) {
        throw new DecisionStoreError(DECISION_CODES.persistFailed, 'task reached maximum decision record limit', { taskId });
      }

      const now = this.now();
      const record = {
        decisionId: typeof params.decisionId === 'string' && params.decisionId.trim() !== ''
          ? params.decisionId.trim()
          : `dec_${randomUUID()}`,
        connectionId,
        taskId,
        runId: typeof params.runId === 'string' ? params.runId : null,
        stage: typeof params.stage === 'string' ? params.stage : null,
        nodeId: typeof params.nodeId === 'string' ? params.nodeId : null,
        round: Number.isInteger(params.round) ? params.round : null,
        requestId: typeof params.requestId === 'string' ? params.requestId : null,
        sessionId: typeof params.sessionId === 'string' ? params.sessionId : null,
        callId: typeof params.callId === 'string' ? params.callId : null,
        callGeneration: Number.isInteger(params.callGeneration) ? params.callGeneration : 1,
        source: normalizeSource(params.source ?? 'delivery-handoff'),
        dedupeKey,
        repoId: typeof params.repoId === 'string' ? params.repoId : (doc.repoId ?? null),
        scopeRevision: Number.isInteger(params.scopeRevision) ? params.scopeRevision : null,
        candidateDigest: typeof params.candidateDigest === 'string' ? params.candidateDigest : null,
        category: params.category ? normalizeCategory(params.category) : inferCategoryFromQuestions(
          questions.length > 0 ? questions : (summary ? [{ question: summary }] : []),
        ),
        questions,
        summary: summary ?? '[verification required: missing or incomplete decision text]',
        recommendation: boundedText(params.recommendation, MAX_SUMMARY_CHARS),
        impact: boundedText(params.impact, MAX_SUMMARY_CHARS),
        answerable: false,
        verificationRequired,
        verificationReason: boundedText(
          params.verificationReason ?? (verificationRequired ? 'decision content incomplete or requires host verification' : null),
          400,
        ),
        status: DECISION_STATUSES.pendingOffline,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        liveDeadlineAt: null,
        requiresRedispatch: params.requiresRedispatch === true,
        firstReturnedAt: null,
        offlineReason: boundedText(params.offlineReason ?? 'delivery-handoff', 120),
        unknownReason: null,
        resolution: null,
        receipt: null,
      };

      const nextDoc = cloneJson(doc);
      nextDoc.updatedAt = now;
      nextDoc.decisions.push(record);
      await this.writeDocAtomic(taskId, nextDoc);
      this.docs.set(taskId, nextDoc);
      return { created: true, record: cloneJson(record) };
    });
  }

  /**
   * Step 1 of live answer conditional update: lock `(decisionId, revision)` and
   * persist `applying` BEFORE sending the answer to the native bridge.
   */
  async beginLiveAnswer(params) {
    this.ensureActive();
    const taskId = typeof params?.taskId === 'string' ? params.taskId.trim() : '';
    const connectionId = typeof params?.connectionId === 'string' ? params.connectionId.trim() : '';
    const decisionId = typeof params?.decisionId === 'string' ? params.decisionId.trim() : '';
    const requestId = typeof params?.requestId === 'string' ? params.requestId.trim() : '';
    if (!taskId || !connectionId || (!decisionId && !requestId)) {
      throw new DecisionStoreError(DECISION_CODES.invalid, 'taskId, connectionId, and decisionId or requestId are required');
    }

    return await this.withTaskLock(taskId, async () => {
      const doc = await this.ensureDocLoadedLocked(taskId, connectionId);
      if (doc === null) {
        throw new DecisionStoreError(DECISION_CODES.notFound, 'no decision found for this task', { taskId });
      }
      const nextDoc = cloneJson(doc);
      const record = nextDoc.decisions.find((d) =>
        (decisionId ? d.decisionId === decisionId : false)
        || (requestId ? d.requestId === requestId : false));
      if (!record) {
        throw new DecisionStoreError(DECISION_CODES.notFound, 'no matching decision for this task', {
          taskId, decisionId: decisionId || null, requestId: requestId || null,
        });
      }
      if (decisionId && requestId && record.decisionId !== decisionId && record.requestId === requestId) {
        throw new DecisionStoreError(DECISION_CODES.conflict, 'decisionId does not match requestId', { taskId, decisionId, requestId });
      }

      const idempotencyKey = typeof params.idempotencyKey === 'string' && params.idempotencyKey.trim() !== ''
        ? params.idempotencyKey.trim()
        : null;
      const answersDigest = hashDigest(params.answers ?? null);

      // Idempotent retry of the exact same already-applied answer returns the original receipt.
      if (record.status === DECISION_STATUSES.applied && record.receipt) {
        const sameKey = idempotencyKey !== null && record.receipt.idempotencyKey === idempotencyKey;
        const samePayload = record.receipt.answersDigest === answersDigest;
        if (sameKey && samePayload) {
          return { idempotent: true, record: cloneJson(record) };
        }
        if (sameKey && !samePayload) {
          throw new DecisionStoreError(
            DECISION_CODES.conflict,
            'idempotencyKey was already used with a different answer payload',
            { taskId, decisionId: record.decisionId },
          );
        }
        throw new DecisionStoreError(
          DECISION_CODES.conflict,
          'this decision has already been answered',
          { taskId, decisionId: record.decisionId, status: record.status, revision: record.revision },
        );
      }

      if (record.status === DECISION_STATUSES.applying) {
        throw new DecisionStoreError(
          DECISION_CODES.conflict,
          'another answer for this decision is already being applied',
          { taskId, decisionId: record.decisionId, status: record.status, revision: record.revision },
        );
      }

      if (record.status === DECISION_STATUSES.unknown) {
        throw new DecisionStoreError(
          DECISION_CODES.stateUnknown,
          'previous answer delivery is in an unknown state; inspect task state instead of replaying',
          { taskId, decisionId: record.decisionId, revision: record.revision },
        );
      }

      if (record.status === DECISION_STATUSES.pendingOffline) {
        throw new DecisionStoreError(
          DECISION_CODES.offlineOnly,
          'this decision is offline and its live call is no longer active; resolve it with delegate_decision',
          { taskId, decisionId: record.decisionId, revision: record.revision },
        );
      }

      if (record.status !== DECISION_STATUSES.pendingLive) {
        throw new DecisionStoreError(
          DECISION_CODES.alreadySettled,
          `this decision is already settled (${record.status})`,
          { taskId, decisionId: record.decisionId, status: record.status, revision: record.revision },
        );
      }

      if (record.verificationRequired === true || record.answerable !== true) {
        throw new DecisionStoreError(
          DECISION_CODES.unanswerable,
          'this decision is incomplete or requires verification and cannot be answered directly',
          { taskId, decisionId: record.decisionId },
        );
      }

      if (params.expectedRevision !== undefined && params.expectedRevision !== null) {
        if (!Number.isInteger(params.expectedRevision) || params.expectedRevision !== record.revision) {
          throw new DecisionStoreError(
            DECISION_CODES.conflict,
            `decision revision mismatch (expected ${params.expectedRevision}, current ${record.revision})`,
            { taskId, decisionId: record.decisionId, expectedRevision: params.expectedRevision, currentRevision: record.revision },
          );
        }
      }

      const now = this.now();
      record.status = DECISION_STATUSES.applying;
      record.revision += 1;
      record.updatedAt = now;
      record.receipt = {
        idempotencyKey,
        answersDigest,
        answerSummary: boundedText(params.answerSummary, MAX_SUMMARY_CHARS),
        decidedBy: connectionId,
        attemptedAt: now,
        nativeEvidence: { applied: false },
        followUpTaskId: null,
      };
      nextDoc.updatedAt = now;
      await this.writeDocAtomic(taskId, nextDoc);
      this.docs.set(taskId, nextDoc);
      return { idempotent: false, record: cloneJson(record) };
    });
  }

  /**
   * Step 2 of live answer conditional update: commit `applied`, roll to `pending_offline`
   * if the live call vanished before delivery, or mark `unknown` on ambiguous failure.
   */
  async commitLiveAnswer(params) {
    this.ensureActive();
    const taskId = typeof params?.taskId === 'string' ? params.taskId.trim() : '';
    const decisionId = typeof params?.decisionId === 'string' ? params.decisionId.trim() : '';
    if (!taskId || !decisionId) {
      throw new DecisionStoreError(DECISION_CODES.invalid, 'taskId and decisionId are required');
    }

    return await this.withTaskLock(taskId, async () => {
      const doc = await this.ensureDocLoadedLocked(taskId, null);
      if (doc === null) {
        throw new DecisionStoreError(DECISION_CODES.notFound, 'no decision document for this task', { taskId });
      }
      const nextDoc = cloneJson(doc);
      const record = nextDoc.decisions.find((d) => d.decisionId === decisionId);
      if (!record) {
        throw new DecisionStoreError(DECISION_CODES.notFound, 'no matching decision', { taskId, decisionId });
      }
      const now = this.now();
      if (params.outcome === 'applied') {
        record.status = DECISION_STATUSES.applied;
        record.answerable = false;
        record.revision += 1;
        record.updatedAt = now;
        record.receipt = {
          ...(record.receipt ?? {}),
          nativeEvidence: {
            applied: true,
            appliedAt: now,
            callId: params.callId ?? record.callId ?? null,
            ...(params.nativeEvidence && isPlainObject(params.nativeEvidence) ? params.nativeEvidence : {}),
          },
        };
      } else if (params.outcome === 'reopen_pending_live') {
        // Validation refused BEFORE reaching the native bridge; restore pending_live cleanly.
        record.status = DECISION_STATUSES.pendingLive;
        record.answerable = true;
        record.revision += 1;
        record.updatedAt = now;
        record.receipt = null;
      } else if (params.outcome === 'offline') {
        record.status = DECISION_STATUSES.pendingOffline;
        record.answerable = false;
        record.revision += 1;
        record.updatedAt = now;
        record.offlineReason = boundedText(params.reason ?? 'live-call-expired', 120);
        record.receipt = null;
      } else {
        record.status = DECISION_STATUSES.unknown;
        record.answerable = false;
        record.revision += 1;
        record.updatedAt = now;
        record.unknownReason = boundedText(params.reason ?? 'apply-interrupted', 160);
      }
      nextDoc.updatedAt = now;
      await this.writeDocAtomic(taskId, nextDoc);
      this.docs.set(taskId, nextDoc);
      return cloneJson(record);
    });
  }

  /**
   * Transition a live pending decision to `pending_offline` (timeout, stop-round,
   * disconnect expiry) or `cancelled` (explicit cancellation/revocation).
   */
  async transitionLiveDecision(params) {
    this.ensureActive();
    const taskId = typeof params?.taskId === 'string' ? params.taskId.trim() : '';
    const decisionId = typeof params?.decisionId === 'string' ? params.decisionId.trim() : '';
    const requestId = typeof params?.requestId === 'string' ? params.requestId.trim() : '';
    if (!taskId || (!decisionId && !requestId)) return null;

    return await this.withTaskLock(taskId, async () => {
      const doc = await this.ensureDocLoadedLocked(taskId, null);
      if (doc === null) return null;
      const nextDoc = cloneJson(doc);
      const record = nextDoc.decisions.find((d) =>
        (decisionId ? d.decisionId === decisionId : false)
        || (requestId ? d.requestId === requestId : false));
      if (!record) return null;
      if (record.status !== DECISION_STATUSES.pendingLive) {
        return cloneJson(record);
      }
      const now = this.now();
      const target = params.targetStatus === DECISION_STATUSES.cancelled
        ? DECISION_STATUSES.cancelled
        : DECISION_STATUSES.pendingOffline;
      record.status = target;
      record.answerable = false;
      record.revision += 1;
      record.updatedAt = now;
      if (target === DECISION_STATUSES.pendingOffline) {
        record.offlineReason = boundedText(params.reason ?? 'live-timeout', 120);
      } else {
        record.resolution = {
          action: 'cancelled',
          reason: boundedText(params.reason ?? 'task-cancelled', 200),
          resolvedAt: now,
          resolvedBy: params.resolvedBy ?? 'system',
        };
      }
      nextDoc.updatedAt = now;
      await this.writeDocAtomic(taskId, nextDoc);
      this.docs.set(taskId, nextDoc);
      return cloneJson(record);
    });
  }

  /**
   * Resolve an offline (or unknown, or stopping-live) decision via `delegate_decision`.
   */
  async resolveDecision(params) {
    this.ensureActive();
    const taskId = typeof params?.taskId === 'string' ? params.taskId.trim() : '';
    const connectionId = typeof params?.connectionId === 'string' ? params.connectionId.trim() : '';
    const decisionId = typeof params?.decisionId === 'string' ? params.decisionId.trim() : '';
    const action = typeof params?.action === 'string' ? params.action.trim() : '';
    if (!taskId || !connectionId || !decisionId) {
      throw new DecisionStoreError(DECISION_CODES.invalid, 'taskId, connectionId, and decisionId are required');
    }
    if (!OFFLINE_RESOLVE_ACTIONS.includes(action)) {
      throw new DecisionStoreError(DECISION_CODES.invalid, `unsupported decision resolve action "${action}"`, { action });
    }
    const note = boundedText(params.note ?? params.reason, MAX_NOTE_CHARS);
    const nonBlockingReason = boundedText(params.nonBlockingReason ?? note, MAX_NOTE_CHARS);
    if (action === 'mark_non_blocking' && !nonBlockingReason) {
      throw new DecisionStoreError(
        DECISION_CODES.invalid,
        'mark_non_blocking requires a non-empty reason explaining why the item does not block',
        { field: 'note' },
      );
    }

    return await this.withTaskLock(taskId, async () => {
      const doc = await this.ensureDocLoadedLocked(taskId, connectionId);
      if (doc === null) {
        throw new DecisionStoreError(DECISION_CODES.notFound, 'no decision found for this task', { taskId });
      }
      const nextDoc = cloneJson(doc);
      const record = nextDoc.decisions.find((d) => d.decisionId === decisionId);
      if (!record) {
        throw new DecisionStoreError(DECISION_CODES.notFound, 'no matching decision found', { taskId, decisionId });
      }

      const idempotencyKey = typeof params.idempotencyKey === 'string' && params.idempotencyKey.trim() !== ''
        ? params.idempotencyKey.trim()
        : null;
      const followUpTaskId = typeof params.followUpTaskId === 'string' && params.followUpTaskId.trim() !== ''
        ? params.followUpTaskId.trim()
        : null;

      // Idempotent replay check for already resolved/cancelled decisions.
      if (record.status === DECISION_STATUSES.resolved || record.status === DECISION_STATUSES.cancelled) {
        if (action === 'link_followup' && followUpTaskId) {
          const now = this.now();
          record.revision += 1;
          record.updatedAt = now;
          record.receipt = { ...(record.receipt ?? {}), followUpTaskId };
          record.resolution = { ...(record.resolution ?? {}), followUpTaskId };
          nextDoc.updatedAt = now;
          await this.writeDocAtomic(taskId, nextDoc);
          this.docs.set(taskId, nextDoc);
          return { idempotent: false, record: cloneJson(record) };
        }
        if (idempotencyKey !== null && record.receipt?.idempotencyKey === idempotencyKey
          && record.resolution?.action === action) {
          return { idempotent: true, record: cloneJson(record) };
        }
        throw new DecisionStoreError(
          DECISION_CODES.alreadySettled,
          `decision ${decisionId} is already settled (${record.status})`,
          { taskId, decisionId, status: record.status, revision: record.revision },
        );
      }

      if (params.expectedRevision !== undefined && params.expectedRevision !== null) {
        if (!Number.isInteger(params.expectedRevision) || params.expectedRevision !== record.revision) {
          throw new DecisionStoreError(
            DECISION_CODES.conflict,
            `decision revision mismatch (expected ${params.expectedRevision}, current ${record.revision})`,
            { taskId, decisionId, expectedRevision: params.expectedRevision, currentRevision: record.revision },
          );
        }
      }

      if (record.status === DECISION_STATUSES.pendingLive
        && action !== 'stop_for_redispatch' && action !== 'terminate') {
        throw new DecisionStoreError(
          DECISION_CODES.liveOnly,
          'live pending decision must be answered via delegate_question_answer or stopped with stop_for_redispatch/terminate',
          { taskId, decisionId, status: record.status },
        );
      }

      if (record.status === DECISION_STATUSES.applying) {
        throw new DecisionStoreError(
          DECISION_CODES.conflict,
          'decision is currently being applied and cannot be resolved concurrently',
          { taskId, decisionId, status: record.status },
        );
      }

      const now = this.now();
      const targetStatus = action === 'terminate'
        ? DECISION_STATUSES.cancelled
        : (action === 'stop_for_redispatch' && params.keepOffline === true
          ? DECISION_STATUSES.pendingOffline
          : DECISION_STATUSES.resolved);

      record.status = targetStatus;
      record.answerable = false;
      if (action === 'stop_for_redispatch') record.requiresRedispatch = true;
      record.revision += 1;
      record.updatedAt = now;
      record.resolution = {
        action,
        note,
        ...(action === 'mark_non_blocking' ? { nonBlocking: true, nonBlockingReason } : {}),
        ...(followUpTaskId ? { followUpTaskId } : {}),
        resolvedAt: now,
        resolvedBy: connectionId,
      };
      record.receipt = {
        ...(record.receipt ?? {}),
        idempotencyKey,
        answerSummary: note ?? action,
        decidedBy: connectionId,
        followUpTaskId: followUpTaskId ?? record.receipt?.followUpTaskId ?? null,
      };

      nextDoc.updatedAt = now;
      await this.writeDocAtomic(taskId, nextDoc);
      this.docs.set(taskId, nextDoc);
      return { idempotent: false, record: cloneJson(record) };
    });
  }

  async markReturned(taskId, decisionId) {
    if (!taskId || !decisionId) return;
    const doc = this.docs.get(taskId);
    if (!doc) return;
    const existing = doc.decisions.find((d) => d.decisionId === decisionId);
    if (!existing || existing.firstReturnedAt !== null) return;
    await this.withTaskLock(taskId, async () => {
      const current = this.docs.get(taskId);
      if (!current) return;
      const nextDoc = cloneJson(current);
      const item = nextDoc.decisions.find((d) => d.decisionId === decisionId);
      if (!item || item.firstReturnedAt !== null) return;
      const now = this.now();
      item.firstReturnedAt = now;
      nextDoc.updatedAt = now;
      await this.writeDocAtomic(taskId, nextDoc);
      this.docs.set(taskId, nextDoc);
    }).catch(() => {});
  }

  /**
   * Synchronous read of blocking status for acceptance, managed-run progression,
   * and isolated promotion gates.
   */
  blockingStatusForTask(taskId) {
    const fileKey = safeTaskFileName(taskId).slice(0, -'.json'.length);
    const bad = this.corrupted.get(taskId) ?? this.corrupted.get(fileKey) ?? null;
    if (bad !== null) {
      return {
        blocked: true,
        corrupted: true,
        reasons: [`decision record corrupted (${bad.code})`],
        openDecisions: [],
        unknownDecisions: [],
      };
    }
    const doc = this.docs.get(taskId);
    if (!doc) {
      return { blocked: false, corrupted: false, reasons: [], openDecisions: [], unknownDecisions: [] };
    }
    const openDecisions = [];
    const unknownDecisions = [];
    for (const d of doc.decisions) {
      if (d.status === DECISION_STATUSES.unknown) {
        unknownDecisions.push(summaryViewOf(d));
        openDecisions.push(summaryViewOf(d));
      } else if (OPEN_DECISION_STATUSES.has(d.status)) {
        openDecisions.push(summaryViewOf(d));
      }
    }
    const reasons = [];
    if (unknownDecisions.length > 0) {
      reasons.push(`${unknownDecisions.length} decision(s) in unknown delivery state`);
    }
    if (openDecisions.length > unknownDecisions.length) {
      reasons.push(`${openDecisions.length - unknownDecisions.length} open host decision(s) pending`);
    }
    return {
      blocked: openDecisions.length > 0,
      corrupted: false,
      reasons,
      openDecisions,
      unknownDecisions,
    };
  }

  listForConnection(connectionId, options = {}) {
    if (typeof connectionId !== 'string' || connectionId.trim() === '') return [];
    const includeClosed = options.includeClosed === true;
    const taskFilter = typeof options.taskId === 'string' && options.taskId.trim() !== ''
      ? options.taskId.trim() : null;
    const results = [];
    for (const doc of this.docs.values()) {
      if (doc.connectionId !== connectionId) continue;
      if (taskFilter !== null && doc.taskId !== taskFilter) continue;
      for (const d of doc.decisions) {
        if (!includeClosed && !OPEN_DECISION_STATUSES.has(d.status)) continue;
        results.push(summaryViewOf(d));
      }
    }
    results.sort((a, b) => b.updatedAt - a.updatedAt);
    return results;
  }

  countOpenForConnection(connectionId) {
    return this.listForConnection(connectionId, { includeClosed: false }).length;
  }

  getForTask(connectionId, taskId, options = {}) {
    if (typeof connectionId !== 'string' || connectionId.trim() === '') return null;
    if (typeof taskId !== 'string' || taskId.trim() === '') return null;
    this.assertTaskNotCorrupted(taskId);
    const doc = this.docs.get(taskId);
    if (!doc || doc.connectionId !== connectionId) return null;
    const decisionId = typeof options.decisionId === 'string' && options.decisionId.trim() !== ''
      ? options.decisionId.trim() : null;
    if (decisionId !== null) {
      const found = doc.decisions.find((d) => d.decisionId === decisionId);
      return found ? cloneJson(found) : null;
    }
    return {
      taskId: doc.taskId,
      repoId: doc.repoId ?? null,
      updatedAt: doc.updatedAt,
      decisions: doc.decisions.map((d) => cloneJson(d)),
    };
  }

  /**
   * Read-only summary of decisions for a task (used in `engine.view(task)` and
   * `delegate_result`). Does not expose foreign tasks.
   */
  taskDecisionSummary(taskId) {
    const status = this.blockingStatusForTask(taskId);
    const doc = this.docs.get(taskId);
    const all = doc ? doc.decisions.map((d) => summaryViewOf(d)) : [];
    const latestOpen = status.openDecisions[0] ?? null;
    return {
      blocked: status.blocked,
      corrupted: status.corrupted,
      openCount: status.openDecisions.length,
      unknownCount: status.unknownDecisions.length,
      totalCount: all.length,
      ...(latestOpen ? { active: latestOpen } : {}),
      items: all.slice(-8),
    };
  }

  /**
   * Count open decisions belonging to a repository id (used to warn before
   * project cleanup without losing unresolved items).
   */
  countOpenForRepo(repoId) {
    if (typeof repoId !== 'string' || repoId.trim() === '') return 0;
    let count = 0;
    for (const doc of this.docs.values()) {
      if (doc.repoId !== repoId) continue;
      for (const d of doc.decisions) {
        if (OPEN_DECISION_STATUSES.has(d.status)) count += 1;
      }
    }
    return count;
  }

  /**
   * Prune closed-only decision files older than `retainMs`, NEVER touching any
   * task that still has an open or corrupted decision.
   */
  async pruneClosedOlderThan(retainMs) {
    this.ensureActive();
    if (!Number.isFinite(retainMs) || retainMs < 0) return { removed: 0 };
    const cutoff = this.now() - retainMs;
    let removed = 0;
    for (const [taskId, doc] of [...this.docs.entries()]) {
      if (doc.decisions.some((d) => OPEN_DECISION_STATUSES.has(d.status))) continue;
      if (doc.updatedAt > cutoff) continue;
      await this.withTaskLock(taskId, async () => {
        const current = this.docs.get(taskId);
        if (!current) return;
        if (current.decisions.some((d) => OPEN_DECISION_STATUSES.has(d.status))) return;
        await this.fs.unlink(this.filePathForTask(taskId)).catch(() => {});
        this.docs.delete(taskId);
        removed += 1;
      });
    }
    return { removed };
  }
}
