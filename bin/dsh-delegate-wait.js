#!/usr/bin/env node
// Independent read-only blocking wait CLI for the local delegation plane.
//
// Why this exists
// ---------------
// Some MCP hosts (such as Antigravity) enforce a short per-tool-call timeout (~180 s)
// on MCP requests, forcing an auxiliary subagent to wake up dozens of times with
// `wait-limit` during a long DSH run. Those same hosts, however, support asynchronous
// background shell commands with zero-token passive wakeup when the process exits.
//
// This binary bridges that gap cleanly and strictly read-only:
//   * it reuses the exact same loopback endpoint discovery (`runtime-endpoint.json`)
//     and execution client (`bin/dsh-delegate-mcp.js`) and wait state machine
//     (`src/mcp/wait.js::waitForTask`) as `delegate_wait`;
//   * it ONLY ever calls the read-only `observe` route (`POST /dsh-delegate/x/tasks/observe`)
//     — no submit, no permission write, no cancel, no review, no settings mutation;
//   * it never accepts an arbitrary endpoint URL or discovery file path via CLI flags,
//     preventing SSRF or arbitrary file reads;
//   * stdout carries exactly one compact, bounded JSON document when an actionable
//     event (`ready`, `permission`, `question`, `attention`, `failed`, `cancelled`,
//     terminal `interrupted`) or the finite deadline (`wait-limit`, default 3600 s)
//     is reached; diagnostics go to stderr; SIGINT/SIGTERM abort cleanly without
//     affecting the running DSH task.
//
// Importing this module for tests must not execute `main()`.

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createExecutionClient, readConfig } from './dsh-delegate-mcp.js';
import {
  DEFAULT_WAIT_SECONDS,
  MAX_WAIT_SECONDS,
  MIN_WAIT_SECONDS,
  OBSERVE_WAIT_MS,
  boundedJson,
} from '../src/mcp/server.js';
import { waitForRun, waitForTask } from '../src/mcp/wait.js';

const SCRIPT_PATH = fileURLToPath(import.meta.url);

/** Exit codes: distinguish normal wait answer, plane refusal/cancel, and bad usage. */
export const EXIT = Object.freeze({
  ok: 0,
  refused: 1,
  usage: 2,
});

/** Default finite ceiling for one CLI wait invocation, in seconds (1 hour). */
export const DEFAULT_CLI_WAIT_SECONDS = DEFAULT_WAIT_SECONDS;

/** Closed safe identifier shape for taskId / ackFailureEventId. */
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u;

/** Usage help text. */
export const USAGE = [
  'Usage: dsh-delegate-wait <taskId> [--wait-seconds <1..3600>] [--ack-failure-event-id <eventId>]',
  '       dsh-delegate-wait --task <taskId> [--wait-seconds <1..3600>] [--ack-failure-event-id <eventId>]',
  '       dsh-delegate-wait --run <runId> [--wait-seconds <1..3600>] [--ack-failure-event-id <eventId>]',
  '',
  'Read-only blocking wait for one DSH TaskBridge task.',
  'Exits when the task becomes actionable (ready/permission/question/attention/failed/cancelled/interrupted)',
  'or when the wait budget expires (reason: "wait-limit"). Prints one compact JSON object on stdout.',
].join('\n');

/**
 * Validate and parse CLI arguments (ignoring empty placeholder args from fixed-slot .cmd wrappers).
 * @param {string[]} argv - arguments after script path.
 * @returns {{ ok: true, taskId: string, waitSeconds: number, ackFailureEventId: string | null }
 *   | { ok: false, code: string, message: string }} parsed args.
 */
