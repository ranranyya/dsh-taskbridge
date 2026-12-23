// Test17 WP05: delegate_result({ taskId, view: "auto" }) & argument conflict checks (A14),
// delegate_decision per-action validation on MCP & HTTP (A26), P1-03 5-state verification
// conclusions & mandatory gate protection (A24), and 3-host shared/isolated companion
// generation & installation (A16, A18, §3.2).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMcpServer } from '../src/mcp/server.js';
import { createExecutionHandler, EXECUTION_PREFIX } from '../src/http/execution-plane.js';
import { deriveVerificationConclusion, VERIFICATION_CONCLUSIONS } from '../src/jobs/verification-observation.js';
import { createClaudeCodeIntegration } from '../src/claude-code/installer.js';
import { renderAllIntegrations } from '../scripts/build-integrations.mjs';
import { cleanup, makeTempDir } from './helpers/fakes.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { HistoryStore } from '../src/jobs/history.js';
import { DecisionStore } from '../src/jobs/decision-store.js';
import { JobEngine } from '../src/jobs/engine.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('A14: delegate_result({ taskId, view: "auto" }) adapts to frozen isolation, rejects conflicting args, and refuses unknown isolation', async () => {
  const calls = [];
  const tasks = {
    'task-shared': {
      taskId: 'task-shared',
      state: 'awaiting-host-review',
      isolation: 'shared',
      reviewPolicy: 'auto',
      sourcePath: '/repo',
      executionWorkspacePath: '/repo',
      diff: {
        dirtyBaseline: true,
        attribution: { dirtyBaseline: true, preexistingPaths: ['a.js'], overlapPaths: ['a.js'], attributionAmbiguous: true },
        files: [{ path: 'a.js' }, { path: 'b.js' }],
        patchText: 'diff --git a/b.js b/b.js\n+hello\n',
      },
      verificationConclusion: { code: 'passed', label: '验证通过' },
    },
    'task-isolated': {
      taskId: 'task-isolated',
      state: 'awaiting-host-review',
      isolation: 'isolated',
      reviewPolicy: 'auto',
      sourcePath: '/repo',
      executionWorkspacePath: '/slots/slot-1',
      placement: { mode: 'isolated', candidateCommit: 'abc123' },
      diff: {
        files: [{ path: 'src/x.js' }],
        candidate: { commit: 'abc123', digest: 'd'.repeat(64) },
        patchText: 'diff --git a/src/x.js b/src/x.js\n+export const x = 1;\n',
      },
      verificationConclusion: { code: 'passed', label: '验证通过' },
    },
    'task-unknown': {
      taskId: 'task-unknown',
      state: 'awaiting-host-review',
      isolation: null,
      diff: { files: [], patchText: 'secret-or-unknown' },
    },
  };
  const server = createMcpServer({
    async callExecution(route, body) {
      calls.push({ route, body });
      return { ok: true, task: structuredClone(tasks[body.taskId]) };
    },
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

  // 1. view: "auto" on shared -> single call, compact, omits patch, keeps attribution & reviewPolicy.
  const sharedRes = await server.handle({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-shared', view: 'auto' } },
  });
  const sharedData = JSON.parse(sharedRes.result.content[0].text);
  assert.equal(calls.length, 1, 'view: auto must make exactly ONE execution call');
  assert.equal(sharedData.view, 'auto');
  assert.equal(sharedData.task.isolation, 'shared');
  assert.equal(sharedData.task.diff.patchText, '');
  assert.equal(sharedData.task.diff.patchOmitted, true);
  assert.equal(sharedData.task.diff.attribution.attributionAmbiguous, true);
  assert.equal(sharedData.task.reviewPolicy, 'auto');

  // 2. view: "auto" on isolated -> single call, compact, keeps sealed inline patch for small diff.
  const isoRes = await server.handle({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-isolated', view: 'auto' } },
  });
  const isoData = JSON.parse(isoRes.result.content[0].text);
  assert.equal(calls.length, 2);
  assert.equal(isoData.view, 'auto');
  assert.match(isoData.task.diff.patchText, /export const x = 1/u);

  // 3. view: "auto" on missing/unknown isolation -> never guesses; flags isolationUnknown + evidenceGap.
  const unkRes = await server.handle({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'delegate_result', arguments: { taskId: 'task-unknown', view: 'auto' } },
  });
  const unkData = JSON.parse(unkRes.result.content[0].text);
  assert.equal(unkData.task.isolationUnknown, true);
  assert.ok(typeof unkData.task.evidenceGap === 'string' && unkData.task.evidenceGap.length > 0);

  // 4. Conflicting arguments with view: "auto" are explicitly rejected before any execution call.
  for (const conflictArgs of [
    { taskId: 'task-isolated', view: 'auto', compact: true },
    { taskId: 'task-isolated', view: 'auto', includeDiff: true },
    { taskId: 'task-isolated', view: 'auto', patchPaths: ['src/x.js'] },
    { taskId: 'task-isolated', view: 'auto', patchPage: 0 },
  ]) {
    const errRes = await server.handle({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'delegate_result', arguments: conflictArgs },
    });
    assert.equal(errRes.result.isError, true);
    assert.equal(calls.length, 3, 'conflicting arguments must never reach execution plane');
  }
});

