import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, utimes, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRealEngineHarness } from './helpers/placement-engine.js';
import { leaseInExitedProcess, writeRepoFile } from './helpers/placement-git.js';
import { ensureStore, readStoreRef, runGitRaw } from '../src/workspace/placement/store.js';
import { collectExpiredCandidates, inspectIsolatedStorage, managedStoreMetadata,
  deleteIsolatedRepoStore, deleteIsolatedSlot } from '../src/workspace/placement/carry-and-env.js';
import { assertIsolatedStorageDeletable, cleanupOverview, runCleanup } from '../src/jobs/record-cleanup.js';

import { createGitRunner } from '../src/workspace/audit.js';
import { SlotPool } from '../src/workspace/placement/slots.js';

test('Store delete requires evidence for the actual sealed ref even without history', async t => {
  const { a, dir, store } = await delivered(t);
  assert.equal(await readStoreRef(store.storePath, 'refs/taskbridge/cand/' + a.taskId), a.placement.candidateCommit);
  await assert.rejects(assertIsolatedStorageDeletable({}, { repoDir: dir }), { code: 'ISOLATION_STORE_IN_USE' });
});

test('audit and placement use the same checkout despite inherited Git targeting', async t => {
  const { h, a } = await delivered(t);
  const env = { ...process.env };
  t.after(() => {
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE']) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  process.env.GIT_DIR = join(h.repoPath, '.git');
  process.env.GIT_WORK_TREE = h.repoPath;
  const args = ['rev-parse', '--show-toplevel'];
  const cwd = a.placement.slotPath;
  const actual = await createGitRunner()(cwd, args);
  const expected = await runGitRaw(args, { cwd });
  assert.equal(actual.code, 0);
  assert.equal(actual.stdout, expected.stdout);
});

const free = async () => ({ matchedPids: [], terminatedPids: [] });
const blocked = async () => ({ matchedPids: [123], terminatedPids: [] });
async function delivered(t) {
  const h = await createRealEngineHarness({
    onFollowup: async ({ cwd }) => { await writeRepoFile(cwd, 'app.js', 'new content'); return 'done'; },
  });
  t.after(() => h.close());
  const task = await h.engine.start({ workspacePath: h.repoPath, prompt: 'change app.js' });
  const a = await h.waitForSettled(task.taskId);
  assert.equal(a.state, 'awaiting-host-review');
  const store = await ensureStore(h.repoPath, { configuredSlotRoot: h.slotRoot });
  return { h, a, store, dir: dirname(a.placement.storePath), pool: h.engine.slotPool };
}

test('unreadable history defers startup recovery instead of releasing a possible pending verification', async t => {
  const h = await createRealEngineHarness();
  t.after(() => h.close());
  const store = await ensureStore(h.repoPath, { configuredSlotRoot: h.slotRoot });
  await leaseInExitedProcess(store, 'pending');
  await writeFile(join(h.dataDir, 'history.json'), '{');
  await assert.rejects(h.engine.reconcileIsolatedSlots(), { code: 'HISTORY_MALFORMED' });
  assert.ok(await h.engine.slotPool.isSlotLeasedBy(store.repoDir, 'slot-1', 'pending'));
});

test('overlapping startup preserves a live lease before and after admission', async t => {
  const { pool, store, dir } = await delivered(t);
  const next = new SlotPool();
  const { slotId } = await pool.leaseSlot(store, 'live');
  for (const admitted of [false, true]) {
    if (admitted) await pool.confirmAdmission(dir, slotId);
    assert.deepEqual((await next.reconcileRepoSlots(dir)).retained, [slotId]);
    assert.ok(await pool.isSlotLeasedBy(dir, slotId, 'live'));
    await assert.rejects(next.leaseSlot(store, 'replacement'), { code: 'WORKSPACE_BUSY' });
  }
  assert.ok(await pool.releaseSlot(dir, slotId, 'live'));
  assert.equal((await next.leaseSlot(store, 'replacement')).slotId, slotId);
});

test('failed slot rebuild drops the admitted owner and permits a fresh lease', async t => {
  const h = await createRealEngineHarness();
  t.after(() => h.close());
  const store = await ensureStore(h.repoPath, { configuredSlotRoot: h.slotRoot });
  const pool = h.engine.slotPool;
  const { slotId } = await pool.leaseSlot(store, 'first');
  await pool.confirmAdmission(store.repoDir, slotId);
  await assert.rejects(pool.resetSlotToCommit(store, slotId, 'f'.repeat(40), { processReaper: free }),
    { code: 'JOB_SLOT_UNAVAILABLE' });
  const slot = await pool.getSlot(store.repoDir, slotId);
  assert.equal(slot.state, 'broken');
  assert.equal(slot.leasedBy, null);
  assert.equal(slot.preparingPid, undefined);
  assert.equal(slot.leasePid, undefined);
  assert.equal((await pool.leaseSlot(store, 'replacement', { processReaper: free })).slotId, slotId);
});

test('a legacy broken slot with a live PID is neither retained nor left owned after failed provisioning', async t => {
  const h = await createRealEngineHarness();
  t.after(() => h.close());
  const store = await ensureStore(h.repoPath, { configuredSlotRoot: h.slotRoot });
  const pool = h.engine.slotPool;
  const { repoDir } = store;
  const { slotId } = await pool.leaseSlot(store, 'first');
  const doc = await pool.readDocument(repoDir);
  Object.assign(doc.slots[slotId], { state: 'broken', leasedBy: null });
  await pool.writeDocument(repoDir, doc);
  assert.deepEqual((await pool.reconcileRepoSlots(repoDir)).retained, []);
  assert.equal((await pool.getSlot(repoDir, slotId)).preparingPid, undefined);

  const stale = await pool.readDocument(repoDir);
  stale.slots[slotId].leasePid = process.pid;
  await pool.writeDocument(repoDir, stale);
  const missing = { ...store, storePath: join(h.root, 'missing.git') };
  await assert.rejects(pool.leaseSlot(missing, 'retry', { processReaper: free }), { code: 'JOB_SLOT_UNAVAILABLE' });
  const failed = await pool.getSlot(repoDir, slotId);
  assert.equal(failed.state, 'broken');
  assert.equal(failed.preparingPid, undefined);
  assert.equal(failed.leasePid, undefined);
});

test('NEW-01: live owner and residual processes block recovery, clean orphan is rebuilt', async t => {
  const { pool, store, dir } = await delivered(t);
  await pool.leaseSlot(store, 'old');
  await pool.markStopUnconfirmed(dir, 'slot-1', 'old');
  await assert.rejects(pool.leaseSlot(store, 'next', { maxSlots: 1 }));
  await assert.rejects(pool.leaseSlot(store, 'next', { preferredSlotId: 'slot-1' }));
  await assert.rejects(deleteIsolatedSlot(pool, dir, 'slot-1'), { code: 'ISOLATION_SLOT_IN_USE' });
  assert.deepEqual((await pool.reconcileRepoSlots(dir, { processReaper: free })).retained, ['slot-1']);
  const child = spawn(process.execPath, ['-e', ''], { windowsHide: true });
  await once(child, 'exit');
  const doc = await pool.readDocument(dir);
  doc.slots['slot-1'].stopUnconfirmedPid = child.pid;
  await pool.writeDocument(dir, doc);
  assert.deepEqual((await pool.reconcileRepoSlots(dir, { processReaper: blocked })).retained, ['slot-1']);
  assert.deepEqual((await pool.reconcileRepoSlots(dir, { processReaper: free })).broken, ['slot-1']);
  const next = await pool.leaseSlot(store, 'next', { processReaper: free });
  assert.ok(next.slotGeneration > doc.slots['slot-1'].slotGeneration);
  assert.equal(next.slot.stopUnconfirmed, undefined);
  assert.equal(await pool.releaseSlot(dir, 'slot-1', 'old'), false);
  assert.equal(await pool.releaseSlot(dir, 'slot-1', 'next'), true);
});

test('NEW-01: late confirmed stop releases exactly once, rejection alone never releases', async t => {
  const { h, pool, store, dir, a } = await delivered(t);
  const task = h.engine.tasks.get(a.taskId);
  await pool.leaseSlot(store, task.taskId);
  task.cleanupSettled = false;
  task.finalizedAt = task.finalizing = null;
  task.slotLeaseOwner = task.taskId;
  task.slotLeaseReleased = false;
  task.native = { started: true, settled: false, promise: Promise.reject(new Error('unconfirmed')) };
  h.engine.awaitNativeSettlement = async current => { current.native.promise.catch(() => {}); };
  assert.equal(await h.engine.finalize(task), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await pool.isSlotLeasedBy(dir, 'slot-1', task.taskId), true);
  let stopped;
  task.native.promise = new Promise(resolve => { stopped = resolve; });
  assert.equal(await h.engine.finalize(task), false);
  task.native.settled = true;
  stopped();
  for (let i = 0; i < 100 && !task.cleanupSettled; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(task.cleanupSettled, true);
  assert.equal((await pool.getSlot(dir, 'slot-1')).state, 'idle');
});

test('NEW-02: skip blocked idle and broken slots, respect preferred slots and fail if all blocked', async t => {
  const { pool, store, dir } = await delivered(t);
  const options = { maxSlots: 2, processReaper: path => path.endsWith('slot-1') ? blocked() : free() };
  assert.equal((await pool.leaseSlot(store, 'a', options)).slotId, 'slot-2');
  await pool.releaseSlot(dir, 'slot-2', 'a');
  const doc = await pool.readDocument(dir);
  doc.slots['slot-1'].state = 'broken';
  await pool.writeDocument(dir, doc);
  assert.equal((await pool.leaseSlot(store, 'b', options)).slotId, 'slot-2');
  await pool.releaseSlot(dir, 'slot-2', 'b');
  await assert.rejects(pool.leaseSlot(store, 'c', { ...options, preferredSlotId: 'slot-1' }), /cleanup unconfirmed/u);
  await assert.rejects(pool.leaseSlot(store, 'd', { ...options, processReaper: blocked }), /cleanup unconfirmed/u);
});

test('NEW-04: failed and orphan refs expire, candidate pruned and slot HEAD remains readable', async t => {
  const { pool, store, dir, a, h } = await delivered(t);
  const row = (await h.history.load()).find(item => item.taskId === a.taskId);
  const now = Date.now();
  const week = 7 * 86400000;
  const orphan = 'refs/taskbridge/base/expired-orphan';
  const run = args => runGitRaw(['--git-dir', store.storePath, ...args]);
  assert.equal((await run(['update-ref', orphan, a.placement.candidateCommit])).code, 0);
  await utimes(join(store.storePath, orphan), now / 1000, now / 1000);
  row.state = 'failed';
  row.endedAt = now;
  assert.equal(await collectExpiredCandidates(pool, dir, [row], now + week - 1000), 0);
  assert.equal(await collectExpiredCandidates(pool, dir, [row], now + week + 1000), 3);
  assert.equal(await readStoreRef(store.storePath, orphan), null);
  assert.notEqual((await run(['cat-file', '-e', a.placement.candidateCommit])).code, 0);
  assert.equal((await runGitRaw(['-C', a.executionWorkspacePath, 'cat-file', '-e', 'HEAD^{tree}'])).code, 0);
});

test('NEW-05: moved source is visible and removable, invalid ownership stays protected', async t => {
  const { h, dir, pool } = await delivered(t);
  if (process.platform === 'win32') assert.ok(await managedStoreMetadata(dir[0].toLowerCase() + dir.slice(1)));
  await rename(h.repoPath, h.repoPath + '-moved');
  const { repositories } = await inspectIsolatedStorage([h.slotRoot]);
  assert.equal(repositories[0]?.sourceMissing, true);
  const marker = join(dir, 'source-digest.txt');
  const saved = await readFile(marker);
  await writeFile(marker, 'invalid');
  await assert.rejects(deleteIsolatedRepoStore(pool, dir, { processReaper: free }), /ownership/u);
  await writeFile(marker, saved);
  assert.equal((await deleteIsolatedRepoStore(pool, dir, { processReaper: free })).deleted, true);
});

test('NEW-07: recheck on-disk promotion inside record deletion even after eligible preview', async t => {
  const { h, dir, a } = await delivered(t);
  await h.engine.recordHostReview({
    connectionId: 'local-mcp',
    taskId: a.taskId,
    decision: 'changes-requested',
    note: 'reviewed before cleanup',
  });
  const deps = { ...h.deps, engine: h.engine, history: h.history };
  const { chains: [chain] } = await cleanupOverview(deps);
  assert.equal(chain.eligible, true);
  const backup = join(dir, 'promote-backup', a.taskId);
  await mkdir(backup, { recursive: true });
  for (const state of ['applying', 'applied', 'needs-attention']) {
    await writeFile(join(backup, 'tx.json'), JSON.stringify({ state, intent: 'accepted' }));
    assert.equal((await cleanupOverview(deps)).chains[0].eligible, false);
    await assert.rejects(runCleanup(deps, { confirm: true,
      chains: [{ chainId: chain.chainId, taskIds: chain.taskIds }] }), { code: 'CLEANUP_PROMOTION_UNRESOLVED' });
    assert.ok((await h.history.load()).some(row => row.taskId === a.taskId));
  }
  await writeFile(join(backup, 'tx.json'), '{');
  assert.equal((await cleanupOverview(deps)).chains[0].eligible, false);
});
