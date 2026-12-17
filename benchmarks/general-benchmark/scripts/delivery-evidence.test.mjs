import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkPlacement, evaluateRun } from '../bench.mjs';
import { detectDeliveryReceipt } from './session-locator.mjs';
import { graderInputSnapshot, parseJunitXml } from './v3-fixtures.mjs';

function tempDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'taskbridge-delivery-evidence-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeTranscript(path, replies) {
  const rows = replies.map((reply) => JSON.stringify({
    type: 'GENERIC', content: 'Tool result:\n' + JSON.stringify({ ok: true, ...reply }),
  }));
  writeFileSync(path, rows.join('\n'), 'utf8');
}

test('the final accepted task selects its own worktree after an earlier successful writeback', (t) => {
  const root = tempDirectory(t);
  const src = join(root, 'source');
  const worktree = join(root, 'worktree');
  mkdirSync(src);
  mkdirSync(worktree);
  const log = join(root, 'transcript.jsonl');
  writeTranscript(log, [
    { task: { taskId: 'stage-1', sourcePath: src, executionWorkspacePath: worktree } },
    { taskId: 'stage-1', reviewPersistence: { state: 'saved', durable: true, accepted: true },
      sourceSync: { applied: true } },
    { task: { taskId: 'stage-2', sourcePath: src, executionWorkspacePath: worktree,
      diff: { candidate: { digest: 'c'.repeat(64) } } } },
    { taskId: 'stage-2', reviewPersistence: { state: 'saved', durable: true, accepted: true },
      sourceSync: { applied: false, reason: 'conflict' } },
    { task: { taskId: 'unrelated-result', executionWorkspacePath: src } },
  ]);
  assert.deepEqual(detectDeliveryReceipt(log, null, src), {
    taskId: 'stage-2', path: worktree, sourceSynced: false, candidate: 'c'.repeat(64),
  });
});

test('formal evaluation refuses an inferred delivery without a durable review', (t) => {
  const root = tempDirectory(t);
  const log = join(root, 'transcript.jsonl');
  writeTranscript(log, [{ task: { taskId: 'last', executionWorkspacePath: root } }]);
  assert.throws(() => evaluateRun({ gen: 'evidence-test', task: 'M2', host: 'antigravity',
    commander: log, root, runs: root }), /No review-confirmed delivery/u);
});

test('native Codex output is matched to its TaskBridge call', (t) => {
  const root = tempDirectory(t);
  const log = join(root, 'rollout.jsonl');
  const reply = (id, value) => ({ type: 'function_call_output', call_id: id,
    output: [{ type: 'input_text', text: JSON.stringify({ ok: true, ...value }) }] });
  const accepted = { state: 'saved', durable: true, accepted: true };
  const rows = [
    { type: 'function_call', name: 'mcp__dsh_delegate__delegate_submit', call_id: 'submit' },
    reply('submit', { task: { taskId: 'right', sourcePath: root, executionWorkspacePath: root } }),
    { type: 'function_call', name: 'mcp__dsh_delegate__delegate_review', call_id: 'review' },
    reply('review', { taskId: 'right', reviewPersistence: accepted }),
    reply('unrelated', { taskId: 'fake', reviewPersistence: { ...accepted, confirmedAt: 2 } }),
  ];
  writeFileSync(log, rows.map((payload) => JSON.stringify({ type: 'response_item', payload })).join('\n'));
  assert.equal(detectDeliveryReceipt(log, null, root)?.taskId, 'right');
});

test('grader input fingerprint works after a worktree has lost its Git administration', (t) => {
  const root = tempDirectory(t);
  writeFileSync(join(root, '.git'), 'gitdir: missing-administration');
  writeFileSync(join(root, 'delivery.py'), 'candidate = 1');
  const original = graderInputSnapshot(root);
  writeFileSync(join(root, '.git'), 'gitdir: also-missing');
  assert.equal(graderInputSnapshot(root), original);
  writeFileSync(join(root, 'delivery.py'), 'candidate = 2');
  assert.notEqual(graderInputSnapshot(root), original);
});

test('Codex code mode resolves native MCP completion evidence', (t) => {
  const root = tempDirectory(t);
  const log = join(root, 'rollout.jsonl');
  const rows = [
    { task: { taskId: 'accepted', sourcePath: root, executionWorkspacePath: root } },
    { taskId: 'accepted', reviewPersistence: { state: 'saved', durable: true, accepted: true } },
  ].map((value) => ({ type: 'event_msg', payload: { type: 'item_completed', item: {
    type: 'McpToolCall', server: 'dsh-delegate',
    result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...value }) }] },
  } } }));
  writeFileSync(log, rows.map((row) => JSON.stringify(row)).join('\n'));
  assert.equal(detectDeliveryReceipt(log, null, root)?.taskId, 'accepted');
});

