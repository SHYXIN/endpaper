import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Notebook } from '../src/index.js';

let dir: string;
let file: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-core-'));
  file = path.join(dir, 'Notebook.sqlite');
  nb = Notebook.open(file);
});

afterEach(() => {
  try {
    nb.close();
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('scaffold: schema, readme table and seeded demo', () => {
  it('creates the agreed tables and fills readme', () => {
    const raw = new DatabaseSync(file);
    const tables = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(tables).toEqual(['blocks', 'connections', 'entities', 'op_log', 'readme', 'sync_state', 'tags']);
    const readme = raw.prepare('SELECT table_name FROM readme ORDER BY table_name').all().map((r) => (r as { table_name: string }).table_name);
    expect(readme).toEqual(['blocks', 'connections', 'entities', 'op_log', 'readme', 'sync_state', 'tags']);
    const mode = raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    expect(String(mode.journal_mode).toLowerCase()).toBe('wal');
    raw.close();
  });

  it('seeds tags, pages, blocks and entities', () => {
    expect(nb.listTags().map((t) => t.name)).toEqual(['book', 'project', 'task']);
    const pages = nb.listPages();
    expect(pages.map((p) => p.title)).toEqual(['Thursday, October 22', 'Reading list']);
    const today = nb.getPage('page-today');
    expect(today.blocks.length).toBe(13);
    const hobbit = today.blocks.find((b) => b.id === 'book-hobbit')!;
    expect(hobbit).toMatchObject({ kind: 'bullet', tag: 'book', depth: 0 });
    const note = today.blocks.find((b) => b.id === 'b-hobbit-note')!;
    expect(note.depth).toBe(1);
    expect(nb.getEntity('book-hobbit')).toMatchObject({
      tag: 'book',
      name: 'The Hobbit',
      fields: { author: 'J. R. R. Tolkien', status: 'Up next', rating: 4 },
    });
    expect(nb.listEntities({ tag: 'book' })).toHaveLength(4);
    expect(nb.listEntities({ tag: 'task' })).toHaveLength(3);
    expect(nb.listEntities({ tag: 'book', query: 'ursula' })).toHaveLength(2);
    expect(nb.getRevision()).toBe(0);
  });
});

describe('human field edits, op log and undo', () => {
  it('validates, logs each changed field and undoes one change without touching the other', () => {
    const result = nb.updateEntityFields('book-hobbit', { status: 'Finished', rating: 5 });
    expect(result.status).toBe('applied');
    expect(result.opIds).toHaveLength(2);
    expect(result.entity?.fields).toMatchObject({ status: 'Finished', rating: 5 });
    const ops = nb.listOps();
    expect(ops[0].summary).toContain('You changed Rating of #book "The Hobbit" from 4 to 5');
    expect(ops[1].summary).toContain('You changed Status of #book "The Hobbit" from "Up next" to "Finished"');
    expect(ops[1].actorKind).toBe('human');
    expect(ops[1].status).toBe('applied');

    const statusOp = result.opIds[0];
    const undo = nb.undoOp(statusOp);
    expect(undo.revertOf).toBe(statusOp);
    expect(undo.summary.startsWith(`Undo of #${statusOp}:`)).toBe(true);
    const after = nb.getEntity('book-hobbit')!;
    expect(after.fields.status).toBe('Up next');
    expect(after.fields.rating).toBe(5);
    const original = nb.getOp(statusOp)!;
    expect(original.status).toBe('reverted');
    expect(original.revertedBy).toBe(undo.id);
    expect(() => nb.undoOp(statusOp)).toThrow(/reverted/);
    expect(() => nb.undoOp(undo.id)).toThrow(/cannot itself be undone/i);
  });

  it('rejects invalid field values and leaves the entity unchanged', () => {
    expect(() => nb.updateEntityFields('book-hobbit', { status: 'Reading now' })).toThrow(/expects one of/);
    expect(() => nb.updateEntityFields('book-hobbit', { rating: 9 })).toThrow(/0 to 5/);
    expect(() => nb.updateEntityFields('book-hobbit', { nope: 'x' })).toThrow(/Unknown field/);
    expect(nb.getEntity('book-hobbit')?.fields).toMatchObject({ status: 'Up next', rating: 4 });
    expect(nb.listOps()).toHaveLength(0);
  });
});

describe('savePage diffing', () => {
  it('adds, edits, indents and deletes blocks with ops, and undo restores them', () => {
    const page = nb.getPage('page-today');
    const blocks = page.blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    const intro = blocks.find((b) => b.id === 'b-intro')!;
    intro.text = 'Rain all morning, then tea.';
    blocks.push({ id: 'b-new', kind: 'paragraph', text: 'A brand new paragraph', tag: null, depth: 0 });
    const result = nb.savePage('page-today', blocks);
    expect(result.opIds.length).toBeGreaterThanOrEqual(2);
    const refreshed = nb.getPage('page-today');
    expect(refreshed.blocks.find((b) => b.id === 'b-new')?.text).toBe('A brand new paragraph');
    expect(refreshed.blocks.find((b) => b.id === 'b-intro')?.text).toBe('Rain all morning, then tea.');
    const editOp = nb.listOps().find((op) => op.action === 'update_block' && op.targetId === 'b-intro' && op.field === 'text')!;
    nb.undoOp(editOp.id);
    expect(nb.getPage('page-today').blocks.find((b) => b.id === 'b-intro')?.text).toContain('Rain all morning');
    const createOp = nb.listOps().find((op) => op.action === 'create_block' && op.targetId === 'b-new')!;
    nb.undoOp(createOp.id);
    expect(nb.getPage('page-today').blocks.find((b) => b.id === 'b-new')).toBeUndefined();
  });

  it('turns a tagged block into an entity with defaults, supports custom tags, and undo removes the entity', () => {
    const blocks = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    blocks.push({ id: 'book-dune', kind: 'bullet', text: 'Dune', tag: 'book', depth: 0 });
    nb.savePage('page-today', blocks);
    const dune = nb.getEntity('book-dune')!;
    expect(dune.fields).toEqual({ author: '', status: 'Up next', rating: 0 });
    const createOp = nb.listOps().find((op) => op.action === 'create_block' && op.targetId === 'book-dune')!;
    nb.undoOp(createOp.id);
    expect(nb.getEntity('book-dune')).toBeNull();
    expect(nb.getPage('page-today').blocks.find((b) => b.id === 'book-dune')).toBeUndefined();

    // Tag an existing untagged block via the tag field
    const base = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    base.push({ id: 'b-idea', kind: 'paragraph', text: 'A loose thought', tag: null, depth: 0 });
    nb.savePage('page-today', base);
    const tagged = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    const idea = tagged.find((b) => b.id === 'b-idea')!;
    idea.tag = 'spark';
    nb.savePage('page-today', tagged);
    expect(nb.getTag('spark')).not.toBeNull();
    expect(nb.getEntity('b-idea')).toMatchObject({ tag: 'spark', fields: {} });
    const tagOp = nb.listOps().find((op) => op.action === 'update_block' && op.targetId === 'b-idea' && op.field === 'tag')!;
    expect(tagOp.summary).toContain('tagged "A loose thought" as #spark');
    nb.undoOp(tagOp.id);
    expect(nb.getEntity('b-idea')).toBeNull();
    expect(nb.getPage('page-today').blocks.find((b) => b.id === 'b-idea')?.tag).toBeNull();
  });

  it('updates parent_id and depth when blocks are indented or outdented', () => {
    const blocks = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    const garden = blocks.find((b) => b.id === 'book-secret-garden')!;
    garden.depth = 1; // indent under the previous top-level block (book-hobbit)
    nb.savePage('page-today', blocks);
    const updated = nb.getPage('page-today').blocks;
    const gardenAfter = updated.find((b) => b.id === 'book-secret-garden')!;
    expect(gardenAfter.depth).toBe(1);
    const idxGarden = updated.findIndex((b) => b.id === 'book-secret-garden');
    expect(updated[idxGarden - 1].id).toBe('b-hobbit-note'); // previous block in preorder has depth 1 (same branch)
    const moveOp = nb.listOps().find((op) => op.action === 'move_block' && op.targetId === 'book-secret-garden')!;
    expect(moveOp).toBeTruthy();
    nb.undoOp(moveOp.id);
    expect(nb.getPage('page-today').blocks.find((b) => b.id === 'book-secret-garden')?.depth).toBe(0);
  });

  it('deletes entities with their blocks, logs a snapshot, and undo restores fields', () => {
    const blocks = nb
      .getPage('page-today')
      .blocks.filter((b) => b.id !== 'book-hobbit' && b.id !== 'b-hobbit-note')
      .map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    nb.savePage('page-today', blocks);
    expect(nb.getEntity('book-hobbit')).toBeNull();
    expect(nb.getEntity('b-hobbit-note')).toBeNull(); // child gone too
    const deleteOps = nb.listOps().filter((op) => op.action === 'delete_block');
    expect(deleteOps.length).toBe(2);
    const deleteHobbit = deleteOps.find((op) => op.targetId === 'book-hobbit')!;
    nb.undoOp(deleteHobbit.id);
    expect(nb.getEntity('book-hobbit')?.fields).toMatchObject({ author: 'J. R. R. Tolkien', status: 'Up next', rating: 4 });
    expect(nb.getPage('page-today').blocks.find((b) => b.id === 'book-hobbit')?.tag).toBe('book');
  });
});

describe('connections and agent governance', () => {
  it('defaults connections to approval, queues writes, approves, rejects and undoes', () => {
    const conn = nb.createConnection('claude');
    expect(conn.policy).toBe('approval');
    expect(() => nb.createConnection('claude')).toThrow(/already exists/);
    expect(() => nb.agentUpdateFields('ghost', 'book-hobbit', { status: 'Reading' })).toThrow(/not registered/);

    const pending = nb.agentUpdateFields('claude', 'book-hobbit', { status: 'Reading' });
    expect(pending.status).toBe('pending');
    expect(pending.entity?.fields.status).toBe('Up next'); // not applied yet
    const pendingOp = nb.getOp(pending.opIds[0])!;
    expect(pendingOp).toMatchObject({ actorKind: 'agent', actorName: 'claude', status: 'pending', action: 'update_field' });
    expect(pendingOp.summary).toContain('Agent claude changed Status of #book "The Hobbit" from "Up next" to "Reading"');

    const approved = nb.approveOp(pending.opIds[0]);
    expect(approved.status).toBe('applied');
    expect(nb.getEntity('book-hobbit')?.fields.status).toBe('Reading');
    const undo = nb.undoOp(approved.id);
    expect(undo.actorKind).toBe('human');
    expect(nb.getEntity('book-hobbit')?.fields.status).toBe('Up next');

    const again = nb.agentUpdateFields('claude', 'book-hobbit', { rating: 2 });
    const rejected = nb.rejectOp(again.opIds[0]);
    expect(rejected.status).toBe('rejected');
    expect(nb.getEntity('book-hobbit')?.fields.rating).toBe(4);
    expect(() => nb.approveOp(again.opIds[0])).toThrow(/not pending/);
  });

  it('supports direct connections, creates entities with agent attribution and restores pages on undo', () => {
    nb.createConnection('codex', 'direct');
    const update = nb.agentUpdateFields('codex', 'book-hobbit', { rating: 1 });
    expect(update.status).toBe('applied');
    expect(update.entity?.fields.rating).toBe(1);

    nb.createConnection('claude');
    const pendingCreate = nb.agentCreateEntity('claude', {
      tag: 'book',
      text: 'The Dispossessed',
      fields: { author: 'Ursula K. Le Guin' },
    });
    expect(pendingCreate.status).toBe('pending');
    expect(pendingCreate.entity).toBeNull();
    const newId = nb.getOp(pendingCreate.opIds[0])!.targetId;
    expect(nb.getEntity(newId)).toBeNull();
    expect(nb.listEntities({ query: 'dispossessed' })).toHaveLength(0);
    nb.approveOp(pendingCreate.opIds[0]);
    const created = nb.getEntity(newId)!;
    expect(created).toMatchObject({ tag: 'book', name: 'The Dispossessed', fields: { author: 'Ursula K. Le Guin', status: 'Up next', rating: 0 } });
    expect(nb.getPage('page-today').blocks.some((b) => b.id === newId)).toBe(true);
    const createOp = nb.getOp(pendingCreate.opIds[0])!;
    expect(createOp.summary).toBe('Agent claude created #book "The Dispossessed"');
    nb.undoOp(createOp.id);
    expect(nb.getEntity(newId)).toBeNull();
    expect(nb.getPage('page-today').blocks.some((b) => b.id === newId)).toBe(false);

    const directCreate = nb.agentCreateEntity('codex', { tag: 'task', text: 'Call the plumber', fields: { due: 'Mon' } });
    expect(directCreate.status).toBe('applied');
    expect(directCreate.entity).toMatchObject({ tag: 'task', name: 'Call the plumber', fields: { status: 'To do', due: 'Mon' } });
    const pageBlocks = nb.getPage('page-today').blocks;
    expect(pageBlocks.find((b) => b.id === directCreate.entity!.id)?.kind).toBe('task');
  });

  it('lets a second connection see committed writes and the shared revision', () => {
    const other = Notebook.open(file);
    try {
      other.createConnection('claude', 'direct');
      const result = other.agentUpdateFields('claude', 'book-hobbit', { status: 'Finished' });
      expect(result.status).toBe('applied');
      expect(nb.getEntity('book-hobbit')?.fields.status).toBe('Finished');
      expect(nb.getRevision()).toBeGreaterThanOrEqual(1);
    } finally {
      other.close();
    }
  });
});

describe('pages: create, rename, delete with ops and undo', () => {
  it('logs page ops and restores a deleted subtree with entity fields on undo', () => {
    const page = nb.createPage('Scratch');
    const createOp = nb.listOps().find((op) => op.action === 'create_page' && op.targetId === page.id)!;
    expect(createOp.summary).toBe('You created page "Scratch"');
    expect(nb.getPage(page.id).blocks).toHaveLength(1);

    nb.savePage(page.id, [{ id: 'p-scratch-book', kind: 'bullet', text: 'Dune', tag: 'book', depth: 0 }]);
    nb.updateEntityFields('p-scratch-book', { author: 'Frank Herbert', status: 'Reading', rating: 5 });
    nb.renamePage(page.id, 'Scratch pad');
    const renameOp = nb.listOps().find((op) => op.action === 'rename_page' && op.targetId === page.id)!;
    expect(renameOp.summary).toBe('You renamed page "Scratch" to "Scratch pad"');
    nb.undoOp(renameOp.id);
    expect(nb.listPages().find((p) => p.id === page.id)?.title).toBe('Scratch');

    nb.renamePage(page.id, 'Scratch pad');
    expect(nb.deletePage(page.id).title).toBe('Scratch pad');
    expect(nb.listPages().some((p) => p.id === page.id)).toBe(false);
    expect(nb.getEntity('p-scratch-book')).toBeNull();
    const deleteOp = nb.listOps().find((op) => op.action === 'delete_page' && op.targetId === page.id)!;
    expect(deleteOp.summary).toBe('You deleted page "Scratch pad" with 1 blocks');

    nb.undoOp(deleteOp.id);
    expect(nb.listPages().find((p) => p.id === page.id)?.title).toBe('Scratch pad');
    expect(nb.getPage(page.id).blocks).toHaveLength(1);
    expect(nb.getEntity('p-scratch-book')?.fields).toMatchObject({
      author: 'Frank Herbert',
      status: 'Reading',
      rating: 5,
    });
  });

  it('undoes a created page and refuses to delete the last page', () => {
    const page = nb.createPage('Temporary');
    const createOp = nb.listOps().find((op) => op.action === 'create_page' && op.targetId === page.id)!;
    nb.undoOp(createOp.id);
    expect(nb.listPages().some((p) => p.id === page.id)).toBe(false);
    expect(nb.listPages().map((p) => p.title)).toEqual(['Thursday, October 22', 'Reading list']);
    nb.deletePage('page-reading');
    expect(() => nb.deletePage('page-today')).toThrow(/Cannot delete the last page/);
  });
});

describe('tag schema editing', () => {
  it('adds typed fields to a custom tag, fills defaults, logs the change and undoes cleanly', () => {
    const blocks = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    blocks.push({ id: 'idea-1', kind: 'bullet', text: 'Idea one', tag: 'idea', depth: 0 });
    nb.savePage('page-today', blocks);
    expect(nb.getTag('idea')?.fields).toEqual([]);
    expect(nb.getEntity('idea-1')?.fields).toEqual({});

    const schema = nb.updateTagSchema('idea', [
      { label: 'Status', key: 'status', type: 'choice', options: ['Open', 'Done'] },
      { label: 'Effort', key: 'effort', type: 'number' },
      { label: 'Pinned', key: 'pinned', type: 'checkbox' },
    ]);
    expect(schema.fields.map((f) => f.key)).toEqual(['status', 'effort', 'pinned']);
    expect(schema.fields[0]).toMatchObject({ type: 'choice', options: ['Open', 'Done'], default: 'Open' });
    expect(nb.getEntity('idea-1')?.fields).toEqual({ status: 'Open', effort: 0, pinned: false });
    const op = nb.listOps().find((o) => o.action === 'update_tag_schema')!;
    expect(op.summary).toBe('You updated the fields of #idea (0 to 3 fields)');

    const more = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    more.push({ id: 'idea-2', kind: 'bullet', text: 'Idea two', tag: 'idea', depth: 0 });
    nb.savePage('page-today', more);
    expect(nb.getEntity('idea-2')?.fields).toEqual({ status: 'Open', effort: 0, pinned: false });
    nb.updateEntityFields('idea-1', { status: 'Done', effort: 3, pinned: true });

    nb.undoOp(op.id);
    expect(nb.getTag('idea')?.fields).toEqual([]);
    expect(nb.getEntity('idea-1')?.fields).toEqual({});
    expect(nb.getEntity('idea-2')?.fields).toEqual({});
  });

  it('validates field definitions and keeps compatible existing values', () => {
    const before = nb.getEntity('book-hobbit')!;
    expect(() => nb.updateTagSchema('book', [{ key: 'bad key', label: 'Bad', type: 'text' }])).toThrow(/must start with a letter/);
    expect(() =>
      nb.updateTagSchema('book', [
        { key: 'author', label: 'Author', type: 'text' },
        { key: 'author', label: 'Again', type: 'text' },
      ]),
    ).toThrow(/Duplicate/);
    expect(() => nb.updateTagSchema('book', [{ key: 'status', label: 'Status', type: 'choice', options: [] }])).toThrow(/at least one option/);
    expect(() => nb.updateTagSchema('book', [{ key: 'x', label: 'X', type: 'wat' }])).toThrow(/invalid type/);

    const schema = nb.updateTagSchema('book', [...nb.getTag('book')!.fields, { label: 'Shelf', key: 'shelf', type: 'text' }]);
    expect(schema.fields.map((f) => f.key)).toEqual(['author', 'status', 'rating', 'shelf']);
    expect(nb.getEntity('book-hobbit')?.fields).toMatchObject({
      author: before.fields.author,
      status: before.fields.status,
      rating: before.fields.rating,
      shelf: '',
    });
    const slim = nb.updateTagSchema('book', [{ label: 'Status', key: 'status', type: 'choice', options: ['Up next', 'Reading', 'Finished'] }]);
    expect(slim.fields.map((f) => f.key)).toEqual(['status']);
    expect(nb.getEntity('book-hobbit')?.fields).toEqual({ status: 'Up next' });
  });
});

describe('global search', () => {
  it('finds a page title and uses the page title for text and snippet', () => {
    const hits = nb.search('reading');
    expect(hits[0]).toEqual({
      kind: 'page',
      id: 'page-reading',
      pageId: 'page-reading',
      pageTitle: 'Reading list',
      text: 'Reading list',
      snippet: 'Reading list',
    });
    expect(hits.some((hit) => hit.kind === 'block' && hit.id === 'b-reading')).toBe(true);
  });

  it('finds block text with owning page, nested blocks, and a short snippet around the match', () => {
    const hits = nb.search('riddle');
    expect(hits).toHaveLength(1);
    const hit = hits[0];
    expect(hit).toMatchObject({
      kind: 'block',
      id: 'b-hobbit-note',
      pageId: 'page-today',
      pageTitle: 'Thursday, October 22',
    });
    expect(hit.tag).toBeUndefined();
    expect(hit.text).toContain('riddle game');
    expect(hit.snippet.toLowerCase()).toContain('riddle');
    expect(hit.snippet.length).toBeLessThanOrEqual(160);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'b-hobbit-note')?.depth).toBe(1);

    const page = nb.createPage('Snippet page');
    const longText = `${'Before the match. '.repeat(9)}The quiet silver needle sits in the middle of a long paragraph. ${'After the match. '.repeat(9)}`;
    nb.savePage(page.id, [{ id: 'b-long-snippet', kind: 'paragraph', text: longText, tag: null, depth: 0 }]);
    const longHit = nb.search('silver needle').find((candidate) => candidate.id === 'b-long-snippet');
    expect(longHit).toBeTruthy();
    expect(longHit!.kind).toBe('block');
    expect(longHit!.text).toBe(longText);
    expect(longHit!.snippet.toLowerCase()).toContain('silver needle');
    expect(longHit!.snippet.length).toBeGreaterThanOrEqual(120);
    expect(longHit!.snippet.length).toBeLessThanOrEqual(160);
  });

  it('finds entity field values with readable label context', () => {
    const hits = nb.search('tolkien');
    expect(hits).toHaveLength(1);
    const hit = hits[0];
    expect(hit).toMatchObject({
      kind: 'entity',
      id: 'book-hobbit',
      pageId: 'page-today',
      pageTitle: 'Thursday, October 22',
      tag: 'book',
      text: 'The Hobbit',
    });
    expect(hit.snippet).toContain('Author');
    expect(hit.snippet).toContain('J. R. R. Tolkien');
    expect(hit.snippet).not.toContain('{');
    expect(hit.snippet).not.toContain('fields_json');
  });

  it('returns an entity block only once, as an entity hit', () => {
    const hits = nb.search('hobbit');
    const matching = hits.filter((hit) => hit.id === 'book-hobbit');
    expect(matching).toHaveLength(1);
    expect(matching[0].kind).toBe('entity');
    expect(hits.some((hit) => hit.kind === 'block' && hit.id === 'book-hobbit')).toBe(false);
    expect(hits.some((hit) => hit.kind === 'block' && hit.id === 'b-evening-text')).toBe(true);
    expect(hits.some((hit) => hit.kind === 'entity' && hit.id === 'book-hobbit' && hit.tag === 'book')).toBe(true);
  });

  it('treats percent and underscore as literal characters', () => {
    const blocks = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    blocks.push(
      { id: 'b-percent', kind: 'paragraph', text: 'Save 50% on the tea order', tag: null, depth: 0 },
      { id: 'b-underscore', kind: 'paragraph', text: 'file_name lives here', tag: null, depth: 0 },
      { id: 'b-plain', kind: 'paragraph', text: 'plain words have no wildcard', tag: null, depth: 0 },
    );
    nb.savePage('page-today', blocks);
    expect(nb.search('%').map((hit) => hit.id)).toEqual(['b-percent']);
    expect(nb.search('50%').map((hit) => hit.id)).toEqual(['b-percent']);
    expect(nb.search('_').map((hit) => hit.id)).toEqual(['b-underscore']);
    expect(nb.search('file_name').map((hit) => hit.id)).toEqual(['b-underscore']);
    expect(nb.search('Save 50% on the tea order').map((hit) => hit.id)).toEqual(['b-percent']);
  });

  it('returns no hits for empty, whitespace, or non-matching queries and trims surrounding spaces', () => {
    expect(nb.search('')).toEqual([]);
    expect(nb.search('   ')).toEqual([]);
    expect(nb.search('\t\n ')).toEqual([]);
    expect(nb.search('no-such-notebook-term')).toEqual([]);
    expect(nb.search('  tolkieN  ').map((hit) => hit.id)).toEqual(['book-hobbit']);
  });

  it('defaults to 20 results and clamps the limit to 1..50', () => {
    const blocks = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    for (let index = 0; index < 60; index += 1) {
      blocks.push({ id: `b-needle-${index}`, kind: 'paragraph', text: `Needle number ${index}`, tag: null, depth: 0 });
    }
    nb.savePage('page-today', blocks);
    expect(nb.search('needle')).toHaveLength(20);
    expect(nb.search('needle')[0].id).toBe('b-needle-0');
    expect(nb.search('needle', 7)).toHaveLength(7);
    expect(nb.search('needle', 100)).toHaveLength(50);
    expect(nb.search('needle', 50)).toHaveLength(50);
    expect(nb.search('needle', 0)).toHaveLength(1);
    expect(nb.search('needle', -4)).toHaveLength(1);
    expect(nb.search('needle', 3.9)).toHaveLength(3);
    expect(nb.search('needle', Number.NaN)).toHaveLength(20);
  });

  it('orders page, entity, and block hits by notebook order within each kind', () => {
    const logPage = nb.createPage('Hobbit log');
    nb.savePage(logPage.id, [
      { id: 'b-log-hobbit', kind: 'paragraph', text: 'Hobbit on the new page', tag: null, depth: 0 },
      { id: 'book-log-study', kind: 'bullet', text: 'Hobbit study', tag: 'book', depth: 0 },
    ]);
    const readingBlocks = nb.getPage('page-reading').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    readingBlocks.push({ id: 'b-reading-hobbit', kind: 'paragraph', text: 'Hobbit reference', tag: null, depth: 0 });
    nb.savePage('page-reading', readingBlocks);

    const first = nb.search('hobbit');
    expect(first.map((hit) => `${hit.kind}:${hit.id}`)).toEqual([
      `page:${logPage.id}`,
      'entity:book-hobbit',
      'entity:book-log-study',
      'block:b-evening-text',
      'block:b-reading-hobbit',
      'block:b-log-hobbit',
    ]);
    expect(nb.search('hobbit')).toEqual(first);
    expect(first.find((hit) => hit.id === 'book-log-study')).toMatchObject({
      pageId: logPage.id,
      pageTitle: 'Hobbit log',
      tag: 'book',
    });
  });
});

describe('exports', () => {
  it('renders markdown and json and writes both files', () => {
    const md = nb.exportMarkdown();
    expect(md).toContain('# Thursday, October 22');
    expect(md).toContain('## Reading');
    expect(md).toContain('- The Hobbit #book [Author: J. R. R. Tolkien, Status: Up next, Rating: 4]');
    expect(md).toContain('  Chapter 3: A Short Rest. Write down the riddle game for Sunday.');
    expect(md).toContain('- [ ] Book the vet for the dog #task [Status: To do, Due: Sat, Oct 24]');
    expect(md).toContain('- [x] Return the library books #task [Status: Done, Due: Thu, Oct 22]');

    const json = JSON.parse(nb.exportJSON());
    expect(json).toMatchObject({ format: 'endpaper-notebook', version: 1 });
    expect(json.pages).toHaveLength(2);
    expect(json.tags.map((t: { name: string }) => t.name)).toEqual(['book', 'project', 'task']);
    expect(json.entities).toHaveLength(8);
    expect(Array.isArray(json.opLog)).toBe(true);

    const out = path.join(dir, 'out');
    const files = nb.exportToFiles(out);
    expect(readFileSync(files.markdownPath, 'utf8')).toBe(md);
    expect(JSON.parse(readFileSync(files.jsonPath, 'utf8')).format).toBe('endpaper-notebook');
  });
});
