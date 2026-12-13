import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MANAGED_RUN_MARKER, MANAGED_RUN_PLACEMENT, MANAGED_RUN_SANDBOX_CEILING } from '../src/jobs/engine.js';
import { collectExpiredCandidates, deleteIsolatedRepoStore, managedStoreMetadata } from '../src/workspace/placement/carry-and-env.js';
import { ensureStore, readStoreRef, withStoreAccess } from '../src/workspace/placement/store.js';
import { reapSlotProcesses } from '../src/workspace/placement/slots.js';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { git, writeRepoFile, pathExists } from './helpers/placement-git.js';

async function harness(t, options = {}) {
  const h = await createRealEngineHarness({ onFollowup: async () => 'ok', ...options });
  t.after(() => h.close());
  h.submit = (args = {}) => h.engine.start({ workspacePath: h.repoPath, prompt: 'verify the candidate', ...args });
  h.deliver = async args => h.waitForSettled((await h.submit(args)).taskId);
  return h;
}

test('T-SEAL-RACE and T-SEAL-FAIL: no unsealed or mismatched review even without a plan', async t => {
  const h = await harness(t, { executionControl: true });
  const placement = h.engine.placementFor('isolated');
  h.engine.placementFor = () => placement;
  const seal = placement.seal.bind(placement);
  placement.seal = async (task, options) => {
    await writeRepoFile(task.executionPath, 'app.js', 'changed during seal');
    return seal(task, options);
  };
  const changed = await h.deliver();
  assert.equal(changed.state, 'failed');
  assert.equal(changed.error.code, 'JOB_CANDIDATE_DRIFT');
  placement.seal = async () => { throw new Error('failed to seal'); };
  const failed = await h.deliver();
  assert.equal(failed.state, 'failed');
  assert.equal(failed.placement.candidateCommit, null);
  placement.seal = seal;
  placement.buildReviewDiff = async () => { throw new Error('diff unavailable'); };
  assert.equal((await h.deliver()).state, 'failed');
  await assert.rejects(h.submit({ continueFromTaskId: failed.taskId }));
});

test('T-CARRY-MISSING: new ignored and ordinary carry paths are reported and recycled', async t => {
  let first = true;
  const h = await harness(t, {
    files: { '.gitignore': '.env.local\n' },
    isolationSettings: { carryPaths: [{ path: '.env.local', allowSensitive: true }, 'local.dat'] },
    onFollowup: async ({ cwd }) => {
      if (first) {
        first = false;
        await writeRepoFile(cwd, '.env.local', 'private');
        await writeRepoFile(cwd, 'local.dat', 'new');
      }
      return 'done';
    },
  });
  const a = await h.deliver();
  assert.ok(a.placement.sensitiveTouched.includes('.env.local'));
  assert.ok(a.placement.carriedTouched.includes('local.dat'));
  assert.equal(a.placement.base, a.placement.candidateCommit);
  const b = await h.deliver();
  assert.equal(b.state, 'awaiting-host-review');
  for (const p of ['.env.local', 'local.dat']) {
    assert.equal(await pathExists(join(b.executionWorkspacePath, p)), false);
  }
});

test('T-RUN-ADMIT, T-RUN-STOP: failed handoff compensates, live native prevents release', async t => {
  const h = await harness(t, { executionControl: true });
  const owner = 'run-owner';
  let facts;
  await assert.rejects(h.submit({
    runId: owner, [MANAGED_RUN_MARKER]: true, [MANAGED_RUN_SANDBOX_CEILING]: 'danger-full-access',
    [MANAGED_RUN_PLACEMENT]: { isFirstStage: true, leaseOwner: owner, takeLease: async (id, placement) => {
      facts = placement;
      throw new Error('simulated handoff failure');
    } },
  }), /handoff failure/u);
  const pool = h.engine.slotPool;
  const repoDir = dirname(facts.storePath);
  const store = await ensureStore(h.repoPath, { configuredSlotRoot: h.slotRoot });
  assert.equal((await pool.getSlot(repoDir, facts.slotId)).state, 'idle');
  await pool.leaseSlot(store, owner);
  const task = [...h.engine.tasks.values()][0];
  task.native = { started: true, settled: false };
  assert.equal(await h.engine.releaseManagedRunSlot(facts, owner, h.repoPath), false);
  assert.equal(await pool.isSlotLeasedBy(repoDir, facts.slotId, owner), true);
  task.native.settled = true;
  await h.engine.releaseManagedRunSlot(facts, owner, h.repoPath);
  assert.equal((await h.deliver()).state, 'awaiting-host-review');
});

