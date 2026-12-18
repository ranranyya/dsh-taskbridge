// Regression tests for 2.0.0-test8 review payload slimming, dynamic patch pagination,
// and Antigravity on-demand rules-reference lifecycle.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MAX_PATCH_PAGE_JSON_CHARS,
  MAX_PATCH_PAGE_UTF8_BYTES,
  paginatePatchText,
} from '../src/workspace/placement/review-diff.js';
import { MAX_TOOL_TEXT_CHARS, createMcpServer } from '../src/mcp/server.js';
import {
  ANTIGRAVITY_PLUGIN_NAME,
  readAntigravityStatus,
  refreshManagedAntigravityPlugin,
  runAntigravityAction,
  useDirectoryClassifier,
} from '../src/antigravity/installer.js';

function makeRealisticIsolatedTask(patchText, { multiTurnUsage = false } = {}) {
  const summary = 'npm run pre-commit passed: typecheck clean; tests 856 pass / 0 fail / 0 skipped.';
  const usage = multiTurnUsage
    ? {
      inputTokens: 12000,
      outputTokens: 3000,
      totalTokens: 15000,
      cacheReadTokens: 0,
      delta: { inputTokens: 12000, outputTokens: 3000, totalTokens: 15000, cacheReadTokens: 0 },
      cumulative: { inputTokens: 90000, outputTokens: 40000, totalTokens: 1900000, cacheReadTokens: 1770000 },
      cumulativeComplete: true,
    }
    : {
      inputTokens: 89879,
      outputTokens: 41254,
      totalTokens: 1965885,
      cacheReadTokens: 1834752,
      delta: { inputTokens: 89879, outputTokens: 41254, totalTokens: 1965885, cacheReadTokens: 1834752 },
      cumulative: { inputTokens: 89879, outputTokens: 41254, totalTokens: 1965885, cacheReadTokens: 1834752 },
      cumulativeComplete: true,
    };
  const sharedDiffSummary = {
    status: 'captured',
    before: '8'.repeat(64),
    after: '2'.repeat(64),
    headChanged: false,
    fileCount: 2,
    files: ['src/pattern.ts', 'test/alternative-weekdays.test.ts'],
    truncated: false,
  };
  return {
    taskId: 'task-s1-isolated',
    state: 'awaiting-host-review',
    title: 'Fix alternativeWeekdays wrapping weekday ranges',
    phase: 'awaiting-host-review',
    createdAt: 1797572425129,
    startedAt: 1797572427374,
    endedAt: 1797572933029,
    sourcePath: '/repo/croner-s1',
    workspacePath: '/slots/d067322a/slot-1',
    executionWorkspacePath: '/slots/d067322a/slot-1',
    isolation: 'isolated',
    placement: {
      mode: 'isolated',
      repoKey: 'd067322a45081cc0',
      storePath: '/slots/d067322a/store.git',
      slotId: 'slot-1',
      slotPath: '/slots/d067322a/slot-1',
      slotGeneration: 1,
      base: 'a'.repeat(40),
      sourceHead: 'a'.repeat(40),
      sourceBaselineDigest: null,
      candidateCommit: 'b'.repeat(40),
      sensitiveTouched: [],
      unsupportedPaths: [],
      snapshotSkipped: [],
      carriedTouched: [],
      carryPaths: [],
      reverifyOnSourceDrift: false,
      carriedDigests: {},
      envSetupRequired: false,
      envSetupReason: 'first-use',
      envSetupStatus: 'ready',
      envSetupNote: '正在隔离区建立环境（仅首次）',
      changedLockFiles: [],
      pendingLockDigests: {},
      boundaryViolations: [],
      boundaryWarnings: [],
      promotion: null,
      candidateDigest: '2'.repeat(64),
    },
    connectionId: 'local-mcp:antigravity',
    grantId: null,
    authorization: '••••••••',
    effective: {
      worker: { providerId: 'ao', model: 'm', reasoningEffort: 'high', isolation: 'isolated', timeoutSeconds: 1800 },
      monitoring: { selfCheckSeconds: 600, attentionSeconds: 2400, repeatFailureThreshold: 3 },
      isolation: { maxSlotsPerRepo: 2, carryPaths: [], maxUntrackedFileBytes: 20971520 },
      provenance: { projectPath: '/repo/croner-s1', applied: [] },
    },
    route: { providerId: 'ao', providerRoute: 'ao', model: 'm', reasoningEffort: 'high' },
    baseline: { head: 'a'.repeat(40), dirtyBaseline: false, preexistingChanges: 0, preexistingPaths: [] },
    diff: {
      head: 'a'.repeat(40),
      baseHead: 'a'.repeat(40),
      candidateCommit: 'b'.repeat(40),
      dirtyBaseline: false,
      preexistingChanges: 0,
      files: [
        { code: 'M', path: 'src/pattern.ts', from: null, status: 'modified', sensitive: false },
        { code: 'M', path: 'test/alternative-weekdays.test.ts', from: null, status: 'modified', sensitive: false },
      ],
      fileCount: 2,
      truncatedFiles: false,
      changes: [
        { added: '67', removed: '9', path: 'src/pattern.ts', from: null },
        { added: '304', removed: '0', path: 'test/alternative-weekdays.test.ts', from: null },
      ],
      sensitivePaths: [],
      sensitiveTouchedCount: 0,
      sensitiveContentWithheld: true,
      patchWithheld: false,
      patchText,
      patchTruncated: false,
      patchBytes: Buffer.byteLength(patchText, 'utf8'),
      capturedAt: 1797572933026,
      incremental: { ...sharedDiffSummary },
      cumulative: { ...sharedDiffSummary },
      candidate: { digest: '2'.repeat(64), commit: 'b'.repeat(40) },
    },
    execution: {
      workspacePath: '/slots/d067322a/slot-1',
      outcome: 'completed',
      text: '已完成任务并提交交付报告。'.repeat(60),
      finalText: '已完成任务并提交交付报告。'.repeat(60),
      reasoningOnly: false,
      usage,
      turnEnd: { reason: 'completed' },
      agentId: 'sess-s1-1',
      sessionId: 'sess-s1-1',
      selection: { provider: 'ao', model: 'm', reasoningEffort: 'high', applied: true },
      maxTokens: 32768,
      outputBudget: { requestedMaxTokens: 32768, effectiveMaxTokens: 128000, confirmed: true, source: 'provider-default' },
      conversation: { kind: 'new', continuedFromTaskId: null, reused: false, workspaceId: 'ws-s1', sessionId: 'sess-s1-1', workspacePath: '/slots/d067322a/slot-1' },
      verification: { status: 'passed', editsObserved: 0, testRuns: 3, lastTestExitCode: 0, gateRetries: 0 },
      handoff: { source: 'tool', summary, problems: [], needsHostDecision: [] },
      cancelCause: null,
      error: null,
      team: { requested: true, implicit: true, supported: true, applied: true, enabled: true, reason: null },
    },
    conversation: { kind: 'new', continuedFromTaskId: null, reused: false, workspaceId: 'ws-s1', sessionId: 'sess-s1-1', workspacePath: '/slots/d067322a/slot-1' },
    continueFromTaskId: null,
    goalDescription: 'Fix alternativeWeekdays wrapping weekday ranges.',
    error: null,
    cancelledBy: null,
    permission: {
      bridged: false,
      waiting: false,
      pending: null,
      evidence: [],
      summary: { readAllowed: 0, policyAllowed: 0, policyRejected: 0, taskCommandReused: 0, commanderDecided: 0 },
      pausedExecutionMs: 0,
      standingSandboxMode: 'danger-full-access',
    },
    question: { bridged: false, waiting: false, pending: null, evidence: [], pausedExecutionMs: 0, grantsAccess: false },
    agentTeams: true,
    agentTeamsOrigin: 'settings-default',
    team: { requested: true, implicit: true, supported: true, applied: true, enabled: true, reason: null },
    activity: {
      lastActivityAt: 1797572930533,
      idleForMs: 2496,
      waitingOn: 'idle',
      events: 185,
      activityEvents: 113,
      kinds: { 'assistant-message': 25, 'model-step': 26, unrelated: 43 },
      progressCheck: { thresholdSeconds: 2400, state: 'awaiting-host-review', phase: 'awaiting-host-review', padding: 'p'.repeat(400) },
    },
    scopeEvaluation: {
      mode: 'manual-review-only',
      checked: false,
      passed: null,
      blocking: false,
      status: 'manual_only',
      label: '仅人工核对范围',
      revision: null,
      violations: [],
      manualReviewReasons: [],
      ambiguousDirtyPaths: [],
    },
    decisions: { blocked: false, corrupted: false, openCount: 0, unknownCount: 0, totalCount: 0, items: [] },
    hostAcceptance: null,
    reviewPersistence: { state: 'none', decision: null, accepted: false, durable: false, pending: false, startedAt: null, confirmedAt: null, retryable: false, error: null },
    selfApproved: false,
  };
}

