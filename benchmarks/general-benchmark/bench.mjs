#!/usr/bin/env node
/**
 * TaskBridge General Benchmark v3 — Unified Cross-Host CLI & Programmatic SDK
 *
 * Calibrated 7-task GitHub-backed suite:
 *   G1, G2, G3 (guardrails <= $0.30) | S1 (Croner <= $1) | M1 (Tsumiki 3-phase $3-$5), M2 (FeatureBench Sphinx Napoleon $3-$5) | L1 (FeatureBench Sphinx HTML Builder $8-$12)
 *
 * CLI Subcommands:
 *   node bench.mjs list    [--root <dir>] [--json]
 *   node bench.mjs init    [--root <dir>] [--tasks <T1,T2,...>]
 *   node bench.mjs prompt  --task <G1..L1> [--mode plugin|baseline] [--phase 1|2|3] [--stage] [--target <dir>] [--root <dir>] [--json]
 *   node bench.mjs stage   --task M1 --phase <1|2|3> [--target <dir>] [--root <dir>]
 *   node bench.mjs verify  --task <G2..L1> [--phase 1|2|3] [--target <dir>] [--root <dir>] [--json-out <file>]
 *   node bench.mjs score   --gen <ver> --task <G1..L1> [--host antigravity|codex] [--session <id|latest>] [--commander <jsonl>]
 *   node bench.mjs eval    --gen <ver> --task <G1..L1> [--phase 1|2|3] [--host antigravity|codex] [--session <id|latest>] [--target <dir>] [--candidate <tgz>] [--root <dir>]
 *   node bench.mjs report  --host codex --gen <ver> [--runs <dir>] [--baseline <gen>]
 *   node bench.mjs compare [--runs <dir>] [--baseline <gen>] [--prev <gen> --candidate <gen>] [--out <file>]
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeCodexBaselineReport } from './scripts/codex-baseline.mjs';
import {
  archiveDelivery,
  archiveExistingScoreFiles,
  DEFAULT_ARCHIVE_ROOT,
  extractReleaseFamily,
} from './scripts/delivery-archive.mjs';
import { computeRecordHostBill, loadPricingConfig } from './scripts/host-pricing.mjs';
import {
  backfillRunsWithBaseline,
  BASELINE_TASK_IDS,
  DEFAULT_BASELINES_DIR,
  listBaselines,
  resolveHostBaselinesDir,
  toBaselineSlug,
  writeBaselineMetadata,
} from './scripts/baseline-store.mjs';
import { DEFAULT_FIXTURE_ROOT, getTaskSpec, listTasks, TASK_IDS } from './scripts/task-catalog.mjs';
import { detectDeliveredWorkspace, detectDeliveryReceipt, resolveSessionLog } from './scripts/session-locator.mjs';
import { verifyG1 } from './scripts/verify-g1.mjs';
import { graderInputSnapshot, stageM1Phase, stageTaskPhase } from './scripts/v3-fixtures.mjs';

const BENCH_DIR = dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = join(BENCH_DIR, 'scripts');
const DEFAULT_RUNS_DIR = join(BENCH_DIR, 'runs');

export function resolveHostRunsDir(explicitRuns, host) {
  if (explicitRuns) return resolve(explicitRuns);
  const h = host ? String(host).toLowerCase() : null;
  if (h === 'codex' || h === 'antigravity') {
    return join(DEFAULT_RUNS_DIR, h);
  }
  return DEFAULT_RUNS_DIR;
}

function runNodeScript(scriptName, args = []) {
  const scriptPath = join(SCRIPTS_DIR, scriptName);
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: BENCH_DIR,
    encoding: 'utf8',
    timeout: 600000,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

export function initFixtures(options = {}) {
  const root = resolve(options.root ?? DEFAULT_FIXTURE_ROOT);
  const args = ['--root', root, '--force'];
  if (options.tasks) {
    const t = Array.isArray(options.tasks) ? options.tasks.join(',') : String(options.tasks);
    if (t.trim()) args.push('--tasks', t.trim());
  }
  const res = runNodeScript('init-fixture.mjs', args);
  if (res.status !== 0) {
    throw new Error(`init-fixture failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout);
}

export function verifyOutcome(options = {}) {
  if (!options.task) throw new Error('verifyOutcome requires task');
  const spec = getTaskSpec(options.task, { root: options.root });
  if (!spec.verifiable) {
    return {
      schemaVersion: 2,
      verifiedAt: new Date().toISOString(),
      task: spec.task,
      target: null,
      passed: true,
      capabilityScore: 100,
      earnedScore: 100,
      maxScore: 100,
      criticalFailureCount: 0,
      checks: [{ id: 'G1_QA_DIRECT', weight: 100, earned: 100, pass: true, critical: false, description: 'Non-code Q&A task', detail: 'ok' }],
    };
  }
  const target = resolve(options.target ?? spec.targetPath);
  const args = ['--task', spec.task, '--target', target];
  if (options.phase !== undefined) args.push('--phase', String(options.phase));
  if (options.manifest) args.push('--manifest', resolve(options.manifest));
  if (options.jsonOut) args.push('--json-out', resolve(options.jsonOut));
  const res = runNodeScript('verify-outcome.mjs', args);
  if (!res.stdout.trim().startsWith('{')) {
    throw new Error(`verify-outcome failed: ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout);
}

export function scoreRun(options = {}) {
  const { generation, task } = options;
  if (!generation || !task) throw new Error('scoreRun requires generation and task');
  const resolved = resolveSessionLog(options);
  const args = [
    '--generation', generation,
    '--task', String(task).toUpperCase(),
    '--commander', resolved.commanderPath,
  ];
  if (resolved.brainDir) args.push('--brain-dir', resolved.brainDir);
  if (options.verify) args.push('--verify', resolve(options.verify));
  if (options.capabilityPass !== undefined && options.capabilityPass !== null) {
    args.push('--capability-pass', String(Boolean(options.capabilityPass)));
  }
  if (options.capabilityScore !== undefined && options.capabilityScore !== null) {
    args.push('--capability-score', String(Number(options.capabilityScore)));
  }
  if (options.baselineRecord && existsSync(resolve(options.baselineRecord))) {
    args.push('--baseline-record', resolve(options.baselineRecord));
  }
  if (options.baselinesDir) args.push('--baselines-dir', resolve(options.baselinesDir));
  if (options.isBaseline) args.push('--is-baseline');
  if (options.runs) args.push('--runs', resolve(options.runs));
  if (options.baseline) args.push('--baseline', options.baseline);
  if (options.deliveryDir) args.push('--delivery-dir', resolve(options.deliveryDir));
  if (options.notes) args.push('--notes', options.notes);
  if (options.out) args.push('--out', resolve(options.out));

  const res = runNodeScript('score-benchmark.mjs', args);
  if (res.status !== 0) {
    throw new Error(`score-benchmark failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout);
}

export function compareGenerations(options = {}) {
  const host = options.host ? String(options.host).toLowerCase() : null;
  if (!options.runs && !host) {
    // Refresh each host's isolated leaderboard independently
    const results = [];
    for (const h of ['codex', 'antigravity']) {
      const hDir = join(DEFAULT_RUNS_DIR, h);
      const bDir = resolveHostBaselinesDir(options.baselinesDir, h);
      if (!existsSync(hDir) && !existsSync(bDir)) continue;
      mkdirSync(hDir, { recursive: true });
      const outPath = join(hDir, 'leaderboard.md');
      const res = runNodeScript('compare-generations.mjs', ['--runs', hDir, '--baselines', bDir, '--host', h, '--out', outPath]);
      if (res.status === 0) results.push({ host: h, leaderboardPath: outPath, markdown: res.stdout });
    }
    if (results.length === 0) {
      throw new Error(`No scored runs found under ${join(DEFAULT_RUNS_DIR, 'codex')} or ${join(DEFAULT_RUNS_DIR, 'antigravity')}`);
    }
    return {
      leaderboardPath: results.map((r) => r.leaderboardPath).join(', '),
      markdown: results.map((r) => r.markdown).join('\n\n---\n\n'),
      byHost: results,
    };
  }
  const runsDir = resolveHostRunsDir(options.runs, host);
  const baselinesDir = resolveHostBaselinesDir(options.baselinesDir, host);
  const outPath = resolve(options.out ?? join(runsDir, 'leaderboard.md'));
  const args = ['--runs', runsDir, '--baselines', baselinesDir, '--out', outPath];
  if (host) args.push('--host', host);
  if (options.baseline) args.push('--baseline', options.baseline);
  if (options.prev) args.push('--prev', options.prev);
  if (options.candidate) args.push('--candidate', options.candidate);
  const res = runNodeScript('compare-generations.mjs', args);
  if (res.status !== 0) {
    throw new Error(`compare-generations failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return { leaderboardPath: outPath, markdown: res.stdout };
}

/**
 * Evaluate a no-plugin baseline run (G3, S1, M1, M2, L1) and save it permanently under:
 *   baselines/<host>/<model-slug>/
 * Automatically derives <model-slug> from the native transcript's exact commander model & effort.
 */
