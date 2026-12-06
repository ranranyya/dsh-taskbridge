#!/usr/bin/env node
/**
 * Generational Outcome Benchmark — Token-First Efficiency & Consumption Scorer
 *
 * Combines native host transcripts, linked DSH Worker usage on Codex, and the
 * independent verify-outcome.mjs verdict into a generation-task record.
 *
 * Usage:
 *   node scripts/score-benchmark.mjs \
 *     --generation <e.g. v1.9.5-agy | baseline-no-plugin> \
 *     --task <G1|G2|G3|S1|M1|M2|L1> \
 *     --commander <path/to/transcript_full.jsonl> \
 *     [--brain-dir <path/to/.gemini/antigravity/brain>] \
 *     [--subagents <path1,path2>] \
 *     [--verify <path/to/verify-outcome.json>] \
 *     [--capability-score <0-100>] [--capability-pass <true|false>] \
 *     [--baseline-record <path/to/baseline-task.json>] \
 *     [--delivery-dir <path/to/delivered-repo>] \
 *     [--notes <string>] \
 *     [--out <path/to/runs/v1.9.5-agy/S1.json>]
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCodexBaseline } from './codex-baseline.mjs';
import { buildBaselineComparison, findMatchingBaseline, matchesBaselineRecord } from './baseline-store.mjs';
import { collectDshWorkerUsage } from './dsh-worker-usage.mjs';
import { findAntigravityTranscriptById, resolveSessionLog } from './session-locator.mjs';
import { parseCanonicalTrace, readFlashWorkflowTraceId } from './transcript-adapter.mjs';

const DEFAULT_RUNS_DIR = fileURLToPath(new URL('../runs/', import.meta.url));

function parseArgs(argv) {
  const opts = {
    generation: null,
    task: null,
    host: null,
    session: null,
    commander: null,
    brainDir: null,
    codexHome: null,
    subagents: [],
    verify: null,
    capabilityScore: null,
    capabilityPass: null,
    baselineRecord: null,
    baseline: null,
    baselinesDir: null,
    isBaseline: false,
    runs: DEFAULT_RUNS_DIR,
    deliveryDir: null,
    notes: '',
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--generation' || a === '--gen') opts.generation = argv[++i];
    else if (a === '--task') opts.task = String(argv[++i]).toUpperCase();
    else if (a === '--host') opts.host = argv[++i];
    else if (a === '--session') opts.session = argv[++i];
    else if (a === '--commander') opts.commander = argv[++i];
    else if (a === '--brain-dir') opts.brainDir = resolve(argv[++i]);
    else if (a === '--codex-home') opts.codexHome = resolve(argv[++i]);
    else if (a === '--subagents') opts.subagents = argv[++i].split(',').map((s) => resolve(s.trim())).filter(Boolean);
    else if (a === '--verify') opts.verify = resolve(argv[++i]);
    else if (a === '--pricing') { i += 1; /* ignored in token-first mode, kept for CLI compat */ }
    else if (a === '--dsh-cost-usd') { i += 1; /* ignored in token-first mode, kept for CLI compat */ }
    else if (a === '--capability-score') opts.capabilityScore = Number(argv[++i]);
    else if (a === '--capability-pass') opts.capabilityPass = argv[++i] === 'true';
    else if (a === '--baseline-record') opts.baselineRecord = resolve(argv[++i]);
    else if (a === '--baseline') opts.baseline = argv[++i];
    else if (a === '--baselines-dir') opts.baselinesDir = resolve(argv[++i]);
    else if (a === '--is-baseline') opts.isBaseline = true;
    else if (a === '--runs') opts.runs = resolve(argv[++i]);
    else if (a === '--delivery-dir') opts.deliveryDir = argv[++i];
    else if (a === '--notes') opts.notes = argv[++i];
    else if (a === '--out') opts.out = resolve(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/score-benchmark.mjs --generation <ver> --task <T1> (--commander <log.jsonl> | --session <id|latest> [--host antigravity|codex]) [options]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  if (!opts.generation || !opts.task || (!opts.commander && !opts.session)) {
    throw new Error('--generation, --task, and (--commander or --session) are required');
  }
  const resolved = resolveSessionLog(opts);
  opts.commander = resolved.commanderPath;
  if (!opts.brainDir && resolved.brainDir) opts.brainDir = resolved.brainDir;
  opts.host = resolved.detectedHost;
  return opts;
}

