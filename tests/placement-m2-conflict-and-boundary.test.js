// M2 real-Git tests: T-CONFLICT-RESUME (single task), T-BOUNDARY (hard/soft + ack),
// T-REAP (4-layer residual process cleanup), K9 isolated workspace titles, and T-SLOT/T-RESUME.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { JOB_CODES, TASK_STATES } from '../src/jobs/engine.js';
import { createExecutionHandler, EXECUTION_PREFIX } from '../src/http/execution-plane.js';
import { isolatedWorkspaceTitle } from '../src/runtime/session-placement.js';
import { buildWorkerPrompt } from '../src/runtime/worker-prompt.js';
import {
  BoundaryObserver,
  IsolatedPlacement,
  PLACEMENT_CODES,
  SlotPool,
  inspectToolCallForBoundary,
  reapSlotProcesses,
} from '../src/workspace/placement/index.js';
import { readStoreRef } from '../src/workspace/placement/store.js';
import { WorkspaceLocks } from '../src/workspace/locks.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { cleanupDirs, git, initRealRepo, makeTempDir, pathExists, writeRepoFile } from './helpers/placement-git.js';

async function postJson(baseUrl, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

test('T-CONFLICT-RESUME: conflict continuation checks out conflictO, overlays Worker non-conflicting edits + markers, and preserves user-only.txt', async () => {
  let round = 0;
  let observedSlotOnRound2 = null;

  const h = await createRealEngineHarness({
    files: {
      'shared.js': 'line1\nline2-base\nline3\nline4\n',
      'worker-only.js': 'export const w = 1;\n',
      'user-edit.txt': 'user-v1\n',
    },
    onFollowup: async ({ cwd }) => {
      round += 1;
      if (round === 1) {
        await writeRepoFile(cwd, 'shared.js', 'line1\nline2-worker\nline3\nline4\n');
        await writeRepoFile(cwd, 'worker-only.js', 'export const w = 2;\n');
        await writeRepoFile(cwd, 'src/nested/new.js', 'worker addition\n');
        return 'round 1 edited shared.js and worker-only.js';
      }
      // Round 2: conflict continuation slot MUST already contain:
      //  - user-only.txt added by user during round 1
      //  - user-edit.txt updated by user during round 1
      //  - worker-only.js non-conflicting change from round 1
      //  - shared.js conflict markers from three-way merge
      observedSlotOnRound2 = {
        nested: await readFile(join(cwd, 'src/nested/new.js'), 'utf8'),
        misplaced: await pathExists(join(cwd, 'nested/new.js')),
        userOnlyExists: await pathExists(join(cwd, 'user-only.txt')),
        userOnlyText: await readFile(join(cwd, 'user-only.txt'), 'utf8').catch(() => null),
        userEditText: await readFile(join(cwd, 'user-edit.txt'), 'utf8').catch(() => null),
        workerOnlyText: await readFile(join(cwd, 'worker-only.js'), 'utf8').catch(() => null),
        sharedText: await readFile(join(cwd, 'shared.js'), 'utf8').catch(() => null),
      };
      // Resolve conflict in shared.js by combining both edits; leave user-only.txt untouched!
      await writeRepoFile(cwd, 'shared.js', 'line1\nline2-user-and-worker\nline3\nline4\n');
      return 'resolved shared.js conflict while keeping user-only.txt';
    },
  });

  try {
    // 1. Run round 1 in isolated slot.
    const t1 = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'Update shared.js and worker-only.js',
    });
    const s1 = await h.waitForSettled(t1.taskId);
    assert.equal(s1.state, TASK_STATES.awaitingHostReview);

    // 2. Concurrently on source S: user edits SAME line of shared.js (conflict!), edits user-edit.txt,
    //    and adds brand-new untracked `user-only.txt`.
    await writeRepoFile(h.repoPath, 'shared.js', 'line1\nline2-user\nline3\nline4\n');
    await writeRepoFile(h.repoPath, 'user-edit.txt', 'user-v2-concurrent\n');
    await writeRepoFile(h.repoPath, 'user-only.txt', 'brand new user file MUST survive\n');

    // 3. Acceptance hits JOB_PROMOTION_CONFLICT with zero writes to S, pinning refs/taskbridge/conflict/<t1>.
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: s1.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        note: 'Try accepting round 1',
      }),
      (err) => err.code === PLACEMENT_CODES.promotionConflict
        && Array.isArray(err.details?.conflictingPaths)
        && err.details.conflictingPaths.includes('shared.js'),
    );
    const conflictO = await readStoreRef(s1.placement.storePath, `refs/taskbridge/conflict/${s1.taskId}`);
    // T-PREFIX: the conflict overlay also has to override the user's diff defaults.
    await git(s1.placement.storePath, ['config', 'diff.noprefix', 'true']);
    assert.match(conflictO ?? '', /^[0-9a-f]{40}$/u, 'conflict ref must pin conflictO');
    assert.equal(await readFile(join(h.repoPath, 'shared.js'), 'utf8'), 'line1\nline2-user\nline3\nline4\n');
    assert.equal(await readFile(join(h.repoPath, 'worker-only.js'), 'utf8'), 'export const w = 1;\n');

    // 4. Host launches conflict continuation via continueFromTaskId.
    const t2 = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'Resolve merge conflict in shared.js',
      continueFromTaskId: s1.taskId,
    });
    const s2 = await h.waitForSettled(t2.taskId);
    assert.equal(s2.state, TASK_STATES.awaitingHostReview);

    // Verify conflict continuation slot state observed by Worker 2!
    assert.equal(observedSlotOnRound2.userOnlyExists, true, 'user-only.txt must exist in conflict-resume slot');
    assert.equal(observedSlotOnRound2.userOnlyText, 'brand new user file MUST survive\n');
    assert.equal(observedSlotOnRound2.userEditText, 'user-v2-concurrent\n');
    assert.equal(observedSlotOnRound2.workerOnlyText, 'export const w = 2;\n', 'Worker non-conflicting edit must be carried over');
    assert.equal(observedSlotOnRound2.nested, 'worker addition\n');
    assert.equal(observedSlotOnRound2.misplaced, false);
    assert.match(observedSlotOnRound2.sharedText, /<<<<<<<[\s\S]*=======[\s\S]*>>>>>>>/u, 'conflicting file must have 3-way conflict markers');

    // Verify new task base is anchored to conflictO and review diff does NOT touch user-only.txt.
    assert.equal(s2.placement.base, conflictO, 'conflict continuation base must be conflictO');
    assert.deepEqual(s2.placement.conflictContext?.conflictingPaths, ['shared.js']);
    assert.equal(s2.diff.files.some((f) => f.path === 'user-only.txt'), false, 'user-only.txt must not appear as deleted/changed');
    assert.equal(s2.diff.files.some((f) => f.path === 'shared.js'), true);
    assert.equal(s2.diff.files.some((f) => f.path === 'worker-only.js'), true);

    // 5. Accept round 2 -> cleanly promotes onto S preserving user-only.txt, user-edit.txt, worker-only.js, and resolved shared.js!
    const reviewed2 = await h.engine.recordHostReview({
      taskId: s2.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      note: 'Accept resolved conflict continuation',
    });
    assert.equal(reviewed2.promotion?.applied, true);
    assert.equal(reviewed2.promotion?.state, 'applied');
    assert.equal(await readFile(join(h.repoPath, 'user-only.txt'), 'utf8'), 'brand new user file MUST survive\n');
    assert.equal(await readFile(join(h.repoPath, 'user-edit.txt'), 'utf8'), 'user-v2-concurrent\n');
    assert.equal(await readFile(join(h.repoPath, 'worker-only.js'), 'utf8'), 'export const w = 2;\n');
    assert.equal(await readFile(join(h.repoPath, 'shared.js'), 'utf8'), 'line1\nline2-user-and-worker\nline3\nline4\n');
    // Resolved parent conflict ref cleaned up after durable write.
    assert.equal(await readStoreRef(s1.placement.storePath, `refs/taskbridge/conflict/${s1.taskId}`), null);
  } finally {
    await h.close();
  }
});