test('A26: delegate_decision enforces action-specific parameters consistently on MCP and HTTP without mutating state', async () => {
  let resolveCalled = 0;
  const server = createMcpServer({
    async callExecution() {
      resolveCalled += 1;
      return { ok: true };
    },
  });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

  // get with decisionId alone (missing taskId) -> refused with explicit guidance.
  const badGet = await server.handle({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'delegate_decision', arguments: { action: 'get', decisionId: 'dec-1' } },
  });
  assert.equal(badGet.result.isError, true);
  assert.match(badGet.result.content[0].text, /taskId/u);

  // list with resolve-only field `resolution` -> refused.
  const badList = await server.handle({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'delegate_decision', arguments: { action: 'list', resolution: 'terminate' } },
  });
  assert.equal(badList.result.isError, true);

  // resolve mark_non_blocking without note/nonBlockingReason -> refused.
  const badResolve = await server.handle({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'delegate_decision', arguments: { action: 'resolve', taskId: 't1', decisionId: 'd1', resolution: 'mark_non_blocking' } },
  });
  assert.equal(badResolve.result.isError, true);

  // resolve link_followup without followUpTaskId -> refused.
  const badLink = await server.handle({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'delegate_decision', arguments: { action: 'resolve', taskId: 't1', decisionId: 'd1', resolution: 'link_followup' } },
  });
  assert.equal(badLink.result.isError, true);
  assert.equal(resolveCalled, 0, 'invalid decision calls must not invoke execution plane');

  // Verify HTTP execution plane enforces the same per-action validation.
  let httpMutated = false;
  const handler = createExecutionHandler({
    engine: {
      posture: () => ({ authorized: true }),
      resolveDecision: async () => { httpMutated = true; return {}; },
      listDecisions: () => [],
      openDecisionCount: () => 0,
      getDecision: () => ({}),
    },
  });
  const invokeHttp = async (body) => {
    const chunks = [Buffer.from(JSON.stringify(body))];
    const req = {
      method: 'POST',
      url: `${EXECUTION_PREFIX}/decisions`,
      headers: { host: '127.0.0.1:41567', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; },
    };
    let status = 200;
    let payload = '';
    const res = {
      writeHead(s) { status = s; },
      end(buf) { payload = String(buf ?? ''); },
    };
    await handler(req, res, { connectionId: 'local-mcp' });
    return { status, body: JSON.parse(payload) };
  };
  const httpBadGet = await invokeHttp({ action: 'get', decisionId: 'dec-1' });
  assert.equal(httpBadGet.status, 400);
  assert.equal(httpBadGet.body.error.code, 'DECISION_INVALID');

  const httpBadList = await invokeHttp({ action: 'list', resolution: 'terminate' });
  assert.equal(httpBadList.status, 400);
  assert.equal(httpBadList.body.error.code, 'DECISION_INVALID');
  assert.equal(httpMutated, false);
});

test('A24: deriveVerificationConclusion distinguishes all 5 states and prevents waiving registered mandatory gates', () => {
  // 1. Unverified (legacy / missing verification).
  assert.equal(deriveVerificationConclusion({ execution: null }).code, VERIFICATION_CONCLUSIONS.unverified);

  // 2. Passed.
  assert.equal(deriveVerificationConclusion({ execution: { verification: { status: 'passed', checks: [{ status: 'passed' }] } } }).code, VERIFICATION_CONCLUSIONS.passed);

  // 3. Environment blocked.
  assert.equal(deriveVerificationConclusion({ execution: { verification: { status: 'blocked', reason: 'missing-dep' } } }).code, VERIFICATION_CONCLUSIONS.environmentBlocked);

  // 4. Failed pre-declared optional check WITH explicit optional-check candidate-bound host mark_non_blocking exception -> partial_with_host_exception.
  const candDigest = 'c'.repeat(64);
  const partial = deriveVerificationConclusion({
    execution: {
      verification: {
        status: 'failed',
        lastTestExitCode: 1,
        checks: [
          { checkId: 'unit-core', status: 'passed', exitCode: 0 },
          { checkId: 'opt-typing-ext', optional: true, status: 'failed', exitCode: 1 },
        ],
      },
    },
    diff: { candidate: { digest: candDigest } },
    decisions: {
      items: [{
        decisionId: 'dec-opt-1',
        status: 'resolved',
        optionalCheck: true,
        checkId: 'opt-typing-ext',
        candidateDigest: candDigest,
        resolution: { action: 'mark_non_blocking', nonBlocking: true, nonBlockingReason: 'optional typing_extensions absent', resolvedBy: 'host', resolvedAt: 1000 },
      }],
    },
  });
  assert.equal(partial.code, VERIFICATION_CONCLUSIONS.partialWithHostException);
  assert.equal(partial.label, '部分验证通过，宿主确认例外');
  assert.equal(partial.lastExitCode, 1);
  assert.equal(partial.exception.checkId, 'opt-typing-ext');
  assert.equal(partial.exception.reason, 'optional typing_extensions absent');

  // 5. Registered mandatory verificationPlan failure CANNOT be downgraded by mark_non_blocking!
  const mandatoryFail = deriveVerificationConclusion({
    placement: { registeredPlanDigest: 'a'.repeat(64) },
    execution: { verification: { status: 'failed', lastExitCode: 2, source: 'registered' } },
    decisions: {
      items: [{
        decisionId: 'dec-mandatory',
        status: 'resolved',
        optionalCheck: true,
        checkId: 'mandatory-unit',
        resolution: { action: 'mark_non_blocking', nonBlocking: true, nonBlockingReason: 'try waive', resolvedBy: 'host', resolvedAt: 1000 },
      }],
    },
  });
  assert.equal(mandatoryFail.code, VERIFICATION_CONCLUSIONS.failed);
  assert.equal(mandatoryFail.mandatory, true);
});

test('A16 & A18 & §3.2: all 3 hosts generate shared/isolated companions from single L2 source and Claude Code installs/removes all 3 files', async () => {
  const rendered = renderAllIntegrations(ROOT);
  const byId = new Map(rendered.map((r) => [r.id, r]));

  // Single L2 source verification: Codex and Claude Code share identical English shared/isolated bodies.
  assert.ok(byId.get('codex-shared').content.includes('Shared Mode (`shared`)'));
  assert.ok(byId.get('claude-code-shared').content.includes('Shared Mode (`shared`)'));
  assert.ok(byId.get('antigravity-shared').content.includes('共享模式（`shared`）'));
  assert.ok(byId.get('codex-isolated').content.includes('Isolated Mode (`isolated`)'));
  assert.ok(byId.get('claude-code-isolated').content.includes('Isolated Mode (`isolated`)'));
  assert.ok(byId.get('antigravity-isolated').content.includes('隔离模式（`isolated`）'));

  // Slimming metric verification (§8.2): Codex <= 12,000 B (>25% down from 15,913 B), Antigravity <= 10,800 B (>25% down from 14,402 B).
  const codexBytes = Buffer.byteLength(byId.get('codex-skill').content, 'utf8');
  const agyBytes = Buffer.byteLength(byId.get('antigravity-skill').content, 'utf8');
  assert.ok(codexBytes <= 12000, `expected Codex entry <= 12000 B (25% slimming), got ${codexBytes}`);
  assert.ok(agyBytes <= 10800, `expected Antigravity entry <= 10800 B (25% slimming), got ${agyBytes}`);

  // Claude Code installer writes SKILL.md, shared.md, isolated.md and cleans all 3 on remove.
  const dir = await makeTempDir('tb-test17-cc-');
  try {
    const ext = createClaudeCodeIntegration({
      discoveryFile: join(dir, 'data', 'runtime-endpoint.json'),
      home: dir,
      env: {},
    });
    const inst = await ext.run('install');
    assert.equal(inst.claudeCode.ready, true);
    const skillDir = join(dir, '.claude', 'skills', 'dsh-taskbridge');
    assert.equal(existsSync(join(skillDir, 'SKILL.md')), true);
    assert.equal(existsSync(join(skillDir, 'shared.md')), true);
    assert.equal(existsSync(join(skillDir, 'isolated.md')), true);
    assert.match(readFileSync(join(skillDir, 'SKILL.md'), 'utf8'), /view: "auto"/u);

    const rem = await ext.run('remove');
    assert.deepEqual(rem.changed.sort(), ['mcp', 'skill']);
    assert.equal(existsSync(join(skillDir, 'SKILL.md')), false);
    assert.equal(existsSync(join(skillDir, 'shared.md')), false);
    assert.equal(existsSync(join(skillDir, 'isolated.md')), false);
  } finally {
    await cleanup(dir);
  }
});

