import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_INLINE_ATTACHMENT_BYTES,
  Notebook,
  attachmentByteLength,
  attachmentText,
  isImageAttachment,
  parseAttachment,
  type AttachmentSpec,
  type BlockInput,
} from '../src/index.js';
import { MAX_ATTACHMENT_FILE_NAME_LENGTH } from '../src/attachments.js';

let dir: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-attachments-'));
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

function pngSpec(overrides: Partial<AttachmentSpec> = {}): AttachmentSpec {
  return { version: 1, fileName: 'photo.png', mimeType: 'image/png', data: 'AQID', ...overrides };
}

function attachmentBlock(id: string, overrides: Partial<AttachmentSpec> = {}): BlockInput {
  return { id, kind: 'attachment', tag: null, depth: 0, text: attachmentText(pngSpec(overrides)) };
}

function todayBlocks(): BlockInput[] {
  return nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
}

describe('attachment helpers', () => {
  it('parses and round-trips canonical JSON, trimming the file name and mime type', () => {
    const spec = pngSpec();
    expect(parseAttachment(attachmentText(spec))).toEqual(spec);
    expect(attachmentText(spec)).toBe('{"version":1,"fileName":"photo.png","mimeType":"image/png","data":"AQID"}');

    const messy = JSON.stringify(
      { data: 'AQID', mimeType: ' image/png ', fileName: '  photo.png  ', version: 1 },
      null,
      2,
    );
    const parsed = parseAttachment(messy);
    expect(parsed).toEqual(spec);
    expect(attachmentText(parsed!)).toBe(attachmentText(spec));
  });

  it('rejects invalid JSON, wrong shapes, bad names, mime types and base64', () => {
    const base = pngSpec({ fileName: 'notes.txt', mimeType: 'text/plain' });
    for (const bad of [
      'not json',
      '',
      'null',
      '[]',
      '"text"',
      JSON.stringify({ ...base, version: 2 }),
      JSON.stringify({ ...base, version: '1' }),
      JSON.stringify({ ...base, fileName: '' }),
      JSON.stringify({ ...base, fileName: '   ' }),
      JSON.stringify({ ...base, fileName: 'x'.repeat(MAX_ATTACHMENT_FILE_NAME_LENGTH + 1) }),
      JSON.stringify({ ...base, fileName: 42 }),
      JSON.stringify({ ...base, mimeType: '' }),
      JSON.stringify({ ...base, mimeType: '   ' }),
      JSON.stringify({ ...base, mimeType: null }),
      JSON.stringify({ version: 1, fileName: 'notes.txt', mimeType: 'text/plain' }),
      JSON.stringify({ ...base, data: 'not base64!' }),
      JSON.stringify({ ...base, data: 'AAA' }),
      JSON.stringify({ ...base, data: 'AAAA====' }),
      JSON.stringify({ ...base, data: 'AA=A' }),
      JSON.stringify({ ...base, data: 'AQID\n' }),
      JSON.stringify({ ...base, data: 42 }),
    ]) {
      expect(parseAttachment(bad), bad.slice(0, 80)).toBeNull();
    }
    expect(parseAttachment(JSON.stringify({ ...base, fileName: 'x'.repeat(MAX_ATTACHMENT_FILE_NAME_LENGTH) }))).not.toBeNull();
  });

  it('measures decoded bytes, accepts base64 padding, and detects image mime types', () => {
    expect(attachmentByteLength(pngSpec({ data: 'AQID' }))).toBe(3);
    expect(attachmentByteLength(pngSpec({ data: 'AA==' }))).toBe(1);
    expect(attachmentByteLength(pngSpec({ data: 'AAAA' }))).toBe(3);
    expect(attachmentByteLength(pngSpec({ data: '' }))).toBe(0);

    expect(isImageAttachment(pngSpec())).toBe(true);
    expect(isImageAttachment(pngSpec({ mimeType: 'IMAGE/JPEG' }))).toBe(true);
    expect(isImageAttachment(pngSpec({ mimeType: 'image/svg+xml' }))).toBe(true);
    expect(isImageAttachment(pngSpec({ mimeType: 'application/pdf' }))).toBe(false);
    expect(isImageAttachment(pngSpec({ mimeType: 'text/plain' }))).toBe(false);
  });

  it('enforces the 5 MB decoded byte cap for legacy inline version 1 blocks', () => {
    const maxData = Buffer.alloc(MAX_INLINE_ATTACHMENT_BYTES).toString('base64');
    const atLimit = pngSpec({ data: maxData });
    expect(parseAttachment(attachmentText(atLimit))).not.toBeNull();
    expect(attachmentByteLength(atLimit)).toBe(MAX_INLINE_ATTACHMENT_BYTES);

    const tooBig = pngSpec({ data: Buffer.alloc(MAX_INLINE_ATTACHMENT_BYTES + 1).toString('base64') });
    expect(parseAttachment(attachmentText(tooBig))).toBeNull();
  });
});

