import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Notebook,
  attachmentText,
  mergeSnapshots,
  snapshotHash,
  type PageSnapshot,
  type StoredTrashEntry,
  type SyncSnapshotData,
} from '../src/index.js';

let dir: string;
let file: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-trash-'));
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

function textPage(title: string, text: string) {
  const page = nb.createPage(title);
  nb.savePage(page.id, [{ id: `${page.id}-text`, kind: 'paragraph', text, tag: null, depth: 0 }]);
  return page;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function manualTrashEntry(
  pageId: string,
  title: string,
  blockText: string,
  deletedAt = '2026-01-01T00:00:00.000Z',
): StoredTrashEntry {
  return {
    pageId,
    title,
    deletedAt,
    snapshot: {
      parentId: null,
      page: {
        id: pageId,
        parentId: null,
        position: 0,
        kind: 'page',
        text: title,
        tag: null,
      },
      blocks: [
        {
          id: `${pageId}-block`,
          parentId: pageId,
          position: 0,
          kind: 'paragraph',
          text: blockText,
          tag: null,
        },
      ],
    },
  };
}

function withTrash(snapshot: SyncSnapshotData, trash: StoredTrashEntry[]): SyncSnapshotData {
  const next = clone(snapshot);
  next.trash = clone(trash);
  return next;
}

describe('trash content storage and migration', () => {
  it('migrates legacy sync_state trash.pages into trash_pages once, clears the key after success, and tolerates old optional fields', () => {
    const page = textPage('Legacy trash page', 'Legacy trash text');
    nb.deletePage(page.id);
    const entry = nb.exportSyncSnapshot('legacy-trash').trash![0];
    nb.close();

    const old = clone(entry);
    delete (old.snapshot as Partial<PageSnapshot>).parentId;
    delete (old.snapshot.page as Partial<typeof old.snapshot.page>).parentId;
    for (const block of old.snapshot.blocks) delete (block as Partial<typeof block>).parentId;
    const raw = new DatabaseSync(file);
    raw.prepare('DELETE FROM trash_pages').run();
    raw
      .prepare('INSERT INTO sync_state (key, value) VALUES (?, ?)')
      .run('trash.pages', JSON.stringify([old, { pageId: 'invalid', snapshot: null }]));
    raw.close();

    nb = Notebook.open(file);
    expect(nb.listTrash()).toEqual([
      { pageId: page.id, title: 'Legacy trash page', deletedAt: entry.deletedAt },
    ]);
    expect(nb.getSyncStateValues()['trash.pages']).toBeUndefined();
    const migrated = new DatabaseSync(file);
    const row = migrated
      .prepare('SELECT page_id, title, snapshot_json FROM trash_pages')
      .get() as { page_id: string; title: string; snapshot_json: string };
    expect(row.page_id).toBe(page.id);
    expect(row.title).toBe('Legacy trash page');
    expect(JSON.parse(row.snapshot_json)).toMatchObject({ parentId: null });
    expect(JSON.parse(row.snapshot_json).blocks[0]).toMatchObject({ id: `${page.id}-text`, parentId: page.id });
    migrated.close();

    nb.close();
    nb = Notebook.open(file);
    expect(nb.listTrash()).toHaveLength(1);
    expect(nb.getSyncStateValues()['trash.pages']).toBeUndefined();
    nb.restoreTrashPage(page.id);
    expect(nb.getPage(page.id).blocks.some((block) => block.id === `${page.id}-text`)).toBe(true);

    nb.close();
    const malformed = new DatabaseSync(file);
    malformed
      .prepare('INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, ?)')
      .run('trash.pages', '{broken');
    malformed.close();
    nb = Notebook.open(file);
    expect(() => nb.listTrash()).not.toThrow();
    expect(nb.getSyncStateValues()['trash.pages']).toBe('{broken');
  });
});

describe('trash CRUD, ordering and operations', () => {
  it('lists metadata only in newest-first deterministic order and exposes it in NotebookState', () => {
    const a = textPage('Order A', 'a');
    const b = textPage('Order B', 'b');
    const c = textPage('Order C', 'c');
    nb.deletePage(a.id);
    nb.deletePage(b.id);
    nb.deletePage(c.id);
    const raw = new DatabaseSync(file);
    for (const page of [a, b, c]) {
      raw.prepare('UPDATE trash_pages SET deleted_at = ? WHERE page_id = ?').run('2026-01-01T00:00:00.000Z', page.id);
    }
    raw.close();
    const expected = [a.id, b.id, c.id].sort();
    expect(nb.listTrash().map((entry) => entry.pageId)).toEqual(expected);
    expect(nb.getState().trash).toEqual(nb.listTrash());
    for (const entry of nb.listTrash()) {
      expect(Object.keys(entry).sort()).toEqual(['deletedAt', 'pageId', 'title']);
    }
    nb.restoreTrashPage(a.id);
    nb.deletePage(a.id, { kind: 'human', name: 'you' });
    expect(nb.listTrash()[0].pageId).toBe(a.id);
  });

  it('writes a canonical full page snapshot on delete and handles restore collisions safely', () => {
    const parent = nb.createPage('Trash parent');
    const page = nb.createPage('Canonical trash page', parent.id);
    nb.savePage(page.id, [
      { id: 'canonical-heading', kind: 'heading', text: 'Canonical heading', tag: null, depth: 0 },
      { id: 'canonical-entity', kind: 'bullet', text: 'Canonical book', tag: 'book', depth: 0 },
      { id: 'canonical-text', kind: 'paragraph', text: 'Canonical body', tag: null, depth: 1 },
    ]);
    nb.updateEntityFields('canonical-entity', { author: 'Trash Author', status: 'Reading', rating: 3 });
    const before = nb.getPage(page.id);
    nb.deletePage(page.id);
    expect(nb.getState().trash.some((entry) => entry.pageId === page.id)).toBe(true);
    const snapshot = nb.exportSyncSnapshot('canonical-trash').trash!.find((entry) => entry.pageId === page.id)!;
    expect(snapshot.snapshot.parentId).toBe(parent.id);
    expect(snapshot.snapshot.page.text).toBe('Canonical trash page');
    expect(snapshot.snapshot.blocks.find((block) => block.id === 'canonical-entity')?.fields).toMatchObject({
      author: 'Trash Author',
      status: 'Reading',
      rating: 3,
    });
    const raw = new DatabaseSync(file);
    const row = raw
      .prepare('SELECT snapshot_json FROM trash_pages WHERE page_id = ?')
      .get(page.id) as { snapshot_json: string };
    const parsed = JSON.parse(row.snapshot_json) as Record<string, unknown>;
    expect(row.snapshot_json).toBe(JSON.stringify(parsed));
    expect(Object.keys(parsed)).toEqual([...Object.keys(parsed)].sort());
    expect(Object.keys(parsed.page as Record<string, unknown>)).toEqual(
      [...Object.keys(parsed.page as Record<string, unknown>)].sort(),
    );
    raw.prepare("INSERT INTO blocks (id, parent_id, page_parent_id, position, kind, text, tag) VALUES (?, NULL, NULL, 99, 'page', 'Existing collision', NULL)").run(page.id);
    raw.close();
    const restored = nb.restoreTrashPage(page.id);
    expect(restored).toMatchObject({ id: page.id, title: 'Existing collision' });
    expect(nb.listTrash().some((entry) => entry.pageId === page.id)).toBe(false);
    const op = nb.listOps().find((candidate) => candidate.targetId === page.id && candidate.action === 'purge_trash_page');
    expect(op?.summary).toBe('You permanently deleted page "Canonical trash page" from trash');

    const collision = textPage('Block id collision', 'collision');
    nb.deletePage(collision.id);
    const rawTwo = new DatabaseSync(file);
    rawTwo
      .prepare("INSERT INTO blocks (id, parent_id, page_parent_id, position, kind, text, tag) VALUES (?, 'page-today', NULL, 900, 'paragraph', 'Occupied', NULL)")
      .run(collision.id);
    rawTwo.close();
    const revision = nb.getRevision();
    expect(() => nb.restoreTrashPage(collision.id)).toThrow(/already in use/);
    expect(nb.getRevision()).toBe(revision);
    expect(nb.listTrash().some((entry) => entry.pageId === collision.id)).toBe(true);
    expect(nb.getState().trash).toEqual(nb.listTrash());
    expect(before.page.title).toBe('Canonical trash page');
  });

  it('undoes and redoes a restore through the trash table and refuses while the restored page changed', () => {
    const page = textPage('Restore undo page', 'Restore undo text');
    nb.deletePage(page.id);
    const original = nb.exportSyncSnapshot('restore-trash').trash![0];
    const restored = nb.restoreTrashPage(page.id);
    expect(restored.title).toBe('Restore undo page');
    expect(nb.listTrash()).toEqual([]);
    const restoreOp = nb.listOps().find((op) => op.action === 'restore_trash_page' && op.targetId === page.id)!;
    expect(restoreOp).toMatchObject({
      targetTable: 'trash_pages',
      targetId: page.id,
      oldValue: original,
      newValue: null,
      status: 'applied',
    });
    expect(restoreOp.summary).toBe('You restored page "Restore undo page" from trash');
    const undo = nb.undoOp(restoreOp.id);
    expect(nb.listPages().some((candidate) => candidate.id === page.id)).toBe(false);
    expect(nb.exportSyncSnapshot('restore-trash').trash).toEqual([original]);
    expect(nb.listTrash()).toEqual([
      { pageId: page.id, title: 'Restore undo page', deletedAt: original.deletedAt },
    ]);
    const redo = nb.redoOp(undo.id);
    expect(redo.action).toBe('restore_trash_page');
    expect(nb.listPages().some((candidate) => candidate.id === page.id)).toBe(true);
    expect(nb.listTrash()).toEqual([]);
    expect(nb.getPage(page.id).blocks.some((block) => block.text === 'Restore undo text')).toBe(true);
    nb.undoOp(redo.id);
    expect(nb.listTrash().some((entry) => entry.pageId === page.id)).toBe(true);
    nb.redoOp(nb.listOps().find((op) => op.revertOf === redo.id)!.id);
    expect(nb.getPage(page.id).blocks.some((block) => block.text === 'Restore undo text')).toBe(true);

    nb.savePage(page.id, [
      ...nb.getPage(page.id).blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth })),
      { id: 'later-trash-child', kind: 'paragraph', text: 'Added after restore', tag: null, depth: 0 },
    ]);
    const latestRestore = nb.listOps(500).find((op) => op.action === 'restore_trash_page' && op.status === 'applied')!;
    const revision = nb.getRevision();
    expect(() => nb.undoOp(latestRestore.id)).toThrow(/blocks added later/);
    expect(nb.getRevision()).toBe(revision);
    expect(nb.listPages().some((candidate) => candidate.id === page.id)).toBe(true);
    expect(nb.listTrash()).toEqual([]);
  });

  it('logs purge as an undoable op, restores the exact entry on undo, and rejects missing entries without writing', () => {
    const page = textPage('Purge undo page', 'Purge undo text');
    nb.deletePage(page.id);
    const original = nb.exportSyncSnapshot('purge-trash').trash![0];
    const revision = nb.getRevision();
    nb.purgeTrashPage(page.id);
    expect(nb.listTrash()).toEqual([]);
    expect(nb.listPages().some((candidate) => candidate.id === page.id)).toBe(false);
    const purgeOp = nb.listOps().find((op) => op.action === 'purge_trash_page' && op.targetId === page.id)!;
    expect(purgeOp).toMatchObject({
      targetTable: 'trash_pages',
      targetId: page.id,
      oldValue: original,
      newValue: null,
      status: 'applied',
    });
    expect(purgeOp.summary).toBe('You permanently deleted page "Purge undo page" from trash');
    expect(nb.getRevision()).toBe(revision + 1);
    const undo = nb.undoOp(purgeOp.id);
    expect(undo.revertOf).toBe(purgeOp.id);
    expect(nb.exportSyncSnapshot('purge-trash').trash).toEqual([original]);
    const redo = nb.redoOp(undo.id);
    expect(redo.action).toBe('purge_trash_page');
    expect(nb.listTrash()).toEqual([]);
    nb.undoOp(redo.id);
    expect(nb.exportSyncSnapshot('purge-trash').trash).toEqual([original]);

    const beforeMissing = nb.getRevision();
    expect(() => nb.purgeTrashPage('missing-trash')).toThrow(/Trash entry not found/);
    expect(() => nb.restoreTrashPage('missing-trash')).toThrow(/Trash entry not found/);
    expect(nb.getRevision()).toBe(beforeMissing);
  });
});

