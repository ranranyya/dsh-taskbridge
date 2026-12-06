import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCanonicalTrace } from './transcript-adapter.mjs';

const scorer = fileURLToPath(new URL('./score-benchmark.mjs', import.meta.url));
const parentId = 'command-session';
const flashId = 'flash-conversation';
const traceId = parentId + ':12';
const modelStep = (model, overrides = {}) => ({
  type: 'PLANNER_RESPONSE', source: 'MODEL', model,
  input_tokens: 20, cache_read_tokens: 7, output_tokens: 3,
  ...overrides,
});
const launch = (path = 'C:\\plugins\\dsh-taskbridge\\workflows\\taskbridge-review.py') => modelStep('pro', {
  tool_calls: [{ name: 'run_workflow', args: { ScriptPath: JSON.stringify(path) } }],
});
const flashReceipt = (reviewCount) => ({
  type: 'CHECKPOINT', source: 'SYSTEM',
  content: 'Logs:\n' + JSON.stringify({ reason: 'ready', flashTelemetry: { traceId, reviewCount } }),
});
const flashChild = (id = traceId) => [
  { type: 'USER_INPUT', content: '[TaskBridge Flash trace ' + id + ']\nReview the candidate' },
  modelStep('flash'),
];

function fixture(t) {
  const base = resolve(tmpdir());
  const brain = mkdtempSync(join(base, 'taskbridge-workflow-score-'));
  t.after(() => {
    assert.match(relative(base, brain), /^taskbridge-workflow-score-[a-zA-Z0-9]+$/u);
    rmSync(brain, { recursive: true, force: true });
  });
  function write(conversationId, steps, name = 'transcript_full.jsonl') {
    const path = join(brain, conversationId, '.system_generated', 'logs', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, steps.map((step) => JSON.stringify(step)).join('\n') + '\n');
    return path;
  }
  const baseline = join(brain, 'baseline.json');
  writeFileSync(baseline, JSON.stringify({
    generation: 'baseline:pro', task: 'G2', models: { commander: ['pro'] },
    tokenUsage: { commanderTokens: { total: 100, nonCacheTotal: 80 }, totalHostTokens: { total: 100 } },
  }));
  function score(steps, extra = []) {
    const result = spawnSync(process.execPath, [
      scorer, '--generation', 'fixture', '--task', 'G2', '--brain-dir', brain,
      '--commander', write(parentId, steps), '--baseline-record', baseline, ...extra,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { write, score };
}

test('scores structured workflow links and legacy results once per child transcript', (t) => {
  const { write, score } = fixture(t);
  write(flashId, flashChild());
  const compact = write(flashId, flashChild(), 'transcript.jsonl');
  write('legacy-conversation', [modelStep('legacy')]);
  const steps = [
    launch(),
    {
      type: 'RUN_WORKFLOW', source: 'SYSTEM',
      content: {
        parentConversationId: parentId,
        phases: [{ agents: [{ conversationId: flashId }, { cascade_id: flashId }, { id: '../escape' }] }],
      },
    },
    { type: 'CHECKPOINT', source: 'SYSTEM', content: '{"conversationId":"legacy-conversation"}' },
  ];
  const trace = parseCanonicalTrace(steps);
  assert.deepEqual(new Set(trace.childConversationIds), new Set([flashId, 'legacy-conversation']));
  assert.deepEqual(trace.behavior.taskbridgeCalls, ['run_workflow(taskbridge-review)']);
  const result = score(steps, ['--subagents', compact]);
  assert.equal(result.efficiency.auxiliaryAgentCount, 2);
  assert.deepEqual(result.models.auxiliary.sort(), ['flash', 'legacy']);
  assert.equal(result.tokenUsage.auxiliaryTokens.total, 60);
  assert.equal(result.tokenUsage.totalHostTokens.total, 90);
  assert.equal(result.tokenUsage.workflowCoverage.complete, true);
  assert.equal(result.baselineComparison.totalHostTokenSavingsPct, 10);
});

test('recovers Flash native usage from a managed workflow receipt with no exported links', (t) => {
  const { write, score } = fixture(t);
  write(flashId, flashChild(), 'transcript.jsonl');
  write('unrelated-session', flashChild(parentId + ':13'));
  write('unrelated-patch', [
    { type: 'USER_INPUT', content: 'Patch\n[TaskBridge Flash trace ' + traceId + ']\n' },
    modelStep('flash'),
  ]);
  const result = score([launch(), flashReceipt(1), flashReceipt(1)]);
  assert.deepEqual(result.models.auxiliary, ['flash']);
  assert.equal(result.tokenUsage.auxiliaryTokens.total, 30);
  assert.equal(result.tokenUsage.totalHostTokens.total, 60);
  assert.equal(result.efficiency.auxiliaryAgentCount, 1);
  assert.equal(result.tokenUsage.workflowCoverage.complete, true);
});

test('marks unlinked calls, missing child logs and missing native tokens as incomplete', (t) => {
  const { write, score } = fixture(t);
  write(flashId, [...flashChild(), { type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'No native counts' }]);
  const steps = [
    launch(),
    launch('C:\\plugins\\unrelated.py'),
    {
      type: 'RUN_WORKFLOW', runWorkflow: { agents: [{ conversationId: 'missing-conversation' }] },
      content: flashReceipt(1).content,
    },
  ];
  const result = score(steps);
  assert.deepEqual(result.tokenUsage.workflowCoverage, {
    complete: false,
    unlinkedWorkflows: 1,
    missingConversationIds: ['missing-conversation'],
    unmatchedFlashTraceIds: [traceId],
  });
  assert.equal(result.tokenUsage.totalHostTokens, null);
  assert.equal(result.tokenUsage.strongModelTokenSharePct, null);
  assert.equal(result.baselineComparison.totalHostTokenSavingsPct, null);
  assert.equal(result.baselineComparison.strongModelTokenSavingsPct, 40);
  assert.deepEqual(parseCanonicalTrace([steps[1]]).behavior.taskbridgeCalls, []);
});

test('accepts an explicit zero-review receipt as complete usage', (t) => {
  const { score } = fixture(t);
  const result = score([launch(), flashReceipt(0)]);
  assert.equal(result.tokenUsage.workflowCoverage.complete, true);
  assert.equal(result.tokenUsage.auxiliaryTokens.total, 0);
  assert.equal(result.tokenUsage.totalHostTokens.total, 30);
});

test('repeated evidence for one workflow step does not cover a second invocation', (t) => {
  const { write, score } = fixture(t);
  write(flashId, flashChild());
  const workflowStep = {
    type: 'RUN_WORKFLOW', step_index: 12, content: { agents: [{ conversationId: flashId }] },
  };
  const result = score([launch(), workflowStep, workflowStep, flashReceipt(1), launch()]);
  assert.equal(result.tokenUsage.workflowCoverage.unlinkedWorkflows, 1);
  assert.equal(result.efficiency.auxiliaryAgentCount, 1);
  assert.equal(result.tokenUsage.totalHostTokens, null);
});

test('leaves Codex native accounting unchanged', (t) => {
  const { score } = fixture(t);
  const result = score([
    { type: 'session_meta', payload: { cwd: '.' } },
    { type: 'turn_context', payload: { model: 'pro' } },
    {
      type: 'token_usage_record',
      payload: { response_id: 'r1', usage: { input_tokens: 25, cached_input_tokens: 4, output_tokens: 5 } },
    },
  ]);
  assert.equal(result.tokenUsage.commanderTokens.uncachedInput, 21);
  assert.equal(result.tokenUsage.totalHostTokens.total, 30);
  assert.equal(result.tokenUsage.workflowCoverage, undefined);
  assert.equal(result.baselineComparison.totalHostTokenSavingsPct, 70);
});
