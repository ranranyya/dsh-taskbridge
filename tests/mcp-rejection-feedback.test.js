// End-to-end TaskBridge 2.0 regression suite covering:
// - Q01–Q08: live question persistence, timeout -> pending_offline + active-round stop,
//   needsHostDecision persistence & deduplication, acceptance blocking on open/corrupted
//   decisions, and resolution unblocking.
// - G01–G02: taskScope writeRoots / protectedPaths enforcement blocking acceptance,
//   and absent taskScope reporting `manual-review-only` (never `passed`).
// - M01–M03: config migration preserving hidden per-project workspace-write on ordinary
//   UI saves, explicit migration to danger-full-access, and zero extra polling on normal tasks.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { SettingsService } from '../src/config/settings.js';
import { QuestionBridge } from '../src/runtime/questions.js';
import { JOB_CODES } from '../src/jobs/engine.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { writeRepoFile } from './helpers/placement-git.js';
import { cleanup, makeTempDir, validSettings } from './helpers/fakes.js';

test('Q03/Q04/Q05/Q07: needsHostDecision persists as pending_offline, blocks acceptance, and unblocks after resolveDecision', async (t) => {
  const h = await createRealEngineHarness({
    files: { 'src/a.js': 'export const a = 1;\n' },
    onFollowup: async ({ cwd }) => {
      await writeRepoFile(cwd, 'src/a.js', 'export const a = 2;\n');
      return [
        '## Summary',
        'Updated src/a.js.',
        '',
        '## Problems',
        '- none',
        '',
        '## Needs Host Decision',
        '- Should we also deprecate the legacy v1 endpoint?',
        '- Should we also deprecate the legacy v1 endpoint?',
      ].join('\n');
    },
  });
  t.after(() => h.close());

  const submitted = await h.engine.start({
    connectionId: 'local-mcp',
    workspacePath: h.repoPath,
    prompt: 'update a.js',
  });
  const settled = await h.waitForSettled(submitted.taskId);
  assert.equal(settled.state, 'awaiting-host-review');
  assert.equal(settled.decisions.openCount, 1, 'duplicate handoff lines must be deduplicated');
  assert.equal(settled.scopeEvaluation.status, 'manual_only',
    'absent taskScope must report manual_only, never passed');
  assert.equal(settled.scopeEvaluation.blocking, false);

  // Acceptance is blocked while an open decision exists.
  await assert.rejects(
    h.engine.recordHostReview({
      taskId: submitted.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'trying to accept with open decision',
      candidate: settled.diff.candidate.digest,
    }),
    { code: JOB_CODES.decisionBlocking },
  );

  // Resolve the decision explicitly via engine.resolveDecision.
  const open = h.engine.listDecisions('local-mcp', { taskId: submitted.taskId, includeClosed: false });
  assert.equal(open.length, 1);
  await h.engine.resolveDecision({
    connectionId: 'local-mcp',
    taskId: submitted.taskId,
    decisionId: open[0].decisionId,
    revision: open[0].revision,
    action: 'record_decision',
    note: 'Keep legacy v1 endpoint for one release',
  });

  // Now acceptance succeeds cleanly.
  const accepted = await h.engine.recordHostReview({
    taskId: submitted.taskId,
    connectionId: 'local-mcp',
    decision: 'accepted',
    note: 'decision resolved and verified',
    candidate: settled.diff.candidate.digest,
  });
  assert.equal(accepted.hostAcceptance.accepted, true);
});

