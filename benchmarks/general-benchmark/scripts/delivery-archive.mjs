/**
 * Isolated post-run delivery archiver & per-generation rerun history helper.
 *
 * Stores completed task deliveries completely outside <TB_BENCH_ROOT>
 * (default: <TB_BENCH_ARCHIVE_ROOT>) as compact .tar.gz snapshots + git diff.patch.gz + receipt.json,
 * preventing cross-task or cross-run plaintext source leakage while preserving full auditability.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { DEFAULT_ARCHIVE_ROOT, DEFAULT_BENCH_PARENT } from './bench-paths.mjs';

export { DEFAULT_ARCHIVE_ROOT };

const ACTIVE_BENCH_ROOT = DEFAULT_BENCH_PARENT;

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatArchiveStamp(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`
    + `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

export function extractReleaseFamily(generation) {
  const s = String(generation ?? '').trim();
  const m = s.match(/^v?(\d+\.\d+\.\d+)/i);
  return m ? `v${m[1]}` : 'misc';
}

export function inferGenerationFromCandidate(candidatePath) {
  if (!candidatePath) return null;
  const name = basename(String(candidatePath));
  // e.g. dsh-taskbridge-1.9.6-test22.tgz -> v1.9.6-test22
  //      dsh-taskbridge-1.9.6.tgz -> v1.9.6
  const m = name.match(/(\d+\.\d+\.\d+(?:-[a-zA-Z0-9._-]+)?)(?=\.tgz$|\.tar\.gz$)/i);
  if (!m) return null;
  return `v${m[1]}`;
}

function safeSegment(value, fallback = 'unknown') {
  const cleaned = String(value ?? '').trim().replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function isInsideDir(candidate, parent) {
  const c = resolve(candidate);
  const p = resolve(parent);
  if (process.platform === 'win32') {
    const cl = c.toLowerCase();
    const pl = p.toLowerCase();
    return cl === pl || cl.startsWith(`${pl}\\`);
  }
  return c === p || c.startsWith(`${p}/`);
}

function allocateUniqueDir(parentDir, baseName) {
  mkdirSync(parentDir, { recursive: true });
  let candidate = join(parentDir, baseName);
  let seq = 2;
  while (existsSync(candidate)) {
    candidate = join(parentDir, `${baseName}-${seq}`);
    seq += 1;
  }
  mkdirSync(candidate, { recursive: true });
  return candidate;
}

/**
 * Before overwriting <TASK>.json / <TASK>.verify.json in a generation or baseline directory,
 * copy existing records into <dir>/history/<TASK>-<stamp>.json (and .verify.json) so reruns stay traceable.
 */
export function archiveExistingScoreFiles(targetDir, task) {
  const upperTask = String(task).toUpperCase();
  const scoreFile = join(targetDir, `${upperTask}.json`);
  const verifyFile = join(targetDir, `${upperTask}.verify.json`);
  const hasScore = existsSync(scoreFile);
  const hasVerify = existsSync(verifyFile);
  if (!hasScore && !hasVerify) return null;

  const historyDir = join(targetDir, 'history');
  mkdirSync(historyDir, { recursive: true });

  let stamp = formatArchiveStamp(new Date());
  if (hasScore) {
    try {
      const existing = JSON.parse(readFileSync(scoreFile, 'utf8').replace(/^\uFEFF/u, ''));
      if (existing?.recordedAt) {
        const parsed = new Date(existing.recordedAt);
        if (!Number.isNaN(parsed.getTime())) stamp = formatArchiveStamp(parsed);
      }
    } catch {
      // Fallback to current timestamp
    }
  }

  let stem = `${upperTask}-${stamp}`;
  let seq = 2;
  while (existsSync(join(historyDir, `${stem}.json`)) || existsSync(join(historyDir, `${stem}.verify.json`))) {
    stem = `${upperTask}-${stamp}-${seq}`;
    seq += 1;
  }

  const archived = {};
  if (hasScore) {
    const dst = join(historyDir, `${stem}.json`);
    cpSync(scoreFile, dst);
    archived.score = dst;
  }
  if (hasVerify) {
    const dst = join(historyDir, `${stem}.verify.json`);
    cpSync(verifyFile, dst);
    archived.verify = dst;
  }
  return archived;
}

