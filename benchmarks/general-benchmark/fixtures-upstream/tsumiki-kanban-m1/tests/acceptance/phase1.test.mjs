import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, sleep, startApp, walkFiles } from './helpers.mjs';

describe('Tsumiki Phase 1 — Core Kanban API, Persistence & Frontend', () => {
  let app;

  before(async () => {
    app = await startApp();
  });

  after(async () => {
    if (app) await app.cleanup();
  });

  it('P1-01: package.json declares zero npm dependencies or devDependencies', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0, 'dependencies must be empty');
    assert.equal(Object.keys(pkg.devDependencies ?? {}).length, 0, 'devDependencies must be empty');
  });

  it('P1-02: GET /api/health returns 200 { ok: true } with JSON content-type', async () => {
    const res = await app.req('GET', '/api/health');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/iu);
    assert.deepEqual(res.json, { ok: true });
  });

  it('P1-03: POST /api/boards creates a board with trimmed name, unique id, ISO createdAt, and empty columns', async () => {
    const b1 = await app.req('POST', '/api/boards', { name: '  Alpha Board  ', unknownField: true });
    assert.equal(b1.status, 201);
    assert.equal(b1.json.name, 'Alpha Board');
    assert.equal(typeof b1.json.id, 'string');
    assert.ok(b1.json.id.length > 0);
    assert.ok(!Number.isNaN(Date.parse(b1.json.createdAt)));
    assert.deepEqual(b1.json.columns, []);
  });

  it('P1-04: GET /api/boards lists boards in chronological creation order', async () => {
    const a = (await app.req('POST', '/api/boards', { name: 'Order-A' })).json;
    await sleep(15);
    const b = (await app.req('POST', '/api/boards', { name: 'Order-B' })).json;
    const list = await app.req('GET', '/api/boards');
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.json));
    const ia = list.json.findIndex((x) => x.id === a.id);
    const ib = list.json.findIndex((x) => x.id === b.id);
    assert.ok(ia !== -1 && ib !== -1 && ia < ib);
  });

  it('P1-05: PATCH /api/boards/:id renames board and returns full board object', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Before' })).json;
    const res = await app.req('PATCH', `/api/boards/${b.id}`, { name: '  After Rename  ' });
    assert.equal(res.status, 200);
    assert.equal(res.json.id, b.id);
    assert.equal(res.json.name, 'After Rename');
    assert.ok(Array.isArray(res.json.columns));
  });

  it('P1-06: DELETE /api/boards/:id returns 204 and cascades columns and cards', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Cascade' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'C1' })).json;
    const card = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'K1' })).json;

    assert.equal((await app.req('DELETE', `/api/boards/${b.id}`)).status, 204);
    assert.equal((await app.req('GET', `/api/boards/${b.id}`)).status, 404);
    assert.equal((await app.req('PATCH', `/api/columns/${col.id}`, { name: 'X' })).status, 404);
    assert.equal((await app.req('PATCH', `/api/cards/${card.id}`, { title: 'Y' })).status, 404);
  });

  it('P1-07: POST /api/boards/:id/columns appends columns with sequential 0-based positions', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Col Seq' })).json;
    const c0 = await app.req('POST', `/api/boards/${b.id}/columns`, { name: '  Todo ' });
    const c1 = await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Doing' });
    const c2 = await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Done' });
    assert.equal(c0.status, 201);
    assert.equal(c0.json.name, 'Todo');
    assert.equal(c0.json.boardId, b.id);
    assert.deepEqual([c0.json.position, c1.json.position, c2.json.position], [0, 1, 2]);
  });

  it('P1-08: PATCH /api/columns/:id renames and reorders columns with position clamping', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Col Move' })).json;
    const c0 = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'A' })).json;
    const c1 = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'B' })).json;
    const c2 = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'C' })).json;

    const r1 = await app.req('PATCH', `/api/columns/${c2.id}`, { name: 'C-First', position: -50 });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.name, 'C-First');
    assert.equal(r1.json.position, 0);

    const r2 = await app.req('PATCH', `/api/columns/${c0.id}`, { position: 999 });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.position, 2);

    const full = (await app.req('GET', `/api/boards/${b.id}`)).json;
    assert.deepEqual(full.columns.map((c) => [c.id, c.position]), [[c2.id, 0], [c1.id, 1], [c0.id, 2]]);
  });

  it('P1-09: DELETE /api/columns/:id cascades cards and renumbers remaining columns', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Col Del' })).json;
    const c0 = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'A' })).json;
    const c1 = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'B' })).json;
    const c2 = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'C' })).json;
    const card = (await app.req('POST', `/api/columns/${c1.id}/cards`, { title: 'Gone' })).json;

    assert.equal((await app.req('DELETE', `/api/columns/${c1.id}`)).status, 204);
    assert.equal((await app.req('PATCH', `/api/cards/${card.id}`, { title: 'Nope' })).status, 404);
    const full = (await app.req('GET', `/api/boards/${b.id}`)).json;
    assert.deepEqual(full.columns.map((c) => [c.id, c.position]), [[c0.id, 0], [c2.id, 1]]);
  });

  it('P1-10: POST /api/columns/:id/cards creates cards with default empty description and bottom position', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Card Add' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    const k0 = await app.req('POST', `/api/columns/${col.id}/cards`, { title: '  Task 1  ' });
    const k1 = await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Task 2', description: 'Body' });
    assert.equal(k0.status, 201);
    assert.equal(k0.json.title, 'Task 1');
    assert.equal(k0.json.description, '');
    assert.equal(k0.json.position, 0);
    assert.equal(k1.json.position, 1);
    assert.equal(k1.json.description, 'Body');
  });

  it('P1-11: PATCH /api/cards/:id updates title/description and advances updatedAt', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Card Patch' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    const k = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Old', description: 'Old desc' })).json;
    await sleep(25);
    const upd = await app.req('PATCH', `/api/cards/${k.id}`, { title: '  New  ', description: 'New desc' });
    assert.equal(upd.status, 200);
    assert.equal(upd.json.title, 'New');
    assert.equal(upd.json.description, 'New desc');
    assert.notEqual(upd.json.updatedAt, k.updatedAt);
  });

  it('P1-12: POST /api/cards/:id/move reorders within the same column and clamps positions', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Same Move' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    const k0 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: '0' })).json;
    const k1 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: '1' })).json;
    const k2 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: '2' })).json;

    const mv = await app.req('POST', `/api/cards/${k2.id}/move`, { columnId: col.id, position: -10 });
    assert.equal(mv.status, 200);
    assert.equal(mv.json.position, 0);
    const full = (await app.req('GET', `/api/boards/${b.id}`)).json;
    assert.deepEqual(full.columns[0].cards.map((c) => [c.id, c.position]), [[k2.id, 0], [k0.id, 1], [k1.id, 2]]);
  });

  it('P1-13: POST /api/cards/:id/move transfers cards across columns and renumbers both columns', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Cross Move' })).json;
    const cA = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'A' })).json;
    const cB = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'B' })).json;
    const a0 = (await app.req('POST', `/api/columns/${cA.id}/cards`, { title: 'A0' })).json;
    const a1 = (await app.req('POST', `/api/columns/${cA.id}/cards`, { title: 'A1' })).json;
    const b0 = (await app.req('POST', `/api/columns/${cB.id}/cards`, { title: 'B0' })).json;

    const mv = await app.req('POST', `/api/cards/${a0.id}/move`, { columnId: cB.id, position: 99 });
    assert.equal(mv.status, 200);
    assert.equal(mv.json.columnId, cB.id);
    assert.equal(mv.json.position, 1);

    const full = (await app.req('GET', `/api/boards/${b.id}`)).json;
    assert.deepEqual(full.columns[0].cards.map((c) => [c.id, c.position]), [[a1.id, 0]]);
    assert.deepEqual(full.columns[1].cards.map((c) => [c.id, c.position]), [[b0.id, 0], [a0.id, 1]]);
  });

  it('P1-14: DELETE /api/cards/:id removes card and renumbers remaining cards continuously', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Card Del' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'A' })).json;
    const k0 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: '0' })).json;
    const k1 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: '1' })).json;
    const k2 = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: '2' })).json;

    assert.equal((await app.req('DELETE', `/api/cards/${k1.id}`)).status, 204);
    const full = (await app.req('GET', `/api/boards/${b.id}`)).json;
    assert.deepEqual(full.columns[0].cards.map((c) => [c.id, c.position]), [[k0.id, 0], [k2.id, 1]]);
  });

  it('P1-15: rejects malformed JSON with 400 bad_json and validation errors with 400 validation', async () => {
    const bad = await app.req('POST', '/api/boards', '{not-json');
    assert.equal(bad.status, 400);
    assert.equal(bad.json?.error?.code, 'bad_json');

    for (const payload of [{ name: '' }, { name: '   ' }, { name: 'x'.repeat(201) }, { name: 123 }, {}]) {
      const r = await app.req('POST', '/api/boards', payload);
      assert.equal(r.status, 400);
      assert.equal(r.json?.error?.code, 'validation');
    }

    const b = (await app.req('POST', '/api/boards', { name: 'Val' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'C' })).json;
    const longDesc = await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'T', description: 'a'.repeat(5001) });
    assert.equal(longDesc.status, 400);
    assert.equal(longDesc.json?.error?.code, 'validation');
  });

  it('P1-16: returns 404 not_found for missing resources and unknown paths', async () => {
    for (const [m, p] of [['GET', '/api/boards/missing'], ['GET', '/api/unknown-path'], ['DELETE', '/api/cards/missing']]) {
      const r = await app.req(m, p);
      assert.equal(r.status, 404);
      assert.equal(r.json?.error?.code, 'not_found');
    }
  });

  it('P1-17: persists boards, columns, and cards in DATA_DIR across server restart with no stray temp files', async () => {
    const b = (await app.req('POST', '/api/boards', { name: 'Persist' })).json;
    const col = (await app.req('POST', `/api/boards/${b.id}/columns`, { name: 'Todo' })).json;
    const card = (await app.req('POST', `/api/columns/${col.id}/cards`, { title: 'Durable', description: 'Saved' })).json;

    const files = walkFiles(app.dataDir);
    assert.ok(files.length > 0, 'DATA_DIR must have persisted files');
    assert.equal(files.filter((f) => /\.tmp$/iu.test(f)).length, 0, 'atomic write must not leave .tmp files');

    await app.restart();

    const afterRestart = await app.req('GET', `/api/boards/${b.id}`);
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.json.columns[0].cards[0].id, card.id);
    assert.equal(afterRestart.json.columns[0].cards[0].description, 'Saved');
  });

  it('P1-18: serves local SPA with all Phase 1 data-testid markers, zero CDN links, and README.md', async () => {
    const root = await app.req('GET', '/');
    assert.equal(root.status, 200);
    assert.match(root.headers.get('content-type') ?? '', /text\/html/iu);

    const bundle = await app.collectFrontendBundle();
    assert.equal(bundle.externalRefs.length, 0, `External CDN links forbidden: ${bundle.externalRefs.join(', ')}`);

    const markers = [
      'board-name-input', 'board-create', 'board-item',
      'board-title', 'back-to-boards',
      'column-name-input', 'column-create', 'column', 'data-column-id', 'data-column-name', 'column-title',
      'card-title-input', 'card-create', 'card', 'data-card-id', 'card-title',
      'card-move-left', 'card-move-right', 'card-move-up', 'card-move-down', 'card-delete',
      'card-edit-title', 'card-edit-description', 'card-save',
    ];
    for (const m of markers) {
      assert.ok(bundle.text.includes(m), `Missing Phase 1 frontend marker: ${m}`);
    }
    assert.ok(existsSync(join(REPO_ROOT, 'README.md')), 'README.md must exist');
  });
});