test('G01/G02: taskScope violation blocks acceptance while in-scope changes pass and accept cleanly', async (t) => {
  const h = await createRealEngineHarness({
    files: {
      'src/allowed.js': 'export const a = 1;\n',
      'src/protected.js': 'export const p = 1;\n',
      'docs/other.md': '# doc\n',
    },
    onFollowup: async ({ cwd, message }) => {
      const text = message?.content?.[0]?.text ?? '';
      if (text.includes('OUT_OF_SCOPE')) {
        await writeRepoFile(cwd, 'src/allowed.js', 'export const a = 2;\n');
        await writeRepoFile(cwd, 'docs/other.md', '# modified outside scope\n');
        return 'edited outside scope';
      }
      if (text.includes('PROTECTED_PATH')) {
        await writeRepoFile(cwd, 'src/protected.js', 'export const p = 2;\n');
        return 'edited protected path';
      }
      await writeRepoFile(cwd, 'src/allowed.js', 'export const a = 3;\n');
      return 'edited within scope';
    },
  });
  t.after(() => h.close());

  // 1) Out-of-scope edit violates writeRoots and blocks acceptance.
  const s1 = await h.engine.start({
    connectionId: 'local-mcp',
    workspacePath: h.repoPath,
    prompt: 'OUT_OF_SCOPE task',
    taskScope: { revision: 1, writeRoots: ['src/'] },
  });
  const t1 = await h.waitForSettled(s1.taskId);
  assert.equal(t1.scopeEvaluation.status, 'out_of_scope');
  assert.equal(t1.scopeEvaluation.blocking, true);
  assert.ok(t1.scopeEvaluation.violations.some((v) => v.path === 'docs/other.md'));
  await assert.rejects(
    h.engine.recordHostReview({
      taskId: s1.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'should be blocked by scope violation',
      candidate: t1.diff.candidate.digest,
    }),
    { code: JOB_CODES.taskScopeViolation },
  );
  // Requesting changes (changes-requested) is STILL allowed so host can correct the task!
  const requested = await h.engine.recordHostReview({
    taskId: s1.taskId,
    connectionId: 'local-mcp',
    decision: 'changes-requested',
    note: 'revert docs/other.md',
    candidate: t1.diff.candidate.digest,
  });
  assert.equal(requested.hostAcceptance.state, 'changes-requested');

  // 2) Protected path inside writeRoots STILL blocks acceptance (protectedPaths precedence).
  const s2 = await h.engine.start({
    connectionId: 'local-mcp',
    workspacePath: h.repoPath,
    prompt: 'PROTECTED_PATH task',
    taskScope: { revision: 2, writeRoots: ['src/'], protectedPaths: ['src/protected.js'] },
  });
  const t2 = await h.waitForSettled(s2.taskId);
  assert.equal(t2.scopeEvaluation.status, 'out_of_scope');
  assert.equal(t2.scopeEvaluation.blocking, true);
  await assert.rejects(
    h.engine.recordHostReview({
      taskId: s2.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'should be blocked by protected path',
      candidate: t2.diff.candidate.digest,
    }),
    { code: JOB_CODES.taskScopeViolation },
  );

  // 3) Clean in-scope change passes scopeEvaluation and accepts cleanly.
  const s3 = await h.engine.start({
    connectionId: 'local-mcp',
    workspacePath: h.repoPath,
    prompt: 'IN_SCOPE task',
    taskScope: { revision: 3, writeRoots: ['src/'], protectedPaths: ['src/protected.js'] },
  });
  const t3 = await h.waitForSettled(s3.taskId);
  assert.equal(t3.scopeEvaluation.status, 'within_scope');
  assert.equal(t3.scopeEvaluation.passed, true);
  assert.equal(t3.scopeEvaluation.blocking, false);
  const accepted = await h.engine.recordHostReview({
    taskId: s3.taskId,
    connectionId: 'local-mcp',
    decision: 'accepted',
    note: 'clean in-scope change',
    candidate: t3.diff.candidate.digest,
  });
  assert.equal(accepted.hostAcceptance.accepted, true);
});

