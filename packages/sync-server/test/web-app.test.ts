import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deriveSyncKey, encryptSnapshot, type SyncSnapshotData } from '@endpaper/core';
import { createSyncServer, type SyncServerHandle } from '../src/server.js';
import {
  SnapshotDecryptError,
  SnapshotFormatError,
  decryptSnapshotInBrowser,
  deriveSyncKeyBase64,
  deriveSyncKeyBytes,
} from '../src/web/crypto.js';

const handles: SyncServerHandle[] = [];
const dirs: string[] = [];

async function startServer(options: { accounts?: boolean; token?: string } = {}): Promise<SyncServerHandle> {
  const dir = mkdtempSync(path.join(tmpdir(), 'endpaper-web-app-'));
  dirs.push(dir);
  const handle = await createSyncServer({
    dataFile: path.join(dir, 'sync.sqlite'),
    port: 0,
    ...options,
  });
  handles.push(handle);
  return handle;
}

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('web client (/app)', () => {
  it('serves the shell without auth with accounts on and off and keeps existing routes intact', async () => {
    const legacy = await startServer({ token: 'secret' });
    const htmlResponse = await fetch(`${legacy.url}/app`);
    expect(htmlResponse.status).toBe(200);
    expect(htmlResponse.headers.get('content-type')).toContain('text/html');
    expect(htmlResponse.headers.get('cache-control')).toBe('no-store');
    const html = await htmlResponse.text();
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">');
    expect(html).toContain('<link rel="manifest" href="/app/manifest.webmanifest">');
    expect(html).toContain('<meta name="theme-color" content="#2b241c">');
    expect(html).toContain('<script type="module" src="/app/app.js"></script>');
    expect(html).toContain('<link rel="stylesheet" href="/app/app.css">');
    expect(html).toContain('<div id="web-root"></div>');
    expect(html).not.toMatch(/<[^>]+\son[a-z]+\s*=/i);
    expect(await (await fetch(`${legacy.url}/app/`)).text()).toBe(html);

    const csp = htmlResponse.headers.get('content-security-policy') ?? '';
    for (const directive of [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "manifest-src 'self'",
      "worker-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ]) {
      expect(csp).toContain(directive);
    }
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
    expect(htmlResponse.headers.get('referrer-policy')).toBe('no-referrer');
    expect(htmlResponse.headers.get('x-content-type-options')).toBe('nosniff');
    expect(htmlResponse.headers.get('x-frame-options')).toBe('DENY');

    expect((await fetch(`${legacy.url}/app`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${legacy.url}/app/not-an-asset`)).status).toBe(404);
    expect((await fetch(`${legacy.url}/app/app.js`)).status).toBe(200);

    // Accounts off keeps /ui, /api and /share unavailable and /v1 protected by its legacy token.
    expect((await fetch(`${legacy.url}/ui`)).status).toBe(404);
    expect((await fetch(`${legacy.url}/api/me`)).status).toBe(404);
    expect((await fetch(`${legacy.url}/share/nope`)).status).toBe(404);
    expect((await fetch(`${legacy.url}/v1/notebooks/demo`)).status).toBe(401);

    const accounts = await startServer({ accounts: true });
    expect((await fetch(`${accounts.url}/app`)).status).toBe(200);
    expect((await fetch(`${accounts.url}/app/`)).status).toBe(200);
    expect((await fetch(`${accounts.url}/app/app.css`)).status).toBe(200);
    expect((await fetch(`${accounts.url}/ui`)).status).toBe(200);
    expect((await fetch(`${accounts.url}/api/me`)).status).toBe(401);
    expect((await fetch(`${accounts.url}/v1/notebooks/demo`)).status).toBe(401);
    const root = await fetch(`${accounts.url}/`, { redirect: 'manual' });
    expect(root.status).toBe(302);
    expect(root.headers.get('location')).toBe('/ui');
  });

  it('serves cacheable manifest and icon, private shell assets with no-store, and no external references', async () => {
    const server = await startServer();
    const shell = await (await fetch(`${server.url}/app/`)).text();
    const jsResponse = await fetch(`${server.url}/app/app.js`);
    const cssResponse = await fetch(`${server.url}/app/app.css`);
    const swResponse = await fetch(`${server.url}/app/sw.js`);
    const manifestResponse = await fetch(`${server.url}/app/manifest.webmanifest`);
    const iconResponse = await fetch(`${server.url}/app/icon.svg`);

    expect(jsResponse.headers.get('content-type')).toContain('text/javascript');
    expect(cssResponse.headers.get('content-type')).toContain('text/css');
    expect(swResponse.headers.get('content-type')).toContain('text/javascript');
    expect(swResponse.headers.get('service-worker-allowed')).toBe('/app/');
    expect(manifestResponse.headers.get('content-type')).toContain('application/manifest+json');
    expect(iconResponse.headers.get('content-type')).toContain('image/svg+xml');

    for (const response of [jsResponse, cssResponse, swResponse]) {
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    for (const response of [manifestResponse, iconResponse]) {
      const cacheControl = response.headers.get('cache-control') ?? '';
      expect(cacheControl).toContain('public');
      expect(cacheControl).toMatch(/max-age=\d+/);
    }

    const js = await jsResponse.text();
    const css = await cssResponse.text();
    const sw = await swResponse.text();
    const manifest = JSON.parse(await manifestResponse.text()) as Record<string, unknown>;
    const icon = await iconResponse.text();

    expect(manifest).toMatchObject({
      name: 'Endpaper Web',
      short_name: 'Endpaper',
      start_url: '/app/',
      scope: '/app/',
      display: 'standalone',
      theme_color: '#2b241c',
      background_color: '#f3ede1',
    });
    expect(manifest.icons).toEqual([
      { src: '/app/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    ]);
    expect(icon).toContain('<svg');
    expect(js.length).toBeGreaterThan(10000);
    expect(css).toContain('.web-app');
    expect(js).toContain('web-unlock');
    expect(js).not.toMatch(/node:|require\(['"](?:node:)?(?:fs|path|http|crypto|zlib)/);
    for (const asset of [shell, js, css, sw, JSON.stringify(manifest)]) {
      expect(asset).not.toMatch(/https?:\/\//i);
    }
    expect(icon).not.toMatch(/<script|<link|@import|url\(\s*["']?https?:/i);
  });

  it('caches only the app shell in the service worker and never touches /v1 or notebook data', async () => {
    const server = await startServer();
    const sw = await (await fetch(`${server.url}/app/sw.js`)).text();
    const shellMatch = sw.match(/const SHELL_URLS = (\[[^\]]*\]);/);
    expect(shellMatch).not.toBeNull();
    const shellUrls = JSON.parse(shellMatch![1].replace(/'/g, '"')) as string[];
    expect(shellUrls).toEqual([
      '/app/',
      '/app/app.js',
      '/app/app.css',
      '/app/manifest.webmanifest',
      '/app/icon.svg',
    ]);
    expect(shellUrls.every((url) => url.startsWith('/app/'))).toBe(true);

    expect(sw).not.toMatch(/\/v1\b/i);
    expect(sw).not.toMatch(/\/api\b/i);
    expect(sw).not.toMatch(/notebooks|latest|events|revisions/i);
    expect(sw).not.toMatch(/localStorage|sessionStorage|indexedDB/);
    expect(sw).not.toMatch(/decrypt|passphrase/i);
    expect(sw).toContain('if (!STATIC_URLS.has(url.pathname)) return;');
    expect(sw).toContain("if (url.origin !== self.location.origin) return;");
    expect(sw).toContain("if (url.pathname === '/app' || url.pathname === '/app/')");
    expect(sw).toContain('event.respondWith(networkFirst(');
    expect(sw).not.toContain('cache.put(request');
  });

  it('derives the same key as Node and decrypts a real encrypted snapshot entirely in the browser path', async () => {
    const passphrase = 'correct horse battery staple';
    const notebookId = 'web-compat-notebook';
    expect(deriveSyncKeyBase64(passphrase, notebookId)).toBe(deriveSyncKey(passphrase, notebookId));
    const key = deriveSyncKeyBytes(passphrase, notebookId);
    expect(key).toHaveLength(32);

    const snapshot: SyncSnapshotData = {
      format: 'endpaper-sync-snapshot',
      version: 1,
      notebookId,
      tags: [
        {
          name: 'book',
          icon: 'book',
          color: 'green',
          fields: [
            { key: 'author', label: 'Author', type: 'text', default: '' },
            { key: 'rating', label: 'Rating', type: 'rating', default: 0 },
          ],
        },
      ],
      pages: [{ id: 'page-1', title: 'Café notes ☕', position: 0, parentId: null }],
      blocks: [
        { id: 'block-1', parentId: 'page-1', position: 0, kind: 'paragraph', text: 'Learning 日本語 with élan', tag: null },
        { id: 'book-1', parentId: 'page-1', position: 1, kind: 'bullet', text: 'Dune', tag: 'book' },
      ],
      entities: [{ id: 'book-1', tag: 'book', fields: { author: 'Frank Herbert', rating: 5 } }],
      opLog: [],
      connections: [],
      comments: [{ id: 'comment-1', pageId: 'page-1', author: 'Ada', body: 'Read this twice.', createdAt: '2026-12-27T10:00:00.000Z' }],
    };

    const envelope = encryptSnapshot(snapshot, deriveSyncKey(passphrase, notebookId), notebookId);
    const decrypted = await decryptSnapshotInBrowser(envelope, key, notebookId);
    expect(decrypted).toEqual(snapshot);

    const { comments: _comments, ...withoutComments } = snapshot;
    const legacyEnvelope = encryptSnapshot(withoutComments as SyncSnapshotData, deriveSyncKey(passphrase, notebookId), notebookId);
    const legacyDecrypted = await decryptSnapshotInBrowser(legacyEnvelope, key, notebookId);
    expect(legacyDecrypted.comments).toEqual([]);
    expect(legacyDecrypted.pages[0].title).toBe('Café notes ☕');

    await expect(
      decryptSnapshotInBrowser(envelope, deriveSyncKeyBytes('wrong passphrase', notebookId), notebookId),
    ).rejects.toThrow(SnapshotDecryptError);
    await expect(
      decryptSnapshotInBrowser(envelope, deriveSyncKeyBytes('wrong passphrase', notebookId), notebookId),
    ).rejects.toThrow('Check the passphrase and notebook id');

    const otherNotebook = 'another-notebook-id';
    await expect(
      decryptSnapshotInBrowser(envelope, deriveSyncKeyBytes(passphrase, otherNotebook), otherNotebook),
    ).rejects.toThrow(/Could not decrypt the snapshot/);

    await expect(decryptSnapshotInBrowser({ ...envelope, tag: '' }, key, notebookId)).rejects.toThrow(SnapshotFormatError);
    await expect(decryptSnapshotInBrowser(null, key, notebookId)).rejects.toThrow('invalid encrypted snapshot');
    await expect(decryptSnapshotInBrowser({ ...envelope, tag: envelope.tag.slice(0, 4) + 'AAAA' }, key, notebookId)).rejects.toThrow(
      /Could not decrypt the snapshot/,
    );
  });

  it('keeps passphrases and tokens out of URL, storage and server code and ships every required web test id', async () => {
    const server = await startServer({ accounts: true });
    const withQuery = await fetch(`${server.url}/app?passphrase=never-send-this&token=never-send-this`);
    expect(withQuery.status).toBe(200);
    const withQueryText = await withQuery.text();
    expect(withQueryText).not.toContain('never-send-this');
    expect(withQuery.headers.get('set-cookie')).toBeNull();

    const bundle = readFileSync(new URL('../dist/web/app.js', import.meta.url), 'utf8');
    const source = readFileSync(new URL('../src/web/app.ts', import.meta.url), 'utf8');
    const cryptoSource = readFileSync(new URL('../src/web/crypto.ts', import.meta.url), 'utf8');
    const serverSource = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
    const webAppSource = readFileSync(new URL('../src/web-app.ts', import.meta.url), 'utf8');

    expect(bundle).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|XMLHttpRequest|WebSocket|EventSource/);
    expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|XMLHttpRequest|WebSocket|EventSource/);
    expect(source).not.toContain('innerHTML');
    expect(cryptoSource).not.toMatch(/fetch\(|XMLHttpRequest|sendBeacon/);
    expect(bundle).toContain('/v1/notebooks/');
    expect(bundle).toContain('/latest');
    expect(bundle).not.toMatch(/\/api\//);

    // The sync server and its static asset module have no passphrase or key-derivation handling.
    expect(serverSource).not.toMatch(/passphrase|deriveSyncKey|decryptSnapshot/i);
    expect(webAppSource).not.toMatch(/passphrase|deriveSyncKey|decryptSnapshot/i);
    expect(serverSource).not.toMatch(/console\.(?:log|error|warn)/);

    for (const testId of [
      'web-server-url',
      'web-notebook-id',
      'web-token',
      'web-passphrase',
      'web-unlock',
      'web-loading',
      'web-error',
      'web-app',
      'web-readonly',
      'web-refresh',
      'web-lock',
      'web-sync-status',
      'web-pages',
      'web-page-',
      'web-search-input',
      'web-search-results',
      'web-search-hit-',
      'web-data',
      'web-entity-',
      'web-document',
      'web-document-title',
      'web-block-',
      'web-tab-data',
      'web-tab-document',
      'web-pages-toggle',
    ]) {
      expect(bundle).toContain(testId);
    }
  });
});