const PYTHON_TAR_SCRIPT = [
  'import os, sys, tarfile',
  'src, dst = sys.argv[1], sys.argv[2]',
  'SKIP_DIRS = {".git", "node_modules", "__pycache__", ".pytest_cache", ".mypy_cache"}',
  'def win_long(p):',
  '    if os.name == "nt" and not p.startswith("\\\\\\\\?\\\\") and len(p) >= 240:',
  '        return "\\\\\\\\?\\\\" + os.path.abspath(p)',
  '    return p',
  'def is_reparse(p):',
  '    try:',
  '        st = os.lstat(win_long(p))',
  '        return os.path.islink(p) or bool(getattr(st, "st_file_attributes", 0) & 0x400)',
  '    except OSError:',
  '        return True',
  'with tarfile.open(dst, "w:gz", compresslevel=6) as tf:',
  '    for root, dirs, files in os.walk(src, topdown=True, followlinks=False):',
  '        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and not is_reparse(os.path.join(root, d)))',
  '        for name in sorted(files):',
  '            if name.endswith(".pyc"):',
  '                continue',
  '            full = os.path.join(root, name)',
  '            if is_reparse(full):',
  '                continue',
  '            rel = os.path.relpath(full, src).replace("\\\\", "/")',
  '            try:',
  '                tf.add(win_long(full), arcname=rel, recursive=False)',
  '            except OSError:',
  '                pass',
].join('\n');

function createDeliveryTarball(deliveryDir, tarGzPath, task) {
  const tryPython = () => {
    const candidates = process.platform === 'win32'
      ? [['python', ['-c', PYTHON_TAR_SCRIPT, deliveryDir, tarGzPath]], ['py', ['-3', '-c', PYTHON_TAR_SCRIPT, deliveryDir, tarGzPath]]]
      : [['python3', ['-c', PYTHON_TAR_SCRIPT, deliveryDir, tarGzPath]], ['python', ['-c', PYTHON_TAR_SCRIPT, deliveryDir, tarGzPath]]];
    let lastErr = '';
    for (const [cmd, args] of candidates) {
      const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 300000 });
      if (res.status === 0 && existsSync(tarGzPath)) return { ok: true };
      lastErr = `${cmd} exit=${res.status ?? 'null'} ${(res.stderr || res.stdout || '').trim()}`.trim();
    }
    return { ok: false, error: lastErr };
  };

  const trySystemTar = () => {
    const tarArgs = [
      '-czf', tarGzPath,
      '--exclude=.git',
      '--exclude=node_modules',
      '--exclude=__pycache__',
      '--exclude=.pytest_cache',
      '--exclude=.mypy_cache',
      '--exclude=*.pyc',
      '-C', deliveryDir,
      '.',
    ];
    const tarRes = spawnSync('tar', tarArgs, { encoding: 'utf8', timeout: 300000 });
    if (tarRes.status === 0 && existsSync(tarGzPath)) return { ok: true };
    return {
      ok: false,
      error: `tar exit=${tarRes.status ?? 'null'} ${(tarRes.stderr || tarRes.stdout || '').trim()}`.trim(),
    };
  };

  // On Windows, built-in bsdtar.exe can segfault (0xC0000005) on large repos with
  // special filenames/long paths (e.g. Sphinx tests/roots), so prefer Python tarfile.
  const order = process.platform === 'win32' ? [tryPython, trySystemTar] : [trySystemTar, tryPython];
  const errors = [];
  for (const fn of order) {
    const r = fn();
    if (r.ok) return;
    errors.push(r.error);
  }
  throw new Error(`Failed to archive delivery tarball for ${task}: ${errors.join(' | ')}`);
}

/**
 * Archive a completed benchmark task delivery into <TB_BENCH_ARCHIVE_ROOT> (or custom archiveRoot).
 * Writes diff.patch.gz, git-status.txt, delivery.tar.gz (when deliveryDir exists), and receipt.json.
 */
