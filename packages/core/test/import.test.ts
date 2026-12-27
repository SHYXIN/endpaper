import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_IMPORT_ROWS,
  Notebook,
  parseCsvRecords,
  parseImportCell,
  parseMarkdownFieldSummary,
  parseMarkdownImport,
  splitMarkdownEntitySuffix,
  type FieldDef,
} from '../src/index.js';

let dir: string;
let file: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-import-'));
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

function storedFields(entityId: string): Record<string, unknown> {
  const raw = new DatabaseSync(file);
  try {
    const row = raw.prepare('SELECT fields_json FROM entities WHERE id = ?').get(entityId) as
      | { fields_json: string }
      | undefined;
    return row ? (JSON.parse(row.fields_json) as Record<string, unknown>) : {};
  } finally {
    raw.close();
  }
}

function importedEntities(pageId: string) {
  return nb.listEntities({ limit: 100000 }).filter((entity) => entity.pageId === pageId);
}

describe('CSV tokenizer and typed cells', () => {
  it('parses quoted commas, newlines and doubled quotes, handles CRLF and trims unquoted cells', () => {
    const csv =
      ' Name , Author ,Note\r\n "A, B" , "She said ""Hi""" ,"Line one\r\nLine two"\r\n  Plain  ,  Writer  ,  Simple  \r\n,,,\r\n';
    const records = parseCsvRecords(csv);
    expect(records.map((record) => record.row)).toEqual([1, 2, 3]);
    expect(records[0].cells).toEqual(['Name', 'Author', 'Note']);
    expect(records[1].cells).toEqual(['A, B', 'She said "Hi"', 'Line one\r\nLine two']);
    expect(records[2].cells).toEqual(['Plain', 'Writer', 'Simple']);
  });

  it('validates numbers, ratings, checkboxes, choices and dates', () => {
    const numberDef: FieldDef = { key: 'pages', label: 'Pages', type: 'number' };
    const ratingDef: FieldDef = { key: 'rating', label: 'Rating', type: 'rating' };
    const checkboxDef: FieldDef = { key: 'read', label: 'Read', type: 'checkbox' };
    const choiceDef: FieldDef = { key: 'status', label: 'Status', type: 'choice', options: ['Up next', 'Reading'] };
    const dateDef: FieldDef = { key: 'published', label: 'Published', type: 'date' };

    expect(parseImportCell(numberDef, '12.5')).toEqual({ status: 'value', value: 12.5 });
    expect(parseImportCell(numberDef, '1e3')).toEqual({ status: 'value', value: 1000 });
    expect(parseImportCell(numberDef, '-.5')).toEqual({ status: 'value', value: -0.5 });
    expect(parseImportCell(numberDef, 'many').status).toBe('invalid');
    expect(parseImportCell(numberDef, 'Infinity').status).toBe('invalid');
    expect(parseImportCell(numberDef, '   ').status).toBe('blank');

    expect(parseImportCell(ratingDef, '4')).toEqual({ status: 'value', value: 4 });
    for (const bad of ['6', '-1', '4.5', 'four']) expect(parseImportCell(ratingDef, bad).status).toBe('invalid');

    for (const yes of ['true', 'TRUE', '1', 'yes', 'Yes']) {
      expect(parseImportCell(checkboxDef, yes)).toEqual({ status: 'value', value: true });
    }
    for (const no of ['false', '0', 'NO']) {
      expect(parseImportCell(checkboxDef, no)).toEqual({ status: 'value', value: false });
    }
    expect(parseImportCell(checkboxDef, 'maybe').status).toBe('invalid');

    expect(parseImportCell(choiceDef, 'Reading')).toEqual({ status: 'value', value: 'Reading' });
    expect(parseImportCell(choiceDef, 'reading').status).toBe('invalid');
    expect(parseImportCell(choiceDef, 'Borrowed').status).toBe('invalid');

    expect(parseImportCell(dateDef, '2024-02-29')).toEqual({ status: 'value', value: '2024-02-29' });
    expect(parseImportCell(dateDef, '2026-02-30').status).toBe('invalid');
    expect(parseImportCell(dateDef, '2026-1-5').status).toBe('invalid');
    expect(parseImportCell(dateDef, '').status).toBe('blank');

    const textDef: FieldDef = { key: 'summary', label: 'Summary', type: 'text' };
    expect(parseImportCell(textDef, 'Hello, world')).toEqual({ status: 'value', value: 'Hello, world' });
  });
});

