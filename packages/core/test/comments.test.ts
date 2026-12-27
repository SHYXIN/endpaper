import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Notebook,
  decryptSnapshot,
  deriveSyncKey,
  encryptSnapshot,
  snapshotHash,
  type Comment,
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

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-comments-'));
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

describe('page comments', () => {
  it('adds a trimmed comment, logs one add_comment op, and exposes it through state and exports', () => {
    expect(nb.listComments()).toEqual([]);
    const comment = nb.addComment('page-today', '  Distinct comment body 42  ');
    expect(comment).toMatchObject({
      pageId: 'page-today',
      author: 'You',
      body: 'Distinct comment body 42',
    });
    expect(comment.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(new Date(comment.createdAt).toISOString()).toBe(comment.createdAt);

    expect(nb.listComments()).toEqual([comment]);
    expect(nb.listComments('page-today')).toEqual([comment]);
    expect(nb.listComments('page-reading')).toEqual([]);
    expect(nb.getState().comments).toEqual([comment]);

    const op = nb.listOps().find((record) => record.action === 'add_comment');
    expect(Boolean(op), 'add_comment op missing').toBe(true);
    expect(op).toMatchObject({
      action: 'add_comment',
      targetTable: 'comments',
      targetId: 'page-today',
      field: null,
      oldValue: null,
      newValue: comment,
      status: 'applied',
      actorKind: 'human',
    });
    expect(op?.summary).toBe('You commented on page "Thursday, October 22": "Distinct comment body 42"');
    expect(nb.getRevision()).toBe(op!.id);

    const json = JSON.parse(nb.exportJSON()) as { comments: Comment[] };
    expect(json.comments).toEqual([comment]);
    expect(nb.exportMarkdown()).not.toContain('Distinct comment body 42');
  });

  it('scopes comments to pages, keeps explicit authors, and rejects invalid writes without an op', () => {
    const before = nb.getRevision();
    expect(() => nb.addComment('no-such-page', 'Hello')).toThrow(/Page not found/);
    expect(() => nb.addComment('b-intro', 'Hello')).toThrow(/Page not found/);
    expect(() => nb.addComment('page-today', '   ')).toThrow(/Comment body is required/);
    expect(() => nb.addComment('page-today', 'x'.repeat(2001))).toThrow(/too long/);
    expect(() => nb.addComment('page-today', 'Hello', 'a'.repeat(81))).toThrow(/author is too long/);
    expect(nb.getRevision()).toBe(before);
    expect(nb.listComments()).toEqual([]);

    const explicit = nb.addComment('page-today', '  trimmed  ', 'Ada Lovelace');
    expect(explicit.author).toBe('Ada Lovelace');
    expect(explicit.body).toBe('trimmed');
    const fallbackAuthor = nb.addComment('page-today', 'fallback author', '   ');
    expect(fallbackAuthor.author).toBe('You');
    const other = nb.addComment('page-reading', 'x'.repeat(2000));
    expect(other.body).toHaveLength(2000);
    expect(new Set(nb.listComments('page-today').map((comment) => comment.body))).toEqual(
      new Set(['trimmed', 'fallback author']),
    );
    expect(nb.listComments('page-reading')).toEqual([other]);
    expect(nb.listComments().map((comment) => comment.id).sort()).toEqual(
      [explicit.id, fallbackAuthor.id, other.id].sort(),
    );
  });

  it('undoes a comment by removing only that comment and leaves other comments and pages intact', () => {
    const first = nb.addComment('page-today', 'First comment');
    const second = nb.addComment('page-today', 'Second comment');
    const otherPage = nb.addComment('page-reading', 'Other page comment');
    const op = nb
      .listOps()
      .find((record) => record.action === 'add_comment' && (record.newValue as Comment).id === first.id)!;
    const undo = nb.undoOp(op.id);
    expect(undo.action).toBe('add_comment');
    expect(undo.revertOf).toBe(op.id);
    expect(undo.summary.startsWith(`Undo of #${op.id}:`)).toBe(true);
    expect(nb.listComments('page-today').map((comment) => comment.body)).toEqual(['Second comment']);
    expect(nb.listComments('page-reading')).toEqual([otherPage]);
    expect(nb.getOp(op.id)?.status).toBe('reverted');
    expect(nb.getOp(op.id)?.revertedBy).toBe(undo.id);
    expect(nb.getState().comments.map((comment) => comment.id).sort()).toEqual([second.id, otherPage.id].sort());
    expect(nb.getState().ops.some((row) => row.id === undo.id && row.action === 'add_comment')).toBe(true);
    expect(() => nb.undoOp(undo.id)).toThrow(/cannot itself be undone/);

    const secondOp = nb
      .listOps()
      .find(
        (record) =>
          record.revertOf === null &&
          record.action === 'add_comment' &&
          (record.newValue as Comment).id === second.id,
      )!;
    nb.undoOp(secondOp.id);
    expect(nb.listComments('page-today')).toEqual([]);
    expect(nb.listComments('page-reading')).toEqual([otherPage]);
  });

  it('round-trips comments through encrypted sync snapshots and defaults older snapshots to []', () => {
    const today = nb.addComment('page-today', 'Snapshot secret comment text');
    const reading = nb.addComment('page-reading', 'Second snapshot comment', 'Reviewer');
    const snapshot = nb.exportSyncSnapshot('comment-nb');
    expect(snapshot.comments.map((comment) => comment.id)).toEqual([today.id, reading.id].sort());

    const key = deriveSyncKey('comment sync passphrase', 'comment-nb');
    const envelope = encryptSnapshot(snapshot, key, 'comment-nb');
    expect(JSON.stringify(envelope)).not.toContain('Snapshot secret comment text');
    expect(JSON.stringify(envelope)).not.toContain('Reviewer');
    const decrypted = decryptSnapshot(envelope, key, 'comment-nb');
    expect(decrypted.comments.map((comment) => comment.id)).toEqual(snapshot.comments.map((comment) => comment.id));

    const copy = open('copy', path.join(dir, 'copy.sqlite'));
    copy.importSyncSnapshot(decrypted, 'comment-nb');
    expect(copy.listComments()).toEqual(nb.listComments());
    expect(copy.getState().comments.map((comment) => comment.id).sort()).toEqual([today.id, reading.id].sort());
    expect(snapshotHash(copy.exportSyncSnapshot('comment-nb'))).toBe(snapshotHash(snapshot));

    const older = JSON.parse(JSON.stringify(snapshot)) as Partial<SyncSnapshotData>;
    delete older.comments;
    const legacy = open('legacy', path.join(dir, 'legacy.sqlite'));
    legacy.importSyncSnapshot(older, 'comment-nb');
    expect(legacy.listComments()).toEqual([]);
    expect(legacy.exportSyncSnapshot('comment-nb').comments).toEqual([]);
  });

  it('keeps comments when a page is deleted and shows them again after undo or trash restore', () => {
    const temp = nb.createPage('Commented page');
    const comment = nb.addComment(temp.id, 'Still here after delete');
    nb.deletePage(temp.id);
    expect(nb.getState().comments).toContainEqual(comment);
    expect(nb.listComments(temp.id)).toEqual([comment]);
    const deleteOp = nb.listOps().find((op) => op.action === 'delete_page' && op.targetId === temp.id)!;
    nb.undoOp(deleteOp.id);
    expect(nb.listComments(temp.id)).toEqual([comment]);
    nb.deletePage(temp.id);
    nb.restoreTrashPage(temp.id);
    expect(nb.listComments(temp.id)).toEqual([comment]);
  });
});