export function parseWaitArgs(argv) {
  const tokens = (Array.isArray(argv) ? argv : []).filter((item) => typeof item === 'string' && item !== '');
  let taskId = null;
  let run = false;
  let waitSeconds = DEFAULT_CLI_WAIT_SECONDS;
  let ackFailureEventId = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--task' || token === '-t' || token === '--run') {
      const next = tokens[i + 1];
      if (next === undefined) {
        return { ok: false, code: 'WAIT_ARGS_INVALID', message: `${token} requires a taskId value` };
      }
      if (taskId !== null) {
        return { ok: false, code: 'WAIT_ARGS_INVALID', message: 'taskId was supplied more than once' };
      }
      taskId = next;
      run = token === '--run';
      i += 1;
      continue;
    }
    if (token === '--wait-seconds' || token === '-w') {
      const next = tokens[i + 1];
      if (next === undefined) {
        return { ok: false, code: 'WAIT_ARGS_INVALID', message: `${token} requires an integer in ${MIN_WAIT_SECONDS}..${MAX_WAIT_SECONDS}` };
      }
      const parsed = Number(next);
      if (!/^\d+$/u.test(next) || !Number.isInteger(parsed) || parsed < MIN_WAIT_SECONDS || parsed > MAX_WAIT_SECONDS) {
        return {
          ok: false,
          code: 'WAIT_ARGS_INVALID',
          message: `--wait-seconds must be an integer between ${MIN_WAIT_SECONDS} and ${MAX_WAIT_SECONDS}`,
        };
      }
      waitSeconds = parsed;
      i += 1;
      continue;
    }
    if (token === '--ack-failure-event-id') {
      const next = tokens[i + 1];
      if (next === undefined) {
        return { ok: false, code: 'WAIT_ARGS_INVALID', message: '--ack-failure-event-id requires an event id' };
      }
      if (!SAFE_ID_RE.test(next)) {
        return { ok: false, code: 'WAIT_ARGS_INVALID', message: 'ackFailureEventId contains invalid characters' };
      }
      ackFailureEventId = next;
      i += 1;
      continue;
    }
    if (token.startsWith('-')) {
      return { ok: false, code: 'WAIT_ARGS_INVALID', message: `unknown option: ${token}` };
    }
    if (taskId !== null) {
      return { ok: false, code: 'WAIT_ARGS_INVALID', message: `unexpected extra argument: ${token}` };
    }
    taskId = token;
  }

  if (taskId === null || taskId.trim() === '') {
    return { ok: false, code: 'WAIT_TASK_ID_REQUIRED', message: 'a taskId is required' };
  }
  if (!SAFE_ID_RE.test(taskId)) {
    return { ok: false, code: 'WAIT_TASK_ID_INVALID', message: 'taskId contains invalid characters' };
  }
  return { ok: true, ...(run ? { runId: taskId } : { taskId }), waitSeconds, ackFailureEventId };
}

/**
 * Read endpoint configuration for the wait CLI.
 * Deliberately ignores `DSH_DELEGATE_DEFAULT_WAIT_SECONDS` (which is for 150 s MCP soft-limits)
 * so the background CLI always defaults to the full 1-hour ceiling unless `--wait-seconds` is passed.
 * @param {Record<string, string | undefined>} [env] - process environment.
 * @returns {{ baseUrl: string | null, discoveryFile: string, timeoutMs: number }} configuration.
 */
export function readWaitConfig(env = process.env) {
  const base = readConfig(env);
  return {
    ...(base.hostType ? { hostType: base.hostType } : {}),
    baseUrl: base.baseUrl,
    discoveryFile: base.discoveryFile,
    timeoutMs: base.timeoutMs,
  };
}

/**
 * Run one bounded read-only wait against the local DSH execution plane.
 * @param {string[]} argv - CLI arguments.
 * @param {object} [deps] - injectable dependencies for tests (`callExecution`, `config`, `env`, `signal`, `now`, `sleep`, `observeWaitMs`).
 * @returns {Promise<{ exitCode: number, output: Record<string, unknown> }>} exit code and bounded JSON payload.
 */
