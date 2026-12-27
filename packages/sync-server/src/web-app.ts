import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Static files for the read-only browser client at `/app`.
 * `dist/web` is produced by `scripts/build-web.mjs` after `tsc`.
 * From both `src/web-app.ts` (tests) and `dist/server.js` (runtime) the
 * `../dist/web/` URL resolves to the same built folder.
 */
export const WEB_APP_CSP = [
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
].join('; ');

export interface WebAppAsset {
  file: string;
  contentType: string;
  cacheControl: string;
  /** Send the CSP and framing headers for the HTML shell. */
  html?: boolean;
  /** Header used by the service worker script. */
  serviceWorkerAllowed?: string;
}

export const WEB_APP_ASSETS: Record<string, WebAppAsset> = {
  '/app': { file: 'index.html', contentType: 'text/html; charset=utf-8', cacheControl: 'no-store', html: true },
  '/app/': { file: 'index.html', contentType: 'text/html; charset=utf-8', cacheControl: 'no-store', html: true },
  '/app/app.js': {
    file: 'app.js',
    contentType: 'text/javascript; charset=utf-8',
    cacheControl: 'no-store',
  },
  '/app/app.css': { file: 'app.css', contentType: 'text/css; charset=utf-8', cacheControl: 'no-store' },
  '/app/sw.js': {
    file: 'sw.js',
    contentType: 'text/javascript; charset=utf-8',
    cacheControl: 'no-store',
    serviceWorkerAllowed: '/app/',
  },
  '/app/manifest.webmanifest': {
    file: 'manifest.webmanifest',
    contentType: 'application/manifest+json; charset=utf-8',
    cacheControl: 'public, max-age=3600',
  },
  '/app/icon.svg': {
    file: 'icon.svg',
    contentType: 'image/svg+xml; charset=utf-8',
    cacheControl: 'public, max-age=86400',
  },
};

const assetBytes = new Map<string, Buffer>();

export function readWebAppAsset(asset: WebAppAsset): Buffer {
  let bytes = assetBytes.get(asset.file);
  if (!bytes) {
    bytes = readFileSync(fileURLToPath(new URL(`../dist/web/${asset.file}`, import.meta.url)));
    assetBytes.set(asset.file, bytes);
  }
  return bytes;
}
