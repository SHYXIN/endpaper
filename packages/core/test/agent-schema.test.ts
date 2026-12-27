import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Notebook, type FieldDef, type TagSchema } from '../src/index.js';

let dir: string;
let file: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-agent-schema-'));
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

function bookFieldsWithoutAuthor(shelfLabel = 'Shelf'): FieldDef[] {
  const fields = nb.getTag('book')!.fields.filter((field) => field.key !== 'author');
  return [...fields, { key: 'shelf', label: shelfLabel, type: 'text', default: 'Unread' }];
}

describe('agent page reads', () => {
  it('returns page content blocks in tree pre-order without the page row', () => {
    const before = nb.getRevision();
    const result = nb.getPageContent('page-today');
    expect(result.page).toEqual({ id: 'page-today', title: 'Thursday, October 22', position: 0, parentId: null });
    expect(result.blocks).toHaveLength(13);
    expect(result.blocks.map((block) => block.id)).toEqual([
      'b-intro',
      'b-reading',
      'book-hobbit',
      'b-hobbit-note',
      'book-secret-garden',
      'b-week',
      'task-vet',
      'task-pie',
      'task-library',
      'b-evening',
      'b-evening-text',
      'project-bakery',
      'b-bakery-note',
    ]);
    expect(result.blocks.some((block) => block.kind === 'page' || block.id === 'page-today')).toBe(false);
    const hobbit = result.blocks.find((block) => block.id === 'book-hobbit')!;
    expect(hobbit).toMatchObject({
      parentId: 'page-today',
      position: 2,
      kind: 'bullet',
      text: 'The Hobbit',
      tag: 'book',
    });
    expect(result.blocks.find((block) => block.id === 'b-hobbit-note')).toMatchObject({
      parentId: 'book-hobbit',
      position: 0,
      kind: 'paragraph',
      tag: null,
    });
    // A child block is listed after its parent and before the next sibling.
    const ids = result.blocks.map((block) => block.id);
    expect(ids.indexOf('b-hobbit-note')).toBe(ids.indexOf('book-hobbit') + 1);
    expect(ids.indexOf('book-secret-garden')).toBeGreaterThan(ids.indexOf('b-hobbit-note'));

    const other = nb.getPageContent('page-reading');
    expect(other.page.title).toBe('Reading list');
    expect(other.blocks.map((block) => block.id)).toEqual(['book-left-hand', 'book-earthsea']);
    expect(other.blocks.every((block) => block.parentId === 'page-reading')).toBe(true);
    expect(nb.getRevision()).toBe(before);
  });

  it('rejects a missing id and a non-page id', () => {
    expect(() => nb.getPageContent('page-missing')).toThrow(/Page not found: page-missing/);
    expect(() => nb.getPageContent('book-hobbit')).toThrow(/Page not found: book-hobbit/);
    expect(nb.getPageContent('page-today').blocks).toHaveLength(13);
  });

  it('lists pages in the canonical page-listing order', () => {
    expect(nb.listPages().map((page) => page.id)).toEqual(['page-today', 'page-reading']);
    const child = nb.createPage('Child page', 'page-reading');
    expect(nb.listPages()).toHaveLength(3);
    expect(nb.listPages()).toContainEqual(child);
    expect(nb.listPages()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'page-today' })]));
    const childBlocks = nb.getPageContent(child.id).blocks;
    expect(childBlocks).toHaveLength(1);
    expect(childBlocks[0]).toMatchObject({ parentId: child.id, position: 0, kind: 'paragraph', text: '', tag: null });
  });
});

