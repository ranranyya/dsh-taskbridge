import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TASK_IDS } from './task-catalog.mjs';
import { findMatchingBaseline, resolveHostBaselinesDir } from './baseline-store.mjs';
import {
  billSavingsPct,
  computeRecordHostBill,
  fmtUsd,
  fmtUsdSavings,
  loadPricingConfig,
} from './host-pricing.mjs';

const BASELINE_NAME = 'codex-baseline-no-plugin';

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function isCodexRecord(record, task) {
  const telemetry = record?.tokenUsage?.tokenTelemetrySource ?? record?.tokenUsage?.commanderTokens?.source;
  return record?.suiteType === 'outcome-only-generational-benchmark' &&
    record.task === task && typeof telemetry === 'string' && telemetry.startsWith('codex-');
}

function modelKey(models) {
  if (!models?.length || models.includes('codex-default')) return null;
  return [...new Set(models)].sort().join('\n');
}

export function matchesCodexBaseline(record, task, models) {
  const key = modelKey(models);
  return key !== null && isCodexRecord(record, task) && modelKey(record.models?.commander) === key;
}

function readCodexRun(runsDir, generation) {
  const records = new Map();
  for (const task of TASK_IDS) {
    const record = readJson(join(runsDir, generation, `${task}.json`));
    if (isCodexRecord(record, task)) records.set(task, record);
  }
  return records;
}

function isBaselineName(generation) {
  return generation === BASELINE_NAME || generation.startsWith(`${BASELINE_NAME}-`);
}