describe('Notebook.importCsv', () => {
  it('imports typed text, number, rating, checkbox, choice and date cells', () => {
    nb.ensureTag('typed');
    nb.updateTagSchema('typed', [
      { key: 'summary', label: 'Summary', type: 'text', default: '' },
      { key: 'pages', label: 'Pages', type: 'number', default: 0 },
      { key: 'score', label: 'Score', type: 'rating', default: 0 },
      { key: 'read', label: 'Read', type: 'checkbox', default: false },
      { key: 'stage', label: 'Stage', type: 'choice', options: ['Backlog', 'Active'], default: 'Backlog' },
      { key: 'due', label: 'Due', type: 'date', default: '' },
    ]);
    const csv = [
      'Name,Summary,Pages,Score,Read,Stage,Due',
      'Alpha,"Hello, world",12.5,4,yes,Active,2026-02-28',
      'Beta,Plain,2,0,NO,Backlog,2024-02-29',
      '',
    ].join('\n');
    const result = nb.importCsv({ tag: 'typed', csv });
    expect(result.kind).toBe('csv');
    expect(result.imported).toBe(2);
    expect(result.skipped).toEqual([]);
    expect(result.pageIds).toHaveLength(1);

    const entities = importedEntities(result.pageIds[0]);
    expect(entities.map((entity) => entity.name).sort()).toEqual(['Alpha', 'Beta']);
    const alpha = entities.find((entity) => entity.name === 'Alpha')!;
    const beta = entities.find((entity) => entity.name === 'Beta')!;
    expect(alpha.fields).toEqual({
      summary: 'Hello, world',
      pages: 12.5,
      score: 4,
      read: true,
      stage: 'Active',
      due: '2026-02-28',
    });
    expect(beta.fields).toEqual({
      summary: 'Plain',
      pages: 2,
      score: 0,
      read: false,
      stage: 'Backlog',
      due: '2024-02-29',
    });
    expect(typeof alpha.fields.pages).toBe('number');
    expect(typeof alpha.fields.score).toBe('number');
    expect(typeof alpha.fields.read).toBe('boolean');
    expect(storedFields(alpha.id)).toEqual(alpha.fields);
  });

  it('skips a malformed row, imports later rows, logs normal ops and persists the values', () => {
    const csv = [
      'Name,Author,Status,Rating',
      'First,Author A,Reading,4',
      'Bad,Author B,Borrowed,9',
      'Third,Author C,Finished,5',
    ].join('\n');
    const result = nb.importCsv({ tag: 'book', csv, pageTitle: 'Imported books' });
    expect(result.imported).toBe(2);
    expect(result.pageIds).toHaveLength(1);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].row).toBe(3);
    expect(result.skipped[0].message).toContain('Status');
    expect(result.skipped[0].message).toContain('Rating');
    expect(result.skipped[0].message).toContain('Borrowed');
    expect(result.skipped[0].message).toContain('9');

    const page = nb.getPage(result.pageIds[0]);
    expect(page.page.title).toBe('Imported books');
    expect(page.blocks.map((block) => block.text)).toEqual(['First', 'Third']);
    expect(page.blocks.every((block) => block.kind === 'bullet' && block.tag === 'book' && block.depth === 0)).toBe(
      true,
    );
    const entities = importedEntities(result.pageIds[0]);
    expect(entities.map((entity) => entity.name).sort()).toEqual(['First', 'Third']);
    expect(nb.listEntities({ limit: 100000 }).some((entity) => entity.name === 'Bad')).toBe(false);
    const first = entities.find((entity) => entity.name === 'First')!;
    expect(first.fields).toEqual({ author: 'Author A', status: 'Reading', rating: 4 });
    expect(typeof first.fields.rating).toBe('number');

    const ops = nb.listOps(5000);
    expect(ops.filter((op) => op.action === 'create_page' && op.targetId === result.pageIds[0])).toHaveLength(1);
    expect(
      ops.filter((op) => op.action === 'create_block' && page.blocks.some((block) => block.id === op.targetId)),
    ).toHaveLength(2);
    expect(
      ops.some(
        (op) =>
          op.action === 'update_field' &&
          op.targetId === first.id &&
          op.field === 'status' &&
          op.newValue === 'Reading',
      ),
    ).toBe(true);
    expect(
      ops.some(
        (op) => op.action === 'update_field' && op.targetId === first.id && op.field === 'rating' && op.newValue === 4,
      ),
    ).toBe(true);
    expect(ops.some((op) => op.action === 'update_field' && op.targetId === first.id && op.field === 'author')).toBe(
      true,
    );

    nb.close();
    nb = Notebook.open(file);
    const persisted = nb.listEntities({ tag: 'book' }).find((entity) => entity.name === 'First');
    expect(persisted?.fields).toEqual({ author: 'Author A', status: 'Reading', rating: 4 });
  });

  it('skips a missing name and falls back to the first column without a Name or Title header', () => {
    const missing = nb.importCsv({
      tag: 'book',
      csv: 'Name,Author,Status\n,No Name,Reading\nGood,Some Author,Finished\n',
    });
    expect(missing.imported).toBe(1);
    expect(missing.skipped).toEqual([{ row: 2, message: 'Missing name or title.' }]);
    const good = importedEntities(missing.pageIds[0])[0];
    expect(good.name).toBe('Good');
    expect(good.fields.author).toBe('Some Author');

    const fallback = nb.importCsv({
      tag: 'book',
      csv: 'Book,Author,Status\nFallback Name,Other Author,Reading\n',
    });
    expect(fallback.imported).toBe(1);
    expect(fallback.skipped).toEqual([]);
    expect(fallback.warnings.some((warning) => warning.includes('first column'))).toBe(true);
    const fallbackEntity = importedEntities(fallback.pageIds[0])[0];
    expect(fallbackEntity.name).toBe('Fallback Name');
    expect(fallbackEntity.fields).toEqual({ author: 'Other Author', status: 'Reading', rating: 0 });
    expect(fallbackEntity.fields.book).toBeUndefined();

    const titled = nb.importCsv({
      tag: 'book',
      csv: 'TITLE,AUTHOR,status\nCase Title,Case Author,Finished\n',
    });
    expect(titled.imported).toBe(1);
    const titledEntity = importedEntities(titled.pageIds[0])[0];
    expect(titledEntity.name).toBe('Case Title');
    expect(titledEntity.fields).toEqual({ author: 'Case Author', status: 'Finished', rating: 0 });
  });

  it('creates a missing target tag with text fields and keeps the values as text', () => {
    const result = nb.importCsv({
      tag: 'recipes',
      csv: 'Name,Chef,Cooking Time\nSoup,Ada,30\nStew,Grace,45\n',
    });
    expect(result.imported).toBe(2);
    expect(result.skipped).toEqual([]);
    const schema = nb.getTag('recipes')!;
    expect(schema.fields.map((field) => ({ key: field.key, label: field.label, type: field.type }))).toEqual([
      { key: 'chef', label: 'Chef', type: 'text' },
      { key: 'cooking_time', label: 'Cooking Time', type: 'text' },
    ]);
    expect(result.warnings.some((warning) => warning.includes('created with 2 text fields'))).toBe(true);
    const entities = nb.listEntities({ tag: 'recipes' });
    const soup = entities.find((entity) => entity.name === 'Soup')!;
    expect(soup.fields).toEqual({ chef: 'Ada', cooking_time: '30' });
    expect(typeof soup.fields.cooking_time).toBe('string');
    expect(storedFields(soup.id)).toEqual({ chef: 'Ada', cooking_time: '30' });
  });

  it('ignores formula and rollup columns and never stores derived values', () => {
    nb.ensureTag('computed_import');
    nb.updateTagSchema('computed_import', [
      { key: 'hours', label: 'Hours', type: 'number', default: 0 },
      { key: 'link', label: 'Link', type: 'relation', targetTag: 'book', default: '' },
      { key: 'double', label: 'Double', type: 'formula', formula: 'hours * 2' },
      {
        key: 'avg_rating',
        label: 'Average rating',
        type: 'rollup',
        rollup: { relationKey: 'link', fieldKey: 'rating', aggregate: 'avg' },
      },
    ]);
    const result = nb.importCsv({
      tag: 'computed_import',
      csv: 'Name,Hours,Double,Average rating,Link\nOne,5,999,999,The Hobbit\n',
    });
    expect(result.imported).toBe(1);
    expect(result.skipped).toEqual([]);
    expect(result.warnings.some((warning) => warning.includes('computed field "double"'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('computed field "avg_rating"'))).toBe(true);

    const entity = nb.listEntities({ tag: 'computed_import' })[0];
    expect(entity.fields.hours).toBe(5);
    expect(entity.fields.double).toBe(10);
    expect(entity.fields.avg_rating).toBe(4);
    expect(entity.fields.link).toBe('book-hobbit');
    const stored = storedFields(entity.id);
    expect(stored).toEqual({ hours: 5, link: 'book-hobbit' });
    expect('double' in stored).toBe(false);
    expect('avg_rating' in stored).toBe(false);
  });

  it('creates no page and no tag when no row is valid', () => {
    const pagesBefore = JSON.stringify(nb.listPages());
    const revisionBefore = nb.getRevision();
    const missing = nb.importCsv({ tag: 'ghost', csv: 'Name,Score\n,5\n' });
    expect(missing.imported).toBe(0);
    expect(missing.pageIds).toEqual([]);
    expect(missing.skipped).toEqual([{ row: 2, message: 'Missing name or title.' }]);
    expect(JSON.stringify(nb.listPages())).toBe(pagesBefore);
    expect(nb.getTag('ghost')).toBeNull();
    expect(nb.getRevision()).toBe(revisionBefore);

    const invalid = nb.importCsv({ tag: 'book', csv: 'Name,Rating\nBad,9\nWorse,seven\n' });
    expect(invalid.imported).toBe(0);
    expect(invalid.pageIds).toEqual([]);
    expect(invalid.skipped.map((entry) => entry.row)).toEqual([2, 3]);
    expect(invalid.skipped.every((entry) => entry.message.includes('Rating'))).toBe(true);
    expect(JSON.stringify(nb.listPages())).toBe(pagesBefore);
    expect(nb.getRevision()).toBe(revisionBefore);
    expect(nb.listEntities({ limit: 100000 }).some((entity) => entity.name === 'Bad')).toBe(false);

    const empty = nb.importCsv({ tag: 'book', csv: '\n \n' });
    expect(empty.imported).toBe(0);
    expect(empty.pageIds).toEqual([]);
    expect(empty.skipped).toHaveLength(1);
    expect(empty.skipped[0].row).toBe(1);
    expect(JSON.stringify(nb.listPages())).toBe(pagesBefore);
  });

  it('uses the requested page title or a non-empty Imported <tag> fallback', () => {
    const titled = nb.importCsv({ tag: 'book', csv: 'Name\nCustom Row\n', pageTitle: 'My Bookshelf' });
    expect(titled.imported).toBe(1);
    expect(nb.getPage(titled.pageIds[0]).page.title).toBe('My Bookshelf');

    const fallback = nb.importCsv({ tag: 'book', csv: 'Name\nFallback Row\n', pageTitle: '   ' });
    expect(fallback.imported).toBe(1);
    expect(nb.getPage(fallback.pageIds[0]).page.title).toBe('Imported book');

    const defaultTitle = nb.importCsv({ tag: 'book', csv: 'Name\nDefault Row\n' });
    expect(defaultTitle.imported).toBe(1);
    expect(nb.getPage(defaultTitle.pageIds[0]).page.title).toBe('Imported book');
  });

  it('resolves relation cells by id or unique name and leaves unresolved cells blank with a warning', () => {
    nb.ensureTag('linked');
    nb.updateTagSchema('linked', [
      { key: 'book', label: 'Book', type: 'relation', targetTag: 'book', default: '' },
    ]);
    const result = nb.importCsv({
      tag: 'linked',
      csv: 'Name,Book\nById,book-hobbit\nByName,The Hobbit\nUnknown,Missing Book\nBlank,\n',
    });
    expect(result.imported).toBe(4);
    expect(result.skipped).toEqual([]);
    const entities = nb.listEntities({ tag: 'linked' });
    expect(entities.find((entity) => entity.name === 'ById')?.fields.book).toBe('book-hobbit');
    expect(entities.find((entity) => entity.name === 'ByName')?.fields.book).toBe('book-hobbit');
    expect(entities.find((entity) => entity.name === 'Unknown')?.fields.book).toBe('');
    expect(entities.find((entity) => entity.name === 'Blank')?.fields.book).toBe('');
    expect(result.warnings.some((warning) => warning.startsWith('Row 4:') && warning.includes('Missing Book'))).toBe(
      true,
    );
    expect(result.warnings.some((warning) => warning.includes('left blank'))).toBe(true);
  });

  it(
    'stops at the 5000 data row limit with a row-numbered skip and keeps the allowed rows',
    () => {
      nb.ensureTag('bulk');
      const rows = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, index) => `Row ${index + 1}`);
      const result = nb.importCsv({ tag: 'bulk', csv: ['Name', ...rows].join('\n') });
      expect(result.imported).toBe(MAX_IMPORT_ROWS);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0].row).toBe(MAX_IMPORT_ROWS + 2);
      expect(result.skipped[0].message).toContain(String(MAX_IMPORT_ROWS));
      expect(result.warnings.some((warning) => warning.includes('stopped after'))).toBe(true);
      expect(nb.getPage(result.pageIds[0]).blocks).toHaveLength(MAX_IMPORT_ROWS);
      expect(nb.listEntities({ tag: 'bulk', limit: 100000 })).toHaveLength(MAX_IMPORT_ROWS);
    },
    60000,
  );
});