test('T-BOUNDARY: boundary observer detects hard/soft signals, blocks acceptance with JOB_BOUNDARY_VIOLATION, and allows explicit ack via HTTP', async () => {
  // Part A: Pure unit coverage for inspectToolCallForBoundary & BoundaryObserver + worker prompt rule.
  const scratch = await makeTempDir('tb-boundary-unit-');
  const srcDir = join(scratch, 'source');
  const storeDir = join(scratch, 'slots', 'repo', 'store.git');
  const slotDir = join(scratch, 'slots', 'repo', 'slot-1');
  try {
    const promptText = buildWorkerPrompt({
      taskId: 't-prompt',
      prompt: 'Do work',
      workspacePath: slotDir,
      sourcePath: srcDir,
      isolation: 'isolated',
      sandboxMode: 'danger-full-access',
    });
    assert.match(promptText, /Isolated workspace boundary:/u);
    assert.ok(promptText.includes(slotDir));
    assert.ok(promptText.includes(srcDir));

    const obs = new BoundaryObserver({ sourcePath: srcDir, storePath: storeDir, executionPath: slotDir });
    // In-slot edit is clean.
    obs.observe({ type: 'tool/call', data: { name: 'edit_file', arguments: { path: join(slotDir, 'app.js') } } });
    assert.equal(obs.hasHardViolation, false);
    assert.equal(obs.warnings.length, 0);

    // Edit targeting S -> hard violation.
    obs.observe({ type: 'tool/call', data: { name: 'write_file', arguments: { path: join(srcDir, 'app.js') } } });
    assert.equal(obs.hasHardViolation, true);
    assert.equal(obs.violations[0].kind, 'edit-outside-slot');
    assert.equal(obs.violations[0].area, 'source');

    // Shell cwd inside Store -> hard violation.
    obs.observe({ type: 'tool/call', data: { name: 'bash', arguments: { cwd: storeDir, command: 'git log' } } });
    assert.equal(obs.violations.length, 2);
    assert.equal(obs.violations[1].kind, 'command-cwd-outside-slot');
    assert.equal(obs.violations[1].area, 'store');

    // Shell command referencing S with write op (cwd in slot) -> soft warning only.
    const soft = inspectToolCallForBoundary(
      { type: 'tool/call', data: { name: 'pwsh', arguments: { cwd: slotDir, command: `Set-Content "${join(srcDir, 'leak.txt')}" "oops"` } } },
      { sourcePath: srcDir, storePath: storeDir, executionPath: slotDir },
    );
    assert.equal(soft.violations.length, 0);
    assert.equal(soft.warnings.length, 1);
    assert.equal(soft.warnings[0].severity, 'soft');

    // Sibling prefix (`source-cache`) before real S path must NOT hide the later write to S.
    const siblingPrefixOnly = inspectToolCallForBoundary(
      { type: 'tool/call', data: { name: 'bash', arguments: { cwd: slotDir, command: `cp "${srcDir}-cache/a.txt" "${slotDir}/a.txt"` } } },
      { sourcePath: srcDir, storePath: storeDir, executionPath: slotDir },
    );
    assert.equal(siblingPrefixOnly.warnings.length, 0);
    const siblingThenReal = inspectToolCallForBoundary(
      { type: 'tool/call', data: { name: 'bash', arguments: { cwd: slotDir, command: `cp "${srcDir}-cache/a.txt" "${join(srcDir, 'a.txt')}"` } } },
      { sourcePath: srcDir, storePath: storeDir, executionPath: slotDir },
    );
    assert.equal(siblingThenReal.warnings.length, 1);
    assert.equal(siblingThenReal.warnings[0].area, 'source');
  } finally {
    await cleanupDirs(scratch);
  }

  // Part B: End-to-end JobEngine + HTTP /tasks/review enforcement and explicit acknowledgement.
  let repoPathRef = null;
  const h = await createRealEngineHarness({
    files: { 'app.js': 'export const ok = 1;\n' },
    onFollowup: async ({ cwd, emit }) => {
      await writeRepoFile(cwd, 'app.js', 'export const ok = 2;\n');
      // Emit a hard boundary violation event (edit targeting source S) + a soft warning event.
      emit({
        type: 'tool/call',
        data: {
          callId: 'call-boundary-1',
          name: 'edit_file',
          arguments: JSON.stringify({ path: join(repoPathRef, 'app.js') }),
        },
      });
      emit({
        type: 'tool/call',
        data: {
          callId: 'call-boundary-2',
          name: 'bash',
          arguments: JSON.stringify({ cwd, command: `echo hi > "${join(repoPathRef, 'note.txt')}"` }),
        },
      });
      return 'edited app.js';
    },
  });
  repoPathRef = h.repoPath;

  const server = http.createServer(createExecutionHandler({
    engine: h.engine,
    runGit: h.deps.runGit,
    settings: h.settings,
    logger: { info() {}, warn() {} },
    getBindHost: () => '127.0.0.1',
  }));

  try {
    const started = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'Edit app.js',
    });
    const settled = await h.waitForSettled(started.taskId);
    assert.equal(settled.state, TASK_STATES.awaitingHostReview);
    assert.equal(settled.placement?.boundaryViolations?.length, 1);
    assert.equal(settled.placement?.boundaryWarnings?.length, 1);

    // Persisted in history.json too!
    const stored = await h.engine.storedTaskRow(settled.taskId, 'local-mcp');
    assert.equal(stored?.placement?.boundaryViolations?.length, 1);
    assert.equal(stored?.placement?.boundaryWarnings?.length, 1);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}${EXECUTION_PREFIX}`;

    // Without acknowledgeBoundaryViolation -> refused with JOB_BOUNDARY_VIOLATION, zero writes to S!
    const refused = await postJson(baseUrl, '/tasks/review', {
      taskId: settled.taskId,
      decision: 'accepted',
      note: 'Try accept without ack',
    });
    assert.equal(refused.json?.error?.code, JOB_CODES.boundaryViolation);
    assert.equal(await readFile(join(h.repoPath, 'app.js'), 'utf8'), 'export const ok = 1;\n');

    // With acknowledgeBoundaryViolation: true -> accepted and promoted!
    const accepted = await postJson(baseUrl, '/tasks/review', {
      taskId: settled.taskId,
      decision: 'accepted',
      note: 'Reviewed boundary violation and confirmed safe to accept',
      acknowledgeBoundaryViolation: true,
    });
    assert.equal(accepted.status, 200, `expected 200, got ${accepted.status}: ${JSON.stringify(accepted.json)}`);
    assert.equal(accepted.json?.ok, true);
    assert.equal(accepted.json?.hostAcceptance?.accepted, true);
    assert.equal(accepted.json?.hostAcceptance?.boundaryViolationAcknowledged, true);
    assert.equal(accepted.json?.promotion?.applied, true);
    assert.equal(await readFile(join(h.repoPath, 'app.js'), 'utf8'), 'export const ok = 2;\n');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await h.close();
  }
});

test('T-REAP & K9: residual slot background process is reaped on slot reuse, and isolated workspaces get K9 titles', async () => {
  // Isolated workspace title checks (`[TB] <repoName>`).
  assert.equal(isolatedWorkspaceTitle('E:\\projects\\croner'), '[TB] croner');
  assert.equal(isolatedWorkspaceTitle('E:\\projects\\MyWebsite'), '[TB] MyWebsite');
  assert.equal(isolatedWorkspaceTitle('/work/Sphinx'), '[TB] Sphinx');

  let bgChild = null;
  let capturedSlotPath = null;
  let round = 0;

  const h = await createRealEngineHarness({
    files: { '.gitignore': 'node_modules/\n', 'a.txt': 'v1\n' },
    onFollowup: async ({ cwd }) => {
      round += 1;
      capturedSlotPath = cwd;
      if (round === 1) {
        // Create ignored dependency dir + untracked junk file + real background residual process referencing slotPath.
        await writeRepoFile(cwd, 'node_modules/fake-dep/index.js', 'module.exports = 1;\n');
        await writeRepoFile(cwd, 'untracked-junk.tmp', 'should be cleaned\n');
        await writeRepoFile(cwd, 'a.txt', 'v2\n');
        const markerScript = join(cwd, 'node_modules', 'fake-dep', 'daemon.js');
        await writeRepoFile(cwd, 'node_modules/fake-dep/daemon.js', 'setInterval(() => {}, 30000);\n');
        bgChild = spawn(process.execPath, [markerScript], {
          cwd,
          stdio: 'ignore',
          windowsHide: true,
        });
        await new Promise((r) => { setTimeout(r, 250); });
        // Confirm child is alive before task 1 finishes.
        process.kill(bgChild.pid, 0);
        return 'round 1 spawned residual process';
      }
      return 'round 2 reused cleaned slot';
    },
  });

  try {
    const t1 = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'Round 1 with residual background process',
    });
    const s1 = await h.waitForSettled(t1.taskId);
    assert.equal(s1.state, TASK_STATES.awaitingHostReview);
    // Workspace title for isolated slot-1 MUST be `[TB] <repoName>` (repo dir is named `repo`).
    assert.equal(s1.execution?.conversation?.workspaceTitle, '[TB] repo');

    // Verify background process is still alive right after task 1, then run task 2 to reuse the same slot ->
    // Layer 3 `reapSlotProcesses` MUST terminate `bgChild`, preserve `node_modules/`, and clean `untracked-junk.tmp`!
    assert.ok(bgChild && Number.isInteger(bgChild.pid));
    let aliveBeforeReuse = false;
    try {
      process.kill(bgChild.pid, 0);
      aliveBeforeReuse = true;
    } catch {
      aliveBeforeReuse = false;
    }
    assert.equal(aliveBeforeReuse, true, 'background daemon should still be alive before slot reuse');

    const t2 = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'Round 2 reuses slot and reaps residual process',
    });
    const s2 = await h.waitForSettled(t2.taskId);
    assert.equal(s2.state, TASK_STATES.awaitingHostReview);
    assert.equal(s2.executionWorkspacePath, s1.executionWorkspacePath, 'must reuse same slot-1');

    // Wait briefly for OS process table to settle, then verify bgChild is gone!
    await new Promise((r) => { setTimeout(r, 200); });
    let aliveAfterReuse = false;
    try {
      process.kill(bgChild.pid, 0);
      aliveAfterReuse = true;
    } catch {
      aliveAfterReuse = false;
    }
    assert.equal(aliveAfterReuse, false, 'Layer 3 reaper must terminate residual background process on slot reuse');
    // T-SLOT: ignored dependency directory preserved while untracked junk cleaned.
    assert.equal(await pathExists(join(capturedSlotPath, 'node_modules', 'fake-dep', 'index.js')), true);
    assert.equal(await pathExists(join(capturedSlotPath, 'untracked-junk.tmp')), false);
  } finally {
    if (bgChild?.pid) {
      try { process.kill(bgChild.pid, 'SIGKILL'); } catch {}
    }
    await h.close();
  }
});

test('T-SLOT & T-RESUME: in-place verification drift refuses acceptance, while slot reuse falls back cleanly to Store immutable T', async () => {
  let round = 0;
  const h = await createRealEngineHarness({
    files: {
      'app.js': 'export const n = 1;\n',
      'smoke.test.js': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('ok', () => { assert.equal(1, 1); });",
        '',
      ].join('\n'),
    },
    onFollowup: async ({ cwd }) => {
      round += 1;
      await writeRepoFile(cwd, 'app.js', `export const n = ${round + 1};\n`);
      return `round ${round}`;
    },
  });

  try {
    // Task 1 with verificationPlan -> sealed into T1 in slot-1.
    const t1 = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'Verified round 1',
      verificationPlan: [{ argv: ['node', '--test', 'smoke.test.js'] }],
    });
    const s1 = await h.waitForSettled(t1.taskId);
    assert.equal(s1.state, TASK_STATES.awaitingHostReview);
    assert.equal(s1.execution?.verification?.status, 'passed');

    // Tamper with slot-1 IN PLACE while lastSealedTaskId is still s1.taskId -> acceptance MUST fail with JOB_CANDIDATE_DRIFT!
    await writeRepoFile(s1.executionWorkspacePath, 'app.js', 'export const n = 999; // tampered!\n');
    await assert.rejects(
      () => h.engine.recordHostReview({
        taskId: s1.taskId,
        connectionId: 'local-mcp',
        decision: 'accepted',
        candidate: s1.diff.candidate.digest,
        note: 'Try accept drifted in-place slot',
      }),
      (err) => err.code === 'JOB_CANDIDATE_DRIFT',
    );
    assert.equal(await readFile(join(h.repoPath, 'app.js'), 'utf8'), 'export const n = 1;\n');

    // Now Task 2 runs and reuses slot-1 (advancing lastSealedTaskId to t2).
    const t2 = await h.engine.start({
      workspacePath: h.repoPath,
      prompt: 'Round 2 reuses slot-1',
    });
    const s2 = await h.waitForSettled(t2.taskId);
    assert.equal(s2.state, TASK_STATES.awaitingHostReview);

    // Now accepting Task 1 falls back cleanly to immutable T1 in Store (skipped-slot-reused) and promotes n = 2!
    const accepted1 = await h.engine.recordHostReview({
      taskId: s1.taskId,
      connectionId: 'local-mcp',
      decision: 'accepted',
      candidate: s1.diff.candidate.digest,
      note: 'Accept Task 1 from Store after slot reuse',
    });
    assert.equal(accepted1.promotion?.applied, true);
    assert.equal(accepted1.promotion?.environmentRecheck, 'skipped-slot-reused');
    assert.equal(await readFile(join(h.repoPath, 'app.js'), 'utf8'), 'export const n = 2;\n');
  } finally {
    await h.close();
  }
});
