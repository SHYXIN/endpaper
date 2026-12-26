import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSyncServer, type SyncServerHandle } from '../src/server.js';

const envelope = (fill: string) => ({ v: 1, alg: 'aes-256-gcm', iv: 'aXY=', tag: 'dGFn', data: Buffer.from(fill).toString('base64') });

let dir: string;
let dataFile: string;
let handle: SyncServerHandle;

async function call(pathname: string, init: RequestInit = {}, auth = 'secret') {
  return fetch(`${handle.url}${pathname}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      ...(init.headers ?? {}),
    },
  });
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'endpaper-sync-server-'));
  dataFile = path.join(dir, 'sync.sqlite');
  handle = await createSyncServer({ dataFile, token: 'secret', port: 0 });
});

afterEach(async () => {
  await handle.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('sync server', () => {
  it('serves health, requires the bearer token, and reports revision 0 for an empty notebook', async () => {
    const health = await fetch(`${handle.url}/health`);
    expect(health.status).toBe(200);
    expect((await health.json()).service).toBe('endpaper-sync');

    expect((await call('/v1/notebooks/demo', {}, '')).status).toBe(401);
    expect((await call('/v1/notebooks/demo', {}, 'wrong')).status).toBe(401);
    const meta = await call('/v1/notebooks/demo');
    expect(meta.status).toBe(200);
    expect(await meta.json()).toEqual({ notebookId: 'demo', revision: 0 });
    expect((await call('/v1/notebooks/bad id')).status).toBe(400);
    expect((await call('/v1/notebooks/demo/latest')).status).toBe(404);
  });

  it('stores only validated envelopes, enforces optimistic concurrency, and supports forced writes', async () => {
    const put = (body: Record<string, unknown>) => call('/v1/notebooks/demo', { method: 'PUT', body: JSON.stringify(body) });
    const first = await put({ baseRevision: 0, deviceId: 'device-a', envelope: envelope('first') });
    expect(first.status).toBe(201);
    expect((await first.json()).revision).toBe(1);

    const stale = await put({ baseRevision: 0, deviceId: 'device-b', envelope: envelope('stale') });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: 'conflict', currentRevision: 1 });

    const second = await put({ baseRevision: 1, deviceId: 'device-b', envelope: envelope('second') });
    expect(second.status).toBe(200);
    expect((await second.json()).revision).toBe(2);
    const forced = await put({ baseRevision: 0, deviceId: 'device-c', envelope: envelope('forced'), force: true });
    expect((await forced.json()).revision).toBe(3);

    const latest = await call('/v1/notebooks/demo/latest');
    const latestBody = await latest.json();
    expect(latestBody).toMatchObject({ notebookId: 'demo', revision: 3, deviceId: 'device-c' });
    expect(latestBody.envelope).toEqual(envelope('forced'));
    const meta = await (await call('/v1/notebooks/demo')).json();
    expect(meta).toMatchObject({ revision: 3, deviceId: 'device-c' });
    const oldRevision = await call('/v1/notebooks/demo/revisions/1');
    expect(oldRevision.status).toBe(200);
    const oldBody = await oldRevision.json();
    expect(oldBody).toMatchObject({ revision: 1, deviceId: 'device-a' });
    expect(oldBody.envelope).toEqual(envelope('first'));
    expect((await call('/v1/notebooks/demo/revisions/99')).status).toBe(404);
    expect((await call('/v1/notebooks/demo/revisions/1', {}, '')).status).toBe(401);

    expect((await put({ baseRevision: 3, deviceId: 'a', envelope: { hello: 'plain' } })).status).toBe(400);
    expect((await put({ baseRevision: -1, deviceId: 'a', envelope: envelope('x') })).status).toBe(400);
    expect((await put({ baseRevision: 3, deviceId: '', envelope: envelope('x') })).status).toBe(400);
    expect((await call('/v1/notebooks/demo', { method: 'DELETE' })).status).toBe(405);
  });

  it('keeps snapshots after restart and never needs to decrypt them', async () => {
    await call('/v1/notebooks/demo', {
      method: 'PUT',
      body: JSON.stringify({ baseRevision: 0, deviceId: 'device-a', envelope: envelope('opaque') }),
    });
    await handle.close();
    handle = await createSyncServer({ dataFile, token: 'secret', port: 0 });
    const latest = await (await call('/v1/notebooks/demo/latest')).json();
    expect(latest.revision).toBe(1);
    expect(latest.envelope.data).toBe(envelope('opaque').data);
  });
});