describe('Markdown parsing helpers', () => {
  it('parses field summaries without splitting commas inside values', () => {
    const parsed = parseMarkdownFieldSummary('Status: Done, Due: Sat, Oct 24, Rating: 4');
    expect(parsed.malformed).toEqual([]);
    expect(parsed.pairs).toEqual([
      { label: 'Status', value: 'Done' },
      { label: 'Due', value: 'Sat, Oct 24' },
      { label: 'Rating', value: '4' },
    ]);
    expect(parseMarkdownFieldSummary('Broken, Rating: 4').malformed).toEqual(['Broken']);
  });

  it('splits bare known-tag suffixes but keeps unknown bare hashtags as text', () => {
    const known = new Set(['book']);
    expect(splitMarkdownEntitySuffix('A title #book', known)).toMatchObject({
      text: 'A title',
      tag: 'book',
      fieldsRaw: null,
    });
    expect(splitMarkdownEntitySuffix('A title #unknown', known)).toMatchObject({
      text: 'A title #unknown',
      tag: null,
    });
    const malformed = splitMarkdownEntitySuffix('A title #book [Author: Missing', known);
    expect(malformed.malformed).toBe(true);
    expect(malformed.tag).toBeNull();
  });

  it('parses pages, headings, paragraphs, bullets, tasks, quotes, code and dividers as drafts', () => {
    const markdown = [
      '# One',
      '',
      '## Section',
      '',
      'Paragraph text.',
      '',
      '- [x] Task text #task [Status: Done]',
      '',
      '> quote one',
      '> quote two',
      '',
      '````',
      'code before',
      '',
      '```',
      'code after',
      '````',
      '',
      '---',
      '',
      '# Two',
      '',
      'Plain paragraph.',
    ].join('\n');
    const parsed = parseMarkdownImport(markdown, nb.listTags());
    expect(parsed.skipped).toEqual([]);
    expect(parsed.pages.map((page) => page.title)).toEqual(['One', 'Two']);
    const one = parsed.pages[0];
    expect(one.blocks.map((block) => block.kind)).toEqual([
      'heading',
      'paragraph',
      'task',
      'quote',
      'code',
      'divider',
    ]);
    expect(one.blocks[2]).toMatchObject({ text: 'Task text', tag: 'task', checked: true });
    expect(one.blocks[2].pairs).toEqual([{ label: 'Status', value: 'Done' }]);
    expect(one.blocks[3].text).toBe('quote one\nquote two');
    expect(one.blocks[4].text).toBe('code before\n\n```\ncode after');
    expect(parsed.pages[1].blocks[0].text).toBe('Plain paragraph.');
  });
});

