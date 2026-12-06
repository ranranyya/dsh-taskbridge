/**
 * Unified Frozen Baseline Store (Host- & Model-Effort-Isolated)
 *
 * Baselines depend ONLY on (host, commander model, reasoning effort) — never on TaskBridge version.
 * They live permanently under:
 *   baselines/<host>/<model-slug>/
 *     ├── baseline.json
 *     └── G3.json, S1.json, M1.json, M2.json, L1.json (+ *.verify.json)
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { billSavingsPct, computeRecordHostBill, loadPricingConfig } from './host-pricing.mjs';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BASELINES_DIR = resolve(SCRIPTS_DIR, '..', 'baselines');
export const BASELINE_TASK_IDS = Object.freeze(['G3', 'S1', 'M1', 'M2', 'L1']);
export const PLUGIN_TASK_IDS = Object.freeze(['G1', 'G2', 'G3', 'S1', 'M1', 'M2', 'L1']);

export function resolveHostBaselinesDir(explicitDir, host) {
  const h = host ? String(host).toLowerCase() : null;
  if (explicitDir) {
    const resolved = resolve(explicitDir);
    if ((h === 'codex' || h === 'antigravity') && basename(resolved).toLowerCase() !== h) {
      const nested = join(resolved, h);
      if (existsSync(nested)) return nested;
    }
    return resolved;
  }
  if (h === 'codex' || h === 'antigravity') {
    return join(DEFAULT_BASELINES_DIR, h);
  }
  return DEFAULT_BASELINES_DIR;
}

export function normalizeModelSignature(models) {
  if (!Array.isArray(models) || models.length === 0) return null;
  const cleaned = [...new Set(models.map((m) => String(m ?? '').trim()).filter(Boolean))];
  if (cleaned.length === 0 || cleaned.includes('codex-default') || cleaned.includes('unknown')) return null;
  return cleaned.sort().join('\n');
}

/**
 * Convert commander model list (e.g. ["gpt-6.2-sol (xhigh)"] or ["gemini-4-neon-high"])
 * into a clean filesystem directory slug (e.g. "gpt-6.2-sol__xhigh" or "gemini-4-neon-high").
 */
export function toBaselineSlug(models, fallback = 'unknown-model') {
  const sig = normalizeModelSignature(models);
  if (!sig) return fallback;
  const primary = sig.split('\n')[0];
  // Turn "gpt-6.2-sol (xhigh)" -> "gpt-6.2-sol__xhigh"
  const paren = primary.match(/^(.+?)\s*\(([^)]+)\)\s*$/u);
  const raw = paren ? `${paren[1].trim()}__${paren[2].trim()}` : primary;
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '_')
    .replace(/^_+|_+$/gu, '') || fallback;
}

export function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, ''));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export function detectRecordHost(rec) {
  const src = String(
    rec?.tokenUsage?.tokenTelemetrySource
    ?? rec?.tokenUsage?.commanderTokens?.source
    ?? rec?.economics?.commanderTokens?.source
    ?? '',
  ).toLowerCase();
  if (src.includes('codex')) return 'codex';
  if (src.includes('antigravity')) return 'antigravity';
  return null;
}

export function readBaselineDir(dirPath, expectedHost = null) {
  const records = new Map();
  if (!existsSync(dirPath)) return records;
  for (const task of BASELINE_TASK_IDS) {
    const rec = readJsonSafe(join(dirPath, `${task}.json`));
    if (!rec || rec.suiteType !== 'outcome-only-generational-benchmark' || rec.task !== task) continue;
    if (expectedHost) {
      const h = detectRecordHost(rec);
      if (h && h !== expectedHost) continue;
    }
    records.set(task, rec);
  }
  return records;
}

