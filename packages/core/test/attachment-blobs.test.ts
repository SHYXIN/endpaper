import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ATTACHMENT_BLOB_CHUNK_BYTES,
  MAX_ATTACHMENT_BYTES,
  MAX_INLINE_ATTACHMENT_BYTES,
  Notebook,
  attachmentByteLength,
  attachmentText,
  decryptSnapshot,
  deriveSyncKey,
  encryptSnapshot,
  isImageAttachment,
  mergeSnapshots,
  parseAttachment,
  type AttachmentSpec,
  type AttachmentSpecV2,
  type BlockInput,
  type SyncSnapshotBlob,
  type SyncSnapshotData,
} from '../src/index.js';

let dir: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-blobs-'));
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

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function todayBlocks(): BlockInput[] {
  return nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
}

function attachmentInput(id: string, spec: AttachmentSpec): BlockInput {
  return { id, kind: 'attachment', tag: null, depth: 0, text: attachmentText(spec) };
}

function writeSource(name: string, bytes: Uint8Array): string {
  const filePath = path.join(dir, name);
  writeFileSync(filePath, bytes);
  return filePath;
}

describe('version 2 attachment references', () => {
  it('parses canonical v2 text and rejects unknown or invalid shapes', () => {
    const blobId = 'a'.repeat(64);
    const spec: AttachmentSpecV2 = {
      version: 2,
      fileName: ' report.pdf ',
      mimeType: ' application/pdf ',
      blobId,
      size: 1234,
    };
    const parsed = parseAttachment(JSON.stringify(spec));
    expect(parsed).toEqual({ version: 2, fileName: 'report.pdf', mimeType: 'application/pdf', blobId, size: 1234 });
    expect(attachmentText(parsed!)).toBe(
      `{"version":2,"fileName":"report.pdf","mimeType":"application/pdf","blobId":"${blobId}","size":1234}`,
    );
    expect(attachmentByteLength(parsed!)).toBe(1234);
    expect(isImageAttachment(parsed!)).toBe(false);
    expect(isImageAttachment({ version: 2, fileName: 'x.png', mimeType: 'IMAGE/PNG', blobId, size: 1 })).toBe(true);
    expect(MAX_ATTACHMENT_BYTES).toBeGreaterThan(5 * 1024 * 1024);
    expect(MAX_INLINE_ATTACHMENT_BYTES).toBe(5 * 1024 * 1024);

    const good = { version: 2, fileName: 'a.bin', mimeType: 'application/octet-stream', blobId, size: 1 };
    for (const bad of [
      { ...good, blobId: 'A'.repeat(64) },
      { ...good, blobId: 'a'.repeat(63) },
      { ...good, blobId: 'g'.repeat(64) },
      { ...good, blobId: 42 },
      { ...good, size: -1 },
      { ...good, size: 1.5 },
      { ...good, size: '1' },
      { ...good, size: MAX_ATTACHMENT_BYTES + 1 },
      { ...good, size: undefined },
      { ...good, blobId: undefined },
      { ...good, data: 'AQID' },
      { ...good, version: 3 },
      { ...good, version: '2' },
      { ...good, fileName: '' },
      { ...good, mimeType: '' },
      { version: 2, fileName: 'a.bin', mimeType: 'text/plain', blobId },
    ]) {
      expect(parseAttachment(JSON.stringify(bad)), JSON.stringify(bad).slice(0, 120)).toBeNull();
    }
    const legacy = { version: 1, fileName: 'a.txt', mimeType: 'text/plain', data: 'AQID', blobId };
    expect(parseAttachment(JSON.stringify(legacy))).toBeNull();
  });

  it('keeps the legacy inline cap at 5 MB while v2 accepts a 6 MB reference', () => {
    const atInlineLimit = Buffer.alloc(MAX_INLINE_ATTACHMENT_BYTES).toString('base64');
    expect(parseAttachment(attachmentText({ version: 1, fileName: 'a.bin', mimeType: 'application/octet-stream', data: atInlineLimit }))).not.toBeNull();
    const overInline = Buffer.alloc(MAX_INLINE_ATTACHMENT_BYTES + 1).toString('base64');
    expect(parseAttachment(attachmentText({ version: 1, fileName: 'a.bin', mimeType: 'application/octet-stream', data: overInline }))).toBeNull();
    const ref = parseAttachment(
      attachmentText({
        version: 2,
        fileName: 'a.bin',
        mimeType: 'application/octet-stream',
        blobId: 'a'.repeat(64),
        size: 6 * 1024 * 1024,
      }),
    );
    expect(ref?.version).toBe(2);
    expect(attachmentByteLength(ref!)).toBe(6 * 1024 * 1024);
  });
});

