import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Notebook, mergeSnapshots, type SyncSnapshotData } from '../src/index.js';

let dir: string;
let file: string;
let nb: Notebook;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-history-'));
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

function today() {
  return nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
}

function contentOf(snapshot: SyncSnapshotData): string {
  const { tags, pages, blocks, entities, comments, connections, savedViews } = snapshot;
  return JSON.stringify({ tags, pages, blocks, entities, comments, connections, savedViews: savedViews ?? [] });
}

function content(): string {
  return contentOf(nb.exportSyncSnapshot('history-test'));
}

describe('redo', () => {
  it('redoes an undone update_field op, links it through redoOf, and lets the redo be undone again', () => {
    const change = nb.updateEntityFields('book-hobbit', { status: 'Finished' });
    const originalId = change.opIds[0];
    const undo = nb.undoOp(originalId);
    expect(nb.getEntity('book-hobbit')?.fields.status).toBe('Up next');

    const redo = nb.redoOp(undo.id);
    expect(redo).toMatchObject({
      action: 'update_field',
      targetId: 'book-hobbit',
      field: 'status',
      oldValue: 'Up next',
      newValue: 'Finished',
      status: 'applied',
      revertOf: null,
      redoOf: undo.id,
    });
    expect(redo.summary).toBe(
      `Redo of #${undo.id}: You changed Status of #book "The Hobbit" from "Up next" to "Finished"`,
    );
    expect(nb.getEntity('book-hobbit')?.fields.status).toBe('Finished');
    expect(nb.getOp(undo.id)).toMatchObject({ status: 'reverted', revertedBy: redo.id });
    expect(nb.getOp(originalId)).toMatchObject({ status: 'reverted', revertedBy: undo.id });

    const revisionAfterRedo = nb.getRevision();
    expect(() => nb.redoOp(undo.id)).toThrow(/reverted|already|stale/i);
    expect(nb.getRevision()).toBe(revisionAfterRedo);
    expect(nb.getEntity('book-hobbit')?.fields.status).toBe('Finished');
    expect(() => nb.undoOp(undo.id)).toThrow(/cannot itself be undone/i);

    const undoRedo = nb.undoOp(redo.id);
    expect(undoRedo.revertOf).toBe(redo.id);
    expect(undoRedo.summary).toBe(
      `Undo of #${redo.id}: You changed Status of #book "The Hobbit" from "Up next" to "Finished"`,
    );
    expect(nb.getEntity('book-hobbit')?.fields.status).toBe('Up next');

    const redoAgain = nb.redoOp(undoRedo.id);
    expect(redoAgain.redoOf).toBe(undoRedo.id);
    expect(redoAgain.revertOf).toBeNull();
    expect(nb.getEntity('book-hobbit')?.fields.status).toBe('Finished');

    // The redo link travels in sync snapshots and imports back as the same link.
    const snapshot = nb.exportSyncSnapshot('redo-link');
    expect(snapshot.opLog.find((op) => op.id === redo.id)?.redoOf).toBe(undo.id);
    const copy = Notebook.open(path.join(dir, 'redo-copy.sqlite'));
    try {
      copy.importSyncSnapshot(snapshot, 'redo-link');
      expect(copy.getOp(redo.id)?.redoOf).toBe(undo.id);
      expect(copy.getOp(redoAgain.id)?.redoOf).toBe(undoRedo.id);
    } finally {
      copy.close();
    }
  });

  it('rejects non-undo rows, pending rows and stale undo rows without writing', () => {
    const connection = nb.createConnection('redo-approval');
    expect(connection.policy).toBe('approval');
    const applied = nb.updateEntityFields('book-hobbit', { rating: 5 });
    const appliedOp = applied.opIds[0];
    const revision = nb.getRevision();
    expect(() => nb.redoOp(appliedOp)).toThrow(/not an undo change/i);
    expect(nb.getRevision()).toBe(revision);

    const queued = nb.agentUpdateFields('redo-approval', 'book-hobbit', { status: 'Finished' });
    expect(queued.status).toBe('pending');
    const queuedRevision = nb.getRevision();
    expect(() => nb.redoOp(queued.opIds[0])).toThrow(/not an undo change/i);
    expect(nb.getRevision()).toBe(queuedRevision);
    nb.rejectOp(queued.opIds[0]);
    expect(nb.getRevision()).toBe(queuedRevision);

    const undo = nb.undoOp(appliedOp);
    // A still-pending approval has not applied, so it does not clear redo.
    const pendingAgain = nb.agentUpdateFields('redo-approval', 'book-hobbit', { status: 'Finished' });
    expect(pendingAgain.status).toBe('pending');
    const redo = nb.redoOp(undo.id);
    expect(redo.redoOf).toBe(undo.id);
    expect(nb.getEntity('book-hobbit')?.fields.rating).toBe(5);
    nb.approveOp(pendingAgain.opIds[0]);
    expect(nb.getEntity('book-hobbit')?.fields.status).toBe('Finished');

    // A newer applied edit makes an older undo row stale. The rejection writes nothing.
    const statusOp = nb.listOps().find((op) => op.action === 'update_field' && op.field === 'status' && op.status === 'applied')!;
    const undoStatus = nb.undoOp(statusOp.id);
    expect(nb.getEntity('book-hobbit')?.fields.status).toBe('Up next');
    nb.updateEntityFields('book-hobbit', { rating: 2 });
    const staleRevision = nb.getRevision();
    const before = content();
    expect(() => nb.redoOp(undoStatus.id)).toThrow(/stale/i);
    expect(nb.getRevision()).toBe(staleRevision);
    expect(content()).toBe(before);
    expect(nb.getEntity('book-hobbit')?.fields).toMatchObject({ status: 'Up next', rating: 2 });
  });

  it('allows redo across several undo rows and refuses to redo a redo row', () => {
    nb.savePage('page-today', [
      ...today(),
      { id: 'redo-parent', kind: 'paragraph', text: 'Parent', tag: null, depth: 0 },
      { id: 'redo-child', kind: 'paragraph', text: 'Child', tag: null, depth: 1 },
    ]);
    const ops = nb.listOps(50);
    const parentCreate = ops.find((op) => op.action === 'create_block' && op.targetId === 'redo-parent')!;
    const childCreate = ops.find((op) => op.action === 'create_block' && op.targetId === 'redo-child')!;
    const undoChild = nb.undoOp(childCreate.id);
    expect(nb.getPage('page-today').blocks.some((block) => block.id === 'redo-child')).toBe(false);
    // The parent's only child is gone, so its creation may be undone too.
    const undoParent = nb.undoOp(parentCreate.id);
    expect(nb.getPage('page-today').blocks.some((block) => block.id === 'redo-parent')).toBe(false);

    // Redo in reverse undo order. The newer redo row is not a "normal edit",
    // so the earlier undo row stays eligible.
    const redoParent = nb.redoOp(undoParent.id);
    expect(nb.getPage('page-today').blocks.some((block) => block.id === 'redo-parent')).toBe(true);
    expect(nb.getPage('page-today').blocks.some((block) => block.id === 'redo-child')).toBe(false);
    const redoChild = nb.redoOp(undoChild.id);
    expect(redoChild.redoOf).toBe(undoChild.id);
    const ids = nb.getPage('page-today').blocks.map((block) => block.id);
    expect(ids.indexOf('redo-parent')).toBeLessThan(ids.indexOf('redo-child'));
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'redo-child')?.depth).toBe(1);

    expect(() => nb.redoOp(redoParent.id)).toThrow(/not an undo change/i);
    // The redo row is an ordinary applied change: undo it. The re-created
    // parent now has a child again, so the child redo must be undone first.
    expect(() => nb.undoOp(redoParent.id)).toThrow(/child blocks/i);
    const undoChildRedo = nb.undoOp(redoChild.id);
    expect(nb.getPage('page-today').blocks.some((block) => block.id === 'redo-child')).toBe(false);
    const undoParentRedo = nb.undoOp(redoParent.id);
    expect(undoParentRedo.revertOf).toBe(redoParent.id);
    expect(nb.getPage('page-today').blocks.some((block) => block.id === 'redo-parent')).toBe(false);

    // ... and redo both of those undo rows again.
    nb.redoOp(undoParentRedo.id);
    nb.redoOp(undoChildRedo.id);
    expect(nb.getPage('page-today').blocks.some((block) => block.id === 'redo-child')).toBe(true);
  });

  it('redoes subtree deletes, retags, text edits, moves and bulk actions', () => {
    // One delete_block op holds the whole removed subtree. The last top-level
    // block has no later siblings, so no sibling move ops are needed here.
    const beforeDelete = content();
    nb.savePage(
      'page-today',
      today().filter((block) => block.id !== 'project-bakery' && block.id !== 'b-bakery-note'),
    );
    const afterDelete = content();
    const deleteOp = nb.listOps().find((op) => op.action === 'delete_block')!;
    expect(deleteOp.targetId).toBe('project-bakery');
    const undoDelete = nb.undoOp(deleteOp.id);
    expect(content()).toBe(beforeDelete);
    const redoDelete = nb.redoOp(undoDelete.id);
    expect(content()).toBe(afterDelete);
    expect(redoDelete.oldValue).toEqual(deleteOp.oldValue);
    expect(redoDelete.newValue).toBeNull();
    nb.undoOp(redoDelete.id);
    expect(content()).toBe(beforeDelete);

    // Retag one block via setBlockTag.
    const retag = nb.setBlockTag('task-vet', 'book')!;
    const retagOp = nb.listOps().find((op) => op.action === 'update_block' && op.field === 'tag')!;
    const retagState = content();
    const undoRetag = nb.undoOp(retagOp.id);
    expect(nb.getEntity(retag.id)?.tag).toBe('task');
    nb.redoOp(undoRetag.id);
    expect(content()).toBe(retagState);
    const redoRetag = nb.listOps()[0];
    nb.undoOp(redoRetag.id);
    expect(nb.getEntity(retag.id)?.tag).toBe('task');

    // Text edit.
    const textBlocks = today();
    textBlocks.find((block) => block.id === 'b-intro')!.text = 'Redo this new intro';
    nb.savePage('page-today', textBlocks);
    const textOp = nb.listOps().find((op) => op.action === 'update_block' && op.field === 'text')!;
    const edited = content();
    const undoText = nb.undoOp(textOp.id);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'b-intro')?.text).not.toBe('Redo this new intro');
    nb.redoOp(undoText.id);
    expect(content()).toBe(edited);
    nb.undoOp(nb.listOps()[0].id);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'b-intro')?.text).not.toBe('Redo this new intro');

    // Move a block under its previous top-level sibling.
    const moveBlocks = today();
    moveBlocks.find((block) => block.id === 'book-secret-garden')!.depth = 1;
    nb.savePage('page-today', moveBlocks);
    const moveOp = nb.listOps().find((op) => op.action === 'move_block' && op.targetId === 'book-secret-garden')!;
    const moved = content();
    const undoMove = nb.undoOp(moveOp.id);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'book-secret-garden')?.depth).toBe(0);
    nb.redoOp(undoMove.id);
    expect(content()).toBe(moved);
    nb.undoOp(nb.listOps()[0].id);
    expect(nb.getPage('page-today').blocks.find((block) => block.id === 'book-secret-garden')?.depth).toBe(0);

    // Bulk field, tag and delete each round-trip through one op.
    const baseline = content();
    const bulkField = nb.bulkUpdateField(['book-hobbit', 'book-secret-garden'], 'status', 'Finished');
    const bulkFieldState = content();
    const undoBulkField = nb.undoOp(bulkField.opIds[0]);
    expect(content()).toBe(baseline);
    nb.redoOp(undoBulkField.id);
    expect(content()).toBe(bulkFieldState);
    nb.undoOp(nb.listOps()[0].id);
    expect(content()).toBe(baseline);

    const bulkTag = nb.bulkSetTag(['book-hobbit'], 'task');
    const bulkTagState = content();
    const undoBulkTag = nb.undoOp(bulkTag.opIds[0]);
    expect(content()).toBe(baseline);
    nb.redoOp(undoBulkTag.id);
    expect(content()).toBe(bulkTagState);
    nb.undoOp(nb.listOps()[0].id);
    expect(content()).toBe(baseline);

    const bulkDelete = nb.bulkDeleteEntities(['book-hobbit']);
    const bulkDeleteState = content();
    const undoBulkDelete = nb.undoOp(bulkDelete.opIds[0]);
    expect(content()).toBe(baseline);
    nb.redoOp(undoBulkDelete.id);
    expect(content()).toBe(bulkDeleteState);
    nb.undoOp(nb.listOps()[0].id);
    expect(content()).toBe(baseline);
  });

  it('redoes page create, rename, move and delete with their side effects', () => {
    const baseline = content();
    const page = nb.createPage('Redo page');
    const created = content();
    const createOp = nb.listOps().find((op) => op.action === 'create_page' && op.targetId === page.id)!;
    const undoCreate = nb.undoOp(createOp.id);
    expect(content()).toBe(baseline);
    nb.redoOp(undoCreate.id);
    expect(content()).toBe(created);
    nb.undoOp(nb.listOps()[0].id);
    expect(content()).toBe(baseline);

    nb.renamePage('page-reading', 'Reading redo');
    const renamed = content();
    const renameOp = nb.listOps().find((op) => op.action === 'rename_page')!;
    const undoRename = nb.undoOp(renameOp.id);
    expect(content()).toBe(baseline);
    nb.redoOp(undoRename.id);
    expect(content()).toBe(renamed);
    nb.undoOp(nb.listOps()[0].id);
    expect(content()).toBe(baseline);

    nb.movePage('page-reading', 'up');
    const moved = content();
    const moveOp = nb.listOps().find((op) => op.action === 'move_page')!;
    const undoMove = nb.undoOp(moveOp.id);
    expect(content()).toBe(baseline);
    nb.redoOp(undoMove.id);
    expect(content()).toBe(moved);
    nb.undoOp(nb.listOps()[0].id);
    expect(content()).toBe(baseline);

    nb.deletePage('page-reading');
    const deleted = content();
    const deleteOp = nb.listOps().find((op) => op.action === 'delete_page' && op.status === 'applied')!;
    expect(nb.listTrash().some((entry) => entry.pageId === 'page-reading')).toBe(true);
    const undoDelete = nb.undoOp(deleteOp.id);
    expect(content()).toBe(baseline);
    expect(nb.listTrash().some((entry) => entry.pageId === 'page-reading')).toBe(false);
    const redoDelete = nb.redoOp(undoDelete.id);
    expect(content()).toBe(deleted);
    // A redone page delete is recoverable from Trash again.
    expect(nb.listTrash().some((entry) => entry.pageId === 'page-reading')).toBe(true);
    const undoRedo = nb.undoOp(redoDelete.id);
    expect(content()).toBe(baseline);
    expect(nb.listTrash().some((entry) => entry.pageId === 'page-reading')).toBe(false);
  });

  it('undoes and redoes a trash restore by returning the entry to trash and removing it again', () => {
    const temp = nb.createPage('Trash redo page');
    nb.savePage(temp.id, [
      { id: 'trash-redo-block', kind: 'paragraph', text: 'Trash redo text', tag: null, depth: 0 },
    ]);
    nb.deletePage(temp.id);
    const deleteOp = nb.listOps().find((op) => op.action === 'delete_page' && op.targetId === temp.id && op.status === 'applied')!;
    nb.restoreTrashPage(temp.id);
    const withContent = content();
    const restoreCreate = nb
      .listOps()
      .find((op) => op.action === 'restore_trash_page' && op.targetId === temp.id && op.id > deleteOp.id && op.status === 'applied')!;
    expect(restoreCreate.oldValue).toMatchObject({
      pageId: temp.id,
      title: 'Trash redo page',
    });
    const restoredEntry = (restoreCreate.oldValue as { deletedAt: string }).deletedAt;
    const undo = nb.undoOp(restoreCreate.id);
    expect(nb.listPages().some((page) => page.id === temp.id)).toBe(false);
    expect(nb.listTrash()).toContainEqual({
      pageId: temp.id,
      title: 'Trash redo page',
      deletedAt: restoredEntry,
    });
    nb.redoOp(undo.id);
    expect(content()).toBe(withContent);
    expect(nb.listTrash().some((entry) => entry.pageId === temp.id)).toBe(false);
    const undoRedo = nb.undoOp(nb.listOps().find((op) => op.redoOf === undo.id)!.id);
    expect(nb.listTrash().some((entry) => entry.pageId === temp.id)).toBe(true);
    expect(undoRedo.action).toBe('restore_trash_page');
  });

  it('redoes comments, tag schema, tag metadata, tag rename, tag delete and create_entity', () => {
    const baseline = content();
    const comment = nb.addComment('page-today', 'Redo this comment', 'Tester');
    const commentOp = nb.listOps().find((op) => op.action === 'add_comment')!;
    const withComment = content();
    const undoComment = nb.undoOp(commentOp.id);
    expect(nb.listComments('page-today').some((entry) => entry.id === comment.id)).toBe(false);
    nb.redoOp(undoComment.id);
    expect(content()).toBe(withComment);
    expect(nb.listComments('page-today').find((entry) => entry.id === comment.id)).toEqual(comment);
    nb.undoOp(nb.listOps()[0].id);
    expect(content()).toBe(baseline);

    const bookFields = nb.getTag('book')!.fields;
    nb.updateTagSchema('book', [...bookFields, { key: 'edition', label: 'Edition', type: 'text', default: '' }]);
    const withSchema = content();
    const schemaOp = nb.listOps().find((op) => op.action === 'update_tag_schema')!;
    const undoSchema = nb.undoOp(schemaOp.id);
    expect(content()).toBe(baseline);
    nb.redoOp(undoSchema.id);
    expect(content()).toBe(withSchema);
    nb.undoOp(nb.listOps()[0].id);
    expect(content()).toBe(baseline);

    nb.updateTagMeta('task', { icon: 'star', color: 'blue' });
    const withMeta = content();
    const metaOp = nb.listOps().find((op) => op.action === 'update_tag_meta')!;
    const undoMeta = nb.undoOp(metaOp.id);
    expect(content()).toBe(baseline);
    nb.redoOp(undoMeta.id);
    expect(content()).toBe(withMeta);
    nb.undoOp(nb.listOps()[0].id);
    expect(content()).toBe(baseline);

    nb.renameTag('project', 'projection');
    const withRename = content();
    const renameOp = nb.listOps().find((op) => op.action === 'rename_tag')!;
    const undoRename = nb.undoOp(renameOp.id);
    expect(content()).toBe(baseline);
    nb.redoOp(undoRename.id);
    expect(content()).toBe(withRename);
    nb.undoOp(nb.listOps()[0].id);
    expect(content()).toBe(baseline);

    nb.deleteTag('project');
    const withDelete = content();
    const deleteOp = nb.listOps().find((op) => op.action === 'delete_tag')!;
    const undoDelete = nb.undoOp(deleteOp.id);
    expect(content()).toBe(baseline);
    nb.redoOp(undoDelete.id);
    expect(content()).toBe(withDelete);
    nb.undoOp(nb.listOps()[0].id);
    expect(content()).toBe(baseline);

    nb.createConnection('redo-direct', 'direct');
    const connected = content();
    const created = nb.agentCreateEntity('redo-direct', { tag: 'book', text: 'Redo agent book' });
    expect(created.status).toBe('applied');
    const entityId = created.entity!.id;
    const withEntity = content();
    const undoEntity = nb.undoOp(created.opIds[0]);
    expect(nb.getEntity(entityId)).toBeNull();
    nb.redoOp(undoEntity.id);
    expect(content()).toBe(withEntity);
    expect(nb.getEntity(entityId)?.name).toBe('Redo agent book');
    expect(connected).not.toBe(withEntity);
    nb.undoOp(nb.listOps()[0].id);
    expect(nb.getEntity(entityId)).toBeNull();
  });
});

