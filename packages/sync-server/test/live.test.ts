import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSyncServer, type SyncServerHandle } from '../src/server.js';

const envelope = (fill: string) => ({
  v: 1,
  alg: 'aes-256-gcm',
  iv: 'aXY=',
  tag: 'dGFn',
  data: Buffer.from(fill).toString('base64'),
});

interface OpenEvents {
  status: number;
  contentType: string;
  text: () => string;
  waitFor: (predicate: (text: string) => boolean, message: string, timeoutMs?: number) => Promise<void>;
  close: () => Promise<void>;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function openEvents(url: string, token?: string): Promise<OpenEvents> {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: {
      accept: 'text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    signal: controller.signal,
  });
  const contentType = response.headers.get('content-type') ?? '';
  const contentTypeForAssertions = contentType;
  let text = '';
  let streamError: unknown = null;
  const reader = response.body?.getReader() ?? null;
  const loop = (async () => {
    if (!reader) return;
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      if (!controller.signal.aborted) streamError = error;
    }
  })();
  return {
    status: response.status,
    contentType: contentTypeForAssertions,
    text: () => text,
    waitFor: async (predicate, message, timeoutMs = 3000) => {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        if (streamError) throw streamError;
        if (predicate(text)) return;
        await delay(10);
      }
      throw new Error(`${message} (saw ${JSON.stringify(text.slice(-200))})`);
    },
    close: async () => {
      controller.abort();
      try {
        await reader?.cancel();
      } catch {
        // the stream may already be aborted
      }
      try {
        await loop;
      } catch {
        // abort errors are expected during cleanup
      }
    },
  };
}

let dir: string;
let dataFile: string;
let handle: SyncServerHandle;
const extraServers: SyncServerHandle[] = [];

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-live-'));
  dataFile = path.join(dir, 'sync.sqlite');
  handle = await createSyncServer({ dataFile, token: 'secret', port: 0, heartbeatMs: 25 });
});

