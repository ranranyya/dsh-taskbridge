import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { archiveStamp, buildCandidate, candidateName, saveCandidate, validatePack } from '../scripts/build-candidate.mjs';

const version = '2.0.0-test4';
const bytes = Buffer.from('local archive fixture');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const createdAt = '2026-12-12T16:00:01.000Z';
const source = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');

test('candidate builds require a numbered prerelease and one explicit destination', () => {
  for (const value of ['2.0.0', 'v2.0.0', '../test', '2.0.0-test', '2.0.0-rc.1', '2.0.0-test4/dir']) {
    assert.throws(() => candidateName(value), /numbered/u);
  }
  assert.equal(candidateName('2.0.0-preview.1'), 'dsh-taskbridge-2.0.0-preview.1.tgz');
  assert.throws(() => buildCandidate({ version }), /Choose one/u);
  assert.throws(() => buildCandidate({ version, out: '.', verify: 'x' }), /Choose one/u);
});

test('candidate archive dates follow Shanghai time and repeated writes preserve the first copy', t => {
  const root = mkdtempSync(join(tmpdir(), 'taskbridge-candidate-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = { version, createdAt, sha256 };
  assert.equal(archiveStamp(new Date(createdAt)), '20261213-000001');
  const path = saveCandidate(root, data, bytes);
  const dir = join(root, 'test-2.0.0-test4-20261213-000001');
  assert.equal(path, join(dir, candidateName(version)));
  assert.equal(readFileSync(path + '.sha256', 'utf8'), sha256 + '  ' + candidateName(version) + '\n');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'build.json'))), data);
  assert.throws(() => saveCandidate(root, data, bytes), { code: 'EEXIST' });
  assert.throws(() => saveCandidate(root, data, Buffer.from('changed')), /digest/u);
  assert.deepEqual(readFileSync(path), bytes);
});

test('package verification rejects incorrect digests, duplicates and nested snapshots', () => {
  const files = ['package.json', 'src/index.js', 'lib/client.js', 'bin/dsh-delegate-mcp.js'].map(path => ({ path }));
  const info = {
    name: 'dsh-taskbridge', version, filename: candidateName(version), files, entryCount: files.length,
    size: bytes.length, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
  };
  validatePack(info, version, bytes);
  assert.throws(() => validatePack({ ...info, integrity: 'bad' }, version, bytes), /integrity/u);
  for (const path of ['package.json', 'snapshots/old.md', 'a/test.tgz', '../a', 'C:/temp/b', 'a\\b']) {
    assert.throws(() => validatePack({ ...info, files: [...files, { path }] }, version, bytes), /entry/u);
  }
});

test('2.0 contributor documents share the workspace and acceptance requirements', () => {
  for (const file of ['AGENTS.md', 'docs/SPEC.md', 'docs/ACCEPTANCE.md', 'docs/workspace-contract.md']) {
    const text = source(file);
    for (const field of ['isolated', 'shared', 'danger-full-access', 'promotion.applied === true',
      'reviewPersistence.state === "saved"', 'reviewPersistence.durable === true']) {
      assert.ok(text.includes(field), file + ' is missing ' + field);
    }
    assert.doesNotMatch(text, /Shared-workspace design|Direct shared-workspace execution & per-repository exclusivity/u);
  }
  assert.doesNotMatch(source('docs/conversation-placement.md'), /Shared execution is required/u);
  const lifecycle = source('docs/placement-lifecycle.md');
  for (const state of ['awaiting-host-review', 'awaiting-host-verification', 'needs-attention']) {
    assert.ok(lifecycle.includes(state));
  }
  for (const file of ['docs/ACCEPTANCE.md', 'docs/placement-lifecycle.md']) {
    for (const [, path] of source(file).matchAll(/`(tests\/[\w.-]+\.test\.js)`/gu)) {
      assert.ok(existsSync(new URL('../' + path, import.meta.url)), file + ' references a missing test ' + path);
    }
  }
});

test('candidate validation requires the selected build identity and every runtime entry', () => {
  const files = ['package.json', 'src/index.js', 'lib/client.js', 'bin/dsh-delegate-mcp.js'].map(path => ({ path }));
  const info = {
    name: 'dsh-taskbridge', version, filename: candidateName(version), files, entryCount: files.length,
    size: bytes.length, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
  };
  for (const change of [{ version: '1.9.7' }, { filename: 'old.tgz' }, { name: 'another' }, { size: 0 }]) {
    assert.throws(() => validatePack({ ...info, ...change }, version, bytes), /identity/u);
  }
  for (const omitted of files) {
    const rest = files.filter(file => file !== omitted);
    assert.throws(() => validatePack({ ...info, files: rest, entryCount: rest.length }, version, bytes), /Missing package entry/u);
  }
});
