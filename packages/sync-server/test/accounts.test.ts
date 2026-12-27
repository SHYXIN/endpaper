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
  redirect?: RequestRedirect;
}

let dir: string;
let dataFile: string;
let handle: SyncServerHandle;
let extraHandles: SyncServerHandle[];

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-sync-accounts-'));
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
    redirect: options.redirect ?? 'follow',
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

async function createInvite(server: SyncServerHandle, token: string, notebookId: string, role: string) {
  const response = await call(server, `/api/notebooks/${encodeURIComponent(notebookId)}/invitations`, {
    method: 'POST',
    token,
    body: { role },
  });
  expect(response.status).toBe(201);
  return response.body;
}

async function acceptInvite(server: SyncServerHandle, token: string, code: string) {
  return call(server, `/api/invitations/${encodeURIComponent(code)}/accept`, { method: 'POST', token });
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
      deviceId: 'accounts-test-device',
      envelope: envelope(fill),
      ...(force ? { force: true } : {}),
    },
  });
}

async function listMembers(server: SyncServerHandle, notebookId: string, token: string) {
  return call(server, `/api/notebooks/${encodeURIComponent(notebookId)}/members`, { token });
}

async function joinAs(
  server: SyncServerHandle,
  ownerToken: string,
  notebookId: string,
  username: string,
  role: string,
): Promise<RegisteredUser> {
  const user = await registerUser(server, username);
  const invitation = await createInvite(server, ownerToken, notebookId, role);
  const accepted = await acceptInvite(server, user.token, invitation.code);
  expect(accepted.status).toBe(200);
  return user;
}

