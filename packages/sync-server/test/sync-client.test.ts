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

  it('syncs page parentId across devices and keeps page trash local-only', async () => {
    const a = device('device-a');
    configure(a);
    await a.syncNow();
    const b = device('device-b');
    configure(b);
    await b.syncNow({ force: 'pull' });
    a.setPageParent('page-reading', 'page-today');
    const temp = a.createPage('Trash only here');
    a.deletePage(temp.id);
    expect(a.listTrash().map((entry) => entry.pageId)).toContain(temp.id);
    const pushed = await a.syncNow();
    expect(pushed).toMatchObject({ action: 'pushed', remoteRevision: 2 });
    const pulled = await b.syncNow();
    expect(pulled).toMatchObject({ action: 'pulled', remoteRevision: 2 });
    expect(b.listPages().find((page) => page.id === 'page-reading')?.parentId).toBe('page-today');
    expect(b.listPages().some((page) => page.id === temp.id)).toBe(false);
    expect(b.listTrash()).toEqual([]);
    expect(hashOf(a)).toBe(hashOf(b));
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
});
