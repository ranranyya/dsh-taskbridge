// Agent lifecycle tests: model handoff, preset mounting, waiting for idle,
// cancellation, timeout, late-handle cleanup, bounded output and redacted
// diagnostics.
//
// The assertions target the native call shape, because a plugin that reports the
// right model but passes a different one to `agents.create` is worse than one
// that fails.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MAX_TOKENS,
  MAX_TOKENS_BOUNDS,
  diagnostic,
  RUN_CODES,
  RUN_OUTCOMES,
  RunError,
  runAgent,
  userMessage,
} from '../src/runtime/agent-runner.js';
import { fakeAgentPresets, fakeAgents, fakeSessionController, fakeWorkspaceController } from './helpers/fakes.js';

const CWD = process.platform === 'win32' ? 'C:\\work\\project' : '/work/project';
const SELECTION = { providerRoute: 'relay', model: 'deepseek-chat', reasoningEffort: 'medium' };

/**
 * Dependency set every run needs: the agent registry, the preset registry its
 * setup mounts, and the two native controllers that place the run in a DSH
 * Workspace. A run WITHOUT placement is a separate, explicit mode; the default
 * every worker run takes is grouped, so the fakes are grouped by default too.
 * A test that omits `agentPresets` is asserting the refusal.
 *
 * The two controller names are the ones the production wiring uses, and they are
 * deliberately distinct: `workspaces` is `ctx.workspaceController` and
 * `sessionController` is `ctx.sessionController`. `sessions` is the native
 * persistence service the runner flushes through, which is why `placement.sessions`
 * is wired to `sessionController` and NOT to `sessions` — a deps object that put a
 * session planner under `sessions` would be a wiring bug this helper cannot mask.
 * @param {object} agents - fake agent registry.
 * @param {object} [presets] - fake preset registry.
 * @param {object} [placement] - `workspaces`, `sessionController`, `sessionStore`, `sessions` (flush).
 * @returns {object} dependency object.
 */
function depsFor(agents, presets = fakeAgentPresets(), placement = {}) {
  const workspaces = placement.workspaces ?? fakeWorkspaceController();
  // A placed run drives the Agent the controller RESOLVED for its Session (in
  // both conversation modes), not one this run created, so the controller is
  // given the same scripted turn the test handed to the agent registry: the
  // assertions below then read the reply from the conversation the run actually
  // drove, which is the point of placing it.
  const sessionController = placement.sessionController
    ?? fakeSessionController({ workspaces, ...(agents.respondPlan === undefined ? {} : { respond: agents.respondPlan }) });
  return {
    agents,
    agentPresets: presets,
    workspaces,
    // `ctx.sessionController`: the only service that can create or resolve a
    // Session. Not `ctx.sessions`, which cannot.
    sessionController,
    ...(placement.sessionStore === undefined ? {} : { sessionStore: placement.sessionStore }),
    ...(placement.sessions === undefined ? {} : { sessions: placement.sessions }),
    // Test-only handle on the controller, so an assertion can read the Agent the
    // run drove without the test holding a second reference to the same fake.
    // Never read by production code.
    testControllers: { workspaces, sessionController },
  };
}

/**
 * The Agent a placed run actually drove, found in the session controller that
 * resolved it.
 *
 * A placed run never calls `agents.create`, so `agents.created` is empty by
 * design; the conversation it drove is the one the controller resolved for its
 * Session. Reading it from there is what lets a lifecycle assertion follow the
 * run instead of the old creation path.
 * @param {object} result - a run result with `conversation`.
 * @param {object} deps - the dependency object the run was given.
 * @returns {object} the resolved agent.
 */
function drivenAgentOf(result, deps) {
  const controller = deps?.testControllers?.sessionController;
  const sessionId = result?.conversation?.sessionId ?? result?.sessionId;
  assert.ok(controller !== undefined, 'a placed run needs its session controller to read the driven agent');
  const agent = controller.agents.get(sessionId);
  assert.ok(agent !== undefined, `no agent was resolved for session ${sessionId}`);
  return agent;
}

