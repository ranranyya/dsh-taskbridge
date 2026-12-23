// Regression tests for 2.0.0-test8 review payload slimming, dynamic patch pagination,
// and Antigravity on-demand rules-reference lifecycle.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

import { execFileSync } from 'node:child_process';
import {
  MAX_PATCH_PAGE_INDEX_JSON_CHARS,
  MAX_PATCH_PAGE_JSON_CHARS,
  MAX_PATCH_PAGE_UTF8_BYTES,
  buildStoreReviewDiff,
  extractDiffFileSpans,
  normalizePatchPaths,
  paginatePatchText,
  paginatePatchWithIndex,
} from '../src/workspace/placement/review-diff.js';
import { COMPACT_INLINE_DIFF_RESULT_CHARS, MAX_TOOL_TEXT_CHARS, createMcpServer } from '../src/mcp/server.js';
import { waitForTask } from '../src/mcp/wait.js';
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

test('paginatePatchText uses dynamic 8 KB JSON/UTF-8 budgets (below Antigravity spill line), reports totalPages/totalChars, and preserves surrogate pairs', () => {
  assert.equal(MAX_PATCH_PAGE_JSON_CHARS, 8_000);
  assert.equal(MAX_PATCH_PAGE_UTF8_BYTES, 8_000);

  // 1. Empty patch
  assert.deepEqual(paginatePatchText('', 0), { patchText: '', totalPages: 1, totalChars: 0, nextPage: null });

  // 2. Medium ASCII diff (16,475 chars like S1) splits into 3 pages, each safely under Antigravity ~10 KB inline bound
  const asciiDiff = '+const line = "abc";\n'.repeat(784) + 'end';
  assert.ok(asciiDiff.length > 16_000 && asciiDiff.length < 17_000);
  const p0 = paginatePatchText(asciiDiff, 0);
  assert.equal(p0.totalPages, 3);
  assert.equal(p0.totalChars, asciiDiff.length);
  assert.equal(p0.nextPage, 1);
  assert.ok(JSON.stringify(p0.patchText).length - 2 <= MAX_PATCH_PAGE_JSON_CHARS);
  const p1 = paginatePatchText(asciiDiff, 1);
  assert.equal(p1.totalPages, 3);
  assert.equal(p1.nextPage, 2);
  const p2 = paginatePatchText(asciiDiff, 2);
  assert.equal(p2.totalPages, 3);
  assert.equal(p2.nextPage, null);
  assert.equal(p0.patchText + p1.patchText + p2.patchText, asciiDiff);
  assert.equal(paginatePatchText(asciiDiff, 3).patchText, '');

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
  assert.equal(page + 1, 4);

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
  assert.equal(uTotalPages, 3);
});

