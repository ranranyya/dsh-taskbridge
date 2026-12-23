import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { diagnostic, isSensitivePath } from '../config/redact.js';
import { isOnlyNodeTestHookSpawnEperm, isOnlyNodeTestSpawnEperm } from '../jobs/activity.js';
import { isInside } from '../workspace/locks.js';
import { inspectVerificationCommand } from './verification-policy.js';

const CHECK_LIMIT = 5;
const OUTPUT_LIMIT = 64 * 1024;
const ENV_KEYS = /^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|TEMP|TMP|LANG|LC_ALL)$/iu;
const HOST_ELIGIBLE_BLOCKS = new Set(['sandbox-unavailable', 'sandbox-preparation', 'sandbox-confinement', 'sandbox-runner']);
const SANDBOX_PREPARATION_CODES = new Set(['SANDBOX_UNAVAILABLE', 'SANDBOX_PREPARATION_FAILED', 'SANDBOX_INVALID_TEMP_ROOT']);

function declaredPaths(paths) {
  if (!Array.isArray(paths) || paths.length > 16 || paths.some((path) =>
    typeof path !== 'string' || path.length > 180 || isSensitivePath(path)
    || !/^[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*$/u.test(path)
    || path.split('/').some((part) => part === '.' || part === '..' || part.toLowerCase() === '.git'))) {
    throw new Error('verification inputs and unrelated paths must be safe exact workspace-relative files');
  }
  return [...new Set(paths)].sort();
}

export function normalizeVerificationPlan(value) {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > CHECK_LIMIT) {
    throw new Error(`verificationPlan must contain 1–${CHECK_LIMIT} checks`);
  }
  const seenIds = new Set();
  return value.map((entry) => {
    const {
      id, optional,
      argv, cwd = '.', minPassed, maxSkipped, timeoutSeconds = 120, inputs = [], unrelatedPaths = [],
    } = entry ?? {};
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some((key) => !['id', 'optional', 'argv', 'cwd', 'minPassed', 'maxSkipped', 'timeoutSeconds', 'inputs', 'unrelatedPaths'].includes(key))
      || (id !== undefined && (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u.test(id)))
      || (optional !== undefined && typeof optional !== 'boolean')
      || (optional === true && (typeof id !== 'string' || id === ''))
      || !Array.isArray(argv) || argv.length === 0 || argv.length > 24
      || !argv.every((arg) => typeof arg === 'string' && /^[\p{L}\p{N}_.:\/\\=@%+, -]+$/u.test(arg)
        && arg.trim() === arg && arg.length <= 200)
      || typeof cwd !== 'string' || !/^[\p{L}\p{N}_./-]{1,160}$/u.test(cwd) || cwd.startsWith('/')
      || !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300
      || [minPassed, maxSkipped].some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0 || n > 100_000))) {
      throw new Error('verification checks require bounded test/lint argv, a relative cwd and valid limits');
    }
    if (id !== undefined) {
      if (seenIds.has(id)) throw new Error('verification check ids must be unique');
      seenIds.add(id);
    }
    const extra = declaredPaths(inputs);
    const unrelated = declaredPaths(unrelatedPaths);
    if (extra.some((path) => unrelated.includes(path))) throw new Error('a declared input cannot be unrelated');
    return {
      ...(id === undefined ? {} : { id }),
      ...(optional === true ? { optional: true } : {}),
      argv: [...argv], cwd, timeoutSeconds,
      ...(minPassed === undefined ? {} : { minPassed }), ...(maxSkipped === undefined ? {} : { maxSkipped }),
      ...(extra.length ? { inputs: extra } : {}), ...(unrelated.length ? { unrelatedPaths: unrelated } : {}),
    };
  });
}

function pytestSummary(output) {
  const line = output.split(/\r?\n/u).reverse().map((entry) => entry.trim().replace(/^=+\s*|\s*=+$/gu, ''))
    .find((entry) => /^(?:no tests ran|\d+ (?:passed|failed|skipped|xfailed|xpassed|deselected|errors?|warnings?)(?:, \d+ (?:passed|failed|skipped|xfailed|xpassed|deselected|errors?|warnings?))*) in \d+(?:\.\d+)?s(?: \(\d+:\d+:\d+\))?$/u.test(entry));
  return line ? Object.fromEntries([...line.matchAll(/(\d+) (passed|failed|skipped|xfailed|xpassed|errors?)/gu)]
    .map(([, number, name]) => [name, Number(number)])) : null;
}