export function evaluateBaselineRun(options = {}) {
  if (!options.task) {
    throw new Error(`eval-baseline requires --task <${BASELINE_TASK_IDS.join('|')}>`);
  }
  const spec = getTaskSpec(options.task, { root: options.root, host: options.host, mode: 'baseline' });
  if (!BASELINE_TASK_IDS.includes(spec.task)) {
    throw new Error(`Task "${spec.task}" is a plugin-only guardrail. Baseline tasks are: ${BASELINE_TASK_IDS.join(', ')}`);
  }
  const resolvedLog = resolveSessionLog(options);
  const host = resolvedLog.detectedHost;
  const hostBaselinesDir = resolveHostBaselinesDir(options.baselinesDir, host);
  const deliveryDir = options.target ? resolve(options.target) : spec.targetPath;

  const scratchDir = mkdtempSync(join(tmpdir(), 'tb-baseline-eval-'));
  try {
    const tmpVerifyOut = join(scratchDir, `${spec.task}.verify.json`);
    const manifestPath = join(spec.fixtureRoot, 'fixture-manifest.json');
    const verifyResult = verifyOutcome({
      task: spec.task,
      phase: options.phase,
      target: deliveryDir,
      root: spec.fixtureRoot,
      manifest: existsSync(manifestPath) ? manifestPath : null,
      jsonOut: tmpVerifyOut,
    });

    const prelimScore = scoreRun({
      generation: 'baseline:pending',
      task: spec.task,
      commander: resolvedLog.commanderPath,
      brainDir: resolvedLog.brainDir,
      host,
      verify: tmpVerifyOut,
      isBaseline: true,
      deliveryDir,
      notes: options.notes ?? '',
    });

    const slug = options.slug
      ? String(options.slug).trim()
      : toBaselineSlug(prelimScore.models?.commander, `${host}-default`);
    const baselineDir = join(hostBaselinesDir, slug);
    mkdirSync(baselineDir, { recursive: true });

    const finalVerifyOut = join(baselineDir, `${spec.task}.verify.json`);
    const finalScoreOut = join(baselineDir, `${spec.task}.json`);
    const archivedHistory = archiveExistingScoreFiles(baselineDir, spec.task);
    cpSync(tmpVerifyOut, finalVerifyOut);

    const deliveryArchive = (options.archive !== false && deliveryDir && existsSync(deliveryDir))
      ? archiveDelivery({
        archiveRoot: options.archiveRoot,
        mode: 'baseline',
        host,
        slug,
        generation: `baseline:${slug}`,
        task: spec.task,
        deliveryDir,
        sessionLog: resolvedLog.commanderPath,
        scoreOut: finalScoreOut,
        verifyOut: finalVerifyOut,
        passed: prelimScore.capability?.passed,
        score: prelimScore.capability?.score,
        caseSummary: prelimScore.capability?.caseSummary ?? null,
      })
      : null;

    const finalRecord = {
      ...prelimScore,
      generation: `baseline:${slug}`,
      ...(deliveryArchive ? { deliveryArchive } : {}),
    };
    writeFileSync(finalScoreOut, `${JSON.stringify(finalRecord, null, 2)}\n`, 'utf8');
    const meta = writeBaselineMetadata(baselineDir, host, slug);

    // Reverse-order auto-matching: if plugin benchmark runs for the same (host, model, effort)
    // already exist under runs/<host>/, automatically backfill their baselineComparison and refresh leaderboard.md.
    const hostRunsDir = resolveHostRunsDir(options.runs, host);
    const backfilledRuns = backfillRunsWithBaseline({
      runsDir: hostRunsDir,
      host,
      baselineRecord: finalRecord,
    });
    let leaderboardPath = null;
    if (options.updateLeaderboard !== false && existsSync(hostRunsDir)) {
      try {
        const cmp = compareGenerations({ runs: hostRunsDir, baselinesDir: hostBaselinesDir, host });
        leaderboardPath = cmp.leaderboardPath;
      } catch {
        // Ignore if runs/<host>/ has no scored plugin runs yet
      }
    }

    const baselineBill = computeRecordHostBill(finalRecord, loadPricingConfig());
    return {
      host,
      slug,
      baselineDir,
      task: spec.task,
      commanderLog: resolvedLog.commanderPath,
      deliveryDir,
      ...(deliveryArchive ? { deliveryArchive } : {}),
      ...(archivedHistory ? { archivedHistory } : {}),
      verifyOut: finalVerifyOut,
      scoreOut: finalScoreOut,
      leaderboardPath,
      backfilledRuns,
      models: finalRecord.models,
      passed: finalRecord.capability?.passed,
      capabilityScore: finalRecord.capability?.score,
      caseSummary: finalRecord.capability?.caseSummary ?? null,
      commanderTurns: finalRecord.efficiency?.commanderTurns,
      wallClockDurationSec: finalRecord.efficiency?.wallClockDurationSec,
      commanderTokens: finalRecord.tokenUsage?.commanderTokens,
      hostUsd: baselineBill.hostUsd,
      missingPricingModels: baselineBill.missingModels,
      baselineStatus: {
        completedTasks: meta.completedTasks,
        missingTasks: meta.missingTasks,
        complete: meta.complete,
      },
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

function benchmarkDigest(flag, path) {
  const script = join(SCRIPTS_DIR, 'codex', 'run_state.py');
  const res = spawnSync('python', [script, flag, path], { encoding: 'utf8', timeout: 120000 });
  const digest = res.stdout?.trim();
  if (res.status !== 0 || !/^[a-f0-9]{64}$/u.test(digest ?? '')) {
    throw new Error(`Could not verify ${path}. ${res.error?.message ?? res.stderr?.trim() ?? ''}`);
  }
  return digest;
}

export function checkPlacement(spec, expected, settings) {
  const key = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
  const project = Object.entries(settings.projectOverrides ?? {}).find(([path]) => key(path) === key(spec.targetPath))?.[1];
  const actual = project?.isolation ?? settings.worker?.isolation ?? 'isolated';
  const sandbox = project?.sandboxMode ?? settings.execution?.sandboxMode ?? 'danger-full-access';
  if (!['shared', 'isolated'].includes(expected) || actual !== expected
    || (expected === 'isolated' && sandbox !== 'danger-full-access')) {
    throw new Error('Benchmark placement mismatch for ' + spec.targetPath + ': expected ' + expected + ', found ' + actual + '/' + sandbox);
  }
  return { task: spec.task, isolation: actual, sandbox };
}

function confirmedDelivery(log, spec, mode) {
  if (!['isolated', 'shared'].includes(mode)) throw new Error('Invalid benchmark isolation');
  const result = detectDeliveryReceipt(log.commanderPath, log.brainDir, spec.targetPath, mode);
  if (!result || realpathSync(result.path) !== realpathSync(spec.targetPath)) {
    throw new Error('No durable matching SOURCE delivery for ' + spec.task);
  }
  return result;
}

export function evaluateRun(options = {}) {
  const generation = options.generation ?? options.gen;
  if (!generation || !options.task) {
    throw new Error(`eval requires --gen <generation> and --task <${TASK_IDS.join('|')}>`);
  }
  const spec = getTaskSpec(options.task, { root: options.root, host: options.host });
  const resolvedLog = resolveSessionLog(options);
  const host = resolvedLog.detectedHost;
  const runsDir = resolveHostRunsDir(options.runs, host);
  const baselinesDir = resolveHostBaselinesDir(options.baselinesDir, host);
  const genDir = join(runsDir, generation);
  const verifyOut = join(genDir, `${spec.task}.verify.json`);
  const scoreOut = join(genDir, `${spec.task}.json`);

  const manifestPath = join(genDir, 'run.json');
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/u, '')) : null;
  if (manifest && (manifest.host !== host || manifest.mode !== 'plugin' || manifest.generation !== generation)) {
    throw new Error('Benchmark run manifest does not match this host, mode or generation');
  }
  const recordedCandidate = manifest?.host === host && manifest.mode === 'plugin'
    && /^[a-f0-9]{64}$/u.test(manifest.candidateSha256 ?? '') ? manifest.candidateSha256 : null;
  const suppliedCandidate = options.candidate ? benchmarkDigest('--candidate-sha256', resolve(options.candidate)) : null;
  if (recordedCandidate && suppliedCandidate && recordedCandidate !== suppliedCandidate) {
    throw new Error('The candidate archive does not match the recorded benchmark run');
  }
  const candidateSha256 = recordedCandidate ?? suppliedCandidate;
  const candidateFile = manifest?.candidateFile
    ?? (options.candidate ? basename(resolve(options.candidate)) : null);
  const strict = host === 'antigravity' && /^v?2\./u.test(generation) && (spec.autoDetectWorktree || spec.task === 'G3');
  const mode = options.isolation ?? manifest?.isolation ?? 'isolated';
  if (strict && (manifest?.isolation && manifest.isolation !== mode || options.target || options.deliveryTaskId)) {
    throw new Error('Cannot override TaskBridge delivery identity, mode or target');
  }
  const delivery = strict ? confirmedDelivery(resolvedLog, spec, mode) : !options.target && spec.autoDetectWorktree
    ? detectDeliveryReceipt(resolvedLog.commanderPath, resolvedLog.brainDir, spec.targetPath) : null;
  if (!options.target && spec.autoDetectWorktree && !delivery) {
    throw new Error('No review-confirmed delivery found for this source. Supply the verified delivery path with --target.');
  }
  const pinDelivery = strict || spec.autoDetectWorktree || options.deliverySnapshot !== undefined;
  let deliveryDir = options.target ? resolve(options.target) : delivery?.path ?? spec.targetPath;
  if (pinDelivery) deliveryDir = realpathSync(deliveryDir);
  const gitSnapshot = options.deliverySnapshot !== undefined ? benchmarkDigest('--snapshot', deliveryDir) : null;
  if (gitSnapshot !== null && gitSnapshot !== options.deliverySnapshot) {
    throw new Error('The delivery snapshot no longer matches the run receipt');
  }
  const inputSnapshot = pinDelivery ? graderInputSnapshot(deliveryDir) : null;
  const evidence = {
    ...(candidateSha256 ? { candidateSha256, benchmarkRunId: recordedCandidate ? manifest.runId ?? null : null } : {}),
    ...(candidateFile ? { candidateFile } : {}),
    ...(inputSnapshot ? { deliveryEvidence: {
      ...(strict ? { isolation: mode, connectionId: delivery.connectionId } : {}),
      taskId: options.deliveryTaskId ?? delivery?.taskId ?? null,
      path: deliveryDir, snapshot: gitSnapshot ?? inputSnapshot,
      snapshotKind: gitSnapshot ? 'git' : 'grader-files',
      ...(gitSnapshot ? { graderInputSnapshot: inputSnapshot } : {}),
      ...(delivery?.candidate ? { taskbridgeCandidate: delivery.candidate } : {}),
    } } : {}),
  };

  let verifyResult = null;
  if (spec.task === 'G1') {
    verifyResult = verifyG1(resolvedLog.commanderPath, options.root);
  } else if (spec.verifiable) {
    const fixtureManifestPath = join(spec.fixtureRoot, 'fixture-manifest.json');
    verifyResult = verifyOutcome({
      task: spec.task,
      phase: options.phase,
      target: deliveryDir,
      root: spec.fixtureRoot,
      manifest: existsSync(fixtureManifestPath) ? fixtureManifestPath : null,
    });
  }
  if ((inputSnapshot && graderInputSnapshot(deliveryDir) !== inputSnapshot)
    || (gitSnapshot && benchmarkDigest('--snapshot', deliveryDir) !== gitSnapshot)) {
    throw new Error('The delivery changed during verification');
  }
  mkdirSync(genDir, { recursive: true });
  const archivedHistory = archiveExistingScoreFiles(genDir, spec.task);
  if (verifyResult) {
    writeFileSync(verifyOut, `${JSON.stringify({ ...verifyResult, ...evidence }, null, 2)}\n`, 'utf8');
  }

  const scoreResult = scoreRun({
    generation,
    task: spec.task,
    commander: resolvedLog.commanderPath,
    brainDir: resolvedLog.brainDir,
    host,
    verify: verifyResult ? verifyOut : null,
    capabilityPass: verifyResult ? undefined : true,
    capabilityScore: verifyResult ? undefined : 100,
    runs: runsDir,
    baselinesDir,
    baseline: options.baseline,
    deliveryDir,
    notes: options.notes ?? '',
    out: scoreOut,
  });

  const deliveryArchive = (options.archive !== false && spec.verifiable && deliveryDir && existsSync(deliveryDir))
    ? archiveDelivery({
      archiveRoot: options.archiveRoot,
      mode: 'plugin',
      host,
      generation,
      task: spec.task,
      deliveryDir,
      candidateFile,
      candidatePath: options.candidate ? resolve(options.candidate) : null,
      candidateSha256,
      sessionLog: resolvedLog.commanderPath,
      scoreOut,
      verifyOut: verifyResult ? verifyOut : null,
      passed: scoreResult.capability?.passed,
      score: scoreResult.capability?.score,
      caseSummary: scoreResult.capability?.caseSummary ?? null,
    })
    : null;

  const extraFields = {
    ...evidence,
    ...(deliveryArchive ? { deliveryArchive } : {}),
  };
  if (Object.keys(extraFields).length > 0) {
    const scored = JSON.parse(readFileSync(scoreOut, 'utf8').replace(/^\uFEFF/u, ''));
    writeFileSync(scoreOut, `${JSON.stringify({ ...scored, ...extraFields }, null, 2)}\n`, 'utf8');
    if (verifyResult && deliveryArchive) {
      writeFileSync(verifyOut, `${JSON.stringify({ ...verifyResult, ...extraFields }, null, 2)}\n`, 'utf8');
    }
  }

  if (!existsSync(manifestPath)) {
    writeFileSync(manifestPath, `${JSON.stringify({
      host,
      suite: 'generational-outcome-v3',
      mode: 'plugin',
      generation,
      releaseVersion: extractReleaseFamily(generation),
      candidateFile,
      candidateSha256: candidateSha256 ?? null,
      createdAt: new Date().toISOString(),
    }, null, 2)}\n`, 'utf8');
  } else if (host === 'antigravity' && manifest && !manifest.candidateSha256 && candidateSha256) {
    writeFileSync(manifestPath, `${JSON.stringify({
      ...manifest,
      candidateFile: manifest.candidateFile ?? candidateFile,
      candidateSha256,
      updatedAt: new Date().toISOString(),
    }, null, 2)}\n`, 'utf8');
  }

  let leaderboardPath = null;
  if (options.updateLeaderboard !== false) {
    const cmp = compareGenerations({ runs: runsDir, baselinesDir, host, baseline: options.baseline });
    leaderboardPath = cmp.leaderboardPath;
  }

  const runBill = computeRecordHostBill(scoreResult, loadPricingConfig());
  return {
    generation,
    task: spec.task,
    host,
    commanderLog: resolvedLog.commanderPath,
    deliveryDir,
    ...extraFields,
    ...(archivedHistory ? { archivedHistory } : {}),
    verifyOut: verifyResult ? verifyOut : null,
    scoreOut,
    leaderboardPath,
    models: scoreResult.models,
    passed: scoreResult.capability?.passed,
    capabilityScore: scoreResult.capability?.score,
    caseSummary: scoreResult.capability?.caseSummary ?? null,
    commanderTurns: scoreResult.efficiency?.commanderTurns,
    auxiliaryTurns: scoreResult.efficiency?.auxiliaryTurns,
    wallClockDurationSec: scoreResult.efficiency?.wallClockDurationSec,
    commanderTokens: scoreResult.tokenUsage?.commanderTokens,
    auxiliaryTokens: scoreResult.tokenUsage?.auxiliaryTokens,
    hostUsd: runBill.hostUsd,
    commanderUsd: runBill.commanderUsd,
    auxiliaryUsd: runBill.auxiliaryUsd,
    missingPricingModels: runBill.missingModels,
    ...(scoreResult.tokenUsage?.workflowCoverage ? { workflowCoverage: scoreResult.tokenUsage.workflowCoverage } : {}),
    ...(scoreResult.tokenUsage?.workerUsageCoverage ? {
      workerUsageCoverage: scoreResult.tokenUsage.workerUsageCoverage,
      workerTokens: scoreResult.tokenUsage.workerTokens,
      totalRunTokens: scoreResult.tokenUsage.totalRunTokens,
    } : {}),
    matchedBaseline: scoreResult.baselineComparison?.baselineGeneration ?? null,
    baselineComparison: scoreResult.baselineComparison,
  };
}

function parseFlags(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      opts[key] = true;
    } else {
      opts[key] = argv[++i];
    }
  }
  return opts;
}