test('delegate_result inlines small compact isolated diffs directly, defers large ones cleanly for patchPaths, and preserves non-compact auto-compact rescue', async () => {
  const smallPatch = `diff --git a/src/pricing.js b/src/pricing.js\n${'+const ok = 1;\n'.repeat(220)}`;
  assert.ok(smallPatch.length > 3_000 && smallPatch.length < 4_000);
  const mediumPatch = `diff --git a/src/pattern.ts b/src/pattern.ts\n${'+const x = 1;\n'.repeat(1150)}`;
  assert.ok(mediumPatch.length > 16_000 && mediumPatch.length < 16_500);

  let taskFactory = () => makeRealisticIsolatedTask(smallPatch);
  const seenCalls = [];
  const server = createMcpServer({
    callExecution: async (route, payload) => {
      seenCalls.push({ route, payload });
      if (payload.patchPage !== undefined || payload.patchPaths !== undefined) {
        return {
          ok: true,
          taskId: payload.taskId,
          patchPage: payload.patchPage,
          patchPaths: payload.patchPaths,
          patchDigest: 'f'.repeat(64),
          totalPages: 1,
          totalChars: 24,
          patchText: 'diff --git a/src/pattern.ts\n',
          nextPage: null,
        };
      }
      return { ok: true, task: taskFactory() };
    },
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

  // 1. Small isolated diff (~3.7 KB): fits under COMPACT_INLINE_DIFF_RESULT_CHARS (9.2 KB) and returns whole in 1 call
  const smallReply = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-s1-isolated', compact: true, includeDiff: true } },
  });
  assert.notEqual(smallReply.result.isError, true);
  const smallRaw = smallReply.result.content[0].text;
  assert.ok(smallRaw.length <= COMPACT_INLINE_DIFF_RESULT_CHARS, `expected <= ${COMPACT_INLINE_DIFF_RESULT_CHARS}, got ${smallRaw.length}`);
  const smallBody = JSON.parse(smallRaw);
  assert.equal(smallBody.truncation, undefined);
  assert.equal(smallBody.task.diff.patchText, smallPatch);
  assert.equal(smallBody.task.diff.patchDeferred, undefined);
  assert.equal(smallBody.task.baseline, undefined, 'redundant baseline omitted when diff.baseHead and dirtyBaseline match');
  assert.equal(smallBody.task.diff.cumulative, undefined, 'identical cumulative summary is deduplicated');
  assert.equal(smallBody.task.diff.incremental.fileCount, 2);
  assert.equal(smallBody.task.diff.candidate.digest, '2'.repeat(64));
  assert.equal(smallBody.task.placement.mode, 'isolated');
  assert.equal(smallBody.task.placement.candidateDigest, undefined, 'duplicate digest omitted from placement when present in diff');
  assert.equal(smallBody.task.placement.envSetupNote, undefined);
  assert.equal(smallBody.task.placement.storePath, undefined);
  assert.equal(smallBody.task.execution.selection, undefined);
  assert.equal(smallBody.task.execution.outputBudget, undefined);
  assert.equal(smallBody.task.execution.usage.delta, undefined, 'identical single-turn delta is deduplicated');
  assert.equal(smallBody.task.execution.usage.totalTokens, 1965885);
  assert.equal(smallBody.task.permission.summary, undefined, 'all-zero non-bridged permission summary omitted');
  assert.equal(smallBody.task.delivery.handoff.summary.includes('856 pass'), true);

  // 2. Medium/large isolated diff (~16.5 KB) under { compact: true, includeDiff: true }:
  // defers patchText cleanly below the ~10 KB host spill bound while keeping full file/change stats and handoff.
  taskFactory = () => makeRealisticIsolatedTask(mediumPatch);
  const deferredReply = await server.handle({
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-s1-isolated', compact: true, includeDiff: true } },
  });
  const deferredRaw = deferredReply.result.content[0].text;
  assert.ok(deferredRaw.length <= COMPACT_INLINE_DIFF_RESULT_CHARS, `deferred result must stay compact, got ${deferredRaw.length}`);
  const deferredBody = JSON.parse(deferredRaw);
  assert.equal(deferredBody.truncation, undefined, 'deferring must not emit a truncation alarm');
  assert.equal(deferredBody.task.diff.patchText, '');
  assert.equal(deferredBody.task.diff.patchOmitted, true);
  assert.equal(deferredBody.task.diff.patchDeferred, true);
  assert.equal(deferredBody.task.diff.patchBytes, Buffer.byteLength(mediumPatch, 'utf8'));
  assert.equal(deferredBody.task.diff.changes.length, 2, 'per-file change stats stay intact for targeted selection');

  // 3. Targeted patchPaths defaults patchPage to 0 and normalizes path separators
  const targetedReply = await server.handle({
    jsonrpc: '2.0',
    id: 22,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-s1-isolated', patchPaths: ['./src\\pattern.ts', 'src/pattern.ts'] } },
  });
  assert.notEqual(targetedReply.result.isError, true);
  const lastCall = seenCalls[seenCalls.length - 1];
  assert.equal(lastCall.payload.patchPage, 0);
  assert.deepEqual(lastCall.payload.patchPaths, ['src/pattern.ts']);

  // 4. Even if caller forgets compact:true, auto-compact rescues the 16.5 KB diff instead of wiping patchText to 0 chars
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

  // 5. Multi-turn continuation preserves distinct delta and cumulative usage under compact:true
  taskFactory = () => makeRealisticIsolatedTask('diff --git a/a b/a\n+ok\n', { multiTurnUsage: true });
  const multiReply = await server.handle({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-s1-isolated', compact: true, includeDiff: true } },
  });
  const multiBody = JSON.parse(multiReply.result.content[0].text);
  assert.equal(multiBody.task.execution.usage.cumulative.totalTokens, 1900000);

  // 6. Truly huge diff (> 20 KB even after compacting) still truncates structurally via boundedJson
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

test('normalizePatchPaths validates repo-relative paths and buildStoreReviewDiff scopes sealed patches without leaking sensitive files', async () => {
  assert.deepEqual(normalizePatchPaths(['./b\\file.ts', 'a/file.ts', 'a/file.ts']), ['a/file.ts', 'b/file.ts']);
  for (const invalid of [[], [''], ['/etc/passwd'], ['C:\\secret.txt'], ['../escape.js'], ['a/../b.js'], ['a\u0000b']]) {
    assert.throws(() => normalizePatchPaths(invalid), { code: 'PATCH_PATHS_INVALID' });
  }

  const root = mkdtempSync(join(tmpdir(), 'taskbridge-patch-paths-'));
  const workDir = join(root, 'work');
  const storeDir = join(root, 'store.git');
  mkdirSync(join(workDir, 'src'), { recursive: true });
  mkdirSync(join(workDir, 'test'), { recursive: true });
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    git(workDir, ['init', '-q']);
    git(workDir, ['config', 'user.email', 'test@example.com']);
    git(workDir, ['config', 'user.name', 'Test']);
    writeFileSync(join(workDir, 'src', 'core.js'), 'export const v = 1;\n');
    writeFileSync(join(workDir, 'test', 'large.test.js'), 'export const t = 1;\n');
    git(workDir, ['add', '.']);
    git(workDir, ['commit', '-qm', 'base']);
    const baseCommit = git(workDir, ['rev-parse', 'HEAD']);

    writeFileSync(join(workDir, 'src', 'core.js'), 'export const v = 2;\n');
    writeFileSync(join(workDir, 'test', 'large.test.js'), `${'// test line\n'.repeat(600)}export const t = 2;\n`);
    writeFileSync(join(workDir, '.env.local'), 'API_SECRET=super-secret-value\n');
    git(workDir, ['add', '.']);
    git(workDir, ['commit', '-qm', 'candidate']);
    const candidateCommit = git(workDir, ['rev-parse', 'HEAD']);

    git(root, ['clone', '--bare', '-q', workDir, storeDir]);

    // 1. Targeted read of src/core.js excludes large test file and sensitive file
    const coreOnly = await buildStoreReviewDiff(storeDir, baseCommit, candidateCommit, {
      patchPage: 0,
      patchPaths: ['src/core.js'],
      owner: 'host-a',
      taskId: 'task-1',
    });
    assert.equal(coreOnly.page.totalPages, 1);
    assert.equal(coreOnly.page.nextPage, null);
    assert.deepEqual(coreOnly.page.patchPaths, ['src/core.js']);
    assert.match(coreOnly.page.patchText, /export const v = 2;/);
    assert.doesNotMatch(coreOnly.page.patchText, /large\.test\.js/);
    assert.doesNotMatch(coreOnly.page.patchText, /super-secret-value/);

    // 2. Requesting a sensitive path returns empty patchText and never leaks secret content
    const sensitiveReq = await buildStoreReviewDiff(storeDir, baseCommit, candidateCommit, {
      patchPage: 0,
      patchPaths: ['.env.local'],
      owner: 'host-a',
      taskId: 'task-1',
    });
    assert.equal(sensitiveReq.page.patchText, '');
    assert.equal(sensitiveReq.page.nextPage, null);
    assert.ok(sensitiveReq.patchIncompleteReasons.includes('sensitive-content-withheld'));

    // 3. Targeted patchDigest differs from full patchDigest to prevent cross-filter pagination
    const fullPage0 = await buildStoreReviewDiff(storeDir, baseCommit, candidateCommit, {
      patchPage: 0,
      owner: 'host-a',
      taskId: 'task-1',
    });
    assert.notEqual(coreOnly.page.patchDigest, fullPage0.page.patchDigest);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('waitForTask strips live-monitoring-only fields on terminal ready returns while preserving them on attention', async () => {
  const richTask = {
    taskId: 'task-term-1',
    state: 'awaiting-host-review',
    phase: 'awaiting-host-review',
    elapsedMs: 120_000,
    route: {
      providerId: 'ao',
      model: 'cn:deepseek-v4.1-flash',
      isolation: 'isolated',
      monitoring: { selfCheckSeconds: 600, attentionSeconds: 2400, repeatFailureThreshold: 3 },
    },
    reviewPersistence: {
      state: 'none', decision: null, accepted: false, durable: false, pending: false,
      startedAt: null, confirmedAt: null, retryable: false, error: null,
    },
    activity: {
      lastActivityAt: 1_797_579_000_000,
      idleForMs: 2000,
      waitingOn: 'idle',
      currentTool: null,
      lastTool: { name: 'submit_delivery_report', durationMs: 500 },
      events: 150,
      toolCallsStarted: 25,
      toolCallsFinished: 25,
      kinds: { 'assistant-message': 19, 'model-step': 19, unrelated: 44 },
      selfCheckSeconds: 600,
      attentionSeconds: 2400,
      selfCheckDueAt: 1_797_579_600_000,
      progressCheck: { thresholdSeconds: 2400, state: 'awaiting-host-review', padding: 'x'.repeat(300) },
      selfCheck: { episode: null, checkedAt: null, verdict: null },
      repeatFailure: { threshold: 3, reported: [] },
    },
    selfCheck: { episode: null, checkedAt: null, verdict: null },
  };

  const ready = await waitForTask({
    callExecution: async () => ({ ok: true, reason: 'ready', task: richTask }),
    taskId: 'task-term-1',
    waitMs: 60_000,
  });
  assert.equal(ready.terminal, true);
  assert.equal(ready.task.route.monitoring, undefined);
  assert.deepEqual(ready.task.reviewPersistence, { state: 'none', durable: false });
  assert.equal(ready.task.selfCheck, undefined, 'empty null selfCheck omitted on terminal ready');
  assert.equal(ready.task.activity.kinds, undefined);
  assert.equal(ready.task.activity.progressCheck, undefined);
  assert.equal(ready.task.activity.repeatFailure, undefined);
  assert.equal(ready.task.activity.toolCallsFinished, 25);

  const attn = await waitForTask({
    callExecution: async () => ({ ok: true, reason: 'attention', checkpoint: 'progress', task: { ...richTask, state: 'running', phase: 'execute' } }),
    taskId: 'task-term-1',
    waitMs: 60_000,
  });
  assert.equal(attn.terminal, false);
  assert.ok(attn.task.activity.progressCheck, 'live attention keeps full progressCheck diagnostics');
  assert.ok(attn.task.route.monitoring, 'live attention keeps monitoring thresholds');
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
    const orig = readFileSync(join(REPO_ROOT, 'integrations', 'targets', 'antigravity', 'skills', 'dsh-taskbridge', 'rules-reference.md'), 'utf8');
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

test('delegate_review rejects object candidate with self-explanatory diff.candidate.digest hint', async () => {
  const server = createMcpServer({ callExecution: async () => ({ ok: true }) });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const reply = await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'delegate_review',
      arguments: {
        taskId: 'task-1',
        decision: 'accepted',
        note: 'looks good',
        candidate: { digest: 'a'.repeat(64) },
      },
    },
  });
  assert.equal(reply.result.isError, true);
  const body = JSON.parse(reply.result.content[0].text);
  assert.equal(body.error.code, 'MCP_ARGUMENT_TYPE');
  assert.match(body.error.message, /delegate_review\.candidate must be a string/u);
  assert.match(body.error.message, /diff\.candidate\.digest/u);
});

test('P1 regression: multi-file paged diffs emit per-page pageFiles and page-0 bounded pageIndex without breaching 10 KB', async () => {
  const root = mkdtempSync(join(tmpdir(), 'taskbridge-page-index-'));
  const workDir = join(root, 'work');
  const storeDir = join(root, 'store.git');
  mkdirSync(join(workDir, 'src'), { recursive: true });
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    git(workDir, ['init', '-q']);
    git(workDir, ['config', 'user.email', 'test@example.com']);
    git(workDir, ['config', 'user.name', 'Test']);
    writeFileSync(join(workDir, 'src', 'app.mjs'), 'export const app = 1;\n');
    writeFileSync(join(workDir, 'src', 'config.mjs'), 'export const cfg = 1;\n');
    writeFileSync(join(workDir, 'src', 'errors.mjs'), 'export const err = 1;\n');
    writeFileSync(join(workDir, 'src', 'http.mjs'), 'export const http = 1;\n');
    writeFileSync(join(workDir, 'src', 'static.mjs'), 'export const stat = 1;\n');
    writeFileSync(join(workDir, 'src', 'worker.mjs'), 'export const wrk = 1;\n');
    writeFileSync(join(workDir, 'src', 'removed.mjs'), 'export const old = 1;\n');
    writeFileSync(join(workDir, 'src', 'with space.mjs'), 'export const sp = 1;\n');
    git(workDir, ['add', '.']);
    git(workDir, ['commit', '-qm', 'base']);
    const baseCommit = git(workDir, ['rev-parse', 'HEAD']);

    const makeBody = (tag, lines) => Array.from({ length: lines }, (_, i) => `export const ${tag}_${i} = "${tag}-value-${i}";`).join('\n') + '\n';
    // Include a literal `+diff --git a/fake.js b/fake.js` line inside hunk content to verify no false boundary.
    writeFileSync(join(workDir, 'src', 'app.mjs'), `// diff --git a/fake.js b/fake.js\ndiff --git a/fake.js b/fake.js\n${makeBody('app', 105)}`);
    writeFileSync(join(workDir, 'src', 'config.mjs'), makeBody('cfg', 105));
    writeFileSync(join(workDir, 'src', 'errors.mjs'), makeBody('err', 35));
    writeFileSync(join(workDir, 'src', 'http.mjs'), makeBody('http', 35));
    writeFileSync(join(workDir, 'src', 'static.mjs'), makeBody('stat', 35));
    writeFileSync(join(workDir, 'src', 'worker.mjs'), makeBody('wrk', 105));
    unlinkSync(join(workDir, 'src', 'removed.mjs'));
    writeFileSync(join(workDir, 'src', 'with space.mjs'), 'export const sp = 2;\n');
    writeFileSync(join(workDir, 'src', 'icon.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]));
    git(workDir, ['add', '-A']);
    git(workDir, ['commit', '-qm', 'candidate']);
    const candidateCommit = git(workDir, ['rev-parse', 'HEAD']);

    git(root, ['clone', '--bare', '-q', workDir, storeDir]);

    const sixPaths = ['src/app.mjs', 'src/config.mjs', 'src/errors.mjs', 'src/http.mjs', 'src/static.mjs', 'src/worker.mjs'];
    const p0 = await buildStoreReviewDiff(storeDir, baseCommit, candidateCommit, {
      patchPage: 0,
      patchPaths: sixPaths,
      owner: 'host-a',
      taskId: 'task-m1',
    });
    assert.equal(p0.page.totalPages, 3);
    assert.equal(p0.page.nextPage, 1);
    assert.ok(Array.isArray(p0.page.pageFiles) && p0.page.pageFiles.length > 0);
    assert.equal(p0.page.pageFiles.includes('fake.js'), false, 'hunk body line must not forge a diff file header');
    assert.equal(p0.page.pageFiles.includes('src/errors.mjs'), false, 'page 0 must not claim page-1-only files');
    assert.ok(Array.isArray(p0.page.pageIndex), 'page 0 of multi-page diff must include pageIndex');
    assert.equal(p0.page.pageIndex.length, 3);
    assert.equal(p0.page.pageIndexTruncated, undefined);
    assert.ok(JSON.stringify(p0.page.pageIndex).length <= MAX_PATCH_PAGE_INDEX_JSON_CHARS);

    const p1 = await buildStoreReviewDiff(storeDir, baseCommit, candidateCommit, {
      patchPage: 1,
      patchPaths: sixPaths,
      owner: 'host-a',
      taskId: 'task-m1',
    });
    const p2 = await buildStoreReviewDiff(storeDir, baseCommit, candidateCommit, {
      patchPage: 2,
      patchPaths: sixPaths,
      owner: 'host-a',
      taskId: 'task-m1',
    });
    assert.equal(p1.page.pageIndex, undefined, 'page > 0 omits pageIndex to avoid repeated context bloat');
    assert.equal(p2.page.pageIndex, undefined, 'page > 0 omits pageIndex to avoid repeated context bloat');
    assert.deepEqual(p0.page.pageIndex[0], { page: 0, files: p0.page.pageFiles });
    assert.deepEqual(p0.page.pageIndex[1], { page: 1, files: p1.page.pageFiles });
    assert.deepEqual(p0.page.pageIndex[2], { page: 2, files: p2.page.pageFiles });
    assert.ok(p1.page.pageFiles.includes('src/errors.mjs'), 'page 1 must explicitly list src/errors.mjs');
    assert.ok(p1.page.pageFiles.includes('src/http.mjs'), 'page 1 must explicitly list src/http.mjs');
    assert.ok(p1.page.pageFiles.includes('src/static.mjs'), 'page 1 must explicitly list src/static.mjs');

    // Realistic MCP envelope for page 0 must stay comfortably under Antigravity ~10 KB spill threshold.
    const wirePage0 = JSON.stringify({
      ok: true,
      taskId: 'task-m1-phase3-000001',
      ...p0.page,
      base: p0.baseHead,
      commit: p0.candidateCommit,
      candidate: 'a'.repeat(64),
      withheld: 0,
      incompleteReasons: [],
    });
    assert.ok(Buffer.byteLength(wirePage0, 'utf8') <= 9_600, `expected page 0 wire size <= 9600 B, got ${Buffer.byteLength(wirePage0, 'utf8')}`);

    // Single-page read emits pageFiles and omits redundant pageIndex.
    const single = await buildStoreReviewDiff(storeDir, baseCommit, candidateCommit, {
      patchPage: 0,
      patchPaths: ['src/with space.mjs', 'src/removed.mjs', 'src/icon.bin'],
      owner: 'host-a',
      taskId: 'task-m1',
    });
    assert.equal(single.page.totalPages, 1);
    assert.equal(single.page.pageIndex, undefined);
    assert.deepEqual(single.page.pageFiles, ['src/icon.bin', 'src/removed.mjs', 'src/with space.mjs']);

    // Oversized multi-page diff truncates pageIndex strictly within MAX_PATCH_PAGE_INDEX_JSON_CHARS.
    const manySections = Array.from({ length: 40 }, (_, i) => (
      `diff --git a/packages/module-${String(i).padStart(2, '0')}/very-long-implementation-file.mjs b/packages/module-${String(i).padStart(2, '0')}/very-long-implementation-file.mjs\n`
      + `--- a/packages/module-${String(i).padStart(2, '0')}/very-long-implementation-file.mjs\n`
      + `+++ b/packages/module-${String(i).padStart(2, '0')}/very-long-implementation-file.mjs\n`
      + `@@ -1 +1,40 @@\n`
      + `${'+const line = "payload-for-budget-test";\n'.repeat(40)}`
    )).join('');
    assert.equal(extractDiffFileSpans(manySections).length, 40);
    const hugeP0 = paginatePatchWithIndex(manySections, 0);
    assert.ok(hugeP0.totalPages > 1);
    assert.equal(hugeP0.pageIndexTruncated, true);
    assert.ok(JSON.stringify(hugeP0.pageIndex).length <= MAX_PATCH_PAGE_INDEX_JSON_CHARS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
