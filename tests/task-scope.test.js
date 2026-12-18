import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  normalizeTaskScope,
  evaluateTaskScope,
  TASK_SCOPE_CODES,
  TaskScopeError,
} from '../src/workspace/task-scope.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'tb-task-scope-'));
}

test('G01: normalizeTaskScope rejects absolute paths, parent escapes, wildcards and empty scopes', () => {
  assert.equal(normalizeTaskScope(undefined), null);
  assert.throws(() => normalizeTaskScope({ revision: 0, writeRoots: ['src/'] }), (e) => e instanceof TaskScopeError && e.code === TASK_SCOPE_CODES.invalid);
  assert.throws(() => normalizeTaskScope({ revision: 1, writeRoots: ['/etc/passwd'] }), (e) => e.code === TASK_SCOPE_CODES.invalid);
  assert.throws(() => normalizeTaskScope({ revision: 1, writeRoots: ['C:\\Windows\\System32'] }), (e) => e.code === TASK_SCOPE_CODES.invalid);
  assert.throws(() => normalizeTaskScope({ revision: 1, writeRoots: ['src/../secret/'] }), (e) => e.code === TASK_SCOPE_CODES.invalid);
  assert.throws(() => normalizeTaskScope({ revision: 1, writeRoots: ['src/*.ts'] }), (e) => e.code === TASK_SCOPE_CODES.invalid);
  assert.throws(() => normalizeTaskScope({ revision: 1, writeRoots: [], protectedPaths: [] }), (e) => e.code === TASK_SCOPE_CODES.invalid);

  const scope = normalizeTaskScope({
    revision: 1,
    writeRoots: ['src\\login\\', 'tests/login/'],
    protectedPaths: ['src/login/public-api.ts'],
  });
  assert.deepEqual(scope.writeRoots, ['src/login/', 'tests/login/']);
  assert.deepEqual(scope.protectedPaths, ['src/login/public-api.ts']);
});

test('G01: absent taskScope reports manual-review-only and never passed', () => {
  const res = evaluateTaskScope({ taskScope: null, changedFiles: ['src/login/a.ts'] });
  assert.equal(res.mode, 'manual-review-only');
  assert.equal(res.checked, false);
  assert.equal(res.passed, null);
  assert.equal(res.blocking, false);
});

test('G01: segment matching, protected precedence, renames (both ends), case handling, unreliable baseline, truncated diff, and shared dirty ownership', () => {
  const scope = normalizeTaskScope({
    revision: 2,
    writeRoots: ['src/login/', 'tests/login/'],
    protectedPaths: ['src/login/public-api.ts'],
  });

  // Valid in-scope changes
  const ok = evaluateTaskScope({
    taskScope: scope,
    changedFiles: ['src/login/session.ts', 'tests/login/session.test.ts'],
  });
  assert.equal(ok.passed, true);
  assert.equal(ok.blocking, false);

  // Prefix sibling directory `src/login-extra/a.ts` must NOT match `src/login/`
  const sibling = evaluateTaskScope({
    taskScope: scope,
    changedFiles: ['src/login-extra/a.ts'],
  });
  assert.equal(sibling.passed, false);
  assert.equal(sibling.blocking, true);
  assert.equal(sibling.violations[0].kind, 'outside_write_roots');

  // Protected path overrides writeRoots, including Windows case insensitivity
  const prot = evaluateTaskScope({
    taskScope: scope,
    changedFiles: ['SRC/LOGIN/PUBLIC-API.TS'],
    caseInsensitive: true,
  });
  assert.equal(prot.passed, false);
  assert.equal(prot.violations[0].kind, 'protected_path');

  // Rename checks BOTH oldPath and newPath
  const rename = evaluateTaskScope({
    taskScope: scope,
    changes: [{ oldPath: 'src/shared/token.ts', newPath: 'src/login/token.ts', status: 'R' }],
  });
  assert.equal(rename.passed, false);
  assert.equal(rename.violations.some((v) => v.path === 'src/shared/token.ts'), true);

  // Unreliable baseline or truncated diff blocks automatic acceptance
  const trunc = evaluateTaskScope({
    taskScope: scope,
    changedFiles: ['src/login/a.ts'],
    truncated: true,
  });
  assert.equal(trunc.passed, false);
  assert.equal(trunc.blocking, true);
  assert.ok(trunc.manualReviewReasons.includes('diff_truncated'));

  // Shared mode ambiguous dirty file requires manual review without auto-reset
  const dirty = evaluateTaskScope({
    taskScope: scope,
    changedFiles: ['src/login/a.ts'],
    placementMode: 'shared',
    preexistingDirtyPaths: ['src/login/a.ts'],
  });
  assert.equal(dirty.passed, false);
  assert.equal(dirty.blocking, true);
  assert.deepEqual(dirty.ambiguousDirtyPaths, ['src/login/a.ts']);
  assert.ok(dirty.manualReviewReasons.includes('shared_dirty_ownership_ambiguous'));
});

test('G01: detects nested git repositories and symlink escapes on disk', () => {
  const dir = makeTempDir();
  const outside = makeTempDir();
  try {
    mkdirSync(join(dir, 'src', 'login', 'subrepo', '.git'), { recursive: true });
    writeFileSync(join(dir, 'src', 'login', 'subrepo', 'file.ts'), 'export {};\n');

    const scope = normalizeTaskScope({
      revision: 1,
      writeRoots: ['src/login/'],
    });
    const nested = evaluateTaskScope({
      taskScope: scope,
      executionPath: dir,
      changedFiles: ['src/login/subrepo/file.ts'],
    });
    assert.equal(nested.passed, false);
    assert.equal(nested.blocking, true);
    assert.ok(nested.manualReviewReasons.some((r) => r.startsWith('nested_repo:')));

    // Symlink / junction escape test (use junction on Windows if file symlink lacks privilege).
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    let linkCreated = false;
    try {
      symlinkSync(outside, join(dir, 'src', 'login', 'ext-link'), process.platform === 'win32' ? 'junction' : 'dir');
      linkCreated = true;
    } catch {
      linkCreated = false;
    }
    if (linkCreated) {
      const sym = evaluateTaskScope({
        taskScope: scope,
        executionPath: dir,
        changedFiles: ['src/login/ext-link/secret.txt'],
      });
      assert.equal(sym.passed, false);
      assert.equal(sym.blocking, true);
      assert.equal(sym.violations[0].kind, 'symlink_escape');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
