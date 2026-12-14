// Regression suite for P2-04 (output-token budget provenance) and P2-06
// (benchmark usage unknown coverage when native JSONL logs are unavailable).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_MAX_TOKENS,
  OUTPUT_BUDGET_SOURCES,
  RUN_OUTCOMES,
  runAgent,
} from '../src/runtime/agent-runner.js';
import {
  fakeAgents,
  fakeAgentPresets,
  fakeSessionController,
  fakeWorkspaceController,
} from './helpers/fakes.js';
import { redactDeep } from '../src/config/redact.js';
import { collectDshWorkerUsage } from '../benchmarks/general-benchmark/scripts/dsh-worker-usage.mjs';

function makeResolvedRunDeps({ onFollowup, persistedHeader = undefined }) {
  const workspaces = fakeWorkspaceController();
  const baseSc = fakeSessionController({ workspaces });
  let headerMutated = false;
  const sessionController = {
    create: baseSc.create,
    async resolveAgent(sessionId) {
      const res = await baseSc.resolveAgent(sessionId);
      const agent = res.agent;
      if (persistedHeader !== undefined) {
        const frozen = Object.freeze({
          ...persistedHeader,
          config: Object.freeze({ ...(persistedHeader.config ?? {}) }),
        });
        agent.session.requestHeader = () => frozen;
        const origAppend = agent.session.append.bind(agent.session);
        agent.session.append = (type, data) => {
          if (type === 'request/header') headerMutated = true;
          return origAppend(type, data);
        };
      }
      agent.followup = (msg) => {
        agent.followups.push(msg);
        const emit = (ev) => {
          for (const entry of agent.listeners) {
            if (entry.event === 'session/event') entry.listener({ id: agent.id }, ev);
          }
        };
        onFollowup(emit, agent);
      };
      return res;
    },
  };
  return {
    deps: {
      agents: fakeAgents(),
      agentPresets: fakeAgentPresets(),
      workspaces,
      sessionController,
      sessions: { async flush() {} },
    },
    wasHeaderMutated: () => headerMutated,
  };
}