function readUtf8NoBom(filePath) {
  return readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '');
}

function preferredTranscriptPath(filePath) {
  const path = resolve(filePath);
  const full = path.replace(/([\\/])transcript\.jsonl$/iu, '$1transcript_full.jsonl');
  const target = existsSync(full) ? full : path;
  return existsSync(target) ? realpathSync(target) : target;
}

function unmatchedFlashReviews(traces, subagents) {
  const expected = new Map();
  const recorded = new Map();
  for (const trace of traces) {
    for (const { traceId, reviewCount } of trace.workflows?.flashReviews ?? []) {
      expected.set(traceId, Math.max(expected.get(traceId) ?? 0, reviewCount));
    }
  }
  for (const { flashTraceId, nativeTokensComplete } of subagents) {
    if (flashTraceId && nativeTokensComplete) {
      recorded.set(flashTraceId, (recorded.get(flashTraceId) ?? 0) + 1);
    }
  }
  return new Map([...expected].filter(([traceId, count]) => count !== (recorded.get(traceId) ?? 0)));
}

function collectTranscripts(opts) {
  const commanderPath = preferredTranscriptPath(opts.commander);
  const commander = parseCanonicalTrace(commanderPath);
  const traces = new Map([[commanderPath, commander]]);
  const queue = [...commander.childConversationIds];
  const foundById = new Map();
  const visited = new Set();
  const loadChild = (path) => {
    if (!traces.has(path)) {
      const trace = parseCanonicalTrace(path);
      traces.set(path, trace);
      queue.push(...trace.childConversationIds);
    }
    return traces.get(path);
  };
  const discoverLinkedChildren = () => {
    while (queue.length > 0 && visited.size < 32) {
      const id = queue.shift();
      if (visited.has(id)) continue;
      visited.add(id);
      const found = findAntigravityTranscriptById(opts.brainDir, id);
      if (!found) continue;
      const path = preferredTranscriptPath(found);
      if (path !== commanderPath) foundById.set(id, loadChild(path));
    }
  };

  for (const path of opts.subagents) loadChild(preferredTranscriptPath(path));
  if (opts.brainDir) {
    discoverLinkedChildren();
    const unmatched = unmatchedFlashReviews(traces.values(), [...traces.values()].slice(1));
    const traceIds = new Set([...unmatched].filter(([, count]) => count > 0).map(([id]) => id));
    if (traceIds.size > 0 && existsSync(opts.brainDir)) {
      for (const entry of readdirSync(opts.brainDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const found = findAntigravityTranscriptById(opts.brainDir, entry.name);
        if (!found) continue;
        const path = realpathSync(found);
        if (!traces.has(path) && readFlashWorkflowTraceId(path, traceIds)) {
          foundById.set(entry.name, loadChild(path));
        }
      }
      discoverLinkedChildren();
    }
  }

  const allTraces = [...traces.values()];
  const subagents = allTraces.slice(1);
  const workflows = allTraces.flatMap((trace) => trace.workflows?.observed ? [trace.workflows] : []);
  if (workflows.length === 0) return { commander, subagents, workflowCoverage: null };
  const unlinkedWorkflows = workflows.reduce((sum, workflow) => sum + Math.max(0, workflow.observed - workflow.evidenced), 0);
  const workflowChildIds = new Set(workflows.flatMap((workflow) => workflow.childConversationIds));
  const missingConversationIds = [...workflowChildIds].filter((id) => !foundById.get(id)?.nativeTokensComplete);
  const unmatchedFlashTraceIds = [...unmatchedFlashReviews(allTraces, subagents).keys()];
  return {
    commander, subagents,
    workflowCoverage: {
      complete: unlinkedWorkflows === 0 && missingConversationIds.length === 0 && unmatchedFlashTraceIds.length === 0,
      unlinkedWorkflows,
      missingConversationIds,
      unmatchedFlashTraceIds,
    },
  };
}

function codexWorkerUsage(opts) {
  if (opts.host !== 'codex' || opts.isBaseline || opts.generation.startsWith('baseline:')) return null;
  const tracePath = join(opts.runs, opts.generation, 'evidence', opts.task, 'trace.json');
  const trace = existsSync(tracePath) ? JSON.parse(readUtf8NoBom(tracePath)) : null;
  const { coverage, subagents } = collectDshWorkerUsage(trace);
  const uncachedInput = subagents.reduce((sum, agent) => sum + agent.tokens.uncachedInput, 0);
  const cacheRead = subagents.reduce((sum, agent) => sum + agent.tokens.cacheRead, 0);
  const output = subagents.reduce((sum, agent) => sum + agent.tokens.output, 0);
  const workerTokens = subagents.length || coverage.complete
    ? { uncachedInput, cacheRead, output, total: uncachedInput + cacheRead + output, nonCacheTotal: uncachedInput + output }
    : null;
  return {
    workerUsageCoverage: coverage,
    workerTokens,
    workerModelBreakdown: subagents.flatMap((agent) => agent.modelBreakdown),
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { commander, subagents, workflowCoverage } = collectTranscripts(opts);
  const completeHostUsage = workflowCoverage?.complete !== false;
  const workerUsage = codexWorkerUsage(opts);
  const subagentTurns = subagents.reduce((s, a) => s + a.turns, 0);
  const auxUncached = subagents.reduce((s, a) => s + a.tokens.uncachedInput, 0);
  const auxCache = subagents.reduce((s, a) => s + a.tokens.cacheRead, 0);
  const auxOut = subagents.reduce((s, a) => s + a.tokens.output, 0);
  const auxPeak = subagents.reduce((m, a) => Math.max(m, a.tokens.peakContext ?? 0), 0);

  const auxiliaryTokens = {
    uncachedInput: auxUncached,
    cacheRead: auxCache,
    output: auxOut,
    nonCacheTotal: auxUncached + auxOut,
    total: auxUncached + auxCache + auxOut,
    peakContext: auxPeak > 0 ? auxPeak : null,
  };

  const totalHostTokens = {
    uncachedInput: commander.tokens.uncachedInput + auxiliaryTokens.uncachedInput,
    cacheRead: commander.tokens.cacheRead + auxiliaryTokens.cacheRead,
    output: commander.tokens.output + auxiliaryTokens.output,
    nonCacheTotal: commander.tokens.nonCacheTotal + auxiliaryTokens.nonCacheTotal,
    total: commander.tokens.total + auxiliaryTokens.total,
  };
  const totalRunTokens = workerUsage?.workerUsageCoverage.complete && completeHostUsage
    ? Object.fromEntries(Object.entries(totalHostTokens).map(([key, value]) => [key, value + workerUsage.workerTokens[key]]))
    : null;

  const strongModelTokenSharePct = totalHostTokens.total > 0
    ? Number(((commander.tokens.total / totalHostTokens.total) * 100).toFixed(2))
    : 100;

  // Total wall-clock span covering commander + all auxiliary agents
  const allStarts = [commander.startAt, ...subagents.map((s) => s.startAt)].filter(Number.isFinite);
  const allEnds = [commander.endAt, ...subagents.map((s) => s.endAt)].filter(Number.isFinite);
  const wallClockDurationSec = allStarts.length > 0 && allEnds.length > 0
    ? Number(((Math.max(...allEnds) - Math.min(...allStarts)) / 1000).toFixed(2))
    : commander.durationSec;

  // Capability verdict from independent black-box verifier (or explicit flags for T0a)
  let capability = {
    source: 'unverified',
    passed: null,
    score: null,
    criticalFailureCount: null,
    failedChecks: [],
  };
  if (opts.verify) {
    const v = JSON.parse(readUtf8NoBom(opts.verify));
    capability = {
      source: 'verify-outcome',
      passed: Boolean(v.passed),
      score: Number(v.capabilityScore),
      criticalFailureCount: Number(v.criticalFailureCount ?? 0),
      caseSummary: v.caseSummary ?? null,
      failedChecks: (v.checks ?? []).filter((c) => !c.pass).map((c) => ({ id: c.id, detail: c.detail })),
    };
  } else if (opts.capabilityScore !== null || opts.capabilityPass !== null) {
    capability = {
      source: 'manual-override',
      passed: opts.capabilityPass ?? (opts.capabilityScore >= 90),
      score: opts.capabilityScore ?? (opts.capabilityPass ? 100 : 0),
      criticalFailureCount: opts.capabilityPass === false ? 1 : 0,
      failedChecks: [],
    };
  }

  let base = opts.baselineRecord ? JSON.parse(readUtf8NoBom(opts.baselineRecord)) : null;
  const detectedHost = commander.tokens.source.startsWith('codex-') ? 'codex' : 'antigravity';
  if (!opts.isBaseline && !opts.generation.startsWith('baseline:')) {
    if (!base) {
      if (detectedHost === 'codex') {
        const reference = findCodexBaseline({
          runsDir: opts.runs,
          baselinesDir: opts.baselinesDir,
          generation: opts.generation,
          requested: opts.baseline,
          commanderModelsByCase: [commander.models],
        });
        base = reference?.records.get(opts.task) ?? null;
      } else {
        const reference = findMatchingBaseline({
          baselinesDir: opts.baselinesDir,
          host: 'antigravity',
          commanderModelsByCase: [commander.models],
          requestedSlug: opts.baseline,
        });
        base = reference?.records.get(opts.task) ?? null;
      }
    }
    if (base && (base.generation === opts.generation || !matchesBaselineRecord(base, opts.task, commander.models))) {
      base = null;
    }
  } else {
    base = null;
  }
  const record = {
    schemaVersion: 2,
    suiteType: 'outcome-only-generational-benchmark',
    metricBasis: 'token-volume-first',
    recordedAt: new Date().toISOString(),
    generation: opts.generation,
    task: opts.task,
    deliveryDir: opts.deliveryDir,
    notes: opts.notes,
    models: {
      commander: commander.models,
      auxiliary: [...new Set(subagents.flatMap((s) => s.models))],
    },
    capability,
    efficiency: {
      wallClockDurationSec,
      commanderTurns: commander.turns,
      auxiliaryAgentCount: subagents.length,
      auxiliaryTurns: subagentTurns,
      turnOffloadRatioPct: (commander.turns + subagentTurns) > 0
        ? Number(((subagentTurns / (commander.turns + subagentTurns)) * 100).toFixed(2))
        : 0,
      humanInterventions: commander.humanInterventions,
    },
    tokenUsage: {
      tokenTelemetrySource: commander.tokens.source,
      commanderTokens: commander.tokens,
      auxiliaryTokens,
      totalHostTokens: completeHostUsage ? totalHostTokens : null,
      strongModelTokenSharePct: completeHostUsage ? strongModelTokenSharePct : null,
      commanderModelBreakdown: commander.modelBreakdown,
      auxiliaryModelBreakdown: subagents.flatMap((s) => s.modelBreakdown),
      ...(workflowCoverage ? { workflowCoverage } : {}),
      ...(workerUsage ? { ...workerUsage, totalRunTokens } : {}),
    },
    baselineComparison: null,
  };
  record.baselineComparison = buildBaselineComparison(record, base);

  if (opts.out) {
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(record, null, 2));
}

main();