test('T-HISTORY-PLAN and T-AUTH-DRIFT: frozen inputs survive history, revocation blocks merged checks', async t => {
  const h = await harness(t, {
    files: { 'worker.js': 'old', 'check.mjs': 'console.log("1 passed")', 'config.txt': 'ok' },
    isolationSettings: { reverifyOnSourceDrift: true },
    onFollowup: async ({ cwd }) => { await writeRepoFile(cwd, 'worker.js', 'new'); return 'ok'; },
  });
  const plan = [{ argv: [process.execPath, 'check.mjs'], cwd: '.', timeoutSeconds: 17,
    inputs: ['config.txt'], unrelatedPaths: ['notes.txt'] }];
  const a = await h.deliver({ verificationPlan: plan });
  assert.equal(a.state, 'awaiting-host-review');
  const row = (await h.history.load()).find(item => item.taskId === a.taskId);
  assert.deepEqual(row.placement.verificationPlan, plan);
  assert.equal(row.placement.reverifyOnSourceDrift, true);
  assert.equal(row.diff.candidate.commit, a.placement.candidateCommit);
  assert.equal(row.placement.candidateDigest, row.diff.candidate.digest);
  await writeRepoFile(h.repoPath, 'notes.txt', 'drift');
  h.engine.setDelegationEnabled(false);
  await assert.rejects(h.engine.recordHostReview({ taskId: a.taskId, connectionId: 'local-mcp',
    decision: 'accepted', candidate: a.diff.candidate.digest, note: 'check revoked access' }),
    err => err.code === 'JOB_HOST_VERIFICATION_UNAVAILABLE');
  assert.equal(await readFile(join(h.repoPath, 'worker.js'), 'utf8'), 'old');
});

