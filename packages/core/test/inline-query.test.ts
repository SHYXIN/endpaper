import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Notebook,
  parseInlineQuery,
  runInlineQuery,
  type EntityRecord,
  type InlineQuerySpec,
  type TagSchema,
} from '../src/index.js';

const tags: TagSchema[] = [
  {
    name: 'book',
    icon: 'book',
    color: 'green',
    fields: [
      { key: 'author', label: 'Author', type: 'text' },
      { key: 'rating', label: 'Rating', type: 'rating' },
      { key: 'pages', label: 'Pages', type: 'number' },
      { key: 'status', label: 'Status', type: 'choice', options: ['Up next', 'Reading', 'Finished'] },
    ],
  },
  {
    name: 'task',
    icon: 'check',
    color: 'blue',
    fields: [{ key: 'status', label: 'Status', type: 'choice', options: ['To do', 'Done'] }],
  },
];

function book(id: string, name: string, fields: Record<string, unknown>): EntityRecord {
  return { id, tag: 'book', name, fields, blockId: id, pageId: 'page-today', position: 0 };
}

const allEntities: EntityRecord[] = [
  book('book-hobbit', 'The Hobbit', { author: 'J. R. R. Tolkien', rating: 4, pages: 310, status: 'Finished' }),
  book('book-garden', 'The Secret Garden', { author: 'Frances Hodgson Burnett', rating: 0, pages: 90, status: 'Up next' }),
  book('book-earthsea', 'A Wizard of Earthsea', { author: 'Ursula K. Le Guin', rating: 5, pages: 1200, status: 'Finished' }),
  book('book-darkness', 'The Left Hand of Darkness', { author: 'Ursula K. Le Guin', rating: 2, pages: 400, status: 'Reading' }),
  book('book-empty', 'Notes with no rating', { author: '', status: 'Up next' }),
  {
    id: 'task-one',
    tag: 'task',
    name: 'The Hobbit reading log',
    fields: { status: 'To do' },
    blockId: 'task-one',
    pageId: 'page-today',
    position: 0,
  },
];

function spec(overrides: Partial<InlineQuerySpec> = {}): InlineQuerySpec {
  return { version: 1, tag: 'book', filter: '', sort: 'name', direction: 'asc', limit: 10, ...overrides };
}

function ids(entities: EntityRecord[]): string[] {
  return entities.map((entity) => entity.id);
}

describe('parseInlineQuery', () => {
  it('parses a complete spec and round-trips canonical JSON', () => {
    const original: InlineQuerySpec = {
      version: 1,
      tag: 'book',
      filter: 'Tolkien',
      sort: 'rating',
      direction: 'desc',
      limit: 3,
    };
    expect(parseInlineQuery(JSON.stringify(original))).toEqual(original);
    expect(JSON.stringify(parseInlineQuery(JSON.stringify(original)))).toBe(JSON.stringify(original));
  });

  it('fills defaults for missing optional fields and clamps the limit to 1..50', () => {
    expect(parseInlineQuery('{"version":1,"tag":"book"}')).toEqual({
      version: 1,
      tag: 'book',
      filter: '',
      sort: 'name',
      direction: 'asc',
      limit: 10,
    });
    expect(parseInlineQuery('{"version":1,"tag":"book","filter":"","sort":"name","direction":"asc","limit":0}')?.limit).toBe(1);
    expect(parseInlineQuery('{"version":1,"tag":"book","limit":-5}')?.limit).toBe(1);
    expect(parseInlineQuery('{"version":1,"tag":"book","limit":51}')?.limit).toBe(50);
    expect(parseInlineQuery('{"version":1,"tag":"book","limit":999}')?.limit).toBe(50);
    expect(parseInlineQuery('{"version":1,"tag":"book","limit":12.9}')?.limit).toBe(12);
    expect(parseInlineQuery('{"version":1,"tag":"book","limit":1}')?.limit).toBe(1);
    expect(parseInlineQuery('{"version":1,"tag":"book","limit":50}')?.limit).toBe(50);
  });

  it('rejects invalid JSON and bad shapes', () => {
    const invalid = [
      'not json',
      '',
      '[]',
      'null',
      '42',
      '"book"',
      '{"tag":"book"}',
      '{"version":2,"tag":"book"}',
      '{"version":"1","tag":"book"}',
      '{"version":1}',
      '{"version":1,"tag":""}',
      '{"version":1,"tag":"   "}',
      '{"version":1,"tag":5}',
      '{"version":1,"tag":"book","filter":5}',
      '{"version":1,"tag":"book","filter":null}',
      '{"version":1,"tag":"book","sort":""}',
      '{"version":1,"tag":"book","sort":null}',
      '{"version":1,"tag":"book","direction":"up"}',
      '{"version":1,"tag":"book","direction":1}',
      '{"version":1,"tag":"book","limit":"10"}',
      '{"version":1,"tag":"book","limit":null}',
      '{"version":1,"tag":"book","limit":true}',
    ];
    for (const text of invalid) expect(parseInlineQuery(text), text).toBeNull();
  });
});

