import { resolveExistingRealpath } from '../workspace/existing-realpath.js';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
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



function tempRoots() {
  return [tmpdir(), process.env.TEMP, process.env.TMP, process.env.TMPDIR]
    .filter((dir) => typeof dir === 'string' && dir.trim() !== '')
    .map((dir) => resolveExistingRealpath(dir));
}

export function isTempScratchEdit(rawArgs, workspacePath) {
  const paths = absoluteEditPaths(rawArgs, workspacePath);
  return paths.length > 0 && paths.every((path) => !isWorkspaceCommandDirectory(workspacePath, path)
    && tempRoots().some((root) => isWithin(root, path)));
}

function absoluteEditPaths(rawArgs, workspacePath) {
  if (typeof workspacePath !== 'string' || workspacePath.trim() === '') return [];
  let args = rawArgs;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return []; }
  }
  if (args === null || typeof args !== 'object') return [];
  const rawPaths = [];
  const direct = typeof args.path === 'string' ? args.path
    : (typeof args.file_path === 'string' ? args.file_path
      : (typeof args.filePath === 'string' ? args.filePath : ''));
  if (direct.trim()) rawPaths.push(direct.trim());
  const patchText = typeof args.patch === 'string'
    ? args.patch
    : (typeof args.input === 'string' ? args.input : null);
  if (patchText) {
    for (const match of patchText.matchAll(/^\*\*\*\s+(?:Add|Update|Delete|Move to)\s+File:\s+(.+?)\s*$/gmu)) {
      if (match[1]?.trim()) rawPaths.push(match[1].trim());
    }
  }
  const seen = new Set();
  const resolved = [];
  for (const raw of rawPaths) {
    const abs = resolveExistingRealpath(resolve(workspacePath, raw));
    if (!seen.has(abs)) {
      seen.add(abs);
      resolved.push(abs);
    }
  }
  return resolved;
}

export function workspaceEditTargets(rawArgs, workspacePath) {
  return absoluteEditPaths(rawArgs, workspacePath)
    .filter((target) => isWorkspaceCommandDirectory(workspacePath, target));
}