describe('attachment blocks in the notebook', () => {
  it('savePage canonicalizes attachment text, rejects invalid attachments and rejects a tag', () => {
    const before = todayBlocks();
    const raw = JSON.stringify(
      { version: 1, data: 'AQID', fileName: '  note.txt  ', mimeType: ' text/plain ' },
      null,
      2,
    );
    nb.savePage('page-today', [
      ...before,
      { id: 'b-attach', kind: 'attachment', tag: null, depth: 0, text: raw },
    ]);
    const saved = nb.getPage('page-today').blocks.find((block) => block.id === 'b-attach')!;
    expect(saved.kind).toBe('attachment');
    expect(saved.tag).toBeNull();
    expect(saved.text).toBe('{"version":1,"fileName":"note.txt","mimeType":"text/plain","data":"AQID"}');

    const withAttachment = todayBlocks();
    const without = withAttachment.filter((block) => block.id !== 'b-attach');
    const invalid = [
      { text: 'not json', tag: null },
      { text: JSON.stringify({ version: 2, fileName: 'a.txt', mimeType: 'text/plain', data: 'AQID' }), tag: null },
      { text: JSON.stringify({ version: 1, fileName: 'a.txt', mimeType: 'text/plain', data: '***' }), tag: null },
      { text: attachmentText(pngSpec()), tag: 'book' },
      { text: 'plain text', tag: 'book' },
    ];
    for (const bad of invalid) {
      expect(() =>
        nb.savePage('page-today', [
          ...without,
          { id: 'b-attach-bad', kind: 'attachment', tag: bad.tag, depth: 0, text: bad.text },
        ]),
      ).toThrow(/attachment/i);
      expect(todayBlocks()).toEqual(withAttachment);
    }
  });

  it('keeps attachment names, base64, and mention-like text out of search, links, and backlinks', () => {
    const before = todayBlocks();
    const data = Buffer.from('@[page:page-reading] hidden search needle').toString('base64');
    nb.savePage('page-today', [
      ...before,
      attachmentBlock('b-attach-search', {
        fileName: 'mention-needle-abc.txt',
        mimeType: 'text/plain',
        data,
      }),
    ]);
    expect(nb.search('mention-needle-abc')).toEqual([]);
    expect(nb.search('hidden search needle')).toEqual([]);
    expect(nb.search(data.slice(0, 12))).toEqual([]);
    expect(nb.search('version')).toEqual([]);
    expect(nb.search('"mimeType"')).toEqual([]);
    expect(nb.getPageLinks('page-today').outgoing).toEqual([]);

    const reading = nb
      .getPage('page-reading')
      .blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    nb.savePage('page-reading', [
      ...reading,
      attachmentBlock('b-attach-backlink', {
        fileName: '@[page:page-today] ref.txt',
        mimeType: 'text/plain',
        data: Buffer.from('see @[page:page-today]').toString('base64'),
      }),
    ]);
    expect(nb.getPageLinks('page-reading').outgoing).toEqual([]);
    expect(nb.getPageLinks('page-today').backlinks).toEqual([]);
    expect(nb.getPageLinks('page-today').outgoing).toEqual([]);
  });

  it('exports readable Markdown, keeps JSON and sync snapshots, and undo restores a removed attachment', () => {
    const original = todayBlocks();
    const spec = pngSpec({
      fileName: 'diagram.png',
      data: Buffer.from('binary-payload').toString('base64'),
    });
    nb.savePage('page-today', [
      ...original,
      { id: 'b-attach-export', kind: 'attachment', tag: null, depth: 0, text: attachmentText(spec) },
    ]);

    const markdown = nb.exportMarkdown();
    expect(markdown).toContain('Attachment: diagram.png');
    expect(markdown).not.toContain(spec.data);
    expect(markdown).not.toContain('"fileName"');
    expect(markdown).not.toContain('"mimeType"');

    const exported = JSON.parse(nb.exportJSON());
    const exportedBlock = exported.pages
      .find((page: { id: string }) => page.id === 'page-today')
      .blocks.find((block: { id: string }) => block.id === 'b-attach-export');
    expect(exportedBlock).toMatchObject({
      id: 'b-attach-export',
      kind: 'attachment',
      tag: null,
      text: attachmentText(spec),
    });

    const snapshot = nb.exportSyncSnapshot('attachment-test');
    expect(snapshot.blocks.find((block) => block.id === 'b-attach-export')).toMatchObject({
      kind: 'attachment',
      tag: null,
      text: attachmentText(spec),
    });
    const copy = Notebook.open(path.join(dir, 'copy.sqlite'));
    try {
      copy.importSyncSnapshot(snapshot, 'attachment-test');
      expect(copy.getPage('page-today').blocks.find((block) => block.id === 'b-attach-export')?.text).toBe(
        attachmentText(spec),
      );
    } finally {
      copy.close();
    }

    nb.savePage('page-today', original);
    expect(nb.getPage('page-today').blocks.some((block) => block.id === 'b-attach-export')).toBe(false);
    const deleteOp = nb
      .listOps()
      .find((op) => op.action === 'delete_block' && op.targetId === 'b-attach-export')!;
    expect(deleteOp).toBeTruthy();
    nb.undoOp(deleteOp.id);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'b-attach-export')?.text).toBe(
      attachmentText(spec),
    );
  });
});
