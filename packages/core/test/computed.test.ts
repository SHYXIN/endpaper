import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FIELD_TYPES,
  Notebook,
  ROLLUP_AGGREGATES,
  coerceFieldValue,
  defaultFieldsFor,
  deriveComputedFields,
  evaluateFormula,
  fieldsForTagChange,
  normalizeTagFields,
  runInlineQuery,
  validateFormulaSyntax,
  type FieldDef,
  type TagSchema,
} from '../src/index.js';

let dir: string;
let file: string;
let nb: Notebook;
let raw: DatabaseSync;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-computed-'));
  file = path.join(dir, 'Notebook.sqlite');
  nb = Notebook.open(file);
  raw = new DatabaseSync(file);
});

afterEach(() => {
  try {
    raw.close();
  } catch {
    // already closed
  }
  try {
    nb.close();
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true });
});

function storedFields(entityId: string): Record<string, unknown> | null {
  const row = raw.prepare('SELECT fields_json FROM entities WHERE id = ?').get(entityId) as
    | { fields_json: string }
    | undefined;
  return row ? (JSON.parse(row.fields_json) as Record<string, unknown>) : null;
}

function addBookFields(defs: Array<Record<string, unknown>>): TagSchema {
  return nb.updateTagSchema('book', [...nb.getTag('book')!.fields, ...defs]);
}

const formulaDouble = { key: 'doubleRating', label: 'Double rating', type: 'formula', formula: 'rating * 2' };
const taskBookRelation = { key: 'book', label: 'Book', type: 'relation', targetTag: 'book' };
const taskBookRollup = {
  key: 'bookRating',
  label: 'Book rating',
  type: 'rollup',
  rollup: { relationKey: 'book', fieldKey: 'rating', aggregate: 'avg' },
};

function addTaskBookRollup(fieldKey = 'rating', aggregate = 'avg', key = 'bookRating'): TagSchema {
  return nb.updateTagSchema('task', [
    ...nb.getTag('task')!.fields,
    taskBookRelation,
    {
      key,
      label: 'Book rating',
      type: 'rollup',
      rollup: { relationKey: 'book', fieldKey, aggregate },
    },
  ]);
}

