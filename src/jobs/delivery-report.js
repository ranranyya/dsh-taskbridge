// Structured delivery report helpers:
//   1. Objective failure extraction from shell/test tool outputs (`extractFailureExcerpt`);
//   2. Structured worker handoff parsing (`parseWorkerHandoff`) and native tool validation
//      (`submit_delivery_report`) producing a brief host-facing `{ summary, problems,
//      needsHostDecision }` JSON payload while staying read-compatible with legacy records.
//
// Everything produced here passes through `redactText` and strict length/count bounds so
// neither secrets nor megabyte logs can leak into task snapshots or history.

import { redactText } from '../config/redact.js';

const MAX_COMMAND_CHARS = 180;
const MAX_FAILED_CASE_ITEMS = 8;
const MAX_FAILED_CASE_CHARS = 140;
const MAX_EXCERPT_CHARS = 500;

/** Maximum character length for the dedicated host-facing delivery summary. */
export const MAX_HANDOFF_SUMMARY_CHARS = 350;

const MAX_HANDOFF_ITEMS = Object.freeze({
  problems: 4,
  needsHostDecision: 3,
  completed: 5,
  checks: 4,
});

const MAX_HANDOFF_ITEM_CHARS = 180;
const LEGACY_HANDOFF_ITEMS = Object.freeze({ completed: 10, checks: 8, problems: 10, needsHostDecision: 6 });
const LEGACY_HANDOFF_ITEM_CHARS = 280;

const EMPTY_PLACEHOLDER_RE = /^(?:none|n\/a|na|nil|null|nothing|no\s+(?:problems?|issues?|blockers?|gaps?|decisions?)|无|暂无|无问题|无需|无阻塞|不需要)[.。!！]?$/iu;

/** Name of the per-agent native tool mounted on delegated DSH workers. */
export const DELIVERY_REPORT_TOOL_NAME = 'submit_delivery_report';

const DELIVERY_REPORT_KEYS = Object.freeze(['summary', 'problems', 'needsHostDecision']);
const DELIVERY_REPORT_ARRAY_KEYS = Object.freeze(['problems', 'needsHostDecision']);
const LEGACY_HANDOFF_ARRAY_KEYS = Object.freeze(['completed', 'checks']);

