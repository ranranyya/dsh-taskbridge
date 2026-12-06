import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sleep, startApp, stripFieldsInJsonFiles } from './helpers.mjs';

describe('Tsumiki Phase 3 — Versioning/Conflict, WIP/Done, Bulk, SSE & Stats', () => {
  let app;

  before(async () => {
    app = await startApp();
  });

  after(async () => {
    if (app) await app.cleanup();
  });

  it('P3-01: initializes version=1, emits ETag header, and increments version on direct mutations only', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Ver Board' })).json;
    assert.equal(b.version, 1);

    const getB = await app.req('GET', `/api/boards/${b.id}`);
    assert.equal(getB.headers.get('etag'), '"1"');

    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    assert.equal(col.version, 1);

    const k0 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'K0' })).json;
    const k1 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'K1' })).json;
    assert.equal(k0.version, 1);
    assert.equal(k1.version, 1);

    // Move k1 to position 0 -> k1 version becomes 2, sibling k0 (repositioned passively) stays version 1
    const mv = await app.req('POST', `/api/cards/${k1.id}/move`, { columnId: col.id, position: 0 });
    assert.equal(mv.status, 200);
    assert.equal(mv.json.version, 2);
    assert.equal(mv.headers.get('etag'), '"2"');

    const full = (await app.req('GET', `/api/boards/${b.id}`)).json;
    const k0After = full.columns[0].cards.find((c) => c.id === k0.id);
    assert.equal(k0After.position, 1);
    assert.equal(k0After.version, 1, 'passive position renumber must NOT bump sibling version');
  });

  it('P3-02: enforces If-Match optimistic locking with 409 conflict + current snapshot, and bumps version on undo/redo', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Lock Board' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    const card = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'V1' })).json;

    // Matching If-Match succeeds
    const p1 = await app.req('PATCH', `/api/cards/${card.id}`, { title: 'V2' }, { 'If-Match': '1' });
    assert.equal(p1.status, 200);
    assert.equal(p1.json.version, 2);

    // Stale If-Match -> 409 conflict with current object
    const stale = await app.req('PATCH', `/api/cards/${card.id}`, { title: 'Stale' }, { 'If-Match': '1' });
    assert.equal(stale.status, 409);
    assert.equal(stale.json?.error?.code, 'conflict');
    assert.equal(stale.json?.current?.id, card.id);
    assert.equal(stale.json?.current?.version, 2);
    assert.equal(stale.json?.current?.title, 'V2');

    // Omitting If-Match succeeds without check
    const noHdr = await app.req('PATCH', `/api/cards/${card.id}`, { title: 'V3' });
    assert.equal(noHdr.status, 200);
    assert.equal(noHdr.json.version, 3);

    // Undo restores title V2 but increments version to 4 (never reverts version!)
    const undo = await app.req('POST', `/api/boards/${b.id}/undo`);
    assert.equal(undo.status, 200);
    const undoneCard = undo.json.columns[0].cards.find((c) => c.id === card.id);
    assert.equal(undoneCard.title, 'V2');
    assert.equal(undoneCard.version, 4);

    // Redo restores title V3 and increments version to 5
    const redo = await app.req('POST', `/api/boards/${b.id}/redo`);
    assert.equal(redo.status, 200);
    const redoneCard = redo.json.columns[0].cards.find((c) => c.id === card.id);
    assert.equal(redoneCard.title, 'V3');
    assert.equal(redoneCard.version, 5);
  });

  it('P3-03: boots cleanly with version=1 for legacy storage files missing version', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Legacy Ver' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'C' })).json;
    const card = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'K' })).json;

    await app.stop();
    stripFieldsInJsonFiles(app.dataDir, ['version']);
    await app.start();

    const loaded = (await app.req('GET', `/api/boards/${b.id}`)).json;
    assert.equal(loaded.version, 1);
    assert.equal(loaded.columns[0].version, 1);
    assert.equal(loaded.columns[0].cards.find((c) => c.id === card.id).version, 1);
  });

  it('P3-04: enforces column wipLimit on create, move-in, and unarchive, with same-column reorder & ?force=1 bypass', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'WIP' })).json;
    const c1 = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Doing', wipLimit: 2 })).json;
    const c2 = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Backlog' })).json;
    assert.equal(c1.wipLimit, 2);
    assert.equal(c1.isDone, false);

    // Invalid wipLimit -> 400 validation
    for (const badWip of [0, -1, 1000, 1.5, '2']) {
      const r = await app.req('PATCH', `/api/columns/${c2.id}`, { wipLimit: badWip });
      assert.equal(r.status, 400);
      assert.equal(r.json?.error?.code, 'validation');
    }

    const k1 = (await app.req('POST', `/api/columns/${c1.id}/cards`, { title: 'K1' })).json;
    const k2 = (await app.req('POST', `/api/columns/${c1.id}/cards`, { title: 'K2' })).json;
    const k3 = (await app.req('POST', `/api/columns/${c2.id}/cards`, { title: 'K3' })).json;

    // 3rd card create blocked -> 409 wip_limit
    const blockCreate = await app.req('POST', `/api/columns/${c1.id}/cards`, { title: 'Blocked' });
    assert.equal(blockCreate.status, 409);
    assert.equal(blockCreate.json?.error?.code, 'wip_limit');

    // Cross-column move blocked -> 409 wip_limit
    const blockMove = await app.req('POST', `/api/cards/${k3.id}/move`, { columnId: c1.id, position: 0 });
    assert.equal(blockMove.status, 409);
    assert.equal(blockMove.json?.error?.code, 'wip_limit');

    // Same-column reorder allowed even when at wipLimit
    assert.equal((await app.req('POST', `/api/cards/${k2.id}/move`, { columnId: c1.id, position: 0 })).status, 200);

    // ?force=1 bypasses wipLimit
    const forced = await app.req('POST', `/api/cards/${k3.id}/move?force=1`, { columnId: c1.id, position: 2 });
    assert.equal(forced.status, 200);

    // Lowering wipLimit below current count is allowed
    assert.equal((await app.req('PATCH', `/api/columns/${c1.id}`, { wipLimit: 1 })).status, 200);

    // Archiving frees slot, but unarchiving when still >= wipLimit is blocked
    await app.req('POST', `/api/cards/${k3.id}/archive`);
    const blockUnarch = await app.req('POST', `/api/cards/${k3.id}/unarchive`);
    assert.equal(blockUnarch.status, 409);
    assert.equal(blockUnarch.json?.error?.code, 'wip_limit');
    assert.equal((await app.req('POST', `/api/cards/${k3.id}/unarchive?force=1`)).status, 200);
  });

  it('P3-05: manages card completedAt lifecycle across isDone columns and toggling isDone', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Done Lifecycle' })).json;
    const todo = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo', isDone: false })).json;
    const done = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Done', isDone: true })).json;

    const kTodo = (await app.req('POST', `/api/columns/${todo.id}/cards`, { title: 'T' })).json;
    assert.equal(kTodo.completedAt, null);

    // Created directly inside isDone column -> completedAt === createdAt
    const kDone = (await app.req('POST', `/api/columns/${done.id}/cards`, { title: 'D' })).json;
    assert.equal(kDone.completedAt, kDone.createdAt);

    // Moving into isDone sets completedAt; moving out clears it
    const mvIn = (await app.req('POST', `/api/cards/${kTodo.id}/move`, { columnId: done.id, position: 1 })).json;
    assert.ok(typeof mvIn.completedAt === 'string' && !Number.isNaN(Date.parse(mvIn.completedAt)));

    const mvOut = (await app.req('POST', `/api/cards/${kTodo.id}/move`, { columnId: todo.id, position: 0 })).json;
    assert.equal(mvOut.completedAt, null);

    // Toggling column isDone sets/clears completedAt on existing cards
    await app.req('PATCH', `/api/columns/${todo.id}`, { isDone: true });
    let full = (await app.req('GET', `/api/boards/${b.id}`)).json;
    assert.ok(full.columns[0].cards[0].completedAt !== null);

    await app.req('PATCH', `/api/columns/${todo.id}`, { isDone: false });
    full = (await app.req('GET', `/api/boards/${b.id}`)).json;
    assert.equal(full.columns[0].cards[0].completedAt, null);
  });

  it('P3-06: bulk operations (move, label, priority, archive, delete) run atomically as 1 undo step and 1 activity entry', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Bulk Ops' })).json;
    const c1 = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'C1' })).json;
    const c2 = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'C2', wipLimit: 1 })).json;
    const lbl = (await app.req('POST', `/api/boards/${b.id}/labels`, { name: 'bulk', color: '#00aa88' })).json;
    const k1 = (await app.req('POST', `/api/columns/${c1.id}/cards`, { title: 'K1' })).json;
    const k2 = (await app.req('POST', `/api/columns/${c1.id}/cards`, { title: 'K2' })).json;

    // Validation & atomicity: empty cardIds, duplicates, missing card, WIP violation -> zero side effects
    assert.equal((await app.req('POST', `/api/boards/${b.id}/bulk`, { cardIds: [], action: 'archive' })).status, 400);
    assert.equal((await app.req('POST', `/api/boards/${b.id}/bulk`, { cardIds: [k1.id, k1.id], action: 'archive' })).status, 400);
    assert.equal((await app.req('POST', `/api/boards/${b.id}/bulk`, { cardIds: [k1.id, 'no-such-id'], action: 'archive' })).status, 404);

    const wipFail = await app.req('POST', `/api/boards/${b.id}/bulk`, { cardIds: [k2.id, k1.id], action: 'move', columnId: c2.id });
    assert.equal(wipFail.status, 409);
    assert.equal(wipFail.json?.error?.code, 'wip_limit');
    assert.equal((await app.req('GET', `/api/boards/${b.id}`)).json.columns[1].cards.length, 0, 'failed bulk must change nothing');

    // Bulk move with ?force=1 preserves exact cardIds order [k2, k1]
    const mv = await app.req('POST', `/api/boards/${b.id}/bulk?force=1`, { cardIds: [k2.id, k1.id], action: 'move', columnId: c2.id });
    assert.equal(mv.status, 200);
    assert.equal(mv.json.count, 2);
    assert.deepEqual(mv.json.board.columns[1].cards.map((c) => c.id), [k2.id, k1.id]);

    // Activity log recorded exactly 1 bulk.move entry with count
    const logRes = await app.req('GET', `/api/boards/${b.id}/activity?limit=5`);
    const items = Array.isArray(logRes.json) ? logRes.json : logRes.json.items ?? logRes.json.activity;
    assert.equal(items[0].type, 'bulk.move');
    assert.ok(items[0].summary.includes('2'));

    // Single undo reverts BOTH moved cards back to C1
    const undone = await app.req('POST', `/api/boards/${b.id}/undo`);
    assert.equal(undone.status, 200);
    assert.equal(undone.json.columns[0].cards.length, 2);
    assert.equal(undone.json.columns[1].cards.length, 0);

    // Bulk label add/remove + priority + archive + delete
    const lblAdd = await app.req('POST', `/api/boards/${b.id}/bulk`, { cardIds: [k1.id, k2.id], action: 'label', labelId: lbl.id, mode: 'add' });
    assert.equal(lblAdd.status, 200);
    assert.ok(lblAdd.json.board.columns[0].cards.every((c) => c.labels.includes(lbl.id)));

    const lblRem = await app.req('POST', `/api/boards/${b.id}/bulk`, { cardIds: [k1.id, k2.id], action: 'label', labelId: lbl.id, mode: 'remove' });
    assert.equal(lblRem.status, 200);
    assert.ok(lblRem.json.board.columns[0].cards.every((c) => !c.labels.includes(lbl.id)));

    const prio = await app.req('POST', `/api/boards/${b.id}/bulk`, { cardIds: [k1.id, k2.id], action: 'priority', priority: 'high' });
    assert.equal(prio.status, 200);
    assert.ok(prio.json.board.columns[0].cards.every((c) => c.priority === 'high'));

    const arch = await app.req('POST', `/api/boards/${b.id}/bulk`, { cardIds: [k1.id, k2.id], action: 'archive' });
    assert.equal(arch.status, 200);
    assert.equal(arch.json.board.columns[0].cards.length, 0);

    // Archiving already archived fails atomically
    assert.equal((await app.req('POST', `/api/boards/${b.id}/bulk`, { cardIds: [k1.id], action: 'archive' })).status, 400);

    const del = await app.req('POST', `/api/boards/${b.id}/bulk`, { cardIds: [k1.id, k2.id], action: 'delete' });
    assert.equal(del.status, 200);
    assert.equal(del.json.count, 2);
  });

  it('P3-07: SSE /api/boards/:id/events streams hello, change events, board.deleted close, and 404 for unknown board', async () => {
    const missing = await app.req('GET', '/api/boards/no-such-board/events');
    assert.equal(missing.status, 404);
    assert.equal(missing.json?.error?.code, 'not_found');

    const b = (await app.req('POST', '/api/boards', { name: 'SSE Board' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Live' })).json;

    const sse = await app.openSse(`/api/boards/${b.id}/events`);
    try {
      assert.equal(sse.status, 200);
      assert.match(sse.headers.get('content-type') ?? '', /text\/event-stream/iu);

      const hello = await sse.waitForEvent((e) => e.event === 'hello');
      assert.equal(typeof hello.data?.version, 'number');

      const card = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Realtime' })).json;
      const evCreate = await sse.waitForEvent((e) => e.event === 'change' && e.data?.type === 'card.created');
      assert.equal(evCreate.data.boardId, b.id);
      assert.equal(evCreate.data.cardId, card.id);

      await app.req('PATCH', `/api/boards/${b.id}`, { name: 'SSE Renamed' });
      const evRename = await sse.waitForEvent((e) => e.event === 'change' && e.data?.type === 'board.updated');
      assert.equal(evRename.data.boardId, b.id);

      await app.req('DELETE', `/api/boards/${b.id}`);
      const evDel = await sse.waitForEvent((e) => e.event === 'change' && e.data?.type === 'board.deleted');
      assert.equal(evDel.data.boardId, b.id);

      const didClose = await sse.waitForClose(2500);
      assert.equal(didClose, true, 'SSE connection must close after board.deleted');
    } finally {
      sse.close();
    }
  });

  it('P3-08: GET /api/boards/:id/stats returns exact counts, 0-count labels, overdue excluding done/archived, and avgCycleHours', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Stats Board' })).json;
    const lBug = (await app.req('POST', `/api/boards/${b.id}/labels`, { name: 'bug', color: '#ff0000' })).json;
    const lUnused = (await app.req('POST', `/api/boards/${b.id}/labels`, { name: 'unused', color: '#0000ff' })).json;
    const todo = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo', wipLimit: 5 })).json;
    const done = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Done', isDone: true })).json;

    // Empty board avgCycleHours is null
    const emptyStats = (await app.req('GET', `/api/boards/${b.id}/stats?today=2026-10-15`)).json;
    assert.equal(emptyStats.totalCards, 0);
    assert.equal(emptyStats.archivedCards, 0);
    assert.equal(emptyStats.completed, 0);
    assert.equal(emptyStats.avgCycleHours, null);

    // Active overdue card in Todo
    const k1 = (await app.req('POST', `/api/columns/${todo.id}/cards`, { title: 'Overdue' })).json;
    await app.req('PATCH', `/api/cards/${k1.id}`, { labels: [lBug.id], dueDate: '2026-10-10', priority: 'high' });

    // Overdue date BUT inside Done column -> NOT counted in overdue
    const k2 = (await app.req('POST', `/api/columns/${done.id}/cards`, { title: 'Done Past' })).json;
    await app.req('PATCH', `/api/cards/${k2.id}`, { dueDate: '2026-10-05', priority: 'low' });

    // Archived card -> counted ONLY in archivedCards
    const k3 = (await app.req('POST', `/api/columns/${todo.id}/cards`, { title: 'Archived' })).json;
    await app.req('PATCH', `/api/cards/${k3.id}`, { dueDate: '2026-10-01', labels: [lBug.id] });
    await app.req('POST', `/api/cards/${k3.id}/archive`);

    const stats = (await app.req('GET', `/api/boards/${b.id}/stats?today=2026-10-15`)).json;
    assert.equal(stats.totalCards, 2);
    assert.equal(stats.archivedCards, 1);
    assert.deepEqual(stats.byColumn, [
      { columnId: todo.id, name: 'Todo', count: 1, wipLimit: 5 },
      { columnId: done.id, name: 'Done', count: 1, wipLimit: null },
    ]);
    assert.deepEqual(stats.byLabel, [
      { labelId: lBug.id, name: 'bug', count: 1 },
      { labelId: lUnused.id, name: 'unused', count: 0 },
    ]);
    assert.deepEqual(stats.byPriority, { low: 1, normal: 0, high: 1 });
    assert.equal(stats.overdue, 1);
    assert.equal(stats.completed, 1);
    assert.equal(typeof stats.avgCycleHours, 'number');
    assert.ok(stats.avgCycleHours >= 0);
  });

  it('P3-09: frontend bundle exposes all Phase 3 data-testid markers, If-Match handling, and EventSource subscription', async () => {
    const bundle = await app.collectFrontendBundle();
    const markers = [
      'column-wip', 'data-full', 'data-done',
      'column-settings', 'column-wip-input', 'column-done-input', 'column-settings-save',
      'toast',
      'card-select', 'bulk-bar', 'bulk-archive', 'bulk-delete', 'bulk-move-target', 'bulk-move',
      'stats-panel', 'stats-total', 'stats-overdue', 'stats-completed', 'stats-cycle',
    ];
    for (const m of markers) {
      assert.ok(bundle.text.includes(m), `Missing Phase 3 frontend marker: ${m}`);
    }
    assert.match(bundle.text, /If-Match/iu, 'Frontend must send If-Match headers on card/column updates');
    assert.match(bundle.text, /EventSource/u, 'Frontend must subscribe to SSE via EventSource');
  });
});
