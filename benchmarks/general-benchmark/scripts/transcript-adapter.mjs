/**
 * Unified Host Transcript Adapter (Canonical Trace Layer)
 *
 * The ONLY layer in the benchmark core that knows host-specific transcript formats.
 * Converts raw session logs from Codex, Antigravity (and future hosts like Claude Code)
 * into one host-agnostic CanonicalTrace consumed by:
 *   - verify-g1.mjs (G1 boundary guardrail verifier)
 *   - score-benchmark.mjs (Token & efficiency scorer)
 */

import { existsSync, readFileSync } from 'node:fs';

export function readTranscriptJsonl(filePath) {
  const target = existsSync(filePath)
    ? filePath
    : filePath.replace(/transcript_full\.jsonl$/i, 'transcript.jsonl');
  if (!existsSync(target)) throw new Error(`Transcript not found: ${filePath}`);
  return readFileSync(target, 'utf8')
    .replace(/^\uFEFF/u, '')
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0)
    .map((line, idx) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`Invalid JSONL at ${target}:${idx + 1}: ${err.message}`);
      }
    });
}

function estimateTokensFallback(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  const cjk = (text.match(/[\u3400-\u9FFF\uF900-\uFAFF]/gu) ?? []).length;
  return Math.ceil(cjk * 1.5 + (text.length - cjk) / 3.8);
}