function clampText(text, maxChars) {
  const clean = redactText(String(text ?? '')).replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * Redact and bound a command string for objective failure summaries.
 * @param {unknown} command - raw shell command string.
 * @returns {string} compact redacted command label.
 */
export function compactCommandLabel(command) {
  if (typeof command !== 'string') return '';
  return clampText(command, MAX_COMMAND_CHARS);
}

/**
 * Extract compact, high-signal failure lines from a failing test/build command's output.
 * Never retains raw full logs; bounds both item count and total excerpt size.
 * @param {unknown} rawOutput - stdout/stderr text captured from `tool/result`.
 * @returns {{ failedCases: string[], excerpt: string }} bounded failure evidence.
 */
export function extractFailureExcerpt(rawOutput) {
  if (typeof rawOutput !== 'string' || rawOutput.trim() === '') {
    return { failedCases: [], excerpt: '' };
  }
  const redacted = redactText(rawOutput).replace(/\r\n/gu, '\n');
  const lines = redacted.split('\n').map((line) => line.trim()).filter((line) => line !== '');

  const failedCases = [];
  const seenCases = new Set();
  const addCase = (entry) => {
    const clean = clampText(entry, MAX_FAILED_CASE_CHARS);
    if (clean === '' || seenCases.has(clean)) return;
    if (failedCases.length >= MAX_FAILED_CASE_ITEMS) return;
    seenCases.add(clean);
    failedCases.push(clean);
  };

  for (const line of lines) {
    // pytest: "FAILED path::test_name - AssertionError: ..." or "ERROR path::test_name"
    const py = /^(?:FAILED|ERROR)\s+(.+)$/u.exec(line);
    if (py) {
      addCase(py[1]);
      continue;
    }
    // node:test / vitest / jest: "✖ test name", "FAIL path", "✕ test name"
    const js = /^(?:[✖✕×]|FAIL)\s+(.+)$/u.exec(line);
    if (js) {
      addCase(js[1]);
      continue;
    }
    // cargo / go test: "--- FAIL: TestName" or "test foo ... FAILED"
    const go = /^---\s*FAIL:\s+(.+)$/u.exec(line);
    if (go) {
      addCase(go[1]);
      continue;
    }
    const rs = /^test\s+(\S+)\s+\.\.\.\s+FAILED$/u.exec(line);
    if (rs) {
      addCase(rs[1]);
    }
  }

  const highlights = [];
  const seenHighlights = new Set();
  const pushHighlight = (line) => {
    const clean = clampText(line, 200);
    if (clean === '' || seenHighlights.has(clean)) return;
    seenHighlights.add(clean);
    highlights.push(clean);
  };

  // 1. Keep concise failed case lines first
  for (const fc of failedCases.slice(0, 4)) {
    pushHighlight(`FAILED ${fc}`);
  }

  // 2. Keep key error / exception lines (e.g. PermissionError, ModuleNotFoundError, AttributeError, AssertionError)
  for (const line of lines) {
    if (highlights.length >= 6) break;
    if (/(?:^|\b)(?:[A-Z][A-Za-z0-9_]*(?:Error|Exception)|AssertionError|PermissionError|ModuleNotFoundError|ImportError|SyntaxError|TypeError|AttributeError|ENOENT|EACCES|EPERM)\s*:/u.test(line)) {
      pushHighlight(line);
    }
  }

  // 3. Keep test runner summary footer line if present
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (/(?:\d+\s+failed|\bfail\s+\d+|Tests:\s*\d+\s+failed|test result:\s*FAILED)/iu.test(line)) {
      pushHighlight(line);
      break;
    }
  }

  // 4. Fallback to last few non-empty lines when no known pattern matched
  if (highlights.length === 0) {
    for (const line of lines.slice(-3)) {
      pushHighlight(line);
    }
  }

  let excerpt = highlights.join(' | ');
  if (excerpt.length > MAX_EXCERPT_CHARS) {
    excerpt = `${excerpt.slice(0, MAX_EXCERPT_CHARS - 1)}…`;
  }
  return { failedCases, excerpt };
}

/**
 * Map a markdown section heading or bold label to a canonical handoff bucket.
 * @param {string} line - single trimmed line.
 * @returns {{ key: 'summary' | 'completed' | 'checks' | 'problems' | 'needsHostDecision', inline: string } | null}
 */
function matchHandoffHeader(line) {
  let rawLabel = null;
  let inline = '';

  const mdHeading = /^#{1,4}\s+([^:：\n]+?)(?:\s*[:：]\s*(.*))?$/u.exec(line);
  if (mdHeading) {
    rawLabel = mdHeading[1].replace(/^\*{1,2}|\*{1,2}$|^__|__$/gu, '');
    inline = mdHeading[2] ?? '';
  } else {
    const boldHeading = /^(?:\*\*|__)([^*_\n:：]{1,40})(?:\*\*|__)\s*[:：]?\s*(.*)$/u.exec(line);
    if (boldHeading) {
      rawLabel = boldHeading[1];
      inline = boldHeading[2] ?? '';
    } else {
      const colonHeading = /^([A-Za-z\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff &/_-]{1,32})\s*[:：]\s*(.*)$/u.exec(line);
      if (colonHeading) {
        rawLabel = colonHeading[1];
        inline = colonHeading[2] ?? '';
      }
    }
  }
  if (rawLabel === null) return null;

  const normalized = rawLabel.trim().toLowerCase().replace(/\s+/gu, ' ');
  const trimmedInline = inline.trim();

  if (/^(?:summary|delivery summary|host summary|overview|总结|交付总结|摘要|核心总结)$/u.test(normalized)) {
    return { key: 'summary', inline: trimmedInline };
  }
  if (/^(?:completed|work completed|done|changes|summary of changes|已完成|完成结果|完成内容)$/u.test(normalized)) {
    return { key: 'completed', inline: trimmedInline };
  }
  if (/^(?:checks|checks run|verification|tests|tests run|验证结果|测试结果|检查结果)$/u.test(normalized)) {
    return { key: 'checks', inline: trimmedInline };
  }
  if (/^(?:problems|problems & blockers|problems and blockers|blockers|gaps|issues|limitations|known issues|remaining issues|问题|问题与阻塞|遗留问题|出现的问题|阻塞项|困难|遇到的问题)$/u.test(normalized)) {
    return { key: 'problems', inline: trimmedInline };
  }
  if (/^(?:needs host decision|host decision|decisions needed|requires host decision|需宿主裁决|需要宿主决定|待宿主决策|需宿主决定)$/u.test(normalized)) {
    return { key: 'needsHostDecision', inline: trimmedInline };
  }
  return null;
}

