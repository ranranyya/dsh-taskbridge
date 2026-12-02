import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const REQUEST_RETENTION_MS = 7 * 24 * 60 * 60_000;
const MAX_RECORDS = 10_000;

export function validExecutionId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
}

export function executionIdentity(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Durable execution facts independent of the display-history retention limits. */
export class ExecutionControl {
  constructor(dataDir) {
    this.dir = dataDir;
    this.path = join(dataDir, 'execution-control.json');
    this.tail = Promise.resolve();
    this.state = null;
  }

  async load() {
    if (this.state !== null) return this.state;
    let state;
    try {
      state = JSON.parse(await readFile(this.path, 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      state = { version: 1, requests: {}, pauses: {}, routes: {}, runs: {} };
    }
    if (state?.version === 1) state.runs ??= {};
    if (state?.version !== 1 || !['requests', 'pauses', 'routes', 'runs'].every((key) =>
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
      const result = change(state);
      if (['requests', 'pauses', 'routes'].some((key) => Object.keys(state[key]).length > MAX_RECORDS)
        || Object.keys(state.runs).length > 128 || Buffer.byteLength(JSON.stringify(state.runs)) > 8 * 1024 * 1024) {
        throw new Error('TaskBridge execution control record limit reached');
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