function printHelp() {
  console.log([
    'TaskBridge General Benchmark v3 — Unified Cross-Host CLI (Antigravity / Codex / Baseline)',
    '',
    'Usage:',
    '  node bench.mjs list          [--root <dir>] [--json]',
    '  node bench.mjs baselines     [--host codex|antigravity] [--json]',
    '  node bench.mjs init          [--root <dir>] [--tasks <G2,G3,S1,M1,M2,L1>]',
    '  node bench.mjs prompt        --task <G1..L1> [--host codex|antigravity] [--mode plugin|baseline] [--phase 1|2|3] [--stage] [--target <dir>] [--root <dir>] [--json]',
    '  node bench.mjs stage         --task M1 --phase <1|2|3> [--target <dir>] [--root <dir>]',
    '  node bench.mjs verify        --task <G2..L1> [--phase 1|2|3] [--target <dir>] [--root <dir>] [--json-out <file>]',
    '  node bench.mjs eval-baseline --task <G3|S1|M1|M2|L1> [--phase 1|2|3] [--host antigravity|codex] [--session <id|latest>] [--commander <jsonl>] [--target <dir>] [--root <dir>] [--slug <model-slug>] [--archive-root <dir>] [--no-archive]',
    '  node bench.mjs eval          --gen <ver> --task <G1..L1> [--phase 1|2|3] [--host antigravity|codex] [--session <id|latest>] [--target <dir>] [--candidate <tgz>] [--root <dir>] [--archive-root <dir>] [--no-archive]',
    '  node bench.mjs report        --host codex --gen <ver> [--runs <dir>] [--baselines <dir>] [--baseline <slug>]',
    '  node bench.mjs compare       [--host codex|antigravity] [--runs <dir>] [--baselines <dir>] [--baseline <slug>] [--prev <gen> --candidate <gen>] [--out <file>]',
    '',
    `Plugin Tasks (7):   ${TASK_IDS.join(', ')}`,
    `Baseline Tasks (5): ${BASELINE_TASK_IDS.join(', ')}`,
    'Frozen baselines:   baselines/codex/<model-slug>/ and baselines/antigravity/<model-slug>/',
    'Plugin runs:        runs/codex/<gen>/ and runs/antigravity/<gen>/',
    `Delivery archive:   ${DEFAULT_ARCHIVE_ROOT}`,
  ].join('\n'));
}