describe('runInlineQuery', () => {
  it('scopes to the exact tag and never mutates its inputs', () => {
    const before = JSON.stringify(allEntities);
    const input = [...allEntities];
    const scoped = runInlineQuery(spec(), input, tags);
    expect(ids(scoped)).toEqual(['book-earthsea', 'book-empty', 'book-hobbit', 'book-darkness', 'book-garden']);
    expect(scoped.every((entity) => entity.tag === 'book')).toBe(true);
    expect(ids(runInlineQuery(spec({ tag: 'task' }), input, tags))).toEqual(['task-one']);
    expect(runInlineQuery(spec({ tag: 'BOOK' }), input, tags)).toEqual([]);
    expect(runInlineQuery(spec({ tag: 'missing-tag' }), input, tags)).toEqual([]);
    expect(JSON.stringify(allEntities)).toBe(before);
    expect(input.map((entity) => entity.id)).toEqual(allEntities.map((entity) => entity.id));
  });

  it('filters case-insensitively on the entity name and field values', () => {
    expect(ids(runInlineQuery(spec({ filter: 'hobbit' }), allEntities, tags))).toEqual(['book-hobbit']);
    expect(ids(runInlineQuery(spec({ filter: 'TOLKIEN' }), allEntities, tags))).toEqual(['book-hobbit']);
    expect(ids(runInlineQuery(spec({ filter: 'finished' }), allEntities, tags))).toEqual(['book-earthsea', 'book-hobbit']);
    expect(ids(runInlineQuery(spec({ filter: 'ursula' }), allEntities, tags))).toEqual(['book-earthsea', 'book-darkness']);
    expect(ids(runInlineQuery(spec({ filter: '310' }), allEntities, tags))).toEqual(['book-hobbit']);
    expect(runInlineQuery(spec({ filter: 'no-such-value' }), allEntities, tags)).toEqual([]);
    expect(runInlineQuery(spec({ filter: '' }), allEntities, tags)).toHaveLength(5);
  });

  it('sorts by name and by a text field in both directions with empty values last', () => {
    expect(ids(runInlineQuery(spec(), allEntities, tags))).toEqual([
      'book-earthsea',
      'book-empty',
      'book-hobbit',
      'book-darkness',
      'book-garden',
    ]);
    expect(ids(runInlineQuery(spec({ direction: 'desc' }), allEntities, tags))).toEqual([
      'book-garden',
      'book-darkness',
      'book-hobbit',
      'book-empty',
      'book-earthsea',
    ]);
    expect(ids(runInlineQuery(spec({ sort: 'author' }), allEntities, tags))).toEqual([
      'book-garden',
      'book-hobbit',
      'book-earthsea',
      'book-darkness',
      'book-empty',
    ]);
    expect(ids(runInlineQuery(spec({ sort: 'author', direction: 'desc' }), allEntities, tags))).toEqual([
      'book-earthsea',
      'book-darkness',
      'book-hobbit',
      'book-garden',
      'book-empty',
    ]);
  });

  it('sorts number and rating fields numerically and keeps empty values last in both directions', () => {
    expect(ids(runInlineQuery(spec({ sort: 'rating' }), allEntities, tags))).toEqual([
      'book-garden',
      'book-darkness',
      'book-hobbit',
      'book-earthsea',
      'book-empty',
    ]);
    expect(ids(runInlineQuery(spec({ sort: 'rating', direction: 'desc' }), allEntities, tags))).toEqual([
      'book-earthsea',
      'book-hobbit',
      'book-darkness',
      'book-garden',
      'book-empty',
    ]);
    expect(ids(runInlineQuery(spec({ sort: 'pages' }), allEntities, tags))).toEqual([
      'book-garden',
      'book-hobbit',
      'book-darkness',
      'book-earthsea',
      'book-empty',
    ]);
    expect(ids(runInlineQuery(spec({ sort: 'pages', direction: 'desc' }), allEntities, tags))).toEqual([
      'book-earthsea',
      'book-darkness',
      'book-hobbit',
      'book-garden',
      'book-empty',
    ]);
  });

  it('limits the result set and falls back to name sorting for an unknown field', () => {
    expect(ids(runInlineQuery(spec({ limit: 2 }), allEntities, tags))).toEqual(['book-earthsea', 'book-empty']);
    expect(ids(runInlineQuery(spec({ limit: 1, direction: 'desc' }), allEntities, tags))).toEqual(['book-garden']);
    expect(ids(runInlineQuery(spec({ limit: 0 }), allEntities, tags))).toEqual(['book-earthsea']);
    expect(runInlineQuery(spec({ limit: 500 }), allEntities, tags)).toHaveLength(5);
    expect(ids(runInlineQuery(spec({ sort: 'missing-field' }), allEntities, tags))).toEqual(
      ids(runInlineQuery(spec(), allEntities, tags)),
    );
    expect(ids(runInlineQuery(spec({ sort: 'status' }), allEntities, tags))).toEqual([
      'book-earthsea',
      'book-hobbit',
      'book-darkness',
      'book-empty',
      'book-garden',
    ]);
  });
});