test('P2-04 (T17): distinguishes requested vs effective budget across all 5 paths without inferring from usage or mutating headers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-p204-'));
  try {
    const cwd = join(dir, 'repo');
    await mkdir(cwd, { recursive: true });
    const selection = { providerId: 'relay', providerRoute: 'relay-native', model: 'm1' };

    // Path 1: Direct agents.create (own agent) confirms agent-options budget
    const ownResult = await runAgent(
      {
        agents: fakeAgents({ respond: { text: 'ok' } }),
        agentPresets: fakeAgentPresets(),
      },
      {
        prompt: 'direct agent run',
        cwd,
        allowUnplaced: true,
        selection,
      },
    );
    assert.equal(ownResult.outcome, RUN_OUTCOMES.completed);
    assert.equal(ownResult.maxTokens, DEFAULT_MAX_TOKENS);
    assert.equal(ownResult.outputBudget.requestedMaxTokens, DEFAULT_MAX_TOKENS);
    assert.equal(ownResult.outputBudget.effectiveMaxTokens, DEFAULT_MAX_TOKENS);
    assert.equal(ownResult.outputBudget.confirmed, true);
    assert.equal(ownResult.outputBudget.source, OUTPUT_BUDGET_SOURCES.agentOptions);
    assert.equal(ownResult.outputBudget.matchesRequested, true);

    // Path 2: Resolved Desktop session without request/header reports UNKNOWN (never fabricates 32768 or infers from usage!)
    const hUnknown = makeResolvedRunDeps({
      onFollowup(emit) {
        emit({
          type: 'assistant/message',
          data: {
            message: { id: 'm-1', content: [{ type: 'text', text: 'done' }] },
            usage: { inputTokens: 100, outputTokens: 4096, totalTokens: 4196 },
          },
        });
        emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    });
    const resUnknown = await runAgent(hUnknown.deps, { prompt: 'work', cwd, selection });
    assert.equal(resUnknown.maxTokens, DEFAULT_MAX_TOKENS, 'legacy maxTokens stays requested budget');
    assert.equal(resUnknown.outputBudget.requestedMaxTokens, DEFAULT_MAX_TOKENS);
    assert.equal(resUnknown.outputBudget.effectiveMaxTokens, null, 'must never fabricate 32768 or infer 4096 from usage');
    assert.equal(resUnknown.outputBudget.confirmed, false);
    assert.equal(resUnknown.outputBudget.source, OUTPUT_BUDGET_SOURCES.unknown);
    assert.equal(resUnknown.outputBudget.matchesRequested, null);

    // Path 3: Initial request/header with provider adapter default
    const hProviderDefault = makeResolvedRunDeps({
      onFollowup(emit) {
        emit({
          type: 'request/header',
          data: {
            reason: 'initial',
            header: {
              config: { provider: 'relay-native', model: 'm1', maxTokens: 8192 },
              adapterDefaults: { maxTokens: true },
            },
          },
        });
        emit({ type: 'assistant/message', data: { message: { id: 'm-2', content: [{ type: 'text', text: 'done' }] } } });
        emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    });
    const resProviderDefault = await runAgent(hProviderDefault.deps, { prompt: 'work', cwd, selection });
    assert.equal(resProviderDefault.outputBudget.effectiveMaxTokens, 8192);
    const redactedProviderDefault = redactDeep(resProviderDefault);
    assert.equal(redactedProviderDefault.maxTokens, DEFAULT_MAX_TOKENS);
    assert.equal(redactedProviderDefault.outputBudget.requestedMaxTokens, DEFAULT_MAX_TOKENS);
    assert.equal(redactedProviderDefault.outputBudget.effectiveMaxTokens, 8192);
    assert.equal(resProviderDefault.outputBudget.confirmed, true);
    assert.equal(resProviderDefault.outputBudget.source, OUTPUT_BUDGET_SOURCES.providerDefault);
    assert.equal(resProviderDefault.outputBudget.requestReason, 'initial');
    assert.equal(resProviderDefault.outputBudget.matchesRequested, false);

    // Path 4: Initial request/header followed by request-level override (`change`)
    const hOverride = makeResolvedRunDeps({
      onFollowup(emit) {
        emit({
          type: 'request/header',
          data: {
            reason: 'initial',
            header: { config: { provider: 'relay-native', model: 'm1', maxTokens: 16384 } },
          },
        });
        emit({
          type: 'request/header',
          data: {
            reason: 'change',
            header: { config: { provider: 'relay-native', model: 'm1', maxTokens: 12000 } },
          },
        });
        emit({ type: 'assistant/message', data: { message: { id: 'm-3', content: [{ type: 'text', text: 'done' }] } } });
        emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    });
    const resOverride = await runAgent(hOverride.deps, { prompt: 'work', cwd, selection, maxTokens: 16384 });
    assert.equal(resOverride.outputBudget.requestedMaxTokens, 16384);
    assert.equal(resOverride.outputBudget.explicitRequest, true);
    assert.equal(resOverride.outputBudget.effectiveMaxTokens, 12000);
    assert.equal(resOverride.outputBudget.source, OUTPUT_BUDGET_SOURCES.requestHeaderOverride);
    assert.equal(resOverride.outputBudget.requestReason, 'change');
    assert.equal(resOverride.outputBudget.matchesRequested, false);

    // Path 5: Resumed / continued session reads persisted requestHeader() without mutating it
    const hResume = makeResolvedRunDeps({
      persistedHeader: { config: { provider: 'relay-native', model: 'm1', maxTokens: 6144 } },
      onFollowup(emit) {
        emit({
          type: 'request/header',
          data: {
            reason: 'resume',
            header: { config: { provider: 'relay-native', model: 'm1', maxTokens: 6144 } },
          },
        });
        emit({ type: 'assistant/message', data: { message: { id: 'm-4', content: [{ type: 'text', text: 'done' }] } } });
        emit({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
      },
    });
    const resResume = await runAgent(hResume.deps, { prompt: 'continue work', cwd, selection });
    assert.equal(resResume.outputBudget.effectiveMaxTokens, 6144);
    assert.equal(resResume.outputBudget.confirmed, true);
    assert.equal(resResume.outputBudget.source, OUTPUT_BUDGET_SOURCES.requestHeaderResume);
    assert.equal(resResume.outputBudget.requestReason, 'resume');
    assert.equal(hResume.wasHeaderMutated(), false, 'must never mutate persisted session requestHeader');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P2-06: collectDshWorkerUsage marks SQLite-only / missing JSONL logs explicitly as unknown rather than 0 tokens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tb-p206-'));
  try {
    const emptySessionRoot = join(dir, 'sessions');
    await mkdir(emptySessionRoot, { recursive: true });
    const trace = {
      mode: 'plugin',
      source: join(dir, 'repo'),
      tasks: [{
        taskId: 'task-1',
        sourcePath: join(dir, 'repo'),
        executionWorkspacePath: join(dir, 'repo'),
        workerSessionId: 'session-11111111-2222-4333-8444-555555555555',
      }],
    };
    const out = collectDshWorkerUsage(trace, emptySessionRoot);
    assert.equal(out.coverage.complete, false);
    assert.equal(out.coverage.status, 'unknown');
    assert.equal(out.coverage.reason, 'native-jsonl-log-unavailable');
    assert.deepEqual(out.coverage.missingSessionIds, ['session-11111111-2222-4333-8444-555555555555']);
    assert.deepEqual(out.subagents, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