test('paginatePatchText uses dynamic 12 KB JSON/UTF-8 budgets, reports totalPages/totalChars, and preserves surrogate pairs', () => {
  // 1. Empty patch
  assert.deepEqual(paginatePatchText('', 0), { patchText: '', totalPages: 1, totalChars: 0, nextPage: null });

  // 2. Medium ASCII diff (16,475 chars like S1) splits into 2 pages instead of 6
  const asciiDiff = '+const line = "abc";\n'.repeat(784) + 'end';
  assert.ok(asciiDiff.length > 16_000 && asciiDiff.length < 17_000);
  const p0 = paginatePatchText(asciiDiff, 0);
  assert.equal(p0.totalPages, 2);
  assert.equal(p0.totalChars, asciiDiff.length);
  assert.equal(p0.nextPage, 1);
  assert.ok(JSON.stringify(p0.patchText).length - 2 <= MAX_PATCH_PAGE_JSON_CHARS);
  const p1 = paginatePatchText(asciiDiff, 1);
  assert.equal(p1.totalPages, 2);
  assert.equal(p1.nextPage, null);
  assert.equal(p0.patchText + p1.patchText, asciiDiff);
  assert.equal(paginatePatchText(asciiDiff, 2).patchText, '');

  // 3. Worst-case JSON escaping (control characters expand 6x to \u0000) stays strictly within JSON char budget
  const worstCase = '\u0000'.repeat(4500);
  let rebuilt = '';
  let page = 0;
  while (true) {
    const slice = paginatePatchText(worstCase, page);
    assert.ok(JSON.stringify(slice.patchText).length - 2 <= MAX_PATCH_PAGE_JSON_CHARS);
    rebuilt += slice.patchText;
    if (slice.nextPage === null) break;
    page = slice.nextPage;
  }
  assert.equal(rebuilt, worstCase);
  assert.equal(page + 1, 3);

  // 4. Astral emoji + CJK never splits UTF-16 surrogate pairs and stays within UTF-8 byte budget
  const unicode = '中文😀'.repeat(2400);
  let rebuiltUnicode = '';
  let uPage = 0;
  let uTotalPages = 0;
  while (true) {
    const slice = paginatePatchText(unicode, uPage);
    uTotalPages = slice.totalPages;
    assert.ok(Buffer.byteLength(slice.patchText, 'utf8') <= MAX_PATCH_PAGE_UTF8_BYTES);
    assert.equal(slice.patchText.isWellFormed(), true, 'surrogate pair must stay intact');
    rebuiltUnicode += slice.patchText;
    if (slice.nextPage === null) break;
    uPage = slice.nextPage;
  }
  assert.equal(rebuiltUnicode, unicode);
  assert.equal(uTotalPages, 2);
});