export function findCodexBaseline({ runsDir, baselinesDir, generation, requested, commanderModelsByCase }) {
  if (isBaselineName(generation) || generation === requested) return null;
  const modelKeys = new Set(commanderModelsByCase.map(modelKey).filter(Boolean));
  if (!modelKeys.size) return null;

  // 1. Primary lookup: frozen baselines under baselines/codex/<model-slug>/
  const frozen = findMatchingBaseline({
    baselinesDir: baselinesDir ?? resolveHostBaselinesDir(null, 'codex'),
    host: 'codex',
    commanderModelsByCase,
    requestedSlug: requested && requested !== 'baseline-no-plugin' && requested !== BASELINE_NAME ? requested : null,
  });
  if (frozen && frozen.records.size > 0) {
    return { generation: `baseline:${frozen.slug}`, dir: frozen.dir, records: frozen.records };
  }

  // 2. Fallback lookup inside runsDir (if user explicitly stored a baseline folder there)
  if (!runsDir || !existsSync(runsDir)) return null;
  const dirs = readdirSync(runsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const named = requested && requested !== 'baseline-no-plugin' &&
    (requested !== BASELINE_NAME || dirs.includes(BASELINE_NAME));
  const candidates = named ? dirs.filter((name) => name === requested) : dirs.filter(isBaselineName).sort().reverse();

  for (const name of candidates) {
    if (name === generation) continue;
    const records = readCodexRun(runsDir, name);
    if ([...records.values()].some((record) => modelKeys.has(modelKey(record.models?.commander)))) {
      return { generation: name, records };
    }
  }
  return null;
}

function number(value) {
  return Number.isFinite(value) ? value.toLocaleString('en-US', { maximumFractionDigits: 2 }) : '—';
}

function pairedValues(baseline, current) {
  return `${number(baseline)} / ${number(current)}`;
}

function total(records, read) {
  const values = records.map(read);
  return values.every(Number.isFinite) ? values.reduce((sum, value) => sum + value, 0) : null;
}

const turns = (record) => record?.efficiency?.commanderTurns;
const duration = (record) => record?.efficiency?.wallClockDurationSec;
const effectiveTokens = (record) => record?.tokenUsage?.commanderTokens?.nonCacheTotal;
const allTokens = (record) => record?.tokenUsage?.commanderTokens?.total;

function comparisonLine(label, baselineRecords, currentRecords, read) {
  const baseline = total(baselineRecords, read);
  const current = total(currentRecords, read);
  const pct = baseline > 0 && current !== null ? (current / baseline - 1) * 100 : null;
  const change = pct !== null ? `${pct > 0 ? '+' : ''}${number(pct)}%` : '—';
  return `| ${label} | ${number(baseline)} | ${number(current)} | ${change} |`;
}

export function writeCodexBaselineReport({ runsDir, baselinesDir, generation, baseline }) {
  const runDir = readdirSync(runsDir, { withFileTypes: true })
    .find((entry) => entry.isDirectory() && entry.name === generation);
  if (!runDir) throw new Error(`Codex 运行目录不存在：${generation}`);
  const current = readCodexRun(runsDir, generation);
  if (!current.size) throw new Error(`该运行缺少 Codex 评分记录：${generation}`);

  const reference = findCodexBaseline({
    runsDir,
    baselinesDir,
    generation,
    requested: baseline,
    commanderModelsByCase: [...current.values()].map((record) => record.models?.commander),
  });
  const paired = new Map();
  for (const [task, record] of current) {
    const base = reference?.records.get(task);
    if (matchesCodexBaseline(base, task, record.models?.commander)) paired.set(task, base);
  }

  const currentModels = [...new Set([...current.values()].flatMap((record) => record.models?.commander ?? []))];
  const matchedTasks = [...paired.keys()];
  const unpairedTasks = [...current.keys()].filter((task) => !paired.has(task));
  const lines = [
    '# Codex 基线对照',
    '',
    `本次运行 \`${generation}\`，主控模型 ${currentModels.join('、') || '未记录'}。`,
  ];
  if (reference) {
    lines.push(`基线 \`${reference.generation}\`。`);
  } else {
    lines.push('当前归档缺少主控模型与推理档位匹配的 Codex 基线。');
  }
  lines.push(`同题配对 ${paired.size}/${current.size}。`);
  if (unpairedTasks.length) lines.push(`${unpairedTasks.join('、')} 缺少可配对的基线记录。`);

  const pricingConfig = loadPricingConfig();
  const missingModels = new Set();
  const hostUsd = (record) => {
    if (!record) return null;
    const b = computeRecordHostBill(record, pricingConfig);
    for (const m of b.missingModels) missingModels.add(m);
    return b.hostUsd;
  };
  for (const r of current.values()) hostUsd(r);
  for (const r of paired.values()) hostUsd(r);
  if (missingModels.size > 0) {
    const list = [...missingModels].join(', ');
    console.error(`[pricing warning] Missing host model rate(s) in config/pricing.json: ${list}`);
    lines.push('', `> ⚠️ 缺失宿主模型单价：\`${list}\`，请补充至 \`config/pricing.json\` 后重跑报告。`);
  }

  if (paired.size) {
    const baseRecords = [...paired.values()];
    const currentRecords = matchedTasks.map((task) => current.get(task));
    const baseBill = total(baseRecords, hostUsd);
    const curBill = total(currentRecords, hostUsd);
    const savedUsd = Number.isFinite(baseBill) && Number.isFinite(curBill) ? baseBill - curBill : null;
    const savedPct = billSavingsPct(curBill, baseBill);
    const billChange = savedUsd !== null && savedPct !== null
      ? `${fmtUsdSavings(savedUsd, 2)} (${savedPct > 0 ? '+' : ''}${savedPct}%)`
      : '—';
    lines.push(
      '',
      `## 配对题目合计（单价基准：${pricingConfig.pricingUpdatedAt ?? '未标注'}，仅计宿主端）`,
      '',
      '| 指标 | 基线 | 本次 | 省钱 / 变化 |',
      '| --- | ---: | ---: | ---: |',
      `| 宿主端美元账单（USD，仅主控） | ${fmtUsd(baseBill, 2)} | ${fmtUsd(curBill, 2)} | ${billChange} |`,
      comparisonLine('主控未缓存输入＋输出 Token', baseRecords, currentRecords, effectiveTokens),
      comparisonLine('主控总 Token（含缓存读取）', baseRecords, currentRecords, allTokens),
      comparisonLine('主控回合', baseRecords, currentRecords, turns),
      comparisonLine('逐题原生日志耗时之和（秒）', baseRecords, currentRecords, duration),
    );
  }

  lines.push(
    '',
    '## 逐题明细',
    '',
    '表内数值按基线 / 本次排列。得分取自各自的阅卷记录，账单仅计宿主端 API 等效费用。',
    '',
    '| 用例 | 得分 | 宿主账单（USD） | 对比基线省钱 | 主控总 Token | 主控回合 | 原生日志耗时（秒） |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  );
  for (const [task, record] of current) {
    const base = paired.get(task);
    const grade = pairedValues(base?.capability?.score, record.capability?.score);
    const bUsd = hostUsd(base);
    const cUsd = hostUsd(record);
    const billPair = `${Number.isFinite(bUsd) ? fmtUsd(bUsd, 3) : '—'} / ${Number.isFinite(cUsd) ? fmtUsd(cUsd, 3) : '—'}`;
    const diffCell = Number.isFinite(bUsd) && Number.isFinite(cUsd) && bUsd > 0
      ? `${fmtUsdSavings(bUsd - cUsd, 3)} (${billSavingsPct(cUsd, bUsd) > 0 ? '+' : ''}${billSavingsPct(cUsd, bUsd)}%)`
      : '—';
    lines.push(`| ${task} | ${grade} | ${billPair} | ${diffCell} | ${pairedValues(allTokens(base), allTokens(record))} | ${pairedValues(turns(base), turns(record))} | ${pairedValues(duration(base), duration(record))} |`);
  }

  const reportPath = join(runsDir, generation, '基线对照.md');
  writeFileSync(reportPath, `${lines.join('\n')}\n`, 'utf8');
  return { reportPath, baselineGeneration: reference?.generation ?? null, matchedTasks, unpairedTasks };
}