test('a run passes the exact provider, model and effort to the harness', async () => {
  const agents = fakeAgents({
    respond: { text: 'done: changed 2 files', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
  });

  const deps = depsFor(agents);
  const result = await runAgent(deps, {
    prompt: 'do the thing',
    cwd: CWD,
    selection: SELECTION,
    timeoutMs: 5000,
  });

  // A placed run drives the Agent the session controller resolved for its
  // Session, so the selection is asserted where it was actually installed: on
  // that Agent's own context, reported back as the run's `selection` fact.
  assert.equal(result.selection.provider, 'relay');
  assert.equal(result.selection.model, 'deepseek-chat');
  assert.equal(result.selection.reasoningEffort, 'medium');
  assert.equal(result.selection.applied, true, 'the selection must reach the agent, not just be reported');
  // A usable output budget, not 1: a reasoning model must not be starved.
  assert.ok(result.maxTokens >= 1024, `unexpected maxTokens ${result.maxTokens}`);

  assert.equal(result.outcome, RUN_OUTCOMES.completed);
  assert.equal(result.text, 'done: changed 2 files');
  assert.equal(result.usage.totalTokens, 15);
  const driven = drivenAgentOf(result, deps);
  assert.equal(driven.followups.length, 1, 'exactly one prompt delivery');
  assert.equal(agents.created.length, 0, 'a placed run must not create a second agent beside its Session');
});

// --- Request output budget ---------------------------------------------------
//
// The model request the worker makes carries an explicit output allowance. "Not
// 1" was never the bar: an installed worker stopped mid-answer because the
// allowance it was given was a fraction of what its model serves.

test('a native worker request gets at least 32768 output tokens by default', async () => {
  const agents = fakeAgents({ respond: { text: 'ok' } });

  const result = await runAgent(depsFor(agents), { prompt: 'go', cwd: CWD, selection: SELECTION, timeoutMs: 5000 });

  assert.equal(result.maxTokens, DEFAULT_MAX_TOKENS);
  assert.equal(DEFAULT_MAX_TOKENS, 32768);
  assert.ok(result.maxTokens >= 32768, `a default worker budget must be at least 32768, got ${result.maxTokens}`);
});

test('an explicit, valid caller budget is preserved unchanged', async () => {
  const agents = fakeAgents({ respond: { text: 'ok' } });

  for (const requested of [MAX_TOKENS_BOUNDS.min, 4096, MAX_TOKENS_BOUNDS.max]) {
    const result = await runAgent(depsFor(agents), {
      prompt: 'go',
      cwd: CWD,
      selection: SELECTION,
      timeoutMs: 5000,
      maxTokens: requested,
    });
    assert.equal(result.maxTokens, requested, `budget ${requested} must travel unchanged`);
  }
});

test('an invalid budget is refused before an agent exists, never clamped or dropped', async () => {
  const agents = fakeAgents({ respond: { text: 'ok' } });

  for (const requested of [
    0,
    -1,
    1,
    MAX_TOKENS_BOUNDS.min - 1,
    MAX_TOKENS_BOUNDS.max + 1,
    1.5,
    Number.NaN,
    '8192',
    true,
  ]) {
    await assert.rejects(
      () => runAgent(depsFor(agents), {
        prompt: 'go',
        cwd: CWD,
        selection: SELECTION,
        timeoutMs: 5000,
        maxTokens: requested,
      }),
      (error) => error instanceof RunError && error.code === RUN_CODES.maxTokensUnusable,
      `budget ${String(requested)} must be refused`,
    );
  }
  assert.equal(agents.created.length, 0, 'no request may be made with an unusable budget');
});

test('a placed run mounts no second composition onto its resolved agent', async () => {
  // The property that keeps a worker run's tool surface intact: the Agent it
  // drives already joined a composition when the Session was created, and
  // mounting another one here would stack two presets on one agent.
  const presets = fakeAgentPresets();
  const agents = fakeAgents({ respond: { text: 'ok' } });

  const result = await runAgent(depsFor(agents, presets), {
    prompt: 'go',
    cwd: CWD,
    selection: SELECTION,
    timeoutMs: 5000,
  });

  assert.equal(result.outcome, RUN_OUTCOMES.completed);
  assert.equal(presets.mounts.length, 0, 'a resolved agent must not receive a second preset mount');
  assert.equal(agents.created.length, 0, 'and no agent may be created beside the Session');
});

test('the session controller supplies the agent even without a preset registry or factory', async () => {
  const deps = depsFor(fakeAgents({ respond: { text: 'done' } }));
  delete deps.agentPresets;
  delete deps.agents.create;
  const run = await runAgent(deps, { prompt: 'test', cwd: CWD, selection: SELECTION });
  assert.equal(run.outcome, 'completed');
  assert.equal(deps.sessionController.creates.length, 1);
  assert.deepEqual(deps.sessionController.resolves, [run.sessionId]);
});

test('direct session IDs cannot replace controller placement', async () => {
  const deps = depsFor(fakeAgents({ respond: { text: 'done' } }));
  const run = await runAgent(deps, { sessionId: 'foreign', prompt: 'test', cwd: CWD, selection: SELECTION });
  assert.notEqual(run.sessionId, 'foreign');
  assert.deepEqual(deps.sessionController.resolves, [run.sessionId]);
});

test('a placed run resolves its Session in the run\'s execution directory', async () => {
  // The placed counterpart of the assertion above: the cwd is not metadata on a
  // create call any more, it is the directory the Session was created in, which is
  // what makes the Workspace group and the `reuse` scope correct.
  const agents = fakeAgents({ respond: { text: 'ok' } });
  const deps = depsFor(agents);
  const result = await runAgent(deps, { prompt: 'go', cwd: CWD, selection: SELECTION, timeoutMs: 5000 });

  const workspace = deps.testControllers.workspaces.workspaces.get(result.conversation.workspaceId);
  assert.ok(workspace !== undefined, 'the run must be grouped into a real Workspace');
  assert.equal(workspace.path, CWD, 'the Workspace must be the execution directory');
  const session = deps.testControllers.sessionController.sessions.get(result.conversation.sessionId);
  assert.equal(session.cwd, CWD, 'the Session must run in that directory');
});

test('an omitted effort is sent as absent, never defaulted', async () => {
  const agents = fakeAgents({ respond: { text: 'ok' } });
  const result = await runAgent(depsFor(agents), {
    prompt: 'go',
    cwd: CWD,
    selection: { providerRoute: 'relay', model: 'deepseek-chat', reasoningEffort: null },
    timeoutMs: 5000,
  });
  assert.equal(result.selection.reasoningEffort, null, 'an omitted effort must stay absent');
});

test('a run cancelled before it starts creates no Workspace and no Session', async () => {
  // The orphan this guards against: a cancelled task that still claimed a
  // Workspace (and created a Session in it) leaves an empty group in DSH that no
  // run will ever use, and a conversation a later `reuse` run could resume into.
  const agents = fakeAgents({ respond: { text: 'should not run' } });
  const deps = depsFor(agents);
  const controller = new AbortController();
  controller.abort();

  const result = await runAgent(deps, {
    prompt: 'go',
    cwd: CWD,
    selection: SELECTION,
    timeoutMs: 60_000,
    signal: controller.signal,
  });

  assert.equal(result.outcome, RUN_OUTCOMES.cancelled);
  assert.equal(deps.testControllers.workspaces.creates.length, 0, 'no Workspace may be created for a cancelled run');
  assert.equal(deps.testControllers.sessionController.creates.length, 0, 'no Session may be created for it either');
  assert.equal(deps.testControllers.sessionController.resolves.length, 0, 'nor may an Agent be resolved');
  assert.equal(agents.created.length, 0);
  assert.equal(result.conversation, null, 'a run that was never placed reports no placement');
});

test('a placed run times out the same way, and the resolved agent is never disposed', async () => {
  // Two facts, and the second is the one `reuse` depends on: the timeout ends the
  // run, and the Agent it was driving belongs to the Session, so the run must not
  // end the conversation on its way out.
  const agents = fakeAgents({ respond: { text: 'ok' } });
  const workspaces = fakeWorkspaceController();
  // A resolved agent that absorbs its prompt and stays busy: only the runner's own
  // timer can end this run.
  const sessionController = fakeSessionController({ workspaces });
  const resolveOriginal = sessionController.resolveAgent.bind(sessionController);
  sessionController.resolveAgent = async (id) => {
    const found = await resolveOriginal(id);
    if (found.agent !== undefined) {
      found.agent.followup = (message) => { found.agent.followups.push(message); };
      found.agent.whenIdle = async () => { await new Promise(() => {}); };
    }
    return found;
  };
  const deps = depsFor(agents, fakeAgentPresets(), { workspaces, sessionController });

  const result = await runAgent(deps, {
    prompt: 'slow task',
    cwd: CWD,
    selection: SELECTION,
    timeoutMs: 60,
  });

  assert.equal(result.outcome, RUN_OUTCOMES.timedOut);
  const driven = deps.testControllers.sessionController.agents.get(result.conversation.sessionId);
  assert.ok(driven !== undefined, 'the conversation must still exist after the timeout');
  assert.equal(driven.cancels.length, 1, 'the timeout must cancel the live agent');
});

test('an empty run is a failure, not a silent success', async () => {
  const agents = fakeAgents({ respond: { reason: 'completed' } });
  const result = await runAgent(depsFor(agents), { prompt: 'go', cwd: CWD, selection: SELECTION, timeoutMs: 5000 });
  assert.equal(result.outcome, RUN_OUTCOMES.failed);
  assert.ok(result.error.length > 0);
});

test('a reasoning-only response counts as activity', async () => {
  const agents = fakeAgents({ respond: { reasoning: 'thinking hard' } });
  const result = await runAgent(depsFor(agents), { prompt: 'go', cwd: CWD, selection: SELECTION, timeoutMs: 5000 });
  assert.equal(result.outcome, RUN_OUTCOMES.completed);
  assert.equal(result.reasoningOnly, true);
  assert.equal(result.text, '');
});

test('a reasoning block in the final message is reasoning-only activity', async () => {
  // A model that answers with a reasoning block and no text block at all. This
  // is the connectivity case that must not be misreported as a timeout.
  const agents = fakeAgents({ respond: { reasoningBlock: 'deliberated, no answer' } });
  const result = await runAgent(depsFor(agents), {
    prompt: 'go',
    cwd: CWD,
    selection: SELECTION,
    timeoutMs: 5000,
  });
  assert.equal(result.outcome, RUN_OUTCOMES.completed);
  assert.equal(result.reasoningOnly, true);
  assert.equal(result.text, '');
});

test('an aborted turn is reported as cancelled, not failed', async () => {
  const agents = fakeAgents({ respond: { reason: 'aborted', text: 'partial' } });
  const result = await runAgent(depsFor(agents), { prompt: 'go', cwd: CWD, selection: SELECTION, timeoutMs: 5000 });
  assert.equal(result.outcome, RUN_OUTCOMES.cancelled);
});

test('an agent error is recorded and redacted', async () => {
  const agents = fakeAgents({
    respond: { error: new Error('401 unauthorized: key sk-abcdefghijklmnopqrstuvwx') },
  });
  const result = await runAgent(depsFor(agents), { prompt: 'go', cwd: CWD, selection: SELECTION, timeoutMs: 5000 });
  assert.equal(result.outcome, RUN_OUTCOMES.failed);
  assert.equal(result.error.includes('sk-abcdefghijklmnopqrstuvwx'), false, 'credentials must not survive into diagnostics');
  assert.match(result.error, /••••/);
});

test('an agent error keeps its provider code', async () => {
  const failure = new Error('context length exceeded');
  failure.code = 'CONTEXT_LENGTH_EXCEEDED';
  const agents = fakeAgents({ respond: { error: failure } });
  const result = await runAgent(depsFor(agents), { prompt: 'go', cwd: CWD, selection: SELECTION, timeoutMs: 5000 });
  assert.equal(result.outcome, RUN_OUTCOMES.failed);
  assert.match(result.error, /^CONTEXT_LENGTH_EXCEEDED: context length exceeded$/);
});

test('a streamed answer that is also delivered as a final message is counted once', async () => {
  const agents = fakeAgents({
    respond: {
      // The native loop's real shape: deltas first, then the completed message
      // carrying the same text.
      deltas: ['changed ', '2 files'],
      text: 'changed 2 files',
    },
  });
  const result = await runAgent(depsFor(agents), {
    prompt: 'go',
    cwd: CWD,
    selection: SELECTION,
    timeoutMs: 5000,
  });

  assert.equal(result.outcome, RUN_OUTCOMES.completed);
  assert.equal(result.text, 'changed 2 files', 'the streamed text must not be duplicated');
  assert.equal(result.textTruncated, false);
});

test('a final message without prior deltas still yields its text', async () => {
  const agents = fakeAgents({ respond: { text: 'only a final message' } });
  const result = await runAgent(depsFor(agents), { prompt: 'go', cwd: CWD, selection: SELECTION, timeoutMs: 5000 });
  assert.equal(result.text, 'only a final message');
});

test('a runaway stream is clamped while it is collected', async () => {
  const agents = fakeAgents({
    respond: {
      // Far past any sane bound: 200 chunks of 1000 characters is 200k of text.
      deltas: Array.from({ length: 200 }, () => 'x'.repeat(1000)),
      reason: 'completed',
    },
  });
  const result = await runAgent(depsFor(agents), {
    prompt: 'go',
    cwd: CWD,
    selection: SELECTION,
    timeoutMs: 5000,
  });

  assert.equal(result.textTruncated, true, 'the run must report that it was bounded');
  assert.ok(result.text.length <= 64_000, `retained ${result.text.length} characters`);
  assert.ok(result.text.length >= 63_000, 'the bound must keep usable output, not discard it');
});

test('an oversized prompt is refused before an agent exists', async () => {
  const agents = fakeAgents();
  const deps = depsFor(agents);
  await assert.rejects(
    () => runAgent(deps, { prompt: 'x'.repeat(200_001), cwd: CWD, selection: SELECTION }),
    (error) => error instanceof RunError && error.code === RUN_CODES.promptTooLarge,
  );
  assert.equal(deps.testControllers.workspaces.creates.length, 0);
});

test('a missing agent registry is a refusal', async () => {
  await assert.rejects(
    () => runAgent({}, { prompt: 'go', cwd: CWD, selection: SELECTION }),
    (error) => error.code === RUN_CODES.agentsUnavailable,
  );
});

test('created user messages carry the native required fields', () => {
  const message = userMessage('hello');
  assert.equal(message.role, 'user');
  assert.equal(typeof message.id, 'string');
  assert.deepEqual(message.content, [{ type: 'text', text: 'hello' }]);
  assert.deepEqual(message.source, { kind: 'user' });
  assert.equal(Object.isFrozen(message), true);
});

test('diagnostics are bounded and redacted', () => {
  assert.equal(diagnostic(null), null);
  assert.equal(diagnostic(''), null);
  const long = diagnostic('x'.repeat(2000), 100);
  assert.equal(long.length, 100);
  assert.equal(diagnostic('token=abcdefghij').includes('abcdefghij'), false);
});
test('a placed run takes its identity from the Session, and mints none of its own', async () => {
  // The placed counterpart: the identity is the DSH Session's, not a generated
  // one, and no `agents.create` call happens at all.
  const agents = fakeAgents({ respond: { text: 'ok' } });
  const deps = depsFor(agents);

  const result = await runAgent(deps, { prompt: 'go', cwd: CWD, selection: SELECTION, timeoutMs: 5000 });

  assert.equal(agents.created.length, 0, 'a placed run must not create an agent');
  const created = deps.testControllers.sessionController.creates;
  assert.equal(created.length, 1, 'exactly one Session is created for one run');
  assert.equal(result.sessionId, result.conversation.sessionId);
  assert.match(result.sessionId, /^session-\d+$/, 'a placed identity is the Session the controller created');
});

test('two placed runs in one directory get two Sessions in one Workspace', async () => {
  // `new` mode is the default: same directory, same Workspace group, two separate
  // conversations. That is the behaviour the mode exists to guarantee.
  const agents = fakeAgents({ respond: { text: 'ok' } });
  const deps = depsFor(agents);

  const first = await runAgent(deps, { prompt: 'a', cwd: CWD, selection: SELECTION, timeoutMs: 5000 });
  const second = await runAgent(deps, { prompt: 'b', cwd: CWD, selection: SELECTION, timeoutMs: 5000 });

  assert.notEqual(first.sessionId, second.sessionId, 'new mode must not continue the previous conversation');
  assert.equal(first.conversation.workspaceId, second.conversation.workspaceId, 'both runs belong to one Workspace group');
  assert.equal(first.conversation.reused, false);
  assert.equal(second.conversation.reused, false);
  assert.equal(deps.testControllers.workspaces.creates.length, 2, 'the Workspace is resolved once per run');
});