export function archiveDelivery(options = {}) {
  const archiveRoot = resolve(options.archiveRoot || DEFAULT_ARCHIVE_ROOT);
  if (isInsideDir(archiveRoot, ACTIVE_BENCH_ROOT)) {
    throw new Error(
      `Refusing to write delivery archive inside active benchmark workspace root (${ACTIVE_BENCH_ROOT}). `
      + `Use an isolated archive directory such as ${DEFAULT_ARCHIVE_ROOT}.`,
    );
  }

  const mode = options.mode === 'baseline' ? 'baseline' : 'plugin';
  const host = safeSegment(String(options.host || 'unknown').toLowerCase());
  const task = safeSegment(String(options.task || 'UNKNOWN').toUpperCase());
  const generation = options.generation ? String(options.generation) : null;
  const slug = options.slug ? String(options.slug) : null;
  const release = mode === 'plugin' ? extractReleaseFamily(generation) : null;
  const now = new Date();
  const stamp = formatArchiveStamp(now);

  const parentDir = mode === 'baseline'
    ? join(archiveRoot, 'baselines', host, safeSegment(slug || generation || 'default'), task)
    : join(archiveRoot, 'runs', host, safeSegment(release || 'misc'), safeSegment(generation || 'unknown'), task);

  const archiveDir = allocateUniqueDir(parentDir, stamp);
  const deliveryDir = options.deliveryDir ? resolve(options.deliveryDir) : null;
  const hasDeliveryDir = Boolean(deliveryDir && existsSync(deliveryDir) && statSync(deliveryDir).isDirectory());

  let diffPatchPath = null;
  let diffPatchBytes = null;
  let diffPatchRawBytes = null;
  let gitStatusPath = null;
  let tarGzPath = null;
  let tarGzSha256 = null;
  let tarGzBytes = null;

  if (hasDeliveryDir) {
    if (existsSync(join(deliveryDir, '.git'))) {
      const diffRes = spawnSync('git', ['-C', deliveryDir, 'diff', 'HEAD'], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      if (diffRes.status === 0) {
        const rawDiff = Buffer.from(diffRes.stdout ?? '', 'utf8');
        const gzDiff = gzipSync(rawDiff);
        diffPatchPath = join(archiveDir, 'diff.patch.gz');
        writeFileSync(diffPatchPath, gzDiff);
        diffPatchBytes = gzDiff.length;
        diffPatchRawBytes = rawDiff.length;
      }
      const statusRes = spawnSync('git', ['-C', deliveryDir, 'status', '--porcelain=v1', '--untracked-files=all'], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      if (statusRes.status === 0) {
        gitStatusPath = join(archiveDir, 'git-status.txt');
        writeFileSync(gitStatusPath, statusRes.stdout ?? '', 'utf8');
      }
    }

    tarGzPath = join(archiveDir, 'delivery.tar.gz');
    createDeliveryTarball(deliveryDir, tarGzPath, task);
    tarGzSha256 = sha256File(tarGzPath);
    tarGzBytes = statSync(tarGzPath).size;
  }

  const candidateFile = options.candidateFile
    || (options.candidatePath ? basename(String(options.candidatePath)) : null);
  const receiptPath = join(archiveDir, 'receipt.json');
  const archivedAt = now.toISOString();
  const receipt = {
    schemaVersion: 1,
    archivedAt,
    host,
    mode,
    release,
    generation,
    slug,
    task,
    deliveryDir,
    candidateFile,
    candidateSha256: options.candidateSha256 ?? null,
    sessionLog: options.sessionLog ?? null,
    scoreOut: options.scoreOut ?? null,
    verifyOut: options.verifyOut ?? null,
    passed: options.passed ?? null,
    score: options.score ?? null,
    caseSummary: options.caseSummary ?? null,
    artifacts: {
      deliveryTarGz: tarGzPath ? basename(tarGzPath) : null,
      deliveryTarGzSha256: tarGzSha256,
      deliveryTarGzBytes: tarGzBytes,
      diffPatch: diffPatchPath ? basename(diffPatchPath) : null,
      diffPatchBytes,
      diffPatchRawBytes,
      gitStatus: gitStatusPath ? basename(gitStatusPath) : null,
    },
  };
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');

  return {
    archiveDir,
    archivedAt,
    release,
    deliveryTarGz: tarGzPath,
    deliveryTarGzSha256: tarGzSha256,
    deliveryTarGzBytes: tarGzBytes,
    diffPatch: diffPatchPath,
    diffPatchBytes,
    receiptPath,
  };
}
