import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Notebook, mergeSnapshots, type SyncSnapshotData, type SyncSnapshotOp } from '@endpaper/core';

let dir: string;
let nb: Notebook;
let base: SyncSnapshotData;

const clone = (value: SyncSnapshotData): SyncSnapshotData => JSON.parse(JSON.stringify(value)) as SyncSnapshotData;

function fields(snapshot: SyncSnapshotData, id = 'book-hobbit'): Record<string, unknown> {
  return snapshot.entities.find((entity) => entity.id === id)!.fields;
}

function addParagraph(start: SyncSnapshotData, id: string, text: string): SyncSnapshotData {
  // Editing the real notebook is not needed: the paragraph only has to exist in
  // the base snapshot for these pure merge cases.
  const snapshot = clone(start);
  snapshot.blocks.push({ id, parentId: 'page-today', position: 90, kind: 'paragraph', text, tag: null });
  return snapshot;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-sync-resolve-'));
  nb = Notebook.open(path.join(dir, 'nb.sqlite'));
  base = nb.exportSyncSnapshot('merge-nb');
});

afterEach(() => {
  try {
    nb.close();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
});

describe('structured merge conflict details', () => {
  it('reports a same-field entity detail and resolves with the chosen side while keeping other merged fields', () => {
    const local = clone(base);
    const remote = clone(base);
    fields(local).status = 'Reading';
    fields(local).author = 'Local Author';
    fields(remote).status = 'Finished';
    fields(remote).rating = 5;

    const unresolved = mergeSnapshots(base, local, remote);
    expect(unresolved.ok).toBe(false);
    if (unresolved.ok) return;
    expect(unresolved.conflicts).toEqual(['entity book-hobbit.status']);
    expect(unresolved.details).toHaveLength(1);
    const detail = unresolved.details[0];
    expect(detail).toMatchObject({
      id: 'entity:book-hobbit.status',
      kind: 'same-field',
      field: 'status',
      label: 'Entity "The Hobbit"',
      localValue: 'Reading',
      remoteValue: 'Finished',
      choices: ['local', 'remote'],
    });
    expect(detail.summary).toContain('status');

    const localChoice = mergeSnapshots(base, local, remote, {
      resolutions: { 'entity:book-hobbit.status': 'local' },
    });
    expect(localChoice.ok).toBe(true);
    if (!localChoice.ok) return;
    expect(fields(localChoice.snapshot)).toMatchObject({ status: 'Reading', author: 'Local Author', rating: 5 });

    const remoteChoice = mergeSnapshots(base, local, remote, {
      resolutions: { 'entity:book-hobbit.status': 'remote' },
    });
    expect(remoteChoice.ok).toBe(true);
    if (!remoteChoice.ok) return;
    expect(fields(remoteChoice.snapshot)).toMatchObject({ status: 'Finished', author: 'Local Author', rating: 5 });
  });

  it('reports same-field details for tag, page and block fields and requires every conflict to have a valid choice', () => {
    const local = clone(base);
    const remote = clone(base);
    local.tags.find((tag) => tag.name === 'book')!.icon = 'star';
    remote.tags.find((tag) => tag.name === 'book')!.icon = 'flag';
    local.pages.find((page) => page.id === 'page-reading')!.title = 'Local title';
    remote.pages.find((page) => page.id === 'page-reading')!.title = 'Remote title';
    local.blocks.find((block) => block.id === 'book-hobbit')!.text = 'The Hobbit local';
    remote.blocks.find((block) => block.id === 'book-hobbit')!.text = 'The Hobbit remote';

    const unresolved = mergeSnapshots(base, local, remote);
    expect(unresolved.ok).toBe(false);
    if (unresolved.ok) return;
    expect(unresolved.details.map((detail) => detail.id).sort()).toEqual([
      'block:book-hobbit.text',
      'page:page-reading.title',
      'tag:book.icon',
    ]);
    expect(unresolved.details.every((detail) => detail.kind === 'same-field')).toBe(true);
    const page = unresolved.details.find((detail) => detail.id === 'page:page-reading.title')!;
    expect(page).toMatchObject({ field: 'title', label: 'Page "Reading list"', localValue: 'Local title', remoteValue: 'Remote title' });
    const block = unresolved.details.find((detail) => detail.id === 'block:book-hobbit.text')!;
    expect(block).toMatchObject({ field: 'text', localValue: 'The Hobbit local', remoteValue: 'The Hobbit remote' });
    expect(block.label).toContain('The Hobbit');
    const tag = unresolved.details.find((detail) => detail.id === 'tag:book.icon')!;
    expect(tag).toMatchObject({ field: 'icon', label: 'Tag #book', localValue: 'star', remoteValue: 'flag' });

    // One missing choice leaves the conflict unresolved and returns only the remaining detail.
    const partial = mergeSnapshots(base, local, remote, {
      resolutions: { 'tag:book.icon': 'remote', 'page:page-reading.title': 'local' },
    });
    expect(partial.ok).toBe(false);
    if (partial.ok) return;
    expect(partial.details.map((detail) => detail.id)).toEqual(['block:book-hobbit.text']);
    expect(partial.conflicts).toEqual(['block book-hobbit.text']);

    // An invalid choice is treated as missing.
    const invalid = mergeSnapshots(base, local, remote, {
      resolutions: {
        'tag:book.icon': 'remote',
        'page:page-reading.title': 'local',
        'block:book-hobbit.text': 'both' as unknown as 'local',
      },
    });
    expect(invalid.ok).toBe(false);
    if (invalid.ok) return;
    expect(invalid.details.map((detail) => detail.id)).toEqual(['block:book-hobbit.text']);

    const resolved = mergeSnapshots(base, local, remote, {
      resolutions: { 'tag:book.icon': 'remote', 'page:page-reading.title': 'local', 'block:book-hobbit.text': 'local' },
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.snapshot.tags.find((tag) => tag.name === 'book')!.icon).toBe('flag');
    expect(resolved.snapshot.pages.find((entry) => entry.id === 'page-reading')!.title).toBe('Local title');
    expect(resolved.snapshot.blocks.find((entry) => entry.id === 'book-hobbit')!.text).toBe('The Hobbit local');
  });

  it('reports a same-field connection detail and a comment detail, and can resolve each side', () => {
    nb.createConnection('claude', 'approval');
    const start = nb.exportSyncSnapshot('merge-nb');
    const local = clone(start);
    const remote = clone(start);
    local.connections[0].createdAt = '2026-01-01T00:00:00.000Z';
    remote.connections[0].createdAt = '2026-01-02T00:00:00.000Z';
    local.comments = [{ id: 'comment-same', pageId: 'page-today', author: 'You', body: 'One', createdAt: '2026-01-01T00:00:00.000Z' }];
    remote.comments = [{ id: 'comment-same', pageId: 'page-today', author: 'You', body: 'Two', createdAt: '2026-01-01T00:00:00.000Z' }];

    const unresolved = mergeSnapshots(start, local, remote);
    expect(unresolved.ok).toBe(false);
    if (unresolved.ok) return;
    expect(unresolved.details.map((detail) => detail.id).sort()).toEqual(['comment:comment-same', 'connection:claude.createdAt']);
    const comment = unresolved.details.find((detail) => detail.id === 'comment:comment-same')!;
    expect(comment).toMatchObject({
      kind: 'same-field',
      field: 'body',
      label: 'Comment by You',
      localValue: 'One',
      remoteValue: 'Two',
      choices: ['local', 'remote'],
    });
    const connection = unresolved.details.find((detail) => detail.id === 'connection:claude.createdAt')!;
    expect(connection).toMatchObject({
      kind: 'same-field',
      field: 'createdAt',
      label: 'Connection claude',
      localValue: '2026-01-01T00:00:00.000Z',
      remoteValue: '2026-01-02T00:00:00.000Z',
    });

    const resolved = mergeSnapshots(start, local, remote, {
      resolutions: { 'comment:comment-same': 'remote', 'connection:claude.createdAt': 'local' },
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.snapshot.comments).toEqual(remote.comments);
    expect(resolved.snapshot.connections[0].createdAt).toBe('2026-01-01T00:00:00.000Z');

    // A malformed comment is an `other` conflict with no guided choice.
    const bad = clone(base);
    bad.comments = [{ id: 'bad', pageId: 'page-today', author: 4 as unknown as string, body: 'x', createdAt: '2026-01-01T00:00:00.000Z' }];
    const malformed = mergeSnapshots(base, base, bad);
    expect(malformed.ok).toBe(false);
    if (malformed.ok) return;
    expect(malformed.details[0]).toMatchObject({ kind: 'other', choices: [] });
    expect(malformed.conflicts).toContain('comment has an invalid shape');
    const attempted = mergeSnapshots(base, base, bad, { resolutions: { [malformed.details[0].id]: 'local' } });
    expect(attempted.ok).toBe(false);
  });
});

describe('delete-versus-edit guided resolution', () => {
  it('resolves deletion locally against a remote edit in both directions', () => {
    const start = addParagraph(base, 'paragraph-delete', 'Original paragraph');

    // Local deleted the paragraph; remote edited it.
    const local = clone(start);
    local.blocks = local.blocks.filter((block) => block.id !== 'paragraph-delete');
    const remote = clone(start);
    remote.blocks.find((block) => block.id === 'paragraph-delete')!.text = 'Remote edited';
    const localDeleted = mergeSnapshots(start, local, remote);
    expect(localDeleted.ok).toBe(false);
    if (localDeleted.ok) return;
    expect(localDeleted.details).toHaveLength(1);
    expect(localDeleted.details[0]).toMatchObject({
      id: 'delete:block:paragraph-delete',
      kind: 'delete-vs-edit',
      localExists: false,
      remoteExists: true,
      remoteValue: 'Remote edited',
      choices: ['local', 'remote'],
    });
    expect(localDeleted.details[0].label).toContain('Original paragraph');

    const keepLocal = mergeSnapshots(start, local, remote, { resolutions: { 'delete:block:paragraph-delete': 'local' } });
    expect(keepLocal.ok).toBe(true);
    if (!keepLocal.ok) return;
    expect(keepLocal.snapshot.blocks.some((block) => block.id === 'paragraph-delete')).toBe(false);

    const keepRemote = mergeSnapshots(start, local, remote, { resolutions: { 'delete:block:paragraph-delete': 'remote' } });
    expect(keepRemote.ok).toBe(true);
    if (!keepRemote.ok) return;
    expect(keepRemote.snapshot.blocks.find((block) => block.id === 'paragraph-delete')?.text).toBe('Remote edited');

    // Local edited the paragraph; remote deleted it.
    const editedLocal = clone(start);
    editedLocal.blocks.find((block) => block.id === 'paragraph-delete')!.text = 'Local edited';
    const deletedRemote = clone(start);
    deletedRemote.blocks = deletedRemote.blocks.filter((block) => block.id !== 'paragraph-delete');
    const remoteDeleted = mergeSnapshots(start, editedLocal, deletedRemote);
    expect(remoteDeleted.ok).toBe(false);
    if (remoteDeleted.ok) return;
    expect(remoteDeleted.details[0]).toMatchObject({
      id: 'delete:block:paragraph-delete',
      kind: 'delete-vs-edit',
      localExists: true,
      remoteExists: false,
      localValue: 'Local edited',
      choices: ['local', 'remote'],
    });
    expect(remoteDeleted.details[0].summary).toContain('deleted remotely');

    const editedChoice = mergeSnapshots(start, editedLocal, deletedRemote, {
      resolutions: { 'delete:block:paragraph-delete': 'local' },
    });
    expect(editedChoice.ok).toBe(true);
    if (!editedChoice.ok) return;
    expect(editedChoice.snapshot.blocks.find((block) => block.id === 'paragraph-delete')?.text).toBe('Local edited');

    const deletedChoice = mergeSnapshots(start, editedLocal, deletedRemote, {
      resolutions: { 'delete:block:paragraph-delete': 'remote' },
    });
    expect(deletedChoice.ok).toBe(true);
    if (!deletedChoice.ok) return;
    expect(deletedChoice.snapshot.blocks.some((block) => block.id === 'paragraph-delete')).toBe(false);
  });

  it('reports a delete-versus-edit entity conflict too', () => {
    const local = clone(base);
    local.entities = local.entities.filter((entity) => entity.id !== 'book-hobbit');
    local.blocks = local.blocks.filter((block) => block.id !== 'book-hobbit');
    const remote = clone(base);
    fields(remote).rating = 5;
    const result = mergeSnapshots(base, local, remote);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // The entity is the changed row on the remaining side. The block was
    // unchanged remotely so deletion of that block already wins.
    expect(result.details.map((detail) => detail.id)).toContain('delete:entity:book-hobbit');
  });
});

describe('older op-log conflicts and other structured conflicts', () => {
  it('classifies older changed entries as older-op-log and lets the chosen side own the history', () => {
    nb.updateEntityFields('book-hobbit', { status: 'Finished' });
    base = nb.exportSyncSnapshot('merge-nb');
    const local = clone(base);
    const remote = clone(base);
    expect(base.opLog.length).toBeGreaterThan(0);
    local.opLog[0] = { ...local.opLog[0], actorName: 'local rewrote old history' };
    remote.opLog[0] = { ...remote.opLog[0], actorName: 'remote rewrote old history' };
    fields(local).status = 'Reading';
    fields(remote).rating = 5;

    const unresolved = mergeSnapshots(base, local, remote);
    expect(unresolved.ok).toBe(false);
    if (unresolved.ok) return;
    expect(unresolved.conflicts).toContain('op_log has changes to older entries on both sides');
    expect(unresolved.details).toHaveLength(1);
    expect(unresolved.details[0]).toMatchObject({ id: 'oplog', kind: 'older-op-log', field: 'opLog', choices: ['local', 'remote'] });
    expect(unresolved.details[0].summary).toContain('history');

    const localChoice = mergeSnapshots(base, local, remote, { resolutions: { oplog: 'local' } });
    expect(localChoice.ok).toBe(true);
    if (!localChoice.ok) return;
    expect(localChoice.snapshot.opLog).toEqual(local.opLog);
    expect(fields(localChoice.snapshot)).toMatchObject({ status: 'Reading', rating: 5 });

    const remoteChoice = mergeSnapshots(base, local, remote, { resolutions: { oplog: 'remote' } });
    expect(remoteChoice.ok).toBe(true);
    if (!remoteChoice.ok) return;
    expect(remoteChoice.snapshot.opLog).toEqual(remote.opLog);

    // A new op added on the side that was not chosen is not mixed into history.
    nb.updateEntityFields('book-hobbit', { rating: 3 });
    const withNewOp = nb.exportSyncSnapshot('merge-nb');
    const localWithOp = clone(withNewOp);
    const remoteWithOp = clone(withNewOp);
    const newest = localWithOp.opLog[localWithOp.opLog.length - 1];
    localWithOp.opLog[0] = { ...localWithOp.opLog[0], actorName: 'local again' };
    remoteWithOp.opLog[0] = { ...remoteWithOp.opLog[0], actorName: 'remote again' };
    remoteWithOp.opLog.push({ ...newest, id: newest.id + 100, targetId: 'remote-only-op' });
    const chosenLocal = mergeSnapshots(withNewOp, localWithOp, remoteWithOp, { resolutions: { oplog: 'local' } });
    expect(chosenLocal.ok).toBe(true);
    if (!chosenLocal.ok) return;
    expect(chosenLocal.snapshot.opLog).toEqual(localWithOp.opLog);
    expect(chosenLocal.snapshot.opLog.some((op) => op.targetId === 'remote-only-op')).toBe(false);
  });

  it('classifies colliding op-log ids as older-op-log', () => {
    nb.updateEntityFields('book-hobbit', { status: 'Finished' });
    base = nb.exportSyncSnapshot('merge-nb');
    const local = clone(base);
    const remote = clone(base);
    const victim = base.opLog[0];
    local.opLog = local.opLog.map((op): SyncSnapshotOp =>
      op.id === victim.id ? { ...op, action: 'delete_page', targetTable: 'blocks', targetId: 'page-today', field: null } : op,
    );
    remote.opLog = remote.opLog.map((op): SyncSnapshotOp =>
      op.id === victim.id ? { ...op, action: 'rename_page', targetTable: 'blocks', targetId: 'page-reading', field: 'title' } : op,
    );
    const result = mergeSnapshots(base, local, remote);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.conflicts).toContain('op_log has colliding ids');
    expect(result.details[0]).toMatchObject({ id: 'oplog', kind: 'older-op-log', choices: ['local', 'remote'] });
    expect(result.details[0].summary).toContain('collide');

    const resolved = mergeSnapshots(base, local, remote, { resolutions: { oplog: 'remote' } });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.snapshot.opLog).toEqual(remote.opLog);
  });

  it('marks both-added items and snapshot mismatches as other conflicts', () => {
    const local = clone(base);
    const remote = clone(base);
    local.blocks.push({ id: 'both-block', parentId: 'page-today', position: 77, kind: 'paragraph', text: 'Local same id', tag: null });
    remote.blocks.push({ id: 'both-block', parentId: 'page-today', position: 77, kind: 'paragraph', text: 'Remote same id', tag: null });
    const result = mergeSnapshots(base, local, remote);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.details).toHaveLength(1);
    expect(result.details[0]).toMatchObject({
      id: 'both-added:block:both-block',
      kind: 'other',
      localValue: 'Local same id',
      remoteValue: 'Remote same id',
      choices: ['local', 'remote'],
    });
    const resolved = mergeSnapshots(base, local, remote, { resolutions: { 'both-added:block:both-block': 'remote' } });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.snapshot.blocks.find((block) => block.id === 'both-block')?.text).toBe('Remote same id');

    const mismatch = clone(base);
    mismatch.notebookId = 'another-notebook';
    const bad = mergeSnapshots(base, local, mismatch);
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.conflicts).toEqual(['snapshot notebook id mismatch']);
    expect(bad.details[0]).toMatchObject({ kind: 'other', choices: [] });
  });
});