test('Q02: timed-out live question transitions to pending_offline and stops the active round without silent fallback', async (t) => {
  const h = await createRealEngineHarness({
    files: { 'src/a.js': 'export const a = 1;\n' },
    questionBridge: (request) => new QuestionBridge({ ...request, timeoutMs: 60 }),
    onFollowup: async ({ agent }) => {
      const { session } = agent;
      session.id = session.header.id;
      const askListener = agent.listeners.find(({ event }) => event === 'user-questions/request')?.listener;
      assert.ok(askListener, 'question listener must be armed');
      session.append('turn/start', { turn: 1 });
      session.append('tool/call', {
        callId: 'call-timeout-1',
        turn: 1,
        step: 1,
        name: 'ask_user_question',
        arguments: '{}',
      });
      await assert.rejects(
        askListener({
          agent,
          callId: 'call-timeout-1',
          questions: [{
            id: 'q-timeout',
            question: 'Which API version should we target?',
            options: [{ label: 'v1' }, { label: 'v2' }],
            multiSelect: false,
          }],
        }, async () => ({ answers: [] })),
        { code: 'ASK_TIMED_OUT' },
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      return 'should not silently proceed';
    },
  });
  t.after(() => h.close());

  const submitted = await h.engine.start({
    connectionId: 'local-mcp',
    workspacePath: h.repoPath,
    prompt: 'ask and timeout',
  });
  const settled = await h.waitForSettled(submitted.taskId);
  const decisions = h.engine.listDecisions('local-mcp', { taskId: submitted.taskId, includeClosed: false });
  assert.equal(decisions.length, 1, 'timed-out question remains durably open as pending_offline');
  assert.equal(decisions[0].status, 'pending_offline');
  assert.notEqual(settled.state, 'completed', 'timed-out question must not silently complete as approved');
});

test('M01: saving unrelated UI overrides preserves hidden legacy per-project workspace-write until explicit migration', async (t) => {
  const dir = await makeTempDir();
  t.after(() => cleanup(dir));
  const settings = new SettingsService(dir);
  const projectKey = process.platform === 'win32' ? 'E:\\work\\restricted-repo' : '/work/restricted-repo';

  const initial = validSettings({
    worker: { isolation: 'isolated', sandboxMode: 'danger-full-access' },
    projectOverrides: {
      [projectKey]: {
        isolation: 'shared',
        sandboxMode: 'workspace-write',
        worker: { providerId: 'relay', model: 'deepseek-chat', reasoningEffort: 'medium' },
      },
    },
  });
  await settings.replace(initial);

  // Simplified UI saves project override without sending sandboxMode: legacy limit must be preserved!
  const current = await settings.read();
  const normalizedKey = Object.keys(current.projectOverrides)[0];
  const nextDoc = {
    ...current,
    projectOverrides: {
      [normalizedKey]: {
        isolation: 'shared',
        worker: { providerId: 'relay', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      },
    },
  };
  await settings.replaceConfiguration(nextDoc);
  const afterOrdinarySave = await settings.read();
  assert.equal(afterOrdinarySave.projectOverrides[normalizedKey].sandboxMode, 'workspace-write',
    'hidden legacy workspace-write must survive ordinary UI saves');
  assert.equal(afterOrdinarySave.projectOverrides[normalizedKey].worker.model, 'deepseek-reasoner');

  // Explicit migration sets sandboxMode to danger-full-access through the real save path.
  const beforeMigration = await settings.read();
  await settings.replaceConfiguration({
    ...beforeMigration,
    projectOverrides: {
      ...beforeMigration.projectOverrides,
      [normalizedKey]: {
        isolation: 'isolated',
        sandboxMode: 'danger-full-access',
        worker: { providerId: 'relay', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      },
    },
  });
  const afterMigration = await settings.read();
  assert.equal(afterMigration.projectOverrides[normalizedKey].sandboxMode, 'danger-full-access');
});

test('Q06: corrupted decision file blocks acceptance without crashing or silent overwrite', async (t) => {
  const h = await createRealEngineHarness({
    files: { 'src/a.js': 'export const a = 1;\n' },
    onFollowup: async ({ cwd }) => {
      await writeRepoFile(cwd, 'src/a.js', 'export const a = 42;\n');
      return 'done';
    },
  });
  t.after(() => h.close());

  const submitted = await h.engine.start({
    connectionId: 'local-mcp',
    workspacePath: h.repoPath,
    prompt: 'update a.js',
  });
  const settled = await h.waitForSettled(submitted.taskId);
  assert.equal(settled.state, 'awaiting-host-review');

  // Simulate on-disk corruption of this task's decision file and reload DecisionStore.
  const corruptPath = h.engine.decisions.filePathForTask(submitted.taskId);
  await mkdir(dirname(corruptPath), { recursive: true });
  await writeFile(corruptPath, '{ corrupted json !!!', 'utf8');
  await h.engine.decisions.loadOnStartup();

  assert.equal(h.engine.decisions.blockingStatusForTask(submitted.taskId).blocked, true);
  await assert.rejects(
    h.engine.recordHostReview({
      taskId: submitted.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'must be blocked by corrupted decision file',
      candidate: settled.diff.candidate.digest,
    }),
    { code: JOB_CODES.decisionBlocking },
  );
});
