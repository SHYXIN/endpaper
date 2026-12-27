import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FIELD_TYPES,
  Notebook,
  coerceFieldValue,
  defaultFieldsFor,
  fieldsForTagChange,
  isIsoDate,
  normalizeTagFields,
  type TagSchema,
} from '../src/index.js';

let dir: string;
let file: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-dates-'));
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

function addPublishedDate(): void {
  const book = nb.getTag('book')!;
  nb.updateTagSchema('book', [
    ...book.fields,
    { key: 'published', label: 'Published', type: 'date' },
  ]);
}

describe('date fields', () => {
  it('accepts only real YYYY-MM-DD calendar dates and rejects other shapes or types', () => {
    expect(FIELD_TYPES).toContain('date');
    for (const value of ['2024-02-29', '2000-02-29', '2026-10-22', '2023-12-31']) {
      expect(isIsoDate(value)).toBe(true);
    }
    for (const value of [
      '2025-02-29',
      '1900-02-29',
      '2026-04-31',
      '2026-13-01',
      '2026-00-10',
      '2026-01-00',
      '2026-01-32',
      '2026-1-02',
      '2026-10-22T00:00:00Z',
      ' 2026-10-22',
      '2026/10/22',
      '20261022',
      '',
    ]) {
      expect(isIsoDate(value), value).toBe(false);
    }
    for (const value of [20261022, null, undefined, true, {}, [], new Date('2026-10-22')]) {
      expect(isIsoDate(value)).toBe(false);
    }
  });

  it('normalizes date definitions, defaults them to empty, and coerces only empty or real dates', () => {
    const [def] = normalizeTagFields([{ key: 'published', label: 'Published', type: 'date' }]);
    expect(def).toEqual({ key: 'published', label: 'Published', type: 'date', default: '' });
    const schema: TagSchema = { name: 'book', icon: 'tag', color: 'gray', fields: [def] };
    expect(defaultFieldsFor(schema)).toEqual({ published: '' });
    expect(coerceFieldValue(def, '')).toBe('');
    expect(coerceFieldValue(def, '2024-02-29')).toBe('2024-02-29');
    for (const bad of [
      '2025-02-29',
      '2026-13-01',
      '2026-10-22T00:00:00Z',
      20261022,
      null,
      undefined,
      true,
      {},
      [],
    ]) {
      expect(() => coerceFieldValue(def, bad)).toThrow(/expects a real date in YYYY-MM-DD/);
    }
    const [defaulted] = normalizeTagFields([
      { key: 'published', label: 'Published', type: 'date', default: '2024-02-29' },
    ]);
    expect(defaulted.default).toBe('2024-02-29');
    expect(() =>
      normalizeTagFields([
        { key: 'published', label: 'Published', type: 'date', default: '2025-02-29' },
      ]),
    ).toThrow(/expects a real date in YYYY-MM-DD/);
  });

  it('keys off the new schema for dates across schema edits, retags and tag renames', () => {
    const oldSchema: TagSchema = {
      name: 'draft',
      icon: 'tag',
      color: 'gray',
      fields: [{ key: 'published', label: 'Published', type: 'date', default: '' }],
    };
    const newSchema: TagSchema = {
      name: 'book',
      icon: 'tag',
      color: 'gray',
      fields: [{ key: 'published', label: 'Published on', type: 'date', default: '' }],
    };
    expect(fieldsForTagChange({ published: '2026-10-22' }, oldSchema, newSchema)).toEqual({
      published: '2026-10-22',
    });
    expect(fieldsForTagChange({ published: '2026-02-30' }, oldSchema, newSchema)).toEqual({
      published: '',
    });
    expect(fieldsForTagChange({ published: 20261022 }, oldSchema, newSchema)).toEqual({
      published: '',
    });
    expect(fieldsForTagChange({}, oldSchema, newSchema)).toEqual({ published: '' });

    addPublishedDate();
    nb.updateEntityFields('book-hobbit', { published: '2026-10-22' });
    const bookWithDate = nb.getTag('book')!;
    nb.updateTagSchema(
      'book',
      bookWithDate.fields.map((field) =>
        field.key === 'published' ? { ...field, label: 'First published' } : field,
      ),
    );
    expect(nb.getEntity('book-hobbit')!.fields.published).toBe('2026-10-22');

    const task = nb.getTag('task')!;
    nb.updateTagSchema('task', [
      ...task.fields,
      { key: 'published', label: 'Published', type: 'date' },
    ]);
    nb.setBlockTag('book-hobbit', 'task');
    expect(nb.getEntity('book-hobbit')!.tag).toBe('task');
    expect(nb.getEntity('book-hobbit')!.fields.published).toBe('2026-10-22');
    nb.setBlockTag('book-hobbit', 'book');
    expect(nb.getEntity('book-hobbit')!.fields.published).toBe('2026-10-22');

    nb.renameTag('book', 'volume');
    expect(nb.getTag('volume')!.fields.find((field) => field.key === 'published')).toEqual({
      key: 'published',
      label: 'First published',
      type: 'date',
      default: '',
    });
    expect(nb.getEntity('book-hobbit')!.fields.published).toBe('2026-10-22');
    const renameOp = nb.listOps().find((op) => op.action === 'rename_tag')!;
    nb.undoOp(renameOp.id);
    expect(nb.getTag('book')).not.toBeNull();
    expect(nb.getEntity('book-hobbit')!.fields.published).toBe('2026-10-22');
  });

  it('stores, validates and clears date values through entity and schema updates', () => {
    addPublishedDate();
    expect(nb.getEntity('book-hobbit')!.fields.published).toBe('');
    const revisionBeforeInvalid = nb.getRevision();
    expect(() =>
      nb.updateEntityFields('book-hobbit', { published: '2025-02-29' }),
    ).toThrow(/expects a real date in YYYY-MM-DD/);
    expect(nb.getRevision()).toBe(revisionBeforeInvalid);
    expect(nb.getEntity('book-hobbit')!.fields.published).toBe('');

    nb.updateEntityFields('book-hobbit', { published: '2026-10-22' });
    const snapshot = nb.exportSyncSnapshot('dates-source');
    expect(
      snapshot.entities.find((entity) => entity.id === 'book-hobbit')!.fields.published,
    ).toBe('2026-10-22');
    expect(nb.getEntity('book-hobbit')!.fields.published).toBe('2026-10-22');

    const beforeRemove = nb.getTag('book')!;
    nb.updateTagSchema(
      'book',
      beforeRemove.fields.filter((field) => field.key !== 'published'),
    );
    expect(nb.getTag('book')!.fields.some((field) => field.type === 'date')).toBe(false);
    expect(nb.getEntity('book-hobbit')!.fields.published).toBeUndefined();
  });

  it('round-trips date definitions and stored date text through sync snapshots', () => {
    addPublishedDate();
    nb.updateEntityFields('book-hobbit', { published: '2026-10-22' });
    const snapshot = nb.exportSyncSnapshot('dates-sync');
    const dateDef = snapshot.tags
      .find((tag) => tag.name === 'book')!
      .fields.find((field) => field.key === 'published');
    expect(dateDef).toEqual({
      key: 'published',
      label: 'Published',
      type: 'date',
      default: '',
    });
    expect(snapshot.entities.find((entity) => entity.id === 'book-hobbit')!.fields.published).toBe(
      '2026-10-22',
    );

    const other = Notebook.open(path.join(dir, 'Other.sqlite'));
    try {
      other.importSyncSnapshot(JSON.parse(JSON.stringify(snapshot)), 'dates-sync');
      expect(other.getTag('book')!.fields.find((field) => field.key === 'published')).toEqual(
        dateDef,
      );
      expect(other.getEntity('book-hobbit')!.fields.published).toBe('2026-10-22');
      expect(() =>
        other.updateEntityFields('book-hobbit', { published: '2026-04-31' }),
      ).toThrow(/expects a real date in YYYY-MM-DD/);
    } finally {
      other.close();
    }
  });
});
