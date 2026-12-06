/**
 * Portable default directory resolution for TaskBridge General Benchmark.
 *
 * Resolution priority:
 *   1. Explicit environment override (`TB_BENCH_ROOT` / `TB_BENCH_ARCHIVE_ROOT`).
 *   2. Existing local legacy Windows paths (`E:\TaskBridge-Bench` / `E:\TaskBridge-Bench-Archive`)
 *      when present on the machine so existing caches and archives keep working untouched.
 *   3. Cross-machine defaults outside OS temp (`%LOCALAPPDATA%\TaskBridge-Bench` on Windows,
 *      `~/.local/share/taskbridge-bench` on POSIX) so benchmark fixtures are never confused with
 *      temporary scratch scripts by TaskBridge's verification observer.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const LEGACY_WIN_BENCH_PARENT = 'E:\\TaskBridge-Bench';
const LEGACY_WIN_ARCHIVE_ROOT = 'E:\\TaskBridge-Bench-Archive';

function defaultPlatformBase() {
  if (process.platform === 'win32') {
    return process.env.LOCALAPPDATA
      ? resolve(process.env.LOCALAPPDATA)
      : join(homedir(), '.local', 'share');
  }
  return join(homedir(), '.local', 'share');
}

export function resolveDefaultBenchParent() {
  const fromEnv = (process.env.TB_BENCH_ROOT || '').trim();
  if (fromEnv) return resolve(fromEnv);
  if (process.platform === 'win32') {
    if (existsSync(LEGACY_WIN_BENCH_PARENT)) return resolve(LEGACY_WIN_BENCH_PARENT);
    return join(defaultPlatformBase(), 'TaskBridge-Bench');
  }
  return join(defaultPlatformBase(), 'taskbridge-bench');
}

export function resolveDefaultArchiveRoot() {
  const fromEnv = (process.env.TB_BENCH_ARCHIVE_ROOT || '').trim();
  if (fromEnv) return resolve(fromEnv);
  if (process.platform === 'win32') {
    if (existsSync(LEGACY_WIN_ARCHIVE_ROOT) || existsSync(LEGACY_WIN_BENCH_PARENT)) {
      return resolve(LEGACY_WIN_ARCHIVE_ROOT);
    }
    return join(defaultPlatformBase(), 'TaskBridge-Bench-Archive');
  }
  return join(defaultPlatformBase(), 'taskbridge-bench-archive');
}

export const DEFAULT_BENCH_PARENT = resolveDefaultBenchParent();
export const DEFAULT_FIXTURE_ROOT = join(DEFAULT_BENCH_PARENT, 'fixture');
export const DEFAULT_RUNTIME_ROOT = join(DEFAULT_BENCH_PARENT, 'runtimes');
export const DEFAULT_ARCHIVE_ROOT = resolveDefaultArchiveRoot();