function summarize(output) {
  const plain = output.replace(/\x1b\[[0-9;]*m/gu, '');
  const node = [...plain.matchAll(/^\s*(?:#|ℹ) (tests|pass|fail|skipped) (\d+)[ \t]*\r?$/gmu)];
  if (node.length > 0) {
    const counts = Object.fromEntries(node.map(([, name, number]) => [name, Number(number)]));
    return { passed: counts.pass ?? null, skipped: counts.skipped ?? null, total: counts.tests ?? null,
      ...(counts.fail === undefined ? {} : { failed: counts.fail }), countSource: 'node-test' };
  }
  const pytest = pytestSummary(plain);
  if (pytest) {
    return { passed: pytest.passed ?? 0, skipped: pytest.skipped ?? 0, failed: pytest.failed ?? 0,
      total: Object.values(pytest).reduce((total, count) => total + count, 0), countSource: 'pytest' };
  }
  return { passed: null, skipped: null, total: null, countSource: null };
}

async function checkArgv(argv) {
  if (process.platform !== 'win32' || !/^npm(?:\.cmd)?$/iu.test(argv[0])) return argv;
  const path = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  const dirs = new Set([dirname(process.execPath), ...path.split(delimiter).map((entry) => entry.replace(/^"|"$/gu, ''))]);
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue;
    const node = join(dir, 'node.exe');
    const npm = join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const files = await Promise.all([stat(node).catch(() => null), stat(npm).catch(() => null)]);
    if (files.every((file) => file?.isFile())) return [node, npm, ...argv.slice(1)];
  }
  throw new Error('Node/npm installation could not be resolved for a shell-free Windows check');
}

function environmentForCheck() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ENV_KEYS.test(key)));
  return Object.assign(env, { CI: '1', NO_COLOR: '1', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' });
}

async function identifyExecutable(argv, cwd, env) {
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  const extensions = process.platform === 'win32' ? ['', '.exe', '.com'] : [''];
  const executable = isAbsolute(argv[0]) ? [argv[0]] : (
    argv[0].includes('/') || argv[0].includes('\\') ? [resolve(cwd, argv[0])]
      : path.split(delimiter).map((dir) => dir.replace(/^"|"$/gu, '')).filter(isAbsolute)
        .flatMap((dir) => extensions.map((ext) => join(dir, argv[0] + ext)))
  );
  let file = null;
  for (const possibility of executable) {
    if (process.platform === 'win32' && /\.(?:cmd|bat|ps1)$/iu.test(possibility)) continue;
    const info = await stat(possibility).catch(() => null);
    if (info?.isFile() && (process.platform === 'win32' || (info.mode & 0o111) !== 0)) {
      file = await realpath(possibility);
      break;
    }
  }
  if (file === null) return null;
  const toolPaths = [file, ...(isAbsolute(argv[1] ?? '') && argv[1].endsWith('npm-cli.js') ? [argv[1]] : [])];
  const identities = [];
  for (const path of toolPaths) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    identities.push([path, hash.digest('hex')]);
  }
  const environmentDigest = createHash('sha256').update(JSON.stringify([process.platform, process.arch, identities,
    Object.entries(env).sort(([a], [b]) => a.localeCompare(b)), argv, cwd])).digest('hex');
  return { file, environmentDigest };
}

export async function verificationEnvironment(argv, cwd, env = environmentForCheck()) {
  return (await identifyExecutable(argv, cwd, env))?.environmentDigest ?? null;
}

export async function verificationEnvironmentFor(check, workspacePath) {
  const cwd = await realpath(resolve(workspacePath, check.cwd));
  if (cwd !== workspacePath && !isInside(workspacePath, cwd)) return null;
  return await verificationEnvironment(await checkArgv(check.argv), cwd);
}

async function execute(argv, cwd, env, signal) {
  return await new Promise((done) => {
    const [file, ...args] = argv;
    let child;
    try {
      child = spawn(file, args, { cwd, env, signal, killSignal: 'SIGKILL', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      done({ output: diagnostic(error?.message ?? error, 300), stderr: '', exitCode: null, error: true });
      return;
    }
    let error = false;
    let output = '';
    let stderr = '';
    const append = (chunk) => { output = (output + chunk).slice(-OUTPUT_LIMIT); };
    child.stdout.setEncoding('utf8').on('data', append);
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-OUTPUT_LIMIT);
      append(chunk);
    });
    child.on('error', (cause) => { error = true; append(cause.message); });
    child.on('close', (exitCode) => done({ output, stderr, exitCode, error }));
  });
}

