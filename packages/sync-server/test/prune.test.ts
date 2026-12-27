import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSyncServer, type SyncServerHandle, type SyncServerOptions } from '../src/server.js';

const PASSWORD = 'correct horse battery staple';

const envelope = (fill: string) => ({
  v: 1,
  alg: 'aes-256-gcm',
  iv: 'aXY=',
  tag: 'dGFn',
  data: Buffer.from(fill).toString('base64'),
});

interface CallOptions {
  method?: string;
  token?: string;
  body?: unknown;
  rawBody?: string;
}

let dir: string;
let handle: SyncServerHandle;
let extras: SyncServerHandle[];

async function extraServer(name: string, options: Partial<SyncServerOptions> = {}): Promise<SyncServerHandle> {
  const server = await createSyncServer({
    dataFile: path.join(dir, `${name}.sqlite`),
    port: 0,
    ...options,
  });
  extras.push(server);
  return server;
}

async function call(server: SyncServerHandle, pathname: string, options: CallOptions = {}) {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const body = options.rawBody !== undefined ? options.rawBody : options.body !== undefined ? JSON.stringify(options.body) : undefined;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${server.url}${pathname}`, { method: options.method ?? 'GET', headers, body });
  const text = await response.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  return { status: response.status, body: parsed, text };
}

async function putRevision(server: SyncServerHandle, notebookId: string, token: string | undefined, baseRevision: number, fill: string) {
  return call(server, `/v1/notebooks/${notebookId}`, {
    method: 'PUT',
    token,
    body: { baseRevision, deviceId: 'prune-test-device', envelope: envelope(fill) },
  });
}

async function uploadRevisions(server: SyncServerHandle, notebookId: string, token: string | undefined, count: number) {
  for (let index = 1; index <= count; index += 1) {
    const response = await putRevision(server, notebookId, token, index - 1, `revision-${index}`);
    expect(response.status).toBe(index === 1 ? 201 : 200);
  }
}

function snapshotRevisions(file: string, notebookId: string): number[] {
  const db = new DatabaseSync(file);
  try {
    return (db.prepare('SELECT revision FROM snapshots WHERE notebook_id = ? ORDER BY revision').all(notebookId) as Array<{ revision: number }>).map(
      (row) => row.revision,
    );
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-sync-prune-'));
  handle = await createSyncServer({ dataFile: path.join(dir, 'sync.sqlite'), token: 'global-token', port: 0 });
  extras = [];
});

afterEach(async () => {
  for (const server of [handle, ...extras]) {
    try {
      await server.close();
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('old server snapshot pruning', () => {
  it('keeps the newest N revisions, preserves the latest, and returns 404 for pruned revisions', async () => {
    const notebookId = 'prune-nb';
    await uploadRevisions(handle, notebookId, 'global-token', 5);

    const prune = await call(handle, `/v1/notebooks/${notebookId}/prune`, {
      method: 'POST',
      token: 'global-token',
      body: { keep: 2 },
    });
    expect(prune.status).toBe(200);
    expect(prune.body).toMatchObject({
      ok: true,
      kept: 2,
      pruned: 3,
      latestRevision: 5,
      oldestKeptRevision: 4,
      prunedRevisions: [1, 2, 3],
    });
    expect(snapshotRevisions(handle.dataFile, notebookId)).toEqual([4, 5]);

    const latest = await call(handle, `/v1/notebooks/${notebookId}/latest`, { token: 'global-token' });
    expect(latest.status).toBe(200);
    expect(latest.body.revision).toBe(5);
    expect(latest.body.envelope.data).toBe(envelope('revision-5').data);
    const kept = await call(handle, `/v1/notebooks/${notebookId}/revisions/4`, { token: 'global-token' });
    expect(kept.status).toBe(200);
    expect(kept.body.revision).toBe(4);
    for (const revision of [1, 2, 3, 99]) {
      expect((await call(handle, `/v1/notebooks/${notebookId}/revisions/${revision}`, { token: 'global-token' })).status).toBe(404);
    }
    const meta = await call(handle, `/v1/notebooks/${notebookId}`, { token: 'global-token' });
    expect(meta.body.revision).toBe(5);

    // Repeating the same prune is a no-op and never touches the latest revision.
    const again = await call(handle, `/v1/notebooks/${notebookId}/prune`, {
      method: 'POST',
      token: 'global-token',
      body: { keep: 2 },
    });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({
      ok: true,
      kept: 2,
      pruned: 0,
      latestRevision: 5,
      oldestKeptRevision: 4,
      prunedRevisions: [],
    });
    expect(snapshotRevisions(handle.dataFile, notebookId)).toEqual([4, 5]);

    // A pruned history does not block new uploads or live revision notifications.
    const controller = new AbortController();
    const stream = await fetch(`${handle.url}/v1/notebooks/${notebookId}/events`, {
      headers: { authorization: 'Bearer global-token' },
      signal: controller.signal,
    });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const firstFrame = new TextDecoder().decode((await reader.read()).value);
    expect(firstFrame).toContain('event: revision');
    expect(firstFrame).toContain('{"revision":5}');
    controller.abort();

    const next = await putRevision(handle, notebookId, 'global-token', 5, 'revision-6');
    expect(next.status).toBe(200);
    expect(next.body.revision).toBe(6);
    expect(snapshotRevisions(handle.dataFile, notebookId)).toEqual([4, 5, 6]);
    expect((await call(handle, `/v1/notebooks/${notebookId}/revisions/1`, { token: 'global-token' })).status).toBe(404);
    expect((await putRevision(handle, notebookId, 'global-token', 1, 'stale')).status).toBe(409);
  });

  it('treats keep as the number of newest revisions retained, including the latest', async () => {
    await uploadRevisions(handle, 'one', 'global-token', 3);
    const keepOne = await call(handle, '/v1/notebooks/one/prune', { method: 'POST', token: 'global-token', body: { keep: 1 } });
    expect(keepOne.status).toBe(200);
    expect(keepOne.body).toMatchObject({ kept: 1, pruned: 2, latestRevision: 3, oldestKeptRevision: 3, prunedRevisions: [1, 2] });
    expect(snapshotRevisions(handle.dataFile, 'one')).toEqual([3]);

    await uploadRevisions(handle, 'many', 'global-token', 4);
    const keepAll = await call(handle, '/v1/notebooks/many/prune', { method: 'POST', token: 'global-token', body: { keep: 1000 } });
    expect(keepAll.status).toBe(200);
    expect(keepAll.body).toMatchObject({ kept: 4, pruned: 0, prunedRevisions: [] });
    expect(snapshotRevisions(handle.dataFile, 'many')).toEqual([1, 2, 3, 4]);

    const keepMore = await call(handle, '/v1/notebooks/many/prune', { method: 'POST', token: 'global-token', body: { keep: 10 } });
    expect(keepMore.body).toMatchObject({ kept: 4, pruned: 0, oldestKeptRevision: 1 });
    expect(snapshotRevisions(handle.dataFile, 'many')).toEqual([1, 2, 3, 4]);
  });

  it('rejects invalid keep values, bodies, methods and empty notebooks', async () => {
    await uploadRevisions(handle, 'valid', 'global-token', 2);
    for (const keep of [0, -1, 1.5, '2', null, true, 1001]) {
      const response = await call(handle, '/v1/notebooks/valid/prune', { method: 'POST', token: 'global-token', body: { keep } });
      expect(response.status, `keep=${String(keep)}`).toBe(400);
    }
    expect((await call(handle, '/v1/notebooks/valid/prune', { method: 'POST', token: 'global-token', body: {} })).status).toBe(400);
    expect((await call(handle, '/v1/notebooks/valid/prune', { method: 'POST', token: 'global-token', body: [2] })).status).toBe(400);
    expect((await call(handle, '/v1/notebooks/valid/prune', { method: 'POST', token: 'global-token', rawBody: '{bad' })).status).toBe(400);
    expect((await call(handle, '/v1/notebooks/valid/prune', { method: 'POST', token: 'global-token', rawBody: '' })).status).toBe(400);
    expect((await call(handle, '/v1/notebooks/valid/prune', { method: 'GET', token: 'global-token' })).status).toBe(405);
    expect((await call(handle, '/v1/notebooks/valid/prune', { method: 'PUT', token: 'global-token', body: { keep: 1 } })).status).toBe(405);
    expect(snapshotRevisions(handle.dataFile, 'valid')).toEqual([1, 2]);

    const empty = await call(handle, '/v1/notebooks/empty/prune', { method: 'POST', token: 'global-token', body: { keep: 1 } });
    expect(empty.status).toBe(404);
    expect(empty.body.message).toMatch(/No snapshots/);
  });

  it('requires a valid token when legacy authentication is enabled', async () => {
    await uploadRevisions(handle, 'guarded', 'global-token', 3);
    expect((await call(handle, '/v1/notebooks/guarded/prune', { method: 'POST', body: { keep: 1 } })).status).toBe(401);
    expect((await call(handle, '/v1/notebooks/guarded/prune', { method: 'POST', token: 'wrong', body: { keep: 1 } })).status).toBe(401);
    expect(snapshotRevisions(handle.dataFile, 'guarded')).toEqual([1, 2, 3]);

    const scoped = await extraServer('scoped', {
      token: 'global-token',
      tokens: { 'team-a': ['guarded'], 'team-b': ['other'] },
    });
    await uploadRevisions(scoped, 'guarded', 'global-token', 3);
    expect((await call(scoped, '/v1/notebooks/guarded/prune', { method: 'POST', token: 'team-b', body: { keep: 1 } })).status).toBe(403);
    expect(snapshotRevisions(scoped.dataFile, 'guarded')).toEqual([1, 2, 3]);
    expect((await call(scoped, '/v1/notebooks/guarded/prune', { method: 'POST', token: 'team-a', body: { keep: 2 } })).status).toBe(200);
    expect(snapshotRevisions(scoped.dataFile, 'guarded')).toEqual([2, 3]);
  });

  it('keeps legacy and accounts-off behavior when accounts are disabled', async () => {
    const open = await extraServer('open');
    await uploadRevisions(open, 'nb', undefined, 3);
    const pruned = await call(open, '/v1/notebooks/nb/prune', { method: 'POST', body: { keep: 1 } });
    expect(pruned.status).toBe(200);
    expect(pruned.body).toMatchObject({ kept: 1, pruned: 2, latestRevision: 3 });
    expect(snapshotRevisions(open.dataFile, 'nb')).toEqual([3]);

    const openToken = await extraServer('open-token', { token: 'only-token' });
    await uploadRevisions(openToken, 'nb', 'only-token', 2);
    expect((await call(openToken, '/v1/notebooks/nb/prune', { method: 'POST', body: { keep: 1 } })).status).toBe(401);
    expect((await call(openToken, '/v1/notebooks/nb/prune', { method: 'POST', token: 'only-token', body: { keep: 1 } })).status).toBe(200);
    expect(snapshotRevisions(openToken.dataFile, 'nb')).toEqual([2]);
  });

  it('allows only owners in accounts mode while legacy tokens remain admin-compatible', async () => {
    const legacy = 'legacy-admin';
    const accounts = await extraServer('accounts', {
      accounts: true,
      token: legacy,
      tokens: { 'legacy-team': ['owned'], 'legacy-other': ['elsewhere'] },
    });
    const register = async (username: string) => {
      const response = await call(accounts, '/api/register', { method: 'POST', body: { username, password: PASSWORD } });
      expect(response.status).toBe(201);
      return response.body.token as string;
    };
    const owner = await register('prune-owner');
    const editor = await register('prune-editor');
    const viewer = await register('prune-viewer');
    const outsider = await register('prune-outsider');
    const notebookId = 'owned';
    expect((await call(accounts, `/api/notebooks/${notebookId}/claim`, { method: 'POST', token: owner })).status).toBe(201);
    for (const [role, token] of [
      ['editor', editor],
      ['viewer', viewer],
    ] as const) {
      const invite = await call(accounts, `/api/notebooks/${notebookId}/invitations`, {
        method: 'POST',
        token: owner,
        body: { role },
      });
      expect(invite.status).toBe(201);
      const accepted = await call(accounts, `/api/invitations/${invite.body.code}/accept`, { method: 'POST', token });
      expect(accepted.status).toBe(200);
      expect(accepted.body.role).toBe(role);
    }
    await uploadRevisions(accounts, notebookId, owner, 4);

    expect((await call(accounts, `/v1/notebooks/${notebookId}/prune`, { method: 'POST', body: { keep: 1 } })).status).toBe(401);
    expect((await call(accounts, `/v1/notebooks/${notebookId}/prune`, { method: 'POST', token: 'unknown', body: { keep: 1 } })).status).toBe(401);
    const editorPrune = await call(accounts, `/v1/notebooks/${notebookId}/prune`, { method: 'POST', token: editor, body: { keep: 1 } });
    expect(editorPrune.status).toBe(403);
    expect(editorPrune.body.message).toMatch(/owner/i);
    expect((await call(accounts, `/v1/notebooks/${notebookId}/prune`, { method: 'POST', token: viewer, body: { keep: 1 } })).status).toBe(403);
    expect((await call(accounts, `/v1/notebooks/${notebookId}/prune`, { method: 'POST', token: outsider, body: { keep: 1 } })).status).toBe(403);
    expect((await call(accounts, `/v1/notebooks/${notebookId}/prune`, { method: 'POST', token: 'legacy-other', body: { keep: 1 } })).status).toBe(403);
    expect(snapshotRevisions(accounts.dataFile, notebookId)).toEqual([1, 2, 3, 4]);

    // Share links never carry owner membership, even an Editor link.
    const links: Array<{ role: 'viewer' | 'editor'; token: string }> = [];
    for (const role of ['viewer', 'editor'] as const) {
      const created = await call(accounts, `/api/notebooks/${notebookId}/share-links`, {
        method: 'POST',
        token: owner,
        body: { role, expiresInDays: null },
      });
      expect(created.status).toBe(201);
      links.push({ role, token: created.body.token });
    }
    for (const link of links) {
      const denied = await call(accounts, `/v1/notebooks/${notebookId}/prune`, { method: 'POST', token: link.token, body: { keep: 1 } });
      expect(denied.status, link.role).toBe(403);
    }
    expect(snapshotRevisions(accounts.dataFile, notebookId)).toEqual([1, 2, 3, 4]);

    const ownerPrune = await call(accounts, `/v1/notebooks/${notebookId}/prune`, { method: 'POST', token: owner, body: { keep: 2 } });
    expect(ownerPrune.status).toBe(200);
    expect(ownerPrune.body).toMatchObject({ kept: 2, pruned: 2, latestRevision: 4, oldestKeptRevision: 3, prunedRevisions: [1, 2] });
    expect(snapshotRevisions(accounts.dataFile, notebookId)).toEqual([3, 4]);

    // Global and in-scope legacy tokens still act as admins.
    const legacyPrune = await call(accounts, `/v1/notebooks/${notebookId}/prune`, { method: 'POST', token: legacy, body: { keep: 1 } });
    expect(legacyPrune.status).toBe(200);
    expect(legacyPrune.body).toMatchObject({ kept: 1, pruned: 1, latestRevision: 4, oldestKeptRevision: 4 });
    const scopedPrune = await call(accounts, '/v1/notebooks/owned/prune', { method: 'POST', token: 'legacy-team', body: { keep: 1 } });
    expect(scopedPrune.status).toBe(200);
    expect(scopedPrune.body).toMatchObject({ kept: 1, pruned: 0, latestRevision: 4 });
    expect(snapshotRevisions(accounts.dataFile, notebookId)).toEqual([4]);

    // An owner-pruned, already-empty result still works; a non-member notebook stays 403 for the editor.
    expect((await call(accounts, '/v1/notebooks/unclaimed/prune', { method: 'POST', token: editor, body: { keep: 1 } })).status).toBe(403);
  });
});
