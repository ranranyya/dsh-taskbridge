import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from '../config/store.js';
import { join } from 'node:path';

export const REQUEST_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const DEFAULT_RUN_RETENTION_MS = REQUEST_RETENTION_MS;
const MAX_RECORDS = 10_000;
const MAX_RETIRED_RUN_GUARDS = 512;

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

function runArchivedAt(run) {
  for (const field of ['finalReviewRecordedAt', 'endedAt', 'updatedAt', 'createdAt']) {
    const v = run?.[field];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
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
    this.nextArchivedRunExpiryAt = 0;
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
    this.nextArchivedRunExpiryAt = this.computeNextRunExpiry(state);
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

  computeNextRunExpiry(state) {
    let earliest = Infinity;
    for (const run of Object.values(state.runs ?? {})) {
      if (!isArchivedManagedRun(run)) continue;
      const archivedAt = runArchivedAt(run);
      const expiresAt = archivedAt > 0 ? archivedAt + this.runRetentionMs : 0;
      if (expiresAt < earliest) earliest = expiresAt;
    }
    return earliest;
  }

  pruneExpiredArchivedRuns(state, now) {
    if (now < this.nextArchivedRunExpiryAt) return;
    const runs = state.runs;
    state.retiredRunGuards ??= {};
    for (const [key, run] of Object.entries(runs)) {
      if (!isArchivedManagedRun(run)) continue;
      const archivedAt = runArchivedAt(run);
      if (archivedAt > 0 && archivedAt + this.runRetentionMs <= now) {
        const guard = retiredGuardFromRun(run, now);
        if (guard) state.retiredRunGuards[key] = guard;
        delete runs[key];
      }
    }
    const guardEntries = Object.entries(state.retiredRunGuards);
    if (guardEntries.length > MAX_RETIRED_RUN_GUARDS) {
      guardEntries.sort((a, b) => (a[1]?.prunedAt ?? 0) - (b[1]?.prunedAt ?? 0));
      const excess = guardEntries.length - MAX_RETIRED_RUN_GUARDS;
      for (let i = 0; i < excess; i += 1) {
        delete state.retiredRunGuards[guardEntries[i][0]];
      }
    }
    this.nextArchivedRunExpiryAt = this.computeNextRunExpiry(state);
  }

  update(change, now = Date.now()) {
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
      this.pruneExpiredArchivedRuns(state, now);
      const result = change(state);
      if (['requests', 'pauses', 'routes'].some((key) => Object.keys(state[key]).length > MAX_RECORDS)) {
        const err = new Error('TaskBridge execution control record limit reached');
        err.code = 'JOB_EXECUTION_CONTROL_LIMIT_REACHED';
        throw err;
      }
      await writeFileAtomic(this.path, JSON.stringify(state) + '\n', { durable: true });
      this.state = state;
      return result;
    });
    this.tail = write.catch(() => {});
    return write;
  }
}