describe('computed formula fields', () => {
  it('evaluates numeric literals with precedence, parentheses, unary signs and decimals', () => {
    expect(evaluateFormula('1 + 2 * 3')).toBe(7);
    expect(evaluateFormula('(1 + 2) * 3')).toBe(9);
    expect(evaluateFormula('10 - 2 - 3')).toBe(5);
    expect(evaluateFormula('8 / 2 / 2')).toBe(2);
    expect(evaluateFormula('-3 + 4')).toBe(1);
    expect(evaluateFormula('2 * -3')).toBe(-6);
    expect(evaluateFormula('--4')).toBe(4);
    expect(evaluateFormula('+2.5')).toBe(2.5);
    expect(evaluateFormula('.5 + 1.25')).toBe(1.75);
    expect(evaluateFormula('7 / 2')).toBe(3.5);
    expect(evaluateFormula('0.1 + 0.2')).toBe(0.3);
    expect(evaluateFormula('2 + unknown', () => null)).toBeNull();
    expect(evaluateFormula('1 / 0')).toBeNull();
    expect(evaluateFormula('')).toBeNull();
    expect(evaluateFormula('   ')).toBeNull();
  });

  it('validates syntax and accepts no arbitrary JavaScript or function calls', () => {
    expect(validateFormulaSyntax('(rating + 1) * 2').ok).toBe(true);
    expect(validateFormulaSyntax(' rating * -2 ')).toEqual({ ok: true });
    const invalid = [
      '',
      '   ',
      'rating +',
      '1 + * 2',
      '(1 + 2',
      '1 2',
      'rating()',
      'max(1, 2)',
      'window.alert(1)',
      '1 % 2',
      '2 ^ 3',
      '"text"',
      'a[0]',
      'rating; 1',
    ];
    for (const expression of invalid) {
      expect(validateFormulaSyntax(expression).ok, expression).toBe(false);
    }
    expect(FIELD_TYPES).toContain('formula');
    expect(FIELD_TYPES).toContain('rollup');
    expect(FIELD_TYPES).not.toContain('javascript');
    expect(ROLLUP_AGGREGATES).toEqual(['sum', 'avg', 'min', 'max', 'count']);
  });

  it('validates computed field definitions and rejects payload misuse', () => {
    expect(normalizeTagFields([{ key: 'double', label: 'Double', type: 'formula', formula: ' rating * 2 ' }])).toEqual([
      { key: 'double', label: 'Double', type: 'formula', formula: 'rating * 2' },
    ]);
    expect(
      normalizeTagFields([
        {
          key: 'total',
          label: 'Total',
          type: 'rollup',
          rollup: { relationKey: ' next ', fieldKey: ' rating ', aggregate: 'avg', extra: true },
        },
      ]),
    ).toEqual([
      {
        key: 'total',
        label: 'Total',
        type: 'rollup',
        rollup: { relationKey: 'next', fieldKey: 'rating', aggregate: 'avg' },
      },
    ]);

    for (const formula of [undefined, null, '', '   ', 42]) {
      expect(() =>
        normalizeTagFields([{ key: 'double', label: 'Double', type: 'formula', formula }]),
      ).toThrow(/needs an expression/);
    }
    for (const formula of ['rating +', 'f(1)', '1 % 2', 'self()']) {
      expect(() =>
        normalizeTagFields([{ key: 'double', label: 'Double', type: 'formula', formula }]),
      ).toThrow(/invalid syntax/);
    }
    for (const targetTag of ['task', 42, null]) {
      expect(() =>
        normalizeTagFields([{ key: 'double', label: 'Double', type: 'formula', formula: '1', targetTag }]),
      ).toThrow(/cannot set targetTag/);
    }
    for (const misuse of [{ options: ['a'] }, { default: 1 }, { rollup: { relationKey: 'r', fieldKey: 'f', aggregate: 'sum' } }]) {
      expect(() =>
        normalizeTagFields([{ key: 'double', label: 'Double', type: 'formula', formula: '1', ...misuse }]),
      ).toThrow();
    }

    for (const rollup of [undefined, null, 'x', [], {}, { relationKey: '', fieldKey: 'rating', aggregate: 'sum' }, { relationKey: 'r', fieldKey: ' ', aggregate: 'sum' }, { relationKey: 'r', fieldKey: 'f', aggregate: 'median' }]) {
      expect(() =>
        normalizeTagFields([{ key: 'total', label: 'Total', type: 'rollup', rollup }]),
      ).toThrow();
    }
    for (const misuse of [{ options: ['a'] }, { default: 0 }, { targetTag: 'book' }, { formula: '1' }]) {
      expect(() =>
        normalizeTagFields([
          { key: 'total', label: 'Total', type: 'rollup', rollup: { relationKey: 'r', fieldKey: 'f', aggregate: 'sum' }, ...misuse },
        ]),
      ).toThrow();
    }

    expect(() =>
      normalizeTagFields([{ key: 'note', label: 'Note', type: 'text', formula: '1' }]),
    ).toThrow(/only set formula on a formula field/);
    expect(() =>
      normalizeTagFields([{ key: 'count', label: 'Count', type: 'number', rollup: { relationKey: 'r', fieldKey: 'f', aggregate: 'sum' } }]),
    ).toThrow(/only set rollup on a rollup field/);
    expect(() => normalizeTagFields([{ key: 'x', label: 'X', type: 'formula' }])).toThrow(/needs an expression/);

    const formulaDef = normalizeTagFields([{ key: 'double', label: 'Double', type: 'formula', formula: '1' }])[0];
    const rollupDef = normalizeTagFields([
      { key: 'total', label: 'Total', type: 'rollup', rollup: { relationKey: 'r', fieldKey: 'f', aggregate: 'sum' } },
    ])[0];
    expect(formulaDef.default).toBeUndefined();
    expect(rollupDef.default).toBeUndefined();
    const computedSchema: TagSchema = { name: 'book', icon: 'tag', color: 'gray', fields: [formulaDef, rollupDef] };
    expect(defaultFieldsFor(computedSchema)).toEqual({});
    expect(() => coerceFieldValue(formulaDef, 2)).toThrow(/computed and read-only/);
    expect(() => coerceFieldValue(rollupDef, 2)).toThrow(/computed and read-only/);
    expect(fieldsForTagChange({ rating: 4, double: 8, total: 4 }, undefined, computedSchema)).toEqual({});
  });

  it('derives formula values from number, rating and other computed fields in every read', () => {
    addBookFields([
      { key: 'pages', label: 'Pages', type: 'number' },
      formulaDouble,
      { key: 'weighted', label: 'Weighted', type: 'formula', formula: 'doubleRating + pages / 1000' },
    ]);
    nb.updateEntityFields('book-hobbit', { pages: 300 });
    expect(nb.getEntity('book-hobbit')!.fields).toMatchObject({
      rating: 4,
      pages: 300,
      doubleRating: 8,
      weighted: 8.3,
    });
    expect(nb.listEntities({ tag: 'book' }).find((entity) => entity.id === 'book-hobbit')!.fields.doubleRating).toBe(8);
    expect(nb.getState().entities.find((entity) => entity.id === 'book-hobbit')!.fields.weighted).toBe(8.3);
    expect(storedFields('book-hobbit')).toMatchObject({ author: 'J. R. R. Tolkien', status: 'Up next', rating: 4, pages: 300 });
    expect(storedFields('book-hobbit')).not.toHaveProperty('doubleRating');
    expect(storedFields('book-hobbit')).not.toHaveProperty('weighted');

    nb.updateEntityFields('book-hobbit', { rating: 5 });
    expect(nb.getEntity('book-hobbit')!.fields.doubleRating).toBe(10);
    expect(nb.getEntity('book-hobbit')!.fields.weighted).toBe(10.3);
    expect(nb.listEntities({ tag: 'book' }).find((entity) => entity.id === 'book-hobbit')!.fields.doubleRating).toBe(10);
    expect(storedFields('book-hobbit')!.doubleRating).toBeUndefined();
  });

  it('returns null for unknown, non-numeric, cyclic and divided-by-zero references', () => {
    addBookFields([
      { key: 'missingRef', label: 'Missing ref', type: 'formula', formula: 'missing + 1' },
      { key: 'textRef', label: 'Text ref', type: 'formula', formula: 'author + 1' },
      { key: 'zeroDiv', label: 'Zero division', type: 'formula', formula: 'rating / (rating - rating)' },
      { key: 'selfCycle', label: 'Self cycle', type: 'formula', formula: 'selfCycle + 1' },
      { key: 'cycleA', label: 'Cycle A', type: 'formula', formula: 'cycleB + 1' },
      { key: 'cycleB', label: 'Cycle B', type: 'formula', formula: 'cycleA + 1' },
    ]);
    const fields = nb.getEntity('book-hobbit')!.fields;
    expect(fields.missingRef).toBeNull();
    expect(fields.textRef).toBeNull();
    expect(fields.zeroDiv).toBeNull();
    expect(fields.selfCycle).toBeNull();
    expect(fields.cycleA).toBeNull();
    expect(fields.cycleB).toBeNull();
    expect(nb.listEntities({ tag: 'book' }).find((entity) => entity.id === 'book-hobbit')!.fields).toMatchObject(fields);
    expect(nb.getState().entities.find((entity) => entity.id === 'book-hobbit')!.fields.cycleA).toBeNull();
    expect(storedFields('book-hobbit')).not.toHaveProperty('missingRef');
    expect(storedFields('book-hobbit')).not.toHaveProperty('cycleA');
    expect(evaluateFormula('rating + 1', () => Number.NaN)).toBeNull();
    expect(evaluateFormula('rating + 1', () => Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe('rollup fields', () => {
  const bookSchema: TagSchema = {
    name: 'book',
    icon: 'tag',
    color: 'gray',
    fields: [
      { key: 'rating', label: 'Rating', type: 'number' },
      { key: 'title', label: 'Title', type: 'text' },
      { key: 'score', label: 'Score', type: 'formula', formula: 'rating * 2' },
    ],
  };
  const taskSchema: TagSchema = {
    name: 'task',
    icon: 'tag',
    color: 'gray',
    fields: [
      { key: 'link', label: 'Link', type: 'relation', targetTag: 'book' },
      { key: 'sumRating', label: 'Sum', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'rating', aggregate: 'sum' } },
      { key: 'avgRating', label: 'Avg', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'rating', aggregate: 'avg' } },
      { key: 'minRating', label: 'Min', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'rating', aggregate: 'min' } },
      { key: 'maxRating', label: 'Max', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'rating', aggregate: 'max' } },
      { key: 'countRating', label: 'Count', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'rating', aggregate: 'count' } },
      { key: 'sumScore', label: 'Sum score', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'score', aggregate: 'sum' } },
      { key: 'avgScore', label: 'Avg score', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'score', aggregate: 'avg' } },
      { key: 'minScore', label: 'Min score', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'score', aggregate: 'min' } },
      { key: 'maxScore', label: 'Max score', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'score', aggregate: 'max' } },
    ],
  };
  const otherSchema: TagSchema = {
    name: 'other',
    icon: 'tag',
    color: 'gray',
    fields: [{ key: 'rating', label: 'Rating', type: 'number' }],
  };
  const entities = [
    { id: 't-many', tag: 'task', fields: { link: ['b1', 'b2', 'b3'] } },
    { id: 't-empty', tag: 'task', fields: { link: '' } },
    { id: 't-unresolved', tag: 'task', fields: { link: 'ghost' } },
    { id: 't-wrongtag', tag: 'task', fields: { link: 'other' } },
    { id: 't-missing', tag: 'task', fields: { link: 'b4' } },
    { id: 'b1', tag: 'book', fields: { rating: 4, title: 'Four' } },
    { id: 'b2', tag: 'book', fields: { rating: 2, title: 'Two' } },
    { id: 'b3', tag: 'book', fields: { rating: 5, title: 'Five' } },
    { id: 'b4', tag: 'book', fields: { title: 'No rating' } },
    { id: 'other', tag: 'other', fields: { rating: 100 } },
  ];

  it('aggregates sum, avg, min, max and count over resolved targets, including relation arrays', () => {
    const derived = deriveComputedFields(entities, [bookSchema, taskSchema, otherSchema]);
    const many = derived.get('t-many')!;
    expect(many).toMatchObject({
      sumRating: 11,
      minRating: 2,
      maxRating: 5,
      countRating: 3,
      sumScore: 22,
      minScore: 4,
      maxScore: 10,
    });
    expect(many.avgRating).toBeCloseTo(11 / 3, 10);
    expect(many.avgScore).toBeCloseTo(22 / 3, 10);

    const empty = derived.get('t-empty')!;
    expect(empty).toMatchObject({
      sumRating: null,
      avgRating: null,
      minRating: null,
      maxRating: null,
      countRating: 0,
      sumScore: null,
      avgScore: null,
      minScore: null,
      maxScore: null,
    });
    for (const id of ['t-unresolved', 't-wrongtag']) {
      expect(derived.get(id)!.countRating).toBe(0);
      expect(derived.get(id)!.sumRating).toBeNull();
      expect(derived.get(id)!.avgScore).toBeNull();
    }
    expect(derived.get('t-missing')!.countRating).toBe(1);
    expect(derived.get('t-missing')!.sumRating).toBeNull();
    expect(derived.get('b1')!.score).toBe(8);
    expect(derived.get('other')).toBeUndefined();
  });

  it('returns null for missing, wrong-type and invalid rollup definitions without throwing', () => {
    const brokenTagSchema: TagSchema = {
      name: 'task',
      icon: 'tag',
      color: 'gray',
      fields: [
        { key: 'link', label: 'Link', type: 'relation', targetTag: 'book' },
        { key: 'missingField', label: 'Missing', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'nope', aggregate: 'count' } },
        { key: 'textField', label: 'Text', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'title', aggregate: 'count' } },
        { key: 'textSum', label: 'Text sum', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'title', aggregate: 'sum' } },
        { key: 'notRelation', label: 'Not relation', type: 'rollup', rollup: { relationKey: 'missingRelation', fieldKey: 'rating', aggregate: 'sum' } },
        { key: 'badAggregate', label: 'Bad aggregate', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'rating', aggregate: 'median' as 'sum' } },
      ],
    };
    const derived = deriveComputedFields(
      [{ id: 't', tag: 'task', fields: { link: 'b1' } }, { id: 'b1', tag: 'book', fields: { rating: 4, title: 'Four' } }],
      [bookSchema, brokenTagSchema],
    );
    expect(derived.get('t')).toMatchObject({
      missingField: null,
      textField: null,
      textSum: null,
      notRelation: null,
      badAggregate: null,
    });

    const numericSchema: TagSchema = {
      name: 'task',
      icon: 'tag',
      color: 'gray',
      fields: [
        { key: 'link', label: 'Link', type: 'relation', targetTag: 'book' },
        { key: 'numericRelation', label: 'Numeric relation', type: 'rollup', rollup: { relationKey: 'rating', fieldKey: 'rating', aggregate: 'sum' } },
      ],
    };
    const numericDerived = deriveComputedFields(
      [{ id: 't', tag: 'task', fields: { link: 'b1', rating: 1 } }, { id: 'b1', tag: 'book', fields: { rating: 4 } }],
      [bookSchema, numericSchema],
    );
    expect(numericDerived.get('t')!.numericRelation).toBeNull();

    const missingTargetSchema: TagSchema = {
      name: 'task',
      icon: 'tag',
      color: 'gray',
      fields: [
        { key: 'link', label: 'Link', type: 'relation', targetTag: 'gone' },
        { key: 'total', label: 'Total', type: 'rollup', rollup: { relationKey: 'link', fieldKey: 'rating', aggregate: 'count' } },
      ],
    };
    expect(
      deriveComputedFields(
        [{ id: 't', tag: 'task', fields: { link: 'b1' } }],
        [missingTargetSchema],
      ).get('t')!.total,
    ).toBeNull();
  });

  it('computes single-target rollups on notebook reads and recomputes after source and relation changes', () => {
    nb.updateTagSchema('task', [
      ...nb.getTag('task')!.fields,
      taskBookRelation,
      taskBookRollup,
      { key: 'bookCount', label: 'Book count', type: 'rollup', rollup: { relationKey: 'book', fieldKey: 'rating', aggregate: 'count' } },
    ]);
    expect(nb.getEntity('task-vet')!.fields.book).toBe('');
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBeNull();
    expect(nb.getEntity('task-vet')!.fields.bookCount).toBe(0);

    nb.updateEntityFields('task-vet', { book: 'book-hobbit' });
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBe(4);
    expect(nb.getEntity('task-vet')!.fields.bookCount).toBe(1);
    expect(nb.listEntities({ tag: 'task' }).find((entity) => entity.id === 'task-vet')!.fields.bookRating).toBe(4);
    expect(nb.getState().entities.find((entity) => entity.id === 'task-vet')!.fields.bookCount).toBe(1);
    expect(storedFields('task-vet')).toEqual({ status: 'To do', due: 'Sat, Oct 24', book: 'book-hobbit' });

    nb.updateEntityFields('book-hobbit', { rating: 5 });
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBe(5);
    nb.updateEntityFields('task-vet', { book: 'book-secret-garden' });
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBe(0);
    nb.updateEntityFields('task-vet', { book: '' });
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBeNull();
    expect(nb.getEntity('task-vet')!.fields.bookCount).toBe(0);
    expect(storedFields('task-vet')!.bookRating).toBeUndefined();
    expect(storedFields('task-vet')!.bookCount).toBeUndefined();
    expect(storedFields('task-vet')!.book).toBe('');
  });

  it('recomputes rollups through tag rename, target retag, relation target change and tag delete with undo', () => {
    nb.updateTagSchema('task', [...nb.getTag('task')!.fields, taskBookRelation, taskBookRollup]);
    nb.updateEntityFields('task-vet', { book: 'book-hobbit' });
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBe(4);

    nb.renameTag('book', 'volume');
    expect(nb.getTag('task')!.fields.find((field) => field.key === 'book')!.targetTag).toBe('volume');
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBe(4);
    const renameOp = nb.listOps().find((op) => op.action === 'rename_tag')!;
    nb.undoOp(renameOp.id);
    expect(nb.getTag('task')!.fields.find((field) => field.key === 'book')!.targetTag).toBe('book');
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBe(4);

    nb.ensureTag('reading');
    nb.setBlockTag('book-hobbit', 'reading');
    expect(nb.getEntity('task-vet')!.fields.book).toBe('book-hobbit');
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBeNull();
    nb.setBlockTag('book-hobbit', 'book');
    nb.updateEntityFields('book-hobbit', { rating: 4 });
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBe(4);

    nb.updateTagSchema(
      'task',
      nb.getTag('task')!.fields.map((field) => (field.key === 'book' ? { ...field, targetTag: 'project' } : field)),
    );
    expect(nb.getEntity('task-vet')!.fields.book).toBe('');
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBeNull();
    const retargetOp = nb.listOps().find((op) => op.action === 'update_tag_schema')!;
    nb.undoOp(retargetOp.id);
    expect(nb.getEntity('task-vet')!.fields.book).toBe('book-hobbit');
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBe(4);

    nb.deleteTag('book');
    expect(nb.getTag('book')).toBeNull();
    expect(nb.getEntity('task-vet')!.fields.book).toBe('book-hobbit');
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBeNull();
    nb.undoOp(nb.listOps().find((op) => op.action === 'delete_tag')!.id);
    expect(nb.getTag('book')).not.toBeNull();
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBe(4);
  });
});

