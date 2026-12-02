import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { captureContentSnapshot, compareContentSnapshots, createGitRunner } from '../src/workspace/audit.js';
import { captureSyncDigest, syncWorktreeToSource } from '../src/workspace/sync-source.js';
import { captureBaselineConfigSnapshot } from '../src/runtime/permission-policy.js';
import { canVerifyOnHost, executeVerificationPlan, normalizeVerificationPlan } from '../src/runtime/verification.js';
import { cleanup, makeTempDir } from './helpers/fakes.js';

const git = (cwd, ...argv) => execFileSync('git', ['-C', cwd, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function repository(t) {
  const root = await makeTempDir();
  t.after(() => cleanup(root));
  const source = await mkdir(join(root, 'source')).then(() => join(root, 'source'));
  git(source, 'init');
  await writeFile(join(source, 'tracked.txt'), 'original\n');
  git(source, 'add', 'tracked.txt');
  git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'baseline');
  return { root, source, runGit: createGitRunner() };
}

test('incremental audit detects content drift, index edits and both ends of an untracked rename', async (t) => {
  const { source, runGit } = await repository(t);
  await writeFile(join(source, 'tracked.txt'), 'first\n');
  await writeFile(join(source, 'draft.md'), 'first draft\n');
  const before = await captureContentSnapshot({ runGit }, source);
  git(source, 'add', 'tracked.txt');
  await writeFile(join(source, 'tracked.txt'), 'second\n');
  await rename(join(source, 'draft.md'), join(source, 'notes.md'));
  const after = await captureContentSnapshot({ runGit }, source);
  assert.deepEqual(compareContentSnapshots(before, after).files, ['draft.md', 'notes.md', 'tracked.txt']);
  assert.notEqual(before.digest, after.digest);
});

test('writeback refuses drift in the actual untracked bytes and still applies a confirmed snapshot once', async (t) => {
  const { root, source } = await repository(t);
  const worktree = join(root, 'execution');
  const baseHead = git(source, 'rev-parse', 'HEAD');
  git(source, 'worktree', 'add', '--detach', worktree, baseHead);
  await writeFile(join(worktree, 'tracked.txt'), 'approved\n');
  await writeFile(join(worktree, 'new.txt'), 'approved\n');
  const expectedDigest = await captureSyncDigest(worktree, baseHead);
  const request = { sourcePath: source, executionPath: worktree, baseHead, expectedDigest };
  await writeFile(join(worktree, 'new.txt'), 'modified after review\n');
  const stale = await syncWorktreeToSource(request);
  assert.equal(stale.applied, false);
  assert.equal(stale.reason, 'reviewed-snapshot-changed');
  assert.equal(await readFile(join(source, 'tracked.txt'), 'utf8'), 'original\n');
  await writeFile(join(worktree, 'new.txt'), 'approved\n');
  assert.equal((await syncWorktreeToSource(request)).applied, true);
  assert.equal((await syncWorktreeToSource(request)).reason, 'already-synced');
});

test('registered checks record real exits and refuse absent confinement', async (t) => {
  const { source } = await repository(t);
  const plan = normalizeVerificationPlan([{ argv: ['node', '--test', 'sample.test.mjs'], minPassed: 1, maxSkipped: 0 }]);
  await writeFile(join(source, 'sample.test.mjs'), "import test from 'node:test'; test('fixture', () => {});\n");
  const baselineConfig = captureBaselineConfigSnapshot(source);
  const context = { workspacePath: source, isolation: 'worktree', baselineConfig };
  assert.equal((await executeVerificationPlan(plan, context))[0].status, 'blocked');
  let wrapped = 0;
  const checks = await executeVerificationPlan(plan, { ...context, sandbox: { async confine(argv, policy) {
    wrapped += 1;
    assert.equal(policy.workspaceRoot, source);
    assert.equal(policy.mode, 'workspace-write');
    return { argv: [process.execPath, ...argv.slice(1)], enforcement: 'full' };
  } } });
  assert.equal(wrapped, 1, JSON.stringify(checks));
  assert.equal(checks[0].exitCode, 0);
  assert.equal(checks[0].passed, 1);
  assert.equal(checks[0].status, 'passed');
});

test('a count limit requires a complete runner summary and rejects an empty suite', async (t) => {
  const { source } = await repository(t);
  const plan = normalizeVerificationPlan([{ argv: ['node', '--test', 'sample.test.mjs'], maxSkipped: 0 }]);
  const baselineConfig = captureBaselineConfigSnapshot(source);
  const cases = [
    ['1 passed', 'blocked'],
    ['# tests 1\n# pass 1', 'blocked'],
    ['# tests 0\n# pass 0\n# skipped 0', 'failed'],
    ['1 passed, 1 skipped in 0.02s', 'failed'],
    ['1 passed in 0.02s', 'passed'],
  ];
  for (const [output, expected] of cases) {
    const [check] = await executeVerificationPlan(plan, {
      workspacePath: source, isolation: 'worktree', baselineConfig,
      sandbox: { async confine() {
        return { argv: [process.execPath, '-e', 'console.log(process.argv[1])', output], enforcement: 'full' };
      } },
    });
    assert.equal(check.status, expected, JSON.stringify(check));
  }
});

test('registered checks distinguish launcher faults, sandbox denials and test failures', async (t) => {
  const { source } = await repository(t);
  const plan = normalizeVerificationPlan([{ argv: ['node', '--test', 'sample.test.mjs'] }]);
  const fatal = 'fixture-runner: setup failed';
  const informational = 'fixture-runner: partial enforcement';
  const failed = '# tests 1\n# pass 0\n# fail 1\n# skipped 0';
  const cases = [
    ['', fatal, 127, 'blocked', 'sandbox-runner'],
    ['', fatal, 1, 'failed'],
    [fatal, '', 127, 'failed'],
    ['', informational, 127, 'failed'],
    [failed, fatal, 127, 'failed'],
    [failed, '', 0, 'failed'],
    ['', 'Permission denied', 1, 'blocked', 'sandbox-denied'],
    ['', fatal, 0, 'passed'],
  ];
  for (const [stdout, stderr, exitCode, status, reason] of cases) {
    const checks = await executeVerificationPlan(plan, {
      workspacePath: source, isolation: 'worktree', baselineConfig: captureBaselineConfigSnapshot(source),
      snapshotInputs: async () => 'f'.repeat(64),
      sandbox: { async confine() {
        return {
          argv: [process.execPath, '-e', 'const [out, err, code] = process.argv.slice(1); console.log(out); console.error(err); process.exitCode = +code;',
            stdout, stderr, String(exitCode)],
          enforcement: 'full', denialSignatures: ['permission denied'],
          runnerFailureRules: [{ allowedExitCodes: [127], fatalSignatures: ['fixture-runner: '], informationalLines: [informational] }],
        };
      } },
    });
    assert.equal(checks[0].status, status, JSON.stringify(checks));
    assert.equal(checks[0].blockReason, reason);
    assert.equal(checks[0].sandboxEnforcement, 'full');
    assert.equal(canVerifyOnHost(plan, checks), reason === 'sandbox-runner');
  }
});

test('explicit verification inputs bind ignored files and exempt only the named unrelated document', async (t) => {
  const { source, runGit } = await repository(t);
  await writeFile(join(source, '.gitignore'), 'generated.json\n');
  await writeFile(join(source, 'generated.json'), '{"result":1}');
  await writeFile(join(source, 'README.md'), '# Explanation');
  await writeFile(join(source, 'fixture.md'), '# test fixture');
  const [scope] = normalizeVerificationPlan([{ argv: ['node', '--test', 'sample.test.mjs'],
    inputs: ['generated.json'], unrelatedPaths: ['README.md'] }]);
  const current = () => captureContentSnapshot({ runGit }, source, scope);
  const original = await current();
  await writeFile(join(source, 'README.md'), '# Revised explanation');
  assert.equal((await current()).digest, original.digest);
  await writeFile(join(source, 'fixture.md'), '# changed fixture');
  const changedFixture = await current();
  assert.notEqual(changedFixture.digest, original.digest);
  await writeFile(join(source, 'generated.json'), '{"result":2}');
  assert.notEqual((await current()).digest, changedFixture.digest);
});