test('R05: ordinary acceptance blocks failed verification; negative exception cases (unrelated, expired, swapped candidate, mandatory failure) never grant partial_with_host_exception', async () => {
  const h = await createRealEngineHarness({
    onFollowup: async () => 'done',
  });
  try {
    // --- R05a / B04: Unregistered failed verification + ordinary acceptance ("Review complete") MUST BE BLOCKED ---
    const t1 = await h.engine.start({ workspacePath: h.repoPath, prompt: 'r05 ordinary accept' });
    await h.waitForSettled(t1.taskId);
    const live1 = h.engine.tasks.get(t1.taskId);
    live1.execution.verification = { status: 'failed', lastTestExitCode: 1 };
    await h.history.save(h.engine.view(live1, { internal: true }));

    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: t1.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'Review complete',
      }),
      (err) => err?.code === 'JOB_VERIFICATION_FAILED',
      'R05a/B04: failed verification without valid optional exception must be refused before promotion',
    );
    assert.equal(h.engine.get(t1.taskId).hostAcceptance, null);
    assert.equal(h.engine.get(t1.taskId).verificationConclusion.code, VERIFICATION_CONCLUSIONS.failed);
    assert.equal(h.engine.get(t1.taskId).verificationConclusion.lastExitCode, 1);

    // Reload from disk -> identical conclusion and no acceptance!
    const reloaded1 = await new HistoryStore(h.dataDir).load();
    const row1 = reloaded1.find((r) => r.taskId === t1.taskId);
    assert.equal(row1.hostAcceptance, null);
    assert.equal(h.engine.historyViewOf(row1).verificationConclusion.code, VERIFICATION_CONCLUSIONS.failed);

    // --- R05b: Negative cases on deriveVerificationConclusion (unrelated decision, expired, wrong candidate, mandatory check failed) ---
    const candidateA = '1'.repeat(64);
    const candidateB = '2'.repeat(64);
    // Unrelated mark_non_blocking decision (no optionalCheck / checkId) -> stays failed!
    assert.equal(deriveVerificationConclusion({
      execution: { verification: { status: 'failed', lastTestExitCode: 1, checks: [{ checkId: 'opt-lint', optional: true, status: 'failed', exitCode: 1 }] } },
      diff: { candidate: { digest: candidateA } },
      decisions: {
        items: [{
          decisionId: 'dec-unrelated',
          status: 'resolved',
          candidateDigest: candidateA,
          resolution: { action: 'mark_non_blocking', nonBlocking: true, nonBlockingReason: 'unrelated scope question', resolvedBy: 'local-mcp', resolvedAt: 2000 },
        }],
      },
    }).code, VERIFICATION_CONCLUSIONS.failed, 'R05b: unrelated mark_non_blocking decision must NOT grant verification exception');

    // Expired optional exception -> stays failed!
    assert.equal(deriveVerificationConclusion({
      execution: { verification: { status: 'failed', lastTestExitCode: 1, checks: [{ checkId: 'opt-lint', optional: true, status: 'failed', exitCode: 1 }] } },
      diff: { candidate: { digest: candidateA } },
      decisions: {
        items: [{
          decisionId: 'dec-expired',
          status: 'resolved',
          optionalCheck: true,
          checkId: 'opt-lint',
          candidateDigest: candidateA,
          expiresAt: 1000,
          resolution: { action: 'mark_non_blocking', nonBlocking: true, nonBlockingReason: 'optional lint skipped', resolvedBy: 'local-mcp', resolvedAt: 2000 },
        }],
      },
    }).code, VERIFICATION_CONCLUSIONS.failed, 'R05b: expired decision must NOT grant verification exception');

    // Wrong candidate digest -> stays failed!
    assert.equal(deriveVerificationConclusion({
      execution: { verification: { status: 'failed', lastTestExitCode: 1, checks: [{ checkId: 'opt-lint', optional: true, status: 'failed', exitCode: 1 }] } },
      diff: { candidate: { digest: candidateB } },
      hostAcceptance: {
        accepted: true,
        state: 'accepted',
        verificationException: {
          rawStatus: 'failed',
          lastExitCode: 1,
          optionalCheck: true,
          checkId: 'opt-lint',
          candidateDigest: candidateA,
          decidedBy: 'local-mcp',
          decidedAt: 2000,
          reason: 'optional lint waived for candidate A',
        },
      },
    }).code, VERIFICATION_CONCLUSIONS.failed, 'R05b: candidate swap must invalidate previous verificationException');

    // Same batch has a failed MANDATORY check alongside waived optional check -> stays failed!
    assert.equal(deriveVerificationConclusion({
      execution: {
        verification: {
          status: 'failed',
          lastTestExitCode: 1,
          checks: [
            { checkId: 'unit-core', status: 'failed', exitCode: 1 },
            { checkId: 'opt-lint', optional: true, status: 'failed', exitCode: 2 },
          ],
        },
      },
      diff: { candidate: { digest: candidateA } },
      decisions: {
        items: [{
          decisionId: 'dec-opt',
          status: 'resolved',
          optionalCheck: true,
          checkId: 'opt-lint',
          candidateDigest: candidateA,
          resolution: { action: 'mark_non_blocking', nonBlocking: true, nonBlockingReason: 'optional lint waived', resolvedBy: 'local-mcp', resolvedAt: 2000 },
        }],
      },
    }).code, VERIFICATION_CONCLUSIONS.failed, 'R05b: failed mandatory check in same batch must NEVER be waived');
  } finally {
    await h.close();
  }
});