test('delegate_result delivers a 16.5 KB isolated diff intact in one call under compact:true and auto-compacts non-compact overflow before zeroing patchText', async () => {
  const mediumPatch = `diff --git a/src/pattern.ts b/src/pattern.ts\n${'+const x = 1;\n'.repeat(1150)}`;
  assert.ok(mediumPatch.length > 16_000 && mediumPatch.length < 16_500);

  let taskFactory = () => makeRealisticIsolatedTask(mediumPatch);
  const server = createMcpServer({
    callExecution: async () => ({ ok: true, task: taskFactory() }),
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

  // 1. Explicit { compact: true, includeDiff: true }: metadata is slimmed (~2 KB), full 16.5 KB patch fits whole in 1 call
  const compactReply = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-s1-isolated', compact: true, includeDiff: true } },
  });
  assert.notEqual(compactReply.result.isError, true);
  const compactRaw = compactReply.result.content[0].text;
  assert.ok(compactRaw.length <= MAX_TOOL_TEXT_CHARS, `expected <= ${MAX_TOOL_TEXT_CHARS}, got ${compactRaw.length}`);
  const compactBody = JSON.parse(compactRaw);
  assert.equal(compactBody.truncation, undefined, 'full patch must fit without truncation');
  assert.equal(compactBody.task.diff.patchText, mediumPatch);
  assert.equal(compactBody.task.diff.cumulative, undefined, 'identical cumulative summary is deduplicated');
  assert.equal(compactBody.task.diff.incremental.fileCount, 2);
  assert.equal(compactBody.task.diff.candidate.digest, '2'.repeat(64));
  assert.equal(compactBody.task.placement.mode, 'isolated');
  assert.equal(compactBody.task.placement.candidateDigest, undefined, 'duplicate digest omitted from placement when present in diff');
  assert.equal(compactBody.task.placement.envSetupNote, undefined);
  assert.equal(compactBody.task.placement.storePath, undefined);
  assert.equal(compactBody.task.execution.selection, undefined);
  assert.equal(compactBody.task.execution.outputBudget, undefined);
  assert.equal(compactBody.task.execution.usage.delta, undefined, 'identical single-turn delta is deduplicated');
  assert.equal(compactBody.task.execution.usage.totalTokens, 1965885);
  assert.equal(compactBody.task.permission.summary, undefined, 'all-zero non-bridged permission summary omitted');
  assert.equal(compactBody.task.delivery.handoff.summary.includes('856 pass'), true);

  // 2. Even if caller forgets compact:true, auto-compact rescues the 16.5 KB diff instead of wiping patchText to 0 chars
  const autoReply = await server.handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-s1-isolated', includeDiff: true } },
  });
  const autoRaw = autoReply.result.content[0].text;
  assert.ok(autoRaw.length <= MAX_TOOL_TEXT_CHARS);
  const autoBody = JSON.parse(autoRaw);
  assert.equal(autoBody.truncation, undefined);
  assert.equal(autoBody.task.detailsOmitted, true);
  assert.equal(autoBody.task.diff.patchText, mediumPatch);

  // 3. Multi-turn continuation preserves distinct delta and cumulative usage under compact:true
  taskFactory = () => makeRealisticIsolatedTask('diff --git a/a b/a\n+ok\n', { multiTurnUsage: true });
  const multiReply = await server.handle({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-s1-isolated', compact: true, includeDiff: true } },
  });
  const multiBody = JSON.parse(multiReply.result.content[0].text);
  assert.equal(multiBody.task.execution.usage.cumulative.totalTokens, 1900000);

  // 4. Truly huge diff (> 20 KB even after compacting) still truncates structurally via boundedJson
  taskFactory = () => makeRealisticIsolatedTask('+'.repeat(40_000));
  const hugeReply = await server.handle({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-s1-isolated', includeDiff: true } },
  });
  const hugeBody = JSON.parse(hugeReply.result.content[0].text);
  assert.equal(hugeBody.truncation?.truncated, true);
  assert.equal(hugeBody.task.diff.patchTruncated, true);
});

