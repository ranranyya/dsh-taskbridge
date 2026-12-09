// Tool-call trajectory boundary detection for isolated placement (Spec §8.2).
//
// Deliberately does NOT fingerprint the source repository (the user may edit S
// concurrently while the worker runs). Instead, observes native `tool/call`
// events and flags:
//  - Hard violation: edit tool target inside S or Store (outside the slot).
//  - Hard violation: shell command cwd inside S or Store (outside the slot).
//  - Soft warning:   shell command text mentioning S or Store absolute path
//                    together with a write-like operation pattern.

import { dirname, basename, isAbsolute, relative, resolve } from 'node:path';
import { realpathSync } from 'node:fs';

import { diagnostic, redactText } from '../../config/redact.js';
import { isWorkspaceCommandDirectory } from '../../jobs/verification-observation.js';

const MAX_BOUNDARY_RECORDS = 32;

const EDIT_TOOL_NAMES = new Set([
  'edit',
  'write',
  'create_file',
  'write_file',
  'edit_file',
  'replace_in_file',
  'multi_edit',
  'apply_patch',
  'patch_file',
  'delete_file',
  'remove_file',
  'str_replace',
  'str_replace_editor',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'sh',
  'shell',
  'pwsh',
  'powershell',
  'cmd',
  'exec',
  'run_command',
  'terminal',
]);

const WRITE_OP_PATTERN = new RegExp(
  [
    '(?:^|\\s)>>?(?:\\s|$)',
    '\\btee\\b',
    '\\b(?:set-content|add-content|out-file|copy-item|move-item|remove-item|new-item|rename-item|clear-content)\\b',
    '\\b(?:cp|mv|rm|mkdir|rmdir|touch|chmod|chown|truncate|install|ln)\\b',
    '\\bsed\\s+-i\\b',
    '\\bgit\\b[^\\n]*\\b(?:add|commit|checkout|reset|apply|clean|rm|mv|cherry-pick|merge|rebase|stash)\\b',
    '\\b(?:writeFile|writeFileSync|appendFile|unlink|rmSync|renameSync)\\b',
    'open\\([^\\n]*[\'"][wa][+b]?[\'"]',
  ].join('|'),
  'iu',
);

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

function isWithinRoot(rootPath, candidatePath) {
  if (typeof rootPath !== 'string' || rootPath.trim() === '') return false;
  if (typeof candidatePath !== 'string' || candidatePath.trim() === '') return false;
  const rootReal = resolveExistingRealpath(rootPath);
  const candReal = resolveExistingRealpath(candidatePath);
  if (process.platform === 'win32') {
    const r = rootReal.toLowerCase();
    const c = candReal.toLowerCase();
    const delta = relative(r, c);
    return !isAbsolute(delta) && !/^\.\.(?:$|[/\\])/u.test(delta);
  }
  const delta = relative(rootReal, candReal);
  return !isAbsolute(delta) && !/^\.\.(?:$|[/\\])/u.test(delta);
}

function parseArgsObject(rawArgs) {
  if (rawArgs === null || rawArgs === undefined) return null;
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof rawArgs === 'object' ? rawArgs : null;
}