export function workspaceEditTarget(rawArgs, workspacePath) {
  return workspaceEditTargets(rawArgs, workspacePath)[0] ?? null;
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

/**
 * Standardized 5-state verification conclusion vocabulary (test17 §4.6 / P1-03).
 * Preserves raw `execution.verification` facts without rewriting test results.
 */
export const VERIFICATION_CONCLUSIONS = Object.freeze({
  passed: 'passed',
  failed: 'failed',
  environmentBlocked: 'environment_blocked',
  partialWithHostException: 'partial_with_host_exception',
  unverified: 'unverified',
});

const CONCLUSION_LABELS = Object.freeze({
  passed: { zh: '验证通过', en: 'Verification passed' },
  failed: { zh: '验证失败', en: 'Verification failed' },
  environment_blocked: { zh: '环境阻断', en: 'Environment blocked' },
  partial_with_host_exception: { zh: '部分验证通过，宿主确认例外', en: 'Partially verified with host-confirmed exception' },
  unverified: { zh: '未验证', en: 'Unverified' },
});

function extractLastExitCode(v) {
  if (!v || typeof v !== 'object') return null;
  if (Number.isInteger(v.lastTestExitCode)) return v.lastTestExitCode;
  if (Number.isInteger(v.lastExitCode)) return v.lastExitCode;
  if (Number.isInteger(v.exitCode)) return v.exitCode;
  if (Array.isArray(v.checks)) {
    for (let i = v.checks.length - 1; i >= 0; i -= 1) {
      const check = v.checks[i];
      if (check?.status === 'failed' && Number.isInteger(check.exitCode)) return check.exitCode;
    }
  }
  return null;
}

/**
 * Validate and extract an explicit, pre-declared optional-check, non-expired,
 * candidate-bound host verification exception (R05/B04).
 * Never synthesizes exceptions from ordinary acceptance notes, unrelated decisions,
 * expired decisions, mismatched candidates, unregistered observed failures, or
 * failed mandatory checks.
 * @param {object | null | undefined} record - task view or history row.
 * @param {object[] | null} [decisionItemsOverride] - optional authoritative DecisionStore records.
 * @returns {object | null} validated exception object, or null when no valid exception exists.
 */
export function resolveVerifiedVerificationException(record, decisionItemsOverride = null) {
  const v = record?.execution?.verification ?? null;
  if (!v || v.status !== 'failed') return null;

  const lastExitCode = extractLastExitCode(v);
  const currentCandidate = (typeof record?.diff?.candidate?.digest === 'string' && record.diff.candidate.digest.trim() !== '')
    ? record.diff.candidate.digest.trim()
    : ((typeof record?.placement?.candidateCommit === 'string' && record.placement.candidateCommit.trim() !== '')
      ? record.placement.candidateCommit.trim()
      : null);

  const candidateMatches = (candidateValue) => {
    const clean = typeof candidateValue === 'string' && candidateValue.trim() !== '' ? candidateValue.trim() : null;
    if (currentCandidate !== null) return clean === currentCandidate;
    return clean !== null;
  };

  const checks = Array.isArray(v.checks) ? v.checks : [];
  const hasRegisteredPlan = Boolean(
    record?.placement?.registeredPlanDigest
    || record?.verificationPlan
    || v.registeredPlanDigest
    || v.source === 'host'
    || v.source === 'registered',
  );

  // If checks were executed from a registered plan, enforce strict per-check attribution:
  // 1) EVERY mandatory check MUST have passed;
  // 2) EVERY failed optional check MUST have a checkId and a valid candidate-bound exception.
  let requiredOptionalCheckIds = null;
  if (checks.length > 0) {
    const mandatoryFailedOrBlocked = checks.some((c) => c?.optional !== true && c?.status !== 'passed');
    if (mandatoryFailedOrBlocked) return null;
    const failedOptional = checks.filter((c) => c?.optional === true && c?.status !== 'passed');
    if (failedOptional.length === 0) return null;
    if (failedOptional.some((c) => c?.status !== 'failed' || typeof c?.checkId !== 'string' || c.checkId.trim() === '')) {
      return null;
    }
    requiredOptionalCheckIds = [...new Set(failedOptional.map((c) => c.checkId.trim()))];
  } else if (hasRegisteredPlan) {
    // Registered plan without per-check optional evidence can NEVER be waived.
    return null;
  }

  const checkExitCodeById = new Map();
  for (const c of checks) {
    if (typeof c?.checkId === 'string' && c.checkId.trim() !== '' && Number.isInteger(c.exitCode)) {
      checkExitCodeById.set(c.checkId.trim(), c.exitCode);
    }
  }

  /**
   * Build the unified verificationException record from validated per-check entries (C04),
   * keeping top-level fields for backward compatibility with single-check consumers while
   * preserving every check's distinct decisionId, exitCode, reason, and residualRisk in `exceptions`.
   */
  const buildUnifiedException = (entries) => {
    if (!Array.isArray(entries) || entries.length === 0) return null;
    const normalized = entries.map((item) => {
      const exitCode = Number.isInteger(item.lastExitCode)
        ? item.lastExitCode
        : (checkExitCodeById.get(item.checkId) ?? lastExitCode);
      return {
        checkId: item.checkId,
        ...(typeof item.decisionId === 'string' && item.decisionId !== '' ? { decisionId: item.decisionId } : {}),
        ...(Number.isInteger(exitCode) ? { lastExitCode: exitCode } : {}),
        ...(typeof item.candidateDigest === 'string' && item.candidateDigest !== ''
          ? { candidateDigest: item.candidateDigest }
          : (currentCandidate !== null ? { candidateDigest: currentCandidate } : {})),
        decidedBy: item.decidedBy,
        decidedAt: item.decidedAt,
        reason: item.reason,
        ...(typeof item.residualRisk === 'string' && item.residualRisk !== '' ? { residualRisk: item.residualRisk } : {}),
      };
    });
    const first = normalized[0];
    const checkIds = normalized.map((item) => item.checkId);
    return {
      rawStatus: 'failed',
      ...(Number.isInteger(first.lastExitCode) ? { lastExitCode: first.lastExitCode }
        : (lastExitCode !== null ? { lastExitCode } : {})),
      optionalCheck: true,
      checkId: first.checkId,
      ...(checkIds.length > 1 ? { checkIds } : {}),
      ...(first.decisionId ? { decisionId: first.decisionId } : {}),
      ...(first.candidateDigest ? { candidateDigest: first.candidateDigest } : {}),
      decidedBy: first.decidedBy,
      decidedAt: first.decidedAt,
      reason: first.reason,
      ...(first.residualRisk ? { residualRisk: first.residualRisk } : {}),
      exceptions: normalized,
    };
  };

  const normalizeEntry = (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const checkId = typeof raw.checkId === 'string' ? raw.checkId.trim() : '';
    const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
    const decidedBy = typeof raw.decidedBy === 'string' ? raw.decidedBy.trim() : '';
    const decidedAt = Number.isFinite(raw.decidedAt) ? raw.decidedAt : null;
    if (checkId === '' || reason === '' || decidedBy === '' || decidedAt === null || !candidateMatches(raw.candidateDigest)) {
      return null;
    }
    return {
      checkId,
      decisionId: typeof raw.decisionId === 'string' ? raw.decisionId.trim() : '',
      ...(Number.isInteger(raw.lastExitCode) ? { lastExitCode: raw.lastExitCode } : {}),
      candidateDigest: typeof raw.candidateDigest === 'string' ? raw.candidateDigest.trim() : '',
      decidedBy,
      decidedAt,
      reason,
      residualRisk: typeof raw.residualRisk === 'string' ? raw.residualRisk.trim() : '',
    };
  };

  const validatePersistedException = (persisted) => {
    if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) return null;
    if (persisted.optionalCheck !== true || persisted.rawStatus !== 'failed') return null;

    const rawItems = Array.isArray(persisted.exceptions) && persisted.exceptions.length > 0
      ? persisted.exceptions
      : [persisted];
    const byId = new Map();
    for (const raw of rawItems) {
      const clean = normalizeEntry(raw);
      if (clean === null) return null;
      byId.set(clean.checkId, clean);
    }
    if (requiredOptionalCheckIds !== null) {
      if (requiredOptionalCheckIds.some((id) => !byId.has(id))) return null;
      return buildUnifiedException(requiredOptionalCheckIds.map((id) => byId.get(id)));
    }
    return buildUnifiedException([...byId.values()]);
  };

  // 1. Persisted & validated `hostAcceptance.verificationException` (live or reloaded from history).
  const persisted = validatePersistedException(record?.hostAcceptance?.verificationException ?? null);
  if (persisted !== null) return persisted;

  // 2. Authoritative DecisionStore resolved `mark_non_blocking` explicitly bound to pre-declared
  // optional check(s) & the current candidate.
  const decisionItems = Array.isArray(decisionItemsOverride)
    ? decisionItemsOverride
    : (Array.isArray(record?.decisions?.items) ? record.decisions.items : []);

  const validByCheckId = new Map();
  for (let i = 0; i < decisionItems.length; i += 1) {
    const d = decisionItems[i];
    if (!d || typeof d !== 'object') continue;
    if (d.status !== 'resolved') continue;
    if (d.resolution?.action !== 'mark_non_blocking' || d.resolution?.nonBlocking !== true) continue;
    if (d.optionalCheck !== true) continue;
    const checkId = typeof d.checkId === 'string' ? d.checkId.trim() : '';
    if (checkId === '') continue;
    const reason = typeof d.resolution?.nonBlockingReason === 'string' && d.resolution.nonBlockingReason.trim() !== ''
      ? d.resolution.nonBlockingReason.trim()
      : (typeof d.resolution?.note === 'string' ? d.resolution.note.trim() : '');
    if (reason === '') continue;
    const decidedAt = Number.isFinite(d.resolution?.resolvedAt) ? d.resolution.resolvedAt : null;
    if (decidedAt === null) continue;
    if (Number.isFinite(d.expiresAt) && d.expiresAt <= decidedAt) continue;
    if (!candidateMatches(d.candidateDigest)) continue;
    const decidedBy = typeof d.resolution?.resolvedBy === 'string' && d.resolution.resolvedBy.trim() !== ''
      ? d.resolution.resolvedBy.trim()
      : 'host';
    const residualRisk = typeof d.resolution?.residualRisk === 'string' ? d.resolution.residualRisk.trim() : '';
    validByCheckId.set(checkId, {
      checkId,
      decisionId: typeof d.decisionId === 'string' ? d.decisionId.trim() : '',
      candidateDigest: typeof d.candidateDigest === 'string' ? d.candidateDigest.trim() : '',
      decidedBy,
      decidedAt,
      reason,
      residualRisk,
    });
  }

  if (requiredOptionalCheckIds !== null) {
    if (requiredOptionalCheckIds.some((id) => !validByCheckId.has(id))) return null;
    return buildUnifiedException(requiredOptionalCheckIds.map((id) => validByCheckId.get(id)));
  }

  // Without pre-declared `checks` (unregistered observed failure), never grant an exception.
  return null;
}