test('A23 (R08): 19-file isolated diff supports paged patch reading with patchDigest & patchPaths, distinguishes test-only vs uncovered core files, and invalidates old patchDigest after rework candidate swap', async () => {
  const { writeRepoFile } = await import('./helpers/placement-git.js');
  let round = 0;
  const h = await createRealEngineHarness({
    onFollowup: async ({ cwd }) => {
      round += 1;
      if (round === 1) {
        // 19 changed files: 1 large test file + 17 helper modules + 1 critical core implementation file
        await writeRepoFile(cwd, 'tests/huge-fixture.test.js', `${'// test padding line\n'.repeat(1800)}export const testOnly = true;\n`);
        for (let i = 1; i <= 17; i += 1) {
          await writeRepoFile(cwd, `src/mod-${String(i).padStart(2, '0')}.js`, `export const m${i} = ${i};\n${`// comment ${i}\n`.repeat(120)}`);
        }
        await writeRepoFile(cwd, 'src/core/auth-gate.js', 'export function allowAccess() {\n  return true; // BUG: bypasses check\n}\n');
        return 'implemented 19 files';
      }
      // Round 2 rework: fixes core file -> seals NEW candidate commit & new patchDigest!
      await writeRepoFile(cwd, 'src/core/auth-gate.js', 'export function allowAccess(token) {\n  return Boolean(token);\n}\n');
      return 'fixed auth-gate in round 2';
    },
  });
  try {
    // Round 1: 19 files changed, full patch spans multiple pages
    const t1 = await h.engine.start({ workspacePath: h.repoPath, prompt: 'implement 19 files' });
    const v1 = await h.waitForSettled(t1.taskId);
    assert.equal(v1.state, 'awaiting-host-review');
    assert.equal(v1.diff.fileCount, 19, 'A23: all 19 changed files reported in summary');
    assert.ok(v1.diff.files.some((f) => (f.path ?? f) === 'src/core/auth-gate.js'));

    // Page 0 via sealedPatchPage -> returns stable patchDigest and indicates more pages
    const page0 = await h.engine.sealedPatchPage(t1.taskId, 'local-mcp', 0, undefined);
    assert.equal(typeof page0.patchDigest, 'string');
    assert.ok(page0.patchDigest.length >= 32);
    assert.ok(page0.totalPages >= 2, `A23: large 19-file diff must span multiple pages (got ${page0.totalPages})`);

    // Targeted path read for the core implementation file (not masked by large test file!)
    const corePage = await h.engine.sealedPatchPage(t1.taskId, 'local-mcp', 0, undefined, ['src/core/auth-gate.js']);
    assert.match(corePage.patchText, /BUG: bypasses check/u, 'A23: targeted patchPaths exposes uncovered core implementation file');

    // Zero-body summary view via MCP delegate_result({ view: 'auto' }) keeps file inventory without inline huge patch
    const mcp = createMcpServer({
      callExecution: async (route, payload) => {
        if (route === 'result') return { ok: true, task: h.engine.get(payload.taskId) };
        if (route === 'patchPage') return { ok: true, ...(await h.engine.sealedPatchPage(payload.taskId, 'local-mcp', payload.patchPage, payload.patchDigest, payload.patchPaths)) };
        throw new Error(`unexpected route ${route}`);
      },
    });
    await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const summaryResp = await mcp.handle({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'delegate_result', arguments: { taskId: t1.taskId, view: 'auto' } },
    });
    const summaryBody = JSON.parse(summaryResp.result.content[0].text);
    assert.equal(summaryBody.task.diff.fileCount, 19);
    assert.equal(summaryBody.task.diff.patchText ?? '', '', 'A23: isolated view=auto returns zero-body summary without bulky inline patchText');

    // Request changes -> Round 2 rework produces a DIFFERENT candidate & patchDigest
    await h.engine.recordHostReview({
      taskId: t1.taskId,
      connectionId: 'local-mcp',
      decision: 'changes-requested',
      note: 'auth-gate.js bypassed token validation',
    });
    const t2 = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'fix auth-gate.js',
      continueFromTaskId: t1.taskId,
    });
    const v2 = await h.waitForSettled(t2.taskId);
    assert.notEqual(v2.placement.candidateCommit, v1.placement.candidateCommit, 'A23: rework produces a new sealed candidate commit');

    // Reusing Round 1's stale patchDigest on Round 2 MUST be refused with JOB_CANDIDATE_DRIFT!
    await assert.rejects(
      () => h.engine.sealedPatchPage(t2.taskId, 'local-mcp', 0, page0.patchDigest),
      (err) => err.code === 'JOB_CANDIDATE_DRIFT',
      'A23: old patchDigest from Round 1 must be invalidated after rework candidate swap',
    );
    const corePage2 = await h.engine.sealedPatchPage(t2.taskId, 'local-mcp', 0, undefined, ['src/core/auth-gate.js']);
    assert.match(corePage2.patchText, /return Boolean\(token\)/u);
  } finally {
    await h.close();
  }
});

// ============================================================================
// B04 (P1): Block acceptance & promotion on failed observed verification,
// unify lastTestExitCode/lastExitCode, and end-to-end production optional-check
// exception workflow (zero direct DecisionStore injection)
// ============================================================================

