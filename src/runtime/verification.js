import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { diagnostic, isSensitivePath } from '../config/redact.js';
import { isInside } from '../workspace/locks.js';
import { POLICY_ACTIONS, evaluatePermissionPolicy } from './permission-policy.js';

const CHECK_LIMIT = 5;
const OUTPUT_LIMIT = 64 * 1024;
const ENV_KEYS = /^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|TEMP|TMP|LANG|LC_ALL)$/iu;
const EXECUTABLES = new Set(['node', 'npm', 'python', 'python3', 'pytest', 'ruff', 'eslint', 'tsc']);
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
  return value.map((entry) => {
    const { argv, cwd = '.', minPassed, maxSkipped, timeoutSeconds = 120, inputs = [], unrelatedPaths = [] } = entry ?? {};
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some((key) => !['argv', 'cwd', 'minPassed', 'maxSkipped', 'timeoutSeconds', 'inputs', 'unrelatedPaths'].includes(key))
      || !Array.isArray(argv) || argv.length < 2 || argv.length > 24
      || !argv.every((arg) => typeof arg === 'string' && /^[\p{L}\p{N}_.:\/\\=@%+, -]+$/u.test(arg)
        && arg.trim() === arg && arg.length <= 200)
      || !EXECUTABLES.has(basename(argv[0]).replace(/\.(exe|cmd)$/iu, '').toLowerCase())
      || typeof cwd !== 'string' || !/^[\p{L}\p{N}_./-]{1,160}$/u.test(cwd) || cwd.startsWith('/')
      || !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300
      || [minPassed, maxSkipped].some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0 || n > 100_000))) {
      throw new Error('verification checks require bounded test/lint argv, a relative cwd and valid limits');
    }
    const extra = declaredPaths(inputs);
    const unrelated = declaredPaths(unrelatedPaths);
    if (extra.some((path) => unrelated.includes(path))) throw new Error('a declared input cannot be unrelated');
    return { argv: [...argv], cwd, timeoutSeconds,
      ...(minPassed === undefined ? {} : { minPassed }), ...(maxSkipped === undefined ? {} : { maxSkipped }),
      ...(extra.length ? { inputs: extra } : {}), ...(unrelated.length ? { unrelatedPaths: unrelated } : {}) };
  });
}

