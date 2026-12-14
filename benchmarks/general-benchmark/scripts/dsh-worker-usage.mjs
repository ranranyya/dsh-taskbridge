import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { zstdDecompressSync } from 'node:zlib';

const LOG_FILE = 'session.v4.jsonl.zstd';
const SESSION_ID = /^(?:session-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;

function* readRows(bytes) {
  let offset = 0;
  let remainder = '';
  const decoder = new StringDecoder('utf8');
  // Node's one-shot decoder stops after the first frame. Walk the frame headers
  // and blocks so embedded magic bytes in a block cannot be mistaken for a frame.
  while (offset < bytes.length) {
    const start = offset;
    if (bytes.readUInt32LE(offset) !== 0xfd2fb528) throw new Error('Invalid Zstandard frame');
    const descriptor = bytes[offset + 4];
    const singleSegment = (descriptor & 0x20) !== 0;
    offset += 5 + (singleSegment ? 0 : 1)
      + [0, 1, 2, 4][descriptor & 3]
      + [singleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6];
    let block;
    do {
      block = bytes.readUIntLE(offset, 3);
      const type = (block >> 1) & 3;
      if (type === 3) throw new Error('Invalid Zstandard block');
      offset += 3 + (type === 1 ? 1 : block >> 3);
    } while (!(block & 1));
    if (descriptor & 4) offset += 4;
    if (offset > bytes.length) throw new Error('Truncated Zstandard frame');
    const lines = (remainder + decoder.write(zstdDecompressSync(bytes.subarray(start, offset)))).split('\n');
    remainder = lines.pop();
    for (const line of lines) if (line.trim()) yield JSON.parse(line);
  }
  remainder += decoder.end();
  if (remainder.trim()) yield JSON.parse(remainder);
}

function workspaceKey(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  const key = normalize(path).replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

function usageBucket() {
  return { uncachedInput: 0, cacheRead: 0, output: 0, peakContext: 0, turns: new Set() };
}

function tokenTotals(bucket) {
  const { uncachedInput, cacheRead, output, peakContext } = bucket;
  return {
    uncachedInput, cacheRead, output, peakContext: peakContext || null,
    total: uncachedInput + cacheRead + output, nonCacheTotal: uncachedInput + output,
  };
}

function summarizeSession(session) {
  const byModel = new Map();
  const totals = usageBucket();
  const seen = new Set();
  let endAt = session.header.createdAt;
  for (const row of session.rows) {
    if (Number.isFinite(row.time)) endAt = Math.max(endAt, row.time);
    if (row.type !== 'assistant/message' || row.data?.message?.source?.kind !== 'model') continue;
    const { usage, message, turn } = row.data;
    if (seen.has(message.id)) continue;
    const { inputTokens, cacheReadTokens = 0, outputTokens, totalTokens } = usage ?? {};
    if (!message.id || !message.source.model || ![inputTokens, cacheReadTokens, outputTokens].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) || totalTokens !== inputTokens + cacheReadTokens + outputTokens) {
      throw new Error('Incomplete native Worker usage');
    }
    seen.add(message.id);
    const model = message.source.model.replace(/^cn:/u, '');
    if (!byModel.has(model)) byModel.set(model, usageBucket());
    for (const bucket of [totals, byModel.get(model)]) {
      bucket.uncachedInput += inputTokens;
      bucket.cacheRead += cacheReadTokens;
      bucket.output += outputTokens;
      bucket.peakContext = Math.max(bucket.peakContext, inputTokens + cacheReadTokens);
      bucket.turns.add(turn);
    }
  }
  if (!seen.size) throw new Error('Missing native Worker usage');
  return {
    source: 'dsh-native-session-v4',
    startAt: session.header.createdAt,
    endAt,
    turns: totals.turns.size,
    tokens: tokenTotals(totals),
    models: [...byModel.keys()],
    modelBreakdown: [...byModel].map(([model, bucket]) => ({
      model, turns: bucket.turns.size, tokens: tokenTotals(bucket),
    })),
  };
}

export function collectDshWorkerUsage(trace, sessionRoot = join(
  process.env.DSH_HOME?.trim() ? resolve(process.env.DSH_HOME.trim()) : join(homedir(), '.dsh'),
  'sessions',
)) {
  const coverage = {
    complete: false,
    status: 'unknown',
    reason: null,
    source: 'dsh-native-session-v4',
    rootSessionIds: [], countedSessionIds: [], missingSessionIds: [], missingTaskIds: [],
  };
  const subagents = [];
  if (trace?.mode !== 'plugin' || !Array.isArray(trace.tasks)) {
    coverage.reason = 'trace-unavailable';
    return { coverage, subagents };
  }
  const roots = new Map();
  const acceptedTasks = new Set(trace.accepted ?? []);
  for (const task of trace.tasks) {
    if (!SESSION_ID.test(task.workerSessionId ?? '')) {
      if (task.usage || acceptedTasks.has(task.taskId)) coverage.missingTaskIds.push(task.taskId);
      continue;
    }
    const workspace = task.executionWorkspacePath ?? task.sourcePath;
    if (!roots.has(task.workerSessionId)) roots.set(task.workerSessionId, new Set());
    const expected = roots.get(task.workerSessionId);
    const key = workspaceKey(workspace);
    if (key && workspaceKey(task.sourcePath) === workspaceKey(trace.source)) expected.add(key);
  }
  coverage.rootSessionIds = [...roots.keys()];
  const projects = roots.size && existsSync(sessionRoot)
    ? readdirSync(sessionRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    : [];
  const selectedProjects = projects.filter((project) => coverage.rootSessionIds.some((id) =>
    existsSync(join(sessionRoot, project.name, id, LOG_FILE))));
  const logs = new Map();
  for (const project of selectedProjects) {
    const directory = join(sessionRoot, project.name);
    for (const child of readdirSync(directory, { withFileTypes: true })) {
      if (!child.isDirectory() || !SESSION_ID.test(child.name)) continue;
      const log = join(directory, child.name, LOG_FILE);
      if (!existsSync(log)) continue;
      try {
        const rows = readRows(readFileSync(log));
        const header = rows.next().value;
        if (header?.type !== 'session' || header.id !== child.name) throw new Error('Invalid Worker session header');
        logs.set(header.id, { header, rows });
      } catch {
        coverage.missingSessionIds.push(child.name);
      }
    }
  }
  const queue = coverage.rootSessionIds.map((id) => [id, roots.get(id)]);
  const visited = new Set();
  for (const [id, expectedWorkspaces] of queue) {
    if (visited.has(id)) continue;
    visited.add(id);
    const session = logs.get(id);
    if (!session || !expectedWorkspaces.has(workspaceKey(session.header.cwd))) {
      coverage.missingSessionIds.push(id);
      continue;
    }
    try {
      subagents.push(summarizeSession(session));
      coverage.countedSessionIds.push(id);
    } catch {
      coverage.missingSessionIds.push(id);
    }
    for (const [childId, { header }] of logs) {
      if (header.parentSession === id) queue.push([childId, expectedWorkspaces]);
    }
  }
  coverage.missingSessionIds = [...new Set(coverage.missingSessionIds)];
  coverage.complete = coverage.missingSessionIds.length === 0 && coverage.missingTaskIds.length === 0;
  if (coverage.complete) {
    coverage.status = 'complete';
    coverage.reason = null;
  } else if (coverage.countedSessionIds.length > 0) {
    coverage.status = 'partial';
    coverage.reason = 'native-jsonl-log-incomplete';
  } else {
    // When DSH stores sessions in SQLite instead of compressed JSONL files, do not
    // touch the live SQLite database or report 0 tokens; mark usage explicitly unknown.
    coverage.status = 'unknown';
    coverage.reason = 'native-jsonl-log-unavailable';
  }
  return { coverage, subagents };
}
