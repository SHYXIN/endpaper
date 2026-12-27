import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Notebook,
  type BulkDeleteEntitiesValue,
  type BulkSetTagValue,
  type BulkUpdateFieldValue,
} from '../src/index.js';

const HOBBIT = 'book-hobbit';
const GARDEN = 'book-secret-garden';
const TASK = 'task-vet';

let dir: string;
let file: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-bulk-'));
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

function storedFields(id: string): Record<string, unknown> {
  return nb.getEntity(id)?.fields ?? {};
}

function maxOpId(): number {
  return Math.max(0, ...nb.listOps(5000).map((op) => op.id));
}

function shown(value: unknown): string {
  return typeof value === 'string' ? `"${value}"` : String(value);
}

function addEditableBookFields(): void {
  const book = nb.getTag('book')!;
  nb.updateTagSchema('book', [
    ...book.fields,
    { key: 'pages', label: 'Pages', type: 'number', default: 0 },
    { key: 'owned', label: 'Owned', type: 'checkbox', default: false },
    { key: 'published', label: 'Published', type: 'date' },
    { key: 'nextTask', label: 'Next task', type: 'relation', targetTag: 'task' },
  ]);
}

describe('bulkUpdateField', () => {
  it('sets text, number, choice, rating, checkbox, date and relation fields in one op and one undo restores all old values', () => {
    addEditableBookFields();
    nb.updateEntityFields(HOBBIT, {
      pages: 310,
      owned: false,
      published: '1937-09-21',
      nextTask: 'task-vet',
    });
    nb.updateEntityFields(GARDEN, {
      pages: 250,
      owned: false,
      published: '1911-01-01',
      nextTask: 'task-pie',
    });

    const cases: Array<{ key: string; label: string; value: unknown; old: Record<string, unknown> }> = [
      {
        key: 'author',
        label: 'Author',
        value: 'Both Authors',
        old: { [HOBBIT]: 'J. R. R. Tolkien', [GARDEN]: 'Frances Hodgson Burnett' },
      },
      { key: 'pages', label: 'Pages', value: 500, old: { [HOBBIT]: 310, [GARDEN]: 250 } },
      { key: 'status', label: 'Status', value: 'Reading', old: { [HOBBIT]: 'Up next', [GARDEN]: 'Up next' } },
      { key: 'rating', label: 'Rating', value: 5, old: { [HOBBIT]: 4, [GARDEN]: 0 } },
      { key: 'owned', label: 'Owned', value: true, old: { [HOBBIT]: false, [GARDEN]: false } },
      {
        key: 'published',
        label: 'Published',
        value: '2026-10-22',
        old: { [HOBBIT]: '1937-09-21', [GARDEN]: '1911-01-01' },
      },
      {
        key: 'nextTask',
        label: 'Next task',
        value: 'task-library',
        old: { [HOBBIT]: 'task-vet', [GARDEN]: 'task-pie' },
      },
    ];

    for (const item of cases) {
      const before = nb.getRevision();
      const result = nb.bulkUpdateField([HOBBIT, GARDEN], item.key, item.value);
      expect(result).toEqual({ changed: 2, opIds: [expect.any(Number)] });
      expect(nb.getRevision()).toBe(before + 1);
      expect(nb.listOps(5).filter((op) => op.id > before)).toHaveLength(1);

      const op = nb.getOp(result.opIds[0])!;
      expect(op.action).toBe('bulk_update_field');
      expect(op.status).toBe('applied');
      expect(op.field).toBe(item.key);
      expect(op.targetTable).toBe('entities');
      expect(op.oldValue).toEqual({
        tag: 'book',
        fieldKey: item.key,
        entityIds: [HOBBIT, GARDEN],
        values: item.old,
      } satisfies BulkUpdateFieldValue);
      expect(op.newValue).toEqual({
        tag: 'book',
        fieldKey: item.key,
        entityIds: [HOBBIT, GARDEN],
        values: { [HOBBIT]: item.value, [GARDEN]: item.value },
      } satisfies BulkUpdateFieldValue);
      expect(op.summary).toBe(`You set ${item.label} to ${shown(item.value)} on 2 entities`);

      expect(storedFields(HOBBIT)[item.key]).toEqual(item.value);
      expect(storedFields(GARDEN)[item.key]).toEqual(item.value);

      const undo = nb.undoOp(op.id);
      expect(undo.action).toBe('bulk_update_field');
      expect(undo.revertOf).toBe(op.id);
      expect(undo.status).toBe('applied');
      expect(undo.oldValue).toEqual(op.newValue);
      expect(undo.newValue).toEqual(op.oldValue);
      expect(undo.summary.startsWith(`Undo of #${op.id}:`)).toBe(true);
      expect(nb.getOp(op.id)?.status).toBe('reverted');
      expect(nb.getOp(op.id)?.revertedBy).toBe(undo.id);
      expect(storedFields(HOBBIT)[item.key]).toEqual(item.old[HOBBIT]);
      expect(storedFields(GARDEN)[item.key]).toEqual(item.old[GARDEN]);
      expect(() => nb.undoOp(undo.id)).toThrow('An undo change cannot itself be undone');
    }
  });

  it('rejects mixed tags, unknown and computed fields, invalid values and bad relation targets without an op', () => {
    const book = nb.getTag('book')!;
    nb.updateTagSchema('book', [
      ...book.fields,
      { key: 'nextTask', label: 'Next task', type: 'relation', targetTag: 'task' },
      { key: 'doubleRating', label: 'Double rating', type: 'formula', formula: 'rating * 2' },
      {
        key: 'taskCount',
        label: 'Task count',
        type: 'rollup',
        rollup: { relationKey: 'nextTask', fieldKey: 'due', aggregate: 'count' },
      },
    ]);
    const before = nb.getRevision();
    const beforeHobbit = storedFields(HOBBIT);
    const attempts: Array<() => unknown> = [
      () => nb.bulkUpdateField([], 'status', 'Reading'),
      () => nb.bulkUpdateField([HOBBIT, 'missing-entity'], 'status', 'Reading'),
      () => nb.bulkUpdateField(['b-hobbit-note'], 'status', 'Reading'),
      () => nb.bulkUpdateField([HOBBIT, TASK], 'status', 'Reading'),
      () => nb.bulkUpdateField([TASK], 'rating', 3),
      () => nb.bulkUpdateField([HOBBIT], 'status', 'Borrowed'),
      () => nb.bulkUpdateField([HOBBIT], 'rating', 9),
      () => nb.bulkUpdateField([HOBBIT], 'missingKey', 'x'),
      () => nb.bulkUpdateField([HOBBIT], 'doubleRating', 8),
      () => nb.bulkUpdateField([HOBBIT], 'taskCount', 2),
      () => nb.bulkUpdateField([HOBBIT], 'nextTask', GARDEN),
      () => nb.bulkUpdateField([HOBBIT], 'nextTask', 'missing-target'),
    ];
    for (const attempt of attempts) {
      expect(attempt).toThrow();
    }
    expect(nb.getRevision()).toBe(before);
    expect(storedFields(HOBBIT)).toEqual(beforeHobbit);
    expect(nb.listOps(5000).filter((op) => op.action === 'bulk_update_field')).toHaveLength(0);
  });

  it('skips same-value entities, writes no op when nothing changes, and restores only the changed entity on undo', () => {
    const before = nb.getRevision();
    const same = nb.bulkUpdateField([HOBBIT, GARDEN], 'status', 'Up next');
    expect(same).toEqual({ changed: 0, opIds: [] });
    expect(nb.getRevision()).toBe(before);

    const partial = nb.bulkUpdateField([HOBBIT, GARDEN], 'rating', 4);
    expect(partial.changed).toBe(1);
    expect(partial.opIds).toHaveLength(1);
    expect(nb.getRevision()).toBe(before + 1);
    const op = nb.getOp(partial.opIds[0])!;
    expect(op.oldValue).toEqual({
      tag: 'book',
      fieldKey: 'rating',
      entityIds: [GARDEN],
      values: { [GARDEN]: 0 },
    } satisfies BulkUpdateFieldValue);
    expect(op.newValue).toEqual({
      tag: 'book',
      fieldKey: 'rating',
      entityIds: [GARDEN],
      values: { [GARDEN]: 4 },
    } satisfies BulkUpdateFieldValue);
    expect(op.summary).toBe('You set Rating to 4 on 1 entity');
    expect(storedFields(HOBBIT).rating).toBe(4);
    expect(storedFields(GARDEN).rating).toBe(4);

    nb.undoOp(op.id);
    expect(storedFields(HOBBIT).rating).toBe(4);
    expect(storedFields(GARDEN).rating).toBe(0);
    expect(nb.getRevision()).toBe(before + 2);
  });
});