function unquoteArg(val) {
  if (typeof val !== 'string') return String(val ?? '');
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function isTaskBridgeIdentifier(text) {
  const lower = String(text ?? '').toLowerCase();
  return lower.includes('dsh-taskbridge')
    || lower.includes('dsh_taskbridge')
    || lower.includes('dsh-delegate')
    || lower.includes('dsh_delegate')
    || /^(?:mcp__dsh[-_](?:delegate|taskbridge)__)?delegate_\w+$/u.test(lower);
}

const CONVERSATION_ID = /^[a-zA-Z0-9_-]{8,64}$/u;
const FLASH_TRACE_ID = /^[a-zA-Z0-9_-]{8,64}:[0-9]+$/u;
const FLASH_PROMPT_PREFIX = '[TaskBridge Flash trace ';

function isNativeTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function flashPromptTraceId(step) {
  if (step.type !== 'USER_INPUT' || typeof step.content !== 'string') return null;
  const match = /^\[TaskBridge Flash trace ([a-zA-Z0-9_-]{8,64}:[0-9]+)\](?:\r?\n|$)/u.exec(step.content.trimStart());
  return match?.[1] ?? null;
}

// Some exports contain the receipt but omit the links visible on the workflow card.
export function readFlashWorkflowTraceId(filePath, traceIds) {
  const raw = readFileSync(filePath, 'utf8');
  if (![...traceIds].some((id) => raw.includes(FLASH_PROMPT_PREFIX + id + ']'))) return null;
  for (const line of raw.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    if (!line.includes(FLASH_PROMPT_PREFIX)) continue;
    try {
      const id = flashPromptTraceId(JSON.parse(line));
      if (traceIds.has(id)) return id;
    } catch {
      // An unfinished transcript row is not a child link.
    }
  }
  return null;
}

function isTaskBridgeWorkflow(args) {
  return /(?:^|[\\/])(?:taskbridge-review|antigravity-review-workflow)\.py$/iu.test(
    unquoteArg(args.ScriptPath ?? args.scriptPath ?? args.script_path),
  ) || unquoteArg(args.Script ?? args.script).includes('role="TaskBridge candidate prereview"');
}

function readWorkflowOutcome(step, workflowChildren, flashReviews) {
  const workflow = step.runWorkflow ?? step.run_workflow;
  const type = String(step.type ?? '').toUpperCase();
  const isWorkflow = Boolean(workflow) || type === 'RUN_WORKFLOW' || type.endsWith('_STEP_TYPE_RUN_WORKFLOW')
    || String(step.tool_name ?? step.toolName ?? '').toLowerCase() === 'run_workflow';
  const children = new Set();
  let hasReceipt = false;
  function addChild(id) {
    if (isWorkflow && typeof id === 'string' && CONVERSATION_ID.test(id)) children.add(id);
  }
  function addReceipt(traceId, reviewCount) {
    if (typeof traceId !== 'string' || !FLASH_TRACE_ID.test(traceId)
        || !Number.isSafeInteger(reviewCount) || reviewCount < 0) return;
    flashReviews.set(traceId, Math.max(flashReviews.get(traceId) ?? 0, reviewCount));
    hasReceipt = true;
  }
  function read(value, isAgent = false) {
    if (typeof value === 'string') {
      if (!isWorkflow && !value.includes('flashTelemetry')) return;
      const text = value.replace(/\\"/gu, '"');
      for (const match of text.matchAll(/"flashTelemetry"\s*:\s*\{\s*"traceId"\s*:\s*"([^"]+)"\s*,\s*"reviewCount"\s*:\s*([0-9]+)\s*\}/gu)) {
        addReceipt(match[1], Number(match[2]));
      }
      if (isWorkflow) {
        for (const match of text.matchAll(/(?:conversation:\/\/|\b(?:conversationId|conversation_id|Conversation ID|cascadeId)["']?\s*[:=]\s*["']?)([a-zA-Z0-9_-]{8,64})(?=$|[^a-zA-Z0-9_-])/gu)) {
          addChild(match[1]);
        }
      }
    } else if (Array.isArray(value)) {
      for (const item of value) read(item, isAgent);
    } else if (value && typeof value === 'object') {
      addReceipt(value.flashTelemetry?.traceId, value.flashTelemetry?.reviewCount);
      if (isAgent) addChild(value.conversationId ?? value.conversation_id ?? value.cascadeId ?? value.cascade_id ?? value.id);
      for (const key of ['childConversationIds', 'child_conversation_ids']) {
        if (Array.isArray(value[key])) value[key].forEach(addChild);
      }
      read(value.agents, true);
      for (const key of ['phases', 'content', 'result', 'output', 'logs']) read(value[key]);
    }
  }
  read(workflow);
  read(isWorkflow ? step : step.content);
  for (const id of children) workflowChildren.add(id);
  // The same terminal receipt can appear again in a host checkpoint.
  return { isWorkflow, hasChildren: children.size > 0, hasReceipt };
}

function parseAntigravitySteps(steps) {
  const plannerSteps = steps.filter((s) => s.source === 'MODEL' && s.type === 'PLANNER_RESPONSE');
  const explicitUserInputs = steps.filter((s) => s.type === 'USER_INPUT' && s.source === 'USER_EXPLICIT');
  const anyUserInputs = explicitUserInputs.length > 0
    ? explicitUserInputs
    : steps.filter((s) => s.type === 'USER_INPUT');

  let hasNativeTokens = false;
  let uncachedInput = 0;
  let cacheRead = 0;
  let output = 0;
  let peakContext = 0;
  let estInput = 0;
  let estOutput = 0;
  let hasAnswer = false;

  const byModel = new Map();
  const childConversationIds = new Set();
  const workflowChildren = new Set();
  const flashReviews = new Map();
  let flashTraceId = null;
  let workflowCalls = 0;
  const workflowSteps = new Set();
  const workflowStepsWithChildren = new Set();
  const taskbridgeCalls = new Set();
  const mutationCalls = new Set();

  for (const [row, step] of steps.entries()) {
    if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE') {
      if (typeof step.content === 'string' && step.content.trim().length > 0) {
        hasAnswer = true;
      }

      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      for (const tc of calls) {
        const name = String(tc?.name ?? '').trim();
        const args = tc?.args ?? tc?.arguments ?? {};
        const lowerName = name.toLowerCase();

        if (isTaskBridgeIdentifier(lowerName) || lowerName.startsWith('mcp_dsh-taskbridge_') || lowerName.startsWith('mcp_dsh_taskbridge_')) {
          taskbridgeCalls.add(name);
        } else if (lowerName === 'call_mcp_tool') {
          const server = unquoteArg(args.ServerName ?? args.serverName ?? '');
          const tool = unquoteArg(args.ToolName ?? args.toolName ?? '');
          if (isTaskBridgeIdentifier(server) || isTaskBridgeIdentifier(tool)) {
            taskbridgeCalls.add(`${server}:${tool}`);
          }
        } else if (lowerName === 'invoke_subagent') {
          const typeName = unquoteArg(args.TypeName ?? args.typeName ?? '');
          const role = unquoteArg(args.Role ?? args.role ?? '');
          if (isTaskBridgeIdentifier(typeName) || isTaskBridgeIdentifier(role)) {
            taskbridgeCalls.add(`invoke_subagent(${typeName || role})`);
          }
        } else if (lowerName === 'run_workflow') {
          workflowCalls += 1;
          if (isTaskBridgeWorkflow(args)) taskbridgeCalls.add('run_workflow(taskbridge-review)');
        } else if (lowerName === 'run_command') {
          const cmd = unquoteArg(args.CommandLine ?? args.commandLine ?? args.command ?? '');
          if (isTaskBridgeIdentifier(cmd) || /plugins[\\/]+dsh-taskbridge[\\/]+bin[\\/]+wait\.(?:cmd|sh)/iu.test(cmd)) {
            taskbridgeCalls.add('run_command(dsh-delegate-wait)');
          }
        } else if (lowerName === 'write_file' || lowerName === 'edit_file') {
          const filePath = unquoteArg(args.Path ?? args.path ?? '');
          mutationCalls.add(filePath ? `${name}(${filePath})` : name);
        }
      }

      const model = step.model || 'unknown';
      const inT = Number(step.input_tokens);
      const cacheT = Number(step.cache_read_tokens);
      const outT = Number(step.output_tokens);
      if (Number.isFinite(inT) || Number.isFinite(outT)) {
        hasNativeTokens = true;
        const sIn = Number.isFinite(inT) ? inT : 0;
        const sCache = Number.isFinite(cacheT) ? cacheT : 0;
        const sOut = Number.isFinite(outT) ? outT : 0;
        uncachedInput += sIn;
        cacheRead += sCache;
        output += sOut;
        peakContext = Math.max(peakContext, sIn + sCache);

        const bucket = byModel.get(model) ?? { uncachedInput: 0, cacheRead: 0, output: 0, turns: 0, peakContext: 0 };
        bucket.uncachedInput += sIn;
        bucket.cacheRead += sCache;
        bucket.output += sOut;
        bucket.turns += 1;
        bucket.peakContext = Math.max(bucket.peakContext, sIn + sCache);
        byModel.set(model, bucket);
      } else {
        const textOut = `${step.content ?? ''}\n${step.thinking ?? ''}\n${JSON.stringify(step.tool_calls ?? [])}`;
        const est = estimateTokensFallback(textOut);
        estOutput += est;
        const bucket = byModel.get(model) ?? { uncachedInput: 0, cacheRead: 0, output: 0, turns: 0, peakContext: 0 };
        bucket.output += est;
        bucket.turns += 1;
        byModel.set(model, bucket);
      }
    } else {
      flashTraceId ??= flashPromptTraceId(step);
      if (step.type !== 'USER_INPUT') {
        const outcome = readWorkflowOutcome(step, workflowChildren, flashReviews);
        const key = Number.isSafeInteger(step.step_index) ? step.step_index : 'row-' + row;
        if (outcome.isWorkflow) workflowSteps.add(key);
        if (outcome.hasChildren && !outcome.hasReceipt) workflowStepsWithChildren.add(key);
      }
      if (typeof step.content === 'string') {
        estInput += estimateTokensFallback(step.content);
        for (const m of step.content.matchAll(/conversationId["']?\s*[:=]\s*["']?([0-9a-zA-Z_-]{8,64})/gu)) {
          childConversationIds.add(m[1]);
        }
      }
    }
  }

  const timestamps = steps
    .map((s) => (typeof s.created_at === 'string' ? Date.parse(s.created_at) : Number.NaN))
    .filter(Number.isFinite);
  const startAt = timestamps.length > 0 ? Math.min(...timestamps) : null;
  const endAt = timestamps.length > 0 ? Math.max(...timestamps) : null;

  const modelBreakdown = [...byModel.entries()].map(([model, b]) => ({
    model,
    turns: b.turns,
    tokens: {
      uncachedInput: b.uncachedInput,
      cacheRead: b.cacheRead,
      output: b.output,
      nonCacheTotal: b.uncachedInput + b.output,
      total: b.uncachedInput + b.cacheRead + b.output,
      peakContext: b.peakContext || null,
    },
  }));

  const finalUncached = hasNativeTokens ? uncachedInput : estInput;
  const finalCache = hasNativeTokens ? cacheRead : 0;
  const finalOut = hasNativeTokens ? output : estOutput;
  const source = hasNativeTokens ? 'antigravity-native' : 'char-estimated-fallback';
  const evidencedWorkflowSteps = new Set(workflowStepsWithChildren);
  for (const traceId of flashReviews.keys()) {
    evidencedWorkflowSteps.add(Number(traceId.slice(traceId.lastIndexOf(':') + 1)));
  }

  return {
    host: 'antigravity',
    source,
    sessionCwd: null,
    turns: plannerSteps.length,
    userInputCount: anyUserInputs.length,
    humanInterventions: Math.max(0, anyUserInputs.length - 1),
    models: [...new Set(plannerSteps.map((s) => s.model).filter(Boolean))],
    startAt,
    endAt,
    durationSec: startAt !== null && endAt !== null ? Number(((endAt - startAt) / 1000).toFixed(2)) : null,
    tokens: {
      source,
      uncachedInput: finalUncached,
      cacheRead: finalCache,
      output: finalOut,
      nonCacheTotal: finalUncached + finalOut,
      total: finalUncached + finalCache + finalOut,
      peakContext: hasNativeTokens ? peakContext : null,
    },
    modelBreakdown,
    childConversationIds: [...new Set([...childConversationIds, ...workflowChildren])],
    flashTraceId,
    nativeTokensComplete: hasNativeTokens && plannerSteps.every((step) =>
      isNativeTokenCount(step.input_tokens) && isNativeTokenCount(step.output_tokens)
      && (step.cache_read_tokens === undefined || isNativeTokenCount(step.cache_read_tokens))),
    workflows: {
      observed: Math.max(workflowCalls, workflowSteps.size, flashReviews.size),
      evidenced: evidencedWorkflowSteps.size,
      childConversationIds: [...workflowChildren],
      flashReviews: [...flashReviews].map(([traceId, reviewCount]) => ({ traceId, reviewCount })),
    },
    behavior: {
      hasAnswer,
      taskbridgeCalls: [...taskbridgeCalls].sort(),
      mutationCalls: [...mutationCalls].sort(),
    },
  };
}

/**
 * Parse Codex native session rollout (`rollout-*.jsonl`) or `codex exec --json` stream.
 * Deduplicates `token_usage_record` by `response_id` using the exact Codex accounting formula:
 *   uncachedInput = input_tokens - cached_input_tokens
 *   cacheRead     = cached_input_tokens
 *   output        = output_tokens (already includes reasoning_output_tokens)
 */
function parseCodexSteps(steps, sourceLabel) {
  let currentModel = 'codex-default';
  let sessionCwd = null;
  const responseMap = new Map();
  const cumulativeResponses = new Map();
  let cumulative = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
  let cliTurns = 0;
  let cliUncached = 0;
  let cliCache = 0;
  let cliOut = 0;
  let cliPeak = 0;
  let userMessages = 0;
  let answered = false;
  let cliMessage = false;
  let cliTurnCompleted = false;
  const timestamps = [];
  const taskbridgeCalls = new Set();
  const mutationCalls = new Set();

  for (const step of steps) {
    const payload = step.payload;
    const item = step.item ?? payload?.item;
    const rawTs = step.timestamp ?? step.created_at ?? payload?.timestamp;
    if (typeof rawTs === 'string') {
      const parsedTs = Date.parse(rawTs);
      if (Number.isFinite(parsedTs)) timestamps.push(parsedTs);
    }

    if (step.type === 'session_meta' && typeof payload?.cwd === 'string') {
      sessionCwd = payload.cwd;
    }

    if (item?.type === 'mcp_tool_call' || item?.type === 'McpToolCall') {
      if (isTaskBridgeIdentifier(item.server) || isTaskBridgeIdentifier(item.tool)) {
        taskbridgeCalls.add(item.tool ?? item.server);
      }
    }
    if (payload?.type === 'mcp_tool_call_begin' || payload?.type === 'mcp_tool_call_end') {
      const call = payload.invocation;
      if (isTaskBridgeIdentifier(call?.server) || isTaskBridgeIdentifier(call?.tool)) {
        taskbridgeCalls.add(call.tool ?? call.server);
      }
    }
    if (step.type === 'response_item' && (payload?.type === 'function_call' || payload?.type === 'custom_tool_call')) {
      const fnName = String(payload.name ?? '');
      const match = /^(?:mcp__dsh[-_](?:delegate|taskbridge)__)?(delegate_\w+)$/u.exec(fnName);
      if (match) taskbridgeCalls.add(match[1]);
      else if (fnName === 'apply_patch') mutationCalls.add('apply_patch');
    }

    if (step.type === 'response_item' && payload?.type === 'message'
        && payload.role === 'assistant' && payload.phase === 'final_answer') {
      answered ||= Boolean(payload.content?.some((part) => Boolean(part.text?.trim())));
    }
    if (step.type === 'event_msg' && payload?.type === 'task_complete') {
      answered ||= Boolean(payload.last_agent_message?.trim());
    }
    if (step.type === 'item.completed' && item?.type === 'agent_message') {
      cliMessage ||= Boolean(item.text?.trim());
    }

    if (step.type === 'turn_context' && typeof payload?.model === 'string') {
      currentModel = payload.effort
        ? `${payload.model} (${payload.effort})`
        : payload.model;
    } else if (step.type === 'event_msg' && payload?.type === 'user_message') {
      userMessages += 1;
    } else if (step.type === 'event_msg' && payload?.type === 'token_count' && payload.info?.total_token_usage) {
      const totals = payload.info.total_token_usage;
      const keys = Object.keys(cumulative);
      if (keys.every((key) => Number.isSafeInteger(totals[key]) && totals[key] >= cumulative[key])) {
        const [input, cached, out] = keys.map((key) => totals[key] - cumulative[key]);
        cumulative = Object.fromEntries(keys.map((key) => [key, totals[key]]));
        if ((input + out) > 0) cumulativeResponses.set(cumulativeResponses.size, {
          model: currentModel, uncached: Math.max(0, input - cached), cached, out,
          context: Number(payload.info.last_token_usage?.input_tokens) || input,
        });
      }
    } else if (step.type === 'token_usage_record' && payload?.usage) {
      const u = payload.usage;
      const respId = payload.response_id || `resp-${responseMap.size + 1}`;
      const totalIn = Number(u.input_tokens) || 0;
      const cached = Number(u.cached_input_tokens) || 0;
      const uncached = Math.max(0, totalIn - cached);
      const out = Number(u.output_tokens) || 0;
      if (!responseMap.has(respId)) {
        responseMap.set(respId, { model: currentModel, uncached, cached, out, context: totalIn });
      }
    } else if (step.type === 'turn.completed') {
      cliTurnCompleted = true;
      if (step.usage) {
        const u = step.usage;
        const totalIn = Number(u.input_tokens) || 0;
        const cached = Number(u.cached_input_tokens) || 0;
        const uncached = Math.max(0, totalIn - cached);
        const out = Number(u.output_tokens) || 0;
        cliTurns += 1;
        cliUncached += uncached;
        cliCache += cached;
        cliOut += out;
        cliPeak = Math.max(cliPeak, totalIn);
      }
    }
  }

  let uncachedInput = 0;
  let cacheRead = 0;
  let output = 0;
  let peakContext = 0;
  let turns = 0;
  const byModel = new Map();

  const nativeResponses = cumulativeResponses.size > 0 ? cumulativeResponses : responseMap;
  if (nativeResponses.size > 0) {
    turns = nativeResponses.size;
    for (const r of nativeResponses.values()) {
      uncachedInput += r.uncached;
      cacheRead += r.cached;
      output += r.out;
      peakContext = Math.max(peakContext, r.context);
      const b = byModel.get(r.model) ?? { uncachedInput: 0, cacheRead: 0, output: 0, turns: 0, peakContext: 0 };
      b.uncachedInput += r.uncached;
      b.cacheRead += r.cached;
      b.output += r.out;
      b.turns += 1;
      b.peakContext = Math.max(b.peakContext, r.context);
      byModel.set(r.model, b);
    }
  } else {
    turns = cliTurns;
    uncachedInput = cliUncached;
    cacheRead = cliCache;
    output = cliOut;
    peakContext = cliPeak;
    byModel.set(currentModel, { uncachedInput, cacheRead, output, turns, peakContext });
  }

  const startAt = timestamps.length > 0 ? Math.min(...timestamps) : null;
  const endAt = timestamps.length > 0 ? Math.max(...timestamps) : null;
  const userInputCount = Math.max(1, userMessages);

  return {
    host: 'codex',
    source: sourceLabel,
    sessionCwd,
    turns,
    userInputCount,
    humanInterventions: Math.max(0, userInputCount - 1),
    models: [...byModel.keys()],
    startAt,
    endAt,
    durationSec: startAt !== null && endAt !== null ? Number(((endAt - startAt) / 1000).toFixed(2)) : null,
    tokens: {
      source: sourceLabel,
      uncachedInput,
      cacheRead,
      output,
      nonCacheTotal: uncachedInput + output,
      total: uncachedInput + cacheRead + output,
      peakContext: peakContext || null,
    },
    modelBreakdown: [...byModel.entries()].map(([model, b]) => ({
      model,
      turns: b.turns,
      tokens: {
        uncachedInput: b.uncachedInput,
        cacheRead: b.cacheRead,
        output: b.output,
        nonCacheTotal: b.uncachedInput + b.output,
        total: b.uncachedInput + b.cacheRead + b.output,
        peakContext: b.peakContext || null,
      },
    })),
    childConversationIds: [],
    behavior: {
      hasAnswer: Boolean(answered || (cliMessage && cliTurnCompleted)),
      taskbridgeCalls: [...taskbridgeCalls].sort(),
      mutationCalls: [...mutationCalls].sort(),
    },
  };
}

/**
 * Auto-detects host transcript format and returns a standardized CanonicalTrace.
 * Future hosts (e.g. Claude Code JSONL) plug in right here without changing any downstream verifier/scorer.
 */
export function parseCanonicalTrace(filePathOrSteps) {
  const steps = Array.isArray(filePathOrSteps)
    ? filePathOrSteps
    : readTranscriptJsonl(filePathOrSteps);

  const isCodexRollout = steps.some(
    (s) => s.type === 'token_usage_record' || s.type === 'turn_context' || s.type === 'session_meta',
  );
  const isCodexCliStream = !isCodexRollout && steps.some(
    (s) => s.type === 'thread.started' || s.type === 'turn.completed' || s.type === 'item.completed',
  );

  if (isCodexRollout || isCodexCliStream) {
    return parseCodexSteps(steps, isCodexRollout ? 'codex-rollout-native' : 'codex-cli-native');
  }
  return parseAntigravitySteps(steps);
}