describe('streaming blob imports', () => {
  it('imports a >5 MB file into multiple chunks, dedupes identical bytes and round-trips exactly', async () => {
    const bytes = randomBytes(6 * 1024 * 1024 + 321);
    const source = writeSource('big.bin', bytes);
    const spec = await nb.importAttachmentFile(source, {
      fileName: ' large sample.bin ',
      mimeType: ' application/octet-stream ',
    });
    expect(spec.version).toBe(2);
    expect(spec.fileName).toBe('large sample.bin');
    expect(spec.mimeType).toBe('application/octet-stream');
    expect(spec.size).toBe(bytes.length);
    expect(spec.size).toBeGreaterThan(MAX_INLINE_ATTACHMENT_BYTES);
    expect(spec.blobId).toBe(sha256Hex(bytes));

    const info = nb.getAttachmentBlobInfo(spec.blobId)!;
    expect(info.size).toBe(bytes.length);
    expect(info.chunkCount).toBe(Math.ceil(bytes.length / ATTACHMENT_BLOB_CHUNK_BYTES));
    expect(info.chunkCount).toBeGreaterThan(1);
    expect(nb.listAttachmentBlobs()).toEqual([info]);
    expect(nb.verifyAttachmentBlob(spec.blobId)).toBe(true);

    const raw = new DatabaseSync(nb.filePath);
    try {
      const rows = raw
        .prepare('SELECT seq, length(data) AS len FROM attachment_blob_chunks WHERE blob_id = ? ORDER BY seq')
        .all(spec.blobId) as Array<{ seq: number; len: number }>;
      expect(rows).toHaveLength(info.chunkCount);
      expect(Number(rows[0].len)).toBe(ATTACHMENT_BLOB_CHUNK_BYTES);
      expect(rows.reduce((sum, row) => sum + Number(row.len), 0)).toBe(bytes.length);
    } finally {
      raw.close();
    }

    const chunks = [...nb.iterateAttachmentBlobChunks(spec.blobId)];
    expect(chunks.length).toBe(info.chunkCount);
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);

    const blocksBefore = todayBlocks();
    nb.savePage('page-today', [...blocksBefore, attachmentInput('b-big', spec)]);
    const saved = nb.getPage('page-today').blocks.find((block) => block.id === 'b-big')!;
    expect(saved.text).toBe(attachmentText(spec));
    expect(saved.text.length).toBeLessThan(300);
    expect(saved.text).not.toContain('"data"');
    expect(saved.text).not.toContain(bytes.subarray(0, 96).toString('base64'));
    expect(Object.keys(JSON.parse(saved.text)).sort()).toEqual(['blobId', 'fileName', 'mimeType', 'size', 'version']);

    // Importing the same bytes again, even under another name, stores no new blob.
    const again = await nb.importAttachmentFile(source, { fileName: 'copy.bin', mimeType: '' });
    expect(again.blobId).toBe(spec.blobId);
    expect(again.mimeType).toBe('application/octet-stream');
    expect(nb.listAttachmentBlobs()).toHaveLength(1);

    // Different bytes of the same length get a different content id.
    const otherBytes = Buffer.from(bytes);
    otherBytes[otherBytes.length - 1] ^= 0xff;
    const otherSource = writeSource('other.bin', otherBytes);
    const other = await nb.importAttachmentFile(otherSource, { fileName: 'big.bin', mimeType: '' });
    expect(other.blobId).not.toBe(spec.blobId);
    expect(nb.listAttachmentBlobs()).toHaveLength(2);

    const out = path.join(dir, 'exported.bin');
    nb.writeAttachmentBlobToFile(spec.blobId, out);
    expect(readFileSync(out).equals(bytes)).toBe(true);
  });

  it('imports an empty file as a zero-chunk blob', async () => {
    const source = writeSource('empty.txt', Buffer.alloc(0));
    const spec = await nb.importAttachmentFile(source, { fileName: 'empty.txt', mimeType: 'text/plain' });
    expect(spec.size).toBe(0);
    expect(nb.getAttachmentBlobInfo(spec.blobId)).toMatchObject({ size: 0, chunkCount: 0 });
    expect([...nb.iterateAttachmentBlobChunks(spec.blobId)]).toEqual([]);
    expect(nb.verifyAttachmentBlob(spec.blobId)).toBe(true);
    nb.savePage('page-today', [...todayBlocks(), attachmentInput('b-empty', spec)]);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'b-empty')?.text).toBe(attachmentText(spec));
    const out = path.join(dir, 'empty-out.txt');
    nb.writeAttachmentBlobToFile(spec.blobId, out);
    expect(existsSync(out)).toBe(true);
    expect(readFileSync(out).length).toBe(0);
    const exported = JSON.parse(nb.exportJSON());
    expect(exported.blobs).toHaveLength(1);
    expect(exported.blobs[0]).toMatchObject({ id: spec.blobId, size: 0, chunks: [] });
  });

  it('validates file names and the source path', async () => {
    const source = writeSource('name.bin', Buffer.from('abc'));
    await expect(nb.importAttachmentFile(source, { fileName: '   ' })).rejects.toThrow(/file name/i);
    await expect(nb.importAttachmentFile(source, { fileName: 'x'.repeat(201) })).rejects.toThrow(/file name/i);
    await expect(nb.importAttachmentFile(path.join(dir, 'missing.bin'))).rejects.toThrow();
    await expect(nb.importAttachmentFile('')).rejects.toThrow(/file path/i);
  });
});

