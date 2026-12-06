import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sleep, startApp, stripFieldsInJsonFiles } from './helpers.mjs';

describe('Tsumiki Phase 2 — Labels, Due Dates, Search, Archive, Undo/Redo, Activity & Import/Export', () => {
  let app;

  before(async () => {
    app = await startApp();
  });

  after(async () => {
    if (app) await app.cleanup();
  });

  it('P2-01: board includes labels array and cards initialize Phase 2 defaults', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Defaults' })).json;
    assert.deepEqual(b.labels, []);
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    const card = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Card 1' })).json;
    assert.deepEqual(card.labels, []);
    assert.equal(card.dueDate, null);
    assert.equal(card.priority, 'normal');
    assert.equal(card.archived, false);
  });

  it('P2-02: creates labels with #rrggbb validation and rejects case-insensitive duplicates with 409 duplicate', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Labels' })).json;
    const l1 = await app.req('POST', `/api/boards/${b.id}/labels`, { name: '  Bug  ', color: '#ff0000' });
    assert.equal(l1.status, 201);
    assert.equal(l1.json.name, 'Bug');
    assert.equal(l1.json.color, '#ff0000');

    const dup = await app.req('POST', `/api/boards/${b.id}/labels`, { name: 'bug', color: '#00ff00' });
    assert.equal(dup.status, 409);
    assert.equal(dup.json?.error?.code, 'duplicate');

    const badColor = await app.req('POST', `/api/boards/${b.id}/labels`, { name: 'UX', color: 'red' });
    assert.equal(badColor.status, 400);
    assert.equal(badColor.json?.error?.code, 'validation');

    const longName = await app.req('POST', `/api/boards/${b.id}/labels`, { name: 'x'.repeat(51), color: '#112233' });
    assert.equal(longName.status, 400);
    assert.equal(longName.json?.error?.code, 'validation');
  });

  it('P2-03: rejects cross-board labels on cards and DELETE /api/labels/:id strips label from cards', async () => {
    const b1 = (await app.req('POST', '/api/boards', { name: 'B1' })).json;
    const b2 = (await app.req('POST', '/api/boards', { name: 'B2' })).json;
    const col1 = (await app.req('POST', `/api/boards/${b1.id}/columns`, { name: 'Todo' })).json;
    const card = (await app.req('POST', `/api/columns/${col1.id}/cards`, { title: 'C' })).json;
    const l1 = (await app.req('POST', `/api/boards/${b1.id}/labels`, { name: 'Core', color: '#123456' })).json;
    const l2 = (await app.req('POST', `/api/boards/${b2.id}/labels`, { name: 'Foreign', color: '#654321' })).json;

    const foreignRes = await app.req('PATCH', `/api/cards/${card.id}`, { labels: [l2.id] });
    assert.equal(foreignRes.status, 400);
    assert.equal(foreignRes.json?.error?.code, 'validation');

    const okRes = await app.req('PATCH', `/api/cards/${card.id}`, { labels: [l1.id] });
    assert.equal(okRes.status, 200);
    assert.deepEqual(okRes.json.labels, [l1.id]);

    assert.equal((await app.req('DELETE', `/api/labels/${l1.id}`)).status, 204);
    const full = (await app.req('GET', `/api/boards/${b1.id}`)).json;
    assert.deepEqual(full.labels, []);
    assert.deepEqual(full.columns[0].cards[0].labels, []);
  });

  it('P2-04: validates real calendar dueDate (rejects 2026-02-30) and priority enum', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Dates' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    const card = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Check' })).json;

    const ok = await app.req('PATCH', `/api/cards/${card.id}`, { dueDate: '2026-02-28', priority: 'high' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.dueDate, '2026-02-28');
    assert.equal(ok.json.priority, 'high');

    const clear = await app.req('PATCH', `/api/cards/${card.id}`, { dueDate: null, priority: 'low' });
    assert.equal(clear.status, 200);
    assert.equal(clear.json.dueDate, null);
    assert.equal(clear.json.priority, 'low');

    for (const badDue of ['2026-02-30', '2026-13-01', '2026/02/01', 'not-a-date']) {
      const r = await app.req('PATCH', `/api/cards/${card.id}`, { dueDate: badDue });
      assert.equal(r.status, 400, `expected 400 for dueDate=${badDue}`);
      assert.equal(r.json?.error?.code, 'validation');
    }

    const badPrio = await app.req('PATCH', `/api/cards/${card.id}`, { priority: 'urgent' });
    assert.equal(badPrio.status, 400);
    assert.equal(badPrio.json?.error?.code, 'validation');
  });

  it('P2-05: loads Phase 1 legacy data files missing Phase 2 fields with clean defaults', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Legacy P1' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    const card = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Old Card' })).json;

    await app.stop();
    const touched = stripFieldsInJsonFiles(app.dataDir, ['labels', 'dueDate', 'priority', 'archived']);
    assert.ok(touched > 0, 'expected JSON storage files in DATA_DIR');
    await app.start();

    const loaded = await app.req('GET', `/api/boards/${b.id}`);
    assert.equal(loaded.status, 200);
    assert.deepEqual(loaded.json.labels, []);
    const loadedCard = loaded.json.columns[0].cards.find((c) => c.id === card.id);
    assert.deepEqual(loadedCard.labels, []);
    assert.equal(loadedCard.dueDate, null);
    assert.equal(loadedCard.priority, 'normal');
    assert.equal(loadedCard.archived, false);
  });

  it('P2-06: archives/unarchives cards, renumbers active cards, blocks moving archived, and supports ?includeArchived=1', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Archive' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    const k0 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'K0' })).json;
    const k1 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'K1' })).json;
    const k2 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'K2' })).json;

    const arch = await app.req('POST', `/api/cards/${k0.id}/archive`);
    assert.equal(arch.status, 200);
    assert.equal(arch.json.archived, true);
    assert.equal(arch.json.position, null);

    // Double archive -> 400 validation
    assert.equal((await app.req('POST', `/api/cards/${k0.id}/archive`)).status, 400);
    // Unarchive active card -> 400 validation
    assert.equal((await app.req('POST', `/api/cards/${k1.id}/unarchive`)).status, 400);
    // Move archived card -> 400 validation
    const moveArch = await app.req('POST', `/api/cards/${k0.id}/move`, { columnId: col.id, position: 0 });
    assert.equal(moveArch.status, 400);
    assert.equal(moveArch.json?.error?.code, 'validation');
    // PATCH archived card is allowed
    assert.equal((await app.req('PATCH', `/api/cards/${k0.id}`, { title: 'K0 Archived' })).status, 200);

    // Default board GET hides archived; active cards renumbered 0, 1
    const defBoard = (await app.req('GET', `/api/boards/${b.id}`)).json;
    assert.deepEqual(defBoard.columns[0].cards.map((c) => [c.id, c.position]), [[k1.id, 0], [k2.id, 1]]);

    // includeArchived=1 lists active first then archived
    const incBoard = (await app.req('GET', `/api/boards/${b.id}?includeArchived=1`)).json;
    assert.deepEqual(incBoard.columns[0].cards.map((c) => c.id), [k1.id, k2.id, k0.id]);

    // Unarchive puts card at column bottom (position 2)
    const unarch = await app.req('POST', `/api/cards/${k0.id}/unarchive`);
    assert.equal(unarch.status, 200);
    assert.equal(unarch.json.archived, false);
    assert.equal(unarch.json.position, 2);
  });

  it('P2-07: search DSL supports plain words, quoted phrases, label, column, priority, negation, and unknown prefixes', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Search DSL' })).json;
    const c1 = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'In Review' })).json;
    const c2 = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Done' })).json;
    const lRev = (await app.req('POST', `/api/boards/${b.id}/labels`, { name: 'in review', color: '#112233' })).json;
    const lBug = (await app.req('POST', `/api/boards/${b.id}/labels`, { name: 'bug', color: '#ff0000' })).json;

    const k1 = (await app.req('POST', `/api/columns/${c1.id}/cards`, { title: 'Login crash', description: 'foo:bar stack trace' })).json;
    await app.req('PATCH', `/api/cards/${k1.id}`, { labels: [lRev.id, lBug.id], priority: 'high' });

    const k2 = (await app.req('POST', `/api/columns/${c2.id}/cards`, { title: 'Landing page polish', description: 'ready for release' })).json;
    await app.req('PATCH', `/api/cards/${k2.id}`, { priority: 'low' });

    const all = await app.req('GET', `/api/boards/${b.id}/search?q=`);
    assert.equal(all.status, 200);
    assert.deepEqual(all.json.cards.map((c) => c.id), [k1.id, k2.id]);

    const quoted = await app.req('GET', `/api/boards/${b.id}/search?q=${encodeURIComponent('label:"IN REVIEW" column:"in review" priority:high')}`);
    assert.deepEqual(quoted.json.cards.map((c) => c.id), [k1.id]);

    const neg = await app.req('GET', `/api/boards/${b.id}/search?q=${encodeURIComponent('-label:bug -priority:high')}`);
    assert.deepEqual(neg.json.cards.map((c) => c.id), [k2.id]);

    const unknownPrefix = await app.req('GET', `/api/boards/${b.id}/search?q=${encodeURIComponent('foo:bar')}`);
    assert.deepEqual(unknownPrefix.json.cards.map((c) => c.id), [k1.id]);

    const badPrio = await app.req('GET', `/api/boards/${b.id}/search?q=${encodeURIComponent('priority:urgent')}`);
    assert.equal(badPrio.status, 400);
    assert.equal(badPrio.json?.error?.code, 'validation');
  });

  it('P2-08: search DSL handles due:overdue, due:today, due:none, comparisons (<, <=, >, >=, exact), and is:archived', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Due Search' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;

    const past = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Past' })).json;
    await app.req('PATCH', `/api/cards/${past.id}`, { dueDate: '2026-10-10' });

    const today = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Today' })).json;
    await app.req('PATCH', `/api/cards/${today.id}`, { dueDate: '2026-10-15' });

    const future = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Future' })).json;
    await app.req('PATCH', `/api/cards/${future.id}`, { dueDate: '2026-10-20' });

    const none = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'NoDue' })).json;

    const arch = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Archived Past' })).json;
    await app.req('PATCH', `/api/cards/${arch.id}`, { dueDate: '2026-10-01' });
    await app.req('POST', `/api/cards/${arch.id}/archive`);

    const q = (expr) => app.req('GET', `/api/boards/${b.id}/search?q=${encodeURIComponent(expr)}&today=2026-10-15`);

    assert.deepEqual((await q('due:overdue')).json.cards.map((c) => c.id), [past.id]);
    assert.deepEqual((await q('due:today')).json.cards.map((c) => c.id), [today.id]);
    assert.deepEqual((await q('due:none')).json.cards.map((c) => c.id), [none.id]);
    assert.deepEqual((await q('due:2026-10-15')).json.cards.map((c) => c.id), [today.id]);
    assert.deepEqual((await q('due:<2026-10-15')).json.cards.map((c) => c.id), [past.id]);
    assert.deepEqual((await q('due:<=2026-10-15')).json.cards.map((c) => c.id), [past.id, today.id]);
    assert.deepEqual((await q('due:>2026-10-15')).json.cards.map((c) => c.id), [future.id]);
    assert.deepEqual((await q('due:>=2026-10-15')).json.cards.map((c) => c.id), [today.id, future.id]);
    assert.deepEqual((await q('is:archived')).json.cards.map((c) => c.id), [arch.id]);

    const badDue = await q('due:2026-02-30');
    assert.equal(badDue.status, 400);
    assert.equal(badDue.json?.error?.code, 'validation');
  });

  it('P2-09: undo and redo restore exact state including timestamps, deleted columns/cards, and deleted labels', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Undo Board' })).json;

    // Board rename is NOT undoable -> nothing_to_undo
    await app.req('PATCH', `/api/boards/${b.id}`, { name: 'Undo Board 2' });
    const emptyUndo = await app.req('POST', `/api/boards/${b.id}/undo`);
    assert.equal(emptyUndo.status, 409);
    assert.equal(emptyUndo.json?.error?.code, 'nothing_to_undo');

    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    const lbl = (await app.req('POST', `/api/boards/${b.id}/labels`, { name: 'P0', color: '#ff0000' })).json;
    const card = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Orig' })).json;
    const tagged = (await app.req('PATCH', `/api/cards/${card.id}`, { labels: [lbl.id] })).json;

    await sleep(25);
    const edited = (await app.req('PATCH', `/api/cards/${card.id}`, { title: 'Edited' })).json;
    assert.notEqual(edited.updatedAt, tagged.updatedAt);

    // Undo card edit -> exact title AND exact updatedAt restored
    const u1 = await app.req('POST', `/api/boards/${b.id}/undo`);
    assert.equal(u1.status, 200);
    assert.equal(u1.json.columns[0].cards[0].title, 'Orig');
    assert.equal(u1.json.columns[0].cards[0].updatedAt, tagged.updatedAt);

    // Redo card edit -> exact Edited AND updatedAt restored
    const r1 = await app.req('POST', `/api/boards/${b.id}/redo`);
    assert.equal(r1.status, 200);
    assert.equal(r1.json.columns[0].cards[0].title, 'Edited');
    assert.equal(r1.json.columns[0].cards[0].updatedAt, edited.updatedAt);

    // Delete label -> undo restores label AND re-attaches it to the card
    await app.req('DELETE', `/api/labels/${lbl.id}`);
    const uLbl = await app.req('POST', `/api/boards/${b.id}/undo`);
    assert.equal(uLbl.status, 200);
    assert.equal(uLbl.json.labels[0].id, lbl.id);
    assert.deepEqual(uLbl.json.columns[0].cards[0].labels, [lbl.id]);

    // Delete column -> undo restores column WITH its card and identical IDs
    await app.req('DELETE', `/api/columns/${col.id}`);
    const uCol = await app.req('POST', `/api/boards/${b.id}/undo`);
    assert.equal(uCol.status, 200);
    assert.equal(uCol.json.columns[0].id, col.id);
    assert.equal(uCol.json.columns[0].cards[0].id, card.id);

    // New mutation after undo clears redo history
    await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Clears Redo' });
    const noRedo = await app.req('POST', `/api/boards/${b.id}/redo`);
    assert.equal(noRedo.status, 409);
    assert.equal(noRedo.json?.error?.code, 'nothing_to_redo');
  });

  it('P2-10: undo history caps at 50 steps per board', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Cap50' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'C' })).json;
    for (let i = 0; i < 55; i += 1) {
      await app.req('POST', `/api/columns/${col.id}/cards`, { title: `Card ${i}` });
    }
    let count = 0;
    while (count < 60) {
      const r = await app.req('POST', `/api/boards/${b.id}/undo`);
      if (r.status === 409) break;
      assert.equal(r.status, 200);
      count += 1;
    }
    assert.equal(count, 50, `expected exactly 50 undo steps, got ${count}`);
  });

  it('P2-11: activity log records newest-first entries with summaries, validates limit, and persists across restart', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Activity' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Backlog' })).json;
    const card = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Ship Feature' })).json;
    await app.req('POST', `/api/boards/${b.id}/undo`);
    await app.req('POST', `/api/boards/${b.id}/redo`);

    const badLimit = await app.req('GET', `/api/boards/${b.id}/activity?limit=0`);
    assert.equal(badLimit.status, 400);
    assert.equal(badLimit.json?.error?.code, 'validation');

    const logRes = await app.req('GET', `/api/boards/${b.id}/activity?limit=10`);
    assert.equal(logRes.status, 200);
    const items = Array.isArray(logRes.json) ? logRes.json : logRes.json.items ?? logRes.json.activity;
    assert.ok(Array.isArray(items) && items.length >= 4);
    assert.equal(items[0].type, 'redo');
    assert.equal(items[1].type, 'undo');
    assert.equal(items[2].type, 'card.created');
    assert.ok(items[2].summary.includes('Ship Feature'));
    assert.equal(items[3].type, 'column.created');
    assert.ok(items[3].summary.includes('Backlog'));

    await app.restart();
    const afterRestart = await app.req('GET', `/api/boards/${b.id}/activity?limit=10`);
    assert.equal(afterRestart.status, 200);
    const itemsAfter = Array.isArray(afterRestart.json) ? afterRestart.json : afterRestart.json.items ?? afterRestart.json.activity;
    assert.equal(itemsAfter.length, items.length);
    assert.equal(itemsAfter[0].id, items[0].id);
  });

  it('P2-12: JSON export/import round-trips identically without IDs and rejects invalid import atomically', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Export Me' })).json;
    const lbl = (await app.req('POST', `/api/boards/${b.id}/labels`, { name: 'bug', color: '#ff0000' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    const k1 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Active, "quoted"', description: 'Line1\nLine2' })).json;
    await app.req('PATCH', `/api/cards/${k1.id}`, { labels: [lbl.id], dueDate: '2026-11-01', priority: 'high' });
    const k2 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Archived One' })).json;
    await app.req('POST', `/api/cards/${k2.id}/archive`);

    const exp1 = await app.req('GET', `/api/boards/${b.id}/export`);
    assert.equal(exp1.status, 200);
    assert.equal(exp1.json.version, 1);
    assert.ok(!Number.isNaN(Date.parse(exp1.json.exportedAt)));
    assert.equal(exp1.json.board.id, undefined);
    assert.equal(exp1.json.board.labels[0].id, undefined);
    assert.equal(exp1.json.board.columns[0].id, undefined);
    assert.equal(exp1.json.board.columns[0].cards[0].id, undefined);
    assert.deepEqual(exp1.json.board.columns[0].cards[0].labels, ['bug']);
    assert.equal(exp1.json.board.columns[0].cards[1].archived, true);

    // Import -> fresh IDs, second export matches board verbatim
    const imp = await app.req('POST', '/api/import', exp1.json);
    assert.equal(imp.status, 201);
    assert.notEqual(imp.json.id, b.id);
    const exp2 = await app.req('GET', `/api/boards/${imp.json.id}/export`);
    assert.deepEqual(exp2.json.board, exp1.json.board);

    // Invalid import creates nothing
    const beforeCount = (await app.req('GET', '/api/boards')).json.length;
    const badVer = await app.req('POST', '/api/import', { ...exp1.json, version: 2 });
    assert.equal(badVer.status, 400);
    assert.equal(badVer.json?.error?.code, 'validation');

    const badRef = structuredClone(exp1.json);
    badRef.board.columns[0].cards[0].labels = ['nonexistent-label'];
    const badRefRes = await app.req('POST', '/api/import', badRef);
    assert.equal(badRefRes.status, 400);
    assert.equal(badRefRes.json?.error?.code, 'validation');
    assert.equal((await app.req('GET', '/api/boards')).json.length, beforeCount);
  });

  it('P2-13: CSV export outputs text/csv with RFC 4180 escaping and CRLF line endings', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'CSV Board' })).json;
    const l1 = (await app.req('POST', `/api/boards/${b.id}/labels`, { name: 'bug', color: '#ff0000' })).json;
    const l2 = (await app.req('POST', `/api/boards/${b.id}/labels`, { name: 'p1', color: '#00ff00' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    const k = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Fix, "quote"', description: 'A\nB' })).json;
    await app.req('PATCH', `/api/cards/${k.id}`, { labels: [l1.id, l2.id], dueDate: '2026-12-01', priority: 'high' });

    const csv = await app.req('GET', `/api/boards/${b.id}/export.csv`);
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type') ?? '', /text\/csv/iu);
    assert.ok(csv.text.includes('\r\n'), 'CSV must use CRLF line endings');
    const firstLine = csv.text.split('\r\n')[0];
    assert.equal(firstLine, 'column,title,description,labels,dueDate,priority,archived');
    assert.ok(csv.text.includes('"Fix, ""quote"""'), 'RFC 4180 comma & quote escaping required');
    assert.ok(csv.text.includes('"A\nB"'), 'RFC 4180 newline quoting required');
    assert.ok(csv.text.includes('bug;p1,2026-12-01,high,false'));
  });

  it('P2-14: frontend bundle exposes all Phase 2 data-testid markers', async () => {
    const bundle = await app.collectFrontendBundle();
    const markers = [
      'label-name-input', 'label-color-input', 'label-create',
      'card-label', 'card-priority', 'card-due', 'data-overdue',
      'card-edit-priority', 'card-edit-due', 'card-edit-label', 'data-label-id', 'card-archive',
      'search-input', 'board-undo', 'board-redo',
      'activity-panel', 'activity-item',
      'board-export', 'board-export-csv', 'board-import',
    ];
    for (const m of markers) {
      assert.ok(bundle.text.includes(m), `Missing Phase 2 frontend marker: ${m}`);
    }
  });
});
