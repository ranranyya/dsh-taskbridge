import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const REQUEST_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const DEFAULT_RUN_RETENTION_MS = REQUEST_RETENTION_MS;
export const MAX_RUN_RECORDS = 128;
export const MAX_RUNS_BYTES = 8 * 1024 * 1024;
const MAX_RECORDS = 10_000;
const MAX_RETIRED_RUN_GUARDS = 512;
const MAX_ARCHIVED_RECEIPTS = 16;

export function validExecutionId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
}

export function executionIdentity(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// Internal only. JSON requests cannot name this key. Preserve historical
// Codex lease names while separating identical run IDs on other hosts.
export const VERIFIED_OWNER = Symbol('verified host owner');
export function managedLeaseOwner(owner, runId) {
  if (!runId || !owner || owner === 'local-mcp') return runId;
  return 'host-' + executionIdentity(owner, runId);
}

export function isLegacyNeedsHostRun(run) {
  return Boolean(
    run && typeof run === 'object'
    && run.status === 'blocked'
    && run.block?.code === 'JOB_RUN_PREREVIEW_NEEDS_HOST'
    && run.taskId
    && run.candidate
    && Number.isInteger(run.index)
    && Array.isArray(run.stages)
    && run.index < run.stages.length - 1,
  );
}

export function migrateLegacyNeedsHostRun(run, now = Date.now()) {
  if (!isLegacyNeedsHostRun(run)) return false;
  run.status = 'needs-host-prereview';
  run.block = null;
  run.review = {
    eventId: randomUUID(),
    key: randomUUID(),
    kind: 'host-pre',
    stageKind: 'pre',
    reason: 'legacy-needs-host',
    createdAt: now,
  };
  run.version = (run.version ?? 1) + 1;
  run.updatedAt = now;
  delete run.endedAt;
  return true;
}

export function isArchivedManagedRun(run) {
  if (!run || typeof run !== 'object') return false;
  if (isLegacyNeedsHostRun(run)) return false;
  if (run.status === 'blocked') return true;
  if (run.status === 'ready' && typeof run.finalReviewRecordedAt === 'number') return true;
  return false;
}

export function retiredGuardFromRun(run, now = Date.now()) {
  if (!run || typeof run !== 'object') return null;
  const taskIds = new Set();
  if (typeof run.taskId === 'string' && run.taskId) taskIds.add(run.taskId);
  if (Array.isArray(run.completed)) {
    for (const entry of run.completed) {
      if (typeof entry?.taskId === 'string' && entry.taskId) taskIds.add(entry.taskId);
    }
  }
  if (Array.isArray(run.previousTasks)) {
    for (const id of run.previousTasks) {
      if (typeof id === 'string' && id) taskIds.add(id);
    }
  }
  const planNodeIds = new Set();
  if (Array.isArray(run.stages)) {
    for (const stage of run.stages) {
      if (typeof stage?.nodeId === 'string' && stage.nodeId) planNodeIds.add(stage.nodeId);
    }
  }
  if (taskIds.size === 0 && planNodeIds.size === 0) return null;
  return {
    owner: run.owner ?? 'local-mcp',
    runId: run.runId,
    taskIds: [...taskIds].slice(-32),
    planNodeIds: [...planNodeIds].slice(0, 12),
    prunedAt: now,
  };
}

export function compactManagedRun(run) {
  if (!run || typeof run !== 'object' || run.compacted === true) return run;
  const stages = Array.isArray(run.stages)
    ? run.stages.map((stage) => ({
      nodeId: stage.nodeId,
      title: stage.title,
      prereview: stage.prereview === true,
      ...(Array.isArray(stage.checks) ? { checks: stage.checks } : {}),
    }))
    : [];
  const finalFlashReview = run.finalFlashReview && typeof run.finalFlashReview === 'object'
    ? {
      candidate: run.finalFlashReview.candidate ?? null,
      taskId: run.finalFlashReview.taskId ?? null,
      verdict: run.finalFlashReview.verdict ?? null,
      invoked: run.finalFlashReview.invoked === true,
      skipReason: run.finalFlashReview.skipReason ?? null,
      findingsCount: Array.isArray(run.finalFlashReview.findings)
        ? run.finalFlashReview.findings.length
        : (run.finalFlashReview.findingsCount ?? 0),
      recordedAt: run.finalFlashReview.recordedAt ?? null,
    }
    : undefined;
  const finalPrereview = run.finalPrereview && typeof run.finalPrereview === 'object'
    ? {
      mode: run.finalPrereview.mode ?? 'off',
      candidate: run.finalPrereview.candidate ?? null,
      taskId: run.finalPrereview.taskId ?? null,
      ...(run.finalPrereview.verdict !== undefined ? { verdict: run.finalPrereview.verdict } : {}),
      invoked: run.finalPrereview.invoked === true,
      ...(run.finalPrereview.skipReason !== undefined ? { skipReason: run.finalPrereview.skipReason } : {}),
      findingsCount: Array.isArray(run.finalPrereview.findings)
        ? run.finalPrereview.findings.length
        : (run.finalPrereview.findingsCount ?? 0),
      ...(run.finalPrereview.recordedAt !== undefined ? { recordedAt: run.finalPrereview.recordedAt } : {}),
    }
    : undefined;
  const reviewReceipts = Array.isArray(run.reviewReceipts) && run.reviewReceipts.length > 0
    ? run.reviewReceipts.filter((item) => typeof item === 'string').slice(-MAX_ARCHIVED_RECEIPTS)
    : undefined;
  return {
    owner: run.owner,
    runId: run.runId,
    planId: run.planId,
    identity: run.identity,
    workspace: run.workspace,
    stages,
    flash: run.flash === true,
    ...(run.policyVersion !== undefined ? { policyVersion: run.policyVersion } : {}),
    ...(run.reviewPolicy !== undefined ? { reviewPolicy: run.reviewPolicy } : {}),
    status: run.status,
    index: run.index,
    taskId: run.taskId ?? null,
    candidate: run.candidate ?? null,
    attempt: run.attempt ?? 0,
    version: run.version ?? 1,
    completed: Array.isArray(run.completed) ? run.completed : [],
    ...(Array.isArray(run.previousTasks) && run.previousTasks.length > 0 ? { previousTasks: run.previousTasks } : {}),
    ...(reviewReceipts && reviewReceipts.length > 0 ? { reviewReceipts } : {}),
    ...(run.block ? { block: run.block } : {}),
    ...(finalFlashReview ? { finalFlashReview } : {}),
    ...(finalPrereview ? { finalPrereview } : {}),
    ...(typeof run.endedAt === 'number' ? { endedAt: run.endedAt } : {}),
    ...(typeof run.updatedAt === 'number' ? { updatedAt: run.updatedAt } : {}),
    ...(typeof run.finalReviewRecordedAt === 'number' ? { finalReviewRecordedAt: run.finalReviewRecordedAt } : {}),
    ...(run.finalReviewTaskId ? { finalReviewTaskId: run.finalReviewTaskId, finalReviewCandidate: run.finalReviewCandidate } : {}),
    ...(run.placement?.boundaryViolations?.length ? { boundaryViolations: run.placement.boundaryViolations } : {}),
    ...(typeof run.finalReviewDecision === 'string' ? { finalReviewDecision: run.finalReviewDecision } : {}),
    compacted: true,
  };
}

function runArchivedAt(run) {
  if (typeof run?.finalReviewRecordedAt === 'number' && Number.isFinite(run.finalReviewRecordedAt) && run.finalReviewRecordedAt > 0) {
    return run.finalReviewRecordedAt;
  }
  if (typeof run?.endedAt === 'number' && Number.isFinite(run.endedAt) && run.endedAt > 0) {
    return run.endedAt;
  }
  if (typeof run?.updatedAt === 'number' && Number.isFinite(run.updatedAt) && run.updatedAt > 0) {
    return run.updatedAt;
  }
  if (typeof run?.createdAt === 'number' && Number.isFinite(run.createdAt) && run.createdAt > 0) {
    return run.createdAt;
  }
  return 0;
}

/** Durable execution facts independent of the display-history retention limits. */
export class ExecutionControl {
  constructor(dataDir, options = {}) {
    this.dir = dataDir;
    this.path = join(dataDir, 'execution-control.json');
    this.tail = Promise.resolve();
    this.state = null;
    this.runRetentionMs = Number.isFinite(options.runRetentionMs) && options.runRetentionMs >= 0
      ? options.runRetentionMs
      : DEFAULT_RUN_RETENTION_MS;
    this.maxRuns = Number.isInteger(options.maxRuns) && options.maxRuns > 0
      ? options.maxRuns
      : MAX_RUN_RECORDS;
    this.maxRunsBytes = Number.isInteger(options.maxRunsBytes) && options.maxRunsBytes > 0
      ? options.maxRunsBytes
      : MAX_RUNS_BYTES;
  }

  async load() {
    if (this.state !== null) return this.state;
    let state;
    try {
      state = JSON.parse(await readFile(this.path, 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      state = { version: 1, requests: {}, pauses: {}, routes: {}, runs: {}, retiredRunGuards: {} };
    }
    if (state?.version === 1) {
      state.runs ??= {};
      state.retiredRunGuards ??= {};
    }
    if (state?.version !== 1 || !['requests', 'pauses', 'routes', 'runs', 'retiredRunGuards'].every((key) =>
      state[key] !== null && typeof state[key] === 'object' && !Array.isArray(state[key]))) {
      throw new Error('invalid TaskBridge execution control state');
    }
    this.state = state;
    return state;
  }

  read(select) {
    return this.tail.then(async () => select(await this.load()));
  }

  pausedAt(key) {
    const pause = this.state?.pauses[key];
    return typeof pause === 'number' ? pause : pause?.resumedAt === undefined ? pause?.at : undefined;
  }

  maintainRuns(state, now) {
    const runs = state.runs;
    state.retiredRunGuards ??= {};
    // 0. Migrate legacy JOB_RUN_PREREVIEW_NEEDS_HOST blocked runs BEFORE compaction or pruning
    //    so their findings, subsequent stage prompts, and candidate bindings are preserved.
    for (const run of Object.values(runs)) {
      if (isLegacyNeedsHostRun(run)) {
        migrateLegacyNeedsHostRun(run, now);
      }
    }
    // 1. Compact archived runs (finished blocked runs, or ready runs whose final host review is persisted)
    //    to shed large prompts/findings while keeping idempotency receipts, ownership, task/candidate and guards.
    //    Legacy archived records lacking timestamps receive an explicit retention start timestamp.
    for (const [key, run] of Object.entries(runs)) {
      if (!isArchivedManagedRun(run)) continue;
      if (runArchivedAt(run) === 0) {
        run.endedAt = now;
        run.updatedAt = now;
      }
      if (run.compacted !== true) {
        runs[key] = compactManagedRun(run);
      }
    }
    // 2. Prune archived runs past the configured retention window, preserving a minimal
    //    retired guardrail so historical managed tasks without `managedRun: true` stay protected.
    //    Active runs (running/paused/needs-*) and pending-final-review runs (ready without finalReviewRecordedAt)
    //    are never pruned here.
    for (const [key, run] of Object.entries(runs)) {
      if (!isArchivedManagedRun(run)) continue;
      const archivedAt = runArchivedAt(run);
      if (archivedAt > 0 && archivedAt + this.runRetentionMs <= now) {
        const guard = retiredGuardFromRun(run, now);
        if (guard) state.retiredRunGuards[key] = guard;
        delete runs[key];
      }
    }
    // Keep retiredRunGuards bounded by oldest prunedAt.
    const guardEntries = Object.entries(state.retiredRunGuards);
    if (guardEntries.length > MAX_RETIRED_RUN_GUARDS) {
      guardEntries.sort((a, b) => (a[1]?.prunedAt ?? 0) - (b[1]?.prunedAt ?? 0));
      const excess = guardEntries.length - MAX_RETIRED_RUN_GUARDS;
      for (let i = 0; i < excess; i += 1) {
        delete state.retiredRunGuards[guardEntries[i][0]];
      }
    }
  }

  update(change, now = Date.now(), options = {}) {
    const lifecycle = options?.lifecycle === true;
    const write = this.tail.then(async () => {
      const state = structuredClone(await this.load());
      for (const [key, entry] of Object.entries(state.requests)) {
        if (entry.at + REQUEST_RETENTION_MS <= now) delete state.requests[key];
      }
      for (const [key, pause] of Object.entries(state.pauses)) {
        if (pause?.resumedAt + REQUEST_RETENTION_MS <= now) delete state.pauses[key];
      }
      for (const [key, failure] of Object.entries(state.routes)) {
        if (failure.retryAllowedAt + REQUEST_RETENTION_MS <= now) delete state.routes[key];
      }
      this.maintainRuns(state, now);
      const prevRunKeys = new Set(Object.keys(state.runs));
      const prevRunsBytes = Buffer.byteLength(JSON.stringify(state.runs));
      const result = change(state);
      this.maintainRuns(state, now);
      if (['requests', 'pauses', 'routes'].some((key) => Object.keys(state[key]).length > MAX_RECORDS)) {
        const err = new Error('TaskBridge execution control record limit reached');
        err.code = 'JOB_EXECUTION_CONTROL_LIMIT_REACHED';
        throw err;
      }
      const nextRunKeys = Object.keys(state.runs);
      const nextRunsBytes = Buffer.byteLength(JSON.stringify(state.runs));
      const addedRun = nextRunKeys.some((key) => !prevRunKeys.has(key));
      const grewRunsBytes = nextRunsBytes > prevRunsBytes;
      // Reserve bounded headroom for essential lifecycle transitions (pause, resume, review,
      // recovery, final-review bookkeeping) on existing runs while keeping new run admission
      // strictly bounded by maxRuns and maxRunsBytes.
      const lifecycleHeadroomBytes = Math.max(16 * 1024, Math.floor(this.maxRunsBytes * 0.15));
      const effectiveMaxBytes = lifecycle && !addedRun
        ? this.maxRunsBytes + lifecycleHeadroomBytes
        : this.maxRunsBytes;
      if ((nextRunKeys.length > this.maxRuns && addedRun)
        || (nextRunsBytes > effectiveMaxBytes && (addedRun || grewRunsBytes))) {
        const err = new Error('TaskBridge managed run capacity limit reached');
        err.code = 'JOB_RUN_CAPACITY_REACHED';
        err.details = {
          runCount: nextRunKeys.length,
          maxRuns: this.maxRuns,
          runBytes: nextRunsBytes,
          maxRunsBytes: this.maxRunsBytes,
        };
        throw err;
      }
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        await writeFile(temp, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: 'wx', flush: true });
        await rename(temp, this.path);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        throw error;
      }
      this.state = state;
      return result;
    });
    this.tail = write.catch(() => {});
    return write;
  }
}