function summarize(output) {
  const plain = output.replace(/\x1b\[[0-9;]*m/gu, '');
  const node = [...plain.matchAll(/^\s*(?:#|ℹ) (tests|pass|fail|skipped) (\d+)[ \t]*\r?$/gmu)];
  if (node.length > 0) {
    const counts = Object.fromEntries(node.map(([, name, number]) => [name, Number(number)]));
    return { passed: counts.pass ?? null, skipped: counts.skipped ?? null, total: counts.tests ?? null,
      ...(counts.fail === undefined ? {} : { failed: counts.fail }), countSource: 'node-test' };
  }
  const pytest = plain.split(/\r?\n/u).reverse().map((line) => line.trim().replace(/^=+\s*|\s*=+$/gu, ''))
    .find((line) => /^(?:no tests ran|\d+ (?:passed|failed|skipped|xfailed|xpassed|deselected|errors?|warnings?)(?:, \d+ (?:passed|failed|skipped|xfailed|xpassed|deselected|errors?|warnings?))*) in \d+(?:\.\d+)?s(?: \(\d+:\d+:\d+\))?$/u.test(line));
  if (pytest) {
    const counts = Object.fromEntries([...pytest.matchAll(/(\d+) (passed|failed|skipped|xfailed|xpassed|errors?)/gu)]
      .map(([, number, name]) => [name, Number(number)]));
    return { passed: counts.passed ?? 0, skipped: counts.skipped ?? 0, failed: counts.failed ?? 0,
      total: Object.values(counts).reduce((total, count) => total + count, 0), countSource: 'pytest' };
  }
  return { passed: null, skipped: null, total: null, countSource: null };
}

async function checkArgv(argv) {
  if (process.platform !== 'win32' || argv[0] !== 'npm') return argv;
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

function findRuntimeBlock(result, wrapped, counts) {
  if (result.error || result.exitCode === null) return { reason: 'process-launch' };
  // A runner-generated trace is in-band. A reported test failure must remain a failure.
  if (result.exitCode === 0 || (counts.failed ?? 0) > 0) return null;
  const lower = result.stderr.toLowerCase();
  const lines = result.stderr.split(/\r?\n/u);
  const matches = (text, signatures) => signatures?.some((signature) => signature.trim() && text.includes(signature.toLowerCase()));
  for (const rule of wrapped.runnerFailureRules ?? []) {
    if (rule.allowedExitCodes && !rule.allowedExitCodes.includes(result.exitCode)) continue;
    const information = new Set((rule.informationalLines ?? []).map((line) => line.toLowerCase()));
    const matched = lines.find((line) => {
      const key = line.toLowerCase();
      return !information.has(key) && matches(key, rule.fatalSignatures);
    });
    if (matched) return { reason: 'sandbox-runner', diagnostic: matched };
  }
  if (matches(lower, wrapped.denialSignatures)) return { reason: 'sandbox-denied' };
  if (/(?:MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|No module named)/u.test(result.output)) return { reason: 'dependency' };
  return null;
}

export function canVerifyOnHost(plan, checks) {
  return Array.isArray(plan) && plan.length > 0 && checks?.length === plan.length
    && checks.some((check) => check.status === 'blocked')
    && checks.every((check) => check.inputsDigest && (check.status === 'passed'
      || (check.status === 'blocked' && HOST_ELIGIBLE_BLOCKS.has(check.blockReason))));
}

export async function executeVerificationPlan(plan, context) {
  return await executePlan(plan, context, false);
}

// Called only after the authenticated Desktop operator approves the registered candidate.
export async function executeHostVerificationPlan(plan, context) {
  return await executePlan(plan, context, true);
}

async function executePlan(plan, context, onHost) {
  const { sandbox, workspacePath, baselineConfig, sessionId, signal } = context;
  const acceptPartial = process.platform === 'win32' && context.isolation === 'worktree' && context.detachedWorktree === true;
  const checks = [];
  for (const check of plan) {
    const command = check.argv.join(' ');
    const base = { command, cwd: check.cwd, exitCode: null };
    if (signal?.aborted) break;
    const cwd = await realpath(resolve(workspacePath, check.cwd)).catch(() => null);
    if (!cwd || (cwd !== workspacePath && !isInside(workspacePath, cwd))) {
      checks.push({ ...base, status: 'blocked', diagnostic: 'check directory is unavailable or outside the workspace' });
      continue;
    }
    const policyCommand = check.argv.map((arg) => `'${arg.replaceAll('\\', '/')}'`).join(' ');
    const policy = evaluatePermissionPolicy({ toolName: 'bash', parsedArgs: { command: policyCommand, cwd },
      workspacePath, isolation: context.isolation, baselineSnapshot: baselineConfig });
    if (policy.action !== POLICY_ACTIONS.allow) {
      checks.push({ ...base, status: 'blocked', blockReason: 'policy',
        diagnostic: policy.code ?? 'check is outside the standing test policy' });
      continue;
    }
    const deadline = AbortSignal.timeout(check.timeoutSeconds * 1000);
    const callSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
    context.onCheck?.({ index: checks.length, timeoutSeconds: check.timeoutSeconds });
    let checkEvidence = base;
    let blockReason;
    try {
      const argv = await checkArgv(check.argv);
      const env = environmentForCheck();
      const executable = await identifyExecutable(argv, cwd, env);
      const environmentDigest = executable?.environmentDigest ?? null;
      const inputsDigest = await context.snapshotInputs?.(check);
      checkEvidence = { ...base, argv: check.argv,
        ...(inputsDigest ? { inputsDigest, inputs: check.inputs ?? [], unrelatedPaths: check.unrelatedPaths ?? [] } : {}) };
      let wrapped;
      if (onHost) {
        if (!executable) throw new Error('the test executable identity could not be resolved');
        wrapped = { argv: [executable.file, ...argv.slice(1)] };
      } else {
        if (typeof sandbox?.confine !== 'function') {
          blockReason = 'sandbox-unavailable';
          throw new Error('native sandbox is unavailable');
        }
        try {
          wrapped = await sandbox.confine(argv, { mode: 'workspace-write', workspaceRoot: workspacePath, sessionId }, callSignal);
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
      if (callSignal.aborted) throw callSignal.reason;
      const result = await execute(wrapped.argv, cwd, env, callSignal);
      const currentInputs = await context.snapshotInputs?.(check);
      const unchanged = inputsDigest === currentInputs;
      const counts = summarize(result.output);
      const missingCounts = (check.minPassed !== undefined && counts.passed === null)
        || (check.maxSkipped !== undefined && counts.skipped === null);
      const unmet = counts.total === 0 || (counts.passed !== null && check.minPassed !== undefined && counts.passed < check.minPassed)
        || (counts.skipped !== null && check.maxSkipped !== undefined && counts.skipped > check.maxSkipped);
      const runtimeBlock = findRuntimeBlock(result, wrapped, counts);
      const status = deadline.aborted ? 'timed-out' : runtimeBlock ? 'blocked'
        : result.exitCode !== 0 || unmet || (counts.failed ?? 0) > 0 ? 'failed'
          : missingCounts || !unchanged || !environmentDigest ? 'blocked' : 'passed';
      checks.push({ ...checkEvidence, ...counts, status, exitCode: result.exitCode, environmentDigest,
        ...(runtimeBlock && status === 'blocked' ? { blockReason: runtimeBlock.reason } : {}),
        ...(status === 'passed' ? {} : { diagnostic: missingCounts && !runtimeBlock && status === 'blocked' && result.exitCode === 0
          ? 'the test runner did not report the required counts' : !unchanged ? 'test inputs changed during execution'
            : !environmentDigest ? 'the test executable identity could not be resolved'
              : diagnostic(runtimeBlock?.diagnostic ?? result.output.slice(-450), 450) || status }) });
    } catch (error) {
      checks.push({ ...checkEvidence, status: deadline.aborted ? 'timed-out' : 'blocked',
        ...(blockReason ? { blockReason } : {}), diagnostic: diagnostic(error?.message ?? error, 350) });
    } finally {
      context.onCheck?.({ index: checks.length - 1, status: checks.at(-1)?.status });
    }
  }
  return checks;
}
