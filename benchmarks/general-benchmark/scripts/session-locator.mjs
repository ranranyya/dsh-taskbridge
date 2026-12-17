/**
 * General Benchmark — Cross-Host Session Log & Delivery Workspace Auto-Locator
 *
 * Automatically resolves session transcripts and delivered worktrees for:
 *   - Antigravity (`~/.gemini/antigravity/brain/<convId>/.system_generated/logs/transcript_full.jsonl`)
 *   - OpenAI Codex (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<threadId>.jsonl` or `codex-events.jsonl`)
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { readTranscriptJsonl } from './transcript-adapter.mjs';

export function defaultAntigravityBrainDir() {
  if (process.env.ANTIGRAVITY_BRAIN_DIR) return resolve(process.env.ANTIGRAVITY_BRAIN_DIR);
  return join(homedir(), '.gemini', 'antigravity', 'brain');
}

export function candidateCodexSessionDirs(explicitCodexHome = null) {
  const homes = [];
  if (explicitCodexHome) homes.push(resolve(explicitCodexHome));
  if (process.env.CODEX_HOME) homes.push(resolve(process.env.CODEX_HOME));
  if (process.platform === 'win32' && existsSync('E:\\Codex\\Data\\.codex')) {
    homes.push('E:\\Codex\\Data\\.codex');
  }
  homes.push(join(homedir(), '.codex'));
  return [...new Set(homes)].map((h) => join(h, 'sessions')).filter((d) => existsSync(d));
}

function collectRolloutFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectRolloutFiles(full, out);
    } else if (entry.isFile() && /^rollout-.*\.jsonl$/iu.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function findAntigravityTranscriptById(brainDir, convId) {
  if (!existsSync(brainDir)) return null;
  const full = join(brainDir, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
  if (existsSync(full)) return full;
  const compact = join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  if (existsSync(compact)) return compact;
  return null;
}

function findLatestAntigravityTranscript(brainDir) {
  if (!existsSync(brainDir)) return null;
  let bestPath = null;
  let bestMtime = -1;
  for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const found = findAntigravityTranscriptById(brainDir, entry.name);
    if (!found) continue;
    const mtime = statSync(found).mtimeMs;
    if (mtime > bestMtime) {
      bestMtime = mtime;
      bestPath = found;
    }
  }
  return bestPath;
}

function findCodexRollout(sessionDirs, sessionId = 'latest') {
  const files = [];
  for (const dir of sessionDirs) collectRolloutFiles(dir, files);
  const filtered = sessionId && sessionId !== 'latest'
    ? files.filter((f) => f.toLowerCase().includes(sessionId.toLowerCase()))
    : files;
  if (filtered.length === 0) return null;
  filtered.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return filtered[0];
}

/**
 * Resolve `--commander` / `--session` / `--host` into `{ commanderPath, brainDir, detectedHost }`.
 */