describe('Notebook.importMarkdown', () => {
  it('imports an export-shaped page with every block kind and a typed book entity', () => {
    const markdown = [
      '# Imported Reading',
      '',
      '## Notes',
      '',
      'A plain paragraph.',
      '',
      '- A bullet item #book [Author: Ursula K. Le Guin, Status: Reading, Rating: 4]',
      '',
      '- [x] Done task #task [Status: Done, Due: Thu, Oct 22]',
      '',
      '- [ ] Todo task #task [Status: To do, Due: Fri, Oct 23]',
      '',
      '> First quoted line',
      '> Second quoted line',
      '',
      '```',
      'const a = 1;',
      '',
      'console.log(a);',
      '```',
      '',
      '---',
      '',
    ].join('\n');
    const result = nb.importMarkdown(markdown);
    expect(result.kind).toBe('markdown');
    expect(result.pageIds).toHaveLength(1);
    expect(result.imported).toBe(8);
    expect(result.skipped).toEqual([]);
    expect(result.warnings).toEqual([]);

    const page = nb.getPage(result.pageIds[0]);
    expect(page.page.title).toBe('Imported Reading');
    expect(page.blocks.map((block) => block.kind)).toEqual([
      'heading',
      'paragraph',
      'bullet',
      'task',
      'task',
      'quote',
      'code',
      'divider',
    ]);
    expect(page.blocks.map((block) => block.tag)).toEqual([
      null,
      null,
      'book',
      'task',
      'task',
      null,
      null,
      null,
    ]);
    expect(page.blocks[0].text).toBe('Notes');
    expect(page.blocks[1].text).toBe('A plain paragraph.');
    expect(page.blocks[2].text).toBe('A bullet item');
    expect(page.blocks[3].text).toBe('Done task');
    expect(page.blocks[4].text).toBe('Todo task');
    expect(page.blocks[5].text).toBe('First quoted line\nSecond quoted line');
    expect(page.blocks[6].text).toBe('const a = 1;\n\nconsole.log(a);');
    expect(page.blocks[7].text).toBe('');
    expect(page.blocks.every((block) => block.depth === 0)).toBe(true);

    const book = nb.getEntity(page.blocks[2].id)!;
    expect(book.fields).toEqual({ author: 'Ursula K. Le Guin', status: 'Reading', rating: 4 });
    expect(typeof book.fields.rating).toBe('number');
    expect(nb.getEntity(page.blocks[3].id)!.fields).toEqual({ status: 'Done', due: 'Thu, Oct 22' });
    expect(nb.getEntity(page.blocks[4].id)!.fields).toEqual({ status: 'To do', due: 'Fri, Oct 23' });
    expect(storedFields(book.id)).toEqual({ author: 'Ursula K. Le Guin', status: 'Reading', rating: 4 });

    const ops = nb.listOps(5000);
    expect(ops.filter((op) => op.action === 'create_page' && op.targetId === page.page.id)).toHaveLength(1);
    expect(
      ops.filter((op) => op.action === 'create_block' && page.blocks.some((block) => block.id === op.targetId)),
    ).toHaveLength(8);
    expect(
      ops.some(
        (op) =>
          op.action === 'update_field' && op.targetId === book.id && op.field === 'rating' && op.newValue === 4,
      ),
    ).toBe(true);
  });

  it('creates an unknown tag as text fields and preserves its parsed values as text', () => {
    const result = nb.importMarkdown('# Mystery\n\n- A clue #mystery [Clue: Red herring, Count: 3]\n');
    expect(result.imported).toBe(1);
    expect(result.skipped).toEqual([]);
    const schema = nb.getTag('mystery')!;
    expect(schema.fields.map((field) => ({ key: field.key, label: field.label, type: field.type }))).toEqual([
      { key: 'clue', label: 'Clue', type: 'text' },
      { key: 'count', label: 'Count', type: 'text' },
    ]);
    expect(result.warnings.some((warning) => warning.includes('created with 2 text fields'))).toBe(true);
    const page = nb.getPage(result.pageIds[0]);
    const entity = nb.getEntity(page.blocks[0].id)!;
    expect(entity.tag).toBe('mystery');
    expect(entity.fields).toEqual({ clue: 'Red herring', count: '3' });
    expect(typeof entity.fields.count).toBe('string');
    expect(storedFields(entity.id)).toEqual({ clue: 'Red herring', count: '3' });
  });

  it('records malformed blocks and field values with line numbers while importing the valid page', () => {
    const source = [
      '# Bad and Good',
      '',
      '- Good #book [Rating: 4, Author: First]',
      '',
      '- Bad rating #book [Rating: nine]',
      '',
      '- Unknown field #book [Mood: happy]',
      '',
      '- Broken suffix #book [Author: Missing bracket',
      '',
      '- Still valid #book [Status: Finished]',
      '',
      '- Mixed fields #book [Broken, Status: Finished]',
      '',
      '```',
      'unterminated code',
    ];
    const lineOf = (needle: string) => source.findIndex((line) => line.includes(needle)) + 1;
    const result = nb.importMarkdown(source.join('\n'));
    expect(result.pageIds).toHaveLength(1);
    expect(result.imported).toBe(7);
    expect(result.skipped.map((entry) => entry.row)).toEqual([lineOf('Broken suffix'), lineOf('```')]);
    expect(result.skipped[0].message).toContain('Malformed entity fields');
    expect(result.skipped[1].message).toContain('Unclosed code fence');
    expect(result.warnings.some((warning) => warning.startsWith(`Line ${lineOf('Bad rating')}:`) && warning.includes('Rating'))).toBe(
      true,
    );
    expect(result.warnings.some((warning) => warning.startsWith(`Line ${lineOf('Unknown field')}:`) && warning.includes('Mood'))).toBe(
      true,
    );
    expect(
      result.warnings.some(
        (warning) => warning.startsWith(`Line ${lineOf('Mixed fields')}:`) && warning.includes('Malformed entity field "Broken"'),
      ),
    ).toBe(true);

    const page = nb.getPage(result.pageIds[0]);
    expect(page.page.title).toBe('Bad and Good');
    expect(page.blocks.map((block) => block.kind)).toEqual([
      'bullet',
      'bullet',
      'bullet',
      'bullet',
      'bullet',
      'bullet',
      'code',
    ]);
    expect(nb.getEntity(page.blocks[0].id)!.fields).toEqual({ author: 'First', status: 'Up next', rating: 4 });
    expect(nb.getEntity(page.blocks[1].id)!.fields).toEqual({ author: '', status: 'Up next', rating: 0 });
    expect(nb.getEntity(page.blocks[2].id)!.fields).toEqual({ author: '', status: 'Up next', rating: 0 });
    expect(page.blocks[3].tag).toBeNull();
    expect(page.blocks[3].text).toBe('Broken suffix #book [Author: Missing bracket');
    expect(nb.getEntity(page.blocks[4].id)!.fields).toEqual({ author: '', status: 'Finished', rating: 0 });
    expect(nb.getEntity(page.blocks[5].id)!.fields).toEqual({ author: '', status: 'Finished', rating: 0 });
    expect(page.blocks[6].text).toBe('unterminated code');
  });

  it('warns and imports attachment and inline query summary lines as plain blocks', () => {
    const markdown = [
      '# Export leftovers',
      '',
      'Attachment: scan.pdf',
      '',
      '> Inline query · #book · filter "(none)" · sort name asc · limit 10',
      '',
      '- Kept bullet #book [Rating: 5]',
      '',
    ].join('\n');
    const result = nb.importMarkdown(markdown);
    expect(result.imported).toBe(3);
    expect(result.skipped).toEqual([]);
    expect(result.warnings.some((warning) => warning.includes('Attachments are not imported'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('Inline query summaries are imported as a plain quote'))).toBe(
      true,
    );
    const page = nb.getPage(result.pageIds[0]);
    expect(page.blocks.map((block) => block.kind)).toEqual(['paragraph', 'quote', 'bullet']);
    expect(page.blocks[0].text).toBe('Attachment: scan.pdf');
    expect(page.blocks[0].tag).toBeNull();
    expect(page.blocks[1].text).toContain('Inline query');
    expect(page.blocks[1].tag).toBeNull();
    expect(nb.getEntity(page.blocks[2].id)!.fields.rating).toBe(5);
  });

  it('uses Imported Markdown for plain Markdown without a page heading', () => {
    const result = nb.importMarkdown('Just a paragraph.\n\n- And a bullet.\n');
    expect(result.pageIds).toHaveLength(1);
    expect(result.imported).toBe(2);
    const page = nb.getPage(result.pageIds[0]);
    expect(page.page.title).toBe('Imported Markdown');
    expect(page.blocks.map((block) => block.text)).toEqual(['Just a paragraph.', 'And a bullet.']);
    expect(page.blocks.map((block) => block.kind)).toEqual(['paragraph', 'bullet']);
  });

  it('allows duplicate page titles and returns no page for empty Markdown', () => {
    const twice = nb.importMarkdown('# Same\n\nOne.\n\n# Same\n\nTwo.\n');
    expect(twice.pageIds).toHaveLength(2);
    expect(nb.getPage(twice.pageIds[0]).page.title).toBe('Same');
    expect(nb.getPage(twice.pageIds[1]).page.title).toBe('Same');
    expect(twice.imported).toBe(2);

    const pagesBefore = JSON.stringify(nb.listPages());
    const empty = nb.importMarkdown('   \n\n');
    expect(empty.imported).toBe(0);
    expect(empty.pageIds).toEqual([]);
    expect(empty.skipped).toHaveLength(1);
    expect(JSON.stringify(nb.listPages())).toBe(pagesBefore);
  });

  it('round-trips exportMarkdown into a fresh seeded notebook with block kinds and typed entity fields', () => {
    const markdown = nb.exportMarkdown();
    const originalPages = nb.listPages();
    const freshDir = mkdtempSync(path.join(tmpdir(), 'endpaper-import-fresh-'));
    const fresh = Notebook.open(path.join(freshDir, 'Fresh.sqlite'));
    try {
      const result = fresh.importMarkdown(markdown);
      expect(result.kind).toBe('markdown');
      expect(result.skipped).toEqual([]);
      expect(result.warnings).toEqual([]);
      expect(result.pageIds).toHaveLength(originalPages.length);
      expect(result.imported).toBe(15);
      expect(fresh.listPages()).toHaveLength(4);
      expect(result.pageIds.map((id) => fresh.getPage(id).page.title)).toEqual(
        originalPages.map((page) => page.title),
      );

      let entityCount = 0;
      for (let pageIndex = 0; pageIndex < originalPages.length; pageIndex += 1) {
        const beforeBlocks = nb.getPage(originalPages[pageIndex].id).blocks;
        const afterBlocks = fresh.getPage(result.pageIds[pageIndex]).blocks;
        expect(
          afterBlocks.map(({ kind, text, tag, depth }) => ({ kind, text, tag, depth })),
        ).toEqual(beforeBlocks.map(({ kind, text, tag, depth }) => ({ kind, text, tag, depth })));
        for (let blockIndex = 0; blockIndex < beforeBlocks.length; blockIndex += 1) {
          const before = beforeBlocks[blockIndex];
          if (!before.tag) continue;
          entityCount += 1;
          const beforeEntity = nb.getEntity(before.id)!;
          const afterEntity = fresh.getEntity(afterBlocks[blockIndex].id)!;
          expect(afterEntity.name).toBe(beforeEntity.name);
          expect(afterEntity.tag).toBe(beforeEntity.tag);
          expect(afterEntity.fields).toEqual(beforeEntity.fields);
        }
      }
      expect(entityCount).toBe(8);
      const hobbit = fresh
        .listEntities({ tag: 'book', limit: 100000 })
        .find((entity) => entity.name === 'The Hobbit' && entity.pageId !== 'page-today');
      expect(hobbit?.fields.rating).toBe(4);
      expect(typeof hobbit?.fields.rating).toBe('number');
      expect(hobbit?.fields.author).toBe('J. R. R. Tolkien');
      expect(hobbit?.fields.status).toBe('Up next');
      const vet = fresh
        .listEntities({ tag: 'task', limit: 100000 })
        .filter((entity) => entity.name === 'Book the vet for the dog')
        .pop();
      expect(vet?.fields).toEqual({ status: 'To do', due: 'Sat, Oct 24' });
      expect(fresh.getTag('book')).toEqual(nb.getTag('book'));
      expect(fresh.getTag('task')).toEqual(nb.getTag('task'));
    } finally {
      fresh.close();
      rmSync(freshDir, { recursive: true, force: true });
    }
  });
});
