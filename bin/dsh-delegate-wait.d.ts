// Type declarations for the independent read-only blocking wait CLI (`bin/dsh-delegate-wait.js`).

import type { ExecutionCallContext, ExecutionAnswer, ExecutionRoute, McpConfig } from './dsh-delegate-mcp.js';

export declare const EXIT: Readonly<{ ok: 0, refused: 1, usage: 2 }>;
export declare const DEFAULT_CLI_WAIT_SECONDS: number;
export declare const USAGE: string;

export interface WaitCliConfig {
  baseUrl: string | null;
  discoveryFile: string;
  timeoutMs: number;
}

export declare function readWaitConfig(env?: Record<string, string | undefined>): WaitCliConfig;

export declare function parseWaitArgs(
  argv: string[],
): { ok: true, taskId: string, waitSeconds: number, ackFailureEventId: string | null }
  | { ok: true, runId: string, waitSeconds: number, ackFailureEventId: string | null }
  | { ok: false, code: string, message: string };

export interface WaitCliOutcome {
  exitCode: number;
  output: Record<string, unknown>;
}

export declare function runWaitCli(
  argv: string[],
  deps?: {
    callExecution?: (route: ExecutionRoute, payload: object, context?: ExecutionCallContext) => Promise<ExecutionAnswer>;
    config?: WaitCliConfig | McpConfig;
    env?: Record<string, string | undefined>;
    signal?: AbortSignal;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    observeWaitMs?: number;
  },
): Promise<WaitCliOutcome>;

export declare function main(
  argv?: string[],
  io?: {
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
    env?: Record<string, string | undefined>;
  },
): Promise<number>;