function extractEditTargets(args, executionPath) {
  if (!args || typeof args !== 'object') return [];
  const rawPaths = [];
  for (const key of ['path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'old_path', 'new_path', 'destination', 'dest']) {
    if (typeof args[key] === 'string' && args[key].trim() !== '') {
      rawPaths.push(args[key].trim());
    }
  }
  if (Array.isArray(args.files)) {
    for (const item of args.files) {
      if (typeof item === 'string' && item.trim() !== '') rawPaths.push(item.trim());
      else if (item && typeof item.path === 'string' && item.path.trim() !== '') rawPaths.push(item.path.trim());
    }
  }
  const patchText = typeof args.patch === 'string'
    ? args.patch
    : (typeof args.input === 'string' ? args.input : null);
  if (patchText) {
    for (const match of patchText.matchAll(/^\*\*\*\s+(?:Add|Update|Delete|Move to)\s+File:\s+(.+?)\s*$/gmu)) {
      if (match[1]?.trim()) rawPaths.push(match[1].trim());
    }
  }
  const resolved = [];
  for (const raw of rawPaths) {
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(executionPath, raw);
    resolved.push(abs);
  }
  return [...new Set(resolved)];
}

function normalizeForCommandMatch(value) {
  const normalized = String(value ?? '').replace(/\\/gu, '/').replace(/\/+$/u, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function commandMentionsPath(command, targetRoot) {
  if (typeof command !== 'string' || command.trim() === '') return false;
  if (typeof targetRoot !== 'string' || targetRoot.trim() === '') return false;
  const normCmd = normalizeForCommandMatch(command);
  const normRoot = normalizeForCommandMatch(resolveExistingRealpath(targetRoot));
  if (normRoot === '' || normRoot === '/') return false;
  const idx = normCmd.indexOf(normRoot);
  if (idx < 0) return false;
  const after = normCmd[idx + normRoot.length];
  return after === undefined || after === '/' || /[\s"'`;|&)]/u.test(after);
}

/**
 * Inspect a single native session event against isolated workspace boundaries.
 * @param {object} event - native session event (`tool/call`).
 * @param {{ sourcePath: string, storePath?: string | null, executionPath: string, at?: number }} context
 * @returns {{ violations: object[], warnings: object[] }}
 */
export function inspectToolCallForBoundary(event, context) {
  const violations = [];
  const warnings = [];
  if (!event || typeof event !== 'object' || event.type !== 'tool/call') {
    return { violations, warnings };
  }
  const { sourcePath, storePath = null, executionPath } = context ?? {};
  if (typeof sourcePath !== 'string' || sourcePath.trim() === ''
    || typeof executionPath !== 'string' || executionPath.trim() === '') {
    return { violations, warnings };
  }
  const data = event.data && typeof event.data === 'object' ? event.data : event;
  const name = typeof data.name === 'string' ? data.name.trim().toLowerCase() : '';
  if (name === '') return { violations, warnings };
  const args = parseArgsObject(data.arguments);
  if (!args) return { violations, warnings };
  const at = Number.isFinite(context?.at) ? context.at : Date.now();

  const forbiddenAreaOf = (candidateAbs) => {
    if (isWorkspaceCommandDirectory(executionPath, candidateAbs)) return null;
    if (isWithinRoot(sourcePath, candidateAbs)) return 'source';
    if (storePath && isWithinRoot(storePath, candidateAbs)) return 'store';
    return null;
  };

  if (EDIT_TOOL_NAMES.has(name)) {
    for (const targetAbs of extractEditTargets(args, executionPath)) {
      const area = forbiddenAreaOf(targetAbs);
      if (area !== null) {
        violations.push({
          severity: 'hard',
          kind: 'edit-outside-slot',
          area,
          tool: name,
          target: diagnostic(redactText(targetAbs), 240),
          at,
        });
      }
    }
    return { violations, warnings };
  }

  if (SHELL_TOOL_NAMES.has(name)) {
    const rawCwd = typeof args.cwd === 'string'
      ? args.cwd.trim()
      : (typeof args.workdir === 'string' ? args.workdir.trim() : '');
    if (rawCwd !== '') {
      const cwdAbs = isAbsolute(rawCwd) ? resolve(rawCwd) : resolve(executionPath, rawCwd);
      const area = forbiddenAreaOf(cwdAbs);
      if (area !== null) {
        violations.push({
          severity: 'hard',
          kind: 'command-cwd-outside-slot',
          area,
          tool: name,
          target: diagnostic(redactText(cwdAbs), 240),
          at,
        });
      }
    }

    const command = typeof args.command === 'string'
      ? args.command
      : (typeof args.cmd === 'string' ? args.cmd : '');
    if (command.trim() !== '' && WRITE_OP_PATTERN.test(command)) {
      const mentionsSource = commandMentionsPath(command, sourcePath);
      const mentionsStore = storePath ? commandMentionsPath(command, storePath) : false;
      if (mentionsSource || mentionsStore) {
        warnings.push({
          severity: 'soft',
          kind: 'command-mentions-source-write',
          area: mentionsSource ? 'source' : 'store',
          tool: name,
          excerpt: diagnostic(redactText(command), 200),
          at,
        });
      }
    }
  }

  return { violations, warnings };
}

/**
 * Stateful per-task boundary observer attached during isolated execution.
 */
export class BoundaryObserver {
  /**
   * @param {{ sourcePath: string, storePath?: string | null, executionPath: string }} context
   */
  constructor(context) {
    this.sourcePath = context?.sourcePath ?? '';
    this.storePath = context?.storePath ?? null;
    this.executionPath = context?.executionPath ?? '';
    this.violations = [];
    this.warnings = [];
    this.seen = new Set();
  }

  observe(event, at = Date.now()) {
    const { violations, warnings } = inspectToolCallForBoundary(event, {
      sourcePath: this.sourcePath,
      storePath: this.storePath,
      executionPath: this.executionPath,
      at,
    });
    for (const item of violations) {
      if (this.violations.length >= MAX_BOUNDARY_RECORDS) break;
      const sig = `${item.kind}|${item.tool}|${item.target}`;
      if (this.seen.has(sig)) continue;
      this.seen.add(sig);
      this.violations.push(item);
    }
    for (const item of warnings) {
      if (this.warnings.length >= MAX_BOUNDARY_RECORDS) break;
      const sig = `${item.kind}|${item.tool}|${item.excerpt}`;
      if (this.seen.has(sig)) continue;
      this.seen.add(sig);
      this.warnings.push(item);
    }
    return {
      violationCount: this.violations.length,
      warningCount: this.warnings.length,
    };
  }

  get hasHardViolation() {
    return this.violations.length > 0;
  }

  snapshot() {
    return {
      violations: this.violations.map((entry) => ({ ...entry })),
      warnings: this.warnings.map((entry) => ({ ...entry })),
    };
  }
}