describe('named versions and restore points', () => {
  it('validates names, trims, rejects duplicates and deletes versions', () => {
    expect(() => nb.saveVersion('   ')).toThrow('Version name is required');
    expect(() => nb.saveVersion('x'.repeat(121))).toThrow(/too long/);
    const first = nb.saveVersion('  Draft one  ');
    expect(first).toMatchObject({ name: 'Draft one', kind: 'named' });
    expect(typeof first.id).toBe('string');
    expect(Number.isNaN(Date.parse(first.createdAt))).toBe(false);
    expect(nb.getRevision()).toBe(0);
    expect(() => nb.saveVersion('draft ONE')).toThrow(/already exists/);
    expect(nb.listVersions()).toEqual([first]);
    const second = nb.saveVersion('Draft two');
    expect(nb.listVersions().map((version) => version.id)).toEqual([second.id, first.id]);
    const deleted = nb.deleteVersion(first.id);
    expect(deleted).toEqual(first);
    expect(nb.listVersions().map((version) => version.id)).toEqual([second.id]);
    expect(() => nb.deleteVersion(first.id)).toThrow(/Version not found/);
    nb.deleteVersion(second.id);
    expect(nb.listVersions()).toEqual([]);
    expect(nb.getSyncStateValues()['versions']).toBeUndefined();
  });

  it('stores versions locally across reopen without sync config, trash or op history', () => {
    const scratch = nb.createPage('Version trash');
    nb.deletePage(scratch.id);
    nb.updateEntityFields('book-hobbit', { rating: 3 });
    nb.configureSync({
      serverUrl: 'https://sync.example.test',
      notebookId: 'version-nb',
      passphrase: 'version-passphrase',
      token: 'version-secret-token',
    });
    const version = nb.saveVersion('Local only');
    const stored = JSON.parse(nb.getSyncStateValues()['versions']!) as Array<{ snapshot: Record<string, unknown> }>;
    expect(Object.keys(stored[0].snapshot).sort()).toEqual([
      'blobs',
      'blocks',
      'comments',
      'connections',
      'entities',
      'pages',
      'savedViews',
      'tags',
    ]);
    const storedText = JSON.stringify(stored);
    for (const secret of ['version-passphrase', 'version-secret-token', 'sync.example.test', 'trash.pages']) {
      expect(storedText).not.toContain(secret);
    }
    const syncSnapshot = nb.exportSyncSnapshot('version-nb');
    expect((syncSnapshot as unknown as Record<string, unknown>).versions).toBeUndefined();
    expect(JSON.stringify(syncSnapshot)).not.toContain('Local only');

    nb.close();
    nb = Notebook.open(file);
    expect(nb.listVersions()).toEqual([version]);
    expect(nb.listTrash().some((entry) => entry.pageId === scratch.id)).toBe(true);
    expect(nb.getSyncConfig().configured).toBe(true);
  });

  it('restores all content in one op, saves a restore point first, and undo/redo works', () => {
    const savedComment = nb.addComment('page-today', 'Saved comment', 'Archivist');
    const bookFields = nb.getTag('book')!.fields;
    nb.updateTagSchema('book', [...bookFields, { key: 'edition', label: 'Edition', type: 'text', default: '' }]);
    nb.updateEntityFields('book-hobbit', { edition: 'First' });
    nb.updateTagMeta('task', { icon: 'star', color: 'blue' });
    nb.renameTag('project', 'projection');
    nb.createConnection('saved-connection', 'direct');
    const scratch = nb.createPage('Version trash');
    nb.deletePage(scratch.id);
    const savedPage = nb.createPage('Saved page');
    nb.savePage(savedPage.id, [
      { id: 'saved-page-block', kind: 'paragraph', text: 'Saved page text', tag: null, depth: 0 },
    ]);
    const savedState = content();
    const version = nb.saveVersion('Full snapshot');

    // Later edits touch every content area: fields, comments, pages, blocks,
    // tags, tag appearance, connections and page trash.
    nb.updateEntityFields('book-hobbit', { status: 'Finished', rating: 1, edition: 'Later' });
    nb.addComment('page-today', 'Later comment', 'You');
    const afterPage = nb.createPage('After snapshot');
    nb.savePage(afterPage.id, [
      { id: 'after-block', kind: 'paragraph', text: 'After snapshot text', tag: null, depth: 0 },
    ]);
    nb.savePage(
      'page-today',
      today().filter((block) => block.id !== 'task-pie' && block.id !== 'b-hobbit-note'),
    );
    nb.deleteTag('task');
    nb.renameTag('projection', 'work');
    nb.deleteConnection('saved-connection');
    nb.updateTagMeta('book', { icon: 'flag', color: 'red' });
    nb.deletePage('page-reading');
    const laterState = content();
    expect(laterState).not.toBe(savedState);
    const trashBefore = nb.listTrash();

    const rawDb = new DatabaseSync(file);
    const rowsBefore = rawDb.prepare('SELECT * FROM op_log ORDER BY id').all();
    rawDb.close();
    const revisionBefore = nb.getRevision();

    const result = nb.restoreVersion(version.id);
    expect(result.version).toEqual(version);
    expect(result.restorePoint).toMatchObject({
      name: 'Before restoring Full snapshot',
      kind: 'restore-point',
      restoreOf: { id: version.id, name: version.name },
    });
    expect(result.op).toMatchObject({
      action: 'restore_version',
      targetTable: 'notebook',
      targetId: version.id,
      status: 'applied',
    });
    expect(result.op.summary).toBe('You restored version "Full snapshot"');
    expect((result.op.oldValue as { versionName: string }).versionName).toBe(result.restorePoint.name);
    expect((result.op.newValue as { versionName: string }).versionName).toBe('Full snapshot');
    expect(content()).toBe(savedState);
    expect(nb.getRevision()).toBe(revisionBefore + 1);
    expect(nb.listVersions().map((entry) => entry.id)).toEqual([result.restorePoint.id, version.id]);
    // Local trash is not part of the snapshot replacement.
    expect(nb.listTrash()).toEqual(trashBefore);

    // The history is append-only: every earlier op row is unchanged and one row was added.
    const rawAfter = new DatabaseSync(file);
    const rowsAfter = rawAfter.prepare('SELECT * FROM op_log ORDER BY id').all() as Array<Record<string, unknown>>;
    rawAfter.close();
    expect(rowsAfter).toHaveLength(rowsBefore.length + 1);
    expect(rowsAfter.slice(0, rowsBefore.length)).toEqual(rowsBefore);
    expect(rowsAfter[rowsAfter.length - 1].action).toBe('restore_version');

    const undo = nb.undoOp(result.op.id);
    expect(content()).toBe(laterState);
    expect(undo.summary).toBe(`Undo of #${result.op.id}: You restored version "Full snapshot"`);
    expect(nb.getOp(result.op.id)).toMatchObject({ status: 'reverted', revertedBy: undo.id });

    const redo = nb.redoOp(undo.id);
    expect(content()).toBe(savedState);
    expect(redo.summary).toBe(`Redo of #${undo.id}: You restored version "Full snapshot"`);
    expect(redo.redoOf).toBe(undo.id);
    expect(redo.action).toBe('restore_version');

    const undoRedo = nb.undoOp(redo.id);
    expect(content()).toBe(laterState);
    const redoAgain = nb.redoOp(undoRedo.id);
    expect(content()).toBe(savedState);
    expect(redoAgain.redoOf).toBe(undoRedo.id);
    expect(nb.listComments('page-today').some((entry) => entry.id === savedComment.id)).toBe(true);
  });

  it('names restore points uniquely and lets them be deleted while the named version stays', () => {
    const version = nb.saveVersion('Same');
    const first = nb.restoreVersion(version.id);
    const second = nb.restoreVersion(version.id);
    expect(first.restorePoint.name).toBe('Before restoring Same');
    expect(second.restorePoint.name).toBe('Before restoring Same (2)');
    expect(second.restorePoint.restoreOf).toEqual({ id: version.id, name: 'Same' });
    nb.deleteVersion(first.restorePoint.id);
    expect(nb.listVersions().map((entry) => entry.id)).not.toContain(first.restorePoint.id);
    expect(nb.listVersions().some((entry) => entry.id === version.id)).toBe(true);
  });

  it('exports restored content in sync snapshots and round-trips redo links and restore ops', () => {
    const version = nb.saveVersion('Sync restore');
    nb.updateEntityFields('book-hobbit', { status: 'Finished' });
    const result = nb.restoreVersion(version.id);
    const snapshot = nb.exportSyncSnapshot('sync-version');
    expect(snapshot.entities.find((entity) => entity.id === 'book-hobbit')?.fields.status).toBe('Up next');
    const restoredOp = snapshot.opLog.find((op) => op.id === result.op.id)!;
    expect(restoredOp.action).toBe('restore_version');
    expect(restoredOp.redoOf).toBeNull();
    expect(restoredOp.revertOf).toBeNull();

    const copy = Notebook.open(path.join(dir, 'version-copy.sqlite'));
    try {
      copy.importSyncSnapshot(snapshot, 'sync-version');
      expect(contentOf(copy.exportSyncSnapshot('sync-version'))).toBe(contentOf(snapshot));
      expect(copy.listVersions()).toEqual([]);
      const undoRow = copy.undoOp(result.op.id);
      expect(copy.getEntity('book-hobbit')?.fields.status).toBe('Finished');
      const redoRow = copy.redoOp(undoRow.id);
      expect(redoRow.redoOf).toBe(undoRow.id);
      expect(copy.getEntity('book-hobbit')?.fields.status).toBe('Up next');
      expect(copy.exportSyncSnapshot('sync-version').opLog.find((op) => op.id === redoRow.id)?.redoOf).toBe(undoRow.id);
    } finally {
      copy.close();
    }
  });
});

