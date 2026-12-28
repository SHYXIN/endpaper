// Reproducible Windows updater download check.
// Serves a local generic update feed with the built installer, launches the dev
// Electron app, waits for "downloaded", verifies the cached bytes, and never
// calls install or launches an installer.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';

const require = createRequire(import.meta.url);
const electronPath = require('electron');
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8'));

if (process.platform !== 'win32') {
  console.error('verify:update-download currently tests the Windows NSIS updater. Run it on Windows.');
  process.exit(1);
}

function nextTestVersion(version) {
  const alpha = /^(.*-alpha\.)(\d+)$/.exec(version);
  if (alpha) return `${alpha[1]}${Number(alpha[2]) + 1}`;
  const stable = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (stable) return `${stable[1]}.${stable[2]}.${Number(stable[3]) + 1}`;
  throw new Error(`Cannot derive a newer test version from ${version}.`);
}

function sha512File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha512');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('base64')));
  });
}

const installer = process.env.ENDPAPER_UPDATE_ARTIFACT
  ? path.resolve(process.env.ENDPAPER_UPDATE_ARTIFACT)
  : path.join(appRoot, 'release', `Endpaper-Setup-${packageJson.version}.exe`);
if (!existsSync(installer)) {
  console.error(`Installer not found: ${installer}`);
  console.error('Run pnpm package:win first, or set ENDPAPER_UPDATE_ARTIFACT.');
  process.exit(1);
}

const currentVersion = packageJson.version;
const nextVersion = nextTestVersion(currentVersion);
const filename = `Endpaper-Setup-${nextVersion}.exe`;
const installerBytes = statSync(installer).size;
const sha512 = await sha512File(installer);
const expectedSha512 = Buffer.from(sha512, 'base64').toString('hex');
const latestYml = [
  `version: ${nextVersion}`,
  'files:',
  `  - url: ${filename}`,
  `    sha512: ${sha512}`,
  `    size: ${installerBytes}`,
  `path: ${filename}`,
  `sha512: ${sha512}`,
  'releaseDate: "2026-12-29T00:00:00.000Z"',
  `releaseName: Endpaper ${nextVersion}`,
  '',
].join('\n');

const requests = [];
const feed = createServer((request, response) => {
  const url = request.url ?? '';
  requests.push(url.split('?')[0]);
  if (url === '/latest.yml' || url.startsWith('/latest.yml?')) {
    response.writeHead(200, { 'content-type': 'text/yaml', 'content-length': Buffer.byteLength(latestYml) });
    response.end(latestYml);
    return;
  }
  if (url === `/${filename}` || url.startsWith(`/${filename}?`)) {
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': installerBytes });
    createReadStream(installer).pipe(response);
    return;
  }
  response.writeHead(404).end('not found');
});
await new Promise((resolve, reject) => {
  feed.once('error', reject);
  feed.listen(0, '127.0.0.1', resolve);
});
const address = feed.address();
const port = address && typeof address === 'object' ? address.port : 0;

const tempRoot = mkdtempSync(path.join(tmpdir(), 'endpaper-update-verify-'));
const cacheDirName = `endpaper-update-download-verify-${process.pid}`;
const cacheRoot = path.join(process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local'), cacheDirName);
const devUpdateConfig = path.join(appRoot, 'dev-app-update.yml');
const hadDevUpdateConfig = existsSync(devUpdateConfig);
const previousDevUpdateConfig = hadDevUpdateConfig ? readFileSync(devUpdateConfig) : null;
const env = { ...process.env };
delete env.ENDPAPER_DISABLE_UPDATE_CHECK;
delete env.ENDPAPER_UPDATE_DEV_FEED_URL;
let app;
try {
  writeFileSync(
    devUpdateConfig,
    ['provider: generic', `url: http://127.0.0.1:${port}/`, `updaterCacheDirName: ${cacheDirName}`, ''].join('\n'),
    'utf8',
  );
  app = await electron.launch({
    executablePath: electronPath,
    args: ['.'],
    cwd: appRoot,
    env: {
      ...env,
      ENDPAPER_NOTEBOOK: path.join(tempRoot, 'Notebook.sqlite'),
      ENDPAPER_USER_DATA_DIR: path.join(tempRoot, 'user-data'),
      ENDPAPER_UPDATE_DEV_FEED_URL: `http://127.0.0.1:${port}/`,
      ENDPAPER_SYNC_INTERVAL_MS: '60000',
    },
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(30000);
  await page.waitForSelector('[data-testid="save-status"]', { timeout: 30000 });
  await page.locator('[data-testid="update-open-button"]').click();
  await page.waitForSelector('[data-testid="updates-drawer"]');
  const status = page.locator('[data-testid="update-status"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="update-status"]')?.getAttribute('data-state') === 'available',
    null,
    { timeout: 30000 },
  );
  const availableVersion = await status.getAttribute('data-version');
  if (availableVersion !== nextVersion) throw new Error(`Expected available ${nextVersion}, got ${availableVersion}`);
  await page.locator('[data-testid="update-download-button"]').click();
  await page.waitForFunction(
    () => {
      const state = document.querySelector('[data-testid="update-status"]')?.getAttribute('data-state');
      return state === 'downloaded' || state === 'error';
    },
    null,
    { timeout: 240000, polling: 250 },
  );
  const state = await status.getAttribute('data-state');
  if (state !== 'downloaded') {
    throw new Error(`Expected downloaded, got ${state}: ${await status.textContent()}`);
  }
  const version = await status.getAttribute('data-version');
  const installEnabled = !(await page.locator('[data-testid="update-install-button"]').isDisabled());
  if (!installEnabled) throw new Error('Install button was not enabled after download.');
  const downloaded = path.join(cacheRoot, 'pending', filename);
  if (!existsSync(downloaded)) throw new Error(`Downloaded cache file not found: ${downloaded}`);
  const downloadedBytes = statSync(downloaded).size;
  if (downloadedBytes !== installerBytes) throw new Error(`Downloaded size ${downloadedBytes} != ${installerBytes}`);
  const actualSha512 = (await sha512File(downloaded)).replace(/=+$/, '');
  const expectedNoPadding = expectedSha512;
  // base64 Digest -> hex compare via re-hash for an independent check.
  const actualHex = Buffer.from(await sha512File(downloaded), 'base64').toString('hex');
  const expectedHex = Buffer.from(sha512, 'base64').toString('hex');
  if (actualHex !== expectedHex) throw new Error(`Downloaded sha512 mismatch (${actualSha512.length}, ${expectedNoPadding.length})`);
  if (!requests.includes('/latest.yml') || !requests.includes(`/${filename}`)) {
    throw new Error(`Unexpected feed requests: ${requests.join(', ')}`);
  }
  console.log(JSON.stringify({
    availableVersion,
    state,
    version,
    installEnabled,
    installed: false,
    installerBytes,
    downloadedPath: downloaded,
    sha512Verified: true,
    requests: [...new Set(requests)],
  }));
} finally {
  if (app) await app.close().catch(() => {});
  await new Promise((resolve) => feed.close(resolve));
  if (hadDevUpdateConfig && previousDevUpdateConfig) writeFileSync(devUpdateConfig, previousDevUpdateConfig);
  else if (existsSync(devUpdateConfig)) unlinkSync(devUpdateConfig);
  rmSync(tempRoot, { recursive: true, force: true });
  rmSync(cacheRoot, { recursive: true, force: true });
}
