import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSyncServer, type SyncServerHandle, type SyncServerOptions } from '../src/server.js';

const PASSWORD = 'correct horse battery staple';
const DAY = 24 * 60 * 60 * 1000;

const envelope = (fill: string) => ({
  v: 1,
  alg: 'aes-256-gcm',
  iv: 'aXY=',
  tag: 'dGFn',
  data: Buffer.from(fill).toString('base64'),
});

interface RegisteredUser {
  id: string;
  username: string;
  token: string;
  expiresAt: string;
}

interface CallOptions {
  method?: string;
  token?: string;
  body?: unknown;
  rawBody?: string;
}

let dir: string;
let dataFile: string;
let handle: SyncServerHandle;
let extraHandles: SyncServerHandle[];

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-sync-sharing-'));
  dataFile = path.join(dir, 'accounts.sqlite');
  handle = await createSyncServer({ dataFile, accounts: true, port: 0 });
  extraHandles = [];
});

afterEach(async () => {
  for (const server of [handle, ...extraHandles]) {
    try {
      await server.close();
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
});

async function extraServer(name: string, options: Partial<SyncServerOptions> = {}): Promise<SyncServerHandle> {
  const server = await createSyncServer({
    dataFile: path.join(dir, `${name}.sqlite`),
    port: 0,
    ...options,
  });
  extraHandles.push(server);
  return server;
}

async function call(server: SyncServerHandle, pathname: string, options: CallOptions = {}) {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const body =
    options.rawBody !== undefined ? options.rawBody : options.body !== undefined ? JSON.stringify(options.body) : undefined;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${server.url}${pathname}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  });
  const text = await response.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  return { status: response.status, body: parsed, text, headers: response.headers };
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function withDb<T>(file: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    return fn(db);
  } finally {
    db.close();
  }
}

function all(file: string, sql: string, ...params: unknown[]): any[] {
  return withDb(file, (db) => db.prepare(sql).all(...params));
}

function run(file: string, sql: string, ...params: unknown[]): number {
  return withDb(file, (db) => Number(db.prepare(sql).run(...params).changes));
}

async function registerUser(
  server: SyncServerHandle,
  username: string,
  password = PASSWORD,
): Promise<RegisteredUser> {
  const response = await call(server, '/api/register', {
    method: 'POST',
    body: { username, password },
  });
  expect(response.status).toBe(201);
  return {
    ...response.body.user,
    token: response.body.token,
    expiresAt: response.body.expiresAt,
  };
}

async function claim(server: SyncServerHandle, token: string, notebookId: string) {
  return call(server, `/api/notebooks/${encodeURIComponent(notebookId)}/claim`, { method: 'POST', token });
}

async function joinAs(
  server: SyncServerHandle,
  ownerToken: string,
  notebookId: string,
  username: string,
  role: string,
): Promise<RegisteredUser> {
  const user = await registerUser(server, username);
  const invitation = await call(server, `/api/notebooks/${encodeURIComponent(notebookId)}/invitations`, {
    method: 'POST',
    token: ownerToken,
    body: { role },
  });
  expect(invitation.status).toBe(201);
  const accepted = await call(server, `/api/invitations/${encodeURIComponent(invitation.body.code)}/accept`, {
    method: 'POST',
    token: user.token,
  });
  expect(accepted.status).toBe(200);
  return user;
}

async function createShare(
  server: SyncServerHandle,
  token: string,
  notebookId: string,
  body: Record<string, unknown>,
) {
  const response = await call(server, `/api/notebooks/${encodeURIComponent(notebookId)}/share-links`, {
    method: 'POST',
    token,
    body,
  });
  expect(response.status).toBe(201);
  return response.body;
}

async function listShares(server: SyncServerHandle, token: string | undefined, notebookId: string) {
  return call(server, `/api/notebooks/${encodeURIComponent(notebookId)}/share-links`, { token });
}

