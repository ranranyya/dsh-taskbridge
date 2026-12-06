#!/usr/bin/env node
/**
 * Generational Outcome Benchmark — Host USD Bill vs Baseline Leaderboard & Comparator
 *
 * Scans runs/<generation>/<task>.json + baselines/<host>/<slug>/<task>.json and produces
 * an implementation-agnostic Markdown report comparing Capability, Efficiency, and
 * Host-Side USD API Bills (Commander + Auxiliary host subagents; excludes DSH worker)
 * strictly against the matched same-host baseline.
 *
 * Usage:
 *   node scripts/compare-generations.mjs \
 *     --runs <path/to/runs> \
 *     [--baselines <path/to/baselines>] \
 *     [--host codex|antigravity] \
 *     [--baseline <generation-folder-name>] \
 *     [--prev <previous-generation> --candidate <candidate-generation>] \
 *     [--pricing <path/to/config/pricing.json>] \
 *     [--out <path/to/leaderboard.md>]
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listBaselines, normalizeModelSignature } from './baseline-store.mjs';
import {
  billSavingsPct,
  computeRecordHostBill,
  DEFAULT_PRICING_PATH,
  fmtUsd,
  fmtUsdSavings,
  loadPricingConfig,
} from './host-pricing.mjs';
import { renderLeaderboardHtml } from './leaderboard-html.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const RELEASE_TASKS = ['G1', 'G2', 'G3', 'S1', 'M1', 'M2', 'L1'];

function parseArgs(argv) {
  const opts = {
    runs: resolve(SCRIPT_DIR, '..', 'runs'),
    baselines: null,
    baseline: null,
    host: null,
    prev: null,
    candidate: null,
    pricing: DEFAULT_PRICING_PATH,
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--runs') opts.runs = resolve(argv[++i]);
    else if (a === '--baselines' || a === '--baselines-dir') opts.baselines = resolve(argv[++i]);
    else if (a === '--baseline') opts.baseline = argv[++i];
    else if (a === '--host') opts.host = String(argv[++i] ?? '').trim().toLowerCase() || null;
    else if (a === '--prev') opts.prev = argv[++i];
    else if (a === '--candidate') opts.candidate = argv[++i];
    else if (a === '--pricing' || a === '--config') opts.pricing = resolve(argv[++i]);
    else if (a === '--out') opts.out = resolve(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/compare-generations.mjs --runs <dir> [--baselines <dir>] [--host antigravity|codex] [--baseline <gen>] [--prev <gen> --candidate <gen>] [--pricing <pricing.json>] [--out <file.md>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

function detectRecordHost(rec) {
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

function detectGenerationHost(genName, taskMap) {
  const counts = new Map();
  for (const rec of taskMap.values()) {
    const h = detectRecordHost(rec);
    if (h) counts.set(h, (counts.get(h) ?? 0) + 1);
  }
  if (counts.size > 0) {
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  return genName.toLowerCase().includes('codex') ? 'codex' : 'antigravity';
}

function isBaselineGeneration(genName) {
  const lower = genName.toLowerCase();
  return lower.startsWith('baseline:') || lower.includes('baseline');
}

function generationModelSignature(taskMap) {
  const sigs = [...taskMap.values()]
    .map((r) => normalizeModelSignature(r.models?.commander))
    .filter(Boolean);
  if (sigs.length === 0) return null;
  const counts = new Map();
  for (const s of sigs) counts.set(s, (counts.get(s) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

function resolveBaselineForGeneration(genName, host, tmap, gens, hostOfGen, explicitBaseline) {
  if (isBaselineGeneration(genName)) return genName;
  if (explicitBaseline) {
    const normalized = gens.has(explicitBaseline)
      ? explicitBaseline
      : gens.has(`baseline:${explicitBaseline}`)
        ? `baseline:${explicitBaseline}`
        : null;
    if (normalized && hostOfGen.get(normalized) === host) return normalized;
  }

  const genSig = generationModelSignature(tmap);
  const hostBaselines = [...gens.entries()]
    .filter(([name]) => isBaselineGeneration(name) && hostOfGen.get(name) === host);

  if (genSig) {
    const exact = hostBaselines.find(([, bMap]) => generationModelSignature(bMap) === genSig);
    return exact ? exact[0] : null;
  }
  return hostBaselines.length > 0 ? hostBaselines[hostBaselines.length - 1][0] : null;
}

function readJsonNoBom(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, ''));
}

function getTokenBlocks(rec) {
  const cmd = rec.tokenUsage?.commanderTokens ?? rec.economics?.commanderTokens ?? {};
  const aux = rec.tokenUsage?.auxiliaryTokens ?? rec.economics?.auxiliaryTokens ?? {};
  const complete = rec.tokenUsage?.workflowCoverage?.complete !== false;
  const cmdNonCache = Number.isFinite(cmd.nonCacheTotal)
    ? cmd.nonCacheTotal
    : (Number(cmd.uncachedInput) || 0) + (Number(cmd.output) || 0);
  const auxNonCache = Number.isFinite(aux.nonCacheTotal)
    ? aux.nonCacheTotal
    : (Number(aux.uncachedInput) || 0) + (Number(aux.output) || 0);
  const cmdTotal = Number.isFinite(cmd.total) ? cmd.total : cmdNonCache + (Number(cmd.cacheRead) || 0);
  const auxTotal = Number.isFinite(aux.total) ? aux.total : auxNonCache + (Number(aux.cacheRead) || 0);
  return {
    cmd: {
      uncachedInput: Number(cmd.uncachedInput) || 0,
      cacheRead: Number(cmd.cacheRead) || 0,
      output: Number(cmd.output) || 0,
      nonCacheTotal: cmdNonCache,
      total: cmdTotal,
      peakContext: Number.isFinite(cmd.peakContext) ? cmd.peakContext : null,
    },
    aux: {
      uncachedInput: Number(aux.uncachedInput) || 0,
      cacheRead: Number(aux.cacheRead) || 0,
      output: Number(aux.output) || 0,
      nonCacheTotal: auxNonCache,
      total: complete ? auxTotal : null,
      peakContext: Number.isFinite(aux.peakContext) ? aux.peakContext : null,
    },
  };
}

function parseGenVersion(name) {
  const m = String(name).trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/i);
  if (!m) return null;
  const suffix = m[4] ?? null;
  const testMatch = suffix ? suffix.match(/(?:^|[-_.])test\.?(\d+)(?:$|[-_.])/i) : null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    suffix,
    isFinalRelease: suffix === null,
    testNum: testMatch ? Number(testMatch[1]) : null,
  };
}

function compareGenNames(a, b) {
  const va = parseGenVersion(a);
  const vb = parseGenVersion(b);
  if (va && vb) {
    if (va.major !== vb.major) return va.major - vb.major;
    if (va.minor !== vb.minor) return va.minor - vb.minor;
    if (va.patch !== vb.patch) return va.patch - vb.patch;
    // Pre-release / test builds sort before final release of the same version
    if (va.isFinalRelease !== vb.isFinalRelease) return va.isFinalRelease ? 1 : -1;
    if (va.testNum !== null && vb.testNum !== null && va.testNum !== vb.testNum) {
      return va.testNum - vb.testNum;
    }
    return String(va.suffix ?? '').localeCompare(String(vb.suffix ?? ''), undefined, { numeric: true });
  }
  if (va && !vb) return -1;
  if (!va && vb) return 1;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

function formatCandidateBadge(genName, taskMap, manifest) {
  if (isBaselineGeneration(genName)) return '基线';
  const recs = [...taskMap.values()];
  const sha = manifest?.candidateSha256
    ?? recs.find((r) => r.candidateSha256)?.candidateSha256
    ?? null;
  const file = manifest?.candidateFile
    ?? recs.find((r) => r.candidateFile)?.candidateFile
    ?? null;
  const shortSha = sha && /^[a-f0-9]{8,64}$/iu.test(sha) ? sha.slice(0, 8) : null;
  let shortBuild = null;
  if (file) {
    const m = String(file).match(/(\d+\.\d+\.\d+(?:-[a-zA-Z0-9._-]+)?)(?=\.tgz$|\.tar\.gz$)/i);
    shortBuild = m ? m[1] : String(file);
  }
  if (shortBuild && shortSha) return `\`${shortBuild}\` (\`${shortSha}\`)`;
  if (shortBuild) return `\`${shortBuild}\``;
  if (shortSha) return `\`${shortSha}\``;
  return '—';
}

function latestRecordedMs(taskMap) {
  let latest = 0;
  for (const r of taskMap.values()) {
    const ms = Date.parse(r?.recordedAt ?? '');
    if (Number.isFinite(ms) && ms > latest) latest = ms;
  }
  return latest;
}

function loadGenerations(runsDir) {
  if (!existsSync(runsDir)) throw new Error(`Runs directory not found: ${runsDir}`);
  const gens = new Map();
  const manifests = new Map();
  for (const entry of readdirSync(runsDir).sort()) {
    const full = join(runsDir, entry);
    if (!statSync(full).isDirectory()) continue;
    const tasks = new Map();
    const manifestPath = join(full, 'run.json');
    if (existsSync(manifestPath)) {
      try {
        manifests.set(entry, readJsonNoBom(manifestPath));
      } catch {
        // Ignore malformed run.json
      }
    }
    for (const file of readdirSync(full)) {
      if (!file.endsWith('.json') || file.endsWith('.verify.json')) continue;
      try {
        const doc = readJsonNoBom(join(full, file));
        if (doc.suiteType === 'outcome-only-generational-benchmark' && doc.task) {
          tasks.set(String(doc.task).toUpperCase(), doc);
        }
      } catch {
        // Skip non-record JSON files
      }
    }
    if (tasks.size > 0) gens.set(entry, tasks);
  }
  return { gens, manifests };
}

function avg(nums) {
  const valid = nums.filter(Number.isFinite);
  if (valid.length === 0) return null;
  return Number((valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(2));
}

function sumStrict(nums) {
  if (nums.length === 0) return null;
  return nums.every(Number.isFinite) ? nums.reduce((a, b) => a + b, 0) : null;
}

function fmtNum(val, suffix = '') {
  if (val === null || val === undefined || Number.isNaN(val)) return 'N/A';
  return `${typeof val === 'number' ? val.toLocaleString('en-US') : val}${suffix}`;
}

function fmtPct(val) {
  if (val === null || val === undefined || Number.isNaN(val)) return 'N/A';
  return `${val > 0 ? '+' : ''}${val}%`;
}

function summarizeGeneration(genName, host, taskMap, taskOrder, baselineKey, baselineTaskMap, pricingConfig, manifest = null) {
  const recs = taskOrder.map((t) => taskMap.get(t)).filter(Boolean);
  const passCount = recs.filter((r) => r.capability?.passed === true).length;
  const verifiedCount = recs.filter((r) => typeof r.capability?.passed === 'boolean').length;

  const avgCapScore = avg(recs.map((r) => r.capability?.score));
  const avgDuration = avg(recs.map((r) => r.efficiency?.wallClockDurationSec));
  const avgCmdTurns = avg(recs.map((r) => r.efficiency?.commanderTurns));
  const totalInterventions = recs.reduce((acc, r) => acc + (Number(r.efficiency?.humanInterventions) || 0), 0);

  const bills = recs.map((r) => computeRecordHostBill(r, pricingConfig));
  const allHostUsd = sumStrict(bills.map((b) => b.hostUsd));
  const allCmdUsd = sumStrict(bills.map((b) => b.commanderUsd));
  const allAuxUsd = sumStrict(bills.map((b) => b.auxiliaryUsd));

  // Strict apples-to-apples Host USD bill comparison on tasks completed by BOTH candidate and same-host baseline
  const isHostBaseline = baselineKey !== null && genName === baselineKey;
  let sharedTaskIds = [];
  let sharedHostUsd = null;
  let sharedBaselineUsd = null;
  let billSavedUsd = null;
  let billSavingsPctVsBase = null;

  if (isHostBaseline) {
    sharedTaskIds = taskOrder.filter((t) => taskMap.has(t));
    sharedHostUsd = allHostUsd;
    sharedBaselineUsd = allHostUsd;
    billSavedUsd = 0;
    billSavingsPctVsBase = 0;
  } else if (baselineTaskMap) {
    sharedTaskIds = taskOrder.filter((t) => taskMap.has(t) && baselineTaskMap.has(t));
    if (sharedTaskIds.length > 0) {
      sharedHostUsd = sumStrict(sharedTaskIds.map((t) => computeRecordHostBill(taskMap.get(t), pricingConfig).hostUsd));
      sharedBaselineUsd = sumStrict(sharedTaskIds.map((t) => computeRecordHostBill(baselineTaskMap.get(t), pricingConfig).hostUsd));
      if (Number.isFinite(sharedHostUsd) && Number.isFinite(sharedBaselineUsd)) {
        billSavedUsd = sharedBaselineUsd - sharedHostUsd;
        billSavingsPctVsBase = billSavingsPct(sharedHostUsd, sharedBaselineUsd);
      }
    }
  }

  return {
    genName,
    host,
    candidateBadge: formatCandidateBadge(genName, taskMap, manifest),
    latestRecordedMs: latestRecordedMs(taskMap),
    baselineKey,
    isHostBaseline,
    tasksCompleted: recs.length,
    passRatePct: verifiedCount > 0 ? Number(((passCount / verifiedCount) * 100).toFixed(1)) : null,
    passLabel: `${passCount}/${verifiedCount}`,
    avgCapScore,
    avgDuration,
    avgCmdTurns,
    totalInterventions,
    allHostUsd,
    allCmdUsd,
    allAuxUsd,
    sharedTaskIds,
    sharedHostUsd,
    sharedBaselineUsd,
    billSavedUsd,
    billSavingsPctVsBase,
  };
}

function buildComparisonChecks(refSum, candSum, thresholds, { isBaselineRef = false } = {}) {
  const rows = [];
  const check = (metric, refVal, candVal, deltaText, status) => rows.push({ metric, refVal, candVal, deltaText, status });

  if (refSum.avgCapScore !== null && candSum.avgCapScore !== null) {
    const drop = Number((refSum.avgCapScore - candSum.avgCapScore).toFixed(2));
    const status = drop >= thresholds.capabilityScoreDropBlockerPts ? '🔴 Blocker'
      : drop >= thresholds.capabilityScoreDropWarningPts ? '🟡 Warning' : '🟢 OK';
    check('平均能力分 (Capability)', `${refSum.avgCapScore}`, `${candSum.avgCapScore}`, `${(-drop >= 0 ? '+' : '')}${(-drop).toFixed(2)} pts`, status);
  }

  if (Number.isFinite(refSum.allHostUsd) && refSum.allHostUsd > 0 && Number.isFinite(candSum.allHostUsd)) {
    const deltaUsd = candSum.allHostUsd - refSum.allHostUsd;
    const incPct = Number(((deltaUsd / refSum.allHostUsd) * 100).toFixed(2));
    const status = incPct >= thresholds.hostBillIncreaseBlockerPct ? '🔴 Blocker'
      : incPct >= thresholds.hostBillIncreaseWarningPct ? '🟡 Warning' : '🟢 OK';
    const deltaLabel = isBaselineRef
      ? `${fmtUsdSavings(-deltaUsd, 2)} (省钱率 ${fmtPct(-incPct)})`
      : `${deltaUsd >= 0 ? '+' : '-'}$${Math.abs(deltaUsd).toFixed(2)} (${incPct >= 0 ? '+' : ''}${incPct}%)`;
    check('宿主美元账单 (Host USD)', fmtUsd(refSum.allHostUsd, 2), fmtUsd(candSum.allHostUsd, 2), deltaLabel, status);
  }

  if (!isBaselineRef && refSum.billSavingsPctVsBase !== null && candSum.billSavingsPctVsBase !== null) {
    const dropPp = Number((refSum.billSavingsPctVsBase - candSum.billSavingsPctVsBase).toFixed(2));
    const status = dropPp >= thresholds.hostBillSavingsDropBlockerPp ? '🔴 Blocker'
      : dropPp >= thresholds.hostBillSavingsDropWarningPp ? '🟡 Warning' : '🟢 OK';
    check('宿主账单省钱率 (vs Baseline)', `${fmtPct(refSum.billSavingsPctVsBase)}`, `${fmtPct(candSum.billSavingsPctVsBase)}`, `${(-dropPp >= 0 ? '+' : '')}${(-dropPp).toFixed(2)} pp`, status);
  }

  if (refSum.avgCmdTurns !== null && candSum.avgCmdTurns !== null) {
    const inc = Number((candSum.avgCmdTurns - refSum.avgCmdTurns).toFixed(2));
    const status = isBaselineRef
      ? (inc <= 0 ? '🟢 OK' : 'ℹ️ 参考')
      : (inc >= thresholds.commanderTurnsIncreaseBlocker ? '🔴 Blocker'
        : inc >= thresholds.commanderTurnsIncreaseWarning ? '🟡 Warning' : '🟢 OK');
    check('平均强模型步数 (Commander Turns)', `${refSum.avgCmdTurns}`, `${candSum.avgCmdTurns}`, `${inc >= 0 ? '+' : ''}${inc}`, status);
  }

  if (refSum.avgDuration > 0 && candSum.avgDuration !== null) {
    const incPct = Number((((candSum.avgDuration - refSum.avgDuration) / refSum.avgDuration) * 100).toFixed(1));
    const status = isBaselineRef
      ? 'ℹ️ 参考'
      : (incPct >= thresholds.durationIncreaseBlockerPct ? '🔴 Blocker'
        : incPct >= thresholds.durationIncreaseWarningPct ? '🟡 Warning' : '🟢 OK');
    check('平均端到端耗时 (Wall-Clock)', `${refSum.avgDuration}s`, `${candSum.avgDuration}s`, `${incPct >= 0 ? '+' : ''}${incPct}%`, status);
  }

  return rows;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pricingConfig = loadPricingConfig(opts.pricing);
  const thresholds = {
    capabilityScoreDropWarningPts: 5,
    capabilityScoreDropBlockerPts: 10,
    hostBillIncreaseWarningPct: 15,
    hostBillIncreaseBlockerPct: 30,
    hostBillSavingsDropWarningPp: 8,
    hostBillSavingsDropBlockerPp: 15,
    commanderTurnsIncreaseWarning: 2,
    commanderTurnsIncreaseBlocker: 4,
    durationIncreaseWarningPct: 25,
    durationIncreaseBlockerPct: 50,
    ...(pricingConfig.regressionThresholds ?? {}),
  };

  const { gens: rawGens, manifests } = loadGenerations(opts.runs);

  // Load frozen baselines from baselines/<host>/<model-slug>/
  const frozenBaselines = listBaselines({ baselinesDir: opts.baselines, host: opts.host });
  for (const fb of frozenBaselines) {
    if (fb.records.size === 0) continue;
    const key = `baseline:${fb.slug}`;
    if (!rawGens.has(key)) {
      rawGens.set(key, fb.records);
    }
  }

  if (rawGens.size === 0) {
    console.error(`No scored benchmark JSON records found under: ${opts.runs}`);
    process.exit(1);
  }

  const hostOfGen = new Map();
  for (const [genName, tmap] of rawGens.entries()) {
    hostOfGen.set(genName, detectGenerationHost(genName, tmap));
  }

  const orderedEntries = [...rawGens.entries()]
    .filter(([genName]) => !opts.host || hostOfGen.get(genName) === opts.host)
    .sort(([a], [b]) => {
      const ha = hostOfGen.get(a);
      const hb = hostOfGen.get(b);
      if (ha !== hb) return ha.localeCompare(hb);
      const ba = isBaselineGeneration(a) ? 0 : 1;
      const bb = isBaselineGeneration(b) ? 0 : 1;
      if (ba !== bb) return ba - bb;
      return compareGenNames(a, b);
    });
  if (orderedEntries.length === 0) {
    console.error(`No scored benchmark JSON records found for host "${opts.host}" under: ${opts.runs}`);
    process.exit(1);
  }
  const gens = new Map(orderedEntries);

  const SUITE_ORDER = ['G1', 'G2', 'G3', 'S1', 'M1', 'M2', 'L1'];
  const rankTask = (t) => {
    const idx = SUITE_ORDER.indexOf(t);
    return idx === -1 ? 999 : idx;
  };
  const allTasks = [...new Set([...gens.values()].flatMap((m) => [...m.keys()]))].sort((a, b) => {
    const ra = rankTask(a);
    const rb = rankTask(b);
    return ra !== rb ? ra - rb : a.localeCompare(b);
  });

  // Collect actually used host model rates and any missing models
  const activeRates = new Map();
  const missingModels = new Set();
  for (const tmap of gens.values()) {
    for (const rec of tmap.values()) {
      const b = computeRecordHostBill(rec, pricingConfig);
      for (const [k, v] of b.usedRates.entries()) activeRates.set(k, v);
      for (const m of b.missingModels) missingModels.add(m);
    }
  }
  if (missingModels.size > 0) {
    console.error(
      `[pricing warning] Missing host model rate(s) in config/pricing.json: ${[...missingModels].join(', ')}. `
      + 'Add them and re-run `bench.mjs compare` so affected tasks and totals do not show N/A.',
    );
  }

  const baselineByGen = new Map();
  for (const [name, tmap] of gens.entries()) {
    const host = hostOfGen.get(name);
    baselineByGen.set(name, resolveBaselineForGeneration(name, host, tmap, gens, hostOfGen, opts.baseline));
  }
  const hostsPresent = [...new Set([...gens.keys()].map((g) => hostOfGen.get(g)))];

  const summaries = [...gens.entries()].map(([name, tmap]) => {
    const host = hostOfGen.get(name);
    const bKey = baselineByGen.get(name) ?? null;
    const bMap = bKey ? gens.get(bKey) : null;
    return summarizeGeneration(name, host, tmap, allTasks, bKey, bMap, pricingConfig, manifests.get(name) ?? null);
  });

  const baselineSummaryLine = hostsPresent.map((h) => {
    const bNames = [...gens.keys()].filter((k) => isBaselineGeneration(k) && hostOfGen.get(k) === h);
    return `${h} → ${bNames.length ? bNames.map((b) => `\`${b}\``).join(', ') : '未建基线'}`;
  }).join('；');

  const ratesSummaryLine = [...activeRates.values()]
    .map((r) => `${r.label ?? r.key}: $${r.uncachedInput}/$${r.cacheRead}/$${r.output} (未缓存输入/缓存读/输出 per 1M)`)
    .join('；') || '未匹配到宿主模型单价';

  const lines = [
    '# 跨代产品基准对比报告（能力 × 效率 × 宿主美元账单 vs 基线）',
    '',
    `- **生成时间**: \`${new Date().toISOString()}\``,
    '- **评估口径**: 黑盒结果导向 · **宿主端等效 API 美元账单对比同宿主基线**（仅计宿主主控与辅助子智能体，不计 DSH Worker）',
    `- **官方单价基准** (${pricingConfig.pricingUpdatedAt ?? '未标注日期'}): ${ratesSummaryLine}`,
    ...(missingModels.size > 0 ? [`- **⚠️ 缺失单价模型**: ${[...missingModels].join(', ')}（请补充至 \`config/pricing.json\`）`] : []),
    `- **覆盖任务集**: ${allTasks.map((t) => `\`${t}\``).join(', ')}`,
    `- **对照基线（按宿主自动配对）**: ${baselineSummaryLine}`,
    '',
    '## 1. 跨代综合排行榜（Overall Generational Leaderboard · Host USD vs Baseline）',
    '',
    '| 宿主 | 代际 / 版本 | 构建包 / 指纹 | 通过任务 | 平均能力分 | 平均耗时 | 强模型均步 | 宿主账单 (全题) | 同题宿主账单 | 同题基线账单 | 对比基线省钱 | 对比基线省钱率 |',
    '| :---: | --- | --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...summaries.map((s) => {
      const savedCell = s.isHostBaseline ? '基线' : fmtUsdSavings(s.billSavedUsd, 2);
      const pctCell = s.isHostBaseline
        ? '0%'
        : (s.billSavingsPctVsBase !== null
          ? `${fmtPct(s.billSavingsPctVsBase)}${s.sharedTaskIds.length ? ` (${s.sharedTaskIds.join('/')})` : ''}`
          : 'N/A');
      return `| \`${s.host}\` | \`${s.genName}\` | ${s.candidateBadge} | ${s.passLabel} (${s.passRatePct ?? 'N/A'}%) | ${s.avgCapScore ?? 'N/A'} | ${s.avgDuration ?? 'N/A'}s | ${s.avgCmdTurns ?? 'N/A'} | ${fmtUsd(s.allHostUsd, 2)} | ${fmtUsd(s.sharedHostUsd, 2)} | ${fmtUsd(s.sharedBaselineUsd, 2)} | ${savedCell} | ${pctCell} |`;
    }),
    '',
    '## 2. 分任务横向明细（Per-Task Capability / Efficiency / Host USD Bill）',
    '',
  ];

  for (const task of allTasks) {
    lines.push(`### Task \`${task}\``);
    lines.push('| 宿主 | 代际 / 版本 | 状态 | 能力分 | 耗时 | 强模型步数 | 宿主账单 (USD) | vs 基线省钱 | 强模型未缓存输入 | 强模型缓存读 | 强模型输出 | 辅助账单 (USD) |');
    lines.push('| :---: | --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const [genName, tmap] of gens.entries()) {
      const host = hostOfGen.get(genName);
      const r = tmap.get(task);
      if (!r) {
        lines.push(`| \`${host}\` | \`${genName}\` | — | — | — | — | — | — | — | — | — | — |`);
        continue;
      }
      const st = r.capability?.passed === true ? '✅ PASS' : r.capability?.passed === false ? '❌ FAIL' : '⚪ N/A';
      const cs = r.capability?.caseSummary;
      const scoreCell = r.capability?.score !== null && r.capability?.score !== undefined
        ? (cs && Number.isFinite(cs.casesTotal) && cs.casesTotal > 0
          ? `${r.capability.score} (${cs.casesPassed}/${cs.casesTotal})`
          : `${r.capability.score}`)
        : 'N/A';
      const tb = getTokenBlocks(r);
      const bill = computeRecordHostBill(r, pricingConfig);
      const bKey = baselineByGen.get(genName) ?? null;
      const bRec = bKey && bKey !== genName ? gens.get(bKey)?.get(task) : null;
      let vsBaseCell = isBaselineGeneration(genName) ? '基线' : '—';
      if (bRec) {
        const bBill = computeRecordHostBill(bRec, pricingConfig);
        if (Number.isFinite(bill.hostUsd) && Number.isFinite(bBill.hostUsd) && bBill.hostUsd > 0) {
          const saved = bBill.hostUsd - bill.hostUsd;
          const pct = billSavingsPct(bill.hostUsd, bBill.hostUsd);
          vsBaseCell = `${fmtUsdSavings(saved, 3)} (${fmtPct(pct)})`;
        }
      }
      lines.push(`| \`${host}\` | \`${genName}\` | ${st} | ${scoreCell} | ${r.efficiency?.wallClockDurationSec ?? 'N/A'}s | ${r.efficiency?.commanderTurns ?? 'N/A'} | ${fmtUsd(bill.hostUsd, 3)} | ${vsBaseCell} | ${fmtNum(tb.cmd.uncachedInput)} | ${fmtNum(tb.cmd.cacheRead)} | ${fmtNum(tb.cmd.output)} | ${bill.auxiliaryUsd > 0 ? fmtUsd(bill.auxiliaryUsd, 3) : '$0.000'} |`);
    }
    lines.push('');
  }

  // Matched-task direct Host USD bill comparison tables (8-column compact format matching Benchmark Table)
  for (const [genName, tmap] of gens.entries()) {
    const host = hostOfGen.get(genName);
    const bKey = baselineByGen.get(genName) ?? null;
    if (!bKey || genName === bKey || isBaselineGeneration(genName)) continue;
    const bMap = gens.get(bKey);
    const genTasks = allTasks.filter((t) => tmap.has(t));
    const shared = genTasks.filter((t) => bMap.has(t));
    if (shared.length === 0) continue;

    lines.push(`## 3. 逐题美元账单明细（\`${genName}\` vs \`${bKey}\` · \`${host}\`）`);
    lines.push('');
    lines.push('| 题目 | 得分 (用例) | 基线 / 基准主轮次 | 未缓存输入 | 缓存读取 | 输出 (含思考) | 基线 / 基准费用 (USD) | 对比基线省钱 |');
    lines.push('| :--- | :---: | :---: | ---: | ---: | ---: | :---: | ---: |');

    const acc = () => ({ scores: [], baseTurns: 0, curTurns: 0, uncached: 0, cacheRead: 0, output: 0, baseUsd: 0, curUsd: 0, allUsdFinite: true, count: 0 });
    const codingSum = acc();
    const allSum = acc();

    for (const task of genTasks) {
      const cur = tmap.get(task);
      const base = bMap.get(task) ?? null;
      const cb = computeRecordHostBill(cur, pricingConfig);
      const bb = base ? computeRecordHostBill(base, pricingConfig) : null;
      const tb = getTokenBlocks(cur);
      const cs = cur.capability?.caseSummary;
      const scoreVal = cur.capability?.score;
      const scoreCell = scoreVal !== null && scoreVal !== undefined
        ? (cs && Number.isFinite(cs.casesTotal) && cs.casesTotal > 0 ? `${scoreVal} (${cs.casesPassed}/${cs.casesTotal})` : `${scoreVal}`)
        : 'N/A';

      const bTurns = base?.efficiency?.commanderTurns;
      const cTurns = cur.efficiency?.commanderTurns;
      const turnsCell = `${Number.isFinite(bTurns) ? bTurns : '—'} / ${Number.isFinite(cTurns) ? cTurns : '—'}`;
      const auxSuffix = cb.auxiliaryUsd > 0 ? ` (含辅 ${fmtUsd(cb.auxiliaryUsd, 4)})` : '';
      const feeCell = `${bb && Number.isFinite(bb.hostUsd) ? fmtUsd(bb.hostUsd, 4) : '—'} / ${Number.isFinite(cb.hostUsd) ? `${fmtUsd(cb.hostUsd, 4)}${auxSuffix}` : '—'}`;
      let saveCell = '—';
      if (bb && Number.isFinite(bb.hostUsd) && bb.hostUsd > 0 && Number.isFinite(cb.hostUsd)) {
        const saved = bb.hostUsd - cb.hostUsd;
        const pct = billSavingsPct(cb.hostUsd, bb.hostUsd);
        saveCell = `${fmtUsdSavings(saved, 4)} (${fmtPct(pct)})`;
      }

      lines.push(`| **${task}** | ${scoreCell} | ${turnsCell} | ${fmtNum(tb.cmd.uncachedInput)} | ${fmtNum(tb.cmd.cacheRead)} | ${fmtNum(tb.cmd.output)} | ${feeCell} | ${saveCell} |`);

      const pushTo = (bucket, includeBase) => {
        bucket.count += 1;
        if (Number.isFinite(scoreVal)) bucket.scores.push(scoreVal);
        if (includeBase && Number.isFinite(bTurns)) bucket.baseTurns += bTurns;
        if (Number.isFinite(cTurns)) bucket.curTurns += cTurns;
        bucket.uncached += tb.cmd.uncachedInput;
        bucket.cacheRead += tb.cmd.cacheRead;
        bucket.output += tb.cmd.output;
        if (includeBase) {
          if (bb && Number.isFinite(bb.hostUsd)) bucket.baseUsd += bb.hostUsd;
          else bucket.allUsdFinite = false;
        }
        if (Number.isFinite(cb.hostUsd)) bucket.curUsd += cb.hostUsd;
        else bucket.allUsdFinite = false;
      };
      pushTo(allSum, false);
      if (base) pushTo(codingSum, true);
    }

    const codingLabel = shared.length === 5 && shared[0] === 'G3' && shared[4] === 'L1'
      ? '编码 5 题合计 (G3–L1)'
      : `配对 ${shared.length} 题合计 (${shared.join('/')})`;
    const codingAvg = avg(codingSum.scores);
    const codingSave = codingSum.allUsdFinite && codingSum.baseUsd > 0
      ? `${fmtUsdSavings(codingSum.baseUsd - codingSum.curUsd, 4)} (${fmtPct(billSavingsPct(codingSum.curUsd, codingSum.baseUsd))})`
      : '—';
    lines.push(`| **${codingLabel}** | 均分 ${codingAvg ?? 'N/A'} | **${codingSum.baseTurns} / ${codingSum.curTurns}** | **${fmtNum(codingSum.uncached)}** | **${fmtNum(codingSum.cacheRead)}** | **${fmtNum(codingSum.output)}** | **${codingSum.allUsdFinite ? `${fmtUsd(codingSum.baseUsd, 4)} / ${fmtUsd(codingSum.curUsd, 4)}` : '—'}** | **${codingSave}** |`);

    if (allSum.count > codingSum.count) {
      const allLabel = genTasks.length === 7 && genTasks[0] === 'G1' && genTasks[6] === 'L1'
        ? '全部 7 题合计 (G1–L1)'
        : `全部 ${allSum.count} 题合计 (${genTasks[0]}–${genTasks[genTasks.length - 1]})`;
      const allAvg = avg(allSum.scores);
      lines.push(`| **${allLabel}** | 均分 ${allAvg ?? 'N/A'} | **— / ${allSum.curTurns}** | **${fmtNum(allSum.uncached)}** | **${fmtNum(allSum.cacheRead)}** | **${fmtNum(allSum.output)}** | **— / ${allSum.allUsdFinite ? fmtUsd(allSum.curUsd, 4) : '—'}** | — |`);
    }
    lines.push('');
  }

  // Section 4: Baseline comparison verdict (default) OR explicit --prev vs --candidate comparison
  const comparisonPairs = [];
  if (opts.prev || opts.candidate) {
    const nonBase = summaries.filter((s) => !s.isHostBaseline && !isBaselineGeneration(s.genName));
    const candSum = opts.candidate ? summaries.find((s) => s.genName === opts.candidate) : nonBase[nonBase.length - 1] ?? null;
    const refKey = opts.prev ?? (candSum ? baselineByGen.get(candSum.genName) : null);
    const refSum = refKey ? summaries.find((s) => s.genName === refKey) : null;
    if (refSum && candSum && refSum.genName !== candSum.genName) {
      comparisonPairs.push({ host: candSum.host, refSum, candSum, isBaselineRef: isBaselineGeneration(refSum.genName) });
    }
  } else {
    for (const host of hostsPresent) {
      const hostNonBase = summaries
        .filter((s) => s.host === host && !s.isHostBaseline && !isBaselineGeneration(s.genName))
        .sort((a, b) => (a.latestRecordedMs - b.latestRecordedMs) || compareGenNames(a.genName, b.genName));
      const latest = hostNonBase[hostNonBase.length - 1] ?? null;
      if (!latest) continue;
      const bKey = baselineByGen.get(latest.genName);
      const baseSum = bKey ? summaries.find((s) => s.genName === bKey) : null;
      if (baseSum) {
        comparisonPairs.push({ host, refSum: baseSum, candSum: latest, isBaselineRef: true });
      }
    }
  }

  for (const { host, refSum, candSum, isBaselineRef } of comparisonPairs) {
    const refMap = gens.get(refSum.genName);
    const candMap = gens.get(candSum.genName);
    const sharedTasks = allTasks.filter((t) => refMap?.has(t) && candMap?.has(t));
    const missingCapability = RELEASE_TASKS.filter((task) => typeof candMap.get(task)?.capability?.passed !== 'boolean');
    const candidates = RELEASE_TASKS.map((task) => candMap.get(task)?.candidateSha256);
    const packageConfirmed = /^([a-f0-9]{64})$/u.test(candidates[0] ?? '')
      && candidates.every((sha) => sha === candidates[0]);

    const heading = isBaselineRef
      ? `## 4. 同宿主基线美元账单判定（\`${candSum.genName}\` vs \`${refSum.genName}\` · \`${host}\`）`
      : `## 4. 同宿主代际演进判定（\`${candSum.genName}\` vs \`${refSum.genName}\` · \`${host}\`）`;
    lines.push(heading);
    lines.push('');

    if (sharedTasks.length === 0) {
      lines.push('- **配对交集任务**: 无（0 题）');
      lines.push('- **自动判定**: **⚪ 资料不足（无共同完成任务）**');
      lines.push('');
      continue;
    }

    const refBaseKey = baselineByGen.get(refSum.genName) ?? null;
    const candBaseKey = baselineByGen.get(candSum.genName) ?? null;
    const refPaired = summarizeGeneration(
      refSum.genName,
      host,
      refMap,
      sharedTasks,
      refBaseKey,
      refBaseKey ? gens.get(refBaseKey) : null,
      pricingConfig,
    );
    const candPaired = summarizeGeneration(
      candSum.genName,
      host,
      candMap,
      sharedTasks,
      candBaseKey,
      candBaseKey ? gens.get(candBaseKey) : null,
      pricingConfig,
    );

    const regRows = buildComparisonChecks(refPaired, candPaired, thresholds, { isBaselineRef });
    const failedCapability = RELEASE_TASKS.filter((task) => {
      const result = candMap.get(task)?.capability;
      return result?.passed === false || result?.criticalFailureCount > 0;
    });
    const hasBlocker = failedCapability.length > 0 || regRows.some((r) => r.status.includes('Blocker'));
    const hasWarn = regRows.some((r) => r.status.includes('Warning'));
    const verdict = hasBlocker ? '🔴 NO-GO（存在阻断项）'
      : missingCapability.length > 0 ? '⚪ 资料不足（发布所需题目尚未全部评阅）'
        : !packageConfirmed ? '⚪ 资料不足（缺少同一候选包的哈希证据）'
          : hasWarn ? '🟡 CONDITIONAL-GO（存在告警项，需复核）' : '🟢 GO（核心结果全面达标）';

    lines.push(`- **配对交集任务**: ${sharedTasks.map((t) => `\`${t}\``).join(', ')}（${sharedTasks.length} 题，严格同题配对）`);
    lines.push(`- **自动判定**: **${verdict}**`);
    if (failedCapability.length > 0) lines.push(`- **未通过独立能力评阅**: ${failedCapability.join(', ')}`);
    if (missingCapability.length > 0) lines.push(`- **缺少有效能力评阅**: ${missingCapability.join(', ')}`);
    if (packageConfirmed) lines.push(`- **同包 SHA-256** \`${candidates[0]}\``);
    lines.push('');
    const refColTitle = isBaselineRef ? `基线 (\`${refSum.genName}\`)` : `上一代 (\`${refSum.genName}\`)`;
    lines.push(`| 核心结果指标 | ${refColTitle} | 当前代 (\`${candSum.genName}\`) | 变化 / 省钱 | 状态 |`);
    lines.push('| --- | ---: | ---: | ---: | :---: |');
    for (const r of regRows) {
      lines.push(`| ${r.metric} | ${r.refVal} | ${r.candVal} | ${r.deltaText} | ${r.status} |`);
    }
    lines.push('');
  }

  const md = `${lines.join('\n')}\n`;
  if (opts.out) {
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, md, 'utf8');

    // Emit sibling standalone offline leaderboard.html alongside leaderboard.md
    if (opts.out.toLowerCase().endsWith('.md')) {
      const htmlPath = `${opts.out.slice(0, -3)}.html`;
      const primaryHost = opts.host ?? hostsPresent[0] ?? 'antigravity';
      const hostLabel = primaryHost === 'codex' ? 'Codex' : 'Antigravity';
      const hostBaseKeys = [...gens.keys()].filter((k) => isBaselineGeneration(k) && hostOfGen.get(k) === primaryHost);
      const hostBaseKey = hostBaseKeys[hostBaseKeys.length - 1] ?? null;
      const hostBaseMap = hostBaseKey ? gens.get(hostBaseKey) : null;
      const baseRows = hostBaseMap
        ? allTasks.filter((t) => hostBaseMap.has(t)).map((t) => {
          const r = hostBaseMap.get(t);
          const bill = computeRecordHostBill(r, pricingConfig);
          const tb = getTokenBlocks(r);
          const cs = r.capability?.caseSummary;
          return {
            task: t,
            passed: r.capability?.passed === true,
            score: r.capability?.score ?? null,
            cases: cs && cs.casesTotal ? `${cs.casesPassed}/${cs.casesTotal}` : null,
            curTurns: r.efficiency?.commanderTurns ?? null,
            uncached: tb.cmd.uncachedInput,
            cacheRead: tb.cmd.cacheRead,
            output: tb.cmd.output,
            curUsd: bill.hostUsd,
          };
        })
        : [];
      const nonBaseGens = [...gens.entries()]
        .filter(([name]) => !isBaselineGeneration(name) && hostOfGen.get(name) === primaryHost)
        .sort(([a, mapA], [b, mapB]) => (latestRecordedMs(mapB) - latestRecordedMs(mapA)) || compareGenNames(b, a))
        .map(([name, tmap]) => {
          const genBaseKey = baselineByGen.get(name) ?? hostBaseKey;
          const genBaseMap = genBaseKey ? gens.get(genBaseKey) : null;
          const manifest = manifests.get(name) ?? null;
          const sha = manifest?.candidateSha256 ?? [...tmap.values()].find((r) => r.candidateSha256)?.candidateSha256 ?? null;
          const rows = allTasks.filter((t) => tmap.has(t)).map((t) => {
            const cur = tmap.get(t);
            const base = genBaseMap?.get(t) ?? null;
            const cb = computeRecordHostBill(cur, pricingConfig);
            const bb = base ? computeRecordHostBill(base, pricingConfig) : null;
            const tb = getTokenBlocks(cur);
            const cs = cur.capability?.caseSummary;
            return {
              task: t,
              passed: cur.capability?.passed === true,
              score: cur.capability?.score ?? null,
              cases: cs && cs.casesTotal ? `${cs.casesPassed}/${cs.casesTotal}` : null,
              baseTurns: base?.efficiency?.commanderTurns ?? null,
              curTurns: cur.efficiency?.commanderTurns ?? null,
              uncached: tb.cmd.uncachedInput,
              cacheRead: tb.cmd.cacheRead,
              output: tb.cmd.output,
              hasBaseline: Boolean(base),
              baseUsd: bb ? bb.hostUsd : null,
              curUsd: cb.hostUsd,
              auxUsd: cb.auxiliaryUsd ?? 0,
            };
          });
          const shortPill = name.replace(/^v\d+\.\d+\.\d+-codex-\d{4}(\d{4}-\d{4})\d{2}$/i, '$1')
            .replace(/^v\d+\.\d+\.\d+-(test\d+)-codex-.+$/i, '$1')
            .replace(/^v\d+\.\d+\.\d+-(test\d+)$/i, '$1');
          return { gen: name, pill: shortPill, shortSha: sha ? sha.slice(0, 8) : null, baselineKey: genBaseKey, rows };
        });

      const html = renderLeaderboardHtml({
        host: primaryHost,
        hostLabel,
        baselineKey: hostBaseKey,
        updatedAt: pricingConfig.pricingUpdatedAt ?? null,
        rateNote: `${ratesSummaryLine}（仅计宿主端）`,
        missingModels: [...missingModels],
        defaultView: nonBaseGens[0]?.gen ?? 'overview',
        baseRows,
        gens: nonBaseGens,
      });
      writeFileSync(htmlPath, html, 'utf8');
    }
  }
  console.log(md);
}

main();