function main(argv = process.argv.slice(2)) {
  const sub = (argv[0] ?? 'help').toLowerCase();
  const flags = parseFlags(argv.slice(1));

  if (sub === 'help' || sub === '--help' || sub === '-h') {
    printHelp();
    return;
  }

  if (sub === 'list') {
    const items = listTasks({ root: flags.root });
    if (flags.json) {
      console.log(JSON.stringify(items, null, 2));
      return;
    }
    for (const item of items) {
      console.log(`${item.task.padEnd(3)} [${item.tier.padEnd(9)}] | ${item.title}\n    | Target: ${item.targetPath ?? '(N/A — chat only)'}`);
    }
    return;
  }

  if (sub === 'baselines') {
    const entries = listBaselines({ baselinesDir: flags.baselines ?? flags['baselines-dir'], host: flags.host })
      .map(({ records, ...rest }) => rest);
    if (flags.json) {
      console.log(JSON.stringify(entries, null, 2));
      return;
    }
    if (entries.length === 0) {
      console.log('No frozen baselines recorded yet under baselines/codex/ or baselines/antigravity/.');
      return;
    }
    for (const e of entries) {
      const status = e.complete ? 'COMPLETE (5/5)' : `INCOMPLETE (${e.completedTasks.length}/5, missing: ${e.missingTasks.join(', ')})`;
      console.log(`[${e.host}] ${e.slug} | ${status}\n    | Models: ${e.commanderModels.join(', ') || '(unknown)'}\n    | Dir: ${e.dir}`);
    }
    return;
  }

  if (sub === 'eval-baseline') {
    const res = evaluateBaselineRun({
      task: flags.task,
      phase: flags.phase !== undefined ? Number(flags.phase) : undefined,
      host: flags.host,
      session: flags.session,
      commander: flags.commander,
      brainDir: flags['brain-dir'],
      codexHome: flags['codex-home'],
      target: flags.target,
      root: flags.root,
      runs: flags.runs,
      baselinesDir: flags.baselines ?? flags['baselines-dir'],
      slug: flags.slug,
      notes: flags.notes,
      archiveRoot: flags['archive-root'],
      archive: flags['no-archive'] ? false : true,
      updateLeaderboard: flags['no-leaderboard'] ? false : true,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.passed ? 0 : 1;
    return;
  }

  if (sub === 'check-placement' || sub === 'check-delivery') {
    const spec = getTaskSpec(flags.task, { root: flags.root, host: 'antigravity' });
    const file = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'data', 'dsh-delegate', 'settings.json');
    const result = sub === 'check-placement'
      ? checkPlacement(spec, flags.isolation, JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, '')))
      : confirmedDelivery(resolveSessionLog({ host: 'antigravity', session: flags.session }), spec, flags.isolation);
    console.log(JSON.stringify(result));
    return;
  }
  if (sub === 'init') {
    const manifest = initFixtures({ root: flags.root, tasks: flags.tasks });
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }

  if (sub === 'stage') {
    const spec = getTaskSpec(flags.task ?? 'M1', { root: flags.root });
    if ((spec.phases ?? 1) <= 1) {
      throw new Error(`Task "${spec.task}" is single-phase and does not support stage (multi-phase task: M1)`);
    }
    const target = resolve(flags.target ?? spec.targetPath);
    const res = stageTaskPhase(spec.task, target, flags.phase ?? 2);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === 'prompt') {
    if (!flags.task) throw new Error(`prompt requires --task <${TASK_IDS.join('|')}>`);
    const spec = getTaskSpec(flags.task, {
      root: flags.root,
      mode: flags.mode ?? 'plugin',
      host: flags.host,
      phase: flags.phase !== undefined ? Number(flags.phase) : undefined,
    });
    if (flags.stage && (spec.phases ?? 1) > 1 && spec.phase) {
      stageTaskPhase(spec.task, resolve(flags.target ?? spec.targetPath), spec.phase);
    }
    if (flags.json) {
      console.log(JSON.stringify(spec, null, 2));
    } else {
      console.log(spec.prompt);
    }
    return;
  }

  if (sub === 'verify') {
    const res = verifyOutcome({
      task: flags.task,
      phase: flags.phase !== undefined ? Number(flags.phase) : undefined,
      target: flags.target,
      root: flags.root,
      manifest: flags.manifest,
      jsonOut: flags['json-out'],
    });
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.passed ? 0 : 1;
    return;
  }

  if (sub === 'score') {
    const res = scoreRun({
      generation: flags.gen ?? flags.generation,
      task: flags.task,
      host: flags.host,
      session: flags.session,
      commander: flags.commander,
      brainDir: flags['brain-dir'],
      codexHome: flags['codex-home'],
      verify: flags.verify,
      capabilityPass: flags['capability-pass'] !== undefined ? flags['capability-pass'] === 'true' : undefined,
      capabilityScore: flags['capability-score'] !== undefined ? Number(flags['capability-score']) : undefined,
      baselineRecord: flags['baseline-record'],
      runs: flags.runs,
      baseline: flags.baseline,
      deliveryDir: flags['delivery-dir'] ?? flags.target,
      notes: flags.notes,
      out: flags.out,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === 'eval') {
    const res = evaluateRun({
      generation: flags.gen ?? flags.generation,
      task: flags.task,
      phase: flags.phase !== undefined ? Number(flags.phase) : undefined,
      host: flags.host,
      session: flags.session,
      commander: flags.commander,
      brainDir: flags['brain-dir'],
      codexHome: flags['codex-home'],
      target: flags.target,
      candidate: flags.candidate,
      deliverySnapshot: flags['delivery-snapshot'],
      isolation: flags.isolation,
      deliveryTaskId: flags['delivery-task-id'],
      root: flags.root,
      runs: flags.runs,
      baselinesDir: flags.baselines ?? flags['baselines-dir'],
      baseline: flags.baseline,
      notes: flags.notes,
      archiveRoot: flags['archive-root'],
      archive: flags['no-archive'] ? false : true,
      updateLeaderboard: flags['no-leaderboard'] ? false : true,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = res.passed ? 0 : 1;
    return;
  }

  if (sub === 'report') {
    const generation = flags.gen ?? flags.generation;
    if (flags.host !== 'codex' || !generation) throw new Error('report requires --host codex --gen <generation>');
    const result = writeCodexBaselineReport({
      runsDir: resolveHostRunsDir(flags.runs, 'codex'),
      baselinesDir: resolveHostBaselinesDir(flags.baselines ?? flags['baselines-dir'], 'codex'),
      generation,
      baseline: flags.baseline,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (sub === 'compare') {
    const res = compareGenerations({
      host: flags.host,
      runs: flags.runs,
      baselinesDir: flags.baselines ?? flags['baselines-dir'],
      baseline: flags.baseline,
      prev: flags.prev,
      candidate: flags.candidate,
      out: flags.out,
    });
    console.log(res.markdown);
    return;
  }

  throw new Error(`Unknown subcommand "${sub}". Run "node bench.mjs --help" for usage.`);
}

export {
  DEFAULT_FIXTURE_ROOT,
  DEFAULT_ARCHIVE_ROOT,
  DEFAULT_BASELINES_DIR,
  BASELINE_TASK_IDS,
  TASK_IDS,
  getTaskSpec,
  listTasks,
  listBaselines,
  stageM1Phase,
  stageTaskPhase,
  resolveSessionLog,
  detectDeliveredWorkspace,
};

function canonicalEntryPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isMain = process.argv[1]
  && canonicalEntryPath(process.argv[1]).toLowerCase() === canonicalEntryPath(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err.message ?? err}`);
    process.exit(1);
  }
}