describe('computed field lifecycle', () => {
  it('shows computed values in search, JSON export and Markdown summaries without storing them', () => {
    addBookFields([formulaDouble]);
    const hits = nb.search('8');
    expect(
      hits.some(
        (hit) =>
          hit.kind === 'entity' && hit.id === 'book-hobbit' && hit.snippet === 'Double rating: 8',
      ),
    ).toBe(true);
    const json = JSON.parse(nb.exportJSON()) as { entities: Array<{ id: string; fields: Record<string, unknown> }> };
    expect(json.entities.find((entity) => entity.id === 'book-hobbit')!.fields.doubleRating).toBe(8);
    expect(nb.exportMarkdown()).toContain('Double rating: 8');
    const snapshot = nb.exportSyncSnapshot('computed-export');
    expect(snapshot.tags.find((tag) => tag.name === 'book')!.fields.find((field) => field.key === 'doubleRating')!.formula).toBe('rating * 2');
    expect(snapshot.entities.find((entity) => entity.id === 'book-hobbit')!.fields).not.toHaveProperty('doubleRating');
    expect(storedFields('book-hobbit')!.doubleRating).toBeUndefined();
  });

  it('rejects computed keys in user and agent writes without logging or storing them', () => {
    addBookFields([formulaDouble]);
    const revision = nb.getRevision();
    for (const args of [
      () => nb.updateEntityFields('book-hobbit', { doubleRating: 99 }),
      () => nb.updateEntityFields('book-hobbit', { rating: 5, doubleRating: 99 }),
    ]) {
      expect(args).toThrow(/computed and read-only/);
    }
    expect(nb.getRevision()).toBe(revision);
    expect(nb.getEntity('book-hobbit')!.fields.rating).toBe(4);
    expect(storedFields('book-hobbit')!.doubleRating).toBeUndefined();

    nb.createConnection('claude', 'approval');
    nb.createConnection('codex', 'direct');
    expect(() => nb.agentUpdateFields('claude', 'book-hobbit', { doubleRating: 99 })).toThrow(/computed and read-only/);
    expect(() => nb.agentUpdateFields('codex', 'book-hobbit', { doubleRating: 99 })).toThrow(/computed and read-only/);
    expect(() => nb.agentCreateEntity('codex', { tag: 'book', text: 'Bad computed', fields: { doubleRating: 1 } })).toThrow(
      /computed and read-only/,
    );
    expect(nb.getRevision()).toBe(revision);
    expect(nb.listEntities({ query: 'Bad computed' })).toHaveLength(0);
    expect(storedFields('book-hobbit')!.doubleRating).toBeUndefined();
  });

  it('adds and removes computed fields through schema undo without losing source fields or storing derived values', () => {
    const bookBefore = nb.getTag('book')!;
    const hobbitBefore = storedFields('book-hobbit');
    nb.updateTagSchema('book', [...bookBefore.fields, formulaDouble]);
    expect(nb.getEntity('book-hobbit')!.fields.doubleRating).toBe(8);
    expect(storedFields('book-hobbit')).toEqual(hobbitBefore);
    const addOp = nb.listOps().find((op) => op.action === 'update_tag_schema')!;
    expect(
      (addOp.newValue as { entities: Record<string, Record<string, unknown>> }).entities['book-hobbit'],
    ).not.toHaveProperty('doubleRating');
    nb.undoOp(addOp.id);
    expect(nb.getTag('book')!.fields).toEqual(bookBefore.fields);
    expect(nb.getEntity('book-hobbit')!.fields).toEqual(hobbitBefore);
    expect(storedFields('book-hobbit')).toEqual(hobbitBefore);

    nb.updateTagSchema('book', [...bookBefore.fields, formulaDouble]);
    expect(nb.getEntity('book-hobbit')!.fields.doubleRating).toBe(8);
    const taskBefore = nb.getTag('task')!;
    nb.updateTagSchema('task', [...taskBefore.fields, taskBookRelation, taskBookRollup]);
    nb.updateEntityFields('task-vet', { book: 'book-hobbit' });
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBe(4);
    const taskStoredWithLink = storedFields('task-vet');
    expect(taskStoredWithLink).toEqual({ status: 'To do', due: 'Sat, Oct 24', book: 'book-hobbit' });

    nb.updateTagSchema('task', [...taskBefore.fields, taskBookRelation]);
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBeUndefined();
    expect(nb.getEntity('task-vet')!.fields.book).toBe('book-hobbit');
    nb.undoOp(nb.listOps().find((op) => op.action === 'update_tag_schema')!.id);
    expect(nb.getTag('task')!.fields.some((field) => field.key === 'bookRating' && field.type === 'rollup')).toBe(true);
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBe(4);
    expect(storedFields('task-vet')).toEqual(taskStoredWithLink);

    nb.updateTagSchema('task', taskBefore.fields);
    expect(nb.getEntity('task-vet')!.fields).toEqual({ status: 'To do', due: 'Sat, Oct 24' });
    expect(storedFields('task-vet')).toEqual({ status: 'To do', due: 'Sat, Oct 24' });
    nb.undoOp(nb.listOps().find((op) => op.action === 'update_tag_schema')!.id);
    expect(nb.getEntity('task-vet')!.fields.book).toBe('book-hobbit');
    expect(nb.getEntity('task-vet')!.fields.bookRating).toBe(4);
    expect(storedFields('task-vet')).toEqual(taskStoredWithLink);
    expect(storedFields('book-hobbit')).toMatchObject({
      author: hobbitBefore!.author,
      status: hobbitBefore!.status,
      rating: hobbitBefore!.rating,
    });
  });

  it('skips computed keys when retagging and derives them for the new tag', () => {
    addBookFields([formulaDouble]);
    nb.ensureTag('reading');
    nb.updateTagSchema('reading', [
      { key: 'author', label: 'Author', type: 'text', default: '' },
      { key: 'rating', label: 'Rating', type: 'rating', default: 0 },
      { key: 'doubleRating', label: 'Double rating', type: 'formula', formula: 'rating * 2' },
    ]);
    const retagged = nb.setBlockTag('book-hobbit', 'reading')!;
    expect(retagged.fields).toMatchObject({ author: 'J. R. R. Tolkien', rating: 4, doubleRating: 8 });
    expect(storedFields('book-hobbit')).toEqual({ author: 'J. R. R. Tolkien', rating: 4 });

    const oldSchema = nb.getTag('book')!;
    const newSchema = nb.getTag('reading')!;
    expect(fieldsForTagChange({ rating: 4, doubleRating: 8, author: 'X' }, oldSchema, newSchema)).toEqual({
      author: 'X',
      rating: 4,
    });

    nb.ensureTag('note');
    nb.updateTagSchema('note', [{ key: 'rating', label: 'Rating', type: 'rating', default: 0 }]);
    const note = nb.setBlockTag('book-hobbit', 'note')!;
    expect(note.fields.doubleRating).toBeUndefined();
    expect(storedFields('book-hobbit')).toEqual({ rating: 4 });
  });

  it('round-trips formula and rollup definitions through sync snapshots and recomputes after import', () => {
    addBookFields([formulaDouble]);
    nb.updateTagSchema('task', [...nb.getTag('task')!.fields, taskBookRelation, taskBookRollup]);
    nb.updateEntityFields('task-vet', { book: 'book-hobbit' });
    const snapshot = nb.exportSyncSnapshot('computed-sync');
    expect(snapshot.version).toBe(1);
    expect(snapshot.tags.find((tag) => tag.name === 'book')!.fields.find((field) => field.key === 'doubleRating')).toEqual({
      key: 'doubleRating',
      label: 'Double rating',
      type: 'formula',
      formula: 'rating * 2',
    });
    expect(snapshot.tags.find((tag) => tag.name === 'task')!.fields.find((field) => field.key === 'bookRating')).toEqual({
      key: 'bookRating',
      label: 'Book rating',
      type: 'rollup',
      rollup: { relationKey: 'book', fieldKey: 'rating', aggregate: 'avg' },
    });
    const snapshotTask = snapshot.entities.find((entity) => entity.id === 'task-vet')!;
    expect(snapshotTask.fields).toEqual({ status: 'To do', due: 'Sat, Oct 24', book: 'book-hobbit' });
    expect(snapshot.entities.find((entity) => entity.id === 'book-hobbit')!.fields).not.toHaveProperty('doubleRating');

    const other = Notebook.open(path.join(dir, 'Other.sqlite'));
    try {
      other.importSyncSnapshot(JSON.parse(JSON.stringify(snapshot)), 'computed-sync');
      expect(other.getTag('book')!.fields.find((field) => field.key === 'doubleRating')!.formula).toBe('rating * 2');
      expect(other.getTag('task')!.fields.find((field) => field.key === 'bookRating')!.rollup).toEqual({
        relationKey: 'book',
        fieldKey: 'rating',
        aggregate: 'avg',
      });
      expect(other.getEntity('book-hobbit')!.fields.doubleRating).toBe(8);
      expect(other.getEntity('task-vet')!.fields.bookRating).toBe(4);
      other.updateEntityFields('book-hobbit', { rating: 5 });
      expect(other.getEntity('book-hobbit')!.fields.doubleRating).toBe(10);
      expect(other.getEntity('task-vet')!.fields.bookRating).toBe(5);
      other.updateEntityFields('task-vet', { book: '' });
      expect(other.getEntity('task-vet')!.fields.bookRating).toBeNull();
      expect(other.exportSyncSnapshot('computed-sync').entities.find((entity) => entity.id === 'task-vet')!.fields).not.toHaveProperty('bookRating');
    } finally {
      other.close();
    }
  });

  it('filters and sorts computed columns numerically in inline queries', () => {
    addBookFields([formulaDouble]);
    const entities = nb.listEntities({ tag: 'book' });
    const tags = nb.listTags();
    const ascending = runInlineQuery(
      { version: 1, tag: 'book', filter: '', sort: 'doubleRating', direction: 'asc', limit: 10 },
      entities,
      tags,
    );
    expect(ascending.map((entity) => entity.fields.doubleRating)).toEqual([0, 8, 10, 10]);
    expect(ascending.map((entity) => entity.id)).toEqual([
      'book-secret-garden',
      'book-hobbit',
      'book-earthsea',
      'book-left-hand',
    ]);
    const filtered = runInlineQuery(
      { version: 1, tag: 'book', filter: '8', sort: 'name', direction: 'asc', limit: 10 },
      entities,
      tags,
    );
    expect(filtered.map((entity) => entity.id)).toEqual(['book-hobbit']);
    const descending = runInlineQuery(
      { version: 1, tag: 'book', filter: '', sort: 'doubleRating', direction: 'desc', limit: 2 },
      entities,
      tags,
    );
    expect(descending.map((entity) => entity.fields.doubleRating)).toEqual([10, 10]);
  });
});

describe('computed field helper exports', () => {
  it('keeps FieldDef source and computed shapes distinct', () => {
    const defs: FieldDef[] = [
      { key: 'rating', label: 'Rating', type: 'rating', default: 0 },
      { key: 'doubleRating', label: 'Double rating', type: 'formula', formula: 'rating * 2' },
      {
        key: 'bookRating',
        label: 'Book rating',
        type: 'rollup',
        rollup: { relationKey: 'book', fieldKey: 'rating', aggregate: 'avg' },
      },
    ];
    expect(defs.map((def) => def.type)).toEqual(['rating', 'formula', 'rollup']);
    expect(addTaskBookRollup().fields.find((field) => field.key === 'bookRating')!.rollup).toEqual({
      relationKey: 'book',
      fieldKey: 'rating',
      aggregate: 'avg',
    });
  });
});
