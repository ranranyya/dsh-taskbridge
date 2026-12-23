// Test17 WP03: Unified mode resolution, preflight fail-closed on settings error,
// expectedIsolation equality guard, sharedChangeConfirmation (working-tree & staged),
// SharedPlacement strategy ownership & layering check, and shared preexisting attribution
// (A01, A10, A11, A12, §3.2).

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { JobEngine, JOB_CODES, TASK_STATES } from '../src/jobs/engine.js';
import { preflightWorkspace, PREFLIGHT_REASONS } from '../src/workspace/preflight.js';
import { SharedPlacement } from '../src/workspace/placement/shared.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { writeRepoFile } from './helpers/placement-git.js';
import { createGitRunner } from '../src/workspace/audit.js';

const execFileAsync = promisify(execFile);

async function runGitCmd(cwd, args) {
  await execFileAsync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

test('§3.2 layering: SharedPlacement owns shared strategy with no isolated imports and no stub seal/promote', async () => {
  const src = await readFile(new URL('../src/workspace/placement/shared.js', import.meta.url), 'utf8');
  assert.equal(/from\s+['"][^'"]*(isolated|store|promote|slots)/u.test(src), false, 'shared.js must not import isolated placement modules');
  const sp = new SharedPlacement();
  assert.equal(sp.mode, 'shared');
  assert.equal(sp.supportsSeal, false);
  assert.equal(sp.supportsPromote, false);
  assert.equal(typeof sp.seal, 'undefined', 'SharedPlacement must not expose a fake empty seal() stub');
  assert.equal(typeof sp.promote, 'undefined', 'SharedPlacement must not expose a fake empty promote() stub');
});

test('A12: preflight fails closed when settings cannot be read and blocks workspace-write + isolated', async () => {
  const h = await createRealEngineHarness();
  try {
    const runGit = createGitRunner();
    // 1. Settings read failure must block, never fall back to shared.
    const failedSettings = {
      async read() { throw new Error('disk unreadable'); },
    };
    const blockedRead = await preflightWorkspace({ runGit, settings: failedSettings }, { workspacePath: h.repoPath });
    assert.equal(blockedRead.isolation, 'block');
    assert.equal(blockedRead.reason, PREFLIGHT_REASONS.settingsUnavailable);

    // 2. Project/global workspace-write + isolated must block at preflight (matching engine admission).
    const current = await h.settings.read();
    const restrictedSnapshot = {
      ...current,
      worker: { ...current.worker, isolation: 'isolated' },
      execution: { ...(current.execution ?? {}), sandboxMode: 'workspace-write' },
    };
    const blockedCeiling = await preflightWorkspace({ runGit, settings: restrictedSnapshot }, { workspacePath: h.repoPath });
    assert.equal(blockedCeiling.isolation, 'block');
    assert.equal(blockedCeiling.reason, PREFLIGHT_REASONS.isolationRequiresFullAccess);
  } finally {
    await h.close();
  }
});

test('A01 & A11: sharedChangeConfirmation validates dirty shared checkout, rejects same-path edit or staged change, and attributes preexisting changes', async () => {
  const h = await createRealEngineHarness({
    onFollowup: async ({ cwd }) => {
      await writeRepoFile(cwd, 'worker-file.txt', 'added by worker\n');
      return 'shared done';
    },
  });
  try {
    // Switch this test harness to shared mode.
    const current = await h.settings.read();
    await h.settings.replaceConfiguration({
      ...current,
      worker: { ...current.worker, isolation: 'shared' },
    });

    // Make a preexisting user edit in source checkout.
    await writeFile(join(h.repoPath, 'app.js'), 'user preexisting edit v1\n', 'utf8');

    const runGit = createGitRunner();
    const pre = await preflightWorkspace({ runGit, settings: h.settings }, {
      workspacePath: h.repoPath,
      connectionId: 'local-mcp',
    });
    assert.equal(pre.isolation, 'shared');
    assert.equal(pre.reason, PREFLIGHT_REASONS.dirtyRepository);
    assert.equal(typeof pre.facts.sharedChangeConfirmation, 'string');
    assert.ok(pre.facts.sharedChangeConfirmation.length >= 32);

    // 1. expectedIsolation mismatch is refused before locking/writing.
    await assert.rejects(
      () => h.engine.start({
        connectionId: 'local-mcp',
        workspacePath: h.repoPath,
        prompt: 'mismatch check',
        expectedIsolation: 'isolated',
      }),
      (err) => err.code === JOB_CODES.isolationMismatch
        && err.details?.expectedIsolation === 'isolated'
        && err.details?.actualIsolation === 'shared',
    );
    assert.equal(h.engine.locks.isLocked(h.repoPath), false, 'lock must not be held after expectedIsolation mismatch');

    // 2. Edit the SAME path again after preflight -> old confirmation MUST be rejected in-lock.
    await writeFile(join(h.repoPath, 'app.js'), 'user preexisting edit v2\n', 'utf8');
    await assert.rejects(
      () => h.engine.start({
        connectionId: 'local-mcp',
        workspacePath: h.repoPath,
        prompt: 'stale edit check',
        expectedIsolation: 'shared',
        sharedChangeConfirmation: pre.facts.sharedChangeConfirmation,
      }),
      (err) => err.code === JOB_CODES.sharedChangeConfirmationStale,
    );
    assert.equal(h.engine.locks.isLocked(h.repoPath), false, 'lock must be released after stale confirmation refusal');

    // 3. Refresh preflight, then stage the same file (index change without changing worktree content) -> MUST also reject!
    const pre2 = await preflightWorkspace({ runGit, settings: h.settings }, {
      workspacePath: h.repoPath,
      connectionId: 'local-mcp',
    });
    await runGitCmd(h.repoPath, ['add', 'app.js']);
    await assert.rejects(
      () => h.engine.start({
        connectionId: 'local-mcp',
        workspacePath: h.repoPath,
        prompt: 'stale staged check',
        expectedIsolation: 'shared',
        sharedChangeConfirmation: pre2.facts.sharedChangeConfirmation,
      }),
      (err) => err.code === JOB_CODES.sharedChangeConfirmationStale,
    );

    // 4. Refresh preflight and submit with valid confirmation -> succeeds, records preexisting attribution!
    const pre3 = await preflightWorkspace({ runGit, settings: h.settings }, {
      workspacePath: h.repoPath,
      connectionId: 'local-mcp',
    });
    const started = await h.engine.start({
      connectionId: 'local-mcp',
      workspacePath: h.repoPath,
      prompt: 'add worker file',
      expectedIsolation: 'shared',
      sharedChangeConfirmation: pre3.facts.sharedChangeConfirmation,
    });
    const settled = await h.waitForSettled(started.taskId);
    assert.equal(settled.state, TASK_STATES.awaitingHostReview);
    assert.equal(settled.isolation, 'shared');
    assert.equal(settled.diff?.dirtyBaseline, true);
    assert.ok(settled.diff?.attribution?.dirtyBaseline === true);
    assert.ok(settled.diff?.attribution?.preexistingPaths?.includes('app.js'));
    assert.ok(settled.diff?.attribution?.overlapPaths?.includes('app.js'));
    assert.equal(settled.diff?.attribution?.attributionAmbiguous, true);
  } finally {
    await h.close();
  }
});

test('R03: shared in-lock re-verification blocks clean-to-dirty drift without autoPreflight/token, enforces legacy & linked-worktree rules, and allows valid continuation', async () => {
  const startedSessions = new Set();
  const h = await createRealEngineHarness({
    executionControl: true,
    onFollowup: async ({ cwd, sessionId }) => {
      startedSessions.add(sessionId ?? `run-${startedSessions.size}`);
      await writeRepoFile(cwd, `worker-r03-${startedSessions.size}.txt`, `run ${startedSessions.size}\n`);
      return `r03 done ${startedSessions.size}`;
    },
  });
  const workerStarts = () => startedSessions.size;
  try {
    const current = await h.settings.read();
    await h.settings.replaceConfiguration({
      ...current,
      worker: { ...current.worker, isolation: 'shared' },
    });
    const runGit = createGitRunner();

    // 1. Clean explicit preflight -> user edits app.js -> submit with expectedIsolation:'shared'
    //    omitting BOTH autoPreflight and sharedChangeConfirmation -> MUST block with 0 worker starts!
    const cleanPre = await preflightWorkspace({ runGit, settings: h.settings }, {
      workspacePath: h.repoPath,
      connectionId: 'local-mcp',
    });
    assert.equal(cleanPre.isolation, 'shared');
    assert.equal(cleanPre.reason, PREFLIGHT_REASONS.cleanRepository);

    await writeFile(join(h.repoPath, 'app.js'), 'user drift after clean preflight\n', 'utf8');
    await assert.rejects(
      () => h.engine.start({
        connectionId: 'local-mcp',
        workspacePath: h.repoPath,
        prompt: 'drift test',
        expectedIsolation: 'shared',
      }),
      (err) => (err.code === PREFLIGHT_REASONS.dirtyRepository || err.code === JOB_CODES.sharedChangeConfirmationStale)
        && err.details?.preflight?.reason === PREFLIGHT_REASONS.dirtyRepository
        && typeof err.details?.preflight?.facts?.sharedChangeConfirmation === 'string',
      'R03a: clean-to-dirty drift without autoPreflight/confirmation must be refused in-lock',
    );
    assert.equal(workerStarts(), 0, 'R03a: worker must NOT start on unconfirmed dirty shared repo');
    assert.equal(h.engine.locks.isLocked(h.repoPath), false, 'R03a: lock must not remain held after refusal');
    assert.equal(await readFile(join(h.repoPath, 'app.js'), 'utf8'), 'user drift after clean preflight\n', 'R03a: user edit preserved');

    // 2. Legacy client omitting expectedIsolation, autoPreflight, and sharedChangeConfirmation (with requestId) -> MUST ALSO block!
    await assert.rejects(
      () => h.engine.start({
        connectionId: 'local-mcp',
        requestId: 'r03-legacy-dirty-req',
        workspacePath: h.repoPath,
        prompt: 'legacy dirty test',
      }),
      (err) => err.code === PREFLIGHT_REASONS.dirtyRepository || err.code === JOB_CODES.sharedChangeConfirmationStale,
      'R03b: legacy client omitting fields must still be blocked on dirty shared repo',
    );
    assert.equal(workerStarts(), 0);
    assert.equal(h.engine.locks.isLocked(h.repoPath), false);

    // 3. Valid dirty confirmation -> succeeds, then valid continuation of that task does NOT fail as unconfirmed dirty!
    const dirtyPre = await preflightWorkspace({ runGit, settings: h.settings }, {
      workspacePath: h.repoPath,
      connectionId: 'local-mcp',
    });
    const round1 = await h.engine.start({
      connectionId: 'local-mcp',
      requestId: 'r03-confirmed-dirty-1',
      workspacePath: h.repoPath,
      prompt: 'confirmed dirty round 1',
      expectedIsolation: 'shared',
      sharedChangeConfirmation: dirtyPre.facts.sharedChangeConfirmation,
    });
    const settled1 = await h.waitForSettled(round1.taskId);
    assert.equal(settled1.state, TASK_STATES.awaitingHostReview);
    assert.equal(workerStarts(), 1);

    await h.engine.recordHostReview({
      taskId: round1.taskId,
      connectionId: 'local-mcp',
      decision: 'changes-requested',
      note: 'please add follow-up file',
    });

    const round2 = await h.engine.start({
      connectionId: 'local-mcp',
      workspacePath: h.repoPath,
      prompt: 'follow-up round 2',
      continueFromTaskId: round1.taskId,
      expectedIsolation: 'shared',
    });
    const settled2 = await h.waitForSettled(round2.taskId);
    assert.equal(settled2.state, TASK_STATES.awaitingHostReview);
    assert.equal(workerStarts(), 1, 'R03c: valid continuation reuses same session without falsely blocking worker edits');

    // 4. Clean repo + stale dirty confirmation -> refused (repo-now-clean); clean repo + legacy omit -> succeeds!
    await runGitCmd(h.repoPath, ['checkout', '--', '.']);
    await runGitCmd(h.repoPath, ['clean', '-fd']);
    await assert.rejects(
      () => h.engine.start({
        connectionId: 'local-mcp',
        workspacePath: h.repoPath,
        prompt: 'stale token on clean repo',
        expectedIsolation: 'shared',
        sharedChangeConfirmation: dirtyPre.facts.sharedChangeConfirmation,
      }),
      (err) => err.code === JOB_CODES.sharedChangeConfirmationStale && err.details?.reason === 'repo-now-clean',
    );
    assert.equal(workerStarts(), 1);

    const legacyClean = await h.engine.start({
      connectionId: 'local-mcp',
      workspacePath: h.repoPath,
      prompt: 'legacy clean submit without optional fields',
    });
    const settledClean = await h.waitForSettled(legacyClean.taskId);
    assert.equal(settledClean.state, TASK_STATES.awaitingHostReview);
    assert.equal(workerStarts(), 2);
  } finally {
    await h.close();
  }
});

test('R03d: linked worktree in shared mode independently validates both checkoutConfirmation and sharedChangeConfirmation', async () => {
  let workerStarts = 0;
  const h = await createRealEngineHarness({
    onFollowup: async ({ cwd }) => {
      workerStarts += 1;
      await writeRepoFile(cwd, 'linked-worker.txt', 'ok\n');
      return 'linked done';
    },
  });
  const linkedDir = `${h.repoPath}-linked`;
  try {
    const current = await h.settings.read();
    await h.settings.replaceConfiguration({
      ...current,
      worker: { ...current.worker, isolation: 'shared' },
    });
    const runGit = createGitRunner();
    await runGitCmd(h.repoPath, ['worktree', 'add', '-b', 'r03-linked-branch', linkedDir]);
    await writeFile(join(linkedDir, 'app.js'), 'linked dirty edit\n', 'utf8');

    const pre = await preflightWorkspace({ runGit, settings: h.settings }, {
      workspacePath: linkedDir,
      connectionId: 'local-mcp',
    });
    assert.equal(pre.facts.gitFile, true);
    assert.equal(typeof pre.facts.checkoutConfirmation, 'string');
    assert.equal(typeof pre.facts.sharedChangeConfirmation, 'string');

    // Missing sharedChangeConfirmation (even with valid checkoutConfirmation) -> refused!
    await assert.rejects(
      () => h.engine.start({
        connectionId: 'local-mcp',
        workspacePath: linkedDir,
        prompt: 'missing dirty confirm',
        expectedIsolation: 'shared',
        checkoutConfirmation: pre.facts.checkoutConfirmation,
      }),
      (err) => err.code === PREFLIGHT_REASONS.dirtyRepository || err.code === JOB_CODES.sharedChangeConfirmationStale,
    );
    assert.equal(workerStarts, 0);

    // Missing checkoutConfirmation (even with valid sharedChangeConfirmation) -> refused!
    await assert.rejects(
      () => h.engine.start({
        connectionId: 'local-mcp',
        workspacePath: linkedDir,
        prompt: 'missing checkout confirm',
        expectedIsolation: 'shared',
        sharedChangeConfirmation: pre.facts.sharedChangeConfirmation,
      }),
      (err) => err.code === 'JOB_CHECKOUT_CONFIRMATION_REQUIRED',
    );
    assert.equal(workerStarts, 0);

    // Providing BOTH independent confirmations -> succeeds!
    const ok = await h.engine.start({
      connectionId: 'local-mcp',
      workspacePath: linkedDir,
      prompt: 'both confirmations provided',
      expectedIsolation: 'shared',
      checkoutConfirmation: pre.facts.checkoutConfirmation,
      sharedChangeConfirmation: pre.facts.sharedChangeConfirmation,
    });
    const settled = await h.waitForSettled(ok.taskId);
    assert.equal(settled.state, TASK_STATES.awaitingHostReview);
    assert.equal(workerStarts, 1);
  } finally {
    await runGitCmd(h.repoPath, ['worktree', 'remove', '--force', linkedDir]).catch(() => {});
    await h.close();
  }
});