describe('query blocks in the notebook', () => {
  let dir: string;
  let file: string;
  let nb: Notebook;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'endpaper-inline-query-'));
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

  function blocks() {
    return nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
  }

  it('stores canonical JSON with tag null and rejects invalid query blocks', () => {
    const next = [
      ...blocks(),
      { id: 'b-inline-books', kind: 'query' as const, tag: null, depth: 0, text: '{"version":1,"tag":"book"}' },
    ];
    nb.savePage('page-today', next);
    const saved = nb.getPage('page-today').blocks.find((block) => block.id === 'b-inline-books')!;
    expect(saved.kind).toBe('query');
    expect(saved.tag).toBeNull();
    expect(saved.text).toBe(JSON.stringify({ version: 1, tag: 'book', filter: '', sort: 'name', direction: 'asc', limit: 10 }));

    const before = blocks();
    const without = before.filter((block) => block.id !== 'b-inline-books');
    for (const bad of [
      { text: 'not json', tag: null },
      { text: '{"version":2,"tag":"book"}', tag: null },
      { text: '{"version":1,"tag":"book","limit":"many"}', tag: null },
      { text: '{"version":1,"tag":"book"}', tag: 'book' },
    ]) {
      expect(() =>
        nb.savePage('page-today', [...without, { id: 'b-inline-bad', kind: 'query', tag: bad.tag, depth: 0, text: bad.text }]),
      ).toThrow(/query/i);
      expect(blocks()).toEqual(before);
    }
  });

  it('keeps query JSON out of search and writes a summary to Markdown while JSON keeps the block', () => {
    const initial = blocks();
    const queryText = JSON.stringify({
      version: 1,
      tag: 'book',
      filter: 'Tolkien',
      sort: 'name',
      direction: 'asc',
      limit: 10,
    });
    nb.savePage('page-today', [
      ...initial,
      { id: 'b-inline-books', kind: 'query', tag: null, depth: 0, text: queryText },
    ]);

    const hits = nb.search('tolkien');
    expect(hits.map((hit) => hit.id)).toEqual(['book-hobbit']);
    expect(hits.some((hit) => hit.kind === 'block')).toBe(false);
    expect(nb.search('version')).toEqual([]);
    expect(nb.search('"direction"')).toEqual([]);

    const markdown = nb.exportMarkdown();
    expect(markdown).toContain('> Inline query · #book · filter "Tolkien" · sort name asc · limit 10');
    expect(markdown).not.toContain('{"version":1');
    expect(markdown).not.toContain('"direction":"asc"');

    const exported = JSON.parse(nb.exportJSON());
    const exportedBlock = exported.pages.find((page: { id: string }) => page.id === 'page-today').blocks.find(
      (block: { id: string }) => block.id === 'b-inline-books',
    );
    expect(exportedBlock).toMatchObject({ id: 'b-inline-books', kind: 'query', text: queryText, tag: null });

    nb.savePage('page-today', initial);
    expect(nb.getPage('page-today').blocks.some((block) => block.id === 'b-inline-books')).toBe(false);
    expect(nb.getPage('page-today').blocks).toHaveLength(13);
  });
});