afterEach(async () => {
  for (const server of extraServers.splice(0)) {
    try {
      await server.close();
    } catch {
      // ignore cleanup errors
    }
  }
  await handle.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('live revision events (SSE)', () => {
  it('requires the normal bearer auth, sends only revision numbers, and broadcasts after each PUT', async () => {
    const url = `${handle.url}/v1/notebooks/demo/events`;
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);

    const client = await openEvents(url, 'secret');
    try {
      expect(client.status).toBe(200);
      expect(client.contentType).toContain('text/event-stream');
      await client.waitFor(
        (text) => text.includes('event: revision\ndata: {"revision":0}\n\n'),
        'initial revision 0 event was missing',
      );
      expect(client.text()).not.toContain('token');
      expect(client.text()).not.toContain('envelope');

      const put = await fetch(`${handle.url}/v1/notebooks/demo`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
        body: JSON.stringify({ baseRevision: 0, deviceId: 'live-device', envelope: envelope('SSE-SECRET-FILL') }),
      });
      expect(put.status).toBe(201);
      await client.waitFor((text) => text.includes('data: {"revision":1}\n'), 'PUT did not broadcast revision 1');
      await client.waitFor((text) => text.includes(': keepalive\n\n'), 'heartbeat comment was missing');

      const eventText = client.text();
      expect(eventText).not.toContain('SSE-SECRET-FILL');
      expect(eventText).not.toContain(envelope('SSE-SECRET-FILL').data);
      expect(eventText).not.toContain('aes-256-gcm');
      expect(eventText).not.toContain('envelope');
      const dataLines = eventText
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
      expect(dataLines.length).toBeGreaterThanOrEqual(2);
      for (const payload of dataLines) {
        expect(Object.keys(payload)).toEqual(['revision']);
        expect(Number.isInteger(payload.revision)).toBe(true);
      }
      expect(dataLines.map((payload) => payload.revision)).toEqual([0, 1]);

      // A non-GET request on the subscription route returns 405 after auth.
      const wrongMethod = await fetch(`${handle.url}/v1/notebooks/demo/events`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
      });
      expect(wrongMethod.status).toBe(405);
    } finally {
      await client.close();
    }

    // The server keeps working after a client disconnects.
    const afterDisconnect = await openEvents(url, 'secret');
    try {
      await afterDisconnect.waitFor((text) => text.includes('data: {"revision":1}\n'), 'server lost its state after disconnect');
    } finally {
      await afterDisconnect.close();
    }
  });

  it('is scoped by legacy token and notebook id', async () => {
    const scoped = await createSyncServer({
      dataFile: path.join(dir, 'scoped.sqlite'),
      port: 0,
      token: 'global',
      tokens: { 'team-a': ['nb-a'], 'team-b': ['nb-b'] },
    });
    extraServers.push(scoped);
    const openFor = async (notebookId: string, token?: string) => openEvents(`${scoped.url}/v1/notebooks/${notebookId}/events`, token);

    expect((await openFor('nb-a')).status).toBe(401);
    expect((await openFor('nb-a', 'unknown')).status).toBe(401);
    expect((await openFor('nb-a', 'team-b')).status).toBe(403);

    const allowed = await openFor('nb-a', 'team-a');
    try {
      expect(allowed.status).toBe(200);
      await allowed.waitFor((text) => text.includes('data: {"revision":0}\n'), 'scoped token did not receive initial revision');
    } finally {
      await allowed.close();
    }

    const global = await openFor('nb-b', 'global');
    try {
      expect(global.status).toBe(200);
      await global.waitFor((text) => text.includes('data: {"revision":0}\n'), 'global token did not receive initial revision');
    } finally {
      await global.close();
    }
  });

  it('closes open event streams promptly when the server closes', async () => {
    const closing = await createSyncServer({
      dataFile: path.join(dir, 'closing.sqlite'),
      token: 'secret',
      port: 0,
      heartbeatMs: 25,
    });
    extraServers.push(closing);
    const client = await openEvents(`${closing.url}/v1/notebooks/closing-nb/events`, 'secret');
    await client.waitFor((text) => text.includes('data: {"revision":0}\n'), 'initial event missing before close');
    const outcome = await Promise.race([
      closing.close().then(() => 'closed'),
      delay(1500).then(() => 'timeout'),
    ]);
    expect(outcome).toBe('closed');
    await client.close();
  });

  it('reuses session roles, invitations and share tokens for event subscriptions', async () => {
    const accounts = await createSyncServer({
      dataFile: path.join(dir, 'accounts.sqlite'),
      port: 0,
      accounts: true,
      heartbeatMs: 25,
      tokens: { 'scoped-for-live': ['live-nb'], 'scoped-elsewhere': ['other-nb'] },
    });
    extraServers.push(accounts);
    const clients: OpenEvents[] = [];

    const api = async (
      pathname: string,
      options: { method?: string; token?: string; body?: unknown } = {},
    ): Promise<{ status: number; body: any; text: string }> => {
      const response = await fetch(`${accounts.url}${pathname}`, {
        method: options.method ?? 'GET',
        headers: {
          ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      const text = await response.text();
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      return { status: response.status, body, text };
    };

    const register = async (username: string) => {
      const response = await api('/api/register', {
        method: 'POST',
        body: { username, password: 'live account password 123' },
      });
      expect(response.status, response.text).toBe(201);
      return response.body as { user: { id: string; username: string }; token: string };
    };

    const owner = await register('live-owner');
    const editor = await register('live-editor');
    const viewer = await register('live-viewer');
    const outsider = await register('live-outsider');

    const claimed = await api('/api/notebooks/live-nb/claim', { method: 'POST', token: owner.token });
    expect(claimed.status, claimed.text).toBe(201);
    const editorInvite = await api('/api/notebooks/live-nb/invitations', {
      method: 'POST',
      token: owner.token,
      body: { role: 'editor' },
    });
    expect(editorInvite.status, editorInvite.text).toBe(201);
    expect(
      (await api(`/api/invitations/${editorInvite.body.code}/accept`, { method: 'POST', token: editor.token })).status,
    ).toBe(200);
    const viewerInvite = await api('/api/notebooks/live-nb/invitations', {
      method: 'POST',
      token: owner.token,
      body: { role: 'viewer' },
    });
    expect(viewerInvite.status, viewerInvite.text).toBe(201);
    expect(
      (await api(`/api/invitations/${viewerInvite.body.code}/accept`, { method: 'POST', token: viewer.token })).status,
    ).toBe(200);

    const eventsUrl = `${accounts.url}/v1/notebooks/live-nb/events`;
    const open = async (token?: string, url = eventsUrl) => {
      const client = await openEvents(url, token);
      clients.push(client);
      return client;
    };

    try {
      expect((await open()).status).toBe(401);
      expect((await open('not-a-token')).status).toBe(401);
      const outsiderClient = await open(outsider.token);
      expect(outsiderClient.status).toBe(403);

      const ownerClient = await open(owner.token);
      const editorClient = await open(editor.token);
      const viewerClient = await open(viewer.token);
      const scopedClient = await open('scoped-for-live');
      const wrongScope = await open('scoped-elsewhere');
      expect(ownerClient.status).toBe(200);
      expect(editorClient.status).toBe(200);
      expect(viewerClient.status).toBe(200);
      expect(scopedClient.status).toBe(200);
      expect(wrongScope.status).toBe(403);
      for (const client of [ownerClient, editorClient, viewerClient, scopedClient]) {
        await client.waitFor(
          (text) => text.includes('event: revision\ndata: {"revision":0}\n\n'),
          'connected member did not receive the initial revision',
        );
      }

      const putEnvelope = (baseRevision: number) => ({
        baseRevision,
        deviceId: 'accounts-live-device',
        envelope: envelope(`ACCOUNTS-SSE-SECRET-${baseRevision}`),
      });
      const viewerPut = await api('/v1/notebooks/live-nb', {
        method: 'PUT',
        token: viewer.token,
        body: putEnvelope(0),
      });
      expect(viewerPut.status).toBe(403);
      expect((await api('/v1/notebooks/live-nb', { token: viewer.token })).body.revision).toBe(0);

      const editorPut = await api('/v1/notebooks/live-nb', { method: 'PUT', token: editor.token, body: putEnvelope(0) });
      expect(editorPut.status, editorPut.text).toBe(201);
      expect(editorPut.body.revision).toBe(1);
      for (const client of [ownerClient, editorClient, viewerClient, scopedClient]) {
        await client.waitFor(
          (text) => text.includes('data: {"revision":1}\n'),
          'editor PUT did not notify every allowed subscriber',
        );
      }
      for (const client of [ownerClient, editorClient, viewerClient]) {
        expect(client.text()).not.toContain('ACCOUNTS-SSE-SECRET');
        expect(client.text()).not.toContain('aes-256-gcm');
      }

      const share = await api('/api/notebooks/live-nb/share-links', {
        method: 'POST',
        token: owner.token,
        body: { role: 'viewer' },
      });
      expect(share.status, share.text).toBe(201);
      const shareClient = await open(share.body.token);
      expect(shareClient.status).toBe(200);
      await shareClient.waitFor(
        (text) => text.includes('data: {"revision":1}\n'),
        'share viewer did not receive the current revision on connect',
      );
      const sharePut = await api('/v1/notebooks/live-nb', {
        method: 'PUT',
        token: share.body.token,
        body: putEnvelope(1),
      });
      expect(sharePut.status).toBe(403);
      const shareOtherNotebook = await open(share.body.token, `${accounts.url}/v1/notebooks/other-nb/events`);
      expect(shareOtherNotebook.status).toBe(403);

      // A session token is still fine for a notebook it belongs to after the viewer stream opened.
      expect((await api('/v1/notebooks/live-nb', { token: owner.token })).body.revision).toBe(1);
      expect((await api('/api/me', { token: share.body.token })).status).toBe(401);
    } finally {
      for (const client of clients.splice(0)) {
        try {
          await client.close();
        } catch {
          // ignore cleanup errors
        }
      }
    }
  });
});