describe('undo edge cases for block trees', () => {
  it('restores a deep deleted subtree, its entity fields and nesting from one op', () => {
    const page = nb.createPage('Edge tree');
    const initial = nb.getPage(page.id).blocks[0];
    nb.savePage(page.id, [
      { id: initial.id, kind: 'paragraph', text: '', tag: null, depth: 0 },
      { id: 'edge-sibling', kind: 'paragraph', text: 'Edge sibling', tag: null, depth: 0 },
      { id: 'edge-root', kind: 'paragraph', text: 'Edge root', tag: null, depth: 0 },
      { id: 'edge-child', kind: 'bullet', text: 'Edge child book', tag: 'book', depth: 1 },
      { id: 'edge-grandchild', kind: 'paragraph', text: 'Edge grandchild', tag: null, depth: 2 },
    ]);
    nb.updateEntityFields('edge-child', { author: 'Edge Author', status: 'Finished', rating: 2 });
    const beforeBlocks = nb.getPage(page.id).blocks;
    const beforeEntity = nb.getEntity('edge-child');
    nb.savePage(
      page.id,
      beforeBlocks
        .filter((block) => !['edge-root', 'edge-child', 'edge-grandchild'].includes(block.id))
        .map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth })),
    );
    expect(nb.getPage(page.id).blocks.some((block) => block.id === 'edge-root')).toBe(false);
    expect(nb.getPage(page.id).blocks.some((block) => block.id === 'edge-child')).toBe(false);
    expect(nb.getPage(page.id).blocks.some((block) => block.id === 'edge-grandchild')).toBe(false);
    expect(nb.getPage(page.id).blocks.some((block) => block.id === 'edge-sibling')).toBe(true);
    const deleteOps = nb.listOps().filter((op) => op.action === 'delete_block');
    expect(deleteOps).toHaveLength(1);
    expect(deleteOps[0].targetId).toBe('edge-root');
    expect((deleteOps[0].oldValue as { blocks?: Array<{ id: string }> }).blocks?.map((block) => block.id)).toEqual([
      'edge-child',
      'edge-grandchild',
    ]);
    expect(deleteOps[0].summary).toBe('You deleted block "Edge root" and 2 descendant blocks');

    const undo = nb.undoOp(deleteOps[0].id);
    expect(nb.getPage(page.id).blocks).toEqual(beforeBlocks);
    expect(nb.getEntity('edge-child')).toEqual(beforeEntity);
    const redo = nb.redoOp(undo.id);
    expect(nb.getPage(page.id).blocks.some((block) => block.id === 'edge-root')).toBe(false);
    expect(redo.targetId).toBe('edge-root');
  });

  it('refuses to undo a block creation that later gained a child, then succeeds after the child creation is undone', () => {
    const page = nb.createPage('Guard page');
    const initial = nb.getPage(page.id).blocks[0];
    nb.savePage(page.id, [
      { id: initial.id, kind: 'paragraph', text: '', tag: null, depth: 0 },
      { id: 'guard-parent', kind: 'paragraph', text: 'Guard parent', tag: null, depth: 0 },
    ]);
    const parentCreate = nb.listOps().find((op) => op.action === 'create_block' && op.targetId === 'guard-parent')!;
    nb.savePage(page.id, [
      { id: initial.id, kind: 'paragraph', text: '', tag: null, depth: 0 },
      { id: 'guard-parent', kind: 'paragraph', text: 'Guard parent', tag: null, depth: 0 },
      { id: 'guard-child', kind: 'paragraph', text: 'Guard child', tag: null, depth: 1 },
    ]);
    const childCreate = nb.listOps().find((op) => op.action === 'create_block' && op.targetId === 'guard-child')!;
    const revision = nb.getRevision();
    const before = content();
    expect(() => nb.undoOp(parentCreate.id)).toThrow(/child blocks/i);
    expect(nb.getRevision()).toBe(revision);
    expect(content()).toBe(before);
    expect(nb.getPage(page.id).blocks.some((block) => block.id === 'guard-parent')).toBe(true);
    expect(nb.getPage(page.id).blocks.some((block) => block.id === 'guard-child')).toBe(true);

    nb.undoOp(childCreate.id);
    expect(nb.getPage(page.id).blocks.some((block) => block.id === 'guard-child')).toBe(false);
    nb.undoOp(parentCreate.id);
    expect(nb.getPage(page.id).blocks.some((block) => block.id === 'guard-parent')).toBe(false);
  });

  it('refuses to undo an entity creation that later gained a child, then succeeds after the child is removed', () => {
    nb.createConnection('guard-direct', 'direct');
    const created = nb.agentCreateEntity('guard-direct', { tag: 'book', text: 'Agent guard book' });
    expect(created.status).toBe('applied');
    const entityId = created.entity!.id;
    const blocks = today();
    const index = blocks.findIndex((block) => block.id === entityId);
    blocks.splice(index + 1, 0, {
      id: 'guard-entity-child',
      kind: 'paragraph',
      text: 'Child of agent entity',
      tag: null,
      depth: 1,
    });
    nb.savePage('page-today', blocks);
    expect(() => nb.undoOp(created.opIds[0])).toThrow(/child blocks/i);
    expect(nb.getEntity(entityId)).not.toBeNull();
    const childCreate = nb.listOps().find((op) => op.action === 'create_block' && op.targetId === 'guard-entity-child')!;
    nb.undoOp(childCreate.id);
    nb.undoOp(created.opIds[0]);
    expect(nb.getEntity(entityId)).toBeNull();
  });

  it('refuses to undo a page creation once blocks were added later, then allows it after they are undone', () => {
    const page = nb.createPage('Guarded page');
    const initial = nb.getPage(page.id).blocks[0];
    nb.savePage(page.id, [
      { id: initial.id, kind: 'paragraph', text: 'Initial', tag: null, depth: 0 },
      { id: 'guard-added-later', kind: 'paragraph', text: 'Later', tag: null, depth: 0 },
    ]);
    const createPageOp = nb.listOps().find((op) => op.action === 'create_page' && op.targetId === page.id)!;
    const revision = nb.getRevision();
    expect(() => nb.undoOp(createPageOp.id)).toThrow(/blocks added later/i);
    expect(nb.getRevision()).toBe(revision);
    expect(nb.listPages().some((candidate) => candidate.id === page.id)).toBe(true);
    const laterCreate = nb.listOps().find((op) => op.action === 'create_block' && op.targetId === 'guard-added-later')!;
    nb.undoOp(laterCreate.id);
    nb.undoOp(createPageOp.id);
    expect(nb.listPages().some((candidate) => candidate.id === page.id)).toBe(false);
  });

  it('rejects redo after the restored subtree gained a newer child edit', () => {
    const page = nb.createPage('Redo guard tree');
    nb.savePage(page.id, [
      { id: 'rg-parent', kind: 'paragraph', text: 'Redo guard parent', tag: null, depth: 0 },
      { id: 'rg-child', kind: 'paragraph', text: 'Redo guard child', tag: null, depth: 1 },
    ]);
    nb.savePage(page.id, [{ id: 'rg-parent', kind: 'paragraph', text: 'Redo guard parent', tag: null, depth: 0 }]);
    const deleteOp = nb.listOps().find((op) => op.action === 'delete_block' && op.targetId === 'rg-child')!;
    const undo = nb.undoOp(deleteOp.id);
    expect(nb.getPage(page.id).blocks.some((block) => block.id === 'rg-child')).toBe(true);
    nb.savePage(page.id, [
      { id: 'rg-parent', kind: 'paragraph', text: 'Redo guard parent', tag: null, depth: 0 },
      { id: 'rg-child', kind: 'paragraph', text: 'Redo guard child', tag: null, depth: 1 },
      { id: 'rg-new-child', kind: 'paragraph', text: 'Newer child', tag: null, depth: 2 },
    ]);
    const revision = nb.getRevision();
    expect(() => nb.redoOp(undo.id)).toThrow(/stale/i);
    expect(nb.getRevision()).toBe(revision);
    expect(nb.getPage(page.id).blocks.some((block) => block.id === 'rg-new-child')).toBe(true);
  });
});