test('Antigravity installer manages rules-reference.md across install, upgrade backfill, user-edit preservation, and remove', async () => {
  const root = mkdtempSync(join(tmpdir(), 'taskbridge-agy-ref-'));
  const agyHome = join(root, '.gemini', 'config');
  const dshHome = join(root, '.dsh');
  mkdirSync(agyHome, { recursive: true });
  mkdirSync(dshHome, { recursive: true });
  const env = { ANTIGRAVITY_CONFIG_DIR: agyHome, DSH_HOME: dshHome, DSH_DELEGATE_DISCOVERY_FILE: '' };
  useDirectoryClassifier(async (paths) => {
    const kinds = new Map();
    for (const p of paths) {
      let info = null;
      try { info = lstatSync(p); } catch { info = null; }
      if (info === null) kinds.set(p, 'missing');
      else if (info.isSymbolicLink()) kinds.set(p, 'link');
      else if (info.isDirectory()) kinds.set(p, 'directory');
      else kinds.set(p, 'other');
    }
    return kinds;
  });
  try {
    const installed = await runAntigravityAction('install', { antigravityHome: agyHome, env, version: '2.0.0-test8' });
    assert.equal(installed.status.ready, true);
    const refPath = join(agyHome, 'plugins', ANTIGRAVITY_PLUGIN_NAME, 'skills', 'dsh-taskbridge', 'rules-reference.md');
    assert.equal(existsSync(refPath), true);
    assert.match(readFileSync(refPath, 'utf8'), /Antigravity 按需参考手册/u);

    // Simulate pre-reference upgrade: delete rules-reference.md and run startup refresh
    unlinkSync(refPath);
    const statusBefore = await readAntigravityStatus({ antigravityHome: agyHome, env, version: '2.0.0-test8' });
    assert.equal(statusBefore.plugin.state, 'outdated');
    const refreshed = await refreshManagedAntigravityPlugin({ antigravityHome: agyHome, env, version: '2.0.0-test8' });
    assert.ok(refreshed.changed.includes('plugin'));
    assert.equal(existsSync(refPath), true);

    // Preserve user edits to rules-reference.md
    const customRef = `${readFileSync(refPath, 'utf8')}\n# operator note\n`;
    writeFileSync(refPath, customRef);
    const modifiedStatus = await readAntigravityStatus({ antigravityHome: agyHome, env, version: '2.0.0-test8' });
    assert.equal(modifiedStatus.plugin.state, 'modified');
    const kept = await refreshManagedAntigravityPlugin({ antigravityHome: agyHome, env, version: '2.0.0-test9' });
    assert.equal(readFileSync(refPath, 'utf8'), customRef);
    assert.ok(kept.refused.some((r) => r.code === 'PLUGIN_USER_MODIFIED'));

    // Restoring managed content allows clean removal
    const orig = readFileSync(join(process.cwd(), 'integrations', 'targets', 'antigravity', 'skills', 'dsh-taskbridge', 'rules-reference.md'), 'utf8');
    writeFileSync(refPath, orig);
    await runAntigravityAction('install', { antigravityHome: agyHome, env, version: '2.0.0-test9' });
    const removed = await runAntigravityAction('remove', { antigravityHome: agyHome, env, version: '2.0.0-test9' });
    assert.equal(removed.status.plugin.state, 'not-installed');
    assert.equal(existsSync(refPath), false);
  } finally {
    useDirectoryClassifier(null);
    rmSync(root, { recursive: true, force: true });
  }
});