test('B04a: observed failed verification blocks acceptance & promotion (no file written, no hostAcceptance), unifies lastTestExitCode, and allows changes-requested', async () => {
  const { readFile, writeFile } = await import('node:fs/promises');
  let callSeq = 0;
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    async onFollowup({ cwd, emit }) {
      callSeq += 1;
      if (callSeq === 1) {
        emit({ type: 'tool/call', data: { name: 'edit_file', callId: 'e1', arguments: { path: 'result.js' } } });
        await writeFile(join(cwd, 'result.js'), 'export const value = 42;\n', 'utf8');
        emit({ type: 'tool/result', data: { message: { toolCallId: 'e1', isError: false, content: [] } } });
      }
      const testCallId = `test-${callSeq}`;
      emit({ type: 'tool/call', data: { name: 'pwsh', callId: testCallId, arguments: { command: 'node --test tests/unit.test.js' } } });
      emit({ type: 'job/settled', data: { status: 'completed', exitCode: 1, toolCall: { callId: testCallId } } });
      emit({ type: 'tool/result', data: { callId: testCallId, message: { toolCallId: testCallId, content: [{ type: 'text', text: '1 failed' }] } } });
      return `attempt ${callSeq} failed`;
    },
  });
  try {
    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'B04a observed failed test without verificationPlan',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
    });
    const settled = await h.waitForSettled(started.taskId);
    assert.equal(settled.state, 'awaiting-host-review');
    assert.equal(settled.execution.verification.status, 'failed');
    assert.equal(settled.execution.verification.lastTestExitCode, 1);
    assert.equal(settled.verificationConclusion.code, VERIFICATION_CONCLUSIONS.failed);
    assert.equal(settled.verificationConclusion.lastExitCode, 1, 'B04a: deriveVerificationConclusion must map lastTestExitCode to lastExitCode');

    // Ordinary acceptance MUST BE REFUSED before promote() and write()!
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: started.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'Review complete',
      }),
      (err) => err?.code === 'JOB_VERIFICATION_FAILED',
      'B04a: failed observed verification without valid optional exception must block acceptance & promotion',
    );

    // Assert source repo untouched, no hostAcceptance, no applied promotion receipt!
    await assert.rejects(() => readFile(join(h.repoPath, 'result.js'), 'utf8'), { code: 'ENOENT' });
    const afterRefusal = h.engine.get(started.taskId);
    assert.equal(afterRefusal.hostAcceptance, null);
    assert.notEqual(afterRefusal.placement?.promotion?.applied, true);
    const diskRow = (await h.history.load()).find((r) => r.taskId === started.taskId);
    assert.equal(diskRow.hostAcceptance, null);

    // Host MUST still be able to inspect and send back via changes-requested!
    const sentBack = await h.engine.recordHostReview({
      taskId: started.taskId,
      connectionId: 'local-mcp',
      decision: 'changes-requested',
      note: 'Fix failing unit test before merge',
    });
    assert.equal(sentBack.hostAcceptance.state, 'changes-requested');
    assert.equal(sentBack.hostAcceptance.accepted, false);
    await assert.rejects(() => readFile(join(h.repoPath, 'result.js'), 'utf8'), { code: 'ENOENT' });
  } finally {
    await h.close();
  }
});

test('B04b/B04c: production verificationPlan optional check generates durable candidate-bound decision, requires host mark_non_blocking before accept, preserves failure across restart, and never waives mandatory failure', async () => {
  const { readFile, writeFile } = await import('node:fs/promises');
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    sandbox: {
      async confine(argv) {
        return { argv, enforcement: 'full' };
      },
    },
    async onFollowup({ cwd }) {
      await writeFile(join(cwd, 'opt-feature.js'), 'export const feature = true;\n', 'utf8');
      await writeFile(join(cwd, 'unit-pass.mjs'), 'console.log("ok");\n', 'utf8');
      await writeFile(join(cwd, 'unit-fail.mjs'), 'process.exit(1);\n', 'utf8');
      await writeFile(join(cwd, 'opt-mypy.mjs'), 'process.exit(3);\n', 'utf8');
      return 'implemented feature';
    },
  });
  try {
    // --- B04b: Mandatory check passes + pre-declared optional check fails with exit code 3 ---
    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'B04b optional check workflow',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      verificationPlan: [
        { id: 'unit-core', argv: [process.execPath, 'unit-pass.mjs'] },
        { id: 'opt-mypy', argv: [process.execPath, 'opt-mypy.mjs'], optional: true },
      ],
    });
    const settled = await h.waitForSettled(started.taskId);
    assert.equal(settled.state, 'awaiting-host-review', 'B04b: optional-only failure enters awaiting-host-review with pending decision');
    assert.equal(settled.execution.verification.status, 'failed', 'B04b: raw status stays failed');
    assert.equal(settled.execution.verification.lastTestExitCode, 3);
    assert.equal(settled.verificationConclusion.code, VERIFICATION_CONCLUSIONS.failed);
    assert.equal(settled.verificationConclusion.lastExitCode, 3);

    // Production workflow MUST have automatically registered an open optional-check decision bound to this candidate!
    const summary = h.engine.decisions.taskDecisionSummary(started.taskId);
    assert.equal(summary.openCount, 1, 'B04b: production workflow must auto-register open decision for failed optional check');
    const optDecision = summary.items.find((d) => d.optionalCheck === true && d.checkId === 'opt-mypy');
    assert.ok(optDecision, 'B04b: auto-registered decision carries optionalCheck: true and checkId: opt-mypy');
    assert.equal(optDecision.candidateDigest, settled.diff.candidate.digest);

    // Accepting BEFORE resolving the optional-check decision MUST BE REFUSED with zero files promoted!
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: started.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'Review complete',
        candidate: settled.diff.candidate.digest,
      }),
      (err) => err?.code === 'JOB_DECISION_BLOCKING' || err?.code === 'JOB_VERIFICATION_FAILED',
    );
    await assert.rejects(() => readFile(join(h.repoPath, 'opt-feature.js'), 'utf8'), { code: 'ENOENT' });

    // Host explicitly resolves the optional-check decision via production resolveDecision!
    await h.engine.decisions.resolveDecision({
      taskId: started.taskId,
      connectionId: 'local-mcp',
      decisionId: optDecision.decisionId,
      action: 'mark_non_blocking',
      nonBlockingReason: 'optional mypy stub absent offline',
      residualRisk: 'type check deferred to CI',
    });

    // Now normal host acceptance SUCCEEDS, promotes ONCE, and preserves failed raw status + partial_with_host_exception!
    const accepted = await h.engine.recordHostReview({
      taskId: started.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'Core tests passed; optional mypy waived',
      candidate: settled.diff.candidate.digest,
    });
    assert.equal(accepted.hostAcceptance.accepted, true);
    assert.equal(accepted.promotion.applied, true);
    assert.equal(accepted.task.execution.verification.status, 'failed');
    assert.equal(accepted.task.verificationConclusion.code, VERIFICATION_CONCLUSIONS.partialWithHostException);
    assert.equal(accepted.task.verificationConclusion.lastExitCode, 3);
    assert.equal(accepted.hostAcceptance.verificationException.checkId, 'opt-mypy');
    assert.equal(accepted.hostAcceptance.verificationException.lastExitCode, 3);
    assert.equal(accepted.hostAcceptance.verificationException.residualRisk, 'type check deferred to CI');
    assert.equal(await readFile(join(h.repoPath, 'opt-feature.js'), 'utf8'), 'export const feature = true;\n');

    // Restart with fresh HistoryStore & JobEngine -> semantics stay 100% consistent!
    const freshHistory = new HistoryStore(h.dataDir);
    const freshRow = (await freshHistory.load()).find((r) => r.taskId === started.taskId);
    const freshEngine = new JobEngine({ ...h.engine.deps, history: freshHistory, decisions: null, delegationEnabled: true });
    try {
      const restored = freshEngine.historyViewOf(freshRow);
      assert.equal(restored.execution.verification.status, 'failed');
      assert.equal(restored.verificationConclusion.code, VERIFICATION_CONCLUSIONS.partialWithHostException);
      assert.equal(restored.verificationConclusion.lastExitCode, 3);
      assert.equal(restored.hostAcceptance.verificationException.checkId, 'opt-mypy');
      assert.equal(restored.hostAcceptance.verificationException.residualRisk, 'type check deferred to CI');
    } finally {
      await freshEngine.dispose();
    }

    // --- B04c: Same batch has a failing MANDATORY check alongside failing optional check -> MUST FAIL & block ---
    const tMandatoryFail = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'B04c mandatory failure alongside optional failure',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      verificationPlan: [
        { id: 'unit-core', argv: [process.execPath, 'unit-fail.mjs'] },
        { id: 'opt-mypy', argv: [process.execPath, 'opt-mypy.mjs'], optional: true },
      ],
    });
    const mandatorySettled = await h.waitForSettled(tMandatoryFail.taskId);
    assert.equal(mandatorySettled.state, 'failed', 'B04c: mandatory check failure must fail the task even when an optional check also failed');
    assert.equal(mandatorySettled.error?.code, 'JOB_VERIFICATION_BLOCKED');
  } finally {
    await h.close();
  }
});

