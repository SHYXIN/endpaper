import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Notebook, snapshotHash } from '@endpaper/core';
import { createSyncServer, type SyncServerHandle } from '../src/server.js';

const NOTEBOOK_ID = 'sync-test-notebook';
const PASSPHRASE = 'correct horse battery staple';
const TOKEN = 'sync-secret';

let dir: string;
let dataFile: string;
let handle: SyncServerHandle;
const notebooks: Notebook[] = [];

function device(name: string): Notebook {
  const nb = Notebook.open(path.join(dir, `${name}.sqlite`));
  notebooks.push(nb);
  return nb;
}

function configure(nb: Notebook, passphrase = PASSPHRASE, token = TOKEN) {
  return nb.configureSync({ serverUrl: handle.url, notebookId: NOTEBOOK_ID, passphrase, token });
}

function hashOf(nb: Notebook) {
  return snapshotHash(nb.exportSyncSnapshot(NOTEBOOK_ID));
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-sync-client-'));
  dataFile = path.join(dir, 'sync.sqlite');
  handle = await createSyncServer({ dataFile, token: TOKEN, port: 0 });
});

afterEach(async () => {
  for (const nb of notebooks.splice(0)) {
    try {
      nb.close();
    } catch {}
  }
  await handle.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('core sync client with real server', () => {
  it('pushes encrypted snapshots, pulls them on a second device, and keeps plaintext off the server', async () => {
    const a = device('device-a');
    expect(a.getSyncConfig().configured).toBe(false);
    const config = configure(a);
    expect(config).toMatchObject({ configured: true, serverUrl: handle.url, notebookId: NOTEBOOK_ID, baseRemoteRevision: 0, hasToken: true });

    const first = await a.syncNow();
    expect(first).toMatchObject({ action: 'pushed', remoteRevision: 1, localRevision: 0 });
    const latest = await (await fetch(`${handle.url}/v1/notebooks/${NOTEBOOK_ID}/latest`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    const serialized = JSON.stringify(latest);
    expect(serialized).not.toContain('Rain all morning');
    expect(serialized).not.toContain('The Hobbit');
    expect(serialized).not.toContain('J. R. R. Tolkien');
    expect(latest.envelope).toMatchObject({ v: 1, alg: 'aes-256-gcm' });
    expect(() => JSON.parse(Buffer.from(latest.envelope.data, 'base64').toString('utf8'))).toThrow();
    const raw = new DatabaseSync(dataFile);
    const stored = raw.prepare('SELECT envelope_json FROM snapshots').all().map((row) => row.envelope_json).join('\n');
    raw.close();
    expect(stored).not.toContain('Rain all morning');
    expect(stored).not.toContain('The Hobbit');

    const b = device('device-b');
    configure(b);
    const conflict = await b.syncNow();
    expect(conflict.action).toBe('conflict');
    expect(b.getEntity('book-hobbit')?.fields.status).toBe('Up next');
    const pulled = await b.syncNow({ force: 'pull' });
    expect(pulled.action).toBe('pulled');
    expect(hashOf(a)).toBe(hashOf(b));
    expect(b.getEntity('book-hobbit')?.fields).toMatchObject({ author: 'J. R. R. Tolkien', rating: 4 });
    expect(b.listPages().map((p) => p.title)).toEqual(['Thursday, October 22', 'Reading list']);

    const wrong = device('device-wrong');
    configure(wrong, 'wrong passphrase here');
    await expect(wrong.syncNow({ force: 'pull' })).rejects.toThrow(/Could not decrypt/);
  });

  it('propagates edits and approval status changes between devices', async () => {
    const a = device('device-a');
    configure(a);
    await a.syncNow();
    const b = device('device-b');
    configure(b);
    await b.syncNow({ force: 'pull' });

    b.updateEntityFields('book-hobbit', { status: 'Finished' });
    const bPush = await b.syncNow();
    expect(bPush).toMatchObject({ action: 'pushed', remoteRevision: 2 });
    const aPull = await a.syncNow();
    expect(aPull).toMatchObject({ action: 'pulled', remoteRevision: 2 });
    expect(a.getEntity('book-hobbit')?.fields.status).toBe('Finished');
    expect(hashOf(a)).toBe(hashOf(b));

    a.createConnection('claude', 'approval');
    const queued = a.agentUpdateFields('claude', 'book-hobbit', { rating: 1 });
    expect(queued.status).toBe('pending');
    const pushPending = await a.syncNow();
    expect(pushPending).toMatchObject({ action: 'pushed', remoteRevision: 3 });
    await b.syncNow();
    expect(b.getEntity('book-hobbit')?.fields.rating).toBe(4);
    expect(b.listOps(5).some((op) => op.status === 'pending')).toBe(true);

    // Approval changes only the op status (no new op id). The snapshot hash must detect it.
    a.approveOp(queued.opIds[0]);
    const pushApproved = await a.syncNow();
    expect(pushApproved).toMatchObject({ action: 'pushed', remoteRevision: 4 });
    const pullApproved = await b.syncNow();
    expect(pullApproved).toMatchObject({ action: 'pulled', remoteRevision: 4 });
    expect(b.getEntity('book-hobbit')?.fields.rating).toBe(1);
    expect(b.listOps(5).find((op) => op.id === queued.opIds[0])?.status).toBe('applied');
    expect(hashOf(a)).toBe(hashOf(b));
  });

  it('merges concurrent page deletion with an unrelated edit and keeps both', async () => {
    const a = device('device-a');
    configure(a);
    await a.syncNow();
    const b = device('device-b');
    configure(b);
    await b.syncNow({ force: 'pull' });

    const temp = a.createPage('Concurrent trash page');
    a.savePage(temp.id, [
      { id: 'concurrent-trash-block', kind: 'paragraph', text: 'Concurrent trash text', tag: null, depth: 0 },
    ]);
    expect(await a.syncNow()).toMatchObject({ action: 'pushed', remoteRevision: 2 });
    expect(await b.syncNow()).toMatchObject({ action: 'pulled', remoteRevision: 2 });
    b.updateEntityFields('book-hobbit', { status: 'Finished' });
    expect(await b.syncNow()).toMatchObject({ action: 'pushed', remoteRevision: 3 });
    a.deletePage(temp.id);
    const merged = await a.syncNow();
    expect(merged).toMatchObject({ action: 'pushed', remoteRevision: 4, merged: true });
    expect(a.listPages().some((page) => page.id === temp.id)).toBe(false);
    expect(a.listTrash().map((entry) => entry.pageId)).toContain(temp.id);
    expect(a.getEntity('book-hobbit')?.fields.status).toBe('Finished');
    expect(await b.syncNow()).toMatchObject({ action: 'pulled', remoteRevision: 4 });
    expect(b.listPages().some((page) => page.id === temp.id)).toBe(false);
    expect(b.listTrash().map((entry) => entry.pageId)).toContain(temp.id);
    expect(b.getEntity('book-hobbit')?.fields.status).toBe('Finished');
    expect(hashOf(a)).toBe(hashOf(b));

    // Change only a stored trash title and confirm the snapshot hash covers it.
    const raw = new DatabaseSync(path.join(dir, 'device-a.sqlite'));
    try {
      raw.prepare('UPDATE trash_pages SET title = ? WHERE page_id = ?').run('Trash-only hash change', temp.id);
    } finally {
      raw.close();
    }
    expect(hashOf(a)).not.toBe(hashOf(b));
    expect(await a.syncNow()).toMatchObject({ action: 'pushed', remoteRevision: 5 });
    expect(await b.syncNow()).toMatchObject({ action: 'pulled', remoteRevision: 5 });
    expect(b.listTrash().find((entry) => entry.pageId === temp.id)?.title).toBe('Trash-only hash change');
  });

  it('unions trash from two devices deleting distinct pages concurrently', async () => {
    const a = device('device-a');
    configure(a);
    await a.syncNow();
    const b = device('device-b');
    configure(b);
    await b.syncNow({ force: 'pull' });

    const pageA = a.createPage('Concurrent delete A');
    const pageB = a.createPage('Concurrent delete B');
    a.savePage(pageA.id, [{ id: 'concurrent-delete-a', kind: 'paragraph', text: 'Delete A text', tag: null, depth: 0 }]);
    a.savePage(pageB.id, [{ id: 'concurrent-delete-b', kind: 'paragraph', text: 'Delete B text', tag: null, depth: 0 }]);
    expect(await a.syncNow()).toMatchObject({ action: 'pushed', remoteRevision: 2 });
    expect(await b.syncNow()).toMatchObject({ action: 'pulled', remoteRevision: 2 });
    a.deletePage(pageA.id);
    b.deletePage(pageB.id);
    expect(await a.syncNow()).toMatchObject({ action: 'pushed', remoteRevision: 3 });
    const merged = await b.syncNow();
    expect(merged).toMatchObject({ action: 'pushed', remoteRevision: 4, merged: true });
    expect(b.listTrash().map((entry) => entry.pageId).sort()).toEqual([pageA.id, pageB.id].sort());
    expect(b.listPages().some((page) => page.id === pageA.id || page.id === pageB.id)).toBe(false);
    expect(await a.syncNow()).toMatchObject({ action: 'pulled', remoteRevision: 4 });
    expect(a.listTrash().map((entry) => entry.pageId).sort()).toEqual([pageA.id, pageB.id].sort());
    expect(a.listTrash()).toEqual(b.listTrash());
    expect(hashOf(a)).toBe(hashOf(b));
  });

  it('converges when one device purges trash while another restores it', async () => {
    const a = device('device-a');
    configure(a);
    await a.syncNow();
    const b = device('device-b');
    configure(b);
    await b.syncNow({ force: 'pull' });

    const temp = a.createPage('Purge restore race');
    a.savePage(temp.id, [{ id: 'purge-restore-race', kind: 'paragraph', text: 'Purge restore text', tag: null, depth: 0 }]);
    expect(await a.syncNow()).toMatchObject({ action: 'pushed', remoteRevision: 2 });
    expect(await b.syncNow()).toMatchObject({ action: 'pulled', remoteRevision: 2 });
    b.deletePage(temp.id);
    expect(await b.syncNow()).toMatchObject({ action: 'pushed', remoteRevision: 3 });
    expect(await a.syncNow()).toMatchObject({ action: 'pulled', remoteRevision: 3 });

    a.purgeTrashPage(temp.id);
    b.restoreTrashPage(temp.id);
    expect(a.listTrash()).toEqual([]);
    expect(b.listTrash()).toEqual([]);
    expect(b.listPages().some((page) => page.id === temp.id)).toBe(true);
    expect(await a.syncNow()).toMatchObject({ action: 'pushed', remoteRevision: 4 });
    const merged = await b.syncNow();
    expect(merged).toMatchObject({ action: 'pushed', remoteRevision: 5, merged: true });
    expect(b.listPages().some((page) => page.id === temp.id)).toBe(true);
    expect(b.listTrash()).toEqual([]);
    expect(await a.syncNow()).toMatchObject({ action: 'pulled', remoteRevision: 5 });
    expect(a.listPages().some((page) => page.id === temp.id)).toBe(true);
    expect(a.getPage(temp.id).blocks.some((block) => block.id === 'purge-restore-race')).toBe(true);
    expect(a.listTrash()).toEqual([]);
    expect(hashOf(a)).toBe(hashOf(b));
  });

  it('auto-merges concurrent edits to different fields, reports same-field conflicts, and supports forced pull and push', async () => {
    const a = device('device-a');
    configure(a);
    await a.syncNow();
    const b = device('device-b');
    configure(b);
    await b.syncNow({ force: 'pull' });

    a.updateEntityFields('book-hobbit', { rating: 3 });
    expect((await a.syncNow()).remoteRevision).toBe(2);
    b.updateEntityFields('book-hobbit', { author: 'Someone Else' });
    const mergedPush = await b.syncNow();
    expect(mergedPush).toMatchObject({ action: 'pushed', remoteRevision: 3, merged: true });
    expect(b.getEntity('book-hobbit')?.fields).toMatchObject({ author: 'Someone Else', rating: 3 });
    expect(await a.syncNow()).toMatchObject({ action: 'pulled', remoteRevision: 3 });
    expect(a.getEntity('book-hobbit')?.fields).toMatchObject({ author: 'Someone Else', rating: 3 });
    expect(hashOf(a)).toBe(hashOf(b));
    // Concurrent new ops collided on local integer ids and were renumbered by the merge.
    const mergedOps = a.listOps(10);
    expect(mergedOps.map((op) => op.id).sort((x, y) => x - y)).toEqual([1, 2]);
    expect(new Set(mergedOps.map((op) => op.actorName)).size).toBe(1);

    // Same field edited differently on both sides is a real conflict.
    a.updateEntityFields('book-hobbit', { status: 'Reading' });
    await a.syncNow();
    b.updateEntityFields('book-hobbit', { status: 'Finished' });
    const conflict = await b.syncNow();
    expect(conflict.action).toBe('conflict');
    expect(conflict.message).toContain('status');
    expect(b.getEntity('book-hobbit')?.fields.status).toBe('Finished');
    const pulled = await b.syncNow({ force: 'pull' });
    expect(pulled.action).toBe('pulled');
    expect(b.getEntity('book-hobbit')?.fields.status).toBe('Reading');
    expect(b.getSyncConfig().baseRemoteRevision).toBe(4);

    b.updateEntityFields('book-hobbit', { author: 'Force push author' });
    a.updateEntityFields('book-hobbit', { rating: 5 });
    await a.syncNow();
    const forcedPush = await b.syncNow({ force: 'push' });
    expect(forcedPush).toMatchObject({ action: 'pushed', remoteRevision: 6 });
    await a.syncNow();
    expect(a.getEntity('book-hobbit')?.fields).toMatchObject({ author: 'Force push author', rating: 3 });
    expect(hashOf(a)).toBe(hashOf(b));
  });

  it('reports token errors and validates configuration inputs', async () => {
    const a = device('device-a');
    expect(() => a.configureSync({ serverUrl: handle.url, notebookId: NOTEBOOK_ID, passphrase: 'short' })).toThrow(/at least 8/);
    expect(() => a.configureSync({ serverUrl: 'ftp://example.com', notebookId: NOTEBOOK_ID, passphrase: PASSPHRASE })).toThrow(/http/);
    expect(() => a.configureSync({ serverUrl: handle.url, notebookId: 'bad id', passphrase: PASSPHRASE })).toThrow(/Notebook id/);
    configure(a, PASSPHRASE, 'wrong-token');
    expect(a.getSyncConfig().autoSync).toBe(true);
    expect(a.setSyncAutoSync(false).autoSync).toBe(false);
    expect(a.getSyncConfig().autoSync).toBe(false);
    expect(a.setSyncAutoSync(true).autoSync).toBe(true);
    await expect(a.syncNow()).rejects.toThrow(/401/);
    a.disableSync();
    expect(a.getSyncConfig().configured).toBe(false);
    await expect(a.syncNow()).rejects.toThrow(/not configured/);
  });

  it('syncs page parentId and full page trash across devices and returns a restored page', async () => {
    const a = device('device-a');
    configure(a);
    await a.syncNow();
    const b = device('device-b');
    configure(b);
    await b.syncNow({ force: 'pull' });
    a.setPageParent('page-reading', 'page-today');
    const temp = a.createPage('Trash sync page');
    a.savePage(temp.id, [{ id: 'trash-sync-block', kind: 'paragraph', text: 'Trash sync text', tag: null, depth: 0 }]);
    a.deletePage(temp.id);
    expect(a.listTrash().map((entry) => entry.pageId)).toContain(temp.id);
    const pushed = await a.syncNow();
    expect(pushed).toMatchObject({ action: 'pushed', remoteRevision: 2 });
    const latest = await (
      await fetch(`${handle.url}/v1/notebooks/${NOTEBOOK_ID}/latest`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
    ).text();
    expect(latest).not.toContain('Trash sync page');
    expect(latest).not.toContain('Trash sync text');
    const pulled = await b.syncNow();
    expect(pulled).toMatchObject({ action: 'pulled', remoteRevision: 2 });
    expect(b.listPages().find((page) => page.id === 'page-reading')?.parentId).toBe('page-today');
    expect(b.listPages().some((page) => page.id === temp.id)).toBe(false);
    expect(b.listTrash()).toEqual(a.listTrash());
    expect(b.getState().trash).toEqual(a.listTrash());
    expect(b.exportSyncSnapshot(NOTEBOOK_ID).trash?.[0].snapshot.blocks[0].text).toBe('Trash sync text');
    expect(hashOf(a)).toBe(hashOf(b));
    b.restoreTrashPage(temp.id);
    expect(b.listTrash()).toEqual([]);
    expect(b.getPage(temp.id).blocks.some((block) => block.id === 'trash-sync-block')).toBe(true);
    const restoredPush = await b.syncNow();
    expect(restoredPush).toMatchObject({ action: 'pushed', remoteRevision: 3 });
    const restoredPull = await a.syncNow();
    expect(restoredPull).toMatchObject({ action: 'pulled', remoteRevision: 3 });
    expect(a.listPages().some((page) => page.id === temp.id)).toBe(true);
    expect(a.listTrash()).toEqual([]);
    expect(a.getPage(temp.id).blocks.some((block) => block.id === 'trash-sync-block')).toBe(true);
    expect(hashOf(a)).toBe(hashOf(b));
    expect(a.listOps(10).find((op) => op.action === 'restore_trash_page')?.targetId).toBe(temp.id);
  });

  it('syncs comments between devices inside the encrypted snapshot and keeps comment plaintext out of server storage', async () => {
    const a = device('device-a');
    configure(a);
    await a.syncNow();
    const b = device('device-b');
    configure(b);
    await b.syncNow({ force: 'pull' });

    const secret = 'DISTINCTIVE-LIVE-COMMENT-7f3a';
    const comment = b.addComment('page-today', secret, 'Reviewer');
    expect(comment.author).toBe('Reviewer');
    const bPush = await b.syncNow();
    expect(bPush).toMatchObject({ action: 'pushed', remoteRevision: 2 });

    const aPull = await a.syncNow();
    expect(aPull).toMatchObject({ action: 'pulled', remoteRevision: 2 });
    expect(a.listComments('page-today')).toEqual([comment]);
    expect(a.listComments('page-reading')).toEqual([]);
    expect(hashOf(a)).toBe(hashOf(b));

    const latest = await (
      await fetch(`${handle.url}/v1/notebooks/${NOTEBOOK_ID}/latest`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
    ).text();
    expect(latest).not.toContain(secret);
    expect(latest).not.toContain('Reviewer');

    const serverBytes = [dataFile, `${dataFile}-wal`, `${dataFile}-shm`]
      .filter((candidate) => existsSync(candidate))
      .map((candidate) => readFileSync(candidate));
    expect(Buffer.concat(serverBytes).toString('latin1')).not.toContain(secret);
  });

  it('resolves same-field conflicts with chosen sides, pushes the merged snapshot and imports it', async () => {
    const a = device('device-a');
    configure(a);
    await a.syncNow();
    const b = device('device-b');
    configure(b);
    await b.syncNow({ force: 'pull' });

    a.updateEntityFields('book-hobbit', { status: 'Reading', author: 'Author From A' });
    expect((await a.syncNow()).remoteRevision).toBe(2);
    b.updateEntityFields('book-hobbit', { status: 'Finished', rating: 1 });

    const latestJson = async () =>
      (await (
        await fetch(`${handle.url}/v1/notebooks/${NOTEBOOK_ID}/latest`, { headers: { authorization: `Bearer ${TOKEN}` } })
      ).json()) as { revision: number };

    const localRevisionBefore = b.getRevision();
    const unresolved = await b.syncNow();
    expect(unresolved.action).toBe('conflict');
    expect(unresolved.conflict?.details).toHaveLength(1);
    expect(unresolved.conflict?.details[0]).toMatchObject({
      id: 'entity:book-hobbit.status',
      kind: 'same-field',
      field: 'status',
      localValue: 'Finished',
      remoteValue: 'Reading',
      choices: ['local', 'remote'],
    });
    expect(unresolved.conflict).toMatchObject({ localRevision: localRevisionBefore, remoteRevision: 2 });
    expect(unresolved.message).toContain('status');
    expect((await latestJson()).revision).toBe(2);
    expect(b.getEntity('book-hobbit')?.fields.status).toBe('Finished');

    // No choice, a missing choice, or an invalid choice must not push or import.
    for (const resolutions of [undefined, {}, { 'entity:book-hobbit.status': 'both' as unknown as 'local' }]) {
      const retry = await b.syncNow(resolutions ? { resolutions } : {});
      expect(retry.action).toBe('conflict');
      expect(retry.conflict?.details.map((detail) => detail.id)).toEqual(['entity:book-hobbit.status']);
      expect((await latestJson()).revision).toBe(2);
      expect(b.getEntity('book-hobbit')?.fields.status).toBe('Finished');
    }

    const resolved = await b.syncNow({ resolutions: { 'entity:book-hobbit.status': 'remote' } });
    expect(resolved).toMatchObject({ action: 'pushed', remoteRevision: 3, merged: true });
    expect(resolved.localRevision).toBe(b.getRevision());
    expect(b.getEntity('book-hobbit')?.fields).toMatchObject({ status: 'Reading', author: 'Author From A', rating: 1 });
    expect(b.getSyncConfig().baseRemoteRevision).toBe(3);
    expect((await latestJson()).revision).toBe(3);
    expect((await a.syncNow()).action).toBe('pulled');
    expect(a.getEntity('book-hobbit')?.fields).toMatchObject({ status: 'Reading', author: 'Author From A', rating: 1 });
    expect(hashOf(a)).toBe(hashOf(b));
    expect((await b.syncNow()).action).toBe('up_to_date');
  });

  it('resolves delete-versus-edit through syncNow and pushes the restored item', async () => {
    const a = device('device-a');
    configure(a);
    await a.syncNow();
    const b = device('device-b');
    configure(b);
    await b.syncNow({ force: 'pull' });

    const blockInput = (notebook: Notebook) =>
      notebook.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    const edited = blockInput(a);
    edited.push({ id: 'paragraph-sync-delete', kind: 'paragraph', text: 'Delete me or edit me', tag: null, depth: 0 });
    a.savePage('page-today', edited);
    expect((await a.syncNow()).remoteRevision).toBe(2);
    expect((await b.syncNow()).action).toBe('pulled');

    const deleted = blockInput(b).filter((block) => block.id !== 'paragraph-sync-delete');
    b.savePage('page-today', deleted);
    const remoteEdited = blockInput(a).map((block) =>
      block.id === 'paragraph-sync-delete' ? { ...block, text: 'Edited on device A' } : block,
    );
    a.savePage('page-today', remoteEdited);
    expect((await a.syncNow()).remoteRevision).toBe(3);

    const conflict = await b.syncNow();
    expect(conflict.action).toBe('conflict');
    expect(conflict.conflict?.details).toHaveLength(1);
    expect(conflict.conflict?.details[0]).toMatchObject({
      id: 'delete:block:paragraph-sync-delete',
      kind: 'delete-vs-edit',
      localExists: false,
      remoteExists: true,
      remoteValue: 'Edited on device A',
      choices: ['local', 'remote'],
    });
    expect(conflict.conflict?.details[0].summary).toContain('deleted locally');

    const resolved = await b.syncNow({ resolutions: { 'delete:block:paragraph-sync-delete': 'remote' } });
    expect(resolved).toMatchObject({ action: 'pushed', remoteRevision: 4, merged: true });
    expect(b.getPage('page-today').blocks.find((block) => block.id === 'paragraph-sync-delete')?.text).toBe('Edited on device A');
    expect((await a.syncNow()).action).toBe('pulled');
    expect(a.getPage('page-today').blocks.find((block) => block.id === 'paragraph-sync-delete')?.text).toBe('Edited on device A');
    expect(hashOf(a)).toBe(hashOf(b));
  });

  it('prunes old revisions from the client and falls back to guided whole-notebook choices when the base was pruned', async () => {
    const a = device('device-a');
    configure(a);
    await a.syncNow();
    const b = device('device-b');
    configure(b);
    await b.syncNow({ force: 'pull' });

    a.updateEntityFields('book-hobbit', { rating: 5 });
    expect((await a.syncNow()).remoteRevision).toBe(2);
    a.updateEntityFields('book-hobbit', { rating: 4 });
    expect((await a.syncNow()).remoteRevision).toBe(3);
    const opsBefore = a.listOps(10000).length;

    await expect(a.pruneRemoteRevisions(0)).rejects.toThrow(/1 to 1000/);
    await expect(a.pruneRemoteRevisions(1001)).rejects.toThrow(/1 to 1000/);
    await expect(a.pruneRemoteRevisions(1.5)).rejects.toThrow(/1 to 1000/);
    const pruned = await a.pruneRemoteRevisions(2);
    expect(pruned).toEqual({
      ok: true,
      kept: 2,
      pruned: 1,
      latestRevision: 3,
      oldestKeptRevision: 2,
      prunedRevisions: [1],
    });
    expect(a.listOps(10000).length).toBe(opsBefore);
    const prunedGet = await fetch(`${handle.url}/v1/notebooks/${NOTEBOOK_ID}/revisions/1`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(prunedGet.status).toBe(404);
    const latestRev = async () =>
      Number(
        ((await (
          await fetch(`${handle.url}/v1/notebooks/${NOTEBOOK_ID}/latest`, { headers: { authorization: `Bearer ${TOKEN}` } })
        ).json()) as { revision: number }).revision,
      );
    expect(await latestRev()).toBe(3);

    // B still has its locally stored base snapshot, so a guided merge works even
    // though that base revision no longer exists on the server.
    a.updateEntityFields('book-hobbit', { status: 'Reading' });
    expect((await a.syncNow()).remoteRevision).toBe(4);
    b.updateEntityFields('book-hobbit', { status: 'Finished' });
    const guided = await b.syncNow();
    expect(guided.action).toBe('conflict');
    expect(guided.conflict?.details.map((detail) => detail.id)).toEqual(['entity:book-hobbit.status']);
    expect(await latestRev()).toBe(4);
    const guidedResolved = await b.syncNow({ resolutions: { 'entity:book-hobbit.status': 'remote' } });
    expect(guidedResolved).toMatchObject({ action: 'pushed', remoteRevision: 5, merged: true });
    expect(b.getEntity('book-hobbit')?.fields.status).toBe('Reading');
    expect((await a.syncNow()).action).toBe('pulled');
    expect(hashOf(a)).toBe(hashOf(b));

    // With no stored base and its revision pruned, syncNow reports a conflict
    // instead of crashing. The choices are whole-notebook local or remote.
    a.updateEntityFields('book-hobbit', { status: 'Finished' });
    expect((await a.syncNow()).remoteRevision).toBe(6);
    const prunedBase = await a.pruneRemoteRevisions(1);
    expect(prunedBase).toMatchObject({
      kept: 1,
      pruned: 4,
      latestRevision: 6,
      oldestKeptRevision: 6,
      prunedRevisions: [2, 3, 4, 5],
    });
    b.setSyncStateValues({ baseSnapshot: null });
    b.updateEntityFields('book-hobbit', { status: 'Up next' });
    const missing = await b.syncNow();
    expect(missing.action).toBe('conflict');
    expect(missing.message).toContain('local edits and remote revision 6 both exist');
    expect(missing.conflict?.details).toHaveLength(1);
    expect(missing.conflict?.details[0]).toMatchObject({
      id: 'missing-base',
      kind: 'other',
      choices: ['local', 'remote'],
    });
    expect(await latestRev()).toBe(6);
    expect(b.getEntity('book-hobbit')?.fields.status).toBe('Up next');
    const invalidMissing = await b.syncNow({ resolutions: { 'missing-base': 'both' as unknown as 'local' } });
    expect(invalidMissing.action).toBe('conflict');
    expect(await latestRev()).toBe(6);

    const pulledWhole = await b.syncNow({ resolutions: { 'missing-base': 'remote' } });
    expect(pulledWhole.action).toBe('pulled');
    expect(pulledWhole.remoteRevision).toBe(6);
    expect(b.getEntity('book-hobbit')?.fields.status).toBe('Finished');
    expect(b.getSyncConfig().baseRemoteRevision).toBe(6);
    expect((await b.syncNow()).action).toBe('up_to_date');

    // A whole-notebook local choice force-pushes local state over the remote.
    a.updateEntityFields('book-hobbit', { author: 'Will be replaced by device B' });
    expect((await a.syncNow()).remoteRevision).toBe(7);
    await a.pruneRemoteRevisions(1);
    b.setSyncStateValues({ baseSnapshot: null });
    b.updateEntityFields('book-hobbit', { status: 'Reading' });
    const localMissing = await b.syncNow();
    expect(localMissing.action).toBe('conflict');
    expect(localMissing.conflict?.details[0].id).toBe('missing-base');
    const pushedWhole = await b.syncNow({ resolutions: { 'missing-base': 'local' } });
    expect(pushedWhole.action).toBe('pushed');
    expect(pushedWhole.remoteRevision).toBe(8);
    expect(b.getEntity('book-hobbit')?.fields.status).toBe('Reading');
    expect((await a.syncNow()).action).toBe('pulled');
    expect(a.getEntity('book-hobbit')?.fields.status).toBe('Reading');
    expect(a.getEntity('book-hobbit')?.fields.author).not.toBe('Will be replaced by device B');
    expect(hashOf(a)).toBe(hashOf(b));

    const fresh = device('device-unconfigured');
    await expect(fresh.pruneRemoteRevisions(1)).rejects.toThrow(/not configured/);
  });

  it('resolves an older-op-log conflict through syncNow and keeps the chosen side history', async () => {
    const a = device('device-a');
    configure(a);
    await a.syncNow();
    const b = device('device-b');
    configure(b);
    await b.syncNow({ force: 'pull' });

    a.updateEntityFields('book-hobbit', { status: 'Finished' });
    expect((await a.syncNow()).remoteRevision).toBe(2);
    expect((await b.syncNow()).action).toBe('pulled');

    const oldOp = a.listOps(5000).slice(-1)[0];
    expect(oldOp).toBeTruthy();
    const ra = new DatabaseSync(path.join(dir, 'device-a.sqlite'));
    const rb = new DatabaseSync(path.join(dir, 'device-b.sqlite'));
    try {
      ra.prepare('UPDATE op_log SET actor_name = ? WHERE id = ?').run('local rewrote old history', oldOp.id);
      rb.prepare('UPDATE op_log SET actor_name = ? WHERE id = ?').run('remote rewrote old history', oldOp.id);
    } finally {
      ra.close();
      rb.close();
    }
    const added = b.updateEntityFields('book-hobbit', { author: 'Remote Author' });
    const addedId = added.opIds[0];
    const bPush = await b.syncNow();
    expect(bPush.action).toBe('pushed');
    expect(bPush.remoteRevision).toBe(3);

    const conflict = await a.syncNow();
    expect(conflict.action).toBe('conflict');
    expect(conflict.conflict?.details).toHaveLength(1);
    expect(conflict.conflict?.details[0]).toMatchObject({ id: 'oplog', kind: 'older-op-log', choices: ['local', 'remote'] });
    expect((await a.syncNow()).action).toBe('conflict');
    expect(a.getSyncConfig().baseRemoteRevision).toBe(2);

    const resolved = await a.syncNow({ resolutions: { oplog: 'local' } });
    expect(resolved).toMatchObject({ action: 'pushed', remoteRevision: 4, merged: true });
    let ops = a.listOps(5000);
    expect(ops.some((op) => op.id === oldOp.id && op.actorName === 'local rewrote old history')).toBe(true);
    expect(ops.some((op) => op.actorName === 'remote rewrote old history')).toBe(false);
    expect(ops.some((op) => op.id === addedId)).toBe(false);
    expect(a.getEntity('book-hobbit')?.fields.author).toBe('Remote Author');

    const pulled = await b.syncNow();
    expect(pulled).toMatchObject({ action: 'pulled', remoteRevision: 4 });
    ops = b.listOps(5000);
    expect(ops.some((op) => op.id === oldOp.id && op.actorName === 'local rewrote old history')).toBe(true);
    expect(ops.some((op) => op.actorName === 'remote rewrote old history')).toBe(false);
    expect(ops.some((op) => op.id === addedId)).toBe(false);
    expect(b.getEntity('book-hobbit')?.fields.author).toBe('Remote Author');
    expect(hashOf(a)).toBe(hashOf(b));
  });
});
