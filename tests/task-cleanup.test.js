// Pure record-cleanup client projection tests (S3):
//  - `cleanupCandidates`, `withSelectionState`, `pruneCleanupSelection`,
//    `toggleCleanupSelection`, `selectCleanupCandidatesByPreset`,
//    `cleanupSelectionSummary`, `cleanupRequest`, `cleanupOutcome`,
//    `describeCleanupOutcome`, `cleanupConfirmText`, `cleanupWarningText`,
//    `cleanupBlockerLabel`.
//  - Verifies retired coupled options & orphan sweep helpers are absent and
//    `cleanupRequest` emits ONLY `{ confirm: true, chains }`.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as cleanupModule from '../src/client/task-cleanup.js';
import {
  CLEANUP_BLOCKER_LABELS,
  MAX_CLEANUP_CHAINS,
  cleanupBlockerLabel,
  cleanupCandidates,
  cleanupConfirmText,
  cleanupOutcome,
  cleanupRequest,
  cleanupSelectionKey,
  cleanupSelectionSummary,
  cleanupWarningText,
  describeCleanupOutcome,
  pruneCleanupSelection,
  selectCleanupCandidatesByPreset,
  toggleCleanupSelection,
  withSelectionState,
} from '../src/client/task-cleanup.js';
import { flatChainProjection } from './helpers/tree-fixtures.js';

test('cleanup candidates are derived from host chains with exact rounds and eligibility', () => {
  const { chains } = flatChainProjection();
  const candidates = cleanupCandidates(chains);
  assert.equal(candidates.length, chains.length);
  const byId = new Map(candidates.map((c) => [c.chainId, c]));

  const ui = byId.get('task-ui-1');
  assert.ok(ui);
  assert.equal(ui.selectable, true);
  assert.deepEqual(ui.taskIds, ['task-ui-1', 'task-ui-2', 'task-ui-3']);

  const live = byId.get('task-ui-twin');
  assert.ok(live);
  assert.equal(live.selectable, false);
  assert.deepEqual(live.blockers, ['CLEANUP_CHAIN_LIVE']);
  assert.equal(live.reason, cleanupBlockerLabel('CLEANUP_CHAIN_LIVE'));
});

test('selection only holds selectable chains, drops stale rounds, and builds closed pure-record requests', () => {
  const { chains } = flatChainProjection();
  const candidates = cleanupCandidates(chains);
  const byId = new Map(candidates.map((c) => [c.chainId, c]));

  // Live chain cannot be toggled on
  let selection = toggleCleanupSelection({}, byId.get('task-ui-twin'));
  assert.deepEqual(selection, {});

  // Selectable chain toggles on and off cleanly
  selection = toggleCleanupSelection(selection, byId.get('task-ui-1'));
  assert.deepEqual(selection, { 'task-ui-1': ['task-ui-1', 'task-ui-2', 'task-ui-3'] });
  const key1 = cleanupSelectionKey(candidates, selection);
  assert.equal(cleanupSelectionKey(candidates, selection), key1);

  // When rounds change on refresh, withSelectionState marks selection-stale and prune drops it
  const changedCandidate = { ...byId.get('task-ui-1'), taskIds: ['task-ui-1', 'task-ui-2', 'task-ui-3', 'task-ui-4'] };
  const annotated = withSelectionState(changedCandidate, selection['task-ui-1']);
  assert.equal(annotated.selectable, false);
  assert.ok(annotated.blockers.includes('selection-stale'));
  const pruned = pruneCleanupSelection(selection, [changedCandidate]);
  assert.deepEqual(pruned, { selection: {}, dropped: ['task-ui-1'] });

  // Valid request carries ONLY { chains } — never retired coupled flags!
  const prepared = cleanupRequest(selection, candidates);
  assert.deepEqual(prepared.problems, []);
  assert.deepEqual(Object.keys(prepared.body), ['chains']);
  assert.deepEqual(prepared.body.chains, [{ chainId: 'task-ui-1', taskIds: ['task-ui-1', 'task-ui-2', 'task-ui-3'] }]);

  // Confirmation and warning texts reflect pure record cleanup without claiming native deletion
  const summary = cleanupSelectionSummary(selection, candidates);
  assert.equal(summary.chains, 1);
  assert.equal(summary.rounds, 3);
  assert.equal(summary.executable, true);
  assert.match(cleanupConfirmText(summary), /1 条/u);
  assert.match(cleanupConfirmText(summary), /3 轮/u);
  assert.match(cleanupWarningText(), /记录/u);

  // Empty and oversized batches are refused
  assert.ok(cleanupSelectionSummary({}, candidates).problems.length > 0);
  const tooMany = {};
  const manyCandidates = Array.from({ length: MAX_CLEANUP_CHAINS + 1 }, (_, i) => {
    const id = `chain-${i}`;
    tooMany[id] = [id];
    return { chainId: id, taskIds: [id], selectable: true, blockers: [], status: 'failed' };
  });
  assert.ok(cleanupSelectionSummary(tooMany, manyCandidates).problems.length > 0);
});

test('presets select only selectable chains matching their status group and visible subset', () => {
  const { chains } = flatChainProjection();
  const candidates = cleanupCandidates(chains);

  const allSel = selectCleanupCandidatesByPreset(candidates, 'all');
  assert.equal(Object.hasOwn(allSel, 'task-ui-twin'), false, 'live chain never selected by preset');
  assert.equal(Object.hasOwn(allSel, 'task-debounce'), true);
  assert.equal(Object.hasOwn(allSel, 'task-failed-1'), true);

  const acceptedSel = selectCleanupCandidatesByPreset(candidates, 'accepted');
  assert.deepEqual(Object.keys(acceptedSel), ['task-debounce']);

  const failedSel = selectCleanupCandidatesByPreset(candidates, 'failed-cancelled');
  assert.deepEqual(Object.keys(failedSel), ['task-failed-1']);

  const visibleOnly = selectCleanupCandidatesByPreset(candidates, 'all', new Set(['task-failed-1', 'task-ui-twin']));
  assert.deepEqual(Object.keys(visibleOnly), ['task-failed-1']);
});

test('S3: cleanup outcome describes pure record counts, blocker labels exist, and retired orphan/coupled helpers are absent', () => {
  assert.equal(typeof cleanupModule.describeOrphanCleanupOutcome, 'undefined');
  assert.equal(typeof cleanupModule.CLEANUP_LINKED_OPTIONS, 'undefined');

  assert.equal(describeCleanupOutcome(null), '');
  const normalized = cleanupOutcome({ chains: 2, tasks: 4, deletedTaskIds: ['a', 'b', 'c', 'd'] });
  assert.equal(normalized.chains, 2);
  assert.equal(normalized.rounds, 4);
  assert.match(describeCleanupOutcome(normalized), /2 条/u);
  assert.match(describeCleanupOutcome(normalized), /4 轮/u);

  for (const code of Object.keys(CLEANUP_BLOCKER_LABELS)) {
    assert.ok(cleanupBlockerLabel(code).length > 0, `label for ${code}`);
  }
});