async function putSnapshot(
  server: SyncServerHandle,
  notebookId: string,
  token: string | undefined,
  baseRevision: number,
  fill: string,
  force = false,
) {
  return call(server, `/v1/notebooks/${notebookId}`, {
    method: 'PUT',
    token,
    body: {
      baseRevision,
      deviceId: 'sharing-test-device',
      envelope: envelope(fill),
      ...(force ? { force: true } : {}),
    },
  });
}

function sharePath(notebookId: string): string {
  return `/api/notebooks/${encodeURIComponent(notebookId)}/share-links`;
}

describe('accounts-mode share links', () => {
  it('restricts create and list to owners and validates roles, values, and methods', async () => {
    const owner = await registerUser(handle, 'owner');
    expect((await claim(handle, owner.token, 'nb-share')).status).toBe(201);
    const outsider = await registerUser(handle, 'outsider');
    const viewer = await joinAs(handle, owner.token, 'nb-share', 'viewer', 'viewer');
    const editor = await joinAs(handle, owner.token, 'nb-share', 'editor', 'editor');

    expect((await call(handle, sharePath('nb-share'), { method: 'POST', body: { role: 'viewer' } })).status).toBe(401);
    expect(
      (await call(handle, sharePath('nb-share'), { method: 'POST', token: outsider.token, body: { role: 'viewer' } })).status,
    ).toBe(403);
    for (const member of [viewer, editor]) {
      expect(
        (await call(handle, sharePath('nb-share'), { method: 'POST', token: member.token, body: { role: 'editor' } })).status,
      ).toBe(403);
      expect((await listShares(handle, member.token, 'nb-share')).status).toBe(403);
    }

    for (const role of ['owner', 'admin', '', 0, null, undefined]) {
      const response = await call(handle, sharePath('nb-share'), {
        method: 'POST',
        token: owner.token,
        body: role === undefined ? {} : { role },
      });
      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/role must be viewer or editor/i);
    }
    for (const expiresInDays of [-1, 365.01, '7', true, [7]]) {
      const response = await call(handle, sharePath('nb-share'), {
        method: 'POST',
        token: owner.token,
        body: { role: 'viewer', expiresInDays },
      });
      expect(response.status).toBe(400);
      expect(response.body.message).toMatch(/expiresInDays/i);
    }
    const nonFinite = await call(handle, sharePath('nb-share'), {
      method: 'POST',
      token: owner.token,
      rawBody: '{"role":"viewer","expiresInDays":1e999}',
    });
    expect(nonFinite.status).toBe(400);
    expect(nonFinite.body.message).toMatch(/expiresInDays/i);
    expect(
      (await call(handle, sharePath('nb-share'), { method: 'POST', token: owner.token, rawBody: '{' })).status,
    ).toBe(400);
    expect(
      (await call(handle, sharePath('nb-share'), { method: 'POST', token: owner.token, body: [] })).status,
    ).toBe(400);

    const wrongCollectionMethod = await call(handle, sharePath('nb-share'), { method: 'PUT', token: owner.token });
    expect(wrongCollectionMethod.status).toBe(405);
    expect(wrongCollectionMethod.headers.get('allow')).toBe('GET, POST');
    const wrongItemMethod = await call(handle, `${sharePath('nb-share')}/some-id`, { method: 'POST', token: owner.token });
    expect(wrongItemMethod.status).toBe(405);
    expect(wrongItemMethod.headers.get('allow')).toBe('DELETE');

    expect((await listShares(handle, undefined, 'nb-share')).status).toBe(401);
    expect((await listShares(handle, outsider.token, 'nb-share')).status).toBe(403);
    expect((await listShares(handle, owner.token, 'nb-share')).status).toBe(200);
    expect((await claim(handle, outsider.token, 'nb-not-shared')).status).toBe(201);
    expect((await listShares(handle, outsider.token, 'nb-share')).status).toBe(403);
  });

  it('uses a 7 day default or never-expiry for null and zero, returns the token once, and hashes it at rest', async () => {
    const owner = await registerUser(handle, 'owner');
    expect((await claim(handle, owner.token, 'nb-expiry')).status).toBe(201);
    const before = Date.now();
    const defaultLink = await createShare(handle, owner.token, 'nb-expiry', { role: 'viewer' });
    const nullLink = await createShare(handle, owner.token, 'nb-expiry', { role: 'editor', expiresInDays: null });
    const zeroLink = await createShare(handle, owner.token, 'nb-expiry', { role: 'viewer', expiresInDays: 0 });
    const maxLink = await createShare(handle, owner.token, 'nb-expiry', { role: 'editor', expiresInDays: 365 });

    for (const link of [defaultLink, nullLink, zeroLink, maxLink]) {
      expect(Object.keys(link).sort()).toEqual(['expiresAt', 'id', 'role', 'token', 'url']);
      expect(link.url).toBe(`/share/${link.token}`);
      expect(link.token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
      expect(typeof link.id).toBe('string');
    }
    expect(defaultLink.role).toBe('viewer');
    expect(new Set([defaultLink.token, nullLink.token, zeroLink.token, maxLink.token]).size).toBe(4);
    expect(Date.parse(defaultLink.expiresAt) - before).toBeGreaterThan(6.9 * DAY);
    expect(Date.parse(defaultLink.expiresAt) - before).toBeLessThanOrEqual(7 * DAY + 2000);
    expect(nullLink.expiresAt).toBeNull();
    expect(zeroLink.expiresAt).toBeNull();
    expect(Date.parse(maxLink.expiresAt) - before).toBeGreaterThan(364 * DAY);
    expect(Date.parse(maxLink.expiresAt) - before).toBeLessThanOrEqual(365 * DAY + 2000);

    const columns = all(dataFile, 'PRAGMA table_info(share_links)').map((column) => column.name);
    expect(columns).toEqual([
      'id',
      'notebook_id',
      'role',
      'token_hash',
      'created_by',
      'created_at',
      'expires_at',
      'revoked_at',
    ]);
    const rows = all(dataFile, 'SELECT * FROM share_links');
    expect(rows).toHaveLength(4);
    const rowText = JSON.stringify(rows);
    for (const link of [defaultLink, nullLink, zeroLink, maxLink]) {
      const row = rows.find((candidate) => candidate.id === link.id);
      expect(row).toBeTruthy();
      expect(row).toMatchObject({
        id: link.id,
        notebook_id: 'nb-expiry',
        role: link.role,
        token_hash: sha256(link.token),
        created_by: owner.id,
        expires_at: link.expiresAt,
        revoked_at: null,
      });
      expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.token_hash).not.toContain(link.token);
      expect(rowText).not.toContain(link.token);
      expect(Date.parse(row.created_at)).not.toBeNaN();
    }

    const listed = await listShares(handle, owner.token, 'nb-expiry');
    expect(listed.status).toBe(200);
    expect(Object.keys(listed.body)).toEqual(['links']);
    expect(listed.body.links).toHaveLength(4);
    expect(JSON.stringify(listed.body)).not.toContain(defaultLink.token);
    expect(JSON.stringify(listed.body)).not.toContain(nullLink.token);
    expect(JSON.stringify(listed.body)).not.toContain(sha256(defaultLink.token));
    for (const summary of listed.body.links) {
      expect(Object.keys(summary).sort()).toEqual(['createdAt', 'expiresAt', 'id', 'revokedAt', 'role', 'status']);
      expect(summary.status).toBe('active');
      expect(summary).not.toHaveProperty('token');
      expect(summary).not.toHaveProperty('tokenHash');
      expect(summary).not.toHaveProperty('url');
    }

    const activeLanding = await call(handle, defaultLink.url);
    expect(activeLanding.status).toBe(200);
    expect(activeLanding.text).toContain(defaultLink.token);
    expect(JSON.stringify(listed.body)).not.toContain(defaultLink.url);
  });

  it('lists active, expired, and revoked links newest first and revokes idempotently within the notebook', async () => {
    const owner = await registerUser(handle, 'owner');
    const otherOwner = await registerUser(handle, 'other-owner');
    expect((await claim(handle, owner.token, 'nb-list')).status).toBe(201);
    expect((await claim(handle, otherOwner.token, 'nb-other')).status).toBe(201);
    const outsider = await registerUser(handle, 'outsider');

    const oldest = await createShare(handle, owner.token, 'nb-list', { role: 'viewer', expiresInDays: null });
    const expired = await createShare(handle, owner.token, 'nb-list', { role: 'viewer' });
    const revoked = await createShare(handle, owner.token, 'nb-list', { role: 'editor', expiresInDays: null });
    const newest = await createShare(handle, owner.token, 'nb-list', { role: 'editor' });
    expect(
      run(dataFile, 'UPDATE share_links SET created_at = ? WHERE id = ?', '2026-01-01T00:00:00.000Z', oldest.id),
    ).toBe(1);
    expect(
      run(
        dataFile,
        'UPDATE share_links SET created_at = ?, expires_at = ? WHERE id = ?',
        '2026-01-03T00:00:00.000Z',
        new Date(Date.now() - 60_000).toISOString(),
        expired.id,
      ),
    ).toBe(1);
    expect(
      run(dataFile, 'UPDATE share_links SET created_at = ? WHERE id = ?', '2026-01-04T00:00:00.000Z', revoked.id),
    ).toBe(1);
    expect(
      run(dataFile, 'UPDATE share_links SET created_at = ? WHERE id = ?', '2026-01-05T00:00:00.000Z', newest.id),
    ).toBe(1);

    expect((await call(handle, `${sharePath('nb-list')}/${revoked.id}`, { method: 'DELETE' })).status).toBe(401);
    expect(
      (await call(handle, `${sharePath('nb-list')}/${oldest.id}`, { method: 'DELETE', token: outsider.token })).status,
    ).toBe(403);
    expect(
      (await call(handle, `${sharePath('nb-other')}/${oldest.id}`, { method: 'DELETE', token: otherOwner.token })).status,
    ).toBe(404);
    expect(
      (await call(handle, `${sharePath('nb-list')}/missing-link`, { method: 'DELETE', token: owner.token })).status,
    ).toBe(404);

    const firstRevoke = await call(handle, `${sharePath('nb-list')}/${revoked.id}`, {
      method: 'DELETE',
      token: owner.token,
    });
    expect(firstRevoke.status).toBe(200);
    expect(firstRevoke.body).toEqual({ ok: true });
    const revokedAt = all(dataFile, 'SELECT revoked_at AS revokedAt FROM share_links WHERE id = ?', revoked.id)[0].revokedAt;
    expect(Date.parse(revokedAt)).not.toBeNaN();
    const secondRevoke = await call(handle, `${sharePath('nb-list')}/${revoked.id}`, {
      method: 'DELETE',
      token: owner.token,
    });
    expect(secondRevoke.status).toBe(200);
    expect(secondRevoke.body).toEqual({ ok: true });
    expect(all(dataFile, 'SELECT revoked_at AS revokedAt FROM share_links WHERE id = ?', revoked.id)[0].revokedAt).toBe(
      revokedAt,
    );

    const listed = await listShares(handle, owner.token, 'nb-list');
    expect(listed.status).toBe(200);
    expect(listed.body.links.map((link: any) => link.id)).toEqual([newest.id, revoked.id, expired.id, oldest.id]);
    expect(listed.body.links.map((link: any) => link.status)).toEqual(['active', 'revoked', 'expired', 'active']);
    const byId = Object.fromEntries(listed.body.links.map((link: any) => [link.id, link]));
    expect(byId[revoked.id].revokedAt).toBe(revokedAt);
    expect(byId[expired.id].revokedAt).toBeNull();
    expect(byId[oldest.id].expiresAt).toBeNull();
    expect(byId[newest.id].expiresAt).not.toBeNull();
    const listedText = JSON.stringify(listed.body);
    for (const link of [oldest, expired, revoked, newest]) {
      expect(listedText).not.toContain(link.token);
      expect(listedText).not.toContain(sha256(link.token));
    }

    expect(
      (await call(handle, `${sharePath('nb-list')}/${expired.id}`, { method: 'DELETE', token: owner.token })).status,
    ).toBe(200);
    expect(all(dataFile, 'SELECT revoked_at AS revokedAt FROM share_links WHERE id = ?', expired.id)[0].revokedAt).not.toBeNull();
  });

  it('scopes viewer share tokens to read-only access on exactly one notebook and rejects account APIs', async () => {
    const owner = await registerUser(handle, 'owner');
    expect((await claim(handle, owner.token, 'nb-a')).status).toBe(201);
    expect((await claim(handle, owner.token, 'nb-b')).status).toBe(201);
    expect((await putSnapshot(handle, 'nb-a', owner.token, 0, 'a-first')).status).toBe(201);
    expect((await putSnapshot(handle, 'nb-b', owner.token, 0, 'b-first')).status).toBe(201);
    const viewerA = await createShare(handle, owner.token, 'nb-a', { role: 'viewer' });
    const viewerB = await createShare(handle, owner.token, 'nb-b', { role: 'viewer' });

    const meta = await call(handle, '/v1/notebooks/nb-a', { token: viewerA.token });
    expect(meta.status).toBe(200);
    expect(meta.body).toMatchObject({ notebookId: 'nb-a', revision: 1 });
    const latest = await call(handle, '/v1/notebooks/nb-a/latest', { token: viewerA.token });
    expect(latest.status).toBe(200);
    expect(latest.body.envelope).toEqual(envelope('a-first'));
    const oldRevision = await call(handle, '/v1/notebooks/nb-a/revisions/1', { token: viewerA.token });
    expect(oldRevision.status).toBe(200);
    expect(oldRevision.body.envelope).toEqual(envelope('a-first'));

    const viewerPut = await putSnapshot(handle, 'nb-a', viewerA.token, 1, 'viewer-write');
    expect(viewerPut.status).toBe(403);
    expect(viewerPut.body.error).toBe('forbidden');
    const viewerForcedPut = await putSnapshot(handle, 'nb-a', viewerA.token, 0, 'viewer-forced', true);
    expect(viewerForcedPut.status).toBe(403);
    expect((await call(handle, '/v1/notebooks/nb-a', { token: owner.token })).body.revision).toBe(1);
    expect((await call(handle, '/v1/notebooks/nb-a/latest', { token: viewerA.token })).body.envelope).toEqual(envelope('a-first'));

    expect((await call(handle, '/v1/notebooks/nb-b', { token: viewerA.token })).status).toBe(403);
    expect((await putSnapshot(handle, 'nb-b', viewerA.token, 1, 'wrong-notebook')).status).toBe(403);
    expect((await call(handle, '/v1/notebooks/nb-a', { token: viewerB.token })).status).toBe(403);
    expect((await call(handle, '/v1/notebooks/nb-a/latest', { token: viewerB.token })).status).toBe(403);

    expect((await call(handle, '/api/me', { token: viewerA.token })).status).toBe(401);
    expect((await listShares(handle, viewerA.token, 'nb-a')).status).toBe(401);
    expect((await call(handle, '/api/notebooks/nb-a/members', { token: viewerA.token })).status).toBe(401);
    expect((await call(handle, '/api/notebooks/nb-a/claim', { method: 'POST', token: viewerA.token })).status).toBe(401);

    expect((await call(handle, '/v1/notebooks/nb-a')).status).toBe(401);
    expect((await call(handle, '/v1/notebooks/nb-a', { token: 'unknown-share-token' })).status).toBe(401);
  });

  it('lets editor share tokens upload and read real encrypted envelopes without becoming sessions', async () => {
    const owner = await registerUser(handle, 'owner');
    expect((await claim(handle, owner.token, 'nb-edit')).status).toBe(201);
    const editor = await createShare(handle, owner.token, 'nb-edit', { role: 'editor' });

    const firstPut = await putSnapshot(handle, 'nb-edit', editor.token, 0, 'editor-first');
    expect(firstPut.status).toBe(201);
    expect(firstPut.body).toMatchObject({ notebookId: 'nb-edit', revision: 1, deviceId: 'sharing-test-device' });
    const latest = await call(handle, '/v1/notebooks/nb-edit/latest', { token: editor.token });
    expect(latest.status).toBe(200);
    expect(latest.body).toMatchObject({ notebookId: 'nb-edit', revision: 1 });
    expect(latest.body.envelope).toEqual(envelope('editor-first'));
    expect((await call(handle, '/v1/notebooks/nb-edit/revisions/1', { token: editor.token })).body.envelope).toEqual(
      envelope('editor-first'),
    );

    const secondPut = await putSnapshot(handle, 'nb-edit', editor.token, 1, 'editor-second');
    expect(secondPut.status).toBe(200);
    expect(secondPut.body.revision).toBe(2);
    expect((await call(handle, '/v1/notebooks/nb-edit/latest', { token: editor.token })).body.envelope).toEqual(
      envelope('editor-second'),
    );
    expect((await call(handle, '/v1/notebooks/nb-edit', { token: owner.token })).body.revision).toBe(2);

    expect((await call(handle, '/api/me', { token: editor.token })).status).toBe(401);
    expect((await listShares(handle, editor.token, 'nb-edit')).status).toBe(401);
    expect(
      (await call(handle, sharePath('nb-edit'), { method: 'POST', token: editor.token, body: { role: 'editor' } })).status,
    ).toBe(401);
  });

  it('turns revoked and expired share tokens into 401 on v1 and available landing pages into 410', async () => {
    const owner = await registerUser(handle, 'owner');
    expect((await claim(handle, owner.token, 'nb-revoke')).status).toBe(201);
    expect((await putSnapshot(handle, 'nb-revoke', owner.token, 0, 'revoke-first')).status).toBe(201);
    const revoked = await createShare(handle, owner.token, 'nb-revoke', { role: 'editor' });
    const expired = await createShare(handle, owner.token, 'nb-revoke', { role: 'viewer', expiresInDays: 1 });

    expect((await call(handle, revoked.url)).status).toBe(200);
    expect(
      (await call(handle, `${sharePath('nb-revoke')}/${revoked.id}`, { method: 'DELETE', token: owner.token })).status,
    ).toBe(200);
    expect((await call(handle, '/v1/notebooks/nb-revoke', { token: revoked.token })).status).toBe(401);
    expect((await putSnapshot(handle, 'nb-revoke', revoked.token, 1, 'revoked-write')).status).toBe(401);
    expect((await call(handle, '/api/me', { token: revoked.token })).status).toBe(401);
    const revokedLanding = await call(handle, revoked.url);
    expect(revokedLanding.status).toBe(410);
    expect(revokedLanding.text).toContain('data-testid="share-unavailable"');
    expect(revokedLanding.text).toContain('data-testid="share-expired"');
    expect(revokedLanding.text).toContain('data-reason="revoked"');
    expect(revokedLanding.text).toMatch(/revoked/i);
    expect(revokedLanding.text).not.toContain(revoked.token);

    expect(
      run(
        dataFile,
        'UPDATE share_links SET expires_at = ? WHERE id = ?',
        new Date(Date.now() - 60_000).toISOString(),
        expired.id,
      ),
    ).toBe(1);
    expect((await call(handle, '/v1/notebooks/nb-revoke', { token: expired.token })).status).toBe(401);
    expect((await call(handle, '/v1/notebooks/nb-revoke/latest', { token: expired.token })).status).toBe(401);
    const expiredLanding = await call(handle, expired.url);
    expect(expiredLanding.status).toBe(410);
    expect(expiredLanding.text).toContain('data-testid="share-unavailable"');
    expect(expiredLanding.text).toContain('data-testid="share-expired"');
    expect(expiredLanding.text).toContain('data-reason="expired"');
    expect(expiredLanding.text).toMatch(/expired/i);
    expect(expiredLanding.text).not.toContain(expired.token);
    const listed = await listShares(handle, owner.token, 'nb-revoke');
    expect(listed.body.links.find((link: any) => link.id === revoked.id).status).toBe('revoked');
    expect(listed.body.links.find((link: any) => link.id === expired.id).status).toBe('expired');

    const unknownLanding = await call(handle, '/share/definitely-not-a-share-token');
    expect(unknownLanding.status).toBe(404);
    expect(unknownLanding.text).toContain('data-testid="share-unavailable"');
    expect(unknownLanding.text).toContain('data-reason="not-found"');
    expect(unknownLanding.text).not.toContain('data-testid="share-expired"');
    expect(unknownLanding.text).toMatch(/not valid/i);
    expect((await call(handle, '/v1/notebooks/nb-revoke', { token: 'definitely-not-a-share-token' })).status).toBe(401);
    expect((await call(handle, '/v1/notebooks/nb-revoke', { token: owner.token })).status).toBe(200);
  });

  it('serves self-contained active landing pages with role, notebook, token, server URL, expiry, and instructions', async () => {
    const owner = await registerUser(handle, 'owner');
    expect((await claim(handle, owner.token, 'nb-landing')).status).toBe(201);
    const viewer = await createShare(handle, owner.token, 'nb-landing', { role: 'viewer' });
    const editor = await createShare(handle, owner.token, 'nb-landing', { role: 'editor', expiresInDays: null });

    const viewerPage = await call(handle, viewer.url);
    expect(viewerPage.status).toBe(200);
    expect(viewerPage.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(viewerPage.headers.get('cache-control')).toBe('no-store');
    expect(viewerPage.headers.get('referrer-policy')).toBe('no-referrer');
    const csp = viewerPage.headers.get('content-security-policy');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    const html = viewerPage.text;
    for (const id of [
      'share-landing',
      'share-role',
      'share-notebook-id',
      'share-server-url',
      'share-expires',
      'share-token-value',
      'share-token-copy',
      'share-instructions',
      'share-copy-status',
    ]) {
      expect(html).toContain(`data-testid="${id}"`);
    }
    expect(html).toContain('Viewer: read-only');
    expect(html).toContain('data-role="viewer"');
    expect(html).toContain('data-testid="share-notebook-id">nb-landing</code>');
    expect(html).toContain(handle.url);
    expect(html).toContain(`value="${viewer.token}"`);
    expect(html).toContain(viewer.expiresAt);
    expect(html).toContain('Sync drawer');
    expect(html).toContain('Bearer token');
    expect(html).toContain('shared out of band');
    expect(html).toContain('cannot upload snapshots');
    expect(html).toContain('The server never receives the passphrase or notebook plaintext');
    expect(html).not.toContain(owner.token);
    expect(html).not.toContain('innerHTML');
    expect(html).not.toContain('insertAdjacentHTML');
    expect(html).not.toContain('document.write');
    expect(html).not.toContain('eval(');
    expect(html).not.toMatch(/<script[^>]*\bsrc\s*=/i);
    expect(html).not.toMatch(/<link[^>]*\bhref\s*=\s*["']https?:/i);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
    expect(html).not.toMatch(/\son(?:click|submit|change|load|error)\s*=/i);
    expect(html).toContain('addEventListener');
    expect(html).toContain('textContent');
    expect(html).toContain('execCommand');

    const editorPage = await call(handle, editor.url);
    expect(editorPage.status).toBe(200);
    expect(editorPage.text).toContain('data-role="editor"');
    expect(editorPage.text).toContain('Editor: can read and upload encrypted snapshots');
    expect(editorPage.text).toContain('can upload new encrypted snapshots');
    expect(editorPage.text).toContain('Never expires');
    expect(editorPage.text).toContain(`value="${editor.token}"`);
    expect(editorPage.text).not.toContain(viewer.token);

    const renderable = await call(handle, '/share/definitely-not-a-share-token');
    expect(renderable.status).toBe(404);
    expect(renderable.text).toContain('data-testid="share-unavailable"');
    expect(renderable.text).toContain('data-reason="not-found"');
    expect(renderable.text).not.toContain('data-testid="share-landing"');
    expect(renderable.text).not.toContain('addEventListener');

    expect((await call(handle, viewer.url, { method: 'POST' })).status).toBe(405);
  });

  it('keeps share routes and tables absent with accounts off and preserves legacy token behavior in both modes', async () => {
    const offOpen = await extraServer('off-open', { accounts: false });
    expect((await call(offOpen, '/share/not-a-link')).status).toBe(404);
    expect((await call(offOpen, '/share')).status).toBe(404);
    expect((await call(offOpen, sharePath('demo'), { method: 'POST', body: { role: 'viewer' } })).status).toBe(404);
    expect((await call(offOpen, sharePath('demo'))).status).toBe(404);
    expect((await call(offOpen, `${sharePath('demo')}/link-id`, { method: 'DELETE' })).status).toBe(404);
    expect(
      all(offOpen.dataFile, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(
        (row) => row.name,
      ),
    ).toEqual(['snapshots']);
    expect((await call(offOpen, '/v1/notebooks/demo')).status).toBe(200);
    expect((await putSnapshot(offOpen, 'demo', undefined, 0, 'off-open-write')).status).toBe(201);
    expect((await call(offOpen, '/ui')).status).toBe(404);

    const offToken = await extraServer('off-token', { accounts: false, token: 'off-legacy-token' });
    expect((await call(offToken, '/share/not-a-link')).status).toBe(404);
    expect((await call(offToken, '/v1/notebooks/demo')).status).toBe(401);
    expect((await call(offToken, '/v1/notebooks/demo', { token: 'wrong' })).status).toBe(401);
    expect((await call(offToken, '/v1/notebooks/demo', { token: 'off-legacy-token' })).status).toBe(200);
    expect((await putSnapshot(offToken, 'demo', 'off-legacy-token', 0, 'off-token-write')).status).toBe(201);
    expect((await call(offToken, '/v1/notebooks/demo/latest', { token: 'off-legacy-token' })).body.envelope).toEqual(
      envelope('off-token-write'),
    );

    const legacy = await extraServer('legacy-accounts', {
      accounts: true,
      token: 'global-token',
      tokens: { 'team-a': ['nb-team-a'], 'team-b': ['nb-team-b'] },
    });
    const owner = await registerUser(legacy, 'legacy-owner');
    expect((await claim(legacy, owner.token, 'nb-team-a')).status).toBe(201);
    expect((await putSnapshot(legacy, 'nb-team-a', 'global-token', 0, 'legacy-global')).status).toBe(201);
    const viewer = await createShare(legacy, owner.token, 'nb-team-a', { role: 'viewer' });
    expect((await call(legacy, '/v1/notebooks/nb-team-a', { token: 'global-token' })).status).toBe(200);
    expect((await call(legacy, '/v1/notebooks/nb-team-a/latest', { token: 'team-a' })).body.envelope).toEqual(
      envelope('legacy-global'),
    );
    expect((await putSnapshot(legacy, 'nb-team-a', 'team-a', 1, 'legacy-scoped-write')).status).toBe(200);
    expect((await putSnapshot(legacy, 'nb-team-a', 'global-token', 2, 'legacy-global-write')).status).toBe(200);
    expect((await call(legacy, '/v1/notebooks/nb-team-a', { token: 'team-b' })).status).toBe(403);
    expect((await call(legacy, '/v1/notebooks/nb-team-a')).status).toBe(401);
    expect((await call(legacy, '/v1/notebooks/nb-team-a', { token: 'unknown-token' })).status).toBe(401);
    expect((await call(legacy, '/v1/notebooks/nb-team-a', { token: viewer.token })).status).toBe(200);
    expect((await putSnapshot(legacy, 'nb-team-a', viewer.token, 3, 'viewer-cannot-write')).status).toBe(403);
  });
});