describe('redoOf sync merge', () => {
  it('remaps redoOf together with the undo row when remote-only ops collide with local ids', () => {
    const base = nb.exportSyncSnapshot('redo-merge');
    const local = JSON.parse(JSON.stringify(base)) as SyncSnapshotData;
    const remote = JSON.parse(JSON.stringify(base)) as SyncSnapshotData;
    const nextId = Math.max(0, ...base.opLog.map((op) => op.id)) + 1;
    const template = base.opLog[0] ?? {
      ts: new Date().toISOString(),
      actorKind: 'human',
      actorName: 'you',
      targetTable: 'blocks',
      field: null,
      oldValue: null,
      newValue: null,
      status: 'applied',
      batchId: null,
      revertOf: null,
      revertedBy: null,
    };
    local.blocks.push({ id: 'local-redo-block', parentId: 'page-today', position: 90, kind: 'paragraph', text: 'Local', tag: null });
    local.opLog.push({
      ...template,
      id: nextId,
      action: 'create_block',
      targetId: 'local-redo-block',
      oldValue: null,
      newValue: null,
      revertOf: null,
      revertedBy: null,
      redoOf: null,
    });
    remote.blocks.push({ id: 'remote-redo-block', parentId: 'page-today', position: 91, kind: 'paragraph', text: 'Remote', tag: null });
    remote.opLog.push(
      // original (reverted by the undo), undo (reverted by the redo), redo
      { ...template, id: nextId, action: 'update_field', targetId: 'book-hobbit', field: 'status', oldValue: 'Up next', newValue: 'Finished', status: 'reverted', revertOf: null, revertedBy: nextId + 1, redoOf: null },
      { ...template, id: nextId + 1, action: 'update_field', targetId: 'book-hobbit', field: 'status', oldValue: 'Finished', newValue: 'Up next', status: 'reverted', revertOf: nextId, revertedBy: nextId + 2, redoOf: null },
      { ...template, id: nextId + 2, action: 'update_field', targetId: 'book-hobbit', field: 'status', oldValue: 'Up next', newValue: 'Finished', status: 'applied', revertOf: null, revertedBy: null, redoOf: nextId + 1 },
    );
    const result = mergeSnapshots(base, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const remoteOps = result.snapshot.opLog.filter((op) => typeof op.redoOf === 'number');
    expect(remoteOps).toHaveLength(1);
    const redo = remoteOps[0];
    const undo = result.snapshot.opLog.find((op) => op.id === redo.redoOf)!;
    expect(undo).toBeTruthy();
    expect(redo.id).toBeGreaterThan(undo.id);
    expect(undo.revertOf).not.toBeNull();
    expect(undo.revertedBy).toBe(redo.id);
    expect(undo.revertedBy).toBe(redo.id);
    const original = result.snapshot.opLog.find((op) => op.id === undo.revertOf)!;
    expect(original.status).toBe('reverted');
    expect(original.revertedBy).toBe(undo.id);
  });
});
