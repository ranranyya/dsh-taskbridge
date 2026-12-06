#!/usr/bin/env node
/**
 * Top-level unified entry point for TaskBridge General Benchmark.
 * Forwards CLI execution and re-exports the programmatic SDK from `./general-benchmark/bench.mjs`.
 */

import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export * from './general-benchmark/bench.mjs';

function canonicalPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isMain = process.argv[1]
  && canonicalPath(process.argv[1]).toLowerCase() === canonicalPath(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  const target = join(dirname(fileURLToPath(import.meta.url)), 'general-benchmark', 'bench.mjs');
  const res = spawnSync(process.execPath, [target, ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exit(res.status ?? 1);
}
