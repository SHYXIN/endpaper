import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BLOCK_KINDS,
  Notebook,
  cleanLinkLabel,
  isHttpLinkUrl,
  linkMarkdown,
  normalizeLinkUrl,
  parseLinks,
  parseMentions,
  splitLinks,
  type BlockInput,
} from '../src/index.js';

let dir: string;
let file: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-editor-breadth-'));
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

function todayBlocks(): BlockInput[] {
  return nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
}

function codeBlock(id: string, text: string): BlockInput {
  return { id, kind: 'code', text, tag: null, depth: 0 };
}

function quoteBlock(id: string, text: string): BlockInput {
  return { id, kind: 'quote', text, tag: null, depth: 0 };
}

function dividerBlock(id: string): BlockInput {
  return { id, kind: 'divider', text: '', tag: null, depth: 0 };
}

describe('editor breadth block kinds', () => {
  it('saves code, quote, and divider blocks through the existing blocks rows and undo restores a removed one', () => {
    expect(BLOCK_KINDS).toEqual(expect.arrayContaining(['code', 'quote', 'divider']));
    const base = todayBlocks();
    const code = codeBlock('b-code-breadth', 'line one\nline two');
    const quote = quoteBlock('b-quote-breadth', 'A quoted thought');
    const divider = dividerBlock('b-divider-breadth');
    nb.savePage('page-today', [...base, code, quote, divider]);

    const saved = nb.getPage('page-today').blocks;
    expect(saved.find((block) => block.id === code.id)).toMatchObject({
      kind: 'code',
      text: 'line one\nline two',
      tag: null,
      depth: 0,
    });
    expect(saved.find((block) => block.id === quote.id)).toMatchObject({
      kind: 'quote',
      text: 'A quoted thought',
      tag: null,
    });
    expect(saved.find((block) => block.id === divider.id)).toMatchObject({ kind: 'divider', text: '', tag: null });
    const raw = new DatabaseSync(file);
    const rows = raw
      .prepare('SELECT id, kind, text, tag FROM blocks WHERE id IN (?, ?, ?) ORDER BY id')
      .all(code.id, quote.id, divider.id) as unknown as Array<{ id: string; kind: string; text: string; tag: string | null }>;
    raw.close();
    expect(rows).toEqual([
      { id: code.id, kind: 'code', text: 'line one\nline two', tag: null },
      { id: divider.id, kind: 'divider', text: '', tag: null },
      { id: quote.id, kind: 'quote', text: 'A quoted thought', tag: null },
    ]);

    nb.savePage('page-today', [...base, quote, divider]);
    expect(nb.getPage('page-today').blocks.some((block) => block.id === code.id)).toBe(false);
    const deleteOp = nb.listOps().find((op) => op.action === 'delete_block' && op.targetId === code.id)!;
    expect(deleteOp).toBeTruthy();
    nb.undoOp(deleteOp.id);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === code.id)).toMatchObject({
      kind: 'code',
      text: 'line one\nline two',
      tag: null,
    });
  });

  it('logs a kind conversion as update_block kind and undo restores the old paragraph', () => {
    const blocks = todayBlocks();
    const intro = blocks.find((block) => block.id === 'b-intro')!;
    const originalText = intro.text;
    intro.kind = 'quote';
    intro.text = 'Quoted intro';
    nb.savePage('page-today', blocks);
    const saved = nb.getPage('page-today').blocks.find((block) => block.id === 'b-intro')!;
    expect(saved).toMatchObject({ kind: 'quote', text: 'Quoted intro', tag: null });
    const kindOp = nb
      .listOps()
      .find((op) => op.action === 'update_block' && op.targetId === 'b-intro' && op.field === 'kind')!;
    expect(kindOp).toBeTruthy();
    expect(kindOp.oldValue).toBe('paragraph');
    expect(kindOp.newValue).toBe('quote');
    nb.undoOp(kindOp.id);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'b-intro')).toMatchObject({
      kind: 'paragraph',
      text: 'Quoted intro',
      tag: null,
    });
    expect(originalText.length).toBeGreaterThan(0);
  });

  it('rejects tags on code, quote, and divider blocks and rejects a non-empty divider without writing', () => {
    const before = todayBlocks();
    const baseline = JSON.stringify(before);
    const revision = nb.getRevision();
    const invalid: BlockInput[] = [
      { id: 'b-bad-code', kind: 'code', text: 'code', tag: 'book', depth: 0 },
      { id: 'b-bad-quote', kind: 'quote', text: 'quote', tag: 'task', depth: 0 },
      { id: 'b-bad-divider-tag', kind: 'divider', text: '', tag: 'book', depth: 0 },
      { id: 'b-bad-divider-text', kind: 'divider', text: 'not empty', tag: null, depth: 0 },
      { id: 'b-bad-divider-space', kind: 'divider', text: ' ', tag: null, depth: 0 },
    ];
    for (const block of invalid) {
      expect(() => nb.savePage('page-today', [...before, block])).toThrow(/cannot have a tag|must be empty/);
      expect(JSON.stringify(todayBlocks())).toBe(baseline);
      expect(nb.getRevision()).toBe(revision);
    }
  });

  it('exports fenced code that guards backticks, quote prefixes, dividers, and keeps blocks in JSON and sync', () => {
    const page = nb.createPage('Formatting scratch');
    const codeText = 'const mention = "@[page:page-reading]";\nconst fence = ```;\nconsole.log(mention, fence);';
    nb.savePage(page.id, [
      {
        id: 'b-format-paragraph',
        kind: 'paragraph',
        text: 'Intro [Endpaper](https://example.com/docs) and @[page:page-reading].',
        tag: null,
        depth: 0,
      },
      codeBlock('b-format-code', codeText),
      quoteBlock('b-format-quote', 'First line\nSecond line'),
      dividerBlock('b-format-divider'),
    ]);

    const markdown = nb.exportMarkdown();
    expect(markdown).toContain('Intro [Endpaper](https://example.com/docs) and @Reading list.');
    expect(markdown).toContain(
      '````\nconst mention = "@[page:page-reading]";\nconst fence = ```;\nconsole.log(mention, fence);\n````',
    );
    expect(markdown).toContain('> First line\n> Second line\n\n---');
    expect(markdown).toContain('# Formatting scratch');

    const exported = JSON.parse(nb.exportJSON());
    const exportedPage = exported.pages.find((candidate: { id: string }) => candidate.id === page.id);
    expect(
      exportedPage.blocks.map((block: { id: string; kind: string; text: string; tag: string | null }) => ({
        id: block.id,
        kind: block.kind,
        text: block.text,
        tag: block.tag,
      })),
    ).toEqual([
      { id: 'b-format-paragraph', kind: 'paragraph', text: 'Intro [Endpaper](https://example.com/docs) and @[page:page-reading].', tag: null },
      { id: 'b-format-code', kind: 'code', text: codeText, tag: null },
      { id: 'b-format-quote', kind: 'quote', text: 'First line\nSecond line', tag: null },
      { id: 'b-format-divider', kind: 'divider', text: '', tag: null },
    ]);

    const snapshot = nb.exportSyncSnapshot('breadth-test');
    expect(snapshot.blocks.find((block) => block.id === 'b-format-code')).toMatchObject({
      kind: 'code',
      text: codeText,
      tag: null,
    });
    expect(snapshot.blocks.find((block) => block.id === 'b-format-quote')).toMatchObject({
      kind: 'quote',
      text: 'First line\nSecond line',
      tag: null,
    });
    expect(snapshot.blocks.find((block) => block.id === 'b-format-divider')).toMatchObject({
      kind: 'divider',
      text: '',
      tag: null,
    });
    const copy = Notebook.open(path.join(dir, 'copy.sqlite'));
    try {
      copy.importSyncSnapshot(snapshot, 'breadth-test');
      expect(
        copy.getPage(page.id).blocks.map(({ id, kind, text, tag }) => ({ id, kind, text, tag })),
      ).toEqual([
        { id: 'b-format-paragraph', kind: 'paragraph', text: 'Intro [Endpaper](https://example.com/docs) and @[page:page-reading].', tag: null },
        { id: 'b-format-code', kind: 'code', text: codeText, tag: null },
        { id: 'b-format-quote', kind: 'quote', text: 'First line\nSecond line', tag: null },
        { id: 'b-format-divider', kind: 'divider', text: '', tag: null },
      ]);
    } finally {
      copy.close();
    }
  });

  it('keeps code mentions out of page links and backlinks, skips dividers in search, and keeps code search text raw', () => {
    const source = nb.createPage('Breadth links');
    nb.savePage(source.id, [
      codeBlock('b-code-mention', 'Code @[page:page-reading] @[entity:book-hobbit] needle-in-code'),
      quoteBlock('b-quote-mention', 'Quote @[page:page-reading].'),
      dividerBlock('b-divider-links'),
      { id: 'b-plain-search', kind: 'paragraph', text: 'plain search needle', tag: null, depth: 0 },
    ]);

    const outgoing = nb.getPageLinks(source.id).outgoing;
    expect(outgoing).toEqual([{ kind: 'page', id: 'page-reading', label: 'Reading list', exists: true }]);
    expect(outgoing.some((link) => link.id === 'book-hobbit')).toBe(false);
    const backlinks = nb.getPageLinks('page-reading').backlinks.map((backlink) => backlink.blockId);
    expect(backlinks).toContain('b-quote-mention');
    expect(backlinks).not.toContain('b-code-mention');

    const codeHit = nb.search('needle-in-code').find((hit) => hit.kind === 'block' && hit.id === 'b-code-mention');
    expect(codeHit).toBeTruthy();
    expect(codeHit?.text).toContain('@[page:page-reading]');
    expect(codeHit?.snippet).toContain('@[page:page-reading] @[entity:book-hobbit] needle-in-code');
    expect(codeHit?.snippet).not.toContain('@Reading list');
    expect(nb.search('plain search needle').some((hit) => hit.id === 'b-plain-search')).toBe(true);

    // Defensive skip: even a malformed divider text stored by another process is ignored.
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE blocks SET text = 'divider-only-needle' WHERE id = 'b-divider-links'").run();
    raw.close();
    expect(nb.search('divider-only-needle')).toEqual([]);
    expect(nb.getPageLinks(source.id).outgoing).toEqual([
      { kind: 'page', id: 'page-reading', label: 'Reading list', exists: true },
    ]);
    expect(nb.getPageLinks('page-reading').backlinks.map((backlink) => backlink.blockId)).not.toContain(
      'b-divider-links',
    );
  });

  it('validates only http and https link URLs, escapes link labels, and keeps labels and URLs out of mention parsing', () => {
    expect(isHttpLinkUrl('https://example.com/docs')).toBe(true);
    expect(isHttpLinkUrl(' http://localhost:3000/path ')).toBe(true);
    expect(isHttpLinkUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpLinkUrl('data:text/html,hi')).toBe(false);
    expect(isHttpLinkUrl('ftp://example.com')).toBe(false);
    expect(isHttpLinkUrl('example.com')).toBe(false);
    expect(isHttpLinkUrl(null)).toBe(false);

    expect(normalizeLinkUrl('https://example.com/docs')).toBe('https://example.com/docs');
    expect(normalizeLinkUrl('http://Example.com')).toBe('http://example.com/');
    expect(normalizeLinkUrl('https://example.com/a(b)[c]{d}')).toBe('https://example.com/a%28b%29%5Bc%5D%7Bd%7D');
    for (const invalid of [
      '',
      '   ',
      'javascript:alert(1)',
      'data:text/html,hi',
      'ftp://example.com',
      'mailto:someone@example.com',
      'example.com',
      '//example.com',
      'file:///c:/notes.txt',
    ]) {
      expect(normalizeLinkUrl(invalid), invalid).toBeNull();
    }

    expect(cleanLinkLabel('  a\nb  ')).toBe('a b');
    expect(linkMarkdown('a [b]\nc', 'https://example.com')).toBe('[a \\[b\\] c](https://example.com)');
    expect(splitLinks('[a \\[b\\] c](https://example.com)')).toEqual([
      { type: 'link', label: 'a [b] c', url: 'https://example.com' },
    ]);
    const parts = splitLinks('before [One](https://a.test/x) mid [Two](http://b.test) after');
    expect(parts).toEqual([
      { type: 'text', text: 'before ' },
      { type: 'link', label: 'One', url: 'https://a.test/x' },
      { type: 'text', text: ' mid ' },
      { type: 'link', label: 'Two', url: 'http://b.test' },
      { type: 'text', text: ' after' },
    ]);
    expect(parseLinks('[bad](javascript:alert(1)) and [ok](https://example.com)')).toEqual([
      { label: 'ok', url: 'https://example.com' },
    ]);

    const mentionLikeLabel = linkMarkdown('@[page:page-reading]', 'https://example.com');
    expect(mentionLikeLabel).toBe('[@\\[page:page-reading\\]](https://example.com)');
    expect(parseMentions(mentionLikeLabel)).toEqual([]);
    expect(splitLinks(mentionLikeLabel)[0]).toEqual({
      type: 'link',
      label: '@[page:page-reading]',
      url: 'https://example.com',
    });

    const mentionLikeUrl = normalizeLinkUrl('https://example.com/@[page:page-reading]');
    expect(mentionLikeUrl).toBe('https://example.com/@%5Bpage:page-reading%5D');
    expect(parseMentions(mentionLikeUrl ?? '')).toEqual([]);
    expect(parseMentions('See @[page:page-reading] and [docs](https://example.com/docs)')).toEqual([
      { kind: 'page', id: 'page-reading' },
    ]);
  });
});