/**
 * Derive one consistent presentation conclusion from raw task verification facts,
 * explicit optional-check durable decision records, and persisted host acceptance.
 * Old tasks missing detail stay `unverified` and are never inferred as passed.
 * @param {object | null | undefined} record - task view or history row.
 * @returns {object} structured verification conclusion (never mutates `record`).
 */
export function deriveVerificationConclusion(record) {
  const v = record?.execution?.verification ?? null;
  const hasRegisteredPlan = Boolean(
    record?.placement?.registeredPlanDigest
    || record?.verificationPlan
    || v?.registeredPlanDigest
    || v?.source === 'host'
    || v?.source === 'registered',
  );
  const rawStatus = typeof v?.status === 'string' ? v.status : null;
  const checks = Array.isArray(v?.checks) ? v.checks : [];
  const lastExitCode = extractLastExitCode(v);

  const base = (code, extra = {}) => ({
    code,
    label: CONCLUSION_LABELS[code].zh,
    labelEn: CONCLUSION_LABELS[code].en,
    rawStatus,
    hasRegisteredPlan,
    ...(lastExitCode !== null ? { lastExitCode } : {}),
    ...extra,
  });

  if (!v || rawStatus === null || rawStatus === 'none' || rawStatus === 'unverified') {
    return base(VERIFICATION_CONCLUSIONS.unverified);
  }
  if (rawStatus === 'blocked') {
    return base(VERIFICATION_CONCLUSIONS.environmentBlocked, {
      ...(typeof v.reason === 'string' ? { reason: v.reason } : {}),
    });
  }
  if (rawStatus === 'passed') {
    return base(VERIFICATION_CONCLUSIONS.passed, {
      ...(checks.length > 0 ? { checkCount: checks.length } : {}),
    });
  }
  if (rawStatus === 'stale') {
    return base(VERIFICATION_CONCLUSIONS.failed, {
      reason: 'verification-stale',
    });
  }
  if (rawStatus === 'failed') {
    const validException = resolveVerifiedVerificationException(record);
    if (validException !== null) {
      return base(VERIFICATION_CONCLUSIONS.partialWithHostException, {
        exception: validException,
      });
    }
    return base(VERIFICATION_CONCLUSIONS.failed, {
      mandatory: hasRegisteredPlan,
    });
  }
  return base(VERIFICATION_CONCLUSIONS.unverified);
}
