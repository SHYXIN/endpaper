import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Notebook,
  TAG_COLORS,
  TAG_ICONS,
  attachmentText,
  fieldsForTagChange,
  parseInlineQuery,
  runInlineQuery,
  type TagSchema,
} from '../src/index.js';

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
    expect(tables).toEqual(['attachment_blob_chunks', 'attachment_blobs', 'blocks', 'comments', 'connections', 'entities', 'op_log', 'readme', 'saved_views', 'sync_state', 'tags', 'trash_pages']);
    const readme = raw.prepare('SELECT table_name FROM readme ORDER BY table_name').all().map((r) => (r as { table_name: string }).table_name);
    expect(readme).toEqual(['attachment_blob_chunks', 'attachment_blobs', 'blocks', 'comments', 'connections', 'entities', 'op_log', 'readme', 'saved_views', 'sync_state', 'tags', 'trash_pages']);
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

describe('block tag changes preserve compatible field values', () => {
  it('fieldsForTagChange keeps accepted values, fills defaults and drops the rest', () => {
    const oldSchema: TagSchema = {
      name: 'old',
      icon: 'tag',
      color: 'gray',
      fields: [
        { key: 'note', label: 'Note', type: 'text' },
        { key: 'pages', label: 'Pages', type: 'number' },
        { key: 'rating', label: 'Rating', type: 'rating' },
        { key: 'pinned', label: 'Pinned', type: 'checkbox' },
        { key: 'status', label: 'Status', type: 'choice', options: ['Done', 'Open'] },
        { key: 'legacy', label: 'Legacy', type: 'text' },
      ],
    };
    const newSchema: TagSchema = {
      name: 'new',
      icon: 'tag',
      color: 'gray',
      fields: [
        { key: 'note', label: 'Note', type: 'text', default: 'New note' },
        { key: 'pages', label: 'Pages', type: 'number', default: 3 },
        { key: 'rating', label: 'Rating', type: 'rating', default: 2 },
        { key: 'pinned', label: 'Pinned', type: 'checkbox', default: true },
        { key: 'status', label: 'Status', type: 'choice', options: ['Open', 'Done'], default: 'Open' },
        { key: 'fresh', label: 'Fresh', type: 'text', default: 'fresh default' },
      ],
    };
    const defaults = { note: 'New note', pages: 3, rating: 2, pinned: true, status: 'Open', fresh: 'fresh default' };

    expect(
      fieldsForTagChange(
        { note: 'Keep me', pages: 12, rating: 4, pinned: true, status: 'Done', legacy: 'drop me' },
        oldSchema,
        newSchema,
      ),
    ).toEqual({ note: 'Keep me', pages: 12, rating: 4, pinned: true, status: 'Done', fresh: 'fresh default' });
    expect(
      fieldsForTagChange(
        { note: 5, pages: 'many', rating: 9, pinned: 'yes', status: 'Reading', legacy: 'drop me' },
        oldSchema,
        newSchema,
      ),
    ).toEqual(defaults);
    expect(fieldsForTagChange(undefined, oldSchema, newSchema)).toEqual(defaults);
  });

  it('setBlockTag rejects blocks that cannot take a tag, creates an unknown tag empty and skips same-tag writes', () => {
    const page = nb.createPage('Tag guard page');
    const queryText = JSON.stringify({ version: 1, tag: 'book', filter: '', sort: 'name', direction: 'asc', limit: 10 });
    const attachment = attachmentText({
      version: 1,
      fileName: 'note.txt',
      mimeType: 'text/plain',
      data: Buffer.from('hi').toString('base64'),
    });
    nb.savePage(page.id, [
      { id: 'guard-code', kind: 'code', text: 'const x = 1', tag: null, depth: 0 },
      { id: 'guard-quote', kind: 'quote', text: 'A quote', tag: null, depth: 0 },
      { id: 'guard-divider', kind: 'divider', text: '', tag: null, depth: 0 },
      { id: 'guard-query', kind: 'query', text: queryText, tag: null, depth: 0 },
      { id: 'guard-attachment', kind: 'attachment', text: attachment, tag: null, depth: 0 },
      { id: 'guard-plain', kind: 'paragraph', text: 'Plain text', tag: null, depth: 0 },
    ]);
    const revision = nb.getRevision();
    expect(() => nb.setBlockTag('ghost-block', 'task')).toThrow('Block not found: ghost-block');
    for (const id of ['page-today', page.id, 'guard-code', 'guard-quote', 'guard-divider', 'guard-query', 'guard-attachment']) {
      expect(() => nb.setBlockTag(id, 'task')).toThrow(/cannot have a tag/);
    }
    expect(nb.getRevision()).toBe(revision);

    const before = nb.getEntity('task-library')!;
    expect(nb.setBlockTag('task-library', '#TASK')).toEqual(before);
    expect(nb.getRevision()).toBe(revision);
    expect(nb.setBlockTag('guard-plain', null)).toBeNull();
    expect(nb.getRevision()).toBe(revision);

    const created = nb.setBlockTag('guard-plain', 'fresh_tag');
    expect(nb.getTag('fresh_tag')).toEqual({ name: 'fresh_tag', icon: 'tag', color: 'gray', fields: [] });
    expect(created?.tag).toBe('fresh_tag');
    expect(created?.fields).toEqual({});
    expect(nb.getPage(page.id).blocks.find((block) => block.id === 'guard-plain')?.tag).toBe('fresh_tag');
    const op = nb.listOps()[0];
    expect(op).toMatchObject({ action: 'update_block', targetId: 'guard-plain', field: 'tag', status: 'applied' });
    expect(op.oldValue).toEqual({ tag: null, fields: null });
    expect(op.newValue).toEqual({ tag: 'fresh_tag', fields: {} });
    expect(nb.getRevision()).toBe(revision + 1);
  });

  it('setBlockTag keeps text, number, rating, checkbox and valid choice values under the new schema', () => {
    nb.ensureTag('source');
    nb.updateTagSchema('source', [
      { key: 'title', label: 'Title', type: 'text' },
      { key: 'count', label: 'Count', type: 'number' },
      { key: 'rating', label: 'Rating', type: 'rating' },
      { key: 'pinned', label: 'Pinned', type: 'checkbox' },
      { key: 'status', label: 'Status', type: 'choice', options: ['Open', 'Done'] },
      { key: 'oldOnly', label: 'Old only', type: 'text' },
    ]);
    const page = nb.createPage('Retag values page');
    nb.savePage(page.id, [{ id: 'retag-values', kind: 'paragraph', text: 'Retag values', tag: 'source', depth: 0 }]);
    nb.updateEntityFields('retag-values', {
      title: 'Kept',
      count: 7,
      rating: 5,
      pinned: true,
      status: 'Done',
      oldOnly: 'drop',
    });
    nb.ensureTag('target');
    nb.updateTagSchema('target', [
      { key: 'title', label: 'Title', type: 'text' },
      { key: 'count', label: 'Count', type: 'number' },
      { key: 'rating', label: 'Rating', type: 'rating' },
      { key: 'pinned', label: 'Pinned', type: 'checkbox' },
      { key: 'status', label: 'Status', type: 'choice', options: ['Open', 'Done'] },
      { key: 'fresh', label: 'Fresh', type: 'number' },
    ]);

    const retagged = nb.setBlockTag('retag-values', 'target');
    expect(retagged?.tag).toBe('target');
    expect(retagged?.fields).toEqual({
      title: 'Kept',
      count: 7,
      rating: 5,
      pinned: true,
      status: 'Done',
      fresh: 0,
    });
    expect(Object.keys(retagged?.fields ?? {}).sort()).toEqual(['count', 'fresh', 'pinned', 'rating', 'status', 'title']);
  });

  it('setBlockTag preserves the compatible task status, drops due, fills missing defaults, logs once and undo restores the task map', () => {
    nb.ensureTag('spark');
    nb.updateTagSchema('spark', [
      { key: 'status', label: 'Status', type: 'choice', options: ['Open', 'Done'] },
      { key: 'effort', label: 'Effort', type: 'number' },
    ]);
    const before = nb.getEntity('task-library')!;
    const revisionBefore = nb.getRevision();

    const retagged = nb.setBlockTag('task-library', 'spark');
    expect(nb.getRevision()).toBe(revisionBefore + 1);
    expect(retagged).toMatchObject({ tag: 'spark', fields: { status: 'Done', effort: 0 } });
    expect(Object.keys(retagged?.fields ?? {})).toEqual(['status', 'effort']);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'task-library')?.tag).toBe('spark');
    expect(nb.listEntities({ tag: 'task' }).some((entity) => entity.id === 'task-library')).toBe(false);
    const op = nb.listOps()[0];
    expect(op).toMatchObject({ action: 'update_block', targetId: 'task-library', field: 'tag', status: 'applied' });
    expect(op.oldValue).toEqual({ tag: 'task', fields: before.fields });
    expect(op.newValue).toEqual({ tag: 'spark', fields: { status: 'Done', effort: 0 } });
    expect(op.summary).toBe('You changed task-library from #task to #spark');

    nb.undoOp(op.id);
    expect(nb.getEntity('task-library')).toMatchObject({ tag: 'task', fields: before.fields });
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'task-library')?.tag).toBe('task');
    expect(nb.getOp(op.id)?.status).toBe('reverted');
  });

  it('setBlockTag(null) untags and removes the entity row; undo restores the old tag and exact old fields', () => {
    const before = nb.getEntity('task-library')!;
    const revisionBefore = nb.getRevision();

    expect(nb.setBlockTag('task-library', null)).toBeNull();
    expect(nb.getRevision()).toBe(revisionBefore + 1);
    expect(nb.getEntity('task-library')).toBeNull();
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'task-library')?.tag).toBeNull();
    expect(nb.listEntities({ tag: 'task' }).some((entity) => entity.id === 'task-library')).toBe(false);
    const op = nb.listOps()[0];
    expect(op).toMatchObject({ action: 'update_block', targetId: 'task-library', field: 'tag' });
    expect(op.oldValue).toEqual({ tag: 'task', fields: before.fields });
    expect(op.newValue).toEqual({ tag: null, fields: null });
    expect(op.summary).toBe('You untagged "Return the library books" from #task');

    const undo = nb.undoOp(op.id);
    expect(undo.revertOf).toBe(op.id);
    expect(nb.getEntity('task-library')).toMatchObject({ tag: 'task', fields: before.fields });
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'task-library')?.tag).toBe('task');
  });

  it('savePage retags with merged fields and carries old and new field maps in the op', () => {
    nb.ensureTag('spark');
    nb.updateTagSchema('spark', [
      { key: 'status', label: 'Status', type: 'choice', options: ['Open', 'Done'] },
      { key: 'effort', label: 'Effort', type: 'number' },
    ]);
    const before = nb.getEntity('task-library')!;
    const blocks = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    blocks.find((block) => block.id === 'task-library')!.tag = 'spark';

    const result = nb.savePage('page-today', blocks);
    expect(result.opIds).toHaveLength(1);
    const op = nb.getOp(result.opIds[0])!;
    expect(op).toMatchObject({ action: 'update_block', targetId: 'task-library', field: 'tag' });
    expect(op.oldValue).toEqual({ tag: 'task', fields: before.fields });
    expect(op.newValue).toEqual({ tag: 'spark', fields: { status: 'Done', effort: 0 } });
    expect(op.summary).toBe('You changed task-library from #task to #spark');
    expect(nb.getEntity('task-library')).toMatchObject({ tag: 'spark', fields: { status: 'Done', effort: 0 } });

    nb.undoOp(op.id);
    expect(nb.getEntity('task-library')).toMatchObject({ tag: 'task', fields: before.fields });
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'task-library')?.tag).toBe('task');
  });

  it('applies and describes legacy string and null tag payloads with default fields', () => {
    const legacyInsert = (targetId: string, oldValue: unknown, newValue: unknown): number => {
      const sqlite = new DatabaseSync(file);
      try {
        const result = sqlite
          .prepare(
            `INSERT INTO op_log (ts, actor_kind, actor_name, action, target_table, target_id, field, old_value, new_value, status, batch_id, revert_of)
             VALUES (?, 'human', 'you', 'update_block', 'blocks', ?, 'tag', ?, ?, 'pending', NULL, NULL)`,
          )
          .run(new Date().toISOString(), targetId, JSON.stringify(oldValue), JSON.stringify(newValue));
        return Number(result.lastInsertRowid);
      } finally {
        sqlite.close();
      }
    };

    const legacyId = legacyInsert('task-vet', 'task', 'book');
    expect(nb.getOp(legacyId)?.summary).toBe('You changed task-vet from #task to #book');
    nb.approveOp(legacyId);
    expect(nb.getEntity('task-vet')).toMatchObject({ tag: 'book', fields: { author: '', status: 'Up next', rating: 0 } });
    const legacyUndo = nb.undoOp(legacyId);
    expect(legacyUndo.summary).toBe(`Undo of #${legacyId}: You changed task-vet from #task to #book`);
    expect(nb.getEntity('task-vet')).toMatchObject({ tag: 'task', fields: { status: 'To do', due: '' } });

    const legacyTagId = legacyInsert('b-intro', null, 'task');
    expect(nb.getOp(legacyTagId)?.summary).toContain('You tagged "Rain all morning');
    nb.approveOp(legacyTagId);
    expect(nb.getEntity('b-intro')).toMatchObject({ tag: 'task', fields: { status: 'To do', due: '' } });
    nb.undoOp(legacyTagId);
    expect(nb.getEntity('b-intro')).toBeNull();
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'b-intro')?.tag).toBeNull();
  });

  it('round-trips retagged blocks, entity fields and tag payloads through sync snapshots and undo', () => {
    nb.ensureTag('spark');
    nb.updateTagSchema('spark', [
      { key: 'status', label: 'Status', type: 'choice', options: ['Open', 'Done'] },
      { key: 'effort', label: 'Effort', type: 'number' },
    ]);
    const before = nb.getEntity('task-library')!;
    nb.setBlockTag('task-library', 'spark');
    const tagOp = nb.listOps()[0];
    const snapshot = nb.exportSyncSnapshot('retag-sync');
    expect(snapshot.tags.find((tag) => tag.name === 'spark')?.fields).toHaveLength(2);
    expect(snapshot.blocks.find((block) => block.id === 'task-library')?.tag).toBe('spark');
    expect(snapshot.entities.find((entity) => entity.id === 'task-library')).toMatchObject({
      tag: 'spark',
      fields: { status: 'Done', effort: 0 },
    });
    const snapshotOp = snapshot.opLog.find((op) => op.id === tagOp.id);
    expect(snapshotOp?.oldValue).toEqual({ tag: 'task', fields: before.fields });
    expect(snapshotOp?.newValue).toEqual({ tag: 'spark', fields: { status: 'Done', effort: 0 } });

    const other = Notebook.open(path.join(dir, 'Other.sqlite'));
    try {
      other.importSyncSnapshot(JSON.parse(JSON.stringify(snapshot)), 'retag-sync');
      expect(other.getEntity('task-library')).toMatchObject({ tag: 'spark', fields: { status: 'Done', effort: 0 } });
      expect(other.getPage('page-today').blocks.find((block) => block.id === 'task-library')?.tag).toBe('spark');
      expect(other.getOp(tagOp.id)?.summary).toBe('You changed task-library from #task to #spark');
      other.undoOp(tagOp.id);
      expect(other.getEntity('task-library')).toMatchObject({ tag: 'task', fields: before.fields });
      expect(other.getPage('page-today').blocks.find((block) => block.id === 'task-library')?.tag).toBe('task');
    } finally {
      other.close();
    }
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

  it('deletes a parent and its children as one op and undo restores the whole subtree with fields', () => {
    const blocks = nb
      .getPage('page-today')
      .blocks.filter((b) => b.id !== 'book-hobbit' && b.id !== 'b-hobbit-note')
      .map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    nb.savePage('page-today', blocks);
    expect(nb.getEntity('book-hobbit')).toBeNull();
    expect(nb.getEntity('b-hobbit-note')).toBeNull(); // child gone too
    const deleteOps = nb.listOps().filter((op) => op.action === 'delete_block');
    expect(deleteOps.length).toBe(1);
    const deleteHobbit = deleteOps.find((op) => op.targetId === 'book-hobbit')!;
    expect((deleteHobbit.oldValue as { blocks?: Array<{ id: string }> }).blocks?.map((block) => block.id)).toEqual([
      'b-hobbit-note',
    ]);
    expect(deleteHobbit.summary).toContain('You deleted #book "The Hobbit" and 1 descendant block');
    nb.undoOp(deleteHobbit.id);
    expect(nb.getEntity('book-hobbit')?.fields).toMatchObject({ author: 'J. R. R. Tolkien', status: 'Up next', rating: 4 });
    expect(nb.getPage('page-today').blocks.find((b) => b.id === 'book-hobbit')?.tag).toBe('book');
    const restoredNote = nb.getPage('page-today').blocks.find((b) => b.id === 'b-hobbit-note');
    expect(restoredNote?.text).toContain('Chapter 3');
    expect(restoredNote?.depth).toBe(1);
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

describe('page hierarchy: nesting, sibling order and move ops', () => {
  it('returns parentId, appends children among siblings, and records parentId in create_page snapshots', () => {
    expect(nb.listPages().every((page) => page.parentId === null)).toBe(true);
    const first = nb.createPage('Nested one', 'page-today');
    expect(first).toMatchObject({ title: 'Nested one', parentId: 'page-today', position: 0 });
    const second = nb.createPage('Nested two', 'page-today');
    expect(second).toMatchObject({ parentId: 'page-today', position: 1 });
    const root = nb.createPage('Another root');
    expect(root).toMatchObject({ parentId: null, position: 2 });
    expect(nb.getPage(first.id).page.parentId).toBe('page-today');
    const createOp = nb.listOps().find((op) => op.action === 'create_page' && op.targetId === first.id)!;
    const snapshot = createOp.newValue as { parentId: string | null; page: { parentId: string | null; text: string } };
    expect(snapshot.parentId).toBe('page-today');
    expect(snapshot.page.parentId).toBeNull();
    expect(snapshot.page.text).toBe('Nested one');
    expect(nb.listPages().find((page) => page.id === second.id)?.parentId).toBe('page-today');
  });

  it('rejects missing, non-page, self and descendant parents without writing ops', () => {
    const parent = nb.createPage('Parent page');
    const child = nb.createPage('Child page', parent.id);
    const before = nb.listOps(5000).length;
    expect(() => nb.createPage('Bad child', 'b-intro')).toThrow(/Parent is not a page/);
    expect(() => nb.createPage('Bad child', 'no-such-page')).toThrow(/Parent page not found/);
    expect(() => nb.setPageParent(parent.id, parent.id)).toThrow(/own parent/);
    expect(() => nb.setPageParent(parent.id, 'no-such-page')).toThrow(/Parent page not found/);
    expect(() => nb.setPageParent(parent.id, 'b-intro')).toThrow(/Parent is not a page/);
    expect(() => nb.setPageParent('no-such-page', null)).toThrow(/Page not found/);
    expect(() => nb.setPageParent(parent.id, child.id)).toThrow(/descendant/);
    expect(nb.listOps(5000).length).toBe(before);
    const unchanged = nb.setPageParent(child.id, parent.id);
    expect(unchanged).toEqual(nb.listPages().find((page) => page.id === child.id));
    expect(nb.listOps(5000).length).toBe(before);
  });

  it('reparents to the end of new siblings, swaps adjacent siblings and undoes moves', () => {
    const a = nb.createPage('Alpha');
    const b = nb.createPage('Beta');
    const c = nb.createPage('Gamma');
    expect(nb.setPageParent(b.id, a.id)).toMatchObject({ parentId: a.id, position: 0 });
    expect(nb.setPageParent(c.id, a.id)).toMatchObject({ parentId: a.id, position: 1 });
    const children = () =>
      nb
        .listPages()
        .filter((page) => page.parentId === a.id)
        .sort((x, y) => x.position - y.position || x.id.localeCompare(y.id))
        .map((page) => page.id);
    const beforeNoop = nb.listOps(5000).length;
    expect(nb.movePage(b.id, 'up')).toEqual(nb.listPages().find((page) => page.id === b.id));
    expect(nb.movePage(c.id, 'down')).toEqual(nb.listPages().find((page) => page.id === c.id));
    expect(nb.listOps(5000).length).toBe(beforeNoop);
    expect(children()).toEqual([b.id, c.id]);
    expect(nb.movePage(c.id, 'up')).toMatchObject({ id: c.id, parentId: a.id, position: 0 });
    expect(children()).toEqual([c.id, b.id]);
    const reorderOp = nb.listOps().find((op) => op.action === 'move_page' && op.targetId === c.id)!;
    expect(reorderOp.summary).toBe('You moved page "Gamma" up');
    nb.undoOp(reorderOp.id);
    expect(children()).toEqual([b.id, c.id]);
    expect(nb.movePage(b.id, 'down')).toMatchObject({ position: 1 });
    expect(children()).toEqual([c.id, b.id]);
    expect(nb.movePage(b.id, 'up')).toMatchObject({ position: 0 });
    expect(children()).toEqual([b.id, c.id]);
    const movedToRoot = nb.setPageParent(b.id, null);
    expect(movedToRoot).toMatchObject({ parentId: null, position: 3 });
    expect(movedToRoot.title).toBe('Beta');
    const rootMoveOp = nb
      .listOps()
      .find(
        (op) =>
          op.action === 'move_page' &&
          op.targetId === b.id &&
          (op.newValue as { parentId: string | null }).parentId === null,
      )!;
    expect(rootMoveOp.summary).toBe('You moved page "Beta" to top level');
    nb.undoOp(rootMoveOp.id);
    expect(nb.listPages().find((page) => page.id === b.id)).toMatchObject({ parentId: a.id, position: 0 });
  });

  it('rejects deleting or undoing creation of a page that still has child pages', () => {
    const parent = nb.createPage('Parent page');
    const child = nb.createPage('Child page', parent.id);
    const before = nb.listOps(5000).length;
    expect(() => nb.deletePage(parent.id)).toThrow(/child pages/);
    expect(nb.listPages().some((page) => page.id === parent.id)).toBe(true);
    expect(nb.listTrash()).toEqual([]);
    expect(nb.listOps(5000).length).toBe(before);
    const parentCreate = nb.listOps().find((op) => op.action === 'create_page' && op.targetId === parent.id)!;
    expect(() => nb.undoOp(parentCreate.id)).toThrow(/child pages/);
    expect(nb.listPages().some((page) => page.id === parent.id)).toBe(true);
    expect(nb.getOp(parentCreate.id)?.status).toBe('applied');
    nb.setPageParent(child.id, null);
    expect(nb.deletePage(parent.id).parentId).toBeNull();
  });
});

describe('deleted-page trash content', () => {
  it('stores a full snapshot and restore brings back blocks, entities, queries, attachments and mentions', () => {
    const parent = nb.createPage('Restore parent');
    const child = nb.createPage('Restore child', parent.id);
    const querySpec = JSON.stringify({ version: 1, tag: 'book', filter: 'Tolkien', sort: 'name', direction: 'asc', limit: 10 });
    const attachment = attachmentText({
      version: 1,
      fileName: 'restore.txt',
      mimeType: 'text/plain',
      data: Buffer.from('restore me').toString('base64'),
    });
    nb.savePage(child.id, [
      { id: 'c-heading', kind: 'heading', text: 'Restore heading', tag: null, depth: 0 },
      { id: 'c-note', kind: 'paragraph', text: 'Nested child paragraph', tag: null, depth: 1 },
      { id: 'c-entity', kind: 'bullet', text: 'Restorable Book', tag: 'book', depth: 0 },
      { id: 'c-mention', kind: 'paragraph', text: 'See @[page:page-reading] and @[entity:book-hobbit]', tag: null, depth: 0 },
      { id: 'c-query', kind: 'query', text: querySpec, tag: null, depth: 0 },
      { id: 'c-attach', kind: 'attachment', text: attachment, tag: null, depth: 0 },
    ]);
    nb.updateEntityFields('c-entity', { author: 'Restore Author', status: 'Reading', rating: 5 });
    const blocksBefore = JSON.stringify(nb.getPage(child.id).blocks);
    const entityBefore = nb.getEntity('c-entity');
    const outgoingBefore = nb.getPageLinks(child.id).outgoing;
    nb.deletePage(child.id);
    expect(nb.listPages().some((page) => page.id === child.id)).toBe(false);
    const deleteOp = nb.listOps().find((op) => op.action === 'delete_page' && op.targetId === child.id)!;
    const entry = nb.listTrash().find((candidate) => candidate.pageId === child.id)!;
    expect(entry.title).toBe('Restore child');
    expect(Object.keys(entry).sort()).toEqual(['deletedAt', 'pageId', 'title']);
    expect('snapshot' in (entry as unknown as Record<string, unknown>)).toBe(false);
    const raw = new DatabaseSync(file);
    const stored = raw
      .prepare('SELECT title, snapshot_json FROM trash_pages WHERE page_id = ?')
      .get(child.id) as { title: string; snapshot_json: string };
    expect(raw.prepare("SELECT value FROM sync_state WHERE key = 'trash.pages'").get()).toBeUndefined();
    raw.close();
    expect(stored.title).toBe('Restore child');
    const storedSnapshot = JSON.parse(stored.snapshot_json) as {
      parentId: string;
      blocks: Array<{ id: string }>;
    };
    expect(storedSnapshot.parentId).toBe(parent.id);
    expect(storedSnapshot.blocks.some((block) => block.id === 'c-entity')).toBe(true);
    const later = nb.updateEntityFields('book-hobbit', { rating: 2 });
    nb.undoOp(later.opIds[0]);
    expect(nb.listTrash().some((candidate) => candidate.pageId === child.id)).toBe(true);
    const restored = nb.restoreTrashPage(child.id);
    expect(restored).toMatchObject({ id: child.id, title: 'Restore child', parentId: parent.id });
    expect(nb.listTrash()).toEqual([]);
    expect(JSON.stringify(nb.getPage(child.id).blocks)).toBe(blocksBefore);
    expect(nb.getEntity('c-entity')).toEqual(entityBefore);
    expect(nb.getPageLinks(child.id).outgoing).toEqual(outgoingBefore);
    expect(nb.getPageLinks('page-reading').backlinks.some((backlink) => backlink.pageId === child.id && backlink.blockId === 'c-mention')).toBe(true);
    const restoreOp = nb
      .listOps()
      .find((op) => op.action === 'restore_trash_page' && op.targetId === child.id && op.id > deleteOp.id)!;
    expect((restoreOp.oldValue as { snapshot: { parentId: string | null } }).snapshot.parentId).toBe(parent.id);
    expect(restoreOp.summary).toBe('You restored page "Restore child" from trash');
    nb.undoOp(restoreOp.id);
    expect(nb.listPages().some((page) => page.id === child.id)).toBe(false);
    expect(nb.listTrash()).toEqual([
      { pageId: child.id, title: 'Restore child', deletedAt: entry.deletedAt },
    ]);
    nb.redoOp(nb.listOps().find((op) => op.revertOf === restoreOp.id)!.id);
    expect(nb.listPages().some((page) => page.id === child.id)).toBe(true);
    expect(nb.listTrash()).toEqual([]);
  });

  it('replaces re-deleted entries, removes trash on History undo, logs purge and includes trash in sync and export', async () => {
    const page = nb.createPage('Trash temp');
    nb.savePage(page.id, [{ id: 'trash-temp-text', kind: 'paragraph', text: 'Trash content', tag: null, depth: 0 }]);
    nb.deletePage(page.id);
    const firstEntry = nb.listTrash()[0];
    expect(nb.getSyncStateValues()['trash.pages']).toBeUndefined();
    const syncSnapshot = nb.exportSyncSnapshot('local-trash');
    expect(syncSnapshot.trash?.map((entry) => entry.pageId)).toEqual([page.id]);
    expect(syncSnapshot.trash?.[0].snapshot.blocks.some((block) => block.id === 'trash-temp-text')).toBe(true);
    const exported = JSON.parse(nb.exportJSON());
    expect(exported.trash.map((entry: { pageId: string }) => entry.pageId)).toEqual([page.id]);
    expect(exported.trash[0].snapshot.page.text).toBe('Trash temp');
    expect(exported.pages.some((candidate: { id: string }) => candidate.id === page.id)).toBe(false);
    const firstDeleteOp = nb.listOps().find((op) => op.action === 'delete_page' && op.targetId === page.id)!;
    nb.undoOp(firstDeleteOp.id);
    expect(nb.listPages().some((candidate) => candidate.id === page.id)).toBe(true);
    expect(nb.listTrash()).toEqual([]);
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        nb.deletePage(page.id);
        const trash = nb.listTrash();
        expect(trash.filter((entry) => entry.pageId === page.id)).toHaveLength(1);
        expect(trash[0].deletedAt > firstEntry.deletedAt).toBe(true);
        nb.restoreTrashPage(page.id);
        expect(nb.listTrash()).toEqual([]);
        nb.deletePage(page.id);
        const deleteAgainOp = nb.listOps().find((op) => op.action === 'delete_page' && op.targetId === page.id)!;
        nb.undoOp(deleteAgainOp.id);
        expect(nb.listTrash()).toEqual([]);
        expect(nb.listPages().some((candidate) => candidate.id === page.id)).toBe(true);
        nb.deletePage(page.id);
        nb.purgeTrashPage(page.id);
        expect(nb.listTrash()).toEqual([]);
        expect(nb.listPages().some((candidate) => candidate.id === page.id)).toBe(false);
        expect(() => nb.purgeTrashPage(page.id)).toThrow(/Trash entry not found/);
        expect(nb.getSyncStateValues()['trash.pages']).toBeUndefined();
        const purgeOp = nb.listOps().find((op) => op.action === 'purge_trash_page' && op.targetId === page.id);
        expect(purgeOp?.summary).toBe('You permanently deleted page "Trash temp" from trash');
        nb.undoOp(purgeOp!.id);
        expect(nb.listTrash().map((entry) => entry.pageId)).toEqual([page.id]);
        nb.redoOp(nb.listOps().find((op) => op.revertOf === purgeOp!.id)!.id);
        expect(nb.listTrash()).toEqual([]);
        resolve();
      }, 10);
    });
  });

  it('includes parentId in export and sync snapshots and imports older snapshots without parentId as null', () => {
    const child = nb.createPage('Nested export', 'page-today');
    const json = JSON.parse(nb.exportJSON());
    expect(json.pages.find((page: { id: string }) => page.id === child.id).parentId).toBe('page-today');
    expect(json.pages.find((page: { id: string }) => page.id === 'page-today').parentId).toBeNull();
    const snapshot = nb.exportSyncSnapshot('parent-export');
    expect(snapshot.pages.find((page) => page.id === child.id)).toMatchObject({
      title: 'Nested export',
      position: 0,
      parentId: 'page-today',
    });
    expect(snapshot.pages.find((page) => page.id === 'page-reading')?.parentId).toBeNull();
    expect(snapshot.pages).toEqual(nb.listPages());
    const legacy = JSON.parse(JSON.stringify(snapshot)) as { pages: Array<Record<string, unknown>> };
    for (const page of legacy.pages) delete page.parentId;
    nb.importSyncSnapshot(legacy, 'parent-export');
    expect(nb.listPages().every((page) => page.parentId === null)).toBe(true);
    expect(nb.listPages().some((page) => page.id === child.id)).toBe(true);
    nb.importSyncSnapshot(JSON.parse(JSON.stringify(snapshot)), 'parent-export');
    expect(nb.listPages().find((page) => page.id === child.id)?.parentId).toBe('page-today');
  });

  it('keeps block-tree search, links and entity page targeting with nested pages', () => {
    const parent = nb.createPage('Tree parent');
    const child = nb.createPage('Tree child', parent.id);
    nb.savePage(child.id, [
      { id: 'hierarchy-text', kind: 'paragraph', text: 'Hierarchy unique block text', tag: null, depth: 0 },
      { id: 'hierarchy-entity', kind: 'bullet', text: 'Hierarchy Unique Book', tag: 'book', depth: 0 },
      { id: 'hierarchy-mention', kind: 'paragraph', text: 'Links to @[page:page-reading]', tag: null, depth: 0 },
    ]);
    expect(nb.search('Hierarchy unique block text').find((hit) => hit.id === 'hierarchy-text')?.pageId).toBe(child.id);
    expect(nb.search('Hierarchy Unique Book').find((hit) => hit.id === 'hierarchy-entity')?.pageId).toBe(child.id);
    expect(nb.getEntity('hierarchy-entity')?.pageId).toBe(child.id);
    expect(nb.getPageLinks(child.id).outgoing).toContainEqual({
      kind: 'page',
      id: 'page-reading',
      label: 'Reading list',
      exists: true,
    });
    expect(
      nb
        .getPageLinks('page-reading')
        .backlinks.some((backlink) => backlink.pageId === child.id && backlink.blockId === 'hierarchy-mention'),
    ).toBe(true);
    expect(nb.getPage(parent.id).blocks.some((block) => block.id.startsWith('hierarchy-'))).toBe(false);
  });
});

