import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Notebook, mergeSnapshots, type SyncSnapshotData, type SyncSnapshotOp } from '@endpaper/core';

let dir: string;
let nb: Notebook;
let base: SyncSnapshotData;

const clone = (value: SyncSnapshotData): SyncSnapshotData => JSON.parse(JSON.stringify(value)) as SyncSnapshotData;

function fakeOp(id: number, targetId: string): SyncSnapshotOp {
  return {
    id,
    ts: new Date().toISOString(),
    actorKind: 'human',
    actorName: 'you',
    action: 'create_block',
    targetTable: 'blocks',
    targetId,
    field: null,
    oldValue: null,
    newValue: { parentId: 'page-today', position: 99, kind: 'paragraph', text: `Block ${targetId}`, tag: null },
    status: 'applied',
    batchId: null,
    revertOf: null,
    revertedBy: null,
  };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-sync-merge-'));
  nb = Notebook.open(path.join(dir, 'nb.sqlite'));
  base = nb.exportSyncSnapshot('merge-nb');
});

afterEach(() => {
  try {
    nb.close();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
});

describe('three-way snapshot merge', () => {
  it('merges edits to different entity fields', () => {
    const local = clone(base);
    const remote = clone(base);
    local.entities.find((entity) => entity.id === 'book-hobbit')!.fields.status = 'Finished';
    remote.entities.find((entity) => entity.id === 'book-hobbit')!.fields.rating = 5;
    const result = mergeSnapshots(base, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.entities.find((entity) => entity.id === 'book-hobbit')?.fields).toEqual({
      author: 'J. R. R. Tolkien',
      status: 'Finished',
      rating: 5,
    });
    expect(result.mergedDetails).toContain('entities');
  });

  it('reports a conflict when both sides change the same field to different values', () => {
    const local = clone(base);
    const remote = clone(base);
    local.entities.find((entity) => entity.id === 'book-hobbit')!.fields.status = 'Reading';
    remote.entities.find((entity) => entity.id === 'book-hobbit')!.fields.status = 'Finished';
    const result = mergeSnapshots(base, local, remote);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.conflicts).toContain('entity book-hobbit.status');
  });

  it('keeps both sides when each side edits the same field to the same value', () => {
    const local = clone(base);
    const remote = clone(base);
    local.entities.find((entity) => entity.id === 'book-hobbit')!.fields.rating = 2;
    remote.entities.find((entity) => entity.id === 'book-hobbit')!.fields.rating = 2;
    const result = mergeSnapshots(base, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.entities.find((entity) => entity.id === 'book-hobbit')?.fields.rating).toBe(2);
  });

  it('reports delete versus edit conflicts', () => {
    const local = clone(base);
    const remote = clone(base);
    local.blocks = local.blocks.filter((block) => block.id !== 'book-secret-garden');
    local.entities = local.entities.filter((entity) => entity.id !== 'book-secret-garden');
    remote.entities.find((entity) => entity.id === 'book-secret-garden')!.fields.author = 'New Author';
    const result = mergeSnapshots(base, local, remote);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.conflicts.some((line) => line.includes('book-secret-garden') && line.includes('deleted'))).toBe(true);
  });

  it('keeps blocks added on both sides and renumbers colliding op log ids with remapped references', () => {
    const local = clone(base);
    const remote = clone(base);
    const nextId = Math.max(0, ...base.opLog.map((op) => op.id), ...base.opLog.map((op) => op.id)) + 1;
    local.blocks.push({ id: 'local-block', parentId: 'page-today', position: 90, kind: 'paragraph', text: 'Local block', tag: null });
    local.opLog.push(fakeOp(nextId, 'local-block'));
    remote.blocks.push({ id: 'remote-block', parentId: 'page-today', position: 90, kind: 'paragraph', text: 'Remote block', tag: null });
    remote.opLog.push(fakeOp(nextId, 'remote-block'));
    remote.opLog.push({ ...fakeOp(nextId + 1, 'remote-block'), action: 'update_block', field: 'text', oldValue: 'Block remote-block', newValue: 'Remote block 2', revertOf: nextId });

    const result = mergeSnapshots(base, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const blockIds = result.snapshot.blocks.map((block) => block.id);
    expect(blockIds).toContain('local-block');
    expect(blockIds).toContain('remote-block');
    const ids = result.snapshot.opLog.map((op) => op.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
    const localOp = result.snapshot.opLog.find((op) => op.targetId === 'local-block')!;
    const remoteOp = result.snapshot.opLog.find((op) => op.action === 'create_block' && op.targetId === 'remote-block')!;
    expect(localOp.id).toBe(nextId);
    expect(remoteOp.id).toBeGreaterThan(nextId);
    const followUp = result.snapshot.opLog.find((op) => op.action === 'update_block')!;
    expect(followUp.revertOf).toBe(remoteOp.id);
    expect(followUp.id).toBeGreaterThan(remoteOp.id);
  });

  it('refuses to merge when an older op log row changed with no common base', () => {
    const seed = nb.updateEntityFields('book-hobbit', { rating: 3 });
    const withOp = nb.exportSyncSnapshot('merge-nb');
    const local = clone(withOp);
    const remote = clone(withOp);
    const seedRow = local.opLog.find((op) => op.id === seed.opIds[0])!;
    seedRow.status = 'reverted';
    remote.opLog.push(fakeOp(Math.max(...remote.opLog.map((op) => op.id)) + 1, 'remote-block'));
    // Base still has the applied version of the seed row.
    const baseBefore = clone(base);
    baseBefore.opLog.push({ ...seedRow, status: 'applied' });
    const result = mergeSnapshots(baseBefore, local, remote);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.conflicts.some((line) => line.includes('op_log'))).toBe(true);
    expect(withOp.notebookId).toBe('merge-nb');
  });

  it('remaps redoOf when remote undo and redo ops receive fresh ids', () => {
    const local = clone(base);
    const remote = clone(base);
    const nextId = Math.max(0, ...base.opLog.map((op) => op.id)) + 1;
    local.blocks.push({ id: 'local-block', parentId: 'page-today', position: 90, kind: 'paragraph', text: 'Local block', tag: null });
    local.opLog.push(fakeOp(nextId, 'local-block'));
    remote.blocks.push({ id: 'remote-block', parentId: 'page-today', position: 91, kind: 'paragraph', text: 'Remote block', tag: null });
    remote.opLog.push(
      {
        ...fakeOp(nextId, 'remote-block'),
        action: 'update_field',
        targetTable: 'entities',
        field: 'status',
        oldValue: 'Up next',
        newValue: 'Finished',
        status: 'reverted',
        revertedBy: nextId + 1,
        redoOf: null,
      },
      {
        ...fakeOp(nextId + 1, 'remote-block'),
        action: 'update_field',
        targetTable: 'entities',
        field: 'status',
        oldValue: 'Finished',
        newValue: 'Up next',
        status: 'reverted',
        revertOf: nextId,
        revertedBy: nextId + 2,
        redoOf: null,
      },
      {
        ...fakeOp(nextId + 2, 'remote-block'),
        action: 'update_field',
        targetTable: 'entities',
        field: 'status',
        oldValue: 'Up next',
        newValue: 'Finished',
        revertOf: null,
        redoOf: nextId + 1,
      },
    );

    const result = mergeSnapshots(base, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const mergedRedo = result.snapshot.opLog.find(
      (op) => op.action === 'update_field' && op.status === 'applied' && typeof op.redoOf === 'number',
    )!;
    expect(mergedRedo).toBeTruthy();
    const mergedUndo = result.snapshot.opLog.find((op) => op.id === mergedRedo.redoOf)!;
    const mergedOriginal = result.snapshot.opLog.find((op) => op.id === mergedUndo.revertOf)!;
    expect(mergedRedo.id).toBeGreaterThan(nextId);
    expect(mergedRedo.redoOf).toBe(mergedUndo.id);
    expect(mergedUndo.revertedBy).toBe(mergedRedo.id);
    expect(mergedOriginal.revertedBy).toBe(mergedUndo.id);
  });

  it('treats a missing redoOf in older snapshots as null so pre-redo rows still merge', () => {
    nb.updateEntityFields('book-hobbit', { status: 'Finished' });
    const legacyBase = clone(nb.exportSyncSnapshot('merge-nb'));
    for (const op of legacyBase.opLog) delete (op as Partial<SyncSnapshotOp>).redoOf;
    const local = clone(nb.exportSyncSnapshot('merge-nb'));
    local.entities.find((entity) => entity.id === 'book-hobbit')!.fields.rating = 5;
    const remote = clone(legacyBase);
    remote.entities.find((entity) => entity.id === 'book-hobbit')!.fields.author = 'Merged Author';
    expect(local.opLog.every((op) => op.redoOf === null)).toBe(true);
    expect(remote.opLog.every((op) => op.redoOf === undefined)).toBe(true);
    const result = mergeSnapshots(legacyBase, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.opLog.every((op) => op.redoOf === null)).toBe(true);
    expect(result.snapshot.entities.find((entity) => entity.id === 'book-hobbit')?.fields).toMatchObject({
      status: 'Finished',
      rating: 5,
      author: 'Merged Author',
    });
  });

  it('merges a query block text change as a plain string and keeps its kind and null tag', () => {
    const querySpec = (filter: string): string =>
      JSON.stringify({ version: 1, tag: 'book', filter, sort: 'name', direction: 'asc', limit: 10 });
    const blocks = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    blocks.push({ id: 'b-inline-books', kind: 'query', tag: null, depth: 0, text: querySpec('') });
    nb.savePage('page-today', blocks);
    const start = nb.exportSyncSnapshot('merge-nb');

    const local = clone(start);
    const remote = clone(start);
    local.blocks.find((block) => block.id === 'b-inline-books')!.text = querySpec('Tolkien');
    remote.entities.find((entity) => entity.id === 'book-hobbit')!.fields.rating = 5;
    const result = mergeSnapshots(start, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const mergedBlock = result.snapshot.blocks.find((block) => block.id === 'b-inline-books')!;
    expect(mergedBlock.kind).toBe('query');
    expect(mergedBlock.tag).toBeNull();
    expect(mergedBlock.text).toBe(querySpec('Tolkien'));
    expect(result.snapshot.entities.find((entity) => entity.id === 'book-hobbit')?.fields.rating).toBe(5);
  });

  it('merges a page parentId change with an unrelated remote edit and keeps sibling order stable', () => {
    const nested = nb.createPage('Merge nested', 'page-today');
    const start = nb.exportSyncSnapshot('merge-nb');
    const local = clone(start);
    const remote = clone(start);
    const localPage = local.pages.find((page) => page.id === nested.id)!;
    localPage.parentId = null;
    localPage.position = 2;
    remote.entities.find((entity) => entity.id === 'book-hobbit')!.fields.rating = 5;
    const result = mergeSnapshots(start, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const merged = result.snapshot.pages.find((page) => page.id === nested.id)!;
    expect(merged).toMatchObject({ parentId: null, position: 2 });
    expect(result.snapshot.entities.find((entity) => entity.id === 'book-hobbit')?.fields.rating).toBe(5);
    const sorted = [...result.snapshot.pages].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
    expect(result.snapshot.pages.map((page) => page.id)).toEqual(sorted.map((page) => page.id));
  });

  it('treats missing page parentId in older snapshots as null and merges a new parentId from one side', () => {
    const oldBase = clone(base);
    for (const page of oldBase.pages) delete (page as Partial<(typeof oldBase.pages)[number]>).parentId;
    const local = clone(oldBase);
    const remote = clone(oldBase);
    local.pages.find((page) => page.id === 'page-reading')!.parentId = 'page-today';
    remote.entities.find((entity) => entity.id === 'book-hobbit')!.fields.rating = 5;
    const result = mergeSnapshots(oldBase, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.pages.find((page) => page.id === 'page-reading')?.parentId).toBe('page-today');
    expect(result.snapshot.pages.find((page) => page.id === 'page-today')?.parentId).toBeNull();
    expect(result.snapshot.pages.every((page) => typeof page.parentId === 'string' || page.parentId === null)).toBe(true);
  });

  it('unions comments added on either side and tolerates snapshots made before comments existed', () => {
    const oldBase = clone(base);
    delete (oldBase as Partial<SyncSnapshotData>).comments;
    const local = clone(base);
    delete (local as Partial<SyncSnapshotData>).comments;
    local.comments = [
      { id: 'comment-local', pageId: 'page-today', author: 'You', body: 'Local comment', createdAt: '2026-01-01T00:00:00.000Z' },
    ];
    const remote = clone(oldBase);
    remote.comments = [
      { id: 'comment-remote', pageId: 'page-reading', author: 'Reviewer', body: 'Remote comment', createdAt: '2026-01-02T00:00:00.000Z' },
    ];

    const result = mergeSnapshots(oldBase, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.comments.map((comment) => comment.id)).toEqual(['comment-local', 'comment-remote']);
    expect(result.mergedDetails).toContain('comments');

    // A snapshot without comments (an older client or an older base) must not erase comments from the other sides.
    const remoteWithout = clone(oldBase);
    const union = mergeSnapshots(oldBase, local, remoteWithout);
    expect(union.ok).toBe(true);
    if (!union.ok) return;
    expect(union.snapshot.comments.map((comment) => comment.id)).toEqual(['comment-local']);
    expect(union.snapshot.comments[0].body).toBe('Local comment');
  });

  it('reports a conflict when the same comment id has different data', () => {
    const local = clone(base);
    local.comments = [
      { id: 'comment-same', pageId: 'page-today', author: 'You', body: 'One version', createdAt: '2026-01-01T00:00:00.000Z' },
    ];
    const remote = clone(base);
    remote.comments = [
      { id: 'comment-same', pageId: 'page-today', author: 'You', body: 'Another version', createdAt: '2026-01-01T00:00:00.000Z' },
    ];
    const result = mergeSnapshots(base, local, remote);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.conflicts.some((line) => line.includes('comment-same'))).toBe(true);
  });

  it('merges colliding add_comment ops and keeps both comments usable after op ids are remapped', () => {
    const local = clone(base);
    const remote = clone(base);
    const nextId = Math.max(0, ...base.opLog.map((op) => op.id)) + 1;
    const localComment = {
      id: 'comment-local-op',
      pageId: 'page-today',
      author: 'You',
      body: 'Local comment with op',
      createdAt: '2026-01-03T00:00:00.000Z',
    };
    const remoteComment = {
      id: 'comment-remote-op',
      pageId: 'page-today',
      author: 'You',
      body: 'Remote comment with op',
      createdAt: '2026-01-04T00:00:00.000Z',
    };
    local.comments = [localComment];
    local.opLog.push({
      ...fakeOp(nextId, 'page-today'),
      action: 'add_comment',
      targetTable: 'comments',
      newValue: localComment,
    });
    remote.comments = [remoteComment];
    remote.opLog.push({
      ...fakeOp(nextId, 'page-today'),
      action: 'add_comment',
      targetTable: 'comments',
      newValue: remoteComment,
    });

    const result = mergeSnapshots(base, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.comments.map((comment) => comment.id)).toEqual(['comment-local-op', 'comment-remote-op']);
    const ids = result.snapshot.opLog.map((op) => op.id);
    expect(new Set(ids).size).toBe(ids.length);
    const commentIdOf = (op: SyncSnapshotOp): string | undefined =>
      op.targetTable === 'comments' && op.newValue !== null && typeof op.newValue === 'object'
        ? (op.newValue as { id?: string }).id
        : undefined;
    const localOp = result.snapshot.opLog.find((op) => commentIdOf(op) === localComment.id);
    const remoteOp = result.snapshot.opLog.find((op) => commentIdOf(op) === remoteComment.id);
    expect(Boolean(localOp && remoteOp)).toBe(true);
    expect(remoteOp!.id).toBeGreaterThan(localOp!.id);
  });
});
