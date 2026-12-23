// Read-only legacy planning-node reader (`plan.json`).
//
// S1 retired active planning writes (create/update/review/delete). Legacy `plan.json`
// files from earlier releases stay strictly readable on demand so task details,
// historical summaries, and cleanup safety checks preserve prior references without
// ever mutating or creating `plan.json`.

import * as nodeFs from 'node:fs/promises';
import { join } from 'node:path';

export const PLAN_SCHEMA_VERSION = 1;
export const PLAN_FILE = 'plan.json';
const MAX_LEGACY_PLAN_BYTES = 4 * 1024 * 1024;

export const PLAN_CODES = Object.freeze({
  retired: 'PLAN_MANAGEMENT_RETIRED',
  unreadable: 'PLAN_UNREADABLE',
  fileTooLarge: 'PLAN_FILE_TOO_LARGE',
  malformed: 'PLAN_MALFORMED',
  schemaUnsupported: 'PLAN_SCHEMA_UNSUPPORTED',
});

export class PlanError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PlanError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Read legacy planning nodes from `<dataDir>/plan.json` strictly read-only.
 * Missing file returns `{ exists: false, nodes: [] }`; corrupted or oversized
 * files throw `PlanError` instead of pretending history is empty.
 * @param {string} dataDir
 * @param {{ connectionId?: string | null, fs?: typeof nodeFs }} [options]
 * @returns {Promise<{ exists: boolean, nodes: object[] }>}
 */
export async function readLegacyPlans(dataDir, options = {}) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') {
    return { exists: false, nodes: [] };
  }
  const fs = options.fs ?? nodeFs;
  const filePath = join(dataDir, PLAN_FILE);
  let raw;
  try {
    const info = await fs.stat(filePath);
    if (typeof info?.isFile === 'function' && !info.isFile()) {
      throw new PlanError(PLAN_CODES.unreadable, 'the legacy plan path is not a regular file');
    }
    if (Number.isFinite(info?.size) && info.size > MAX_LEGACY_PLAN_BYTES) {
      throw new PlanError(PLAN_CODES.fileTooLarge, 'the legacy plan document exceeds the readable bound', {
        bytes: info.size,
        limit: MAX_LEGACY_PLAN_BYTES,
      });
    }
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error instanceof PlanError) throw error;
    if (error?.code === 'ENOENT') return { exists: false, nodes: [] };
    throw new PlanError(PLAN_CODES.unreadable, 'the legacy plan document could not be read', {
      cause: typeof error?.code === 'string' ? error.code : 'unknown',
    });
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_LEGACY_PLAN_BYTES) {
    throw new PlanError(PLAN_CODES.fileTooLarge, 'the legacy plan document exceeds the readable bound', {
      limit: MAX_LEGACY_PLAN_BYTES,
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PlanError(PLAN_CODES.malformed, 'the legacy plan document is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PlanError(PLAN_CODES.malformed, 'the legacy plan document is not a JSON object');
  }
  if (parsed.schemaVersion !== PLAN_SCHEMA_VERSION) {
    throw new PlanError(PLAN_CODES.schemaUnsupported, 'the legacy plan document uses an unsupported schemaVersion', {
      schemaVersion: Number.isSafeInteger(parsed.schemaVersion) ? parsed.schemaVersion : 'unknown',
    });
  }
  if (!Array.isArray(parsed.nodes)) {
    throw new PlanError(PLAN_CODES.malformed, 'the legacy plan document has no nodes array');
  }
  const filterConn = typeof options.connectionId === 'string' && options.connectionId !== ''
    ? options.connectionId
    : null;
  const seenNodeIds = new Set();
  const validated = [];
  for (let i = 0; i < parsed.nodes.length; i += 1) {
    const node = parsed.nodes[i];
    if (!node || typeof node !== 'object' || Array.isArray(node)
      || typeof node.nodeId !== 'string' || node.nodeId.trim() === '') {
      throw new PlanError(PLAN_CODES.malformed, 'the legacy plan document contains a malformed node entry', { index: i });
    }
    const cleanId = node.nodeId.trim();
    if (seenNodeIds.has(cleanId)) {
      throw new PlanError(PLAN_CODES.malformed, 'the legacy plan document contains duplicate nodeId entries', { nodeId: cleanId });
    }
    seenNodeIds.add(cleanId);
    if (node.parentNodeId !== undefined && node.parentNodeId !== null
      && (typeof node.parentNodeId !== 'string' || node.parentNodeId.trim() === '')) {
      throw new PlanError(PLAN_CODES.malformed, 'the legacy plan document contains an invalid parentNodeId', { nodeId: cleanId });
    }
    if (filterConn === null || node.connectionId === filterConn) {
      validated.push(structuredClone(node));
    }
  }
  return { exists: true, nodes: validated };
}

/**
 * Minimal read-only handle over legacy `plan.json` for on-demand historical inspection.
 * Never opens `plan.json` until explicitly queried and exposes no write methods.
 */
export class LegacyPlanReader {
  constructor(dataDir, options = {}) {
    this.dir = dataDir;
    this.path = join(dataDir, PLAN_FILE);
    this.fs = options.fs ?? nodeFs;
  }

  async load(options = {}) {
    const { nodes } = await readLegacyPlans(this.dir, { ...options, fs: this.fs });
    return nodes;
  }
}