describe('schema migration: page_parent_id on an existing database', () => {
  it('adds the column to an old blocks table and defaults existing pages to parentId null', () => {
    const legacyDir = mkdtempSync(path.join(tmpdir(), 'endpaper-migrate-'));
    const legacyFile = path.join(legacyDir, 'Legacy.sqlite');
    try {
      const legacy = new DatabaseSync(legacyFile);
      legacy.exec(`
        CREATE TABLE blocks (
          id TEXT PRIMARY KEY,
          parent_id TEXT REFERENCES blocks(id) ON DELETE CASCADE,
          position INTEGER NOT NULL,
          kind TEXT NOT NULL,
          text TEXT NOT NULL DEFAULT '',
          tag TEXT
        );
        INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES ('legacy-page', NULL, 0, 'page', 'Legacy page', NULL);
        INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES ('legacy-child', 'legacy-page', 0, 'paragraph', 'Legacy text', NULL);
      `);
      legacy.close();
      const migrated = Notebook.open(legacyFile);
      try {
        expect(migrated.listPages()).toEqual([{ id: 'legacy-page', title: 'Legacy page', position: 0, parentId: null }]);
        expect(migrated.getPage('legacy-page').blocks.map((block) => block.text)).toEqual(['Legacy text']);
      } finally {
        migrated.close();
      }
      const check = new DatabaseSync(legacyFile);
      const columns = check.prepare('PRAGMA table_info(blocks)').all().map((row) => (row as { name: string }).name);
      check.close();
      expect(columns).toContain('page_parent_id');
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});

describe('tag management: rename, appearance, delete and undo', () => {
  it('exports palettes that cover seeded tags, empty tags and legacy custom tags', () => {
    expect(TAG_ICONS).toEqual(['tag', 'book', 'check', 'project', 'star', 'flag']);
    expect(TAG_COLORS).toEqual(['gray', 'green', 'blue', 'orange', 'red', 'purple']);
    for (const tag of nb.listTags()) {
      expect(TAG_ICONS).toContain(tag.icon);
      expect(TAG_COLORS).toContain(tag.color);
    }
    const custom = nb.ensureTag('spark');
    expect(custom).toEqual({ name: 'spark', icon: 'tag', color: 'gray', fields: [] });
    expect(TAG_ICONS).toContain(custom.icon);
    expect(TAG_COLORS).toContain(custom.color);
  });

  it('renames a tag across tags, blocks, entities and inline query specs and undoes all references', () => {
    nb.ensureTag('idea');
    nb.updateTagSchema('idea', [
      { key: 'status', label: 'Status', type: 'choice', options: ['Open', 'Done'] },
      { key: 'effort', label: 'Effort', type: 'number' },
    ]);
    const page = nb.createPage('Tag rename page');
    const queryText = JSON.stringify({
      version: 1,
      tag: 'idea',
      filter: 'alpha',
      sort: 'effort',
      direction: 'desc',
      limit: 3,
    });
    nb.savePage(page.id, [
      { id: 'rename-idea-1', kind: 'paragraph', text: 'Alpha idea', tag: 'idea', depth: 0 },
      { id: 'rename-idea-2', kind: 'bullet', text: 'Beta idea', tag: 'idea', depth: 0 },
      { id: 'rename-query', kind: 'query', text: queryText, tag: null, depth: 0 },
    ]);
    nb.updateEntityFields('rename-idea-1', { status: 'Done', effort: 7 });
    const fieldsBefore = nb.getTag('idea')!.fields;
    const fieldsBeforeValue = nb.getEntity('rename-idea-1')!.fields;

    const renamed = nb.renameTag('idea', ' #Spark-Plan ');
    expect(renamed.name).toBe('spark-plan');
    expect(renamed.fields).toEqual(fieldsBefore);
    expect(renamed.icon).toBe('tag');
    expect(renamed.color).toBe('gray');
    expect(nb.getTag('idea')).toBeNull();
    expect(nb.listTags().map((tag) => tag.name)).toEqual(['book', 'project', 'spark-plan', 'task']);
    expect(nb.listEntities({ tag: 'idea' })).toEqual([]);
    expect(nb.listEntities({ tag: 'spark-plan' })).toHaveLength(2);

    const blocks = nb.getPage(page.id).blocks;
    expect(blocks.find((block) => block.id === 'rename-idea-1')).toMatchObject({
      text: 'Alpha idea',
      tag: 'spark-plan',
    });
    expect(blocks.find((block) => block.id === 'rename-idea-2')).toMatchObject({
      text: 'Beta idea',
      tag: 'spark-plan',
    });
    const query = blocks.find((block) => block.id === 'rename-query')!;
    expect(JSON.parse(query.text)).toEqual({
      version: 1,
      tag: 'spark-plan',
      filter: 'alpha',
      sort: 'effort',
      direction: 'desc',
      limit: 3,
    });
    expect(nb.getEntity('rename-idea-1')).toMatchObject({
      tag: 'spark-plan',
      name: 'Alpha idea',
      fields: fieldsBeforeValue,
    });
    const spec = parseInlineQuery(query.text)!;
    expect(runInlineQuery(spec, nb.listEntities({ limit: 100000 }), nb.listTags()).map((entity) => entity.id)).toEqual([
      'rename-idea-1',
    ]);

    const op = nb.listOps()[0];
    expect(op.action).toBe('rename_tag');
    expect(op.targetTable).toBe('tags');
    expect(op.targetId).toBe('idea');
    expect(op.oldValue).toMatchObject({
      name: 'idea',
      blocks: ['rename-idea-1', 'rename-idea-2'],
      entities: ['rename-idea-1', 'rename-idea-2'],
      queryBlocks: ['rename-query'],
    });
    expect(op.newValue).toMatchObject({ name: 'spark-plan' });
    expect(op.summary).toBe('You renamed tag #idea to #spark-plan');

    const inspect = new DatabaseSync(file);
    try {
      const tagCount = inspect.prepare("SELECT COUNT(*) AS n FROM tags WHERE name = 'idea'").get() as { n: number };
      const blockCount = inspect.prepare("SELECT COUNT(*) AS n FROM blocks WHERE tag = 'idea'").get() as { n: number };
      const entityCount = inspect.prepare("SELECT COUNT(*) AS n FROM entities WHERE tag = 'idea'").get() as { n: number };
      expect(Number(tagCount.n) + Number(blockCount.n) + Number(entityCount.n)).toBe(0);
    } finally {
      inspect.close();
    }

    const undo = nb.undoOp(op.id);
    expect(undo.revertOf).toBe(op.id);
    expect(undo.summary.startsWith(`Undo of #${op.id}:`)).toBe(true);
    expect(nb.getTag('spark-plan')).toBeNull();
    expect(nb.getTag('idea')).toMatchObject({ name: 'idea', fields: fieldsBefore });
    expect(nb.getPage(page.id).blocks.find((block) => block.id === 'rename-idea-1')).toMatchObject({
      tag: 'idea',
      text: 'Alpha idea',
    });
    expect(JSON.parse(nb.getPage(page.id).blocks.find((block) => block.id === 'rename-query')!.text).tag).toBe('idea');
    expect(nb.getEntity('rename-idea-1')).toMatchObject({ tag: 'idea', fields: fieldsBeforeValue });
    expect(nb.getOp(op.id)?.status).toBe('reverted');
  });

  it('rejects invalid, empty, missing and duplicate rename targets without writing ops', () => {
    nb.ensureTag('idea');
    const revision = nb.getRevision();
    expect(() => nb.renameTag('idea', '   ')).toThrow('Tag name is required');
    expect(() => nb.renameTag('idea', 'bad name')).toThrow(/Invalid tag name/);
    expect(() => nb.renameTag('ghost', 'spirit')).toThrow(/Tag not found: #ghost/);
    expect(() => nb.renameTag('idea', 'book')).toThrow(/A tag named #book already exists/);
    expect(nb.renameTag('idea', 'IDEA')).toEqual({ name: 'idea', icon: 'tag', color: 'gray', fields: [] });
    expect(nb.getRevision()).toBe(revision);
    expect(nb.getTag('book')?.fields).toHaveLength(3);
    expect(nb.getTag('idea')).not.toBeNull();
    expect(() => nb.deleteTag('ghost')).toThrow(/Tag not found: #ghost/);
    expect(nb.getRevision()).toBe(revision);
  });

  it('updates only tag icon and color, validates palettes, skips no-op writes and undoes', () => {
    nb.ensureTag('idea');
    nb.updateTagSchema('idea', [
      { key: 'status', label: 'Status', type: 'choice', options: ['Open', 'Done'] },
      { key: 'effort', label: 'Effort', type: 'number' },
    ]);
    const page = nb.createPage('Tag meta page');
    nb.savePage(page.id, [{ id: 'meta-idea', kind: 'paragraph', text: 'Meta idea', tag: 'idea', depth: 0 }]);
    nb.updateEntityFields('meta-idea', { status: 'Done', effort: 3 });
    const tagBefore = nb.getTag('idea')!;
    const entityBefore = nb.getEntity('meta-idea')!;
    const revisionBefore = nb.getRevision();

    expect(nb.updateTagMeta('idea', { icon: tagBefore.icon, color: tagBefore.color })).toEqual(tagBefore);
    expect(nb.getRevision()).toBe(revisionBefore);
    expect(() => nb.updateTagMeta('idea', { icon: 'rocket', color: 'red' })).toThrow(/Invalid tag icon/);
    expect(() => nb.updateTagMeta('idea', { icon: 'star', color: 'chartreuse' })).toThrow(/Invalid tag color/);
    expect(nb.getTag('idea')).toEqual(tagBefore);
    expect(nb.getRevision()).toBe(revisionBefore);

    const updated = nb.updateTagMeta('idea', { icon: 'star', color: 'red' });
    expect(updated).toEqual({ ...tagBefore, icon: 'star', color: 'red' });
    expect(nb.getTag('idea')?.fields).toEqual(tagBefore.fields);
    expect(nb.getEntity('meta-idea')?.fields).toEqual(entityBefore.fields);
    const op = nb.listOps()[0];
    expect(op.action).toBe('update_tag_meta');
    expect(op.targetTable).toBe('tags');
    expect(op.targetId).toBe('idea');
    expect(op.oldValue).toEqual({ icon: tagBefore.icon, color: tagBefore.color });
    expect(op.newValue).toEqual({ icon: 'star', color: 'red' });
    expect(op.summary).toBe('You changed #idea icon from tag to star and color from gray to red');

    const undo = nb.undoOp(op.id);
    expect(undo.summary.startsWith(`Undo of #${op.id}:`)).toBe(true);
    expect(nb.getTag('idea')).toEqual(tagBefore);
    expect(nb.getEntity('meta-idea')?.fields).toEqual(entityBefore.fields);

    nb.ensureTag('other');
    nb.updateTagMeta('other', { icon: 'star', color: 'purple' });
    nb.updateTagMeta('other', { icon: 'star', color: 'red' });
    expect(nb.listOps()[0].summary).toBe('You changed #other color from purple to red');
  });

  it('deletes a tag, clears block tags, removes entity rows, keeps blocks and restores fields on undo', () => {
    nb.ensureTag('idea');
    nb.updateTagSchema('idea', [
      { key: 'status', label: 'Status', type: 'choice', options: ['Open', 'Done'] },
      { key: 'effort', label: 'Effort', type: 'number' },
    ]);
    const page = nb.createPage('Tag delete page');
    const queryText = JSON.stringify({
      version: 1,
      tag: 'idea',
      filter: '',
      sort: 'name',
      direction: 'asc',
      limit: 10,
    });
    nb.savePage(page.id, [
      { id: 'delete-idea-1', kind: 'paragraph', text: 'First idea', tag: 'idea', depth: 0 },
      { id: 'delete-idea-2', kind: 'bullet', text: 'Second idea', tag: 'idea', depth: 0 },
      { id: 'delete-plain', kind: 'paragraph', text: 'Plain text', tag: null, depth: 0 },
      { id: 'delete-query', kind: 'query', text: queryText, tag: null, depth: 0 },
    ]);
    nb.updateEntityFields('delete-idea-1', { status: 'Done', effort: 5 });
    const tagBefore = nb.getTag('idea')!;
    const entityBefore = nb.getEntity('delete-idea-1')!;

    nb.deleteTag('idea');
    expect(nb.getTag('idea')).toBeNull();
    expect(nb.listTags().map((tag) => tag.name)).toEqual(['book', 'project', 'task']);
    expect(nb.listEntities({ tag: 'idea' })).toEqual([]);
    expect(nb.listEntities({ limit: 100000 }).some((entity) => entity.id === 'delete-idea-1')).toBe(false);
    const blocksAfter = nb.getPage(page.id).blocks;
    expect(blocksAfter).toHaveLength(4);
    expect(blocksAfter.find((block) => block.id === 'delete-idea-1')).toMatchObject({ text: 'First idea', tag: null });
    expect(blocksAfter.find((block) => block.id === 'delete-idea-2')).toMatchObject({ text: 'Second idea', tag: null });
    expect(blocksAfter.find((block) => block.id === 'delete-plain')?.text).toBe('Plain text');
    expect(blocksAfter.find((block) => block.id === 'delete-query')?.text).toBe(queryText);
    const spec = parseInlineQuery(queryText)!;
    expect(runInlineQuery(spec, nb.listEntities({ limit: 100000 }), nb.listTags())).toEqual([]);

    const op = nb.listOps()[0];
    expect(op.action).toBe('delete_tag');
    expect(op.targetTable).toBe('tags');
    expect(op.targetId).toBe('idea');
    expect(op.summary).toBe('You deleted tag #idea with 2 blocks and 2 entities');
    const snapshot = op.oldValue as {
      tag: typeof tagBefore;
      blocks: Array<{ id: string; tag: string | null }>;
      entities: Array<{ id: string; tag: string; fields: Record<string, unknown> }>;
    };
    expect(snapshot.tag).toEqual(tagBefore);
    expect(snapshot.blocks.map((block) => block.id)).toEqual(['delete-idea-1', 'delete-idea-2']);
    expect(snapshot.entities.find((entity) => entity.id === 'delete-idea-1')).toEqual({
      id: 'delete-idea-1',
      tag: 'idea',
      fields: entityBefore.fields,
    });
    const inspect = new DatabaseSync(file);
    try {
      const entityCount = inspect.prepare("SELECT COUNT(*) AS n FROM entities WHERE tag = 'idea'").get() as { n: number };
      const tagCount = inspect.prepare("SELECT COUNT(*) AS n FROM tags WHERE name = 'idea'").get() as { n: number };
      expect(Number(entityCount.n) + Number(tagCount.n)).toBe(0);
    } finally {
      inspect.close();
    }

    const undo = nb.undoOp(op.id);
    expect(undo.revertOf).toBe(op.id);
    expect(nb.getTag('idea')).toEqual(tagBefore);
    expect(nb.getPage(page.id).blocks.find((block) => block.id === 'delete-idea-1')).toMatchObject({
      tag: 'idea',
      text: 'First idea',
    });
    expect(nb.getEntity('delete-idea-1')?.fields).toEqual(entityBefore.fields);
    expect(nb.getEntity('delete-idea-2')?.tag).toBe('idea');
    expect(runInlineQuery(spec, nb.listEntities({ limit: 100000 }), nb.listTags()).map((entity) => entity.id)).toEqual([
      'delete-idea-1',
      'delete-idea-2',
    ]);
    expect(nb.getOp(op.id)?.status).toBe('reverted');
    expect(() => nb.undoOp(undo.id)).toThrow('An undo change cannot itself be undone');
  });

  it('round-trips renamed tags and deleted tags through sync snapshots', () => {
    nb.ensureTag('idea');
    nb.updateTagSchema('idea', [{ key: 'status', label: 'Status', type: 'choice', options: ['Open', 'Done'] }]);
    const page = nb.createPage('Tag sync page');
    nb.savePage(page.id, [{ id: 'sync-idea', kind: 'paragraph', text: 'Sync idea', tag: 'idea', depth: 0 }]);
    nb.updateEntityFields('sync-idea', { status: 'Done' });
    const renamed = nb.renameTag('idea', 'spark');
    nb.updateTagMeta('spark', { icon: 'flag', color: 'purple' });
    const snapshot = nb.exportSyncSnapshot('tags-sync');
    expect(snapshot.tags.find((tag) => tag.name === 'spark')).toMatchObject({
      icon: 'flag',
      color: 'purple',
      fields: renamed.fields,
    });
    expect(snapshot.blocks.find((block) => block.id === 'sync-idea')?.tag).toBe('spark');
    expect(snapshot.entities.find((entity) => entity.id === 'sync-idea')?.tag).toBe('spark');
    expect(snapshot.opLog.some((op) => op.action === 'rename_tag')).toBe(true);

    const other = Notebook.open(path.join(dir, 'Other.sqlite'));
    try {
      other.importSyncSnapshot(JSON.parse(JSON.stringify(snapshot)), 'tags-sync');
      expect(other.getTag('idea')).toBeNull();
      expect(other.getTag('spark')).toMatchObject({ icon: 'flag', color: 'purple' });
      expect(other.getEntity('sync-idea')).toMatchObject({ tag: 'spark', fields: { status: 'Done' } });
      expect(other.getPage(page.id).blocks.find((block) => block.id === 'sync-idea')?.tag).toBe('spark');
      const renameOp = other.listOps().find((op) => op.action === 'rename_tag')!;
      other.undoOp(renameOp.id);
      expect(other.getTag('idea')).not.toBeNull();
      expect(other.getEntity('sync-idea')?.tag).toBe('idea');

      nb.deleteTag('spark');
      const deleted = nb.exportSyncSnapshot('tags-sync');
      expect(deleted.tags.some((tag) => tag.name === 'spark')).toBe(false);
      expect(deleted.blocks.find((block) => block.id === 'sync-idea')?.tag).toBeNull();
      expect(deleted.entities.some((entity) => entity.id === 'sync-idea')).toBe(false);
      other.importSyncSnapshot(JSON.parse(JSON.stringify(deleted)), 'tags-sync');
      expect(other.getTag('spark')).toBeNull();
      expect(other.getEntity('sync-idea')).toBeNull();
      expect(other.getPage(page.id).blocks.find((block) => block.id === 'sync-idea')?.text).toBe('Sync idea');
      expect(other.listTags().map((tag) => tag.name)).toEqual(['book', 'project', 'task']);
    } finally {
      other.close();
    }
  });
});
