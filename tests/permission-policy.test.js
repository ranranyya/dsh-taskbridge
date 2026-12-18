// Verification command policy and baseline build-configuration fingerprinting.
// Replaces the retired per-call permission-policy suite while retaining full
// coverage of TaskBridge's verification command safety boundaries.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SHELL_TOOL_NAMES,
  canonicalizePath,
  captureBaselineConfigSnapshot,
  inspectVerificationCommand,
  isInsideWorkspace,
} from '../src/runtime/verification-policy.js';

function makeWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'taskbridge-vpolicy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'tests'), { recursive: true });
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'vpolicy-fixture',
    version: '1.0.0',
    scripts: { test: 'node --test', lint: 'eslint src' },
  }, null, 2));
  writeFileSync(join(root, 'tests', 'ok.test.js'), 'export {};\n');
  return root;
}

test('inspectVerificationCommand allows direct project test runners inside the workspace', (t) => {
  const root = makeWorkspace(t);
  for (const argv of [
    ['node', '--test', 'tests/ok.test.js'],
    ['npm', 'test'],
    ['npm', 'run', 'lint'],
    ['python', '-m', 'pytest', 'tests/test_a.py'],
    ['git', 'status', '--short'],
    ['git', 'diff', '--check'],
  ]) {
    const res = inspectVerificationCommand(argv, root, root);
    assert.equal(res.reject, false, `expected ${argv.join(' ')} to be allowed, got ${JSON.stringify(res)}`);
  }
});

test('inspectVerificationCommand rejects shell wrappers, inline probes, git mutations, sensitive paths, destructive tools, and outside paths', (t) => {
  const root = makeWorkspace(t);
  const cases = [
    { argv: ['bash', '-lc', 'npm test'], code: 'POLICY_REJECT_SHELL_WRAPPER' },
    { argv: ['pwsh', '-Command', 'npm test'], code: 'POLICY_REJECT_SHELL_WRAPPER' },
    { argv: ['cmd', '/c', 'npm test'], code: 'POLICY_REJECT_SHELL_WRAPPER' },
    { argv: ['busybox', 'sh', '-c', 'echo 1'], code: 'POLICY_REJECT_SHELL_WRAPPER' },
    { argv: ['node', '-e', 'console.log(1)'], code: 'POLICY_REJECT_INLINE_PROBE' },
    { argv: ['node', '--eval', '1+1'], code: 'POLICY_REJECT_INLINE_PROBE' },
    { argv: ['python', '-c', 'print(1)'], code: 'POLICY_REJECT_INLINE_PROBE' },
    { argv: ['perl', '-e', '1'], code: 'POLICY_REJECT_INLINE_PROBE' },
    { argv: ['git', 'commit', '-m', 'nope'], code: 'POLICY_REJECT_GIT_MUTATION' },
    { argv: ['git', '-C', root, 'push', 'origin', 'main'], code: 'POLICY_REJECT_GIT_MUTATION' },
    { argv: ['git', 'reset', '--hard'], code: 'POLICY_REJECT_GIT_MUTATION' },
    { argv: ['node', '--test', '.env'], code: 'POLICY_REJECT_SENSITIVE_PATH' },
    { argv: ['node', '--test', '.git/config'], code: 'POLICY_REJECT_SENSITIVE_PATH' },
    { argv: ['node', '$env:NODE_OPTIONS=--inspect', 'tests/ok.test.js'], code: 'POLICY_REJECT_ENV_OVERRIDE' },
    { argv: ['rm', '-rf', 'tests/ok.test.js'], code: 'POLICY_REJECT_DESTRUCTIVE_COMMAND' },
    { argv: ['Copy-Item', 'a', 'b'], code: 'POLICY_REJECT_DESTRUCTIVE_COMMAND' },
    { argv: ['../outside/tool', 'arg'], code: 'POLICY_REJECT_OUTSIDE_EXECUTABLE' },
    { argv: ['node', '--test', '../outside/secret.test.js'], code: 'POLICY_REJECT_OUTSIDE_ARGUMENT' },
  ];
  for (const item of cases) {
    const res = inspectVerificationCommand(item.argv, root, root);
    assert.equal(res.reject, true, `expected rejection for ${item.argv.join(' ')}`);
    assert.equal(res.code, item.code, `for ${item.argv.join(' ')}`);
  }
  assert.equal(SHELL_TOOL_NAMES.has('pwsh'), true);
  assert.equal(SHELL_TOOL_NAMES.has('bash'), true);
});

test('inspectVerificationCommand permits benign .env.example templates and workspace-contained paths', (t) => {
  const root = makeWorkspace(t);
  const res = inspectVerificationCommand(['node', '--test', '.env.example'], root, root);
  assert.equal(res.reject, false);
  assert.equal(isInsideWorkspace(root, join(root, 'tests', 'ok.test.js')), true);
  assert.equal(isInsideWorkspace(root, join(root, '..', 'outside.txt')), false);
  assert.equal(typeof canonicalizePath(root), 'string');
});

test('captureBaselineConfigSnapshot digests package.json scripts/packageManager and detects script edits', (t) => {
  const root = makeWorkspace(t);
  const first = captureBaselineConfigSnapshot(root);
  assert.ok(first !== null);
  assert.match(first.digests['package.json'], /^sha256:[a-f0-9]{64}$/u);
  assert.equal(first.digests.Makefile, null);

  // Unrelated package.json field change does not alter scripts/packageManager digest.
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'vpolicy-fixture',
    version: '1.0.1',
    scripts: { test: 'node --test', lint: 'eslint src' },
  }, null, 2));
  const unchanged = captureBaselineConfigSnapshot(root);
  assert.equal(unchanged.digests['package.json'], first.digests['package.json']);

  // Changing scripts alters the digest.
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'vpolicy-fixture',
    version: '1.0.1',
    scripts: { test: 'node --test && echo hijacked', lint: 'eslint src' },
  }, null, 2));
  const drifted = captureBaselineConfigSnapshot(root);
  assert.notEqual(drifted.digests['package.json'], first.digests['package.json']);
});
