import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Notebook,
  mentionToken,
  parseMentions,
  renderMentions,
  splitMentions,
  stripMentions,
  type Backlink,
  type BlockInput,
  type PageLinks,
} from '../src/index.js';

let dir: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-mentions-'));
  nb = Notebook.open(path.join(dir, 'Notebook.sqlite'));
});

afterEach(() => {
  try {
    nb.close();
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true });
});

function paragraph(id: string, text: string): BlockInput {
  return { id, kind: 'paragraph', text, tag: null, depth: 0 };
}

function query(id: string, filter: string): BlockInput {
  return {
    id,
    kind: 'query',
    text: JSON.stringify({ version: 1, tag: 'book', filter, sort: 'name', direction: 'asc', limit: 10 }),
    tag: null,
    depth: 0,
  };
}

describe('mention token helpers', () => {
  it('round-trips page and entity tokens and keeps repeated mentions in order', () => {
    expect(mentionToken('page', 'page-reading')).toBe('@[page:page-reading]');
    expect(mentionToken('entity', 'book-hobbit')).toBe('@[entity:book-hobbit]');

    const text =
      'See @[page:page-reading] and @[entity:book-hobbit], then @[page:page-reading] again with @[entity:id-with:special/chars].';
    expect(parseMentions(text)).toEqual([
      { kind: 'page', id: 'page-reading' },
      { kind: 'entity', id: 'book-hobbit' },
      { kind: 'page', id: 'page-reading' },
      { kind: 'entity', id: 'id-with:special/chars' },
    ]);
    for (const part of splitMentions(text)) {
      if (part.type === 'mention') expect(mentionToken(part.kind, part.id)).toBe(`@[${part.kind}:${part.id}]`);
    }
    expect(splitMentions('Plain text only')).toEqual([{ type: 'text', text: 'Plain text only' }]);
    expect(parseMentions('Plain text only')).toEqual([]);
  });

  it('keeps malformed tokens as literal text and rejects ids that cannot round-trip', () => {
    const malformed =
      '@[page:] @[entity:two words] @[unknown:id] @[Page:page-today] @[page:unclosed @[entity:missing-bracket';
    expect(parseMentions(malformed)).toEqual([]);
    expect(splitMentions(malformed)).toEqual([{ type: 'text', text: malformed }]);
    expect(stripMentions(malformed)).toBe(malformed);

    const mixed = 'Before @[page:page-reading] @[page:bad id] after';
    expect(parseMentions(mixed)).toEqual([{ kind: 'page', id: 'page-reading' }]);
    expect(stripMentions(mixed)).toBe('Before  @[page:bad id] after');
    expect(renderMentions(mixed, (ref) => (ref.kind === 'page' ? 'Reading list' : undefined))).toBe(
      'Before @Reading list @[page:bad id] after',
    );
    expect(() => mentionToken('page', '')).toThrow();
    expect(() => mentionToken('entity', 'with space')).toThrow();
    expect(() => mentionToken('entity', 'with]bracket')).toThrow();
  });

  it('renders labels from current names and falls back to the id when a target is gone', () => {
    expect(
      renderMentions('See @[page:page-reading], @[entity:book-hobbit], and @[entity:gone].', (ref) =>
        ref.kind === 'page' ? 'Reading list' : ref.id === 'book-hobbit' ? 'The Hobbit' : undefined,
      ),
    ).toBe('See @Reading list, @The Hobbit, and @gone.');
  });
});