describe('blob validation and cleanup', () => {
  it('rejects missing or mismatched blob metadata before any op is written', async () => {
    const before = todayBlocks();
    const opCount = nb.listOps(5000).length;
    const missing: AttachmentSpecV2 = {
      version: 2,
      fileName: 'missing.txt',
      mimeType: 'text/plain',
      blobId: 'b'.repeat(64),
      size: 12,
    };
    expect(() =>
      nb.savePage('page-today', [...before, attachmentInput('b-missing', missing)]),
    ).toThrow(/Attachment blob not found or damaged/);
    expect(nb.listOps(5000).length).toBe(opCount);
    expect(todayBlocks()).toEqual(before);

    const bytes = Buffer.from('twelve bytes');
    const spec = await nb.importAttachmentFile(writeSource('small.txt', bytes), {
      fileName: 'small.txt',
      mimeType: 'text/plain',
    });
    expect(() =>
      nb.savePage('page-today', [...before, attachmentInput('b-wrong-size', { ...spec, size: spec.size + 1 })]),
    ).toThrow(/Attachment blob not found or damaged/);
    expect(nb.listOps(5000).length).toBe(opCount);

    const raw = new DatabaseSync(nb.filePath);
    try {
      raw.prepare('UPDATE attachment_blobs SET size = ? WHERE id = ?').run(spec.size - 1, spec.blobId);
    } finally {
      raw.close();
    }
    expect(() =>
      nb.savePage('page-today', [...before, attachmentInput('b-corrupt', spec)]),
    ).toThrow(/Attachment blob not found or damaged/);
    expect(todayBlocks()).toEqual(before);
  });

  it('removes a partial extraction file when a stored chunk is missing or damaged', async () => {
    const bytes = randomBytes(2 * 1024 * 1024 + 5);
    const spec = await nb.importAttachmentFile(writeSource('two-chunks.bin', bytes), {
      fileName: 'two-chunks.bin',
      mimeType: 'application/octet-stream',
    });
    expect(nb.getAttachmentBlobInfo(spec.blobId)!.chunkCount).toBe(3);
    const raw = new DatabaseSync(nb.filePath);
    try {
      raw.prepare('DELETE FROM attachment_blob_chunks WHERE blob_id = ? AND seq = 1').run(spec.blobId);
    } finally {
      raw.close();
    }
    const out = path.join(dir, 'partial.bin');
    expect(() => nb.writeAttachmentBlobToFile(spec.blobId, out)).toThrow(/damaged/);
    expect(existsSync(out)).toBe(false);
    expect(nb.verifyAttachmentBlob(spec.blobId)).toBe(false);
  });
});