describe('bulkSetTag', () => {
  it('keeps compatible fields, takes new defaults for incompatible ones and one undo restores both old tags and exact field maps', () => {
    const book = nb.getTag('book')!;
    nb.updateTagSchema('book', [...book.fields, { key: 'pages', label: 'Pages', type: 'number', default: 0 }]);
    nb.updateEntityFields(HOBBIT, { pages: 310 });
    nb.updateEntityFields(GARDEN, { pages: 250 });
    nb.ensureTag('bulk-dest');
    nb.updateTagSchema('bulk-dest', [
      { key: 'author', label: 'Author', type: 'text' },
      { key: 'status', label: 'Status', type: 'choice', options: ['Reading'] },
      { key: 'rating', label: 'Rating', type: 'checkbox' },
      { key: 'pages', label: 'Pages', type: 'number', default: 10 },
      { key: 'summary', label: 'Summary', type: 'text', default: 'draft' },
    ]);
    const original = {
      [HOBBIT]: storedFields(HOBBIT),
      [GARDEN]: storedFields(GARDEN),
    };
    const before = nb.getRevision();

    const result = nb.bulkSetTag([HOBBIT, GARDEN], 'bulk-dest');
    expect(result.changed).toBe(2);
    expect(result.opIds).toHaveLength(1);
    expect(nb.getRevision()).toBe(before + 1);
    expect(nb.listOps(5).filter((op) => op.id > before)).toHaveLength(1);

    const op = nb.getOp(result.opIds[0])!;
    expect(op.action).toBe('bulk_set_tag');
    expect(op.field).toBe('tag');
    expect(op.targetTable).toBe('blocks');
    expect(op.oldValue).toEqual({
      newTag: 'bulk-dest',
      changes: [
        { id: HOBBIT, tag: 'book', fields: original[HOBBIT] },
        { id: GARDEN, tag: 'book', fields: original[GARDEN] },
      ],
    } satisfies BulkSetTagValue);
    const expectedHobbit = {
      author: 'J. R. R. Tolkien',
      status: 'Reading',
      rating: false,
      pages: 310,
      summary: 'draft',
    };
    const expectedGarden = {
      author: 'Frances Hodgson Burnett',
      status: 'Reading',
      rating: false,
      pages: 250,
      summary: 'draft',
    };
    expect(op.newValue).toEqual({
      newTag: 'bulk-dest',
      changes: [
        { id: HOBBIT, tag: 'bulk-dest', fields: expectedHobbit },
        { id: GARDEN, tag: 'bulk-dest', fields: expectedGarden },
      ],
    } satisfies BulkSetTagValue);
    expect(op.summary).toBe('You set the tag of 2 entities to #bulk-dest');
    expect(nb.getEntity(HOBBIT)?.tag).toBe('bulk-dest');
    expect(storedFields(HOBBIT)).toEqual(expectedHobbit);
    expect(storedFields(GARDEN)).toEqual(expectedGarden);
    const pageBlocks = nb.getPage('page-today').blocks;
    expect(pageBlocks.find((block) => block.id === HOBBIT)?.tag).toBe('bulk-dest');
    expect(pageBlocks.find((block) => block.id === GARDEN)?.tag).toBe('bulk-dest');

    const undo = nb.undoOp(op.id);
    expect(undo.revertOf).toBe(op.id);
    expect(undo.summary.startsWith(`Undo of #${op.id}:`)).toBe(true);
    expect(nb.getOp(op.id)?.status).toBe('reverted');
    expect(nb.getEntity(HOBBIT)?.tag).toBe('book');
    expect(nb.getEntity(GARDEN)?.tag).toBe('book');
    expect(storedFields(HOBBIT)).toEqual(original[HOBBIT]);
    expect(storedFields(GARDEN)).toEqual(original[GARDEN]);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === HOBBIT)?.tag).toBe('book');
    expect(nb.getPage('page-today').blocks.find((block) => block.id === GARDEN)?.tag).toBe('book');
    expect(() => nb.undoOp(undo.id)).toThrow('An undo change cannot itself be undone');

    const noOpAt = nb.getRevision();
    expect(nb.bulkSetTag([HOBBIT], 'book')).toEqual({ changed: 0, opIds: [] });
    expect(nb.getRevision()).toBe(noOpAt);
  });

  it('untags with null, restores with one undo, creates an unknown tag, and supports a mixed-tag selection', () => {
    const original = {
      [HOBBIT]: storedFields(HOBBIT),
      [GARDEN]: storedFields(GARDEN),
      [TASK]: storedFields(TASK),
    };

    const untag = nb.bulkSetTag([HOBBIT, GARDEN], null);
    expect(untag.changed).toBe(2);
    const untagOp = nb.getOp(untag.opIds[0])!;
    expect(untagOp.action).toBe('bulk_set_tag');
    expect(untagOp.newValue).toEqual({
      newTag: null,
      changes: [
        { id: HOBBIT, tag: null, fields: null },
        { id: GARDEN, tag: null, fields: null },
      ],
    } satisfies BulkSetTagValue);
    expect(untagOp.summary).toBe('You removed the tag from 2 entities');
    expect(nb.getEntity(HOBBIT)).toBeNull();
    expect(nb.getEntity(GARDEN)).toBeNull();
    expect(nb.getPage('page-today').blocks.find((block) => block.id === HOBBIT)?.tag).toBeNull();
    nb.undoOp(untagOp.id);
    expect(nb.getEntity(HOBBIT)?.tag).toBe('book');
    expect(storedFields(HOBBIT)).toEqual(original[HOBBIT]);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === HOBBIT)?.tag).toBe('book');

    const created = nb.bulkSetTag([HOBBIT], 'brand-new');
    expect(created.changed).toBe(1);
    expect(nb.getTag('brand-new')).not.toBeNull();
    expect(nb.getEntity(HOBBIT)?.tag).toBe('brand-new');
    expect(storedFields(HOBBIT)).toEqual({});
    const createdOp = nb.getOp(created.opIds[0])!;
    expect(createdOp.summary).toBe('You set the tag of 1 entity to #brand-new');
    nb.undoOp(createdOp.id);
    expect(nb.getEntity(HOBBIT)?.tag).toBe('book');
    expect(storedFields(HOBBIT)).toEqual(original[HOBBIT]);
    expect(nb.getTag('brand-new')).not.toBeNull();

    const mixed = nb.bulkSetTag([HOBBIT, TASK], 'brand-new');
    expect(mixed.changed).toBe(2);
    const mixedOp = nb.getOp(mixed.opIds[0])!;
    expect((mixedOp.oldValue as BulkSetTagValue).changes.map((change) => change.tag)).toEqual(['book', 'task']);
    expect(nb.getEntity(TASK)?.tag).toBe('brand-new');
    expect(storedFields(TASK)).toEqual({});
    nb.undoOp(mixedOp.id);
    expect(nb.getEntity(HOBBIT)?.tag).toBe('book');
    expect(nb.getEntity(TASK)?.tag).toBe('task');
    expect(storedFields(HOBBIT)).toEqual(original[HOBBIT]);
    expect(storedFields(TASK)).toEqual(original[TASK]);
  });

  it('rejects empty, missing and non-entity selections and invalid tag names before writing', () => {
    const before = nb.getRevision();
    const blocks = JSON.stringify(nb.getPage('page-today').blocks);
    expect(() => nb.bulkSetTag([], 'task')).toThrow('Select at least one entity');
    expect(() => nb.bulkSetTag([HOBBIT, 'missing-entity'], 'fresh-tag')).toThrow(/Entity not found/);
    expect(() => nb.bulkSetTag(['b-hobbit-note'], 'task')).toThrow(/Entity not found/);
    expect(() => nb.bulkSetTag([HOBBIT], 'bad tag!')).toThrow(/Invalid tag name/);
    expect(() => nb.bulkSetTag([HOBBIT], '')).toThrow(/Tag name is required/);
    expect(nb.getTag('fresh-tag')).toBeNull();
    expect(nb.getRevision()).toBe(before);
    expect(JSON.stringify(nb.getPage('page-today').blocks)).toBe(blocks);
  });
});