describe('Notebook page links', () => {
  it('returns unique outgoing mentions in first-seen order, with current labels and missing targets', () => {
    const source = nb.createPage('Mention source');
    nb.savePage(source.id, [
      paragraph('b-links-a', 'See @[page:page-reading] then @[entity:book-hobbit].'),
      paragraph(
        'b-links-b',
        'Again @[page:page-reading], @[entity:missing-entity], @[page:missing-page], and @[entity:book-hobbit].',
      ),
      query('b-links-query', '@[page:page-today]'),
    ]);

    const links = nb.getPageLinks(source.id);
    expect(links.outgoing).toEqual([
      { kind: 'page', id: 'page-reading', label: 'Reading list', exists: true },
      { kind: 'entity', id: 'book-hobbit', label: 'The Hobbit', exists: true },
      { kind: 'entity', id: 'missing-entity', label: 'missing-entity', exists: false },
      { kind: 'page', id: 'missing-page', label: 'missing-page', exists: false },
    ]);
    expect(links.backlinks).toEqual([]);
    expect(links.outgoing.some((link) => link.id === 'page-today')).toBe(false);
    expect(() => nb.getPageLinks('missing-page')).toThrow(/Page not found/);
  });

  it('scans backlinks from every page, ignores query blocks and page rows, and renders readable snippets', () => {
    const source = nb.createPage('Mention source');
    nb.savePage(source.id, [
      paragraph('b-backlink-a', 'Read @[page:page-reading] and @[entity:book-hobbit] before Friday.'),
      query('b-backlink-query', '@[page:page-reading]'),
    ]);
    const second = nb.createPage('Second source');
    nb.savePage(second.id, [paragraph('b-backlink-b', 'Return to @[page:page-reading].')]);
    const titleOnly = nb.createPage('@[page:page-reading] title only');

    const readingBlocks = nb
      .getPage('page-reading')
      .blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    readingBlocks.push(paragraph('b-backlink-self', 'Self @[page:page-reading].'));
    nb.savePage('page-reading', readingBlocks);

    const links: PageLinks = nb.getPageLinks('page-reading');
    expect(links.backlinks.map((backlink) => backlink.blockId).sort()).toEqual(
      ['b-backlink-a', 'b-backlink-b', 'b-backlink-self'].sort(),
    );
    expect(links.backlinks.some((backlink) => backlink.blockId === 'b-backlink-query')).toBe(false);
    expect(links.backlinks.some((backlink) => backlink.blockId === titleOnly.id)).toBe(false);
    const fromSource = links.backlinks.find((backlink) => backlink.blockId === 'b-backlink-a') as Backlink;
    expect(fromSource).toMatchObject({ pageId: source.id, pageTitle: 'Mention source' });
    expect(fromSource.snippet).toContain('@Reading list');
    expect(fromSource.snippet).toContain('@The Hobbit');
    expect(fromSource.snippet).not.toContain('@[');
    expect(fromSource.snippet.length).toBeLessThanOrEqual(160);
    expect(links.backlinks.find((backlink) => backlink.blockId === 'b-backlink-b')).toMatchObject({
      pageId: second.id,
      pageTitle: 'Second source',
    });
    expect(links.backlinks.find((backlink) => backlink.blockId === 'b-backlink-self')?.pageId).toBe('page-reading');

    const sourceLinks = nb.getPageLinks(source.id);
    expect(sourceLinks.outgoing.some((link) => link.id === 'page-today')).toBe(false);
    expect(nb.getPageLinks(titleOnly.id).outgoing).toEqual([]);
  });

  it('shortens long backlink text around the readable mention without exposing the stored token', () => {
    const source = nb.createPage('Long mention');
    nb.savePage(source.id, [
      paragraph('b-long-link', `${'Filler words. '.repeat(30)}Read @[page:page-reading] near the end.`),
    ]);
    const backlink = nb.getPageLinks('page-reading').backlinks.find((item) => item.blockId === 'b-long-link')!;
    expect(backlink.snippet).toContain('@Reading list');
    expect(backlink.snippet).not.toContain('@[');
    expect(backlink.snippet.length).toBeLessThanOrEqual(160);
  });

  it('resolves renamed labels live and keeps stored tokens, exports, sync snapshots, and op_log unchanged by reads', () => {
    const source = nb.createPage('Rename source');
    nb.savePage(source.id, [
      paragraph('b-rename-link', 'Read @[page:page-reading] and @[entity:book-hobbit].'),
    ]);

    nb.renamePage('page-reading', 'Reading queue');
    const today = nb
      .getPage('page-today')
      .blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    today.find((block) => block.id === 'book-hobbit')!.text = 'The Hobbit (annotated)';
    nb.savePage('page-today', today);

    const revisionBeforeRead = nb.getRevision();
    const opsBeforeRead = nb.listOps(5000).length;
    const blocksBeforeRead = nb.getPage(source.id).blocks;
    const links = nb.getPageLinks(source.id);
    expect(links.outgoing).toEqual([
      { kind: 'page', id: 'page-reading', label: 'Reading queue', exists: true },
      { kind: 'entity', id: 'book-hobbit', label: 'The Hobbit (annotated)', exists: true },
    ]);
    const backlinks = nb.getPageLinks('page-reading').backlinks;
    expect(backlinks.find((backlink) => backlink.blockId === 'b-rename-link')?.snippet).toBe(
      'Read @Reading queue and @The Hobbit (annotated).',
    );
    expect(nb.getRevision()).toBe(revisionBeforeRead);
    expect(nb.listOps(5000).length).toBe(opsBeforeRead);
    expect(nb.getPage(source.id).blocks).toEqual(blocksBeforeRead);

    const storedToken = '@[page:page-reading]';
    const exported = JSON.parse(nb.exportJSON());
    const exportedBlock = exported.pages
      .find((page: { id: string }) => page.id === source.id)
      .blocks.find((block: { id: string }) => block.id === 'b-rename-link');
    expect(exportedBlock.text).toContain(storedToken);
    expect(exportedBlock.text).toContain('@[entity:book-hobbit]');

    const markdown = nb.exportMarkdown();
    expect(markdown).toContain('Read @Reading queue and @The Hobbit (annotated).');
    expect(markdown).not.toContain('@[page:page-reading]');
    expect(markdown).not.toContain('@[entity:book-hobbit]');

    const snapshot = nb.exportSyncSnapshot('mention-test');
    expect(snapshot.blocks.find((block) => block.id === 'b-rename-link')?.text).toBe(
      'Read @[page:page-reading] and @[entity:book-hobbit].',
    );
  });

  it('keeps raw stored text in search hits while rendering mention tokens in snippets', () => {
    const source = nb.createPage('Searchable mention');
    nb.savePage(source.id, [paragraph('b-search-link', 'Read @[page:page-reading] now.')]);
    const hit = nb
      .search('@[page:page-reading]')
      .find((candidate) => candidate.kind === 'block' && candidate.id === 'b-search-link');
    expect(hit).toBeTruthy();
    expect(hit?.text).toBe('Read @[page:page-reading] now.');
    expect(hit?.snippet).toBe('Read @Reading list now.');
  });
});