export function resolveSessionLog(options = {}) {
  const host = options.host ? String(options.host).toLowerCase() : null;
  const brainDir = options.brainDir ? resolve(options.brainDir) : defaultAntigravityBrainDir();
  const codexDirs = candidateCodexSessionDirs(options.codexHome);

  if (options.commander) {
    const p = resolve(options.commander);
    if (existsSync(p)) {
      const isMainLog = /[/\\]\.system_generated[/\\]logs[/\\]transcript(?:_full)?\.jsonl$/iu.test(p);
      const isAgy = p.includes('.system_generated') || /transcript(?:_full)?\.jsonl$/iu.test(p);
      return {
        commanderPath: p,
        brainDir: isAgy ? (isMainLog && !options.brainDir ? resolve(dirname(p), '..', '..', '..') : brainDir) : null,
        detectedHost: host ?? (isAgy ? 'antigravity' : 'codex'),
      };
    }
    // If `--commander` was given a bare conversation/thread ID, fall through to `--session` resolution
    if (!options.session) {
      return resolveSessionLog({ ...options, commander: null, session: options.commander });
    }
  }

  const session = options.session ? String(options.session).trim() : null;
  if (!session) {
    throw new Error('Must provide either --commander <path/to/log.jsonl> or --session <id|latest> [--host antigravity|codex]');
  }

  if (session.toLowerCase() === 'latest') {
    if (host === 'antigravity' || host === 'agy') {
      const agy = findLatestAntigravityTranscript(brainDir);
      if (!agy) throw new Error(`No Antigravity transcripts found under ${brainDir}`);
      return { commanderPath: agy, brainDir, detectedHost: 'antigravity' };
    }
    if (host === 'codex') {
      const cdx = findCodexRollout(codexDirs, 'latest');
      if (!cdx) throw new Error(`No Codex rollout-*.jsonl found under ${codexDirs.join(', ')}`);
      return { commanderPath: cdx, brainDir: null, detectedHost: 'codex' };
    }
    const agy = findLatestAntigravityTranscript(brainDir);
    const cdx = findCodexRollout(codexDirs, 'latest');
    if (agy && cdx) {
      const pickAgy = statSync(agy).mtimeMs >= statSync(cdx).mtimeMs;
      return pickAgy
        ? { commanderPath: agy, brainDir, detectedHost: 'antigravity' }
        : { commanderPath: cdx, brainDir: null, detectedHost: 'codex' };
    }
    if (agy) return { commanderPath: agy, brainDir, detectedHost: 'antigravity' };
    if (cdx) return { commanderPath: cdx, brainDir: null, detectedHost: 'codex' };
    throw new Error('Could not find any Antigravity or Codex session logs');
  }

  // Specific session / conversation / thread ID
  if (host !== 'codex') {
    const agy = findAntigravityTranscriptById(brainDir, session);
    if (agy) return { commanderPath: agy, brainDir, detectedHost: 'antigravity' };
  }
  if (host !== 'antigravity' && host !== 'agy') {
    const cdx = findCodexRollout(codexDirs, session);
    if (cdx) return { commanderPath: cdx, brainDir: null, detectedHost: 'codex' };
  }
  throw new Error(`Session "${session}" not found in Antigravity (${brainDir}) or Codex (${codexDirs.join(', ')})`);
}

function replyFromText(text) {
  if (typeof text !== 'string') return null;
  for (const line of text.split(/\r?\n/u)) {
    const candidate = line.trim();
    if (!candidate.startsWith('{')) continue;
    try {
      const reply = JSON.parse(candidate);
      if (reply?.ok === true) return reply;
    } catch {
      // Output can include timestamps and non-JSON lines.
    }
  }
  return null;
}

function executionReply(row, codexCalls) {
  if (row.type === 'GENERIC') return replyFromText(row.content);
  const event = row.payload;
  const item = row.item ?? event?.item;
  if (event?.type === 'function_call' && /^mcp__dsh[-_](?:delegate|taskbridge)__delegate_/u.test(event.name ?? '')) {
    codexCalls.add(event.call_id);
  }
  if (event?.type === 'function_call_output' && codexCalls.delete(event.call_id)) {
    if (typeof event.output === 'string') return replyFromText(event.output);
    for (const content of Array.isArray(event.output) ? event.output : []) {
      const reply = replyFromText(content.text);
      if (reply) return reply;
    }
    return null;
  }
  const completed = (row.type === 'item.completed' || event?.type === 'item_completed')
    && ['mcp_tool_call', 'McpToolCall'].includes(item?.type) && item.server === 'dsh-delegate';
  const result = completed
    ? item.result
    : event?.type === 'mcp_tool_call_end' ? event.result?.Ok ?? event.result : null;
  const structured = result?.structured_content ?? result?.structuredContent;
  if (structured?.ok === true) return structured;
  for (const content of result?.content ?? []) {
    const reply = replyFromText(content.text);
    if (reply) return reply;
  }
  return null;
}

