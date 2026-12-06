import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TSX_TEST_WRAPPER = /^(?:&\s+)?(?:npx|pnpx)(?:\.cmd|\.exe)?\s+(?:(?:--no-install|-y|--yes)\s+)*(?=tsx(?:\.cmd|\.exe)?\s+--test(?:\s|$))/iu;
const TRAILING_STDERR_REDIRECT = /(?:\s+2>&1)+$/u;

export function unwrapTsxTestCommand(command) {
  return command.replace(TSX_TEST_WRAPPER, '');
}

export function stripTrailingStderrRedirect(command) {
  return String(command ?? '').trim().replace(TRAILING_STDERR_REDIRECT, '').trim();
}

export function isTemporaryTestHarness(command) {
  return /\$env:(?:TEMP|TMP)\b/iu.test(command) && /\r?\n|;/u.test(command)
    && /\b(?:Copy-Item|Set-Content)\b/iu.test(command) && /\b(?:Join-Path|New-Item)\b/iu.test(command);
}

function nodeCounts(plain) {
  return Object.fromEntries([...plain.matchAll(/^[ \t]*(?:#|ℹ) (tests|pass|fail|cancelled|skipped|todo) (\d+)[ \t]*\r?$/gmu)]
    .map(([, name, count]) => [name, Number(count)]));
}

export function hasPassingTestSummary(output) {
  const counts = nodeCounts(output);
  if (counts.tests !== undefined) {
    return counts.pass > 0 && counts.tests === counts.pass + (counts.skipped ?? 0) + (counts.todo ?? 0)
      && counts.fail === 0 && !counts.cancelled;
  }
  return /^[ \t=]*[1-9]\d* passed(?:, \d+ (?:skipped|deselected|warnings?))* in \d+(?:\.\d+)?s(?: \(\d+:\d+:\d+\))?[ \t=]*\r?$/mu.test(output);
}

export function hasEmptyTestSummary(output) {
  const { tests, pass, fail, cancelled } = nodeCounts(output);
  return tests === 0 || (pass === 0 && fail === 0 && !cancelled);
}

function isWithin(root, path) {
  const delta = relative(root, path);
  return !isAbsolute(delta) && !/^\.\.(?:$|[/\\])/u.test(delta);
}

export function isWorkspaceCommandDirectory(workspacePath, toolCwd) {
  return typeof workspacePath === 'string' && workspacePath !== '' && typeof toolCwd === 'string'
    && isWithin(resolveExistingRealpath(workspacePath), resolveExistingRealpath(resolve(workspacePath, toolCwd)));
}

function resolveExistingRealpath(target) {
  let current = resolve(target);
  const tail = [];
  while (true) {
    try {
      return resolve(realpathSync(current), ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      tail.push(basename(current));
      current = parent;
    }
  }
}

function tempRoots() {
  return [tmpdir(), process.env.TEMP, process.env.TMP, process.env.TMPDIR]
    .filter((dir) => typeof dir === 'string' && dir.trim() !== '')
    .map((dir) => resolveExistingRealpath(dir));
}

export function isTempScratchEdit(rawArgs, workspacePath) {
  const path = absoluteEditPath(rawArgs, workspacePath);
  return path !== null && !isWorkspaceCommandDirectory(workspacePath, path)
    && tempRoots().some((root) => isWithin(root, path));
}

function absoluteEditPath(rawArgs, workspacePath) {
  if (typeof workspacePath !== 'string' || workspacePath.trim() === '') return null;
  let args = rawArgs;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return null; }
  }
  if (args === null || typeof args !== 'object') return null;
  const targetPath = typeof args.path === 'string' ? args.path
    : (typeof args.file_path === 'string' ? args.file_path
      : (typeof args.filePath === 'string' ? args.filePath : ''));
  return targetPath.trim() ? resolveExistingRealpath(resolve(workspacePath, targetPath)) : null;
}

export function workspaceEditTarget(rawArgs, workspacePath) {
  const target = absoluteEditPath(rawArgs, workspacePath);
  return target !== null && isWorkspaceCommandDirectory(workspacePath, target) ? target : null;
}

export function editContentDigest(target) {
  if (target === null) return null;
  try {
    const info = statSync(target);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return null;
    return createHash('sha256').update(readFileSync(target)).digest('hex');
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : null;
  }
}

function commandWords(command) {
  return (command.match(/"[^"\r\n]*"|'[^'\r\n]*'|[^\s"']+/gu) ?? [])
    .map((word) => word.replace(/^(['"])(.*)\1$/u, '$2'));
}

function expandTemp(command) {
  const expand = (_, name) => process.env[name.toUpperCase()] || tmpdir();
  return command
    .replace(/\$\{(?:env:)?(TEMP|TMP|TMPDIR)\}|\$(?:env:)?(TEMP|TMP|TMPDIR)(?=$|[/\\])/giu,
      (_, withBraces, plain) => expand(_, withBraces ?? plain))
    .replace(/%(TEMP|TMP|TMPDIR)%(?=[/\\])/giu, expand);
}

export function verificationSegments(command, cwd, workspacePath) {
  const segments = [];
  const locations = [];
  const scratchVariables = new Set();
  let directory = workspacePath ? resolveExistingRealpath(resolve(workspacePath, cwd || '.')) : null;
  // Keep quoted separators with their arguments. A pipeline is a compound
  // invocation even when its only recognizable test is the first segment.
  const pieces = [];
  let offset = 0;
  let separator = null;
  for (const match of command.matchAll(/"(?:[^"\r\n]|"")*"|'(?:[^'\r\n]|'')*'|&&|\|\||[;|\r\n]/gu)) {
    if (match[0].startsWith('"') || match[0].startsWith("'")) continue;
    pieces.push({ raw: command.slice(offset, match.index), separator });
    separator = match[0];
    offset = match.index + match[0].length;
  }
  pieces.push({ raw: command.slice(offset), separator });
  for (const { raw, separator } of pieces) {
    const text = raw.trim();
    if (!text) continue;
    const assignment = /^\$([a-z_]\w*)\s*=\s*(.+)$/iu.exec(text);
    if (assignment) {
      const name = assignment[1].toLowerCase();
      if (/\$env:(?:TEMP|TMP|TMPDIR)\b/iu.test(assignment[2])) scratchVariables.add(name);
      else scratchVariables.delete(name);
    }
    const usesScratch = [...text.matchAll(/\$\{?([a-z_]\w*)\b/giu)]
      .some(([, name]) => scratchVariables.has(name.toLowerCase()));
    segments.push({ text, cwd: directory, usesScratch, separator });
    if (/^Pop-Location$/iu.test(text)) {
      directory = locations.pop() ?? null;
      continue;
    }
    const move = /^(Set-Location|Push-Location|cd)(?:\s+(?:-LiteralPath|-Path|\/d))?\s+(.+)$/iu.exec(text);
    if (move) {
      if (/^Push-Location$/iu.test(move[1])) locations.push(directory);
      const dest = expandTemp(move[2].trim().replace(/^(['"])(.*)\1$/u, '$2'));
      directory = usesScratch ? resolve(tmpdir(), '.taskbridge-observed-scratch')
        : /[$%]/u.test(dest) || (!directory && !isAbsolute(dest)) ? null
          : resolveExistingRealpath(isAbsolute(dest) ? dest : resolve(directory, dest));
      continue;
    }
  }
  return segments;
}

export function isTempScratchTest(command, workspacePath, cwd = workspacePath) {
  if (typeof workspacePath !== 'string' || workspacePath === '') return false;
  const source = expandTemp(command);
  // A preloaded module in OS temp can change how even repository tests run.
  // Treat those runs as diagnostics, regardless of their test selectors.
  const preload = /(?:^|\s)(?:--import|--require|-r)(?:=|\s+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|]+))(?:\s|$)/iu.exec(source.trim());
  let importedPath = preload?.[1] ?? preload?.[2] ?? preload?.[3];
  if (importedPath?.startsWith('file:')) {
    try { importedPath = fileURLToPath(importedPath); } catch { return false; }
  }
  const roots = tempRoots();
  const workspace = resolveExistingRealpath(workspacePath);
  const inScratch = (selector) => {
    const path = resolveExistingRealpath(resolve(cwd ?? workspace, selector));
    return !isWithin(workspace, path) && roots.some((root) => isWithin(root, path));
  };
  if (cwd && inScratch(cwd)) return true;
  if (importedPath && inScratch(importedPath)) return true;
  return commandWords(source).some((word) => !word.startsWith('-') && inScratch(word));
}

// A directory passed as the sole Node test input can fail before any test runs.
export function isNodeDirectoryInvocationError(command, cwd, output) {
  const match = /Error \[ERR_UNSUPPORTED_DIR_IMPORT\]: Directory import '([^'\r\n]+)' is not supported resolving ES modules imported from [^\r\n]+/u.exec(output);
  if (!match) return false;
  const counts = nodeCounts(output);
  if (counts.tests !== 1 || counts.pass !== 0 || counts.fail !== 1) return false;
  const [node, test, isolation, target, ...rest] = commandWords(stripTrailingStderrRedirect(command).replace(/^&\s+/u, ''));
  return /(?:^|[/\\])node(?:\.exe)?$/iu.test(node) && test === '--test' && isolation === '--test-isolation=none'
    && Boolean(target) && rest.length === 0 && relative(resolve(cwd, target), match[1]) === '';
}