describe('bulkDeleteEntities', () => {
  it('deletes the selected entities and their descendants, leaves siblings, and one undo restores blocks and fields', () => {
    const todayBefore = nb.getPage('page-today').blocks;
    const readingBefore = nb.getPage('page-reading').blocks;
    const entitiesBefore = nb.listEntities({ limit: 100000 });
    const before = nb.getRevision();
    const hobbitFields = storedFields(HOBBIT);

    const result = nb.bulkDeleteEntities([HOBBIT, GARDEN]);
    expect(result.changed).toBe(3);
    expect(result.opIds).toHaveLength(1);
    expect(nb.getRevision()).toBe(before + 1);
    expect(nb.listOps(5).filter((op) => op.id > before)).toHaveLength(1);

    const op = nb.getOp(result.opIds[0])!;
    expect(op.action).toBe('bulk_delete_entities');
    expect(op.newValue).toBeNull();
    expect(op.summary).toBe('You deleted 2 entities and 3 blocks');
    const snapshot = op.oldValue as BulkDeleteEntitiesValue;
    expect(snapshot.roots).toEqual([HOBBIT, GARDEN]);
    expect(snapshot.blocks.map((block) => block.id)).toEqual([HOBBIT, 'b-hobbit-note', GARDEN]);
    expect(snapshot.blocks.map((block) => block.kind)).toEqual(['bullet', 'paragraph', 'bullet']);
    expect(snapshot.blocks[0]?.fields).toEqual(hobbitFields);
    expect(snapshot.blocks[2]?.tag).toBe('book');
    expect(snapshot.entities.map((entity) => entity.id)).toEqual([HOBBIT, GARDEN]);
    expect(snapshot.entities[0]?.fields).toEqual(hobbitFields);
    expect(JSON.parse(JSON.stringify(op.oldValue))).toEqual(op.oldValue);

    expect(nb.getEntity(HOBBIT)).toBeNull();
    expect(nb.getEntity(GARDEN)).toBeNull();
    expect(nb.getPage('page-today').blocks.map((block) => block.id)).not.toEqual(
      expect.arrayContaining([HOBBIT, 'b-hobbit-note', GARDEN]),
    );
    const todayAfter = nb.getPage('page-today').blocks;
    expect(todayAfter.some((block) => block.id === 'b-intro')).toBe(true);
    expect(todayAfter.some((block) => block.id === 'b-reading')).toBe(true);
    expect(todayAfter.some((block) => block.id === 'task-vet')).toBe(true);
    expect(todayAfter.map((block) => block.id)).toEqual(
      todayBefore.map((block) => block.id).filter((id) => ![HOBBIT, 'b-hobbit-note', GARDEN].includes(id)),
    );
    expect(nb.getPage('page-reading').blocks).toEqual(readingBefore);
    expect(nb.getEntity('book-left-hand')).not.toBeNull();

    const undo = nb.undoOp(op.id);
    expect(undo.revertOf).toBe(op.id);
    expect(undo.status).toBe('applied');
    expect(nb.getOp(op.id)?.status).toBe('reverted');
    expect(nb.getOp(op.id)?.revertedBy).toBe(undo.id);
    expect(nb.getPage('page-today').blocks).toEqual(todayBefore);
    expect(nb.getPage('page-reading').blocks).toEqual(readingBefore);
    expect(nb.getEntity(HOBBIT)?.fields).toEqual(hobbitFields);
    expect(nb.listEntities({ limit: 100000 })).toEqual(entitiesBefore);
    expect(() => nb.undoOp(undo.id)).toThrow('An undo change cannot itself be undone');
  });

  it('dedupes overlapping parent and child selections and allows selected blocks from different pages', () => {
    const blocks = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({
      id,
      kind,
      text,
      tag,
      depth,
    }));
    const index = blocks.findIndex((block) => block.id === HOBBIT);
    blocks.splice(index + 1, 0, {
      id: 'bulk-nested-entity',
      kind: 'bullet',
      text: 'Nested review',
      tag: 'book',
      depth: 1,
    });
    nb.savePage('page-today', blocks);
    const nestedBefore = storedFields('bulk-nested-entity');
    expect(nb.getEntity('bulk-nested-entity')?.tag).toBe('book');

    const result = nb.bulkDeleteEntities([HOBBIT, 'bulk-nested-entity']);
    expect(result.changed).toBe(3);
    const op = nb.getOp(result.opIds[0])!;
    const snapshot = op.oldValue as BulkDeleteEntitiesValue;
    expect(snapshot.roots).toEqual([HOBBIT]);
    expect(snapshot.blocks.map((block) => block.id)).toEqual([HOBBIT, 'bulk-nested-entity', 'b-hobbit-note']);
    expect(new Set(snapshot.blocks.map((block) => block.id)).size).toBe(3);
    expect(snapshot.entities.map((entity) => entity.id).sort()).toEqual([HOBBIT, 'bulk-nested-entity'].sort());
    expect(snapshot.entities.find((entity) => entity.id === 'bulk-nested-entity')?.fields).toEqual(nestedBefore);
    expect(nb.getEntity(GARDEN)).not.toBeNull();
    expect(nb.getEntity('bulk-nested-entity')).toBeNull();
    nb.undoOp(op.id);
    expect(nb.getEntity(HOBBIT)?.fields).toEqual({ author: 'J. R. R. Tolkien', status: 'Up next', rating: 4 });
    expect(storedFields('bulk-nested-entity')).toEqual(nestedBefore);

    const todayBefore = nb.getPage('page-today').blocks;
    const readingBefore = nb.getPage('page-reading').blocks;
    const cross = nb.bulkDeleteEntities([HOBBIT, 'book-left-hand']);
    expect(cross.changed).toBe(4);
    const crossOp = nb.getOp(cross.opIds[0])!;
    const crossSnapshot = crossOp.oldValue as BulkDeleteEntitiesValue;
    expect(crossSnapshot.roots).toEqual([HOBBIT, 'book-left-hand']);
    expect(crossSnapshot.blocks.map((block) => block.id)).toEqual([
      HOBBIT,
      'bulk-nested-entity',
      'b-hobbit-note',
      'book-left-hand',
    ]);
    expect(nb.getEntity('book-left-hand')).toBeNull();
    expect(nb.getPage('page-reading').blocks.some((block) => block.id === 'book-earthsea')).toBe(true);
    nb.undoOp(crossOp.id);
    expect(nb.getPage('page-today').blocks).toEqual(todayBefore);
    expect(nb.getPage('page-reading').blocks).toEqual(readingBefore);
  });

  it('throws before writing for empty, missing and non-entity selections', () => {
    const before = nb.getRevision();
    const today = JSON.stringify(nb.getPage('page-today').blocks);
    const entities = JSON.stringify(nb.listEntities({ limit: 100000 }));
    expect(() => nb.bulkDeleteEntities([])).toThrow('Select at least one entity');
    expect(() => nb.bulkDeleteEntities([HOBBIT, 'missing-entity'])).toThrow(/Entity not found: missing-entity/);
    expect(() => nb.bulkDeleteEntities(['b-hobbit-note'])).toThrow(/Entity not found: b-hobbit-note/);
    expect(() => nb.bulkDeleteEntities(['page-today'])).toThrow(/Entity not found: page-today/);
    expect(nb.getRevision()).toBe(before);
    expect(JSON.stringify(nb.getPage('page-today').blocks)).toBe(today);
    expect(JSON.stringify(nb.listEntities({ limit: 100000 }))).toBe(entities);
    expect(nb.listOps(5000).filter((op) => op.action === 'bulk_delete_entities')).toHaveLength(0);
  });
});