describe('trash sync snapshots, export and versions', () => {
  it('exports trash in sync and JSON snapshots deterministically, omits it from Markdown, and imports old snapshots as empty', () => {
    const older = textPage('Export old trash page', 'Export old trash text');
    const newer = textPage('Export new trash page', 'Export new trash text');
    nb.deletePage(older.id);
    nb.deletePage(newer.id);
    const raw = new DatabaseSync(file);
    raw.prepare('UPDATE trash_pages SET deleted_at = ? WHERE page_id = ?').run('2026-01-01T00:00:00.000Z', older.id);
    raw.prepare('UPDATE trash_pages SET deleted_at = ? WHERE page_id = ?').run('2026-02-02T00:00:00.000Z', newer.id);
    raw.close();
    const snapshot = nb.exportSyncSnapshot('trash-export');
    expect(snapshot.trash?.map((entry) => entry.pageId)).toEqual([newer.id, older.id]);
    expect(snapshot.trash?.[1].snapshot.blocks[0].text).toBe('Export old trash text');
    const json = JSON.parse(nb.exportJSON());
    expect(json.trash.map((entry: { pageId: string }) => entry.pageId)).toEqual([newer.id, older.id]);
    expect(json.trash[1].deletedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(json.trash[1].snapshot.parentId).toBeNull();
    expect(json).not.toHaveProperty('trash.pages');
    const markdown = nb.exportMarkdown();
    expect(markdown).not.toContain('Export old trash page');
    expect(markdown).not.toContain('Export old trash text');
    expect(markdown).not.toContain('Trash');

    const copy = Notebook.open(path.join(dir, 'sync-copy.sqlite'));
    const legacyCopy = Notebook.open(path.join(dir, 'legacy-copy.sqlite'));
    try {
      const beforeHash = snapshotHash(snapshot);
      copy.importSyncSnapshot(clone(snapshot), 'trash-export');
      expect(copy.listTrash()).toEqual(nb.listTrash());
      expect(copy.exportSyncSnapshot('trash-export').trash).toEqual(snapshot.trash);
      expect(snapshotHash(copy.exportSyncSnapshot('trash-export'))).toBe(beforeHash);
      copy.restoreTrashPage(older.id);
      expect(copy.getPage(older.id).blocks[0].text).toBe('Export old trash text');

      const legacy = clone(snapshot);
      delete legacy.trash;
      copy.importSyncSnapshot(legacy, 'trash-export');
      expect(copy.listTrash()).toEqual([]);
      expect(snapshotHash(copy.exportSyncSnapshot('trash-export'))).not.toBe(beforeHash);
      legacyCopy.importSyncSnapshot(legacy, 'trash-export');
      expect(legacyCopy.listTrash()).toEqual([]);
    } finally {
      copy.close();
      legacyCopy.close();
    }
  });

  it('rejects malformed and duplicate trash snapshots without changing existing content', () => {
    const page = textPage('Rollback trash page', 'Rollback trash text');
    nb.deletePage(page.id);
    const snapshot = nb.exportSyncSnapshot('trash-invalid');
    const before = JSON.stringify({
      pages: nb.listPages(),
      tags: nb.listTags(),
      entities: nb.listEntities({ limit: 100000 }),
      trash: nb.exportSyncSnapshot('trash-invalid').trash,
      revision: nb.getRevision(),
    });

    const duplicate = clone(snapshot);
    duplicate.trash = [clone(snapshot.trash![0]), clone(snapshot.trash![0])];
    expect(() => nb.importSyncSnapshot(duplicate, 'trash-invalid')).toThrow(/Duplicate trash entry/);

    const malformed = clone(snapshot);
    malformed.trash = [
      {
        ...clone(snapshot.trash![0]),
        snapshot: { ...clone(snapshot.trash![0].snapshot), blocks: 'not an array' as never },
      },
    ];
    expect(() => nb.importSyncSnapshot(malformed, 'trash-invalid')).toThrow(/Invalid trash entry/);

    const wrongType = clone(snapshot) as unknown as Record<string, unknown>;
    wrongType.trash = {};
    expect(() => nb.importSyncSnapshot(wrongType, 'trash-invalid')).toThrow(/incomplete|Invalid trash/i);

    const missingId = clone(snapshot);
    missingId.trash = [{ ...clone(snapshot.trash![0]), pageId: '' }];
    expect(() => nb.importSyncSnapshot(missingId, 'trash-invalid')).toThrow(/Invalid trash entry/);
    expect(
      JSON.stringify({
        pages: nb.listPages(),
        tags: nb.listTags(),
        entities: nb.listEntities({ limit: 100000 }),
        trash: nb.exportSyncSnapshot('trash-invalid').trash,
        revision: nb.getRevision(),
      }),
    ).toBe(before);
  });

  it('keeps blob-backed trash snapshots valid through export, import and restore', async () => {
    const bytes = Buffer.from('blob-backed trash bytes', 'utf8');
    const source = path.join(dir, 'trash-blob.bin');
    writeFileSync(source, bytes);
    const spec = await nb.importAttachmentFile(source, { fileName: 'trash-blob.bin', mimeType: 'text/plain' });
    const page = nb.createPage('Blob trash page');
    nb.savePage(page.id, [
      { id: 'blob-trash-paragraph', kind: 'paragraph', text: 'Blob trash text', tag: null, depth: 0 },
      { id: 'blob-trash-attachment', kind: 'attachment', text: attachmentText(spec), tag: null, depth: 0 },
    ]);
    nb.deletePage(page.id);
    const snapshot = nb.exportSyncSnapshot('blob-trash');
    expect(snapshot.trash?.[0].snapshot.blocks.find((block) => block.id === 'blob-trash-attachment')?.text).toContain(spec.blobId);
    expect(snapshot.blobs?.some((blob) => blob.id === spec.blobId)).toBe(true);
    const copy = Notebook.open(path.join(dir, 'blob-trash-copy.sqlite'));
    try {
      copy.importSyncSnapshot(clone(snapshot), 'blob-trash');
      expect(copy.listTrash().some((entry) => entry.pageId === page.id)).toBe(true);
      expect(copy.verifyAttachmentBlob(spec.blobId)).toBe(true);
      expect(copy.getAttachmentBlobBase64(spec.blobId)).toBe(bytes.toString('base64'));
      copy.restoreTrashPage(page.id);
      expect(copy.getPage(page.id).blocks.some((block) => block.id === 'blob-trash-attachment')).toBe(true);
      expect(copy.verifyAttachmentBlob(spec.blobId)).toBe(true);

      const missingBlob = clone(snapshot);
      missingBlob.blobs = [];
      const before = JSON.stringify({ pages: copy.listPages(), trash: copy.listTrash(), pagesState: copy.getPage(page.id) });
      const target = Notebook.open(path.join(dir, 'missing-blob-target.sqlite'));
      try {
        expect(() => target.importSyncSnapshot(missingBlob, 'blob-trash')).toThrow(/Attachment blob not found or damaged/);
        expect(target.listTrash()).toEqual([]);
        expect(target.listPages().some((entry) => entry.id === page.id)).toBe(false);
      } finally {
        target.close();
      }
      expect(JSON.stringify({ pages: copy.listPages(), trash: copy.listTrash(), pagesState: copy.getPage(page.id) })).toBe(before);
    } finally {
      copy.close();
    }
  });

  it('preserves current trash across version restore, undo and redo and keeps trash out of version snapshots', () => {
    const first = textPage('Version trash first', 'Version trash first text');
    nb.deletePage(first.id);
    const version = nb.saveVersion('Trash-preserving version');
    const second = textPage('Version trash second', 'Version trash second text');
    nb.deletePage(second.id);
    const trashBefore = nb.exportSyncSnapshot('version-trash').trash!;
    expect(trashBefore).toHaveLength(2);
    const stored = JSON.parse(nb.getSyncStateValues()['versions']!) as Array<{ snapshot: Record<string, unknown> }>;
    expect(stored[0].snapshot).not.toHaveProperty('trash');
    const restore = nb.restoreVersion(version.id);
    expect(nb.exportSyncSnapshot('version-trash').trash).toEqual(trashBefore);
    expect((restore.op.oldValue as { snapshot: Record<string, unknown> }).snapshot).not.toHaveProperty('trash');
    expect((restore.op.newValue as { snapshot: Record<string, unknown> }).snapshot).not.toHaveProperty('trash');
    nb.undoOp(restore.op.id);
    expect(nb.exportSyncSnapshot('version-trash').trash).toEqual(trashBefore);
    const redo = nb.redoOp(nb.listOps().find((op) => op.revertOf === restore.op.id)!.id);
    nb.undoOp(redo.id);
    expect(nb.exportSyncSnapshot('version-trash').trash).toEqual(trashBefore);
    expect(nb.listTrash().map((entry) => entry.pageId).sort()).toEqual([first.id, second.id].sort());
  });
});

describe('three-way trash merge', () => {
  let base: SyncSnapshotData;
  beforeEach(() => {
    base = nb.exportSyncSnapshot('trash-merge');
    expect(base.trash).toEqual([]);
  });

  it('unions independent additions and deletions and merges independent fields of one entry', () => {
    const a = manualTrashEntry('trash-a', 'Trash A', 'A text', '2026-01-01T00:00:00.000Z');
    const b = manualTrashEntry('trash-b', 'Trash B', 'B text', '2026-02-02T00:00:00.000Z');
    const added = mergeSnapshots(base, withTrash(base, [a]), withTrash(base, [b]));
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.snapshot.trash?.map((entry) => entry.pageId)).toEqual(['trash-b', 'trash-a']);
    expect(added.mergedDetails).toContain('trash');

    const bothDeleted = mergeSnapshots(
      withTrash(base, [a, b, manualTrashEntry('trash-c', 'Trash C', 'C text')]),
      withTrash(base, [b, manualTrashEntry('trash-c', 'Trash C', 'C text')]),
      withTrash(base, [a, manualTrashEntry('trash-c', 'Trash C', 'C text')]),
    );
    expect(bothDeleted.ok).toBe(true);
    if (!bothDeleted.ok) return;
    expect(bothDeleted.snapshot.trash?.map((entry) => entry.pageId)).toEqual(['trash-c']);

    const localField = { ...a, title: 'Local title' };
    const remoteField = {
      ...a,
      snapshot: {
        ...a.snapshot,
        blocks: [{ ...a.snapshot.blocks[0], text: 'Remote block' }],
      },
    };
    const mergedFields = mergeSnapshots(withTrash(base, [a]), withTrash(base, [localField]), withTrash(base, [remoteField]));
    expect(mergedFields.ok).toBe(true);
    if (!mergedFields.ok) return;
    expect(mergedFields.snapshot.trash?.[0].title).toBe('Local title');
    expect(mergedFields.snapshot.trash?.[0].snapshot.blocks[0].text).toBe('Remote block');
  });

  it('reports safe stable trash conflicts and resolves both-added clashes to either side', () => {
    const a = manualTrashEntry('trash-clash', 'Trash local title', 'local text');
    const b = { ...clone(a), title: 'Trash remote title', snapshot: { ...a.snapshot, blocks: [{ ...a.snapshot.blocks[0], text: 'remote text' }] } };
    const conflict = mergeSnapshots(base, withTrash(base, [a]), withTrash(base, [b]));
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.details).toHaveLength(1);
    const detail = conflict.details[0];
    expect(detail).toMatchObject({
      id: 'trash:trash-clash',
      kind: 'other',
      label: 'Trash entry "Trash local title"',
      localExists: true,
      remoteExists: true,
      choices: ['local', 'remote'],
    });
    expect(typeof detail.localValue).toBe('string');
    expect(typeof detail.remoteValue).toBe('string');
    expect(String(detail.localValue)).toContain('Trash local title');
    expect(String(detail.localValue)).not.toContain('blocks');
    expect(String(detail.localValue).length).toBeLessThan(300);
    for (const [choice, expected] of [['local', 'Trash local title'], ['remote', 'Trash remote title']] as const) {
      const resolved = mergeSnapshots(base, withTrash(base, [a]), withTrash(base, [b]), {
        resolutions: { [detail.id]: choice },
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) continue;
      expect(resolved.snapshot.trash?.[0].title).toBe(expected);
    }
  });

  it('reports delete-versus-edit for a trash entry and resolves to keep or delete it', () => {
    const original = manualTrashEntry('trash-vs', 'Trash original', 'original text');
    const changed = { ...clone(original), title: 'Trash changed' };
    const conflict = mergeSnapshots(
      withTrash(base, [original]),
      withTrash(base, []),
      withTrash(base, [changed]),
    );
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    const detail = conflict.details[0];
    expect(detail).toMatchObject({
      id: 'trash:trash-vs',
      kind: 'delete-vs-edit',
      localExists: false,
      remoteExists: true,
      choices: ['local', 'remote'],
    });
    expect(String(detail.remoteValue)).toContain('Trash changed');
    const kept = mergeSnapshots(withTrash(base, [original]), withTrash(base, []), withTrash(base, [changed]), {
      resolutions: { [detail.id]: 'remote' },
    });
    expect(kept.ok).toBe(true);
    if (kept.ok) expect(kept.snapshot.trash?.[0].title).toBe('Trash changed');
    const deleted = mergeSnapshots(withTrash(base, [original]), withTrash(base, []), withTrash(base, [changed]), {
      resolutions: { [detail.id]: 'local' },
    });
    expect(deleted.ok).toBe(true);
    if (deleted.ok) expect(deleted.snapshot.trash).toEqual([]);
  });

  it('reconciles page deletion conflicts with the chosen active page', () => {
    const page = textPage('Merge deletion page', 'Merge delete block text');
    const blockId = nb.getPage(page.id).blocks[0].id;
    const start = nb.exportSyncSnapshot('merge-pages');
    const pageInfo = start.pages.find((candidate) => candidate.id === page.id)!;
    const blockInfo = start.blocks.find((candidate) => candidate.id === blockId)!;
    const trashEntry: StoredTrashEntry = {
      pageId: page.id,
      title: page.title,
      deletedAt: '2026-03-03T00:00:00.000Z',
      snapshot: {
        parentId: pageInfo.parentId,
        page: {
          id: page.id,
          parentId: null,
          position: pageInfo.position,
          kind: 'page',
          text: pageInfo.title,
          tag: null,
        },
        blocks: [{ ...blockInfo }],
      },
    };
    const deleted = clone(start);
    deleted.pages = deleted.pages.filter((candidate) => candidate.id !== page.id);
    deleted.blocks = deleted.blocks.filter((candidate) => candidate.id !== blockId);
    deleted.trash = [trashEntry];
    const edited = clone(start);
    edited.pages = edited.pages.map((candidate) =>
      candidate.id === page.id ? { ...candidate, title: 'Merge edited page' } : candidate,
    );
    edited.blocks = edited.blocks.map((candidate) =>
      candidate.id === blockId ? { ...candidate, text: 'Remote edit' } : candidate,
    );
    const conflict = mergeSnapshots(start, deleted, edited);
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    const pageConflict = conflict.details.find((detail) => detail.id === `delete:page:${page.id}`);
    expect(pageConflict?.kind).toBe('delete-vs-edit');
    const keepRemoteResolutions = Object.fromEntries(conflict.details.map((detail) => [detail.id, 'remote' as const]));
    const keepRemote = mergeSnapshots(start, deleted, edited, { resolutions: keepRemoteResolutions });
    expect(keepRemote.ok).toBe(true);
    if (!keepRemote.ok) return;
    expect(keepRemote.snapshot.pages.some((candidate) => candidate.id === page.id)).toBe(true);
    expect(keepRemote.snapshot.trash).toEqual([]);
    const keepLocalResolutions = Object.fromEntries(conflict.details.map((detail) => [detail.id, 'local' as const]));
    const keepLocal = mergeSnapshots(start, deleted, edited, { resolutions: keepLocalResolutions });
    expect(keepLocal.ok).toBe(true);
    if (!keepLocal.ok) return;
    expect(keepLocal.snapshot.pages.some((candidate) => candidate.id === page.id)).toBe(false);
    expect(keepLocal.snapshot.trash?.map((entry) => entry.pageId)).toEqual([page.id]);
  });
});