describe('sync server accounts and roles', () => {
  it('registers and logs in, returns me, validates input, and stores only credential hashes', async () => {
    const registration = await call(handle, '/api/register', {
      method: 'POST',
      body: { username: 'alice', password: PASSWORD },
    });
    expect(registration.status).toBe(201);
    expect(Object.keys(registration.body).sort()).toEqual(['expiresAt', 'token', 'user']);
    expect(Object.keys(registration.body.user).sort()).toEqual(['id', 'username']);
    expect(registration.body.user.username).toBe('alice');
    expect(typeof registration.body.user.id).toBe('string');
    expect(registration.body.user.id.length).toBeGreaterThan(8);
    expect(registration.body.token.length).toBeGreaterThanOrEqual(32);
    expect(Date.parse(registration.body.expiresAt) - Date.now()).toBeGreaterThan(29 * DAY);
    expect(Date.parse(registration.body.expiresAt) - Date.now()).toBeLessThanOrEqual(30 * DAY + 2000);

    const duplicate = await call(handle, '/api/register', {
      method: 'POST',
      body: { username: 'alice', password: PASSWORD },
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toBe('conflict');
    expect(duplicate.body.message).toMatch(/taken/i);

    for (const username of ['a', 'bad name', '-leading', '<script>']) {
      const response = await call(handle, '/api/register', {
        method: 'POST',
        body: { username, password: PASSWORD },
      });
      expect(response.status).toBe(400);
    }
    expect(
      (await call(handle, '/api/register', { method: 'POST', body: { username: 'short-password', password: 'short' } })).status,
    ).toBe(400);
    expect(
      (await call(handle, '/api/register', { method: 'POST', body: { username: 'number-password', password: 12345678 } })).status,
    ).toBe(400);
    expect((await call(handle, '/api/register', { method: 'POST', body: [] })).status).toBe(400);
    expect((await call(handle, '/api/register', { method: 'POST', rawBody: '{' })).status).toBe(400);
    const wrongMethod = await call(handle, '/api/register');
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('POST');

    for (const body of [
      { username: 'alice', password: 'wrong password here' },
      { username: 'nobody', password: PASSWORD },
    ]) {
      const rejected = await call(handle, '/api/login', { method: 'POST', body });
      expect(rejected.status).toBe(401);
      expect(rejected.body.error).toBe('unauthorized');
    }
    expect((await call(handle, '/api/login', { method: 'POST', body: { username: 'alice' } })).status).toBe(400);
    expect((await call(handle, '/api/login', { method: 'GET' })).status).toBe(405);

    const login = await call(handle, '/api/login', { method: 'POST', body: { username: 'alice', password: PASSWORD } });
    expect(login.status).toBe(200);
    expect(login.body.user).toEqual(registration.body.user);
    expect(login.body.token).not.toBe(registration.body.token);
    expect(Object.keys(login.body).sort()).toEqual(['expiresAt', 'token', 'user']);

    const me = await call(handle, '/api/me', { token: login.body.token });
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ user: registration.body.user, memberships: [] });
    expect((await call(handle, '/api/me', { token: registration.body.token })).status).toBe(200);
    expect((await call(handle, '/api/me')).status).toBe(401);
    expect((await call(handle, '/api/me', { token: 'not-a-session' })).status).toBe(401);

    const tables = all(
      dataFile,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).map((row) => row.name);
    expect(tables).toEqual(['invitations', 'notebook_members', 'sessions', 'share_links', 'snapshots', 'users']);

    const users = all(dataFile, 'SELECT * FROM users');
    expect(users).toHaveLength(1);
    expect(users[0].id).toBe(registration.body.user.id);
    expect(users[0].username).toBe('alice');
    expect(users[0].password_hash).toMatch(/^[0-9a-f]{128}$/);
    expect(users[0].password_salt).toMatch(/^[0-9a-f]{32}$/);
    expect(users[0].password_hash).not.toBe(PASSWORD);
    expect(users[0].password_hash).not.toContain(PASSWORD);
    expect(users[0].created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const sessions = all(dataFile, 'SELECT * FROM sessions');
    expect(sessions).toHaveLength(2);
    const hashes = new Set(sessions.map((session) => session.token_hash));
    expect(hashes.size).toBe(2);
    expect(hashes.has(sha256(registration.body.token))).toBe(true);
    expect(hashes.has(sha256(login.body.token))).toBe(true);
    expect(hashes.has(registration.body.token)).toBe(false);
    expect(hashes.has(login.body.token)).toBe(false);
    const stored = JSON.stringify({ users, sessions });
    expect(stored).not.toContain(PASSWORD);
    expect(stored).not.toContain(registration.body.token);
    expect(stored).not.toContain(login.body.token);
  });

  it('expires sessions and revokes only the session that signs out', async () => {
    const alice = await registerUser(handle, 'alice');
    const bob = await registerUser(handle, 'bob');

    expect((await call(handle, '/api/me', { token: bob.token })).status).toBe(200);
    const logout = await call(handle, '/api/logout', { method: 'POST', token: alice.token });
    expect(logout.status).toBe(200);
    expect(logout.body).toEqual({ ok: true });
    expect((await call(handle, '/api/me', { token: alice.token })).status).toBe(401);
    expect((await call(handle, '/v1/notebooks/session-nb', { token: alice.token })).status).toBe(401);
    expect((await call(handle, '/api/logout', { method: 'POST', token: alice.token })).status).toBe(401);
    expect((await call(handle, '/api/me', { token: bob.token })).status).toBe(200);

    const login = await call(handle, '/api/login', { method: 'POST', body: { username: 'alice', password: PASSWORD } });
    expect(login.status).toBe(200);
    expect(login.body.token).not.toBe(alice.token);
    expect((await call(handle, '/api/me', { token: login.body.token })).status).toBe(200);

    const past = new Date(Date.now() - 60_000).toISOString();
    expect(run(dataFile, 'UPDATE sessions SET expires_at = ? WHERE token_hash = ?', past, sha256(bob.token))).toBe(1);
    expect((await call(handle, '/api/me', { token: bob.token })).status).toBe(401);
    expect((await call(handle, '/v1/notebooks/session-nb', { token: bob.token })).status).toBe(401);

    expect((await fetch(`${handle.url}/health`)).status).toBe(200);
    expect((await call(handle, '/api/me')).status).toBe(401);
    expect((await call(handle, '/v1/notebooks/session-nb')).status).toBe(401);
    expect((await call(handle, '/v1/notebooks/session-nb', { token: 'bogus' })).status).toBe(401);
  });

  it('claims a new notebook once, returns an existing owner membership, and refuses notebooks with data', async () => {
    const alice = await registerUser(handle, 'alice');
    const bob = await registerUser(handle, 'bob');

    const first = await claim(handle, alice.token, 'nb-claim');
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ notebookId: 'nb-claim', userId: alice.id, role: 'owner' });
    expect(Number.isNaN(Date.parse(first.body.createdAt))).toBe(false);

    const repeated = await claim(handle, alice.token, 'nb-claim');
    expect(repeated.status).toBe(200);
    expect(repeated.body).toEqual(first.body);
    const aliceMe = await call(handle, '/api/me', { token: alice.token });
    expect(aliceMe.body.memberships).toEqual([{ notebookId: 'nb-claim', role: 'owner' }]);

    const bobClaim = await claim(handle, bob.token, 'nb-claim');
    expect(bobClaim.status).toBe(409);
    expect(bobClaim.body.error).toBe('conflict');
    expect(bobClaim.body.message).toMatch(/already has members/i);
    expect((await call(handle, '/api/me', { token: bob.token })).body.memberships).toEqual([]);

    expect((await call(handle, '/api/notebooks/unclaimed/claim', { method: 'POST' })).status).toBe(401);
    const badId = await claim(handle, alice.token, 'bad id');
    expect(badId.status).toBe(400);
    expect(badId.body.message).toBe('Invalid notebook id');

    const legacy = await extraServer('claim-data', { accounts: true, token: 'legacy-claim-token' });
    expect((await putSnapshot(legacy, 'nb-with-data', 'legacy-claim-token', 0, 'claim-data')).status).toBe(201);
    const carol = await registerUser(legacy, 'carol');
    const blocked = await claim(legacy, carol.token, 'nb-with-data');
    expect(blocked.status).toBe(409);
    expect(blocked.body.message).toMatch(/stored snapshots/i);
    expect(all(legacy.dataFile, 'SELECT * FROM notebook_members WHERE notebook_id = ?', 'nb-with-data')).toHaveLength(0);
  });

  it('creates role-scoped invitations, enforces single use and expiry, keeps existing roles, and lists members', async () => {
    const owner = await registerUser(handle, 'owner');
    expect((await claim(handle, owner.token, 'nb-invite')).status).toBe(201);
    const viewer = await registerUser(handle, 'viewer');
    const editor = await registerUser(handle, 'editor');
    const owner2 = await registerUser(handle, 'owner2');
    const expiredUser = await registerUser(handle, 'expired-user');
    const outsider = await registerUser(handle, 'outsider');

    const invitationPath = '/api/notebooks/nb-invite/invitations';
    expect((await call(handle, invitationPath, { method: 'POST', body: { role: 'viewer' } })).status).toBe(401);
    expect((await call(handle, invitationPath, { method: 'POST', token: outsider.token, body: { role: 'viewer' } })).status).toBe(403);
    expect((await call(handle, invitationPath, { method: 'POST', token: owner.token, body: { role: 'admin' } })).status).toBe(400);
    expect((await call(handle, invitationPath, { method: 'POST', token: owner.token, body: {} })).status).toBe(400);
    expect((await call(handle, invitationPath, { token: owner.token })).status).toBe(405);

    const viewerInvite = await createInvite(handle, owner.token, 'nb-invite', 'viewer');
    const editorInvite = await createInvite(handle, owner.token, 'nb-invite', 'editor');
    const ownerInvite = await createInvite(handle, owner.token, 'nb-invite', 'owner');
    expect(Object.keys(viewerInvite).sort()).toEqual(['code', 'expiresAt', 'id', 'role']);
    expect(viewerInvite.role).toBe('viewer');
    expect(editorInvite.role).toBe('editor');
    expect(ownerInvite.role).toBe('owner');
    const ttl = Date.parse(viewerInvite.expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(6 * DAY);
    expect(ttl).toBeLessThanOrEqual(7 * DAY + 2000);
    expect(new Set([viewerInvite.code, editorInvite.code, ownerInvite.code]).size).toBe(3);

    const storedInvites = all(dataFile, 'SELECT * FROM invitations');
    expect(storedInvites).toHaveLength(3);
    for (const invite of [viewerInvite, editorInvite, ownerInvite]) {
      const row = storedInvites.find((candidate) => candidate.id === invite.id);
      expect(row).toBeTruthy();
      expect(row.notebook_id).toBe('nb-invite');
      expect(row.role).toBe(invite.role);
      expect(row.created_by).toBe(owner.id);
      expect(row.token_hash).toBe(sha256(invite.code));
      expect(row.accepted_by).toBeNull();
      expect(row.accepted_at).toBeNull();
      expect(row.token_hash).not.toContain(invite.code);
    }
    const storedInitial = JSON.stringify(storedInvites);
    for (const invite of [viewerInvite, editorInvite, ownerInvite]) expect(storedInitial).not.toContain(invite.code);

    const unknown = await acceptInvite(handle, editor.token, 'unknown-code');
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toBe('not_found');
    expect(all(dataFile, 'SELECT * FROM notebook_members WHERE notebook_id = ?', 'nb-invite')).toHaveLength(1);

    const expiredInvite = await createInvite(handle, owner.token, 'nb-invite', 'viewer');
    expect(
      run(
        dataFile,
        'UPDATE invitations SET expires_at = ? WHERE id = ?',
        new Date(Date.now() - 60_000).toISOString(),
        expiredInvite.id,
      ),
    ).toBe(1);
    const expired = await acceptInvite(handle, expiredUser.token, expiredInvite.code);
    expect(expired.status).toBe(410);
    expect(expired.body.error).toBe('gone');
    expect(expired.body.message).toMatch(/expired/i);
    const expiredRow = all(dataFile, 'SELECT * FROM invitations WHERE id = ?', expiredInvite.id)[0];
    expect(expiredRow.accepted_at).toBeNull();
    expect(expiredRow.accepted_by).toBeNull();
    expect(all(dataFile, 'SELECT * FROM notebook_members WHERE user_id = ?', expiredUser.id)).toHaveLength(0);

    const acceptedViewer = await acceptInvite(handle, viewer.token, viewerInvite.code);
    expect(acceptedViewer.status).toBe(200);
    expect(acceptedViewer.body).toMatchObject({ notebookId: 'nb-invite', userId: viewer.id, role: 'viewer' });
    expect(Number.isNaN(Date.parse(acceptedViewer.body.createdAt))).toBe(false);

    const reused = await acceptInvite(handle, editor.token, viewerInvite.code);
    expect(reused.status).toBe(409);
    expect(reused.body.message).toMatch(/already been accepted/i);
    expect((await call(handle, '/api/me', { token: editor.token })).body.memberships).toEqual([]);

    const acceptedEditor = await acceptInvite(handle, editor.token, editorInvite.code);
    expect(acceptedEditor.status).toBe(200);
    expect(acceptedEditor.body.role).toBe('editor');
    const acceptedOwner = await acceptInvite(handle, owner2.token, ownerInvite.code);
    expect(acceptedOwner.status).toBe(200);
    expect(acceptedOwner.body.role).toBe('owner');

    const keepInvite = await createInvite(handle, owner.token, 'nb-invite', 'viewer');
    const keptRole = await acceptInvite(handle, editor.token, keepInvite.code);
    expect(keptRole.status).toBe(200);
    expect(keptRole.body.role).toBe('editor');
    const keptRow = all(dataFile, 'SELECT * FROM invitations WHERE id = ?', keepInvite.id)[0];
    expect(keptRow.accepted_by).toBe(editor.id);
    expect(keptRow.accepted_at).not.toBeNull();

    const pendingInvite = await createInvite(handle, owner.token, 'nb-invite', 'editor');
    const listed = await listMembers(handle, 'nb-invite', viewer.token);
    expect(listed.status).toBe(200);
    expect(listed.body.members).toHaveLength(4);
    const roles = Object.fromEntries(listed.body.members.map((member: any) => [member.username, member.role]));
    expect(roles).toEqual({ owner: 'owner', viewer: 'viewer', editor: 'editor', owner2: 'owner' });
    for (const member of listed.body.members) {
      expect(typeof member.userId).toBe('string');
      expect(Number.isNaN(Date.parse(member.createdAt))).toBe(false);
    }
    expect(listed.body.invitations).toHaveLength(1);
    expect(listed.body.invitations[0]).toMatchObject({
      id: pendingInvite.id,
      role: 'editor',
      createdBy: owner.id,
      createdByUsername: 'owner',
      expiresAt: pendingInvite.expiresAt,
    });
    const listedJson = JSON.stringify(listed.body);
    expect(listedJson).not.toContain(pendingInvite.code);
    expect(listedJson).not.toContain('token_hash');

    expect((await call(handle, invitationPath, { method: 'POST', token: viewer.token, body: { role: 'viewer' } })).status).toBe(403);
    expect((await listMembers(handle, 'nb-invite', outsider.token)).status).toBe(403);
    expect((await listMembers(handle, 'nb-invite', '')).status).toBe(401);

    const finalInvites = all(dataFile, 'SELECT * FROM invitations');
    for (const [invite, user] of [
      [viewerInvite, viewer],
      [editorInvite, editor],
      [ownerInvite, owner2],
      [keepInvite, editor],
    ] as Array<[any, RegisteredUser]>) {
      const row = finalInvites.find((candidate) => candidate.id === invite.id);
      expect(row.accepted_by).toBe(user.id);
      expect(row.accepted_at).not.toBeNull();
      expect(row.token_hash).toBe(sha256(invite.code));
    }
    const finalStored = JSON.stringify(finalInvites);
    for (const invite of [viewerInvite, editorInvite, ownerInvite, expiredInvite, keepInvite, pendingInvite]) {
      expect(finalStored).not.toContain(invite.code);
    }
  });

  it('updates roles, protects every last owner, allows self changes with another owner, and removes members', async () => {
    const alice = await registerUser(handle, 'alice');
    expect((await claim(handle, alice.token, 'nb-roles')).status).toBe(201);
    const bob = await joinAs(handle, alice.token, 'nb-roles', 'bob', 'viewer');
    const carol = await joinAs(handle, alice.token, 'nb-roles', 'carol', 'editor');
    const before = await listMembers(handle, 'nb-roles', alice.token);
    const bobBefore = before.body.members.find((member: any) => member.userId === bob.id);
    const bobPath = `/api/notebooks/nb-roles/members/${bob.id}`;
    const carolPath = `/api/notebooks/nb-roles/members/${carol.id}`;
    const alicePath = `/api/notebooks/nb-roles/members/${alice.id}`;

    expect((await call(handle, bobPath, { method: 'PATCH', token: alice.token, body: { role: 'admin' } })).status).toBe(400);
    expect((await call(handle, bobPath, { method: 'PATCH', token: alice.token })).status).toBe(400);
    expect((await call(handle, bobPath, { method: 'PATCH', token: bob.token, body: { role: 'editor' } })).status).toBe(403);
    expect((await call(handle, carolPath, { method: 'DELETE', token: bob.token })).status).toBe(403);
    expect((await call(handle, '/api/notebooks/nb-roles/members/not-a-user', { method: 'PATCH', token: alice.token, body: { role: 'editor' } })).status).toBe(404);

    const editor = await call(handle, bobPath, { method: 'PATCH', token: alice.token, body: { role: 'editor' } });
    expect(editor.status).toBe(200);
    expect(editor.body).toMatchObject({
      notebookId: 'nb-roles',
      userId: bob.id,
      username: 'bob',
      role: 'editor',
      createdAt: bobBefore.createdAt,
    });
    expect((await listMembers(handle, 'nb-roles', alice.token)).body.members.find((member: any) => member.userId === bob.id).role).toBe('editor');

    const demoteLast = await call(handle, alicePath, { method: 'PATCH', token: alice.token, body: { role: 'viewer' } });
    expect(demoteLast.status).toBe(409);
    expect(demoteLast.body.message).toMatch(/at least one owner/i);
    const leaveLast = await call(handle, alicePath, { method: 'DELETE', token: alice.token });
    expect(leaveLast.status).toBe(409);
    expect((await listMembers(handle, 'nb-roles', alice.token)).body.members.find((member: any) => member.userId === alice.id).role).toBe('owner');

    expect((await call(handle, bobPath, { method: 'PATCH', token: alice.token, body: { role: 'owner' } })).status).toBe(200);
    expect((await call(handle, carolPath, { method: 'PATCH', token: alice.token, body: { role: 'owner' } })).status).toBe(200);

    const selfDemote = await call(handle, alicePath, { method: 'PATCH', token: alice.token, body: { role: 'viewer' } });
    expect(selfDemote.status).toBe(200);
    expect(selfDemote.body.role).toBe('viewer');
    expect((await call(handle, '/api/me', { token: alice.token })).body.memberships).toEqual([
      { notebookId: 'nb-roles', role: 'viewer' },
    ]);
    expect((await call(handle, bobPath, { method: 'PATCH', token: alice.token, body: { role: 'viewer' } })).status).toBe(403);
    expect((await listMembers(handle, 'nb-roles', alice.token)).status).toBe(200);

    const selfLeave = await call(handle, bobPath, { method: 'DELETE', token: bob.token });
    expect(selfLeave.status).toBe(200);
    expect(selfLeave.body).toEqual({ ok: true, notebookId: 'nb-roles', userId: bob.id });
    expect((await call(handle, '/api/me', { token: bob.token })).body.memberships).toEqual([]);

    const carolDemoteLast = await call(handle, carolPath, { method: 'PATCH', token: carol.token, body: { role: 'viewer' } });
    expect(carolDemoteLast.status).toBe(409);
    const carolLeaveLast = await call(handle, carolPath, { method: 'DELETE', token: carol.token });
    expect(carolLeaveLast.status).toBe(409);
    expect((await listMembers(handle, 'nb-roles', carol.token)).body.members.map((member: any) => member.username).sort()).toEqual([
      'alice',
      'carol',
    ]);

    const removed = await call(handle, alicePath, { method: 'DELETE', token: carol.token });
    expect(removed.status).toBe(200);
    expect((await call(handle, '/api/me', { token: alice.token })).body.memberships).toEqual([]);
    expect((await listMembers(handle, 'nb-roles', alice.token)).status).toBe(403);
    expect((await call(handle, bobPath, { method: 'DELETE', token: carol.token })).status).toBe(404);

    const finalMembers = await listMembers(handle, 'nb-roles', carol.token);
    expect(finalMembers.status).toBe(200);
    expect(finalMembers.body.members.map((member: any) => ({ username: member.username, role: member.role }))).toEqual([
      { username: 'carol', role: 'owner' },
    ]);
    expect(
      all(dataFile, "SELECT * FROM notebook_members WHERE notebook_id = 'nb-roles' AND role = 'owner'"),
    ).toHaveLength(1);
  });

  it('enforces viewer reads, viewer write rejection, editor writes, and non-member rejection on v1', async () => {
    const owner = await registerUser(handle, 'owner');
    expect((await claim(handle, owner.token, 'nb-v1')).status).toBe(201);
    const viewer = await joinAs(handle, owner.token, 'nb-v1', 'viewer', 'viewer');
    const editor = await joinAs(handle, owner.token, 'nb-v1', 'editor', 'editor');
    const outsider = await registerUser(handle, 'outsider');

    expect((await putSnapshot(handle, 'nb-v1', owner.token, 0, 'first')).status).toBe(201);

    expect((await fetch(`${handle.url}/health`)).status).toBe(200);
    expect((await call(handle, '/v1/notebooks/nb-v1')).status).toBe(401);
    expect((await call(handle, '/v1/notebooks/nb-v1', { token: 'bad-token' })).status).toBe(401);

    const viewerMeta = await call(handle, '/v1/notebooks/nb-v1', { token: viewer.token });
    expect(viewerMeta.status).toBe(200);
    expect(viewerMeta.body).toMatchObject({ notebookId: 'nb-v1', revision: 1 });
    const viewerLatest = await call(handle, '/v1/notebooks/nb-v1/latest', { token: viewer.token });
    expect(viewerLatest.status).toBe(200);
    expect(viewerLatest.body.envelope).toEqual(envelope('first'));
    const viewerOld = await call(handle, '/v1/notebooks/nb-v1/revisions/1', { token: viewer.token });
    expect(viewerOld.status).toBe(200);
    expect(viewerOld.body.envelope).toEqual(envelope('first'));

    for (const [pathname, init] of [
      ['/v1/notebooks/nb-v1', { method: 'PUT' }],
      ['/v1/notebooks/nb-v1/latest', {}],
      ['/v1/notebooks/nb-v1/revisions/1', {}],
    ] as Array<[string, CallOptions]>) {
      expect((await call(handle, pathname, { ...init, token: outsider.token })).status).toBe(403);
    }
    expect((await call(handle, '/v1/notebooks/nb-v1', { method: 'PUT', token: outsider.token, body: { baseRevision: 1, deviceId: 'outsider', envelope: envelope('outsider') } })).status).toBe(403);

    const viewerPut = await putSnapshot(handle, 'nb-v1', viewer.token, 1, 'viewer-write');
    expect(viewerPut.status).toBe(403);
    expect(viewerPut.body.error).toBe('forbidden');
    expect((await call(handle, '/v1/notebooks/nb-v1', { token: viewer.token })).body.revision).toBe(1);
    expect((await putSnapshot(handle, 'nb-v1', viewer.token, 0, 'viewer-forced', true)).status).toBe(403);
    expect((await call(handle, '/v1/notebooks/nb-v1/latest', { token: viewer.token })).body.envelope).toEqual(envelope('first'));

    expect((await call(handle, '/v1/notebooks/nb-v1', { token: editor.token })).status).toBe(200);
    const editorPut = await putSnapshot(handle, 'nb-v1', editor.token, 1, 'editor-write');
    expect(editorPut.status).toBe(200);
    expect(editorPut.body.revision).toBe(2);
    expect((await call(handle, '/v1/notebooks/nb-v1/latest', { token: viewer.token })).body.envelope).toEqual(envelope('editor-write'));

    const ownerPut = await putSnapshot(handle, 'nb-v1', owner.token, 2, 'owner-write');
    expect(ownerPut.status).toBe(200);
    expect(ownerPut.body.revision).toBe(3);
    expect((await call(handle, '/v1/notebooks/nb-v1/latest', { token: editor.token })).body.envelope).toEqual(envelope('owner-write'));
  });

  it('keeps global and scoped legacy tokens working with accounts enabled, independent of memberships', async () => {
    const legacy = await extraServer('legacy-accounts', {
      accounts: true,
      token: 'global-token',
      tokens: { 'team-a': ['nb-a'], 'team-b': ['nb-b'] },
    });
    const member = await registerUser(legacy, 'member');

    expect((await putSnapshot(legacy, 'nb-a', 'global-token', 0, 'global-a')).status).toBe(201);
    expect((await putSnapshot(legacy, 'nb-b', 'global-token', 0, 'global-b')).status).toBe(201);
    expect((await call(legacy, '/v1/notebooks/nb-a', { token: 'global-token' })).status).toBe(200);

    const scopedRead = await call(legacy, '/v1/notebooks/nb-a/latest', { token: 'team-a' });
    expect(scopedRead.status).toBe(200);
    expect(scopedRead.body.envelope).toEqual(envelope('global-a'));
    const scopedPut = await putSnapshot(legacy, 'nb-a', 'team-a', 1, 'team-a-write');
    expect(scopedPut.status).toBe(200);
    expect(scopedPut.body.revision).toBe(2);

    expect((await call(legacy, '/v1/notebooks/nb-b', { token: 'team-a' })).status).toBe(403);
    expect((await putSnapshot(legacy, 'nb-b', 'team-a', 1, 'cross-scope')).status).toBe(403);
    expect((await call(legacy, '/v1/notebooks/nb-a')).status).toBe(401);
    expect((await call(legacy, '/v1/notebooks/nb-a', { token: 'unknown-token' })).status).toBe(401);

    expect((await call(legacy, '/api/me', { token: member.token })).body.memberships).toEqual([]);
    expect((await call(legacy, '/v1/notebooks/nb-a', { token: member.token })).status).toBe(403);

    const own = await claim(legacy, member.token, 'nb-own');
    expect(own.status).toBe(201);
    expect((await call(legacy, '/v1/notebooks/nb-own', { token: member.token })).status).toBe(200);
    expect((await putSnapshot(legacy, 'nb-own', member.token, 0, 'member-own')).status).toBe(201);

    expect((await call(legacy, '/v1/notebooks/nb-own', { token: 'team-a' })).status).toBe(403);
    expect((await call(legacy, '/v1/notebooks/nb-own', { token: 'global-token' })).status).toBe(200);
    expect((await putSnapshot(legacy, 'nb-own', 'global-token', 1, 'global-own')).status).toBe(200);
    expect((await call(legacy, '/api/me', { token: member.token })).body.memberships).toEqual([
      { notebookId: 'nb-own', role: 'owner' },
    ]);
  });

  it('keeps accounts off behavior, schema, and endpoints unchanged', async () => {
    const offToken = await extraServer('off-token', { token: 'secret' });
    expect((await call(offToken, '/ui')).status).toBe(404);
    expect((await call(offToken, '/ui')).body.message).toMatch(/accounts are not enabled/i);
    expect((await call(offToken, '/api/register', { method: 'POST', body: { username: 'alice', password: PASSWORD } })).status).toBe(404);
    expect((await call(offToken, '/api/me')).status).toBe(404);
    expect((await call(offToken, '/v1/notebooks/demo')).status).toBe(401);
    expect((await call(offToken, '/v1/notebooks/demo', { token: 'wrong' })).status).toBe(401);
    expect((await call(offToken, '/v1/notebooks/demo', { token: 'secret' })).status).toBe(200);
    expect((await call(offToken, '/')).status).toBe(404);

    const offOpen = await extraServer('off-open', { accounts: false });
    expect((await call(offOpen, '/v1/notebooks/demo')).status).toBe(200);
    expect((await putSnapshot(offOpen, 'demo', undefined, 0, 'open-write')).status).toBe(201);
    expect((await call(offOpen, '/v1/notebooks/demo/latest')).body.envelope).toEqual(envelope('open-write'));
    expect((await call(offOpen, '/ui')).status).toBe(404);
    expect((await call(offOpen, '/api/me')).status).toBe(404);
    expect((await call(offOpen, '/api/register', { method: 'POST', body: { username: 'alice', password: PASSWORD } })).status).toBe(404);
    const tables = all(
      offOpen.dataFile,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).map((row) => row.name);
    expect(tables).toEqual(['snapshots']);
  });

  it('serves a self-contained accounts UI with the required forms, labels, and test ids', async () => {
    const response = await call(handle, '/ui');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const csp = response.headers.get('content-security-policy');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    const html = response.text;

    const ids = [
      'accounts-error',
      'accounts-status',
      'signed-out',
      'register-form',
      'register-username',
      'register-password',
      'register-submit',
      'login-form',
      'login-username',
      'login-password',
      'login-submit',
      'accounts-workspace',
      'signed-in-username',
      'session-token',
      'session-token-copy',
      'logout',
      'notebooks-list',
      'notebooks-empty',
      'claim-form',
      'claim-notebook-id',
      'claim-submit',
      'accept-form',
      'invite-accept-code',
      'invite-accept-submit',
      'notebook-empty',
      'notebook-panel',
      'members-title',
      'selected-notebook-id',
      'members-loading',
      'members-empty',
      'member-list',
      'invite-panel',
      'invite-form',
      'invite-role',
      'invite-create',
      'invite-result',
      'invite-expires',
      'invite-code',
      'invite-copy',
      'share-links-panel',
      'share-link-form',
      'share-link-role',
      'share-link-expires',
      'share-link-create',
      'share-link-result',
      'share-link-created-status',
      'share-link-url',
      'share-link-copy',
      'share-link-loading',
      'share-link-empty',
      'share-link-list',
    ];
    for (const id of ids) expect(html).toContain(`data-testid="${id}"`);
    for (const prefix of [
      "'notebook-open-'",
      "'notebook-role-'",
      "'member-row-'",
      "'member-name-'",
      "'member-save-'",
      "'member-remove-'",
      "'member-role-'",
      "'share-link-row-'",
      "'share-link-revoke-'",
    ]) {
      expect(html).toContain(prefix);
    }
    for (const label of [
      'Create an account',
      'Sign in',
      'Claim a notebook',
      'Accept an invitation',
      'Invite someone',
      'Members',
      'Invitation code',
      'Session token',
      'Copy token',
      'Copy invitation code',
      'Sign out',
      'Share links',
      'Create share link',
      'Copy link',
      'Existing links',
      'Viewer: read-only',
      'Editor: can edit',
    ]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('End-to-end encryption (E2EE) is unchanged.');
    expect(html).toContain('Passphrases are shared out of band');
    expect(html).toContain('only gate who can fetch or submit ciphertext');
    expect(html).not.toMatch(/<script[^>]*\bsrc\s*=/i);
    expect(html).not.toMatch(/<link[^>]*\bhref\s*=\s*["']https?:/i);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
    expect(html).not.toMatch(/\son(?:click|submit|change|load|error)\s*=/i);
    expect(html).not.toContain('innerHTML');
    expect(html).not.toContain('insertAdjacentHTML');
    expect(html).not.toContain('document.write');
    expect(html).toContain('addEventListener');

    const root = await call(handle, '/', { redirect: 'manual' });
    expect(root.status).toBe(302);
    expect(root.headers.get('location')).toBe('/ui');
  });
});