describe('legacy inline migration', () => {
  it('migrates v1 blocks with undoable update_block ops and keeps old op rows intact', () => {
    const bytes = randomBytes(1024);
    const legacy: AttachmentSpec = {
      version: 1,
      fileName: 'legacy.png',
      mimeType: 'image/png',
      data: bytes.toString('base64'),
    };
    const legacyText = attachmentText(legacy);
    nb.savePage('page-today', [...todayBlocks(), attachmentInput('b-legacy', legacy)]);
    const opsBefore = nb.listOps(5000).map((op) => ({ id: op.id, action: op.action, oldValue: op.oldValue, newValue: op.newValue }));
    expect(parseAttachment(nb.getPage('page-today').blocks.find((block) => block.id === 'b-legacy')!.text)?.version).toBe(1);

    const result = nb.migrateLegacyAttachments();
    expect(result.migrated).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.opIds).toHaveLength(1);
    const migratedBlock = nb.getPage('page-today').blocks.find((block) => block.id === 'b-legacy')!;
    const migrated = parseAttachment(migratedBlock.text) as AttachmentSpecV2;
    expect(migrated).toMatchObject({
      version: 2,
      fileName: 'legacy.png',
      mimeType: 'image/png',
      blobId: sha256Hex(bytes),
      size: bytes.length,
    });
    expect(migratedBlock.text).not.toContain(legacy.data);
    expect(nb.verifyAttachmentBlob(migrated.blobId)).toBe(true);
    const op = nb.getOp(result.opIds[0])!;
    expect(op).toMatchObject({
      action: 'update_block',
      targetId: 'b-legacy',
      field: 'text',
      oldValue: legacyText,
      newValue: migratedBlock.text,
    });
    expect(op.summary).toContain('moved attachment "legacy.png" to blob storage');

    // The earlier op rows are untouched and no second migration runs.
    for (const before of opsBefore) {
      const after = nb.getOp(before.id)!;
      expect({ id: after.id, action: after.action, oldValue: after.oldValue, newValue: after.newValue }).toEqual(before);
    }
    expect(nb.migrateLegacyAttachments()).toEqual({ migrated: 0, skipped: 0, opIds: [] });

    const undo = nb.undoOp(result.opIds[0]);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'b-legacy')!.text).toBe(legacyText);
    nb.redoOp(undo.id);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'b-legacy')!.text).toBe(migratedBlock.text);
  });

  it('imports old snapshots that carry inline v1 attachments and no blobs field', () => {
    const bytes = Buffer.from('old notebook snapshot bytes');
    const legacy: AttachmentSpec = {
      version: 1,
      fileName: 'old.txt',
      mimeType: 'text/plain',
      data: bytes.toString('base64'),
    };
    nb.savePage('page-today', [...todayBlocks(), attachmentInput('b-old', legacy)]);
    const snapshot = JSON.parse(JSON.stringify(nb.exportSyncSnapshot('legacy-sync'))) as SyncSnapshotData;
    expect(snapshot.blobs).toEqual([]);
    delete snapshot.blobs;

    const copy = Notebook.open(path.join(dir, 'legacy-copy.sqlite'));
    try {
      copy.importSyncSnapshot(snapshot, 'legacy-sync');
      const block = copy.getPage('page-today').blocks.find((candidate) => candidate.id === 'b-old')!;
      expect(block.text).toBe(attachmentText(legacy));
      expect(copy.listAttachmentBlobs()).toEqual([]);
      expect(copy.migrateLegacyAttachments().migrated).toBe(1);
      const migrated = parseAttachment(copy.getPage('page-today').blocks.find((candidate) => candidate.id === 'b-old')!.text) as AttachmentSpecV2;
      expect(migrated.version).toBe(2);
      expect(migrated.blobId).toBe(sha256Hex(bytes));
      expect(copy.verifyAttachmentBlob(migrated.blobId)).toBe(true);
    } finally {
      copy.close();
    }
  });
});