/** Resolve the latest durable review and its own delivery, including any writeback receipt. */
export function detectDeliveryReceipt(commanderPath, brainDir = null, expectedSource = null, requiredMode = null) {
  const logs = new Set([resolve(commanderPath)]);
  const tasks = new Map();
  const reviews = [];
  for (const log of logs) {
    const codexCalls = new Set();
    for (const row of readTranscriptJsonl(log)) {
      if (brainDir && row.type === 'GENERIC' && typeof row.content === 'string') {
        for (const [, id] of row.content.matchAll(/conversationId["']?\s*[:=]\s*["']?([0-9a-zA-Z_-]{8,64})/gu)) {
          const child = findAntigravityTranscriptById(brainDir, id);
          if (child) logs.add(resolve(child));
        }
      }
      const reply = executionReply(row, codexCalls);
      if (!reply) continue;
      const task = reply.task ?? reply.submitReceipt;
      if (typeof task?.taskId === 'string') {
        const previous = tasks.get(task.taskId) ?? {};
        tasks.set(task.taskId, {
          isolation: task.isolation ?? previous.isolation,
          connectionId: task.connectionId ?? previous.connectionId,
          sourcePath: task.sourcePath ?? previous.sourcePath,
          executionPath: task.executionWorkspacePath ?? previous.executionPath,
          candidate: task.diff?.candidate?.digest ?? previous.candidate,
        });
      }
      const review = reply.reviewPersistence ?? task?.reviewPersistence;
      const taskId = reply.taskId ?? task?.taskId;
      if (typeof taskId === 'string' && review) {
        const at = review.confirmedAt ?? Date.parse(row.created_at ?? row.timestamp ?? '');
        reviews.push({ taskId, at: Number.isFinite(at) ? at : 0,
          accepted: review.accepted === true && review.durable === true && review.state === 'saved',
          promotion: reply.promotion ?? task?.promotion, legacy: reply.sourceSync });
      }
    }
  }

  const expected = expectedSource ? resolve(expectedSource) : null;
  const review = reviews.sort((a, b) => a.at - b.at).findLast(({ taskId }) => {
    const task = tasks.get(taskId);
    if (!expected || !task?.sourcePath) return true;
    const source = resolve(task.sourcePath);
    return process.platform === 'win32' ? source.toLowerCase() === expected.toLowerCase() : source === expected;
  });
  if (!review?.accepted) return null;
  const task = tasks.get(review.taskId);
  if (!task?.sourcePath) return null;
  if (requiredMode) {
    // test5 compact transcripts can omit ownership. Only recover missing facts
    // from the local history row for this exact task and SOURCE.
    if (!task.connectionId || !task.isolation) {
      const file = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'data', 'dsh-delegate', 'history.json');
      if (!existsSync(file)) return null;
      const rows = JSON.parse(readFileSync(file, 'utf8')).jobs;
      const row = rows.find(entry => entry.taskId === review.taskId);
      if (!row?.sourcePath || resolve(row.sourcePath) !== resolve(task.sourcePath)) return null;
      task.connectionId ??= row.connectionId;
      task.isolation ??= row.isolation;
    }
    if (!task.connectionId || task.isolation !== requiredMode || !expected
      || (requiredMode === 'isolated' && !review.promotion?.applied)) return null;
  }
  if (task.connectionId && task.connectionId !== (brainDir ? 'local-mcp:antigravity' : 'local-mcp')) return null;
  const legacy = !review.promotion && !['isolated', 'shared'].includes(task.isolation) && review.legacy;
  const promoted = review.promotion?.applied === true;
  const shared = task.executionPath && resolve(task.sourcePath) === resolve(task.executionPath);
  if (!legacy && (task.isolation === 'isolated' || review.promotion ? !promoted : !shared)) return null;
  if (task.isolation === 'shared' && (!shared || review.promotion)) return null;
  const path = legacy && !legacy.applied ? task.executionPath : task.sourcePath;
  if (typeof path !== 'string' || !isAbsolute(path) || !existsSync(path) || !statSync(path).isDirectory()) return null;
  return { ...(requiredMode ? { isolation: task.isolation, connectionId: task.connectionId } : {}), taskId: review.taskId, path: resolve(path), sourceSynced: promoted || legacy?.applied === true,
    ...(/^[a-f0-9]{64}$/u.test(task.candidate ?? '') ? { candidate: task.candidate } : {}) };
}

export function detectDeliveredWorkspace(commanderPath, brainDir = null, fallbackTarget = null) {
  return detectDeliveryReceipt(commanderPath, brainDir, fallbackTarget)?.path ?? fallbackTarget;
}