describe('agent tag schema writes', () => {
  it('queues an approval schema change without mutating the tag or entities until approved', () => {
    nb.createConnection('claude', 'approval');
    const beforeSchema = nb.getTag('book')!;
    const beforeFields = nb.getEntity('book-hobbit')!.fields;
    const revisionBefore = nb.getRevision();
    const result = nb.agentUpdateTagSchema('claude', 'book', bookFieldsWithoutAuthor());

    expect(result.status).toBe('pending');
    expect(result.opIds).toHaveLength(1);
    expect(result.schema.fields).toEqual(beforeSchema.fields);
    expect(result.pendingSchema?.fields.map((field) => field.key)).toEqual(['status', 'rating', 'shelf']);
    expect(nb.getTag('book')!.fields).toEqual(beforeSchema.fields);
    expect(nb.getEntity('book-hobbit')!.fields).toEqual(beforeFields);
    expect(nb.getRevision()).toBe(revisionBefore + 1);

    const op = nb.getOp(result.opIds[0])!;
    expect(op).toMatchObject({
      action: 'update_tag_schema',
      actorKind: 'agent',
      actorName: 'claude',
      targetTable: 'tags',
      targetId: 'book',
      status: 'pending',
    });
    expect(op.summary).toBe('Agent claude updated the fields of #book (3 to 3 fields)');
    expect((op.oldValue as { fields: FieldDef[] }).fields).toEqual(beforeSchema.fields);
    expect((op.newValue as { fields: FieldDef[] }).fields.map((field) => field.key)).toEqual([
      'status',
      'rating',
      'shelf',
    ]);
    expect(nb.getState().ops.find((entry) => entry.id === op.id)?.actorKind).toBe('agent');
  });

  it('approves, undoes and redoes an agent schema change with exact old entity field maps', () => {
    nb.createConnection('claude', 'approval');
    const beforeSchema = nb.getTag('book')!;
    const beforeFields = nb.getEntity('book-hobbit')!.fields;
    const queued = nb.agentUpdateTagSchema('claude', 'book', bookFieldsWithoutAuthor());
    const opId = queued.opIds[0];

    const approved = nb.approveOp(opId);
    expect(approved.status).toBe('applied');
    const approvedSchema = nb.getTag('book')!;
    expect(approvedSchema.fields.map((field) => field.key)).toEqual(['status', 'rating', 'shelf']);
    expect(nb.getEntity('book-hobbit')!.fields).toEqual({ status: 'Up next', rating: 4, shelf: 'Unread' });
    expect(nb.getEntity('book-hobbit')!.fields.author).toBeUndefined();
    expect(nb.getEntity('book-secret-garden')!.fields).toEqual({ status: 'Up next', rating: 0, shelf: 'Unread' });

    const undo = nb.undoOp(opId);
    expect(undo.revertOf).toBe(opId);
    expect(undo.actorKind).toBe('human');
    expect(undo.summary).toContain(`Undo of #${opId}: Agent claude updated the fields of #book`);
    expect(nb.getTag('book')!.fields).toEqual(beforeSchema.fields);
    expect(nb.getEntity('book-hobbit')!.fields).toEqual(beforeFields);
    expect(nb.getEntity('book-secret-garden')!.fields).toEqual({
      author: 'Frances Hodgson Burnett',
      status: 'Up next',
      rating: 0,
    });

    const redo = nb.redoOp(undo.id);
    expect(redo.redoOf).toBe(undo.id);
    expect(redo.status).toBe('applied');
    expect(nb.getTag('book')!.fields.map((field) => field.key)).toEqual(['status', 'rating', 'shelf']);
    expect(nb.getEntity('book-hobbit')!.fields).toEqual({ status: 'Up next', rating: 4, shelf: 'Unread' });
    const undoRedo = nb.undoOp(redo.id);
    expect(nb.getTag('book')!.fields).toEqual(beforeSchema.fields);
    expect(nb.getEntity('book-hobbit')!.fields).toEqual(beforeFields);
    expect(undoRedo.revertOf).toBe(redo.id);
  });

  it('rejects a pending schema change without mutating tags, entities or its status again', () => {
    nb.createConnection('claude', 'approval');
    const beforeSchema = nb.getTag('book')!;
    const beforeFields = nb.getEntity('book-hobbit')!.fields;
    const queued = nb.agentUpdateTagSchema('claude', 'book', bookFieldsWithoutAuthor());
    const rejected = nb.rejectOp(queued.opIds[0]);
    expect(rejected.status).toBe('rejected');
    expect(nb.getTag('book')!.fields).toEqual(beforeSchema.fields);
    expect(nb.getEntity('book-hobbit')!.fields).toEqual(beforeFields);
    expect(() => nb.approveOp(queued.opIds[0])).toThrow(/rejected/);
    expect(nb.getTag('book')!.fields).toEqual(beforeSchema.fields);
    expect(nb.listOps(500).filter((op) => op.action === 'update_tag_schema')).toHaveLength(1);
  });

  it('applies a direct agent schema change immediately with attribution and undo', () => {
    nb.createConnection('codex', 'direct');
    const beforeSchema = nb.getTag('book')!;
    const beforeFields = nb.getEntity('book-hobbit')!.fields;
    const dispatch = nb.agentUpdateTagSchema('codex', '#BOOK', bookFieldsWithoutAuthor('Shelf mark'));
    expect(dispatch.status).toBe('applied');
    expect(dispatch.opIds).toHaveLength(1);
    expect(dispatch.pendingSchema).toBeUndefined();
    expect(dispatch.schema).toEqual(nb.getTag('book'));
    expect(nb.getTag('book')!.fields.find((field) => field.key === 'shelf')?.label).toBe('Shelf mark');
    expect(nb.getEntity('book-hobbit')!.fields).toEqual({ status: 'Up next', rating: 4, shelf: 'Unread' });
    expect(nb.getOp(dispatch.opIds[0])).toMatchObject({
      action: 'update_tag_schema',
      actorKind: 'agent',
      actorName: 'codex',
      status: 'applied',
    });
    const undo = nb.undoOp(dispatch.opIds[0]);
    expect(nb.getTag('book')!.fields).toEqual(beforeSchema.fields);
    expect(nb.getEntity('book-hobbit')!.fields).toEqual(beforeFields);
    expect(nb.redoOp(undo.id).status).toBe('applied');
    expect(nb.getEntity('book-hobbit')!.fields.shelf).toBe('Unread');
  });

  it('accepts formula, relation and rollup definitions through the agent path', () => {
    nb.createConnection('codex', 'direct');
    const bookSchema: TagSchema = nb.getTag('book')!;
    const bookResult = nb.agentUpdateTagSchema('codex', 'book', [
      ...bookSchema.fields,
      { key: 'doubleRating', label: 'Double rating', type: 'formula', formula: 'rating * 2' },
    ]);
    expect(bookResult.status).toBe('applied');
    expect(bookResult.schema.fields.find((field) => field.key === 'doubleRating')).toEqual({
      key: 'doubleRating',
      label: 'Double rating',
      type: 'formula',
      formula: 'rating * 2',
    });
    expect(nb.getEntity('book-hobbit')!.fields.doubleRating).toBe(8);

    const taskSchema = nb.getTag('task')!;
    const taskResult = nb.agentUpdateTagSchema('codex', 'task', [
      ...taskSchema.fields,
      { key: 'bookLink', label: 'Book', type: 'relation', targetTag: '#BOOK' },
      {
        key: 'linkedRating',
        label: 'Linked rating',
        type: 'rollup',
        rollup: { relationKey: 'bookLink', fieldKey: 'rating', aggregate: 'avg' },
      },
    ]);
    expect(taskResult.status).toBe('applied');
    expect(nb.getTag('task')!.fields.find((field) => field.key === 'bookLink')).toEqual({
      key: 'bookLink',
      label: 'Book',
      type: 'relation',
      targetTag: 'book',
      default: '',
    });
    expect(nb.getTag('task')!.fields.find((field) => field.key === 'linkedRating')?.rollup).toEqual({
      relationKey: 'bookLink',
      fieldKey: 'rating',
      aggregate: 'avg',
    });
    nb.updateEntityFields('task-vet', { bookLink: 'book-hobbit' });
    expect(nb.getEntity('task-vet')!.fields.linkedRating).toBe(4);
    // Computed and relation values still behave like an ordinary human schema edit.
    expect(nb.agentUpdateTagSchema('codex', 'book', bookSchema.fields).status).toBe('applied');
    expect(nb.getTag('book')!.fields).toEqual(bookSchema.fields);
    expect(nb.getTag('task')!.fields.some((field) => field.key === 'linkedRating')).toBe(true);
  });

  it('rejects invalid fields, unknown tags and unknown connections without an op', () => {
    nb.createConnection('claude', 'approval');
    nb.createConnection('codex', 'direct');
    const beforeSchema = nb.getTag('book')!;
    const beforeFields = nb.getEntity('book-hobbit')!.fields;
    const revision = nb.getRevision();
    const ops = nb.listOps(500).length;
    const unchanged = () => {
      expect(nb.getRevision()).toBe(revision);
      expect(nb.listOps(500).length).toBe(ops);
      expect(nb.getTag('book')!.fields).toEqual(beforeSchema.fields);
      expect(nb.getEntity('book-hobbit')!.fields).toEqual(beforeFields);
    };

    expect(() => nb.agentUpdateTagSchema('claude', 'book', 'nope')).toThrow(/Fields must be an array/);
    unchanged();
    expect(() => nb.agentUpdateTagSchema('claude', 'book', [{ key: 'bad key', label: 'Bad', type: 'text' }])).toThrow(
      /must start with a letter/,
    );
    unchanged();
    expect(() =>
      nb.agentUpdateTagSchema('codex', 'book', [
        { key: 'a', label: 'A', type: 'text' },
        { key: 'a', label: 'Again', type: 'text' },
      ]),
    ).toThrow(/Duplicate field key/);
    unchanged();
    expect(() =>
      nb.agentUpdateTagSchema('codex', 'book', [{ key: 'choice', label: 'Choice', type: 'choice' }]),
    ).toThrow(/needs at least one option/);
    unchanged();
    expect(() =>
      nb.agentUpdateTagSchema('claude', 'book', [{ key: 'f', label: 'F', type: 'formula', formula: '1 +' }]),
    ).toThrow(/invalid syntax/i);
    unchanged();
    expect(() =>
      nb.agentUpdateTagSchema('claude', 'book', [{ key: 'rel', label: 'Rel', type: 'relation' }]),
    ).toThrow(/needs a target tag/);
    unchanged();
    expect(() =>
      nb.agentUpdateTagSchema('codex', 'book', [
        {
          key: 'roll',
          label: 'Roll',
          type: 'rollup',
          rollup: { relationKey: 'rel', fieldKey: 'rating', aggregate: 'median' },
        },
      ]),
    ).toThrow(/invalid aggregate/);
    unchanged();
    expect(() => nb.agentUpdateTagSchema('codex', 'ghost', beforeSchema.fields)).toThrow(/Tag not found: #ghost/);
    unchanged();
    expect(() => nb.agentUpdateTagSchema('ghost', 'book', beforeSchema.fields)).toThrow(/not registered/);
    unchanged();
    expect(nb.getOp(1)).toBeNull();
    expect(nb.listOps(500).some((op) => op.action === 'update_tag_schema')).toBe(false);
    expect(nb.listOps(500).some((op) => op.actorKind === 'agent')).toBe(false);
  });

  it('writes no op for an unchanged field list', () => {
    nb.createConnection('claude', 'approval');
    nb.createConnection('codex', 'direct');
    const fields = nb.getTag('book')!.fields;
    const revision = nb.getRevision();
    const approvalNoop = nb.agentUpdateTagSchema('claude', 'book', fields);
    expect(approvalNoop).toMatchObject({ status: 'pending', opIds: [] });
    expect(approvalNoop.schema.fields).toEqual(fields);
    expect(approvalNoop.pendingSchema).toBeUndefined();
    const directNoop = nb.agentUpdateTagSchema('codex', 'book', fields);
    expect(directNoop).toMatchObject({ status: 'applied', opIds: [] });
    expect(nb.getRevision()).toBe(revision);
    expect(nb.listOps(500).some((op) => op.action === 'update_tag_schema')).toBe(false);
  });
});

describe('connection token schema migration', () => {
  it('adds token_hash and its unique index to an older connections table', () => {
    const oldFile = path.join(dir, 'Old.sqlite');
    const old = new DatabaseSync(oldFile);
    old.exec(`CREATE TABLE connections (
      name TEXT PRIMARY KEY,
      policy TEXT NOT NULL DEFAULT 'approval',
      created_at TEXT NOT NULL
    )`);
    old.prepare('INSERT INTO connections (name, policy, created_at) VALUES (?, ?, ?)').run(
      'legacy',
      'approval',
      '2026-01-01T00:00:00.000Z',
    );
    old.close();
    const migrated = Notebook.open(oldFile);
    try {
      const db = new DatabaseSync(oldFile);
      try {
        const columns = db.prepare('PRAGMA table_info(connections)').all().map((row) => (row as { name: string }).name);
        expect(columns).toContain('token_hash');
        const indexes = db.prepare('PRAGMA index_list(connections)').all().map((row) => (row as { name: string }).name);
        expect(indexes).toContain('idx_connections_token_hash');
      } finally {
        db.close();
      }
      expect(migrated.getConnection('legacy')).toMatchObject({ policy: 'approval', hasToken: false });
      const result = migrated.setConnectionToken('legacy');
      expect(migrated.verifyConnectionToken('legacy', result.token)).toBe(true);
      expect(migrated.getConnection('legacy')?.hasToken).toBe(true);
    } finally {
      migrated.close();
    }
  });
});