describe('sync, export and versions carry blobs', () => {
  it('encrypts blobs inside sync snapshots, round-trips them and rejects missing blobs on import', async () => {
    const bytes = randomBytes(6 * 1024 * 1024 + 7);
    const spec = await nb.importAttachmentFile(writeSource('secret-name.bin', bytes), {
      fileName: 'secret-name.bin',
      mimeType: 'application/octet-stream',
    });
    nb.savePage('page-today', [...todayBlocks(), attachmentInput('b-sync', spec)]);
    const snapshot = nb.exportSyncSnapshot('blob-sync');
    expect(snapshot.blobs).toHaveLength(1);
    const blob = snapshot.blobs![0];
    expect(blob.id).toBe(spec.blobId);
    expect(blob.size).toBe(bytes.length);
    expect(blob.chunks.length).toBe(nb.getAttachmentBlobInfo(spec.blobId)!.chunkCount);
    expect(Buffer.concat(blob.chunks.map((chunk) => Buffer.from(chunk, 'base64'))).equals(bytes)).toBe(true);
    expect(snapshot.blocks.find((block) => block.id === 'b-sync')!.text).toBe(attachmentText(spec));

    const key = deriveSyncKey('correct horse battery staple', 'blob-sync');
    const envelope = encryptSnapshot(snapshot, key, 'blob-sync');
    expect(JSON.stringify(envelope)).not.toContain(blob.chunks[0].slice(0, 40));
    expect(JSON.stringify(envelope)).not.toContain('secret-name.bin');
    const decrypted = decryptSnapshot(envelope, key, 'blob-sync');
    expect(decrypted.blobs?.[0].id).toBe(spec.blobId);

    const copy = Notebook.open(path.join(dir, 'sync-copy.sqlite'));
    try {
      copy.importSyncSnapshot(decrypted, 'blob-sync');
      expect(copy.getAttachmentBlobInfo(spec.blobId)?.size).toBe(bytes.length);
      expect(copy.getPage('page-today').blocks.find((block) => block.id === 'b-sync')?.text).toBe(attachmentText(spec));
      const out = path.join(dir, 'copy-out.bin');
      copy.writeAttachmentBlobToFile(spec.blobId, out);
      expect(readFileSync(out).equals(bytes)).toBe(true);
    } finally {
      copy.close();
    }

    const missing = JSON.parse(JSON.stringify(decrypted)) as SyncSnapshotData;
    missing.blobs = [];
    const missingCopy = Notebook.open(path.join(dir, 'missing-copy.sqlite'));
    try {
      expect(() => missingCopy.importSyncSnapshot(missing, 'blob-sync')).toThrow(/Attachment blob not found or damaged/);
      expect(missingCopy.listPages()).toHaveLength(2);
      expect(missingCopy.getPage('page-today').blocks.some((block) => block.kind === 'attachment')).toBe(false);
      expect(missingCopy.listAttachmentBlobs()).toEqual([]);
    } finally {
      missingCopy.close();
    }

    const corrupt = JSON.parse(JSON.stringify(decrypted)) as SyncSnapshotData;
    corrupt.blobs![0].size += 1;
    const corruptCopy = Notebook.open(path.join(dir, 'corrupt-copy.sqlite'));
    try {
      expect(() => corruptCopy.importSyncSnapshot(corrupt, 'blob-sync')).toThrow(/Invalid attachment blob snapshot/);
    } finally {
      corruptCopy.close();
    }
  });

  it('merges blob stores as a content-addressed union and reports same-id differences', async () => {
    const bytes = randomBytes(1024);
    const spec = await nb.importAttachmentFile(writeSource('merge.bin', bytes), {
      fileName: 'merge.bin',
      mimeType: 'application/octet-stream',
    });
    const base = nb.exportSyncSnapshot('merge-blobs');
    const record = nb.exportSyncSnapshot('merge-blobs').blobs![0];
    const local: SyncSnapshotData = { ...base, blobs: [record] };
    const remote: SyncSnapshotData = { ...base, blobs: [] };
    const merged = mergeSnapshots(base, local, remote);
    expect(merged.ok).toBe(true);
    if (merged.ok) expect(merged.snapshot.blobs?.map((blob) => blob.id)).toEqual([spec.blobId]);

    const both: SyncSnapshotData = { ...base, blobs: [JSON.parse(JSON.stringify(record)) as SyncSnapshotBlob] };
    const equalMerge = mergeSnapshots(base, local, both);
    expect(equalMerge.ok).toBe(true);
    if (equalMerge.ok) expect(equalMerge.snapshot.blobs).toHaveLength(1);

    const conflicting = JSON.parse(JSON.stringify(record)) as SyncSnapshotBlob;
    conflicting.chunks = [Buffer.from('different bytes').toString('base64')];
    conflicting.size = 15;
    const conflictRemote: SyncSnapshotData = { ...base, blobs: [conflicting] };
    const conflict = mergeSnapshots(base, local, conflictRemote);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.details.map((detail) => detail.id)).toContain(`blob:${spec.blobId}`);
    }
    const resolved = mergeSnapshots(base, local, conflictRemote, {
      resolutions: { [`blob:${spec.blobId}`]: 'remote' },
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.snapshot.blobs?.[0]).toEqual(conflicting);
  });

  it('keeps blob bytes in JSON export while Markdown writes only the name', async () => {
    const bytes = randomBytes(6 * 1024 * 1024 + 19);
    const spec = await nb.importAttachmentFile(writeSource('report.bin', bytes), {
      fileName: 'report.bin',
      mimeType: 'application/octet-stream',
    });
    nb.savePage('page-today', [...todayBlocks(), attachmentInput('b-json', spec)]);
    const markdown = nb.exportMarkdown();
    expect(markdown).toContain('Attachment: report.bin');
    expect(markdown).not.toContain(spec.blobId);
    expect(markdown).not.toContain(bytes.subarray(0, 60).toString('base64'));
    expect(markdown).not.toContain('"mimeType"');

    const exported = JSON.parse(nb.exportJSON());
    expect(exported.blobs).toHaveLength(1);
    const record = exported.blobs[0] as SyncSnapshotBlob;
    expect(record.id).toBe(spec.blobId);
    expect(record.chunks.length).toBeGreaterThan(1);
    expect(Buffer.concat(record.chunks.map((chunk) => Buffer.from(chunk, 'base64'))).equals(bytes)).toBe(true);
    const exportedBlock = exported.pages
      .find((page: { id: string }) => page.id === 'page-today')
      .blocks.find((block: { id: string }) => block.id === 'b-json');
    expect(exportedBlock.text).toBe(attachmentText(spec));
    expect(exportedBlock.text.length).toBeLessThan(300);
  });

  it('restores version snapshots with their blobs even after local blob rows were removed', async () => {
    const bytes = randomBytes(1024 * 1024 + 3);
    const spec = await nb.importAttachmentFile(writeSource('version.bin', bytes), {
      fileName: 'version.bin',
      mimeType: 'application/octet-stream',
    });
    nb.savePage('page-today', [...todayBlocks(), attachmentInput('b-version', spec)]);
    const version = nb.saveVersion('with blob');

    nb.savePage('page-today', todayBlocks().filter((block) => block.id !== 'b-version'));
    const raw = new DatabaseSync(nb.filePath);
    try {
      raw.exec('PRAGMA foreign_keys = ON;');
      raw.prepare('DELETE FROM attachment_blobs WHERE id = ?').run(spec.blobId);
    } finally {
      raw.close();
    }
    expect(nb.getAttachmentBlobInfo(spec.blobId)).toBeNull();

    const restored = nb.restoreVersion(version.id);
    expect(restored.op.action).toBe('restore_version');
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'b-version')?.text).toBe(attachmentText(spec));
    expect(nb.getAttachmentBlobInfo(spec.blobId)?.size).toBe(bytes.length);
    expect(nb.verifyAttachmentBlob(spec.blobId)).toBe(true);
    const out = path.join(dir, 'restored.bin');
    nb.writeAttachmentBlobToFile(spec.blobId, out);
    expect(readFileSync(out).equals(bytes)).toBe(true);

    nb.undoOp(restored.op.id);
    expect(nb.getPage('page-today').blocks.some((block) => block.id === 'b-version')).toBe(false);
    expect(nb.getAttachmentBlobInfo(spec.blobId)).not.toBeNull();
  });
});