test('T-GIT-BOUNDARY: links into Git metadata and SHA-256 fail before Store creation', async t => {
  const h = await harness(t);
  const alias = join(h.root, 'link');
  await symlink(join(h.repoPath, '.git'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(ensureStore(h.repoPath, { configuredSlotRoot: join(alias, 'unsafe') }), /overlap/u);
  assert.equal(await pathExists(join(alias, 'unsafe')), false);
  const sha = join(h.root, 'sha256');
  await git(h.root, ['init', '--object-format=sha256', sha]);
  await assert.rejects(ensureStore(sha, { configuredSlotRoot: h.slotRoot }), /SHA-1/u);
  assert.equal(await pathExists(h.slotRoot), false);
});

test('T-REAP-OWNER: a foreign viewer mentioning a slot survives the process scan', async t => {
  const h = await harness(t);
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', h.slotRoot], { windowsHide: true });
  t.after(() => child.kill());
  await once(child, 'spawn');
  const sweep = await reapSlotProcesses(h.slotRoot);
  assert.ok(sweep.matchedPids.includes(child.pid));
  assert.ok(!sweep.terminatedPids.includes(child.pid));
  assert.equal(child.exitCode, null);
  assert.equal(child.killed, false);
});

test('T-STORE-GC and T-STORE-CLEANUP: retention, ownership and unresolved backup gates', async t => {
  const h = await harness(t, { onFollowup: async ({ cwd }) => { await writeRepoFile(cwd, 'app.js', 'edited'); return 'done'; } });
  const a = await h.deliver();
  const pool = h.engine.slotPool;
  const store = a.placement.storePath;
  const dir = dirname(store);
  const row = (await h.history.load()).find(item => item.taskId === a.taskId);
  const readRef = () => readStoreRef(store, 'refs/taskbridge/cand/' + a.taskId);
  assert.ok(await managedStoreMetadata(dir));
  const week = 7 * 86400000;
  const now = Date.now();
  row.hostAcceptance = { state: 'changes-requested', acceptedAt: now };
  await collectExpiredCandidates(pool, dir, [row], now + week);
  assert.equal(await readRef(), a.placement.candidateCommit);
  await collectExpiredCandidates(pool, dir, [row, { continueFromTaskId: a.taskId }], now + week + 1);
  assert.equal(await readRef(), a.placement.candidateCommit);
  assert.equal(await collectExpiredCandidates(pool, dir, [row], now + week + 1), 2);
  assert.equal(await readRef(), null);
  await withStoreAccess(h.repoPath, false, () => assert.rejects(deleteIsolatedRepoStore(pool, dir), /progress/u));
  const backup = join(dir, 'promote-backup', 'example');
  await mkdir(backup, { recursive: true });
  for (const state of ['applying', 'applied', 'needs-attention', null]) {
    await writeFile(join(backup, 'tx.json'), state ? JSON.stringify({ state }) : '{');
    await assert.rejects(deleteIsolatedRepoStore(pool, dir), /unresolved/u);
  }
  await writeFile(join(dir, 'slots.json'), '{}');
  assert.equal(await managedStoreMetadata(dir), null);
  await assert.rejects(deleteIsolatedRepoStore(pool, dir), /ownership/u);
  assert.equal(await pathExists(backup), true);
});

test('T-SHARED-RESUME: a full-access shared thread requires explicit shared mode after switching', async t => {
  const h = await harness(t, { isolation: 'shared' });
  const a = await h.deliver();
  const current = await h.settings.read();
  await h.settings.replace({ ...current, worker: { ...current.worker, isolation: 'isolated' } });
  await assert.rejects(h.submit({ continueFromTaskId: a.taskId }),
    err => err.code === 'JOB_CONTINUATION_REFUSED' && /shared/u.test(err.message));
  assert.equal(await pathExists(h.slotRoot), false);
  await h.settings.replace(current);
  const b = await h.deliver({ continueFromTaskId: a.taskId });
  assert.equal(b.isolation, 'shared');
  assert.equal(b.executionWorkspacePath, h.repoPath);
});

test('T-HOST-REUSE: review and verification stay bound to A after B takes the slot', async t => {
  let n = 0;
  const h = await harness(t, {
    files: { 'app.js': 'base', 'check.mjs': 'console.log("1 passed")' },
    onFollowup: async ({ cwd }) => {
      await writeRepoFile(cwd, 'app.js', ++n === 1 ? 'candidate A' : 'candidate B');
      return 'edited';
    },
  });
  const a = await h.deliver({ verificationPlan: [{ argv: [process.execPath, 'check.mjs'] }] });
  const b = await h.deliver();
  assert.equal(a.executionWorkspacePath, b.executionWorkspacePath);
  const material = await h.engine.placementFor('isolated').buildReviewDiff(a);
  assert.match(material.patchText, /candidate A/u);
  assert.doesNotMatch(material.patchText, /candidate B/u);
  const task = h.engine.tasks.get(a.taskId);
  const digest = task.placement.registeredPlanDigest;
  task.placement.registeredPlanDigest = 'f'.repeat(64);
  const accept = () => h.engine.recordHostReview({ taskId: a.taskId, connectionId: 'local-mcp',
    decision: 'accepted', candidate: a.diff.candidate.digest, note: 'accept only A' });
  await assert.rejects(accept(), err => err.code === 'JOB_CANDIDATE_DRIFT');
  task.placement.registeredPlanDigest = digest;
  assert.equal((await accept()).promotion.applied, true);
  assert.equal(await readFile(join(h.repoPath, 'app.js'), 'utf8'), 'candidate A');
  assert.equal(await readFile(join(b.executionWorkspacePath, 'app.js'), 'utf8'), 'candidate B');
});