export async function runWaitCli(argv, deps = {}) {
  const parsed = parseWaitArgs(argv);
  if (parsed.ok !== true) {
    return {
      exitCode: EXIT.usage,
      output: { ok: false, error: { code: parsed.code, message: parsed.message } },
    };
  }

  let config;
  try {
    config = deps.config ?? readWaitConfig(deps.env ?? process.env);
  } catch (error) {
    const details = error?.details !== null && typeof error?.details === 'object' && !Array.isArray(error.details)
      && Object.keys(error.details).length > 0
      ? error.details
      : undefined;
    return {
      exitCode: EXIT.refused,
      output: {
        ok: false,
        error: {
          code: typeof error?.code === 'string' ? error.code : 'MCP_CONFIG_INVALID',
          message: String(error?.message ?? 'invalid wait CLI configuration'),
          ...(details === undefined ? {} : { details }),
        },
      },
    };
  }

  const rawClient = deps.callExecution ?? createExecutionClient(config);
  // Enforce strictly read-only `observe` route at the CLI boundary.
  const observeOnlyClient = async (route, payload, context) => {
    if (route !== 'observe' && route !== 'observeRun') {
      throw Object.assign(new Error(`dsh-delegate-wait refused non-observe route: ${route}`), {
        code: 'WAIT_ROUTE_FORBIDDEN',
      });
    }
    return await rawClient(route, payload, context);
  };

  try {
    const waiter = parsed.runId ? waitForRun : waitForTask;
    const answer = await waiter({
      progressAware: true,
      callExecution: observeOnlyClient,
      taskId: parsed.taskId,
      runId: parsed.runId,
      waitMs: parsed.waitSeconds * 1_000,
      observeWaitMs: deps.observeWaitMs ?? OBSERVE_WAIT_MS,
      signal: deps.signal,
      now: deps.now,
      sleep: deps.sleep,
      ...(parsed.ackFailureEventId !== null ? { ackFailureEventId: parsed.ackFailureEventId } : {}),
    });
    if (answer?.error !== undefined) {
      const ackFact = answer.failureAck ?? answer.error?.failureAck;
      const errDetails = answer.error?.details !== null
        && typeof answer.error?.details === 'object'
        && !Array.isArray(answer.error?.details)
        ? answer.error.details
        : undefined;
      const mergedDetails = ackFact !== null && ackFact !== undefined
        ? { ...(errDetails ?? {}), failureAck: ackFact }
        : errDetails;
      return {
        exitCode: EXIT.refused,
        output: {
          ok: false,
          error: {
            code: typeof answer.error?.code === 'string' ? answer.error.code : 'MCP_CALL_FAILED',
            message: String(answer.error?.message ?? 'the delegated wait failed'),
            ...(mergedDetails !== undefined && Object.keys(mergedDetails).length > 0 ? { details: mergedDetails } : {}),
          },
        },
      };
    }
    const bounded = boundedJson({ ok: true, ...answer });
    return {
      exitCode: bounded.isError ? EXIT.refused : EXIT.ok,
      output: JSON.parse(bounded.text),
    };
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'MCP_CALL_FAILED';
    const message = String(error?.message ?? 'the delegated wait failed');
    const rawDetails = error?.details !== null && typeof error?.details === 'object' && !Array.isArray(error.details)
      ? error.details
      : undefined;
    const ack = error?.failureAck ?? rawDetails?.failureAck;
    const merged = ack !== undefined ? { ...(rawDetails ?? {}), failureAck: ack } : rawDetails;
    const details = merged !== undefined && Object.keys(merged).length > 0 ? merged : undefined;
    return {
      exitCode: EXIT.refused,
      output: {
        ok: false,
        error: {
          code,
          message,
          ...(details === undefined ? {} : { details }),
        },
      },
    };
  }
}

/**
 * CLI process entry point.
 * @param {string[]} [argv] - arguments after script path.
 * @param {{ stdout?: (text: string) => void, stderr?: (text: string) => void, env?: Record<string, string | undefined> }} [io] - I/O hooks.
 * @returns {Promise<number>} process exit code.
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? ((text) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text) => process.stderr.write(text));
  const cleanArgs = (Array.isArray(argv) ? argv : []).filter((item) => typeof item === 'string' && item !== '');

  if (cleanArgs.length === 1 && (cleanArgs[0] === '--help' || cleanArgs[0] === '-h')) {
    stdout(`${USAGE}\n`);
    return EXIT.ok;
  }

  const controller = new AbortController();
  const onSignal = () => {
    controller.abort();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const outcome = await runWaitCli(cleanArgs, {
      env: io.env ?? process.env,
      signal: controller.signal,
    });
    stdout(`${JSON.stringify(outcome.output)}\n`);
    if (outcome.exitCode !== EXIT.ok && outcome.output?.error?.code) {
      stderr(`dsh-delegate-wait: ${outcome.output.error.code}\n`);
    }
    return outcome.exitCode;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(SCRIPT_PATH)) {
  process.exitCode = await main();
}