// ============================================================================
// C04 (P1): Multiple pre-declared optional checks retain per-check decision,
// exitCode, reason, and residualRisk identically across live & disk reload
// ============================================================================

test('C04: two pre-declared optional checks require both decisions, persist per-check reasons/risks/exitCodes across reload, and stay partial_with_host_exception', async () => {
  const { readFile, writeFile } = await import('node:fs/promises');
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    sandbox: {
      async confine(argv) {
        return { argv, enforcement: 'full' };
      },
    },
    async onFollowup({ cwd }) {
      await writeFile(join(cwd, 'c04-feature.js'), 'export const c04 = true;\n', 'utf8');
      await writeFile(join(cwd, 'unit-pass.mjs'), 'console.log("ok");\n', 'utf8');
      await writeFile(join(cwd, 'opt-mypy.mjs'), 'process.exit(3);\n', 'utf8');
      await writeFile(join(cwd, 'opt-lint.mjs'), 'process.exit(4);\n', 'utf8');
      return 'implemented c04';
    },
  });
  let freshEngine = null;
  try {
    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'C04 dual optional checks',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      verificationPlan: [
        { id: 'unit-core', argv: [process.execPath, 'unit-pass.mjs'] },
        { id: 'opt-mypy', argv: [process.execPath, 'opt-mypy.mjs'], optional: true },
        { id: 'opt-lint', argv: [process.execPath, 'opt-lint.mjs'], optional: true },
      ],
    });
    const settled = await h.waitForSettled(started.taskId);
    assert.equal(settled.state, 'awaiting-host-review');
    assert.equal(settled.execution.verification.status, 'failed');

    const summary = h.engine.decisions.taskDecisionSummary(started.taskId);
    assert.equal(summary.openCount, 2, 'C04: both failed optional checks must generate open decisions');
    const decMypy = summary.items.find((d) => d.checkId === 'opt-mypy');
    const decLint = summary.items.find((d) => d.checkId === 'opt-lint');
    assert.ok(decMypy && decLint);

    // Resolve ONLY the first optional check -> acceptance MUST STILL BE BLOCKED!
    await h.engine.decisions.resolveDecision({
      taskId: started.taskId,
      connectionId: 'local-mcp',
      decisionId: decMypy.decisionId,
      action: 'mark_non_blocking',
      nonBlockingReason: 'mypy stub missing offline',
      residualRisk: 'mypy deferred to CI',
    });
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: started.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'only mypy resolved',
        candidate: settled.diff.candidate.digest,
      }),
      (err) => err?.code === 'JOB_DECISION_BLOCKING' || err?.code === 'JOB_VERIFICATION_FAILED',
      'C04: unresolved second optional check must block acceptance',
    );
    await assert.rejects(() => readFile(join(h.repoPath, 'c04-feature.js'), 'utf8'), { code: 'ENOENT' });

    // Resolve the second optional check with distinct reason & residualRisk!
    await h.engine.decisions.resolveDecision({
      taskId: started.taskId,
      connectionId: 'local-mcp',
      decisionId: decLint.decisionId,
      action: 'mark_non_blocking',
      nonBlockingReason: 'lint plugin unavailable in airgapped env',
      residualRisk: 'style check deferred to pre-merge CI',
    });

    const accepted = await h.engine.recordHostReview({
      taskId: started.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'Core unit passed; both optional checks waived',
      candidate: settled.diff.candidate.digest,
    });
    assert.equal(accepted.hostAcceptance.accepted, true);
    assert.equal(accepted.promotion.applied, true);
    assert.equal(accepted.task.verificationConclusion.code, VERIFICATION_CONCLUSIONS.partialWithHostException);
    assert.deepEqual(accepted.hostAcceptance.verificationException.checkIds, ['opt-mypy', 'opt-lint']);
    assert.equal(await readFile(join(h.repoPath, 'c04-feature.js'), 'utf8'), 'export const c04 = true;\n');

    // Rebuild fresh HistoryStore & JobEngine (no DecisionStore) -> disk reload MUST stay partial_with_host_exception
    // AND preserve EVERY check's distinct decisionId, exitCode, reason, and residualRisk!
    const freshHistory = new HistoryStore(h.dataDir);
    const freshRow = (await freshHistory.load()).find((r) => r.taskId === started.taskId);
    freshEngine = new JobEngine({ ...h.engine.deps, history: freshHistory, decisions: null, delegationEnabled: true });
    const restored = freshEngine.historyViewOf(freshRow);

    assert.equal(restored.execution.verification.status, 'failed');
    assert.equal(restored.verificationConclusion.code, VERIFICATION_CONCLUSIONS.partialWithHostException, 'C04: reloaded dual-optional conclusion must remain partial_with_host_exception');
    const ex = restored.hostAcceptance.verificationException;
    assert.deepEqual(ex.checkIds, ['opt-mypy', 'opt-lint'], 'C04: checkIds must survive history reload');
    assert.equal(Array.isArray(ex.exceptions), true, 'C04: per-check exceptions[] must survive history reload');
    assert.equal(ex.exceptions.length, 2);

    const byId = new Map(ex.exceptions.map((item) => [item.checkId, item]));
    assert.equal(byId.get('opt-mypy')?.decisionId, decMypy.decisionId);
    assert.equal(byId.get('opt-mypy')?.lastExitCode, 3);
    assert.equal(byId.get('opt-mypy')?.reason, 'mypy stub missing offline');
    assert.equal(byId.get('opt-mypy')?.residualRisk, 'mypy deferred to CI');

    assert.equal(byId.get('opt-lint')?.decisionId, decLint.decisionId);
    assert.equal(byId.get('opt-lint')?.lastExitCode, 4);
    assert.equal(byId.get('opt-lint')?.reason, 'lint plugin unavailable in airgapped env');
    assert.equal(byId.get('opt-lint')?.residualRisk, 'style check deferred to pre-merge CI');

    // Idempotent replay after reload does not fail or double-write.
    const replayed = await freshEngine.recordHistoricalReview(
      { taskId: started.taskId, connectionId: 'local-mcp' },
      'accepted',
      'Core unit passed; both optional checks waived',
      null,
      undefined,
      { candidate: settled.diff.candidate.digest },
    );
    assert.equal(replayed.hostAcceptance.accepted, true);
  } finally {
    if (freshEngine) await freshEngine.dispose();
    await h.close();
  }
});