function onlyPytestTempSetupErrors(output) {
  const summary = pytestSummary(output);
  const errors = summary?.error ?? summary?.errors ?? 0;
  if (errors === 0) return false;
  const sections = output.split(/^_{3,} (.*?) _{3,}\r?$/mu);
  let confirmed = 0;
  for (let index = 1; index < sections.length; index += 2) {
    if (!sections[index].startsWith('ERROR at setup of ')) continue;
    const trace = sections[index + 1].split(/^={3,} /mu, 1)[0];
    const exception = trace.match(/^E[ \t]+.+$/gmu)?.at(-1);
    if (!/_pytest[/\\]tmpdir\.py[^\r\n]*\bgetbasetemp\b/u.test(trace)
        || !/^E[ \t]+PermissionError: \[WinError 5\]/u.test(exception ?? '')) return false;
    confirmed++;
  }
  return confirmed === errors;
}

function windowsRunnerPermissionFailure(result, counts) {
  if (process.platform !== 'win32') return null;
  const output = result.output.replace(/\x1b\[[0-9;]*m/gu, '');
  if (result.exitCode === 1 && counts.countSource === 'node-test') {
    // Confirm every failure is explained by a runner/loader error or a hook that cancelled its tests.
    if ((counts.failed > 0 && isOnlyNodeTestSpawnEperm(output, counts.failed)) || isOnlyNodeTestHookSpawnEperm(output)) {
      return 'Node test runner or loader could not spawn a process (EPERM)';
    }
  }
  if (!counts.failed) {
    const startupError = result.exitCode === 3
      && /^INTERNALERROR>.*_pytest[/\\]tmpdir\.py.*\bgetbasetemp\b/mu.test(output)
      && /^INTERNALERROR>\s+PermissionError: \[WinError 5\]/mu.test(output);
    const setupErrors = result.exitCode === 1 && counts.countSource === 'pytest' && onlyPytestTempSetupErrors(output);
    if (startupError || setupErrors) return 'pytest could not access its temporary directory (WinError 5)';
  }
  return null;
}

function findRuntimeBlock(result, wrapped, counts, confined) {
  if (result.error || result.exitCode === null) return { reason: 'process-launch' };
  if (result.exitCode === 0) return null;
  const reportedFailure = (counts.failed ?? 0) > 0;
  const lower = result.stderr.toLowerCase();
  const lines = result.stderr.split(/\r?\n/u);
  const matches = (text, signatures) => signatures?.some((signature) => signature.trim() && text.includes(signature.toLowerCase()));
  for (const rule of reportedFailure ? [] : wrapped.runnerFailureRules ?? []) {
    if (rule.allowedExitCodes && !rule.allowedExitCodes.includes(result.exitCode)) continue;
    const information = new Set((rule.informationalLines ?? []).map((line) => line.toLowerCase()));
    const matched = lines.find((line) => {
      const key = line.toLowerCase();
      return !information.has(key) && matches(key, rule.fatalSignatures);
    });
    if (matched) return { reason: 'sandbox-runner', diagnostic: matched };
  }
  if (matches(lower, wrapped.denialSignatures)) return reportedFailure ? null : { reason: 'sandbox-denied' };
  const runnerFailure = confined ? windowsRunnerPermissionFailure(result, counts) : null;
  if (runnerFailure) return { reason: 'sandbox-runner', diagnostic: runnerFailure };
  if (reportedFailure) return null;
  if (/(?:MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|No module named)/u.test(result.output)) return { reason: 'dependency' };
  return null;
}

export function canVerifyOnHost(plan, checks) {
  return Array.isArray(plan) && plan.length > 0 && checks?.length === plan.length
    && checks.some((check) => check.status === 'blocked')
    && checks.every((check) => check.inputsDigest && (check.status === 'passed'
      || (check.status === 'blocked' && HOST_ELIGIBLE_BLOCKS.has(check.blockReason))));
}

/**
 * Preflight the command and workspace boundaries of a registered plan.
 * @param {object[]} plan - normalized verification checks.
 * @param {{ workspacePath: string }} context - workspace context.
 * @returns {Promise<{ ok: true } | { ok: false, checkIndex: number, command: string, cwd: string, policyCode: string, reason: string }>} result.
 */
export async function validateVerificationPlanPolicy(plan, { workspacePath } = {}) {
  if (!Array.isArray(plan) || plan.length === 0) return { ok: true };
  const realWorkspace = await realpath(resolve(workspacePath)).catch(() => resolve(workspacePath));
  for (let checkIndex = 0; checkIndex < plan.length; checkIndex += 1) {
    const check = plan[checkIndex];
    const command = check.argv.join(' ');
    const lexicalCwd = resolve(realWorkspace, check.cwd);
    if (lexicalCwd !== realWorkspace && !isInside(realWorkspace, lexicalCwd)) {
      return {
        ok: false,
        checkIndex,
        command,
        cwd: check.cwd,
        policyCode: 'POLICY_REJECT_OUTSIDE_CWD',
        reason: 'check directory is outside the workspace',
      };
    }
    const existingCwd = await realpath(lexicalCwd).catch(() => null);
    if (existingCwd !== null && existingCwd !== realWorkspace && !isInside(realWorkspace, existingCwd)) {
      return {
        ok: false,
        checkIndex,
        command,
        cwd: check.cwd,
        policyCode: 'POLICY_REJECT_OUTSIDE_CWD',
        reason: 'check directory resolves outside the workspace',
      };
    }
    const policy = inspectVerificationCommand(check.argv, realWorkspace, existingCwd ?? lexicalCwd);
    if (policy.reject) {
      return {
        ok: false,
        checkIndex,
        command,
        cwd: check.cwd,
        policyCode: policy.code,
        reason: policy.reason,
      };
    }
  }
  return { ok: true };
}

export async function executeVerificationPlan(plan, context) {
  return await executePlan(plan, context, false);
}

// Host execution requires the operator's workspace mode or approval of a registered candidate.
export async function executeHostVerificationPlan(plan, context) {
  return await executePlan(plan, context, true);
}

async function executePlan(plan, context, onHost) {
  const { sandbox, workspacePath, sessionId, signal } = context;
  const acceptPartial = process.platform === 'win32' && context.isolation === 'shared';
  const checks = [];
  for (const check of plan) {
    const command = check.argv.join(' ');
    const base = {
      command,
      cwd: check.cwd,
      exitCode: null,
      source: onHost ? 'host' : 'native',
      ...(check.id ? { checkId: check.id } : {}),
      ...(check.optional === true ? { optional: true } : {}),
    };
    if (signal?.aborted) break;
    const cwd = await realpath(resolve(workspacePath, check.cwd)).catch(() => null);
    if (!cwd || (cwd !== workspacePath && !isInside(workspacePath, cwd))) {
      checks.push({ ...base, status: 'blocked', diagnostic: 'check directory is unavailable or outside the workspace' });
      continue;
    }
    const env = environmentForCheck();
    const policy = inspectVerificationCommand(check.argv, workspacePath, cwd);
    if (policy.reject) {
      checks.push({ ...base, status: 'blocked', blockReason: 'policy',
        diagnostic: policy.code });
      continue;
    }
    const deadline = AbortSignal.timeout(check.timeoutSeconds * 1000);
    const callSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
    context.onCheck?.({ index: checks.length, timeoutSeconds: check.timeoutSeconds });
    let checkEvidence = base;
    let blockReason;
    try {
      const argv = await checkArgv(check.argv);
      const executable = await identifyExecutable(argv, cwd, env);
      if (!executable) {
        blockReason = 'toolchain';
        throw new Error('check executable could not be resolved for direct execution; use a native executable or explicit interpreter entry');
      }
      const environmentDigest = executable.environmentDigest;
      const resolvedArgv = [executable.file, ...argv.slice(1)];
      const inputsDigest = await context.snapshotInputs?.(check);
      checkEvidence = { ...base, argv: check.argv, environmentDigest,
        ...(inputsDigest ? { inputsDigest, inputs: check.inputs ?? [], unrelatedPaths: check.unrelatedPaths ?? [] } : {}) };
      let wrapped;
      if (onHost) {
        wrapped = { argv: resolvedArgv };
      } else {
        if (typeof sandbox?.confine !== 'function') {
          blockReason = 'sandbox-unavailable';
          throw new Error('native sandbox is unavailable');
        }
        try {
          wrapped = await sandbox.confine(resolvedArgv, { mode: 'workspace-write', workspaceRoot: workspacePath, sessionId }, callSignal);
        } catch (error) {
          if (SANDBOX_PREPARATION_CODES.has(error?.code)) blockReason = 'sandbox-preparation';
          throw error;
        }
        const enforcement = wrapped?.enforcement;
        checkEvidence.sandboxEnforcement = enforcement === 'full' || enforcement === 'partial' ? enforcement : 'unconfirmed';
        if (!Array.isArray(wrapped?.argv) || wrapped.argv.length === 0
          || (enforcement !== 'full' && !(acceptPartial && enforcement === 'partial'))) {
          blockReason = 'sandbox-confinement';
          throw new Error(`native sandbox could not confirm required check confinement (${checkEvidence.sandboxEnforcement})`);
        }
        // Desktop uses its Electron executable to run the ACL launcher as a Node script.
        // Without this marker it opens the GUI and can exit successfully without running the check.
        if (process.platform === 'win32' && process.versions.electron && wrapped.argv[0] === process.execPath) {
          env.ELECTRON_RUN_AS_NODE = '1';
        }
      }
      await context.assertBindings?.(check);
      if (callSignal.aborted) throw callSignal.reason;
      const result = await execute(wrapped.argv, cwd, env, callSignal);
      const currentInputs = await context.snapshotInputs?.(check);
      const unchanged = inputsDigest === currentInputs;
      const counts = summarize(result.output);
      const missingCounts = (check.minPassed !== undefined && counts.passed === null)
        || (check.maxSkipped !== undefined && counts.skipped === null);
      const tooFew = counts.passed !== null && check.minPassed !== undefined && counts.passed < check.minPassed;
      const tooManySkipped = counts.skipped !== null && check.maxSkipped !== undefined && counts.skipped > check.maxSkipped;
      const executionFailed = result.exitCode !== 0 || counts.total === 0 || (counts.failed ?? 0) > 0;
      const evidenceConfirmed = !missingCounts && unchanged && Boolean(environmentDigest)
        && (!onHost || Boolean(inputsDigest));
      const countMismatch = !executionFailed && evidenceConfirmed && (tooFew || tooManySkipped);
      const countDiagnostic = countMismatch ? [
        ...(tooFew ? [`passed ${counts.passed}, minimum required ${check.minPassed}`] : []),
        ...(tooManySkipped ? [`skipped ${counts.skipped}, maximum allowed ${check.maxSkipped}`] : []),
      ].join('. ') : null;
      const runtimeBlock = findRuntimeBlock(result, wrapped, counts, !onHost);
      const status = deadline.aborted ? 'timed-out' : runtimeBlock ? 'blocked'
        : executionFailed || countMismatch ? 'failed' : evidenceConfirmed ? 'passed' : 'blocked';
      checks.push({ ...checkEvidence, ...counts, status, exitCode: result.exitCode, environmentDigest,
        ...(check.minPassed === undefined ? {} : { minPassed: check.minPassed }),
        ...(check.maxSkipped === undefined ? {} : { maxSkipped: check.maxSkipped }),
        ...(runtimeBlock && status === 'blocked' ? { blockReason: runtimeBlock.reason } : {}),
        ...(countMismatch && status === 'failed' ? { failureReason: 'test-count-mismatch' } : {}),
        ...(status === 'passed' ? {} : { diagnostic: missingCounts && !runtimeBlock && status === 'blocked' && result.exitCode === 0
          ? 'the test runner did not report the required counts' : !unchanged ? 'test inputs changed during execution'
            : !environmentDigest ? 'the test executable identity could not be resolved'
              : diagnostic(runtimeBlock?.diagnostic ?? countDiagnostic ?? result.output.slice(-450), 450) || status }) });
    } catch (error) {
      checks.push({ ...checkEvidence, status: deadline.aborted ? 'timed-out' : 'blocked',
        ...(blockReason ? { blockReason } : {}), diagnostic: diagnostic(error?.message ?? error, 350) });
    } finally {
      context.onCheck?.({ index: checks.length - 1, status: checks.at(-1)?.status });
    }
  }
  return checks;
}