export function writeBaselineMetadata(dirPath, host, slug) {
  mkdirSync(dirPath, { recursive: true });
  const records = readBaselineDir(dirPath, host);
  const models = [...new Set([...records.values()].flatMap((r) => r.models?.commander ?? []))].sort();
  const completedTasks = BASELINE_TASK_IDS.filter((t) => records.has(t));
  const passedTasks = BASELINE_TASK_IDS.filter((t) => records.get(t)?.capability?.passed === true);
  const missingTasks = BASELINE_TASK_IDS.filter((t) => !records.has(t));
  const meta = {
    schemaVersion: 2,
    kind: 'frozen-baseline',
    host,
    slug,
    modelSignature: normalizeModelSignature(models),
    commanderModels: models,
    updatedAt: new Date().toISOString(),
    completedTasks,
    passedTasks,
    missingTasks,
    complete: missingTasks.length === 0,
  };
  writeFileSync(join(dirPath, 'baseline.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  return meta;
}

export function listBaselines({ baselinesDir = null, host = null } = {}) {
  const hosts = host ? [String(host).toLowerCase()] : ['codex', 'antigravity'];
  const out = [];
  for (const h of hosts) {
    const hDir = resolveHostBaselinesDir(baselinesDir, h);
    if (!existsSync(hDir)) continue;
    const entries = readdirSync(hDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    for (const slug of entries) {
      const dir = join(hDir, slug);
      const records = readBaselineDir(dir, h);
      const savedMeta = readJsonSafe(join(dir, 'baseline.json'));
      const models = savedMeta?.commanderModels?.length
        ? savedMeta.commanderModels
        : [...new Set([...records.values()].flatMap((r) => r.models?.commander ?? []))].sort();
      const completedTasks = BASELINE_TASK_IDS.filter((t) => records.has(t));
      const missingTasks = BASELINE_TASK_IDS.filter((t) => !records.has(t));
      out.push({
        host: h,
        slug,
        dir,
        commanderModels: models,
        modelSignature: normalizeModelSignature(models),
        completedTasks,
        missingTasks,
        complete: missingTasks.length === 0,
        records,
      });
    }
  }
  return out;
}

export function findMatchingBaseline({ baselinesDir = null, host, commanderModelsByCase = [], requestedSlug = null }) {
  const h = String(host ?? '').toLowerCase();
  if (!h) return null;
  const all = listBaselines({ baselinesDir, host: h });
  if (all.length === 0) return null;

  if (requestedSlug) {
    const req = String(requestedSlug).replace(/^baseline:/u, '');
    const exactSlug = all.find((b) => b.slug === req);
    if (exactSlug) return exactSlug;
  }

  const wantedSigs = new Set(commanderModelsByCase.map(normalizeModelSignature).filter(Boolean));
  if (wantedSigs.size === 0) return null;

  for (const entry of all) {
    if (entry.modelSignature && wantedSigs.has(entry.modelSignature)) {
      return entry;
    }
    if ([...entry.records.values()].some((r) => wantedSigs.has(normalizeModelSignature(r.models?.commander)))) {
      return entry;
    }
  }
  return null;
}

export function matchesBaselineRecord(baseRecord, task, commanderModels) {
  const sig = normalizeModelSignature(commanderModels);
  if (!sig || !baseRecord) return false;
  return baseRecord.task === task && normalizeModelSignature(baseRecord.models?.commander) === sig;
}

function pctSavings(cur, base) {
  if (!Number.isFinite(cur) || !Number.isFinite(base) || base <= 0) return null;
  return Number(((1 - cur / base) * 100).toFixed(2));
}

export function buildBaselineComparison(record, baseRecord, pricingConfig = null) {
  if (!record || !baseRecord) return null;
  const pricing = pricingConfig ?? loadPricingConfig();
  const curBill = computeRecordHostBill(record, pricing);
  const baseBill = computeRecordHostBill(baseRecord, pricing);
  const hostBillSavedUsd = Number.isFinite(curBill.hostUsd) && Number.isFinite(baseBill.hostUsd)
    ? Number((baseBill.hostUsd - curBill.hostUsd).toFixed(6))
    : null;
  const hostBillSavingsPct = billSavingsPct(curBill.hostUsd, baseBill.hostUsd);

  const curCmd = record.tokenUsage?.commanderTokens ?? record.economics?.commanderTokens;
  const baseCmd = baseRecord.tokenUsage?.commanderTokens ?? baseRecord.economics?.commanderTokens;
  const curNonCache = curCmd?.nonCacheTotal ?? ((curCmd?.uncachedInput ?? 0) + (curCmd?.output ?? 0));
  const baseNonCache = baseCmd?.nonCacheTotal ?? ((baseCmd?.uncachedInput ?? 0) + (baseCmd?.output ?? 0));
  const curHostTotal = record.tokenUsage?.totalHostTokens?.total ?? curCmd?.total;
  const baseHostTotal = baseRecord.tokenUsage?.totalHostTokens?.total ?? baseCmd?.total;
  const hostUsageComplete = record.tokenUsage?.workflowCoverage?.complete !== false
    && baseRecord.tokenUsage?.workflowCoverage?.complete !== false;
  const curDur = record.efficiency?.wallClockDurationSec ?? null;
  const baseDur = baseRecord.efficiency?.wallClockDurationSec ?? null;
  return {
    baselineGeneration: baseRecord.generation,
    baselineHostUsd: Number.isFinite(baseBill.hostUsd) ? Number(baseBill.hostUsd.toFixed(6)) : null,
    candidateHostUsd: Number.isFinite(curBill.hostUsd) ? Number(curBill.hostUsd.toFixed(6)) : null,
    hostBillSavedUsd,
    hostBillSavingsPct,
    strongModelTokenSavingsPct: pctSavings(curCmd?.total, baseCmd?.total),
    strongModelNonCacheSavingsPct: pctSavings(curNonCache, baseNonCache),
    totalHostTokenSavingsPct: hostUsageComplete ? pctSavings(curHostTotal, baseHostTotal) : null,
    commanderTurnsDelta: (record.efficiency?.commanderTurns ?? 0) - (baseRecord.efficiency?.commanderTurns ?? 0),
    durationDeltaSec: curDur !== null && baseDur !== null
      ? Number((curDur - baseDur).toFixed(2))
      : null,
  };
}

/**
 * When a baseline is recorded AFTER plugin benchmark runs already exist, automatically
 * backfill `baselineComparison` on every same-host, same-model-effort plugin task record.
 */
export function backfillRunsWithBaseline({ runsDir, host, baselineRecord }) {
  const updated = [];
  if (!runsDir || !existsSync(runsDir) || !baselineRecord?.task) return updated;
  const expectedHost = host ? String(host).toLowerCase() : null;
  for (const entry of readdirSync(runsDir)) {
    if (entry.toLowerCase().startsWith('baseline:') || entry.toLowerCase().includes('baseline')) continue;
    const genDir = join(runsDir, entry);
    if (!statSync(genDir).isDirectory()) continue;
    const taskPath = join(genDir, `${baselineRecord.task}.json`);
    const rec = readJsonSafe(taskPath);
    if (!rec || rec.suiteType !== 'outcome-only-generational-benchmark') continue;
    if (expectedHost) {
      const recHost = detectRecordHost(rec);
      if (recHost && recHost !== expectedHost) continue;
    }
    if (!matchesBaselineRecord(baselineRecord, rec.task, rec.models?.commander)) continue;
    const next = { ...rec, baselineComparison: buildBaselineComparison(rec, baselineRecord) };
    writeFileSync(taskPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    updated.push(taskPath);
  }
  return updated;
}