/**
 * Parse a worker's final reply for structured delivery sections:
 * `Summary` (or legacy `Completed` / `Checks`), `Problems`, and `Needs Host Decision`.
 * Returns `null` when the reply does not follow a structured handoff layout.
 * @param {unknown} rawText - worker final turn text.
 * @returns {{ summary?: string, completed?: string[], checks?: string[], problems: string[], needsHostDecision: string[], source: 'markdown' } | null}
 */
export function parseWorkerHandoff(rawText) {
  if (typeof rawText !== 'string' || rawText.trim() === '') return null;
  const redacted = redactText(rawText).replace(/\r\n/gu, '\n');
  const lines = redacted.split('\n');

  const summaryParts = [];
  const buckets = {
    completed: [],
    checks: [],
    problems: [],
    needsHostDecision: [],
  };
  const matchedSections = new Set();
  let currentKey = null;
  let inCodeFence = false;

  const pushItem = (key, text) => {
    const stripped = text.replace(/^(?:[-*•+]|\d+[.)])\s+/u, '').trim();
    if (stripped === '' || EMPTY_PLACEHOLDER_RE.test(stripped)) return;
    if (key === 'summary') {
      summaryParts.push(stripped);
      return;
    }
    const bounded = clampText(stripped, MAX_HANDOFF_ITEM_CHARS);
    if (bounded === '') return;
    const list = buckets[key];
    if (list.length >= MAX_HANDOFF_ITEMS[key]) return;
    if (!list.includes(bounded)) list.push(bounded);
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^```/u.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    if (trimmed === '') continue;

    const header = matchHandoffHeader(trimmed);
    if (header !== null) {
      currentKey = header.key;
      matchedSections.add(header.key);
      if (header.inline !== '') {
        pushItem(header.key, header.inline);
      }
      continue;
    }

    // Stop collecting into a handoff section if an unrelated top-level markdown heading starts
    if (/^#{1,4}\s+/u.test(trimmed)) {
      currentKey = null;
      continue;
    }

    if (currentKey !== null) {
      pushItem(currentKey, trimmed);
    }
  }

  // Require at least 2 recognized sections so ordinary prose with a single heading isn't misread as a handoff
  if (matchedSections.size < 2) return null;
  const rawSummary = summaryParts.length > 0
    ? summaryParts.join(' ')
    : [...buckets.completed, ...buckets.checks].join('; ');
  const summary = rawSummary.trim() !== '' ? rawSummary : [...buckets.problems, ...buckets.needsHostDecision].join('; ');
  if (summary === '') return null;
  return normalizeHandoffRecord({
    summary,
    ...(buckets.completed.length > 0 ? { completed: buckets.completed } : {}),
    ...(buckets.checks.length > 0 ? { checks: buckets.checks } : {}),
    problems: buckets.problems,
    needsHostDecision: buckets.needsHostDecision,
    source: 'markdown',
  }) ?? null;
}

/**
 * Strictly validate and normalize arguments submitted to `submit_delivery_report`.
 * Enforces `{ summary, problems, needsHostDecision }` where `summary` is a concise
 * host-facing paragraph (<= 350 chars) and `problems`/`needsHostDecision` are bounded string arrays.
 * @param {unknown} args - raw tool arguments.
 * @returns {{ summary: string, problems: string[], needsHostDecision: string[], source: 'tool' }}
 */
export function validateDeliveryReportArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('submit_delivery_report requires an object with { summary, problems, needsHostDecision }');
  }
  for (const key of Object.keys(args)) {
    if (!DELIVERY_REPORT_KEYS.includes(key)) {
      throw new Error(`submit_delivery_report received unknown field "${key}"`);
    }
  }
  if (!Object.hasOwn(args, 'summary')) {
    throw new Error('submit_delivery_report requires "summary" (non-empty string, <= 350 chars)');
  }
  if (typeof args.summary !== 'string') {
    throw new Error('submit_delivery_report field "summary" must be a string');
  }
  const trimmedSummary = args.summary.trim();
  if (trimmedSummary === '' || EMPTY_PLACEHOLDER_RE.test(trimmedSummary)) {
    throw new Error('submit_delivery_report requires a non-empty "summary" describing completed work or current status');
  }
  const summary = clampText(trimmedSummary, MAX_HANDOFF_SUMMARY_CHARS);

  const normalized = { summary };
  for (const key of DELIVERY_REPORT_ARRAY_KEYS) {
    if (!Object.hasOwn(args, key)) {
      throw new Error(`submit_delivery_report requires "${key}" (array of strings; pass [] if none)`);
    }
    const raw = args[key];
    if (!Array.isArray(raw)) {
      throw new Error(`submit_delivery_report field "${key}" must be an array of strings`);
    }
    const list = [];
    for (let i = 0; i < raw.length; i += 1) {
      if (typeof raw[i] !== 'string') {
        throw new Error(`submit_delivery_report field "${key}[${i}]" must be a string`);
      }
      const trimmed = raw[i].trim();
      if (trimmed === '' || EMPTY_PLACEHOLDER_RE.test(trimmed)) continue;
      const bounded = clampText(trimmed, MAX_HANDOFF_ITEM_CHARS);
      if (bounded === '' || list.includes(bounded)) continue;
      if (list.length < MAX_HANDOFF_ITEMS[key]) list.push(bounded);
    }
    normalized[key] = list;
  }
  return { ...normalized, source: 'tool' };
}

/**
 * Build a DSH `ToolsService.register`-compatible native tool definition for
 * `submit_delivery_report`, bound to a single delegated worker run via `agent.ctx.tools`.
 * @param {{ onReport: (report: object) => void }} options
 * @returns {object} tool definition matching `@deepseek-ai/dsh-tools` registry contract.
 */
export function buildDeliveryReportTool({ onReport }) {
  return {
    name: DELIVERY_REPORT_TOOL_NAME,
    description: 'Submit the mandatory brief host-facing delivery summary before ending your turn. '
      + 'Write one concise paragraph in "summary" (<= 350 chars) directly for the host coordinator: put the key verification command(s) '
      + 'and pass/fail counts FIRST, then briefly state what you completed; list any unresolved difficulties/blockers in "problems" '
      + 'and items needing host decision/guidance in "needsHostDecision" (pass [] for any empty array).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [...DELIVERY_REPORT_KEYS],
      properties: {
        summary: {
          type: 'string',
          description: 'Concise host-facing paragraph (<= 350 chars): start with actual check command(s) and pass/fail counts (so truncation never clips test numbers), then briefly state what was completed. Do not copy full file tables (git diff is sent separately).',
        },
        problems: {
          type: 'array',
          items: { type: 'string' },
          description: 'Unresolved failures, difficulties, environment/sandbox limits, or verified out-of-scope blockers ([] if none; keep each item brief).',
        },
        needsHostDecision: {
          type: 'array',
          items: { type: 'string' },
          description: 'Concrete questions, spec ambiguities, or scope-expansion approvals needing host guidance ([] if none; keep each item brief).',
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, result) => [{ type: 'text', text: String(result ?? '') }],
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const report = validateDeliveryReportArgs(args);
      onReport(report);
      return `Delivery report recorded (summary=${report.summary.length} chars, `
        + `problems=${report.problems.length}, needsHostDecision=${report.needsHostDecision.length}). `
        + 'You may now conclude your response.';
    },
  };
}

/**
 * Sanitize and bound a stored/restored handoff record (e.g. from history.json).
 * Supports both the current `{ summary, problems, needsHostDecision }` schema
 * and legacy `{ completed, checks, problems, needsHostDecision }` records.
 * @param {unknown} value
 * @returns {object | undefined}
 */
export function normalizeHandoffRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const hasLegacyArrays = LEGACY_HANDOFF_ARRAY_KEYS.some((key) => Array.isArray(value[key]));
  const itemLimits = hasLegacyArrays ? LEGACY_HANDOFF_ITEMS : MAX_HANDOFF_ITEMS;
  const itemChars = hasLegacyArrays ? LEGACY_HANDOFF_ITEM_CHARS : MAX_HANDOFF_ITEM_CHARS;
  for (const key of DELIVERY_REPORT_ARRAY_KEYS) {
    if (!Array.isArray(value[key])) return undefined;
  }
  const boundList = (items, key) => {
    const list = [];
    for (const item of items) {
      if (typeof item !== 'string') continue;
      const bounded = clampText(item, itemChars);
      if (bounded !== '' && !list.includes(bounded) && list.length < itemLimits[key]) {
        list.push(bounded);
      }
    }
    return list;
  };
  const out = {};
  for (const key of LEGACY_HANDOFF_ARRAY_KEYS) {
    if (Array.isArray(value[key])) {
      out[key] = boundList(value[key], key);
    }
  }
  for (const key of DELIVERY_REPORT_ARRAY_KEYS) {
    out[key] = boundList(value[key], key);
  }
  const summary = typeof value.summary === 'string' && value.summary.trim() !== '' && !EMPTY_PLACEHOLDER_RE.test(value.summary.trim())
    ? value.summary : [...(out.completed ?? []), ...(out.checks ?? [])].join('; ')
      || [...out.problems, ...out.needsHostDecision].join('; ');
  if (summary.trim() === '') return undefined;
  out.summary = clampText(summary, MAX_HANDOFF_SUMMARY_CHARS);
  if (value.stale === true) out.stale = true;
  out.source = value.source === 'tool' ? 'tool' : 'markdown';
  return out;
}

/**
 * Sanitize and bound stored/restored observed failure entries.
 * @param {unknown} value
 * @returns {Array<object> | undefined}
 */
export function normalizeObservedFailures(value) {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out = [];
  const boundedReason = (reason) => typeof reason === 'string' && /^[a-z-]{1,40}$/u.test(reason) ? reason : null;
  for (const item of value.slice(0, 5)) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const command = compactCommandLabel(item.command);
    const exitCode = item.exitCode === null || Number.isSafeInteger(item.exitCode) ? item.exitCode : 1;
    const failedCases = Array.isArray(item.failedCases)
      ? item.failedCases
        .filter((entry) => typeof entry === 'string')
        .map((entry) => clampText(entry, MAX_FAILED_CASE_CHARS))
        .filter(Boolean)
        .slice(0, MAX_FAILED_CASE_ITEMS)
      : [];
    const excerpt = typeof item.excerpt === 'string' ? clampText(item.excerpt, MAX_EXCERPT_CHARS) : '';
    const blockReason = boundedReason(item.blockReason);
    const latestBlockReason = boundedReason(item.latestBlockReason);
    const latestBlockExcerpt = latestBlockReason !== null && typeof item.latestBlockExcerpt === 'string'
      ? clampText(item.latestBlockExcerpt, MAX_EXCERPT_CHARS) : '';
    if (command === '' && excerpt === '' && failedCases.length === 0) continue;
    out.push({
      command,
      exitCode,
      ...(blockReason !== null ? { blockReason } : {}),
      ...(latestBlockReason !== null ? { latestBlockReason } : {}),
      ...(latestBlockExcerpt !== '' ? { latestBlockExcerpt } : {}),
      ...(failedCases.length > 0 ? { failedCases } : {}),
      ...(excerpt !== '' ? { excerpt } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}