test('formal evaluation checks the supplied delivery snapshot before launching the grader', (t) => {
  const root = tempDirectory(t);
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, '-c', 'user.name=TaskBridge', '-c', 'user.email=tb@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture']);
  const log = join(root, 'transcript.jsonl');
  writeTranscript(log, []);
  assert.throws(() => evaluateRun({ gen: 'evidence-test', task: 'M2', host: 'codex',
    commander: log, target: root, deliverySnapshot: '0'.repeat(64), runs: root }),
  /delivery snapshot no longer matches/u);
});

test('JUnit retains failure identifiers and short messages without copying tracebacks', (t) => {
  const path = join(tempDirectory(t), 'junit.xml');
  writeFileSync(path, '<testsuite tests="3" failures="1" errors="1" skipped="0">'
    + '<testcase classname="pkg.test" name="test_ok"/>'
    + '<testcase classname="pkg.test" name="test_value[a&amp;b]">'
    + '<failure message="AssertionError: result&#10;full detail">internal stack</failure></testcase>'
    + '<testcase classname="pkg.test" name="test_init"><error message="Setup failed"/></testcase></testsuite>');
  const result = parseJunitXml(path);
  assert.equal(result.passed, 1);
  assert.deepEqual(result.failedCases, [
    { id: 'pkg.test::test_value[a&b]', kind: 'failure', message: 'AssertionError: result' },
    { id: 'pkg.test::test_init', kind: 'error', message: 'Setup failed' },
  ]);
});

test('2.0 promotion requires a durable accepted receipt and always grades SOURCE', t => {
  const sourcePath = tempDirectory(t);
  const slot = join(sourcePath, 'slot');
  mkdirSync(slot);
  const log = join(sourcePath, 'transcript.jsonl');
  const task = { taskId: 'iso', sourcePath, isolation: 'isolated', executionWorkspacePath: slot };
  const reviewPersistence = { accepted: true, durable: true, state: 'saved' };
  const receipt = { taskId: 'iso', reviewPersistence, promotion: { applied: true } };
  writeTranscript(log, [{ task }, receipt]);
  assert.equal(detectDeliveryReceipt(log, null, sourcePath).path, sourcePath);
  for (const changes of [
    { promotion: undefined, sourceSync: { applied: true } },
    { promotion: { applied: false } },
    { reviewPersistence: { ...reviewPersistence, state: 'saving' } },
    { reviewPersistence: { ...reviewPersistence, durable: false } },
    { reviewPersistence: { ...reviewPersistence, accepted: false } },
  ]) {
    writeTranscript(log, [{ task }, { ...receipt, ...changes }]);
    assert.equal(detectDeliveryReceipt(log, null, sourcePath), null);
  }
});

test('test6 AG isolated G3 requires explicit host, SOURCE, durable promotion and matching placement', t => {
  const root = tempDirectory(t);
  const sourcePath = join(root, 'dirty-repo');
  mkdirSync(sourcePath);
  const log = join(root, 'transcript_full.jsonl');
  const spec = { task: 'G3', targetPath: sourcePath };
  const settings = { worker: { isolation: 'shared' } };
  assert.throws(() => checkPlacement(spec, 'isolated', settings), /placement mismatch/u);
  settings.projectOverrides = { [sourcePath]: { isolation: 'isolated' } };
  assert.equal(checkPlacement(spec, 'isolated', settings).isolation, 'isolated');
  const task = { taskId: 'iso', sourcePath, isolation: 'isolated', connectionId: 'local-mcp:antigravity' };
  const reviewPersistence = { accepted: true, durable: true, state: 'saved' };
  const receipt = { taskId: task.taskId, reviewPersistence, promotion: { applied: true } };
  writeTranscript(log, [{ task }, receipt]);
  assert.equal(detectDeliveryReceipt(log, root, sourcePath, 'isolated').taskId, task.taskId);
  assert.equal(detectDeliveryReceipt(log, root, sourcePath, 'shared'), null);
  for (const invalid of [{ connectionId: 'local-mcp' }, { sourcePath: root }, { isolation: 'shared' }]) {
    writeTranscript(log, [{ task: { ...task, ...invalid } }, receipt]);
    assert.equal(detectDeliveryReceipt(log, root, sourcePath, 'isolated'), null);
  }
  const args = { gen: 'v2.0.0-test5', task: 'G3', host: 'antigravity', commander: log, brainDir: root, root, runs: root };
  assert.throws(() => evaluateRun(args), /No durable/u);
  assert.throws(() => evaluateRun({ ...args, target: sourcePath }), /Cannot override/u);
});
