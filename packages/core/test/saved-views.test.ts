import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Notebook,
  SAVED_VIEW_NAME_MAX_LENGTH,
  decryptSnapshot,
  deriveSyncKey,
  encryptSnapshot,
  mergeSnapshots,
  parseSavedView,
  snapshotHash,
  type SavedView,
  type SavedViewInput,
  type SyncSnapshotData,
} from '../src/index.js';

let dir: string;
let file: string;
let nb: Notebook;
const opened: Notebook[] = [];

function open(name: string, filePath: string): Notebook {
  const notebook = Notebook.open(filePath);
  opened.push(notebook);
  return notebook;
}

function draft(overrides: Partial<SavedViewInput> = {}): SavedViewInput {
  return {
    tag: 'book',
    name: 'Rated reads',
    kind: 'table',
    filter: 'the',
    sortField: 'rating',
    sortDirection: 'desc',
    columns: ['rating', 'status', 'name', 'rating'],
    ...overrides,
  };
}

function frozen<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-saved-views-'));
  file = path.join(dir, 'Notebook.sqlite');
  nb = open('main', file);
});

afterEach(() => {
  for (const notebook of opened.splice(0)) {
    try {
      notebook.close();
    } catch {
      // already closed
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('saved view core persistence', () => {
  it('creates a normalized view with core id and time, state, one op, and JSON export only', () => {
    const input = {
      ...draft({ name: '  Rated reads {salt}  ', tag: ' #BOOK ', sortField: ' rating ' }),
      id: 'caller-id',
      createdAt: '1999-01-01T00:00:00.000Z',
    };
    const view = nb.createSavedView(input);
    expect(view.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(new Date(view.createdAt).toISOString()).toBe(view.createdAt);
    expect(view).toEqual({
      id: view.id,
      createdAt: view.createdAt,
      tag: 'book',
      name: 'Rated reads {salt}',
      kind: 'table',
      filter: 'the',
      sortField: 'rating',
      sortDirection: 'desc',
      columns: ['name', 'rating', 'status'],
    });
    expect(nb.listSavedViews()).toEqual([view]);
    expect(nb.getState().savedViews).toEqual([view]);

    const op = nb.listOps().find((candidate) => candidate.action === 'create_saved_view')!;
    expect(op).toMatchObject({
      action: 'create_saved_view',
      targetTable: 'saved_views',
      targetId: view.id,
      field: null,
      oldValue: null,
      newValue: view,
      status: 'applied',
      actorKind: 'human',
    });
    expect(op.summary).toBe('You created saved view "Rated reads {salt}" for #book');
    expect(nb.getRevision()).toBe(op.id);

    const json = JSON.parse(nb.exportJSON()) as { savedViews: SavedView[] };
    expect(json.savedViews).toEqual([view]);
    expect(nb.exportMarkdown()).not.toContain('Rated reads {salt}');

    // Duplicate display names are allowed. Ids remain unique and the order is deterministic.
    const duplicate = nb.createSavedView(draft({ name: 'Rated reads {salt}' }));
    expect(duplicate.id).not.toBe(view.id);
    expect(nb.listSavedViews().map((candidate) => candidate.id)).toEqual(
      [...nb.listSavedViews()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map((candidate) => candidate.id),
    );
  });

  it('rejects every invalid draft before writing, and accepts the 60-character boundary', () => {
    const revision = nb.getRevision();
    const bad: Array<[unknown, RegExp]> = [
      [null, /Invalid saved view\./],
      [draft({ tag: '   ' }), /Tag name is required/],
      [draft({ tag: 'bad name' }), /Invalid tag name/],
      [draft({ tag: 'ghost' }), /Tag not found: #ghost/],
      [draft({ name: '   ' }), /Saved view name is required/],
      [draft({ name: 'x'.repeat(SAVED_VIEW_NAME_MAX_LENGTH + 1) }), /Saved view name is too long/],
      [draft({ kind: 'calendar' as never }), /Saved view kind must be table or board/],
      [draft({ filter: 42 as never }), /Saved view filter must be a string/],
      [draft({ sortField: '   ' }), /Saved view sort field is required/],
      [draft({ sortDirection: 'sideways' as never }), /Saved view sort direction must be asc or desc/],
      [draft({ columns: 'name' as never }), /Saved view columns must be an array of non-empty strings/],
      [draft({ columns: ['name', ''] }), /Saved view columns must be an array of non-empty strings/],
      [draft({ columns: ['name', 42 as never] }), /Saved view columns must be an array of non-empty strings/],
    ];
    for (const [input, message] of bad) {
      expect(() => nb.createSavedView(input), JSON.stringify(input)).toThrow(message);
    }
    expect(nb.listSavedViews()).toEqual([]);
    expect(nb.getRevision()).toBe(revision);
    expect(nb.getTag('ghost')).toBeNull();

    const boundary = nb.createSavedView(
      draft({ name: `  ${'x'.repeat(SAVED_VIEW_NAME_MAX_LENGTH)}  `, columns: [] }),
    );
    expect(boundary.name).toHaveLength(SAVED_VIEW_NAME_MAX_LENGTH);
    expect(boundary.columns).toEqual(['name']);
    expect(boundary.tag).toBe('book');
    expect(parseSavedView(boundary)).toEqual(boundary);
    expect(parseSavedView({ ...boundary, kind: 'calendar' })).toBeNull();
    expect(parseSavedView({ ...boundary, createdAt: 'not a date' })).toBeNull();
  });

  it('undoes and redoes a deleted view and a created view without losing its id or fields', () => {
    const view = nb.createSavedView(draft());
    const createOp = nb.listOps().find((candidate) => candidate.action === 'create_saved_view')!;
    const undoCreate = nb.undoOp(createOp.id);
    expect(nb.listSavedViews()).toEqual([]);
    const redoCreate = nb.redoOp(undoCreate.id);
    expect(nb.listSavedViews()).toEqual([view]);
    expect(redoCreate.redoOf).toBe(undoCreate.id);

    const deleted = nb.deleteSavedView(view.id);
    expect(deleted).toEqual(view);
    const deleteOp = nb.listOps().find((candidate) => candidate.action === 'delete_saved_view')!;
    expect(deleteOp).toMatchObject({
      action: 'delete_saved_view',
      targetTable: 'saved_views',
      targetId: view.id,
      oldValue: view,
      newValue: null,
    });
    expect(deleteOp.summary).toBe('You deleted saved view "Rated reads" for #book');
    expect(nb.listSavedViews()).toEqual([]);
    const undoDelete = nb.undoOp(deleteOp.id);
    expect(nb.listSavedViews()).toEqual([view]);
    expect(undoDelete.summary.startsWith(`Undo of #${deleteOp.id}:`)).toBe(true);
    const redoDelete = nb.redoOp(undoDelete.id);
    expect(redoDelete.summary.startsWith(`Redo of #${undoDelete.id}:`)).toBe(true);
    expect(nb.listSavedViews()).toEqual([]);
    nb.undoOp(redoDelete.id);
    expect(nb.getState().savedViews).toEqual([view]);

    const revision = nb.getRevision();
    expect(() => nb.deleteSavedView('missing')).toThrow('Saved view not found: missing');
    expect(() => nb.deleteSavedView('   ')).toThrow('Saved view id is required');
    expect(nb.getRevision()).toBe(revision);
  });

  it('renames a tag on its saved views, and delete snapshots restore the views with tag undo', () => {
    const bookView = nb.createSavedView(draft({ name: 'Books one' }));
    const secondBookView = nb.createSavedView(draft({ name: 'Books two', kind: 'board', columns: ['rating'] }));
    const projectView = nb.createSavedView(draft({ tag: 'project', name: 'Projects' }));
    nb.renameTag('book', 'novel');
    expect(Object.fromEntries(nb.listSavedViews().map((view) => [view.id, view.tag]))).toEqual({
      [bookView.id]: 'novel',
      [secondBookView.id]: 'novel',
      [projectView.id]: 'project',
    });
    const renameOp = nb.listOps().find((candidate) => candidate.action === 'rename_tag')!;
    const undoRename = nb.undoOp(renameOp.id);
    expect(Object.fromEntries(nb.listSavedViews().map((view) => [view.id, view.tag]))).toEqual({
      [bookView.id]: 'book',
      [secondBookView.id]: 'book',
      [projectView.id]: 'project',
    });
    nb.redoOp(undoRename.id);
    expect(Object.fromEntries(nb.listSavedViews().map((view) => [view.id, view.tag]))).toEqual({
      [bookView.id]: 'novel',
      [secondBookView.id]: 'novel',
      [projectView.id]: 'project',
    });

    nb.deleteTag('novel');
    expect(nb.listSavedViews()).toEqual([projectView]);
    const deleteOp = nb.listOps().find((candidate) => candidate.action === 'delete_tag')!;
    const deletedSnapshot = deleteOp.oldValue as { savedViews?: SavedView[] };
    expect(deletedSnapshot.savedViews).toHaveLength(2);
    expect(deletedSnapshot.savedViews).toEqual(
      expect.arrayContaining([{ ...bookView, tag: 'novel' }, { ...secondBookView, tag: 'novel' }]),
    );
    const undoDelete = nb.undoOp(deleteOp.id);
    expect(nb.listSavedViews()).toHaveLength(3);
    expect(nb.listSavedViews()).toEqual(
      expect.arrayContaining([{ ...bookView, tag: 'novel' }, { ...secondBookView, tag: 'novel' }, projectView]),
    );
    nb.redoOp(undoDelete.id);
    expect(nb.listSavedViews()).toEqual([projectView]);
  });
});

describe('saved views in imports, versions and sync', () => {
  it('imports legacy records once, preserves id and time, and skips invalid or orphan records', () => {
    const legacy = {
      id: 'legacy-view-1',
      tag: '#BOOK ',
      name: '  Legacy view  ',
      kind: 'board',
      filter: '',
      sortField: ' name ',
      sortDirection: 'asc',
      columns: ['rating', 'name'],
      createdAt: '2024-01-02T03:04:05.000Z',
    };
    const candidates = [
      legacy,
      { ...legacy, name: 'Duplicate id' },
      { ...legacy, id: 'bad-kind', kind: 'calendar' },
      { ...legacy, id: 'missing-tag', tag: 'no-such-tag' },
      null,
    ];
    const result = nb.importSavedViews(candidates);
    expect(result.imported).toHaveLength(1);
    expect(result.skipped).toBe(4);
    expect(result.imported[0]).toEqual({
      id: 'legacy-view-1',
      tag: 'book',
      name: 'Legacy view',
      kind: 'board',
      filter: '',
      sortField: 'name',
      sortDirection: 'asc',
      columns: ['name', 'rating'],
      createdAt: '2024-01-02T03:04:05.000Z',
    });
    expect(nb.listSavedViews()).toEqual(result.imported);
    expect(nb.getTag('no-such-tag')).toBeNull();
    expect(nb.listOps().filter((op) => op.action === 'create_saved_view')).toHaveLength(1);
    const revision = nb.getRevision();
    expect(nb.importSavedViews(candidates)).toEqual({ imported: [], skipped: 5 });
    expect(nb.getRevision()).toBe(revision);
    expect(() => nb.importSavedViews('not-an-array')).toThrow('Saved views must be an array.');
    expect(nb.getRevision()).toBe(revision);
  });

  it('keeps tag rename and delete undo working for saved views on a synced copy', () => {
    const view = nb.createSavedView(draft({ name: 'Synced tag view' }));
    nb.renameTag('book', 'novel');
    const snapshot = nb.exportSyncSnapshot('tag-view-sync');
    const copy = open('tag-copy', path.join(dir, 'TagCopy.sqlite'));
    copy.importSyncSnapshot(snapshot, 'tag-view-sync');
    expect(copy.listSavedViews()).toEqual([{ ...view, tag: 'novel' }]);

    const renameOp = copy.listOps().find((op) => op.action === 'rename_tag')!;
    const undoRename = copy.undoOp(renameOp.id);
    expect(copy.listSavedViews()).toEqual([{ ...view, tag: 'book' }]);
    copy.redoOp(undoRename.id);
    expect(copy.listSavedViews()).toEqual([{ ...view, tag: 'novel' }]);

    copy.deleteTag('novel');
    expect(copy.listSavedViews()).toEqual([]);
    const deleteOp = copy.listOps().find((op) => op.action === 'delete_tag')!;
    const undoDelete = copy.undoOp(deleteOp.id);
    expect(copy.listSavedViews()).toEqual([{ ...view, tag: 'novel' }]);
    copy.redoOp(undoDelete.id);
    expect(copy.listSavedViews()).toEqual([]);
  });

  it('includes saved views in version snapshots and undo, and preserves views for old version records', () => {
    const kept = nb.createSavedView(draft({ name: 'Kept before version' }));
    const version = nb.saveVersion('With saved views');
    const stored = JSON.parse(nb.getSyncStateValues().versions!) as Array<{ snapshot: Record<string, unknown> }>;
    expect(stored[0].snapshot.savedViews).toEqual([kept]);

    const later = nb.createSavedView(draft({ name: 'Created later', tag: 'project' }));
    expect(nb.restoreVersion(version.id).version).toEqual(version);
    expect(nb.listSavedViews()).toEqual([kept]);
    const restoreOp = nb.listOps().find((op) => op.action === 'restore_version')!;
    expect((restoreOp.newValue as { snapshot: { savedViews: SavedView[] } }).snapshot.savedViews).toEqual([kept]);
    const undo = nb.undoOp(restoreOp.id);
    expect(nb.listSavedViews()).toHaveLength(2);
    expect(nb.listSavedViews()).toEqual(expect.arrayContaining([kept, later]));
    nb.redoOp(undo.id);
    expect(nb.listSavedViews()).toEqual([kept]);

    // A pre-P3-07 version lacks savedViews. Restoring it must not erase current views.
    const legacyVersion = nb.saveVersion('Legacy saved view shape');
    const rawVersions = JSON.parse(nb.getSyncStateValues().versions!) as Array<{
      id: string;
      snapshot: { savedViews?: SavedView[] };
    }>;
    const legacyRecord = rawVersions.find((record) => record.id === legacyVersion.id)!;
    delete legacyRecord.snapshot.savedViews;
    nb.setSyncStateValues({ versions: JSON.stringify(rawVersions) });
    expect(nb.restoreVersion(legacyVersion.id).version).toEqual(legacyVersion);
    expect(nb.listSavedViews()).toEqual([kept]);
  });

  it('round-trips saved views through encrypted sync snapshots, hashes, and missing-field defaults', () => {
    const beforeHash = snapshotHash(nb.exportSyncSnapshot('saved-view-sync'));
    const view = nb.createSavedView(draft({ name: 'Encrypted view name', filter: 'private-filter-value' }));
    const snapshot = nb.exportSyncSnapshot('saved-view-sync');
    expect(snapshot.savedViews).toEqual([view]);
    expect(snapshotHash(snapshot)).not.toBe(beforeHash);

    const key = deriveSyncKey('saved-view passphrase', 'saved-view-sync');
    const envelope = encryptSnapshot(snapshot, key, 'saved-view-sync');
    const envelopeText = JSON.stringify(envelope);
    for (const plaintext of ['Encrypted view name', 'private-filter-value', 'savedViews']) {
      expect(envelopeText).not.toContain(plaintext);
    }
    const decrypted = decryptSnapshot(envelope, key, 'saved-view-sync');
    expect(decrypted.savedViews).toEqual([view]);

    const copy = open('copy', path.join(dir, 'Copy.sqlite'));
    copy.importSyncSnapshot(decrypted, 'saved-view-sync');
    expect(copy.listSavedViews()).toEqual([view]);
    expect(copy.getState().savedViews).toEqual([view]);
    expect(snapshotHash(copy.exportSyncSnapshot('saved-view-sync'))).toBe(snapshotHash(snapshot));

    const older = frozen(snapshot) as Partial<SyncSnapshotData>;
    delete older.savedViews;
    const legacy = open('legacy', path.join(dir, 'Legacy.sqlite'));
    legacy.importSyncSnapshot(older, 'saved-view-sync');
    expect(legacy.listSavedViews()).toEqual([]);
    expect(legacy.exportSyncSnapshot('saved-view-sync').savedViews).toEqual([]);

    const invalid = frozen(snapshot) as SyncSnapshotData;
    invalid.savedViews = [{ ...view, kind: 'calendar' as never }];
    expect(() => copy.importSyncSnapshot(invalid, 'saved-view-sync')).toThrow(
      'Invalid saved view in sync snapshot.',
    );
    expect(copy.listSavedViews()).toEqual([view]);
  });

  it('merges independent additions and field edits, deletes independently, and resolves view conflicts', () => {
    const baseView = nb.createSavedView(draft({ name: 'Base view', filter: 'base-filter' }));
    const secondBase = nb.createSavedView(draft({ tag: 'project', name: 'Remote edit', filter: 'remote-base' }));
    const base = nb.exportSyncSnapshot('merge-saved-views');

    const local = frozen(base) as SyncSnapshotData;
    const remote = frozen(base) as SyncSnapshotData;
    const localOnly = { ...baseView, id: 'local-view', name: 'Local only', createdAt: '2025-01-01T00:00:00.000Z' };
    const remoteOnly = { ...baseView, id: 'remote-view', name: 'Remote only', createdAt: '2025-01-02T00:00:00.000Z' };
    local.savedViews = [
      ...(local.savedViews ?? []).map((view) =>
        view.id === baseView.id ? { ...view, filter: 'local-filter' } : view,
      ),
      localOnly,
    ];
    remote.savedViews = [
      ...(remote.savedViews ?? []).map((view) =>
        view.id === secondBase.id ? { ...view, name: 'Remote edited', filter: 'remote-filter' } : view,
      ),
      remoteOnly,
    ];
    const withAdditions = mergeSnapshots(base, local, remote);
    expect(withAdditions.ok).toBe(true);
    if (!withAdditions.ok) return;
    const merged = withAdditions.snapshot.savedViews ?? [];
    expect(merged.find((view) => view.id === baseView.id)).toMatchObject({ filter: 'local-filter' });
    expect(merged.find((view) => view.id === secondBase.id)).toMatchObject({
      name: 'Remote edited',
      filter: 'remote-filter',
    });
    expect(merged.some((view) => view.id === 'local-view')).toBe(true);
    expect(merged.some((view) => view.id === 'remote-view')).toBe(true);
    expect(withAdditions.mergedDetails).toContain('savedViews');

    const deleteLocal = frozen(base) as SyncSnapshotData;
    const editRemote = frozen(base) as SyncSnapshotData;
    deleteLocal.savedViews = (deleteLocal.savedViews ?? []).filter((view) => view.id !== baseView.id);
    editRemote.savedViews = (editRemote.savedViews ?? []).map((view) =>
      view.id === baseView.id ? { ...view, name: 'Edited on remote' } : view,
    );
    const deleteConflict = mergeSnapshots(base, deleteLocal, editRemote);
    expect(deleteConflict.ok).toBe(false);
    if (deleteConflict.ok) return;
    expect(deleteConflict.details).toContainEqual(
      expect.objectContaining({
        id: `savedView:${baseView.id}`,
        kind: 'delete-vs-edit',
        choices: ['local', 'remote'],
        localExists: false,
        remoteExists: true,
      }),
    );
    const keepRemote = mergeSnapshots(base, deleteLocal, editRemote, {
      resolutions: { [`savedView:${baseView.id}`]: 'remote' },
    });
    expect(keepRemote.ok).toBe(true);
    if (keepRemote.ok) {
      expect(keepRemote.snapshot.savedViews?.find((view) => view.id === baseView.id)?.name).toBe('Edited on remote');
    }
    const keepLocal = mergeSnapshots(base, deleteLocal, editRemote, {
      resolutions: { [`savedView:${baseView.id}`]: 'local' },
    });
    expect(keepLocal.ok).toBe(true);
    if (keepLocal.ok) {
      expect(keepLocal.snapshot.savedViews?.some((view) => view.id === baseView.id)).toBe(false);
    }

    const clashingLocal = frozen(base) as SyncSnapshotData;
    const clashingRemote = frozen(base) as SyncSnapshotData;
    clashingLocal.savedViews = (clashingLocal.savedViews ?? []).map((view) =>
      view.id === baseView.id ? { ...view, name: 'Local name' } : view,
    );
    clashingRemote.savedViews = (clashingRemote.savedViews ?? []).map((view) =>
      view.id === baseView.id ? { ...view, name: 'Remote name' } : view,
    );
    const clash = mergeSnapshots(base, clashingLocal, clashingRemote);
    expect(clash.ok).toBe(false);
    if (!clash.ok) {
      expect(clash.details).toContainEqual(
        expect.objectContaining({
          id: `savedView:${baseView.id}`,
          kind: 'same-field',
          field: 'name',
          choices: ['local', 'remote'],
        }),
      );
      const pickRemote = mergeSnapshots(base, clashingLocal, clashingRemote, {
        resolutions: { [`savedView:${baseView.id}`]: 'remote' },
      });
      expect(pickRemote.ok).toBe(true);
      if (pickRemote.ok) {
        expect(pickRemote.snapshot.savedViews?.find((view) => view.id === baseView.id)?.name).toBe('Remote name');
      }
    }

    // Different fields changed on each side of the same view merge without a conflict.
    const fieldLocal = frozen(base) as SyncSnapshotData;
    const fieldRemote = frozen(base) as SyncSnapshotData;
    fieldLocal.savedViews = (fieldLocal.savedViews ?? []).map((view) =>
      view.id === baseView.id ? { ...view, filter: 'local-filter-only' } : view,
    );
    fieldRemote.savedViews = (fieldRemote.savedViews ?? []).map((view) =>
      view.id === baseView.id ? { ...view, name: 'Remote name only' } : view,
    );
    const fieldMerge = mergeSnapshots(base, fieldLocal, fieldRemote);
    expect(fieldMerge.ok).toBe(true);
    if (fieldMerge.ok) {
      expect(fieldMerge.snapshot.savedViews?.find((view) => view.id === baseView.id)).toMatchObject({
        filter: 'local-filter-only',
        name: 'Remote name only',
      });
    }

    const noBase = frozen(base) as Partial<SyncSnapshotData>;
    delete noBase.savedViews;
    const bothAddedLocal = frozen(base) as SyncSnapshotData;
    const bothAddedRemote = frozen(base) as SyncSnapshotData;
    bothAddedLocal.savedViews = [{ ...baseView, id: 'same-added-id', name: 'Added locally' }];
    bothAddedRemote.savedViews = [{ ...baseView, id: 'same-added-id', name: 'Added remotely' }];
    const bothAdded = mergeSnapshots(noBase as SyncSnapshotData, bothAddedLocal, bothAddedRemote);
    expect(bothAdded.ok).toBe(false);
    if (!bothAdded.ok) {
      expect(bothAdded.details).toContainEqual(
        expect.objectContaining({
          id: 'savedView:same-added-id',
          kind: 'other',
          choices: ['local', 'remote'],
        }),
      );
    }
  });
});