// ============================================================================
// W1 Counterexample (F4): Real protocol chain MCP -> HTTP -> JobEngine ->
// DecisionStore -> Host Review -> Fresh Engine reload with residualRisk
// ============================================================================

test('F4: residualRisk flows end-to-end across MCP delegate_decision and HTTP POST /decisions to history reload, enforcing strict validation', async () => {
  const { readFile, writeFile } = await import('node:fs/promises');
  const h = await createRealEngineHarness({
    isolation: 'isolated',
    sandbox: {
      async confine(argv) {
        return { argv, enforcement: 'full' };
      },
    },
    async onFollowup({ cwd }) {
      await writeFile(join(cwd, 'f4-feature.js'), 'export const f4 = true;\n', 'utf8');
      await writeFile(join(cwd, 'unit-pass.mjs'), 'console.log("ok");\n', 'utf8');
      await writeFile(join(cwd, 'opt-mypy.mjs'), 'process.exit(3);\n', 'utf8');
      await writeFile(join(cwd, 'opt-lint.mjs'), 'process.exit(4);\n', 'utf8');
      return 'implemented f4';
    },
  });
  let freshEngine = null;
  try {
    const httpHandler = createExecutionHandler({ engine: h.engine });
    const callHttp = async (method, path, body, connectionId = 'local-mcp') => {
      const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
      const req = {
        method,
        url: `${EXECUTION_PREFIX}${path}`,
        headers: { host: '127.0.0.1:41567', 'content-type': 'application/json' },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; },
      };
      let status = 200;
      let payload = '';
      const res = {
        writeHead(s) { status = s; },
        end(buf) { payload = String(buf ?? ''); },
      };
      await httpHandler(req, res, { connection: { connectionId, label: connectionId } });
      return { status, body: payload ? JSON.parse(payload) : null };
    };

    const mcpServer = createMcpServer({
      async callExecution(route, body) {
        const routePath = route === 'decision' ? '/decisions' : `/${route}`;
        const res = await callHttp('POST', routePath, body, 'local-mcp');
        if (res.status >= 400) {
          const err = new Error(res.body?.error?.message || `HTTP ${res.status}`);
          err.code = res.body?.error?.code;
          err.status = res.status;
          err.details = res.body?.error?.details;
          throw err;
        }
        return res.body;
      },
    });
    await mcpServer.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'F4 end-to-end protocol residualRisk',
      expectedIsolation: 'isolated',
      connectionId: 'local-mcp',
      verificationPlan: [
        { id: 'unit-core', argv: [process.execPath, 'unit-pass.mjs'] },
        { id: 'opt-mypy', argv: [process.execPath, 'opt-mypy.mjs'], optional: true },
        { id: 'opt-lint', argv: [process.execPath, 'opt-lint.mjs'], optional: true },
      ],
    });
    const settled = await h.waitForSettled(started.taskId);
    assert.equal(settled.state, 'awaiting-host-review');

    const summary = h.engine.decisions.taskDecisionSummary(started.taskId);
    assert.equal(summary.openCount, 2);
    const decMypy = summary.items.find((d) => d.checkId === 'opt-mypy');
    const decLint = summary.items.find((d) => d.checkId === 'opt-lint');
    assert.ok(decMypy && decLint);

    // Invalid residualRisk uses must be rejected cleanly on BOTH MCP and HTTP without mutating DecisionStore.
    const badMcpList = await mcpServer.handle({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'delegate_decision', arguments: { action: 'list', residualRisk: 'not allowed on list' } },
    });
    assert.equal(badMcpList.result.isError, true, 'F4: MCP must reject residualRisk on list');

    const badMcpTerm = await mcpServer.handle({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'delegate_decision', arguments: { action: 'resolve', taskId: started.taskId, decisionId: decMypy.decisionId, resolution: 'terminate', residualRisk: 'not allowed on terminate' } },
    });
    assert.equal(badMcpTerm.result.isError, true, 'F4: MCP must reject residualRisk on non mark_non_blocking resolution');

    const badHttpNonString = await callHttp('POST', '/decisions', {
      action: 'resolve', taskId: started.taskId, decisionId: decMypy.decisionId,
      resolution: 'mark_non_blocking', nonBlockingReason: 'ok', residualRisk: 123,
    });
    assert.equal(badHttpNonString.status, 400);
    assert.equal(badHttpNonString.body.error.code, 'DECISION_INVALID');

    const badHttpTooLong = await callHttp('POST', '/decisions', {
      action: 'resolve', taskId: started.taskId, decisionId: decMypy.decisionId,
      resolution: 'mark_non_blocking', nonBlockingReason: 'ok', residualRisk: '险'.repeat(1001),
    });
    assert.equal(badHttpTooLong.status, 400);
    assert.equal(badHttpTooLong.body.error.code, 'DECISION_INVALID');

    const badHttpEmpty = await callHttp('POST', '/decisions', {
      action: 'resolve', taskId: started.taskId, decisionId: decMypy.decisionId,
      resolution: 'mark_non_blocking', nonBlockingReason: 'ok', residualRisk: '   ',
    });
    assert.equal(badHttpEmpty.status, 400);
    assert.equal(badHttpEmpty.body.error.code, 'DECISION_INVALID');

    const badHttpWrongConn = await callHttp('POST', '/decisions', {
      action: 'resolve', taskId: started.taskId, decisionId: decMypy.decisionId,
      resolution: 'mark_non_blocking', nonBlockingReason: 'wrong conn', residualRisk: 'should fail',
    }, 'other-connection');
    assert.equal(badHttpWrongConn.status >= 400, true, 'F4: wrong connectionId must be rejected');

    // Stale revision must be rejected without mutating storage.
    const badHttpStaleRev = await callHttp('POST', '/decisions', {
      action: 'resolve', taskId: started.taskId, decisionId: decMypy.decisionId,
      revision: 99, resolution: 'mark_non_blocking', nonBlockingReason: 'stale rev', residualRisk: 'should fail',
    });
    assert.equal(badHttpStaleRev.status >= 400, true, 'F4: stale revision must be rejected');

    // Verify rejected calls did NOT mutate open count.
    assert.equal(h.engine.decisions.taskDecisionSummary(started.taskId).openCount, 2);

    // 1) Resolve first optional check via REAL MCP delegate_decision with Chinese residualRisk!
    const mcpRes = await mcpServer.handle({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: {
        name: 'delegate_decision',
        arguments: {
          action: 'resolve',
          taskId: started.taskId,
          decisionId: decMypy.decisionId,
          revision: decMypy.revision,
          idempotencyKey: 'idem-f4-mypy',
          resolution: 'mark_non_blocking',
          nonBlockingReason: '离线环境缺少 mypy stub',
          residualRisk: '类型检查延后至 CI 门禁复核',
        },
      },
    });
    assert.notEqual(mcpRes.result.isError, true, `F4: MCP delegate_decision must accept residualRisk, got: ${mcpRes.result?.content?.[0]?.text}`);

    // Idempotent replay with same idempotencyKey returns original residualRisk and NEVER overwrites it.
    const replayRes = await callHttp('POST', '/decisions', {
      action: 'resolve',
      taskId: started.taskId,
      decisionId: decMypy.decisionId,
      idempotencyKey: 'idem-f4-mypy',
      resolution: 'mark_non_blocking',
      nonBlockingReason: 'attempted overwrite reason',
      residualRisk: 'attempted overwrite risk',
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.body.idempotent, true);
    assert.equal(replayRes.body.decision?.resolution?.residualRisk, '类型检查延后至 CI 门禁复核');

    // Only one optional check resolved -> acceptance MUST STILL BE BLOCKED and source repo untouched.
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: started.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'only mypy resolved',
        candidate: settled.diff.candidate.digest,
      }),
      (err) => err?.code === 'JOB_DECISION_BLOCKING' || err?.code === 'JOB_VERIFICATION_FAILED',
    );
    await assert.rejects(() => readFile(join(h.repoPath, 'f4-feature.js'), 'utf8'), { code: 'ENOENT' });

    // 2) Resolve second optional check via REAL HTTP POST /decisions with distinct residualRisk!
    const httpRes = await callHttp('POST', '/decisions', {
      action: 'resolve',
      taskId: started.taskId,
      decisionId: decLint.decisionId,
      resolution: 'mark_non_blocking',
      nonBlockingReason: 'lint plugin unavailable offline',
      residualRisk: 'rerun eslint in pre-merge pipeline',
    });
    assert.equal(httpRes.status, 200, `F4: HTTP POST /decisions must accept residualRisk, got ${httpRes.status}: ${JSON.stringify(httpRes.body)}`);

    // Accept via engine and verify fresh reload without DecisionStore preserves BOTH distinct risks!
    const accepted = await h.engine.recordHostReview({
      taskId: started.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'Core passed; both optional checks waived via real protocol',
      candidate: settled.diff.candidate.digest,
    });
    assert.equal(accepted.hostAcceptance.accepted, true);
    assert.equal(accepted.promotion.applied, true);
    assert.equal(accepted.task.verificationConclusion.code, VERIFICATION_CONCLUSIONS.partialWithHostException);

    const freshHistory = new HistoryStore(h.dataDir);
    const freshRow = (await freshHistory.load()).find((r) => r.taskId === started.taskId);
    freshEngine = new JobEngine({ ...h.engine.deps, history: freshHistory, decisions: null, delegationEnabled: true });
    const restored = freshEngine.historyViewOf(freshRow);
    assert.equal(restored.verificationConclusion.code, VERIFICATION_CONCLUSIONS.partialWithHostException);
    const byId = new Map(restored.hostAcceptance.verificationException.exceptions.map((item) => [item.checkId, item]));
    assert.equal(byId.get('opt-mypy')?.decisionId, decMypy.decisionId);
    assert.equal(byId.get('opt-mypy')?.lastExitCode, 3);
    assert.equal(byId.get('opt-mypy')?.reason, '离线环境缺少 mypy stub');
    assert.equal(byId.get('opt-mypy')?.residualRisk, '类型检查延后至 CI 门禁复核');
    assert.equal(byId.get('opt-lint')?.decisionId, decLint.decisionId);
    assert.equal(byId.get('opt-lint')?.lastExitCode, 4);
    assert.equal(byId.get('opt-lint')?.reason, 'lint plugin unavailable offline');
    assert.equal(byId.get('opt-lint')?.residualRisk, 'rerun eslint in pre-merge pipeline');
  } finally {
    if (freshEngine) await freshEngine.dispose();
    await h.close();
  }
});
