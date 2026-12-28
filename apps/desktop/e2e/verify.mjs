// End-to-end acceptance for Endpaper v0.1. Drives the real Electron app and a real stdio MCP client.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ATTACHMENT_BLOB_CHUNK_BYTES,
  Notebook,
  decryptSnapshot,
  deriveSyncKey,
  encryptSnapshot,
  fieldsForTagChange,
  normalizeTagFields,
} from '@endpaper/core';
import { _electron as electron } from 'playwright';

const require = createRequire(import.meta.url);
const electronPath = require('electron');
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const artifactDir = path.join(appRoot, 'e2e-artifacts');
mkdirSync(artifactDir, { recursive: true });

const tmp = mkdtempSync(path.join(tmpdir(), 'endpaper-e2e-'));
const notebookPath = path.join(tmp, 'Notebook.sqlite');
const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));
delete env.ELECTRON_RUN_AS_NODE;
delete env.ENDPAPER_UPDATE_DEV_FEED_URL;
delete env.ENDPAPER_DISABLE_UPDATE_CHECK;
delete env.ENDPAPER_USER_DATA_DIR;
env.ENDPAPER_NOTEBOOK = notebookPath;
env.ENDPAPER_SYNC_INTERVAL_MS = '400';
env.ENDPAPER_DISABLE_EXTERNAL_OPEN = '1';
env.ENDPAPER_ATTACHMENT_TEMP_DIR = path.join(tmp, 'attachment-temp');
env.ENDPAPER_ATTACHMENT_TEMP_TTL_MS = '10000';

const results = [];
const consoleErrors = [];
const expectedConsoleErrors = [];
const shots = [];
let mcpClient = null;
let mcpTransport = null;
let nb = null;
let raw = null;
let electronApp = null;
let page = null;

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function waitFor(fn, message, timeout = 12000) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${message}${lastError ? ` (last error: ${lastError.message})` : ''}`);
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', ...options }, (error, stdout, stderr) => {
      if (error) reject(new Error(`external process failed: ${error.message}${stderr ? `\n${stderr}` : ''}`));
      else resolve({ stdout, stderr });
    });
  });
}

async function step(name, fn) {
  try {
    const evidence = await fn();
    results.push({ name, ok: true, evidence: evidence ?? '' });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
    console.log(`FAIL ${name}: ${error.message}`);
    try {
      if (page) await page.screenshot({ path: path.join(artifactDir, `FAIL-${results.length}.png`), scale: 'css', timeout: 30000, animations: 'disabled' });
    } catch {
      // ignore screenshot failure
    }
  }
}

async function shot(name) {
  const file = path.join(artifactDir, name);
  await page.screenshot({ path: file, scale: 'css', timeout: 30000, animations: 'disabled' });
  shots.push(name);
  return file;
}

function readEntity(id) {
  const row = raw.prepare('SELECT e.tag, e.fields_json, b.text AS name FROM entities e JOIN blocks b ON b.id = e.id WHERE e.id = ?').get(id);
  return row ? { tag: row.tag, name: row.name, fields: JSON.parse(row.fields_json) } : null;
}

async function mcpCall(name, args = {}) {
  const response = await mcpClient.callTool({ name, arguments: args });
  const content = response.content ?? [];
  const text = content[0]?.text ?? '';
  if (response.isError) throw new Error(`MCP tool ${name} failed: ${text}`);
  return JSON.parse(text);
}

async function openMcpClient(connection, options = {}) {
  const cliPath = path.resolve(appRoot, '../../packages/mcp/dist/cli.js');
  const args = [cliPath, '--notebook', notebookPath, '--connection', connection];
  if (options.token !== undefined) args.push('--token', options.token);
  const childEnv = { ...env };
  delete childEnv.ENDPAPER_CONNECTION_TOKEN;
  if (options.envToken !== undefined) childEnv.ENDPAPER_CONNECTION_TOKEN = options.envToken;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    stderr: 'ignore',
    env: childEnv,
  });
  const client = new Client({ name: 'endpaper-e2e-token-client', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

async function callMcpRaw(client, name, args = {}) {
  const response = await client.callTool({ name, arguments: args });
  const text = response.content?.[0]?.text ?? '';
  if (response.isError) return { isError: true, text, data: null };
  return { isError: false, text, data: JSON.parse(text) };
}

async function closeMcpClient(pair) {
  try {
    await pair.client.close();
  } catch {}
  try {
    await pair.transport.close();
  } catch {}
}

async function typeSlow(text) {
  await page.keyboard.type(text, { delay: 25 });
}

async function assertTopbarContained() {
  const metrics = await page.evaluate(() => {
    const topbar = document.querySelector('.topbar');
    const stage = document.querySelector('.stage');
    const viewTabs = document.querySelector('.view-tabs');
    const topbarRight = document.querySelector('.topbar-right');
    const edges = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    };
    return {
      innerWidth: window.innerWidth,
      topbar: edges(topbar),
      stage: edges(stage),
      viewTabs: edges(viewTabs),
      topbarRight: edges(topbarRight),
    };
  });
  expect(Boolean(metrics.topbar && metrics.stage && metrics.viewTabs && metrics.topbarRight), 'topbar layout elements are missing');
  expect(
    metrics.topbar.bottom <= metrics.stage.top + 1,
    `topbar overlaps the view stage: ${JSON.stringify(metrics)}`,
  );
  for (const name of ['topbar', 'viewTabs', 'topbarRight']) {
    expect(
      metrics[name].left >= -1 && metrics[name].right <= metrics.innerWidth + 1,
      `topbar ${name} leaves the viewport: ${JSON.stringify(metrics[name])}`,
    );
    expect(
      metrics[name].bottom <= metrics.topbar.bottom + 1,
      `topbar ${name} is clipped by the topbar height: ${JSON.stringify(metrics)}`,
    );
  }
  expect(await page.locator('[data-testid="view-calendar"]').isVisible(), 'Calendar tab is not visible');
  expect(await page.locator('[data-testid="view-gallery"]').isVisible(), 'Gallery tab is not visible');
}

async function openSettings(target = page) {
  await target.locator('[data-testid="settings-button"]').click();
  await target.waitForSelector('[data-testid="settings-dialog"]');
}

async function closeSettings(target = page) {
  await target.locator('[data-testid="settings-close"]').click();
  await target.waitForSelector('[data-testid="settings-dialog"]', { state: 'hidden' });
}

/**
 * Open Settings, change the persisted language preference, and close it. The
 * language select lives only inside the dialog; nothing selects it from the topbar.
 */
async function setLanguagePreference(value, target = page) {
  await openSettings(target);
  await target.locator('[data-testid="language-select"]').selectOption(value);
  await closeSettings(target);
}

let crcTable = null;

function crc32(buffer) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      crcTable[index] = value >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, checksum]);
}

function tinyPng(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x += 1) {
      row[1 + x * 3] = 42;
      row[2 + x * 3] = (y * 80 + 120) & 0xff;
      row[3 + x * 3] = 157;
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function startSyncServer(dataFile, token, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const cli = path.resolve(appRoot, '../../packages/sync-server/dist/cli.js');
    const child = spawn(
      process.execPath,
      [cli, '--port', '0', '--data', dataFile, ...(token ? ['--token', token] : []), ...extraArgs],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`sync server did not start: ${stdout} ${stderr}`));
    }, 10000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const match = stdout.match(/listening on (http:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ child, url: match[1] });
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('exit', (code) => {
      if (!stdout.includes('listening on')) {
        clearTimeout(timer);
        reject(new Error(`sync server exited ${code}: ${stderr}`));
      }
    });
  });
}

async function syncApiCall(baseUrl, pathname, options = {}) {
  const headers = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: options.method || 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {}
  return { status: response.status, body, text };
}

try {
  electronApp = await electron.launch({ executablePath: electronPath, args: ['.'], cwd: appRoot, env });
  page = await electronApp.firstWindow();
  page.setDefaultTimeout(12000);
  page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error}`));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(`console: ${message.text()}`);
  });
  await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
  // The language preference persists in localStorage. Clear both keys and pin an
  // explicit English preference so every run is deterministic regardless of the
  // host's system/browser locale or a legacy value left by an older run.
  const storedLanguageState = await page.evaluate(() => ({
    preference: window.localStorage.getItem('endpaper.languagePreference'),
    legacy: window.localStorage.getItem('endpaper.language'),
  }));
  if (storedLanguageState.preference !== 'en' || storedLanguageState.legacy !== null) {
    await page.evaluate(() => {
      window.localStorage.removeItem('endpaper.language');
      window.localStorage.setItem('endpaper.languagePreference', 'en');
    });
    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
  }
  nb = Notebook.open(notebookPath);
  raw = new DatabaseSync(notebookPath);

  await step('criterion 1: boots offline from one local SQLite file, readme table documents schema', async () => {
    expect(existsSync(notebookPath), 'notebook file was not created');
    expect((await page.title()) === 'Endpaper', 'window title mismatch');
    expect((await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'seed page title mismatch');
    expect((await page.locator('.blk').count()) === 13, 'expected 13 seeded blocks');
    expect((await page.locator('[data-testid="page-page-reading"]').count()) === 1, 'second seeded page missing');
    const remote = await page.evaluate(() => performance.getEntriesByType('resource').map((r) => r.name).filter((name) => /^https?:/i.test(name)));
    expect(remote.length === 0, `expected no network resources, found ${remote.join(', ')}`);
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name);
    expect(JSON.stringify(tables) === JSON.stringify(['attachment_blob_chunks', 'attachment_blobs', 'blocks', 'comments', 'connections', 'entities', 'op_log', 'readme', 'saved_views', 'sync_state', 'tags', 'trash_pages']), `unexpected tables ${tables.join(',')}`);
    const readmeCount = raw.prepare('SELECT COUNT(*) AS n FROM readme').get().n;
    const blocksNote = raw.prepare("SELECT description FROM readme WHERE table_name='blocks'").get().description;
    expect(Number(readmeCount) === 12, `readme rows=${readmeCount}`);
    expect(blocksNote.includes('Every editable block'), 'blocks readme row missing');
    await shot('01-document.png');
    return { notebookPath, tables, readmeRows: Number(readmeCount) };
  });

  await step('criterion 1b: settings dialog language switch translates UI copy, persists locally and leaves notebook data unchanged', async () => {
    const stateBefore = JSON.stringify(nb.getState());
    const languageSelect = page.locator('[data-testid="language-select"]');
    expect((await page.locator('.topbar [data-testid="language-select"]').count()) === 0, 'language-select must not stay in the topbar');
    expect((await page.locator('.topbar [data-testid="settings-button"]').count()) === 1, 'settings-button is missing from the topbar');
    await openSettings();
    expect((await page.locator('[data-testid="settings-dialog"]').count()) === 1, 'settings-dialog did not open');
    expect((await languageSelect.inputValue()) === 'en', 'default language should be English');
    expect(
      JSON.stringify(await languageSelect.locator('option').evaluateAll((options) => options.map((option) => option.value))) ===
        JSON.stringify(['system', 'en', 'zh']),
      'language select must offer system, en and zh',
    );
    expect(
      (await languageSelect.locator('option[value="system"]').textContent())?.trim() === 'System (follow system locale)',
      'the system option label is not localized English copy',
    );
    expect(
      (await page.locator('[data-testid="settings-effective-language"]').getAttribute('data-effective-language')) === 'en',
      'explicit English should report the effective language',
    );
    expect((await page.evaluate(() => document.documentElement.lang)) === 'en', 'document lang should default to en');
    await languageSelect.selectOption('zh');
    await waitFor(async () => (await page.locator('[data-testid="view-doc"]').textContent())?.trim() === '文档', 'Document tab did not switch to Chinese');
    expect((await page.locator('[data-testid="settings-dialog"]').count()) === 1, 'changing language must not close the settings dialog');
    await waitFor(
      async () => (await page.locator('[data-testid="new-page"]').textContent())?.includes('新建页面'),
      'New page label did not switch to Chinese',
    );
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === '已保存', 'save status did not switch to Chinese');
    await waitFor(async () => (await languageSelect.getAttribute('aria-label')) === '语言', 'language selector aria-label did not switch to Chinese');
    expect(
      (await languageSelect.locator('option[value="system"]').textContent())?.trim() === '跟随系统语言',
      'the system option label did not switch to Chinese',
    );
    expect(
      (await page.locator('[data-testid="settings-dialog"]').getAttribute('aria-labelledby')) === 'settings-dialog-title',
      'settings dialog should be labelled by its heading',
    );
    await closeSettings();
    expect((await page.locator('[data-testid="settings-dialog"]').count()) === 0, 'settings-close did not close the dialog');
    expect((await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'page title data should stay untranslated');
    expect((await page.locator('[data-testid="block-book-hobbit"] .blk-text').textContent())?.trim() === 'The Hobbit', 'block content should stay untranslated');
    expect((await page.locator('[data-testid="chip-book-hobbit-status"]').textContent())?.trim() === 'Up next', 'entity field value should stay untranslated');
    expect((await page.locator('[data-testid="tag-book-hobbit"]').textContent())?.trim() === '#book', 'tag name should stay untranslated');
    expect(
      (await page.locator('[data-testid="block-book-hobbit"] .fold').getAttribute('aria-label')) === '折叠块',
      'block aria-label should switch to Chinese',
    );
    await waitFor(async () => (await page.evaluate(() => document.documentElement.lang)) === 'zh-CN', 'document lang did not become zh-CN');
    await waitFor(async () => (await page.evaluate(() => window.localStorage.getItem('endpaper.languagePreference'))) === 'zh', 'language preference was not stored');
    expect((await page.evaluate(() => window.localStorage.getItem('endpaper.language'))) === null, 'the new preference must not write the legacy key');
    expect(JSON.stringify(nb.getState()) === stateBefore, 'switching language changed notebook state');
    await shot('01b-language-zh.png');
    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await openSettings();
    expect((await languageSelect.inputValue()) === 'zh', 'language choice did not persist across reload');
    await closeSettings();
    await waitFor(async () => (await page.locator('[data-testid="view-doc"]').textContent())?.trim() === '文档', 'Chinese UI did not survive a reload');
    await setLanguagePreference('en');
    await waitFor(async () => (await page.locator('[data-testid="view-doc"]').textContent())?.trim() === 'Document', 'Document tab did not switch back to English');
    await waitFor(
      async () => (await page.locator('[data-testid="new-page"]').textContent())?.includes('New page'),
      'New page label did not switch back to English',
    );
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'save status did not switch back to English');
    await waitFor(async () => (await page.evaluate(() => document.documentElement.lang)) === 'en', 'document lang did not return to en');
    await waitFor(async () => (await page.evaluate(() => window.localStorage.getItem('endpaper.languagePreference'))) === 'en', 'language preference was not stored as English');
    expect(JSON.stringify(nb.getState()) === stateBefore, 'returning to English changed notebook state');
    return {
      language: 'en',
      stored: 'en',
      docLang: 'zh-CN -> en',
      dataUnchanged: true,
      dialog: { settingsButton: true, movedFromTopbar: true, options: ['system', 'en', 'zh'] },
    };
  });

  await step('criterion 1c: global search finds page titles, block text, and entity values and navigates to the page and block', async () => {
    const searchInput = page.locator('[data-testid="global-search"]');
    const searchResults = page.locator('[data-testid="search-results"]');
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    expect((await searchInput.count()) === 1, 'global search input missing');
    expect((await searchInput.getAttribute('aria-hidden')) === null, 'global search input should be interactive, not aria-hidden');

    // An entity matches by its block text. Its block is not repeated as a plain block hit.
    await searchInput.fill('Hobbit');
    await searchResults.waitFor();
    const entityHit = page.locator('[data-testid="search-hit-entity-book-hobbit"]');
    await entityHit.waitFor();
    const entityHitText = (await entityHit.textContent()) ?? '';
    expect(entityHitText.includes('The Hobbit'), `entity text hit missing its title: ${entityHitText}`);
    expect(entityHitText.includes('#book'), `entity text hit missing its tag: ${entityHitText}`);
    expect((await page.locator('[data-testid="search-hit-block-book-hobbit"]').count()) === 0, 'entity block should not also be returned as a block hit');
    expect((await page.locator('[data-testid="search-hit-block-b-evening-text"]').count()) === 1, 'block text hit for The Hobbit paragraph missing');
    await shot('01c-search-hobbit.png');

    // Escape clears the query and dismisses the panel.
    await searchInput.press('Escape');
    await waitFor(async () => (await searchResults.count()) === 0, 'Escape did not close the search results');
    expect((await searchInput.inputValue()) === '', 'Escape did not clear the search input');

    // An entity matches by a field value and shows readable label context, not JSON.
    await page.locator('[data-testid="view-table"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await searchInput.fill('Tolkien');
    await searchResults.waitFor();
    const fieldHit = page.locator('[data-testid="search-hit-entity-book-hobbit"]');
    await fieldHit.waitFor();
    const fieldHitText = (await fieldHit.textContent()) ?? '';
    expect(fieldHitText.includes('The Hobbit'), `field hit missing entity name: ${fieldHitText}`);
    expect(fieldHitText.includes('Author') && fieldHitText.includes('Tolkien'), `field hit missing readable field context: ${fieldHitText}`);
    expect(!fieldHitText.includes('{') && !fieldHitText.includes('fields_json'), `field hit exposed raw JSON: ${fieldHitText}`);
    await shot('01c-search-field.png');
    await fieldHit.click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'clicking the entity hit did not open page-today');
    await waitFor(async () => (await page.locator('[data-testid="document-view"]').count()) === 1, 'clicking the entity hit did not switch to document view');
    const hobbitBlock = page.locator('[data-testid="block-book-hobbit"]');
    await hobbitBlock.waitFor();
    await waitFor(async () => {
      const box = await hobbitBlock.boundingBox();
      return Boolean(box && box.y >= 0 && box.y + box.height <= viewport.height);
    }, 'the entity block is not visible in the viewport after opening the hit');
    expect((await searchInput.inputValue()) === '', 'search input should be cleared after opening a hit');
    expect((await searchResults.count()) === 0, 'search results should close after opening a hit');

    // A block hit opens its page and scrolls the matched block into view.
    await searchInput.fill('maples');
    await searchResults.waitFor();
    const blockHit = page.locator('[data-testid="search-hit-block-b-evening-text"]');
    await blockHit.waitFor();
    const blockHitText = (await blockHit.textContent()) ?? '';
    expect(blockHitText.includes('maples'), `block hit snippet missing the match: ${blockHitText}`);
    await blockHit.click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'clicking the block hit did not open page-today');
    const block = page.locator('[data-testid="block-b-evening-text"]');
    await block.waitFor();
    await waitFor(async () => {
      const box = await block.boundingBox();
      return Boolean(box && box.y >= 0 && box.y + box.height <= viewport.height);
    }, 'clicking the block hit did not scroll the block into view');

    // A page-title hit opens that page in document view.
    await searchInput.fill('Reading list');
    await searchResults.waitFor();
    const pageHit = page.locator('[data-testid="search-hit-page-page-reading"]');
    await pageHit.waitFor();
    await pageHit.click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Reading list', 'clicking the page title hit did not open page-reading');
    await waitFor(async () => (await page.locator('[data-testid="document-view"]').count()) === 1, 'the page title hit did not open document view');
    expect((await searchInput.inputValue()) === '', 'search input should be cleared after opening a page hit');

    // A nonsense query shows a clear no-results message; clearing the input dismisses it.
    await searchInput.fill('zzzz-no-such-note');
    await searchResults.waitFor();
    const empty = page.locator('[data-testid="search-empty"]');
    await empty.waitFor();
    expect(((await empty.textContent()) ?? '').includes('No matches'), 'no-results message missing');
    expect((await page.locator('[data-testid^="search-hit-"]').count()) === 0, 'nonsense query should not show any search hits');
    await searchInput.fill('');
    await waitFor(async () => (await searchResults.count()) === 0, 'clearing the search input did not dismiss the results');

    // Arrow keys move the active result and Enter opens it.
    await searchInput.fill('Hobbit');
    await searchResults.waitFor();
    await entityHit.waitFor();
    expect((await entityHit.getAttribute('aria-selected')) === 'true', 'first search result should start active');
    await searchInput.press('ArrowDown');
    await waitFor(async () => (await page.locator('[data-testid="search-hit-block-b-evening-text"]').getAttribute('aria-selected')) === 'true', 'ArrowDown did not move to the block result');
    await searchInput.press('ArrowUp');
    await waitFor(async () => (await entityHit.getAttribute('aria-selected')) === 'true', 'ArrowUp did not move back to the entity result');
    await searchInput.press('ArrowDown');
    await waitFor(async () => (await page.locator('[data-testid="search-hit-block-b-evening-text"]').getAttribute('aria-selected')) === 'true', 'ArrowDown did not move to the block result again');
    await searchInput.press('Enter');
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'Enter did not open the active result');
    await waitFor(async () => {
      const box = await block.boundingBox();
      return Boolean(box && box.y >= 0 && box.y + box.height <= viewport.height);
    }, 'Enter did not scroll the active block hit into view');
    expect((await searchInput.inputValue()) === '', 'Enter should clear the search input');
    expect((await searchResults.count()) === 0, 'Enter should close the search results');

    // Leave the app on page-today in document view with search cleared for the next steps.
    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'could not return to page-today after search checks');
    await waitFor(async () => (await page.locator('[data-testid="document-view"]').count()) === 1, 'document view is not active after search checks');
    expect((await searchInput.inputValue()) === '', 'search input should be empty before the next criterion');
    expect((await searchResults.count()) === 0, 'search results should be closed before the next criterion');
    await shot('01c-search-cleared.png');
    return {
      entityTextHit: true,
      fieldHit: 'Author: J. R. R. Tolkien',
      pageHit: 'Reading list',
      blockHit: 'b-evening-text',
      noMatches: true,
      keyboard: 'ArrowDown, ArrowUp, Enter',
    };
  });

  await step('criterion 1d: inline view embeds live filtered entities, edits its spec and deletes its block', async () => {
    const priorBlocks = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    const bookCount = nb.listEntities({ tag: 'book' }).length;
    expect(bookCount === 4, `expected 4 seeded #book entities, got ${bookCount}`);

    await page.locator('[data-testid="add-query"]').click();
    const queryRow = await waitFor(
      () => raw.prepare("SELECT id, kind, tag, text FROM blocks WHERE kind = 'query'").get(),
      'inline view block was not saved',
    );
    const queryId = queryRow.id;
    expect(queryRow.tag === null, `query block tag should be null, got ${queryRow.tag}`);
    const defaultSpec = JSON.parse(queryRow.text);
    expect(
      defaultSpec.version === 1 &&
        defaultSpec.tag === 'book' &&
        defaultSpec.filter === '' &&
        defaultSpec.sort === 'name' &&
        defaultSpec.direction === 'asc' &&
        defaultSpec.limit === 10,
      `unexpected default inline query spec: ${queryRow.text}`,
    );
    const queryBlock = page.locator(`[data-testid="block-${queryId}"]`);
    await queryBlock.waitFor();
    expect((await queryBlock.getAttribute('data-depth')) === '0', 'new inline view should be a top-level block');
    const inlineView = page.locator(`[data-testid="inline-query-${queryId}"]`);
    await inlineView.waitFor();
    const count = page.locator(`[data-testid="inline-query-count-${queryId}"]`);
    const rows = page.locator(`[data-testid^="inline-query-row-${queryId}-"]`);
    await waitFor(
      async () => (await count.textContent())?.trim() === `${bookCount} results`,
      'inline view count did not show all #book entities',
    );
    await waitFor(async () => (await rows.count()) === bookCount, `inline view should show ${bookCount} #book rows`);
    for (const entity of nb.listEntities({ tag: 'book' })) {
      await page.locator(`[data-testid="inline-query-row-${queryId}-${entity.id}"]`).waitFor();
    }
    expect(
      (await page.locator(`[data-testid="query-edit-${queryId}"]`).getAttribute('contenteditable')) === 'false',
      'inline view controls must be contentEditable=false',
    );
    expect(
      !(await page.locator(`[data-testid="block-${queryId}"] .query-source`).isVisible()),
      'query JSON source should be visually hidden',
    );
    const defaultViewText = (await inlineView.textContent()) ?? '';
    expect(
      !defaultViewText.includes('"version"') && !defaultViewText.includes('"direction"'),
      `inline view exposed raw JSON: ${defaultViewText}`,
    );
    await shot('01d-inline-query-default.png');

    // Edit the filter to Tolkien.
    await page.locator(`[data-testid="query-edit-${queryId}"]`).click();
    const filterInput = page.locator(`[data-testid="query-filter-${queryId}"]`);
    await filterInput.waitFor();
    await filterInput.fill('Tolkien');
    await page.locator(`[data-testid="query-save-${queryId}"]`).click();
    await waitFor(() => {
      const row = raw.prepare('SELECT text FROM blocks WHERE id = ?').get(queryId);
      return row && JSON.parse(row.text).filter === 'Tolkien';
    }, 'inline query filter was not saved');
    await waitFor(async () => (await rows.count()) === 1, 'Tolkien filter should show only one book');
    await page.locator(`[data-testid="inline-query-row-${queryId}-book-hobbit"]`).waitFor();
    expect((await count.textContent())?.trim() === '1 result', 'inline view count should be 1 result');
    expect(((await inlineView.textContent()) ?? '').includes('The Hobbit'), 'filtered inline view should show The Hobbit');
    await shot('01d-inline-query-tolkien.png');

    // The open edit form and the inline view fit at 1440 and at the minimum 1024 width.
    await page.locator(`[data-testid="query-edit-${queryId}"]`).click();
    await filterInput.waitFor();
    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const resizeTo = async (width) => {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(
        async () => (await page.evaluate(() => window.innerWidth)) === width,
        `window did not resize to ${width}px`,
      );
      await page.waitForTimeout(150);
      const metrics = await page.evaluate((id) => {
        const wrap = document.querySelector('.doc-wrap');
        const block = document.querySelector(`[data-testid="inline-query-${id}"]`);
        const rect = block.getBoundingClientRect();
        return {
          innerWidth: window.innerWidth,
          wrapScroll: wrap.scrollWidth,
          wrapClient: wrap.clientWidth,
          left: rect.left,
          right: rect.right,
          docScroll: document.documentElement.scrollWidth,
        };
      }, queryId);
      expect(
        metrics.wrapScroll <= metrics.wrapClient + 1,
        `document overflows horizontally at ${width}px: ${JSON.stringify(metrics)}`,
      );
      expect(
        metrics.left >= 0 && metrics.right <= metrics.innerWidth + 1,
        `inline view leaves the viewport at ${width}px: ${JSON.stringify(metrics)}`,
      );
      expect(metrics.docScroll <= metrics.innerWidth + 1, `page scrolls sideways at ${width}px: ${JSON.stringify(metrics)}`);
    };
    await resizeTo(1440);
    await shot('01d-inline-query-form-1440.png');
    await resizeTo(1024);
    await shot('01d-inline-query-form-1024.png');
    await page.setViewportSize(originalViewport);
    await waitFor(
      async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width,
      'window did not return to its original width',
    );
    await page.locator(`[data-testid="query-cancel-${queryId}"]`).click();
    await waitFor(async () => (await filterInput.count()) === 0, 'Cancel did not close the inline edit form');
    expect(
      JSON.parse(raw.prepare('SELECT text FROM blocks WHERE id = ?').get(queryId).text).filter === 'Tolkien',
      'Cancel changed the saved filter',
    );

    // Editing an entity field in the existing FieldDialog changes whether it matches, live.
    const before = readEntity('book-hobbit');
    expect(before?.fields.author === 'J. R. R. Tolkien', `unexpected seeded author: ${before?.fields.author}`);
    await page.locator(`[data-testid="inline-query-row-${queryId}-book-hobbit"]`).click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    const dialogAuthor = page.locator('[data-testid="field-dialog"] input[data-field="author"]');
    expect((await dialogAuthor.inputValue()) === before.fields.author, 'field dialog did not open from the inline row');
    await dialogAuthor.fill('No Longer Matches');
    await page.locator('[data-testid="field-save"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });
    await waitFor(() => readEntity('book-hobbit')?.fields.author === 'No Longer Matches', 'author edit was not saved');
    await waitFor(
      async () => (await rows.count()) === 0,
      'inline view did not drop the edited entity that no longer matches',
    );
    await page.locator(`[data-testid="inline-query-empty-${queryId}"]`).waitFor();
    expect((await count.textContent())?.trim() === '0 results', 'inline view count should be 0 results after the entity stops matching');
    expect(
      ((await inlineView.textContent()) ?? '').includes('No matching #book entities.'),
      'inline view should show its empty state',
    );
    await shot('01d-inline-query-empty.png');

    // Restore the author through the document chip dialog and watch the embedded result come back.
    await page.locator('[data-testid="chip-book-hobbit-author"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    const restoreAuthor = page.locator('[data-testid="field-dialog"] input[data-field="author"]');
    expect((await restoreAuthor.inputValue()) === 'No Longer Matches', 'dialog did not load the edited author');
    await restoreAuthor.fill(before.fields.author);
    await page.locator('[data-testid="field-save"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });
    await waitFor(
      () => JSON.stringify(readEntity('book-hobbit')?.fields) === JSON.stringify(before.fields),
      'author was not restored exactly',
    );
    await waitFor(async () => (await rows.count()) === 1, 'inline view did not bring the restored entity back');
    await page.locator(`[data-testid="inline-query-row-${queryId}-book-hobbit"]`).waitFor();
    expect((await count.textContent())?.trim() === '1 result', 'inline view count should return to 1 result');

    const exportedMarkdown = nb.exportMarkdown();
    expect(
      exportedMarkdown.includes('> Inline query · #book · filter "Tolkien" · sort name asc · limit 10'),
      'Markdown export missing the inline query summary',
    );
    expect(!exportedMarkdown.includes('"version":1'), 'Markdown export leaked query JSON');
    const exportedJson = JSON.parse(nb.exportJSON());
    const exportedQuery = exportedJson.pages
      .find((candidate) => candidate.id === 'page-today')
      .blocks.find((block) => block.id === queryId);
    expect(
      exportedQuery?.kind === 'query' &&
        exportedQuery.tag === null &&
        JSON.parse(exportedQuery.text).filter === 'Tolkien',
      'JSON export did not keep the stored query block',
    );

    await page.locator(`[data-testid="query-remove-${queryId}"]`).click();
    await waitFor(
      () => !raw.prepare("SELECT id FROM blocks WHERE kind = 'query'").get(),
      'query block was not deleted from the database',
    );
    await waitFor(async () => (await queryBlock.count()) === 0, 'query block did not leave the document');
    await waitFor(async () => (await page.locator('.blk-query').count()) === 0, 'inline view wrapper is still present');
    const afterBlocks = nb.getPage('page-today').blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    expect(JSON.stringify(afterBlocks) === JSON.stringify(priorBlocks), 'deleting the inline view changed the prior blocks');
    expect((await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'view left page-today after deleting the inline view');
    expect((await page.locator('[data-testid="document-view"]').count()) === 1, 'view is not on the document after deleting the inline view');
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'save status did not settle after deleting the inline view',
    );
    await shot('01d-inline-query-removed.png');
    return {
      queryId,
      defaultCount: bookCount,
      filteredRows: 1,
      liveUpdate: '0 results then 1 result',
      markdown: 'inline query summary',
      blocksRestored: afterBlocks.length,
    };
  });

  await step('criterion 1e: saved views keep separate table and board filters, sorts, and columns across reloads', async () => {
    const storageKey = 'endpaper.savedViews';
    const viewBar = page.locator('[data-testid="view-bar"]');
    const savedViewButtons = viewBar.locator('[data-testid^="saved-view-"]');
    const viewsForPath = async () => nb.listSavedViews();
    const storedPaths = async () => {
      const stored = await page.evaluate((key) => window.localStorage.getItem(key), storageKey);
      if (!stored) return {};
      try {
        return JSON.parse(stored);
      } catch {
        return null;
      }
    };
    const headerKeys = () =>
      page
        .locator('#bookTable thead th button')
        .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('data-testid')));
    const rowIds = () =>
      page
        .locator('#bookTable tbody tr')
        .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-entity-id')));
    const sortState = (key) => page.locator(`th:has([data-testid="sort-${key}"])`).getAttribute('aria-sort');
    const groupCardIds = (group) =>
      page
        .locator(`[data-testid="board-col-${group}"] .board-card`)
        .evaluateAll((cards) =>
          cards.map((card) => (card.getAttribute('data-testid') ?? '').replace(/^board-card-/, '')),
        );
    const columnCheckbox = (key) => page.locator(`[data-testid="column-checkbox-${key}"]`);
    const openColumns = async () => {
      const menu = page.locator('details.columns-menu');
      if (!(await menu.evaluate((element) => element.open))) {
        await page.locator('[data-testid="columns-toggle"]').click();
      }
    };
    const closeColumns = async () => {
      const menu = page.locator('details.columns-menu');
      if (await menu.evaluate((element) => element.open)) {
        await page.locator('[data-testid="columns-toggle"]').click();
      }
    };
    const setColumn = async (key, visible) => {
      await openColumns();
      if (visible) await columnCheckbox(key).check();
      else await columnCheckbox(key).uncheck();
      await closeColumns();
    };
    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const checkViewLayout = async (width, name) => {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === width, `window did not resize to ${width}px`);
      await page.waitForTimeout(150);
      await openColumns();
      const metrics = await page.evaluate(() => {
        const wrap = document.querySelector('.data-wrap');
        const bar = document.querySelector('[data-testid="view-bar"]');
        const popover = document.querySelector('.columns-popover');
        const rect = (element) => {
          const box = element.getBoundingClientRect();
          return { left: box.left, right: box.right };
        };
        return {
          innerWidth: window.innerWidth,
          docScroll: document.documentElement.scrollWidth,
          wrapScroll: wrap.scrollWidth,
          wrapClient: wrap.clientWidth,
          bar: rect(bar),
          popover: rect(popover),
        };
      });
      expect(metrics.docScroll <= width + 1, `saved views page scrolls sideways at ${width}px: ${JSON.stringify(metrics)}`);
      expect(metrics.wrapScroll <= metrics.wrapClient + 1, `saved views data area overflows at ${width}px: ${JSON.stringify(metrics)}`);
      expect(metrics.bar.left >= 0 && metrics.bar.right <= width + 1, `saved views bar leaves viewport at ${width}px: ${JSON.stringify(metrics)}`);
      expect(metrics.popover.left >= 0 && metrics.popover.right <= width + 1, `columns menu leaves viewport at ${width}px: ${JSON.stringify(metrics)}`);
      await shot(name);
      await closeColumns();
    };

    expect((await page.locator('[data-testid="document-view"]').count()) === 1, 'saved views check should start in document view');
    expect((await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'saved views check should start on page-today');
    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#book', 'saved views check did not open the #book table');
    await waitFor(async () => (await rowIds()).length === 4, '#book table should start with 4 rows');
    expect((await savedViewButtons.count()) === 0, 'new notebook path should start with no saved views');

    // A view name is trimmed, cannot be whitespace only, and has a bounded length.
    await page.locator('[data-testid="save-view-open"]').click();
    const nameInput = page.locator('[data-testid="view-name-input"]');
    await nameInput.waitFor();
    await nameInput.fill('   ');
    expect(await page.locator('[data-testid="view-save-submit"]').isDisabled(), 'whitespace-only view name should not be saveable');
    expect((await nameInput.getAttribute('maxlength')) === '60', 'view name input should cap the name at 60 characters');
    await page.locator('[data-testid="view-cancel"]').click();
    await waitFor(async () => (await nameInput.count()) === 0, 'Cancel did not close the save view form');

    const tableFilter = page.locator('[data-testid="table-filter"]');
    await tableFilter.fill('the');
    await waitFor(async () => (await rowIds()).length === 3, 'table filter "the" should narrow to 3 rows');
    await page.locator('[data-testid="sort-rating"]').click();
    await waitFor(async () => (await sortState('rating')) === 'ascending', 'rating sort should start ascending');
    await page.locator('[data-testid="sort-rating"]').click();
    await waitFor(async () => (await sortState('rating')) === 'descending', 'rating sort should become descending');
    await setColumn('author', false);
    await waitFor(
      async () => JSON.stringify(await headerKeys()) === JSON.stringify(['sort-name', 'sort-status', 'sort-rating']),
      'hiding Author should remove its header and keep single-cell editing fields aligned',
    );

    await page.locator('[data-testid="save-view-open"]').click();
    await nameInput.waitFor();
    await nameInput.fill('  Rated reads  ');
    await page.locator('[data-testid="view-save-submit"]').click();
    await waitFor(async () => (await nameInput.count()) === 0, 'Save view did not close the form');
    await waitFor(async () => (await viewsForPath()).length === 1, 'the first table view was not persisted');
    let storedViews = await viewsForPath();
    const viewA = storedViews.find((view) => view.name === 'Rated reads');
    expect(Boolean(viewA), 'the first table view name was not trimmed and saved');
    expect(viewA.id && typeof viewA.id === 'string', 'a saved view needs a non-empty string id');
    expect(
      viewA.tag === 'book' &&
        viewA.kind === 'table' &&
        viewA.filter === 'the' &&
        viewA.sortField === 'rating' &&
        viewA.sortDirection === 'desc' &&
        JSON.stringify(viewA.columns) === JSON.stringify(['name', 'status', 'rating']) &&
        !Number.isNaN(Date.parse(viewA.createdAt)),
      `unexpected first SavedView shape: ${JSON.stringify(viewA)}`,
    );
    const beforeSecond = await storedPaths();
    expect(
      beforeSecond === null || !Object.prototype.hasOwnProperty.call(beforeSecond, notebookPath),
      'saved views should not be written to localStorage as notebook persistence',
    );
    await waitFor(
      async () => (await page.locator(`[data-testid="saved-view-${viewA.id}"]`).getAttribute('aria-pressed')) === 'true',
      'the newly saved table view should be highlighted',
    );

    // Create a second table view with a different filter and a different set of columns.
    await tableFilter.fill('Finished');
    await waitFor(async () => (await rowIds()).length === 2, 'table filter "Finished" should narrow to 2 rows');
    await setColumn('author', true);
    await setColumn('status', false);
    await setColumn('rating', false);
    await waitFor(
      async () => JSON.stringify(await headerKeys()) === JSON.stringify(['sort-name', 'sort-author']),
      'hiding Status and Rating should leave Name and Author headers',
    );
    await waitFor(async () => (await sortState('name')) === 'ascending', 'hiding the Rating sort column should reset table sort to Name ascending');
    expect((await viewsForPath()).length === 1, 'changing filter, sort, and columns should not create a view by itself');
    expect(
      (await viewsForPath()).find((view) => view.id === viewA.id)?.filter === 'the',
      'changing controls overwrote the applied table view before Save view',
    );
    await page.locator('[data-testid="save-view-open"]').click();
    await nameInput.waitFor();
    await nameInput.fill('Finished authors');
    await page.locator('[data-testid="view-save-submit"]').click();
    await waitFor(async () => (await viewsForPath()).length === 2, 'the second table view was not persisted');
    storedViews = await viewsForPath();
    const viewB = storedViews.find((view) => view.name === 'Finished authors');
    expect(Boolean(viewB), 'the second table view is missing');
    expect(
      viewB.tag === 'book' &&
        viewB.kind === 'table' &&
        viewB.filter === 'Finished' &&
        viewB.sortField === 'name' &&
        viewB.sortDirection === 'asc' &&
        JSON.stringify(viewB.columns) === JSON.stringify(['name', 'author']),
      `unexpected second SavedView shape: ${JSON.stringify(viewB)}`,
    );
    expect(
      storedViews.find((view) => view.id === viewA.id)?.filter === 'the' &&
        storedViews.find((view) => view.id === viewA.id)?.sortField === 'rating' &&
        storedViews.find((view) => view.id === viewA.id)?.sortDirection === 'desc' &&
        JSON.stringify(storedViews.find((view) => view.id === viewA.id)?.columns) ===
          JSON.stringify(['name', 'status', 'rating']),
      'creating the second view overwrote the first table view',
    );

    // Switch between both saved table views.
    await page.locator(`[data-testid="saved-view-${viewA.id}"]`).click();
    await waitFor(async () => (await tableFilter.inputValue()) === 'the', 'applying the first table view did not restore its filter');
    await waitFor(
      async () => JSON.stringify(await rowIds()) === JSON.stringify(['book-left-hand', 'book-hobbit', 'book-secret-garden']),
      'the first table view did not restore its rows in rating-descending order',
    );
    await waitFor(async () => (await sortState('rating')) === 'descending', 'the first table view did not restore the Rating sort indicator');
    expect(
      JSON.stringify(await headerKeys()) === JSON.stringify(['sort-name', 'sort-status', 'sort-rating']),
      'the first table view did not restore its hidden Author column',
    );
    expect(
      (await page.locator('#bookTable tbody tr').first().locator('td[data-field="author"]').count()) === 0,
      'the hidden Author column is still rendered in table cells',
    );
    await waitFor(
      async () => (await page.locator(`[data-testid="saved-view-${viewA.id}"]`).getAttribute('aria-pressed')) === 'true',
      'clicking the first table view did not highlight it',
    );
    expect((await page.locator(`[data-testid="saved-view-${viewB.id}"]`).getAttribute('aria-pressed')) === 'false', 'inactive table view should not stay highlighted');

    await page.locator(`[data-testid="saved-view-${viewB.id}"]`).click();
    await waitFor(async () => (await tableFilter.inputValue()) === 'Finished', 'applying the second table view did not restore its filter');
    await waitFor(
      async () => JSON.stringify(await rowIds()) === JSON.stringify(['book-earthsea', 'book-left-hand']),
      'the second table view did not restore its rows in name-ascending order',
    );
    await waitFor(async () => (await sortState('name')) === 'ascending', 'the second table view did not restore the Name sort indicator');
    expect(
      JSON.stringify(await headerKeys()) === JSON.stringify(['sort-name', 'sort-author']),
      'the second table view did not restore Name and Author headers',
    );
    expect((await page.locator('[data-testid="sort-status"]').count()) === 0 && (await page.locator('[data-testid="sort-rating"]').count()) === 0, 'hidden Status/Rating sort controls are still rendered');
    await waitFor(
      async () => (await page.locator(`[data-testid="saved-view-${viewB.id}"]`).getAttribute('aria-pressed')) === 'true',
      'clicking the second table view did not highlight it',
    );
    await page.locator(`[data-testid="saved-view-${viewA.id}"]`).click();
    await waitFor(async () => (await tableFilter.inputValue()) === 'the', 'could not return to the first table view for layout checks');

    await checkViewLayout(1440, '01e-table-saved-views-1440.png');
    await checkViewLayout(1024, '01e-table-saved-views-1024.png');
    await page.setViewportSize(originalViewport);
    await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width, 'window did not return to its original width after table layout checks');

    // Board views are independent of table views for the same tag.
    await page.locator('[data-testid="view-board"]').click();
    await page.waitForSelector('[data-testid="board-view"]');
    await waitFor(async () => (await savedViewButtons.count()) === 0, 'table saved views leaked into the board list');
    expect((await page.locator('[data-testid="board-filter"]').inputValue()) === '', 'a saved table view auto-applied to the board');
    await waitFor(async () => (await page.locator('.board-card').count()) === 4, 'board should start with all 4 #book cards');
    expect((await page.locator('[data-testid="board-sort-field"]').inputValue()) === 'name', 'board should default to Name sort');
    expect((await page.locator('[data-testid="board-sort-direction"]').inputValue()) === 'asc', 'board should default to ascending direction');
    expect((await page.locator('.card-meta').count()) === 4 && (await page.locator('.card-rating').count()) === 4, 'board should start with card fields and rating footers visible');

    const boardFilter = page.locator('[data-testid="board-filter"]');
    await boardFilter.fill('the');
    await waitFor(async () => (await page.locator('.board-card').count()) === 3, 'board filter "the" should narrow to 3 cards');
    await page.locator('[data-testid="board-sort-field"]').selectOption('rating');
    await page.locator('[data-testid="board-sort-direction"]').selectOption('desc');
    await waitFor(
      async () => JSON.stringify(await groupCardIds('Up next')) === JSON.stringify(['book-hobbit', 'book-secret-garden']),
      'board rating-descending sort did not order Up next cards as expected',
    );
    expect(JSON.stringify(await groupCardIds('Finished')) === JSON.stringify(['book-left-hand']), 'board rating sort changed the filtered Finished cards');
    expect((await page.locator('[data-testid="board-count-Up next"]').textContent())?.trim() === '2', 'board group counts changed after filter/sort');
    expect((await page.locator('[data-testid="board-count-Reading"]').textContent())?.trim() === '0', 'empty board group disappeared after filter/sort');
    expect((await page.locator('[data-testid="board-count-Finished"]').textContent())?.trim() === '1', 'Finished board group count should be 1');
    expect((await page.locator('.card-meta').count()) === 3 && (await page.locator('.card-rating').count()) === 3, 'board cards should show Author and Rating before columns change');

    await setColumn('rating', false);
    await waitFor(async () => (await page.locator('.card-rating').count()) === 0, 'hiding Rating did not remove the rating footer');
    expect((await page.locator('[data-testid="board-sort-field"]').inputValue()) === 'name', 'hiding the active board sort column did not reset sort to Name');
    expect((await page.locator('[data-testid="board-sort-direction"]').inputValue()) === 'asc', 'hiding the active board sort column did not reset direction to ascending');
    await setColumn('rating', true);
    await page.locator('[data-testid="board-sort-field"]').selectOption('rating');
    await page.locator('[data-testid="board-sort-direction"]').selectOption('desc');
    await waitFor(
      async () => JSON.stringify(await groupCardIds('Up next')) === JSON.stringify(['book-hobbit', 'book-secret-garden']),
      'restoring the Rating column and sort did not restore board card order',
    );
    await setColumn('author', false);
    expect((await page.locator('.card-meta').count()) === 0, 'hiding Author did not remove card metadata');
    expect((await page.locator('.card-rating').count()) === 3, 'hiding Author should keep Rating footers');

    await page.locator('[data-testid="save-view-open"]').click();
    await page.locator('[data-testid="view-name-input"]').fill('Rated board');
    await page.locator('[data-testid="view-save-submit"]').click();
    await waitFor(async () => (await page.locator('[data-testid="view-name-input"]').count()) === 0, 'Save view did not close the board save form');
    await waitFor(async () => (await viewsForPath()).filter((view) => view.kind === 'board').length === 1, 'the board view was not persisted');
    storedViews = await viewsForPath();
    const boardView = storedViews.find((view) => view.name === 'Rated board');
    expect(Boolean(boardView), 'the saved board view is missing');
    expect(
      boardView.tag === 'book' &&
        boardView.kind === 'board' &&
        boardView.filter === 'the' &&
        boardView.sortField === 'rating' &&
        boardView.sortDirection === 'desc' &&
        JSON.stringify(boardView.columns) === JSON.stringify(['name', 'rating']),
      `unexpected board SavedView shape: ${JSON.stringify(boardView)}`,
    );
    expect(storedViews.filter((view) => view.kind === 'table' && view.tag === 'book').length === 2, 'saving a board view changed the table view list');
    await waitFor(
      async () => (await page.locator(`[data-testid="saved-view-${boardView.id}"]`).getAttribute('aria-pressed')) === 'true',
      'the newly saved board view should be highlighted',
    );

    // Numeric ties sort by name in the selected direction, and an edit does not overwrite the saved record.
    await boardFilter.fill('e');
    await waitFor(async () => (await page.locator('.board-card').count()) === 4, 'board filter "e" should show all 4 cards');
    await waitFor(
      async () => JSON.stringify(await groupCardIds('Finished')) === JSON.stringify(['book-left-hand', 'book-earthsea']),
      'board rating ties should use the deterministic name-descending tie-break',
    );
    expect(JSON.stringify(await groupCardIds('Up next')) === JSON.stringify(['book-hobbit', 'book-secret-garden']), 'board numeric sort order changed while testing the tie-break');
    expect((await viewsForPath()).find((view) => view.id === boardView.id)?.filter === 'the', 'editing the board filter overwrote the saved board view before Save view');
    await page.locator(`[data-testid="saved-view-${boardView.id}"]`).click();
    await waitFor(async () => (await boardFilter.inputValue()) === 'the', 'reapplying the board view did not restore its filter');
    await waitFor(async () => (await page.locator('.board-card').count()) === 3, 'reapplying the board view did not restore its 3 cards');
    await waitFor(
      async () => (await page.locator(`[data-testid="saved-view-${boardView.id}"]`).getAttribute('aria-pressed')) === 'true',
      'reapplying the board view did not highlight it',
    );

    await checkViewLayout(1440, '01e-board-saved-views-1440.png');
    await checkViewLayout(1024, '01e-board-saved-views-1024.png');
    await page.setViewportSize(originalViewport);
    await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width, 'window did not return to its original width after board layout checks');

    // The old profile store is no longer a persistence source. Invalid legacy
    // records and malformed JSON must leave the SQLite-backed views intact.
    const storeWithBadRecords = await storedPaths();
    const validRecords = await viewsForPath();
    expect(validRecords.length === 3, 'expected 2 table views and 1 board view before invalid-record test');
    const legacyStore =
      storeWithBadRecords && typeof storeWithBadRecords === 'object' && !Array.isArray(storeWithBadRecords)
        ? { ...storeWithBadRecords }
        : {};
    legacyStore[notebookPath] = [
      ...JSON.parse(JSON.stringify(validRecords)),
      null,
      { ...validRecords[0], id: 'bad-kind', kind: 'calendar' },
      { ...validRecords[0], id: 'bad-name', name: 42 },
      { ...validRecords[1], id: 'bad-direction', sortDirection: 'sideways' },
      { ...validRecords[2], id: 'bad-columns', columns: 'name' },
    ];
    await page.evaluate(
      ({ key, payload }) => window.localStorage.setItem(key, payload),
      { key: storageKey, payload: JSON.stringify(legacyStore) },
    );
    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'reload did not return to page-today in document view');

    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await savedViewButtons.count()) === 2, 'valid table views did not survive reload with bad legacy profile records');
    expect((await page.locator('[data-testid="table-filter"]').inputValue()) === '', 'a saved view auto-applied on reload');
    await waitFor(async () => (await rowIds()).length === 4, 'table did not start unfiltered after reload');
    expect(
      JSON.stringify(await headerKeys()) === JSON.stringify(['sort-name', 'sort-author', 'sort-status', 'sort-rating']),
      'table did not start with all columns visible after reload',
    );
    expect((await page.locator('[data-testid^="saved-view-"][aria-pressed="true"]').count()) === 0, 'no saved view should be highlighted on reload');
    await page.locator(`[data-testid="saved-view-${viewA.id}"]`).click();
    await waitFor(async () => (await page.locator('[data-testid="table-filter"]').inputValue()) === 'the', 'reloaded table view did not reapply its filter');
    await waitFor(
      async () => JSON.stringify(await rowIds()) === JSON.stringify(['book-left-hand', 'book-hobbit', 'book-secret-garden']),
      'reloaded table view did not reapply its rows and sort',
    );
    await waitFor(async () => (await sortState('rating')) === 'descending', 'reloaded table view did not reapply its Rating sort indicator');
    await openColumns();
    expect(!(await columnCheckbox('author').isChecked()), 'reloaded table view did not keep Author hidden');
    expect((await columnCheckbox('status').isChecked()) && (await columnCheckbox('rating').isChecked()), 'reloaded table view did not keep Status and Rating visible');
    expect((await columnCheckbox('name').isDisabled()) && (await columnCheckbox('name').isChecked()), 'Name should always stay a checked, disabled column');
    await closeColumns();

    await page.locator('[data-testid="view-board"]').click();
    await page.waitForSelector('[data-testid="board-view"]');
    await waitFor(async () => (await savedViewButtons.count()) === 1, 'board saved view list did not reappear after reload');
    expect((await page.locator('[data-testid="board-filter"]').inputValue()) === '', 'a board view auto-applied on reload');
    await waitFor(async () => (await page.locator('.board-card').count()) === 4, 'board did not start unfiltered after reload');
    await page.locator(`[data-testid="saved-view-${boardView.id}"]`).click();
    await waitFor(async () => (await page.locator('[data-testid="board-filter"]').inputValue()) === 'the', 'reloaded board view did not reapply its filter');
    await waitFor(
      async () => JSON.stringify(await groupCardIds('Up next')) === JSON.stringify(['book-hobbit', 'book-secret-garden']),
      'reloaded board view did not reapply its card sort',
    );
    expect((await page.locator('[data-testid="board-sort-field"]').inputValue()) === 'rating' && (await page.locator('[data-testid="board-sort-direction"]').inputValue()) === 'desc', 'reloaded board view did not restore its sort controls');
    expect((await page.locator('.card-meta').count()) === 0 && (await page.locator('.card-rating').count()) === 3, 'reloaded board view did not restore its visible card fields');
    await waitFor(
      async () => (await page.locator(`[data-testid="saved-view-${boardView.id}"]`).getAttribute('aria-pressed')) === 'true',
      'reloaded board view did not highlight as active',
    );

    // Remove the injected legacy entry so the deleted core rows cannot be
    // re-imported by the one-time migration on a later reload.
    await page.evaluate((key) => window.localStorage.removeItem(key), storageKey);

    // Delete one table view, then prove the deletion survives another reload while the other views remain.
    await page.locator('[data-testid="view-table"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await savedViewButtons.count()) === 2, 'table view list should still have 2 views before deletion');
    await page.locator(`[data-testid="view-delete-${viewB.id}"]`).click();
    await waitFor(async () => (await savedViewButtons.count()) === 1, 'Delete view did not remove the selected view from the list');
    expect((await page.locator(`[data-testid="saved-view-${viewB.id}"]`).count()) === 0, 'deleted table view button is still present');
    expect((await page.locator(`[data-testid="saved-view-${viewA.id}"]`).count()) === 1, 'deleting one view removed another view');
    storedViews = await viewsForPath();
    expect(
      storedViews.filter((view) => view.kind === 'table').length === 1 &&
        storedViews.filter((view) => view.kind === 'table')[0]?.id === viewA.id &&
        storedViews.some((view) => view.kind === 'board' && view.id === boardView.id),
      'deleted table view was not removed from SQLite while preserving the other views',
    );

    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'second reload did not return to page-today in document view');
    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await savedViewButtons.count()) === 1, 'deleted view reappeared after reload, or surviving view disappeared');
    expect((await page.locator(`[data-testid="saved-view-${viewB.id}"]`).count()) === 0, 'deleted table view came back after reload');
    await page.locator(`[data-testid="saved-view-${viewA.id}"]`).click();
    await waitFor(async () => (await page.locator('[data-testid="table-filter"]').inputValue()) === 'the', 'surviving table view did not apply after the deletion reload');
    await waitFor(async () => (await sortState('rating')) === 'descending', 'surviving table view lost its sort after the deletion reload');
    expect(
      JSON.stringify(await headerKeys()) === JSON.stringify(['sort-name', 'sort-status', 'sort-rating']),
      'surviving table view lost its columns after the deletion reload',
    );
    await page.locator('[data-testid="view-board"]').click();
    await page.waitForSelector('[data-testid="board-view"]');
    await waitFor(async () => (await savedViewButtons.count()) === 1, 'board view did not survive deletion of a table view');
    expect((await page.locator(`[data-testid="saved-view-${boardView.id}"]`).count()) === 1, 'deleting a table view removed the board view');

    // Delete the remaining core views through the UI so later checks start
    // without profile-scoped rows, then prove the empty list survives reload.
    await page.locator('[data-testid="view-table"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await page.locator(`[data-testid="view-delete-${viewA.id}"]`).click();
    await waitFor(async () => (await savedViewButtons.count()) === 0, 'deleting the surviving table view failed');
    await page.locator('[data-testid="view-board"]').click();
    await page.waitForSelector('[data-testid="board-view"]');
    await page.locator(`[data-testid="view-delete-${boardView.id}"]`).click();
    await waitFor(async () => (await savedViewButtons.count()) === 0, 'deleting the surviving board view failed');
    await waitFor(async () => (await viewsForPath()).length === 0, 'saved views remained in SQLite after UI deletion');

    // Invalid legacy JSON is harmless. The notebook views still render from SQLite.
    await page.evaluate((key) => window.localStorage.setItem(key, '{not valid json'), storageKey);
    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'invalid JSON reload did not return to page-today in document view');
    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await rowIds()).length === 4, 'table did not render after bad legacy localStorage JSON');
    expect((await savedViewButtons.count()) === 0, 'bad legacy localStorage JSON should not change the empty SQLite view list');
    expect((await page.locator('[data-testid="table-filter"]').inputValue()) === '', 'bad localStorage JSON should leave the table at its default filter');

    await page.evaluate((key) => window.localStorage.removeItem(key), storageKey);
    await page.locator('[data-testid="view-doc"]').click();
    await page.waitForSelector('[data-testid="document-view"]');
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'saved views check did not return to page-today');
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'save status did not settle after saved views checks');
    return {
      tableViews: [viewA.name, viewB.name],
      boardView: boardView.name,
      storageKey,
      pathScoped: true,
      tableFilter: 'the',
      tableSort: 'rating desc',
      boardSort: 'rating desc',
      reloads: 3,
      deleted: viewB.name,
      sqliteBacked: true,
      legacyRecordsIgnored: true,
      invalidJsonIgnored: true,
      layoutWidths: [1024, 1440],
    };
  });

  await step('criterion 1f: mentions link pages and entities, show backlinks across reloads, and clean up a temporary page', async () => {
    expect((await page.locator('[data-testid="document-view"]').count()) === 1, 'mention check should start in document view');
    expect((await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'mention check should start on page-today');

    const pagesBefore = JSON.stringify(nb.listPages());
    const todayBefore = JSON.stringify(nb.getPage('page-today').blocks);
    const readingBefore = JSON.stringify(nb.getPage('page-reading').blocks);
    const entitiesBefore = JSON.stringify(nb.listEntities({ limit: 100000 }));
    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));

    const checkLayout = async (width, shotName) => {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === width, `window did not resize to ${width}px for mentions`);
      await page.waitForTimeout(150);
      const metrics = await page.evaluate(() => {
        const wrap = document.querySelector('.doc-wrap');
        const menu = document.querySelector('[data-testid="mention-menu"]');
        const links = document.querySelector('[data-testid="page-links"]');
        const rect = (element) => {
          const box = element.getBoundingClientRect();
          return { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
        };
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          docScroll: document.documentElement.scrollWidth,
          wrapScroll: wrap.scrollWidth,
          wrapClient: wrap.clientWidth,
          menu: menu ? rect(menu) : null,
          links: links ? rect(links) : null,
        };
      });
      expect(metrics.docScroll <= width + 1, `mention page scrolls sideways at ${width}px: ${JSON.stringify(metrics)}`);
      expect(metrics.wrapScroll <= metrics.wrapClient + 1, `mention content overflows at ${width}px: ${JSON.stringify(metrics)}`);
      if (metrics.menu) {
        expect(
          metrics.menu.left >= 0 &&
            metrics.menu.right <= width + 1 &&
            metrics.menu.top >= 0 &&
            metrics.menu.bottom <= metrics.innerHeight + 1,
          `mention menu leaves the viewport at ${width}px: ${JSON.stringify(metrics.menu)}`,
        );
      }
      if (metrics.links) {
        expect(
          metrics.links.left >= 0 && metrics.links.right <= width + 1,
          `page links panel leaves the viewport at ${width}px: ${JSON.stringify(metrics.links)}`,
        );
      }
      await shot(shotName);
      return metrics;
    };

    await page.locator('[data-testid="new-page"]').click();
    await waitFor(() => nb.listPages().length === 3, 'temporary page for mentions was not created');
    const temp = nb.listPages().find((candidate) => candidate.title === 'Untitled page');
    expect(Boolean(temp), 'new temporary page should start as Untitled page');
    const tempId = temp.id;
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Untitled page', 'new temporary page did not open');

    await page.locator(`[data-testid="rename-page-${tempId}"]`).click();
    const renameInput = page.locator('[data-testid="rename-page-input"]');
    await renameInput.waitFor();
    await renameInput.fill('Mention scratch');
    await renameInput.press('Enter');
    await waitFor(() => nb.listPages().find((candidate) => candidate.id === tempId)?.title === 'Mention scratch', 'temporary mention page was not renamed');
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Mention scratch', 'renamed mention page title did not appear');
    const tempBlockId = nb.getPage(tempId).blocks[0].id;

    await page.waitForTimeout(350);
    await page.locator('.endpaper-editor .blk-text').first().click();
    await page.waitForSelector('.endpaper-editor.ProseMirror-focused');
    await page.waitForTimeout(150);

    const menu = page.locator('[data-testid="mention-menu"]');
    await typeSlow('@');
    await menu.waitFor();
    expect((await page.locator(`[data-testid="mention-option-page-${tempId}"]`).count()) === 0, 'the current page should be filtered from page suggestions');
    await page.locator('[data-testid="mention-option-entity-book-hobbit"]').waitFor();
    await page.keyboard.press('Escape');
    await waitFor(async () => (await menu.count()) === 0, 'Escape did not dismiss the mention menu');
    await page.keyboard.press('Backspace');
    await waitFor(async () => ((await page.locator('.endpaper-editor .blk-text').first().textContent()) ?? '').trim() === '', 'could not clear the dismissed mention query');

    const noMatchQuery = '@zzzz-no-such';
    await typeSlow(noMatchQuery);
    await menu.waitFor();
    await page.locator('[data-testid="mention-menu-empty"]').waitFor();
    expect((await menu.locator('[data-testid^="mention-option-"]').count()) === 0, 'a nonsense mention query should have no options');
    await shot('01f-mention-menu-empty.png');
    await page.keyboard.press('Escape');
    await waitFor(async () => (await menu.count()) === 0, 'Escape did not dismiss the empty mention menu');
    for (let index = 0; index < noMatchQuery.length; index += 1) await page.keyboard.press('Backspace');
    await waitFor(async () => ((await page.locator('.endpaper-editor .blk-text').first().textContent()) ?? '').trim() === '', 'could not clear the empty mention query');

    await typeSlow('Visit @r');
    await menu.waitFor();
    const firstPageOption = page.locator('[data-testid="mention-option-page-page-today"]');
    const readingOption = page.locator('[data-testid="mention-option-page-page-reading"]');
    await firstPageOption.waitFor();
    await readingOption.waitFor();
    expect((await firstPageOption.getAttribute('aria-selected')) === 'true', 'the first page suggestion should start active');
    expect((await readingOption.getAttribute('aria-selected')) === 'false', 'the second page suggestion should start inactive');

    const menuLayout1024 = await checkLayout(1024, '01f-mention-menu-1024.png');
    const menuLayout1440 = await checkLayout(1440, '01f-mention-menu-1440.png');
    expect(Boolean(menuLayout1024.menu && menuLayout1440.menu), 'mention menu was missing during layout checks');
    await checkLayout(1024, '01f-mention-menu-1024.png');
    // Resizes can move a suggestion under the pointer. Hover the first page row
    // so its hover-active row is the starting point for the keyboard sequence.
    await firstPageOption.hover();
    await waitFor(async () => (await firstPageOption.getAttribute('aria-selected')) === 'true', 'hovering the first page suggestion did not make it active');

    await page.keyboard.press('ArrowDown');
    await waitFor(async () => (await readingOption.getAttribute('aria-selected')) === 'true', 'ArrowDown did not select the Reading list page suggestion');
    await page.keyboard.press('ArrowUp');
    await waitFor(async () => (await firstPageOption.getAttribute('aria-selected')) === 'true', 'ArrowUp did not return to the first page suggestion');
    await page.keyboard.press('ArrowDown');
    await waitFor(async () => (await readingOption.getAttribute('aria-selected')) === 'true', 'ArrowDown did not move back to the Reading list suggestion');
    await page.keyboard.press('Enter');
    await waitFor(async () => (await page.locator('[data-testid="mention-menu"]').count()) === 0, 'Enter did not close the page mention menu');

    const pagePill = page.locator('[data-testid="mention-page-page-reading"]');
    await pagePill.waitFor();
    expect((await pagePill.textContent())?.trim() === '@Reading list', 'the page mention pill should show the current page title');
    await typeSlow(' then @Hobbit');
    const entityOption = page.locator('[data-testid="mention-option-entity-book-hobbit"]');
    await entityOption.waitFor();
    const entityOptionText = (await entityOption.textContent()) ?? '';
    expect(entityOptionText.includes('Entity') && entityOptionText.includes('#book'), `entity option should show its type and tag: ${entityOptionText}`);
    await page.keyboard.press('ArrowDown');
    await waitFor(async () => (await entityOption.getAttribute('aria-selected')) === 'true', 'the entity suggestion should stay active with one match');
    await page.keyboard.press('Enter');
    await waitFor(async () => (await page.locator('[data-testid="mention-menu"]').count()) === 0, 'Enter did not close the entity mention menu');

    const entityPill = page.locator('[data-testid="mention-entity-book-hobbit"]');
    await entityPill.waitFor();
    expect((await entityPill.textContent())?.trim() === '@The Hobbit', 'the entity mention pill should show the current entity name');
    expect((await page.locator('.endpaper-editor').textContent())?.includes('@[') === false, 'the editor exposed raw mention tokens');
    const storedText = 'Visit @[page:page-reading] then @[entity:book-hobbit]';
    await waitFor(() => nb.getPage(tempId).blocks.find((block) => block.id === tempBlockId)?.text === storedText, 'the DB block text should store both mention tokens');
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'mention block did not finish saving');

    const linksPanel = page.locator('[data-testid="page-links"]');
    await linksPanel.waitFor();
    const outgoingPage = page.locator('[data-testid="outgoing-link-page-page-reading"]');
    const outgoingEntity = page.locator('[data-testid="outgoing-link-entity-book-hobbit"]');
    await outgoingPage.waitFor();
    await outgoingEntity.waitFor();
    const outgoingPageText = (await outgoingPage.textContent()) ?? '';
    const outgoingEntityText = (await outgoingEntity.textContent()) ?? '';
    expect(outgoingPageText.includes('@Reading list') && outgoingPageText.includes('Page'), `page outgoing link missing label or kind: ${outgoingPageText}`);
    expect(outgoingEntityText.includes('@The Hobbit') && outgoingEntityText.includes('Entity'), `entity outgoing link missing label or kind: ${outgoingEntityText}`);
    expect(!((await linksPanel.textContent()) ?? '').includes('@['), 'the links panel exposed raw mention tokens');
    const ipcLinks = await page.evaluate((id) => window.endpaper.getPageLinks(id), tempId);
    expect(
      ipcLinks.outgoing.length === 2 &&
        ipcLinks.outgoing.every((link) => link.exists) &&
        ipcLinks.backlinks.length === 0,
      `unexpected getPageLinks IPC result: ${JSON.stringify(ipcLinks)}`,
    );

    const panelLayout1024 = await checkLayout(1024, '01f-page-links-1024.png');
    const panelLayout1440 = await checkLayout(1440, '01f-page-links-1440.png');
    expect(Boolean(panelLayout1024.links && panelLayout1440.links), 'page links panel was missing during layout checks');
    await page.setViewportSize(originalViewport);
    await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width, 'window did not return to its original width after mention layout checks');

    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'mention reload did not return to page-today');
    await page.locator(`[data-testid="page-${tempId}"]`).click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Mention scratch', 'the temporary mention page did not reopen after reload');
    await page.locator('[data-testid="mention-page-page-reading"]').waitFor();
    await page.locator('[data-testid="mention-entity-book-hobbit"]').waitFor();
    await linksPanel.waitFor();
    await outgoingPage.waitFor();
    expect(nb.getPage(tempId).blocks.find((block) => block.id === tempBlockId)?.text === storedText, 'reloading changed the stored mention tokens');

    await page.locator('[data-testid="mention-page-page-reading"]').click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Reading list', 'clicking the page mention did not open Reading list');
    const backlink = page.locator(`[data-testid="backlink-${tempBlockId}"]`);
    await backlink.waitFor();
    const backlinkText = (await backlink.textContent()) ?? '';
    expect(backlinkText.includes('Mention scratch'), `backlink missing its source page title: ${backlinkText}`);
    expect(backlinkText.includes('Visit @Reading list then @The Hobbit'), `backlink snippet is not readable: ${backlinkText}`);
    expect(!backlinkText.includes('@['), 'backlink snippet exposed raw mention tokens');
    expect(((await linksPanel.textContent()) ?? '').includes('Backlinks'), 'target page links panel should render its Backlinks heading');

    const backlinkLayout1024 = await checkLayout(1024, '01f-backlink-1024.png');
    const backlinkLayout1440 = await checkLayout(1440, '01f-backlink-1440.png');
    expect(Boolean(backlinkLayout1024.links && backlinkLayout1440.links), 'backlinks panel was missing during layout checks');
    await page.setViewportSize(originalViewport);
    await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width, 'window did not return to its original width after backlink layout checks');

    await backlink.click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Mention scratch', 'clicking the backlink did not return to the source page');
    const sourceBlock = page.locator(`[data-testid="block-${tempBlockId}"]`);
    await sourceBlock.waitFor();
    await waitFor(async () => sourceBlock.evaluate((element) => element.classList.contains('search-target')), 'clicking the backlink did not highlight the source block');
    await waitFor(async () => {
      const box = await sourceBlock.boundingBox();
      const height = await page.evaluate(() => window.innerHeight);
      return Boolean(box && box.y >= 0 && box.y + box.height <= height);
    }, 'clicking the backlink did not scroll the source block into view');

    await page.locator('[data-testid="mention-entity-book-hobbit"]').click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'clicking the entity mention did not open its owning page');
    expect(nb.getEntity('book-hobbit')?.pageId === 'page-today', 'The Hobbit should be owned by page-today');
    const ownerBlock = page.locator('[data-testid="block-book-hobbit"]');
    await ownerBlock.waitFor();
    await waitFor(async () => ownerBlock.evaluate((element) => element.classList.contains('search-target')), 'the entity mention did not highlight its owning block');
    await waitFor(async () => {
      const box = await ownerBlock.boundingBox();
      const height = await page.evaluate(() => window.innerHeight);
      return Boolean(box && box.y >= 0 && box.y + box.height <= height);
    }, 'the entity mention did not scroll its owning block into view');

    await page.locator(`[data-testid="page-${tempId}"]`).click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Mention scratch', 'the temporary mention page did not reopen for cleanup');
    await page.locator(`[data-testid="delete-page-${tempId}"]`).click();
    await page.locator(`[data-testid="confirm-delete-page-${tempId}"]`).click();
    await waitFor(() => !nb.listPages().some((candidate) => candidate.id === tempId), 'the temporary mention page was not deleted');
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'deleting the temporary mention page did not fall back to page-today');
    expect((await page.locator(`[data-testid="page-${tempId}"]`).count()) === 0, 'the deleted temporary page is still in the sidebar');
    expect(JSON.stringify(nb.listPages()) === pagesBefore, 'deleting the temporary mention page changed the page list or titles');
    expect(JSON.stringify(nb.getPage('page-today').blocks) === todayBefore, 'the mention check changed page-today blocks after cleanup');
    expect(JSON.stringify(nb.getPage('page-reading').blocks) === readingBefore, 'the mention check changed page-reading blocks after cleanup');
    expect(JSON.stringify(nb.listEntities({ limit: 100000 })) === entitiesBefore, 'the mention check changed entities after cleanup');
    expect(nb.getPageLinks('page-reading').backlinks.length === 0, 'the deleted temporary page left a backlink behind');
    await waitFor(async () => (await page.locator('[data-testid="page-links-outgoing-empty"]').count()) === 1, 'the links panel did not refresh after deleting the temporary page');
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'save status did not settle after deleting the temporary mention page');

    return {
      tempPageId: tempId,
      blockId: tempBlockId,
      storedText,
      suggestions: ['page:page-reading (ArrowDown, ArrowUp)', 'entity:book-hobbit'],
      reloadKeptMentions: true,
      backlinkFrom: 'Mention scratch',
      entityOwner: 'page-today',
      layoutWidths: [1024, 1440],
      cleanup: 'page list, page blocks, and entities restored',
    };
  });

  await step('criterion 1g: attachments insert, preview, rename, open and remove image and file blocks', async () => {
    expect((await page.locator('[data-testid="document-view"]').count()) === 1, 'attachment check should start in document view');
    expect((await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'attachment check should start on page-today');
    expect((await page.locator('[data-testid="attach-file-button"]').count()) === 1, 'the attach file button should be visible');

    const todayBefore = JSON.stringify(nb.getPage('page-today').blocks);
    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const renamedName = `renamed-preview-${stamp}.png`;
    const fileInput = page.locator('[data-testid="attach-file-input"]');
    expect((await fileInput.count()) === 1, 'the attach file input should be present');
    const attachmentDir = env.ENDPAPER_ATTACHMENT_TEMP_DIR || path.join(tmpdir(), 'endpaper-attachments');
    const blobBytes = (blobId) =>
      Buffer.concat(
        raw
          .prepare('SELECT data FROM attachment_blob_chunks WHERE blob_id = ? ORDER BY seq')
          .all(blobId)
          .map((row) => Buffer.from(row.data)),
      );

    const findAttachment = (fileName) =>
      nb.getPage('page-today').blocks.find((block) => {
        if (block.kind !== 'attachment') return false;
        try {
          return JSON.parse(block.text).fileName === fileName;
        } catch {
          return false;
        }
      });

    const checkAttachmentLayout = async (width, shotName) => {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === width, `window did not resize to ${width}px for attachments`);
      await page.waitForTimeout(150);
      const metrics = await page.evaluate(() => {
        const wrap = document.querySelector('.doc-wrap');
        const card = document.querySelector('.attachment-card');
        const image = document.querySelector('.attachment-image');
        const edges = (element) => {
          const box = element.getBoundingClientRect();
          return { left: box.left, right: box.right, width: box.width };
        };
        return {
          innerWidth: window.innerWidth,
          docScroll: document.documentElement.scrollWidth,
          wrapScroll: wrap ? wrap.scrollWidth : 0,
          wrapClient: wrap ? wrap.clientWidth : 0,
          card: card ? edges(card) : null,
          image: image ? edges(image) : null,
        };
      });
      expect(metrics.docScroll <= width + 1, `attachment page scrolls sideways at ${width}px: ${JSON.stringify(metrics)}`);
      expect(metrics.wrapScroll <= metrics.wrapClient + 1, `attachment content overflows at ${width}px: ${JSON.stringify(metrics)}`);
      if (metrics.card) {
        expect(
          metrics.card.left >= 0 && metrics.card.right <= width + 1,
          `attachment card leaves the viewport at ${width}px: ${JSON.stringify(metrics.card)}`,
        );
      }
      if (metrics.image) {
        expect(
          metrics.image.left >= 0 && metrics.image.right <= width + 1,
          `attachment image leaves the viewport at ${width}px: ${JSON.stringify(metrics.image)}`,
        );
      }
      await shot(shotName);
      return metrics;
    };

    // Image attachment: insert from the hidden file input, then verify the v2 blob reference and on-demand preview.
    const png = tinyPng(2, 2);
    const pngName = 'tiny-preview.png';
    await fileInput.setInputFiles({ name: pngName, mimeType: 'image/png', buffer: png });
    const imageBlock = await waitFor(() => findAttachment(pngName), 'the image attachment block was not saved');
    expect(imageBlock.kind === 'attachment', `image block kind=${imageBlock.kind}`);
    const imageSpec = JSON.parse(imageBlock.text);
    expect(
      imageSpec.version === 2 &&
        imageSpec.fileName === pngName &&
        imageSpec.mimeType === 'image/png' &&
        imageSpec.size === png.length &&
        /^[a-f0-9]{64}$/.test(imageSpec.blobId) &&
        !('data' in imageSpec),
      `stored image attachment JSON is wrong: ${imageBlock.text}`,
    );
    expect(imageBlock.text.length < 300, `new attachment block text should be small: ${imageBlock.text.length}`);
    expect(blobBytes(imageSpec.blobId).equals(png), 'the stored image blob bytes differ from the file');
    const imagePreview = page.locator(`[data-testid="attachment-image-${imageBlock.id}"]`);
    await imagePreview.waitFor();
    await waitFor(async () => (await imagePreview.evaluate((element) => element.naturalWidth)) > 0, 'the inline image preview did not load');
    expect((await imagePreview.getAttribute('src'))?.startsWith('blob:'), 'the v2 image preview should use a revoked-later object URL, not inline bytes');
    const imageCardText = (await page.locator(`[data-testid="attachment-${imageBlock.id}"]`).textContent()) ?? '';
    expect(imageCardText.includes(pngName), `the image card is missing its name: ${imageCardText}`);
    expect(!imageCardText.includes('"base64"') && !imageCardText.includes('"mimeType"'), 'the attachment card exposed its stored JSON');
    await shot('01g-attachment-image.png');

    // Rename through the UI, then verify the JSON and the card both change.
    await page.locator(`[data-testid="attachment-rename-${imageBlock.id}"]`).click();
    const renameInput = page.locator(`[data-testid="attachment-rename-input-${imageBlock.id}"]`);
    await renameInput.waitFor();
    expect((await renameInput.inputValue()) === pngName, 'the rename input should start with the current file name');
    await renameInput.fill(renamedName);
    await page.locator(`[data-testid="attachment-rename-save-${imageBlock.id}"]`).click();
    const renamedBlock = await waitFor(() => findAttachment(renamedName), 'the rename did not update the stored attachment JSON');
    expect(renamedBlock.id === imageBlock.id, 'the rename changed the attachment block id');
    const renamedSpec = JSON.parse(renamedBlock.text);
    expect(
      renamedSpec.version === 2 &&
        renamedSpec.mimeType === 'image/png' &&
        renamedSpec.blobId === imageSpec.blobId &&
        renamedSpec.size === png.length &&
        !('data' in renamedSpec),
      'the rename changed the attachment bytes or mime type',
    );
    await waitFor(
      async () => (await page.locator(`[data-testid="attachment-name-${imageBlock.id}"]`).textContent())?.trim() === renamedName,
      'the card did not show the renamed file name',
    );
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'the renamed attachment did not finish saving');

    // Opening uses the current (renamed) name and writes the original bytes to the temp directory.
    const waitForOpened = (fileName) =>
      waitFor(() => {
        if (!existsSync(attachmentDir)) return null;
        const entry = readdirSync(attachmentDir).find((candidate) => candidate.endsWith(`-${fileName}`));
        return entry ? path.join(attachmentDir, entry) : null;
      }, `Open did not write a temp file ending in -${fileName}`);
    await page.locator(`[data-testid="attachment-open-${imageBlock.id}"]`).click();
    const openedImage = await waitForOpened(renamedName);
    expect(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/.test(path.basename(openedImage)), `temp file name is not uuid-prefixed: ${openedImage}`);
    expect(readFileSync(openedImage).equals(png), 'the opened image temp file does not match the original bytes');

    // Text attachment: unique per run, shown as a file card with name and size, then opened.
    const textName = `attachment-note-${stamp}.txt`;
    const textBytes = Buffer.from(`Endpaper attachment check ${stamp}\n`, 'utf8');
    await fileInput.setInputFiles({ name: textName, mimeType: 'text/plain', buffer: textBytes });
    const textBlock = await waitFor(() => findAttachment(textName), 'the text attachment block was not saved');
    expect(textBlock.kind === 'attachment', `text block kind=${textBlock.kind}`);
    const textSpec = JSON.parse(textBlock.text);
    expect(
      textSpec.version === 2 &&
        textSpec.fileName === textName &&
        textSpec.mimeType === 'text/plain' &&
        textSpec.size === textBytes.length &&
        /^[a-f0-9]{64}$/.test(textSpec.blobId) &&
        !('data' in textSpec),
      'stored text attachment JSON is wrong',
    );
    expect(blobBytes(textSpec.blobId).equals(textBytes), 'the stored text blob bytes differ from the file');
    await page.locator(`[data-testid="attachment-${textBlock.id}"]`).waitFor();
    await waitFor(
      async () => (await page.locator(`[data-testid="attachment-name-${textBlock.id}"]`).textContent())?.trim() === textName,
      'the file card did not show the text file name',
    );
    const textSize = (await page.locator(`[data-testid="attachment-size-${textBlock.id}"]`).textContent())?.trim();
    expect(textSize === `${textBytes.length} B`, `the text file card size is wrong: ${textSize}`);
    expect((await page.locator(`[data-testid="attachment-image-${textBlock.id}"]`).count()) === 0, 'a text attachment should not render an image preview');

    await page.locator(`[data-testid="attachment-open-${textBlock.id}"]`).click();
    const openedText = await waitForOpened(textName);
    expect(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/.test(path.basename(openedText)), `temp file name is not uuid-prefixed: ${openedText}`);
    expect(readFileSync(openedText).equals(textBytes), 'the opened text temp file does not match the original bytes');

    // Both cards keep the document inside the viewport at the supported narrow and wide widths.
    const layout1024 = await checkAttachmentLayout(1024, '01g-attachment-1024.png');
    const layout1440 = await checkAttachmentLayout(1440, '01g-attachment-1440.png');
    expect(Boolean(layout1024.card && layout1440.card && layout1024.image && layout1440.image), 'attachment cards were missing during layout checks');
    await page.setViewportSize(originalViewport);
    await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width, 'window did not return to its original width after attachment layout checks');

    // Remove both attachments through their own controls and confirm page-today is back to its prior data.
    await page.locator(`[data-testid="attachment-remove-${imageBlock.id}"]`).click();
    await waitFor(() => !nb.getPage('page-today').blocks.some((block) => block.id === imageBlock.id), 'removing the image attachment did not delete its block');
    await page.locator(`[data-testid="attachment-remove-${textBlock.id}"]`).click();
    await waitFor(() => !nb.getPage('page-today').blocks.some((block) => block.id === textBlock.id), 'removing the text attachment did not delete its block');
    await waitFor(() => !nb.getPage('page-today').blocks.some((block) => block.kind === 'attachment'), 'attachment blocks remain after Remove');
    expect(JSON.stringify(nb.getPage('page-today').blocks) === todayBefore, 'removing attachments did not restore page-today block data');
    await waitFor(async () => (await page.locator('.endpaper-editor .blk').count()) === 13, 'the editor did not return to its original 13 blocks');
    expect((await page.locator('.attachment-card').count()) === 0, 'attachment cards remain in the editor after removal');
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'save status did not settle after removing attachments');
    expect(
      (await page.locator('[data-testid="document-view"]').count()) === 1 &&
        (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'page-today document view was not ready for the next checks',
    );
    await shot('01g-attachments-removed.png');

    try {
      rmSync(openedImage, { force: true });
      rmSync(openedText, { force: true });
    } catch {
      // temp file cleanup is best effort
    }

    return {
      imageBlockId: imageBlock.id,
      renamedTo: renamedName,
      textBlockId: textBlock.id,
      textFileName: textName,
      textFileBytes: textBytes.length,
      openedFiles: [path.basename(openedImage), path.basename(openedText)],
      layoutWidths: [1024, 1440],
      cleanup: 'both attachments removed; page-today blocks restored',
    };
  });

  await step('criterion 1h: page hierarchy nests, reorders and survives reload; trash restores and purges a deleted page', async () => {
    expect((await page.locator('[data-testid="document-view"]').count()) === 1, 'hierarchy check should start in document view');
    expect((await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'hierarchy check should start on page-today');

    const pagesBefore = JSON.stringify(nb.listPages());
    const todayBefore = JSON.stringify(nb.getPage('page-today').blocks);
    const trashBefore = JSON.stringify(nb.listTrash());
    const trashCountBeforeDelete = nb.listTrash().length;
    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const names = ['Hierarchy Alpha', 'Hierarchy Beta', 'Hierarchy Gamma'];
    const tempIds = [];

    for (const name of names) {
      const previousCount = nb.listPages().length;
      await page.locator('[data-testid="new-page"]').click();
      await waitFor(() => nb.listPages().length === previousCount + 1, `new page for ${name} was not created`);
      const created = nb.listPages().find((candidate) => candidate.title === 'Untitled page');
      expect(Boolean(created), `new page for ${name} should start as Untitled page`);
      await waitFor(
        async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Untitled page',
        `new page for ${name} did not open`,
      );
      tempIds.push(created.id);
      await page.locator(`[data-testid="rename-page-${created.id}"]`).click();
      const renameInput = page.locator('[data-testid="rename-page-input"]');
      await renameInput.waitFor();
      await renameInput.fill(name);
      await renameInput.press('Enter');
      await waitFor(() => nb.listPages().find((candidate) => candidate.id === created.id)?.title === name, `${name} was not renamed`);
      await waitFor(
        async () => (await page.locator(`[data-testid="page-${created.id}"]`).textContent())?.includes(name),
        `${name} did not appear in the sidebar`,
      );
    }
    const [alphaId, betaId, gammaId] = tempIds;

    // Type content into the page that will be deleted, restored and purged.
    await page.waitForTimeout(350);
    await page.locator('.endpaper-editor .blk-text').first().click();
    await page.waitForSelector('.endpaper-editor.ProseMirror-focused');
    await page.waitForTimeout(150);
    const gammaText = 'Hierarchy content survives trash';
    await typeSlow(gammaText);
    await waitFor(() => nb.getPage(gammaId).blocks.some((block) => block.text === gammaText), 'hierarchy page content was not saved');
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'hierarchy page content did not finish saving',
    );

    const sidebarRows = () =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-testid^="page-row-"]')).map((element) => ({
          id: element.getAttribute('data-page-id'),
          depth: Number(element.getAttribute('data-depth')),
        })),
      );

    const selectParent = async (pageId, parentId) => {
      await page.locator(`[data-testid="move-page-parent-${pageId}"]`).selectOption(parentId ?? '');
      await waitFor(
        () => (nb.listPages().find((candidate) => candidate.id === pageId)?.parentId ?? null) === parentId,
        `page ${pageId} parent did not change to ${parentId}`,
      );
    };

    const optionValues = (pageId) =>
      page
        .locator(`[data-testid="move-page-parent-${pageId}"] option`)
        .evaluateAll((options) => options.map((option) => option.value));

    const childrenOf = (parentId) =>
      nb
        .listPages()
        .filter((candidate) => candidate.parentId === parentId)
        .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
        .map((candidate) => candidate.id);

    await selectParent(betaId, alphaId);
    await selectParent(gammaId, alphaId);
    await waitFor(async () => {
      const rows = await sidebarRows();
      const row = (id) => rows.find((candidate) => candidate.id === id);
      return (
        row(alphaId)?.depth === 0 &&
        row(betaId)?.depth === 1 &&
        row(gammaId)?.depth === 1 &&
        rows.findIndex((candidate) => candidate.id === alphaId) < rows.findIndex((candidate) => candidate.id === betaId) &&
        rows.findIndex((candidate) => candidate.id === betaId) < rows.findIndex((candidate) => candidate.id === gammaId)
      );
    }, 'sidebar did not show Alpha with Beta and Gamma nested under it');
    expect(nb.listPages().find((candidate) => candidate.id === betaId)?.parentId === alphaId, 'Beta parentId was not stored');
    expect(nb.listPages().find((candidate) => candidate.id === gammaId)?.parentId === alphaId, 'Gamma parentId was not stored');
    expect(
      raw.prepare('SELECT page_parent_id FROM blocks WHERE id = ?').get(betaId)?.page_parent_id === alphaId,
      'Beta page_parent_id was not stored in the blocks table',
    );

    const alphaOptions = await optionValues(alphaId);
    expect(alphaOptions.includes(''), 'parent select should offer Top level');
    expect(
      (await page.locator(`[data-testid="move-page-parent-${alphaId}"] option[value=""]`).textContent())?.trim() === 'Top level',
      'Top level option label should be readable',
    );
    expect(
      !alphaOptions.includes(alphaId) && !alphaOptions.includes(betaId) && !alphaOptions.includes(gammaId),
      `Alpha parent options should exclude itself and its descendants: ${JSON.stringify(alphaOptions)}`,
    );
    expect(
      alphaOptions.includes('page-today') && alphaOptions.includes('page-reading'),
      `Alpha parent options should include other pages: ${JSON.stringify(alphaOptions)}`,
    );
    expect(await page.locator(`[data-testid="move-page-up-${betaId}"]`).isDisabled(), 'first child up should be disabled even though a root page precedes it');
    expect(await page.locator(`[data-testid="move-page-down-${gammaId}"]`).isDisabled(), 'last child down should be disabled');
    expect(!(await page.locator(`[data-testid="move-page-down-${betaId}"]`).isDisabled()), 'first child should be able to move down');
    expect(!(await page.locator(`[data-testid="move-page-up-${gammaId}"]`).isDisabled()), 'last child should be able to move up');

    // Move Beta down, then back up, without crossing into another parent.
    await page.locator(`[data-testid="move-page-down-${betaId}"]`).click();
    await waitFor(
      () => JSON.stringify(childrenOf(alphaId)) === JSON.stringify([gammaId, betaId]),
      'moving Beta down did not swap sibling order',
    );
    await waitFor(async () => {
      const rows = await sidebarRows();
      const gammaIndex = rows.findIndex((candidate) => candidate.id === gammaId);
      const betaIndex = rows.findIndex((candidate) => candidate.id === betaId);
      return gammaIndex >= 0 && betaIndex > gammaIndex && rows[betaIndex]?.depth === 1;
    }, 'sidebar sibling order did not follow move down');
    expect(await page.locator(`[data-testid="move-page-down-${betaId}"]`).isDisabled(), 'moved-down last child should have down disabled');
    expect(!(await page.locator(`[data-testid="move-page-up-${betaId}"]`).isDisabled()), 'moved-down child should be able to move up');
    await page.locator(`[data-testid="move-page-up-${betaId}"]`).click();
    await waitFor(
      () => JSON.stringify(childrenOf(alphaId)) === JSON.stringify([betaId, gammaId]),
      'moving Beta up did not restore sibling order',
    );
    await waitFor(async () => {
      const rows = await sidebarRows();
      return rows.findIndex((candidate) => candidate.id === betaId) < rows.findIndex((candidate) => candidate.id === gammaId);
    }, 'sidebar sibling order did not follow move up');

    // Nest Gamma under Beta, check depth two, then move it out to the root and back.
    await selectParent(gammaId, betaId);
    await waitFor(async () => {
      const rows = await sidebarRows();
      const row = (id) => rows.find((candidate) => candidate.id === id);
      return row(alphaId)?.depth === 0 && row(betaId)?.depth === 1 && row(gammaId)?.depth === 2;
    }, 'Gamma did not nest under Beta at depth two');
    const betaOptions = await optionValues(betaId);
    expect(
      !betaOptions.includes(betaId) && !betaOptions.includes(gammaId) && betaOptions.includes(alphaId),
      `Beta parent options should exclude itself and its descendants: ${JSON.stringify(betaOptions)}`,
    );
    const gammaOptions = await optionValues(gammaId);
    expect(
      !gammaOptions.includes(gammaId) && gammaOptions.includes(alphaId) && gammaOptions.includes(betaId),
      `Gamma parent options should exclude only itself: ${JSON.stringify(gammaOptions)}`,
    );
    const alphaChainOptions = await optionValues(alphaId);
    expect(
      !alphaChainOptions.includes(alphaId) && !alphaChainOptions.includes(betaId) && !alphaChainOptions.includes(gammaId),
      `Alpha parent options should exclude the whole branch: ${JSON.stringify(alphaChainOptions)}`,
    );
    await selectParent(gammaId, null);
    await waitFor(async () => {
      const rows = await sidebarRows();
      return rows.find((candidate) => candidate.id === gammaId)?.depth === 0;
    }, 'moving Gamma to the root did not return it to depth zero');
    expect(
      (nb.listPages().find((candidate) => candidate.id === gammaId)?.parentId ?? null) === null,
      'Gamma should be top level after moving to root',
    );
    await selectParent(gammaId, betaId);
    await waitFor(async () => {
      const rows = await sidebarRows();
      return rows.find((candidate) => candidate.id === gammaId)?.depth === 2;
    }, 'moving Gamma under Beta again did not restore depth two');
    expect(
      nb.listPages().find((candidate) => candidate.id === gammaId)?.parentId === betaId,
      'Gamma should return under Beta',
    );
    expect(JSON.stringify(childrenOf(alphaId)) === JSON.stringify([betaId]), 'Alpha should keep Beta as its only child');
    expect(JSON.stringify(childrenOf(betaId)) === JSON.stringify([gammaId]), 'Gamma should be the only child of Beta');

    const checkHierarchyLayout = async (width, shotName) => {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === width, `window did not resize to ${width}px for hierarchy`);
      await page.waitForTimeout(150);
      const metrics = await page.evaluate(() => {
        const sidebar = document.querySelector('.sidebar');
        const sidebarBox = sidebar ? sidebar.getBoundingClientRect() : null;
        const rect = (element) => {
          const box = element.getBoundingClientRect();
          return { left: box.left, right: box.right, width: box.width };
        };
        const selects = Array.from(document.querySelectorAll('[data-testid^="move-page-parent-"]'));
        const titles = Array.from(document.querySelectorAll('.page-item-title'));
        return {
          innerWidth: window.innerWidth,
          docScroll: document.documentElement.scrollWidth,
          sidebarScroll: sidebar ? sidebar.scrollWidth : 0,
          sidebarClient: sidebar ? sidebar.clientWidth : 0,
          sidebar: sidebarBox ? { left: sidebarBox.left, right: sidebarBox.right } : null,
          selects: selects.map(rect),
          minTitleWidth: titles.length ? Math.min(...titles.map((element) => element.getBoundingClientRect().width)) : 0,
          overflowY: sidebar ? getComputedStyle(sidebar).overflowY : '',
        };
      });
      expect(metrics.docScroll <= width + 1, `hierarchy page scrolls sideways at ${width}px: ${JSON.stringify(metrics)}`);
      expect(metrics.sidebarScroll <= metrics.sidebarClient + 1, `sidebar content overflows at ${width}px: ${JSON.stringify(metrics)}`);
      expect(
        Boolean(metrics.sidebar && metrics.sidebar.left >= 0 && metrics.sidebar.right <= width + 1),
        `sidebar leaves the viewport at ${width}px: ${JSON.stringify(metrics.sidebar)}`,
      );
      expect(
        metrics.selects.length > 0 &&
          metrics.selects.every(
            (select) => select.left >= metrics.sidebar.left - 1 && select.right <= metrics.sidebar.right + 1,
          ),
        `parent select leaves the sidebar at ${width}px: ${JSON.stringify(metrics.selects)}`,
      );
      expect(metrics.minTitleWidth >= 40, `page titles collapse at ${width}px: ${JSON.stringify(metrics.minTitleWidth)}`);
      expect(metrics.overflowY === 'auto', `sidebar should stay scrollable at ${width}px: ${metrics.overflowY}`);
      await shot(shotName);
      return metrics;
    };
    await checkHierarchyLayout(1024, '01h-page-hierarchy-1024.png');
    await checkHierarchyLayout(1440, '01h-page-hierarchy-1440.png');
    await page.setViewportSize(originalViewport);
    await waitFor(
      async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width,
      'window did not return to its original width after hierarchy layout checks',
    );

    // Reload and confirm the hierarchy and sibling order persist.
    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'reload did not open the first root page',
    );
    await waitFor(async () => {
      const rows = await sidebarRows();
      const index = (id) => rows.findIndex((candidate) => candidate.id === id);
      return (
        rows[index(alphaId)]?.depth === 0 &&
        rows[index(betaId)]?.depth === 1 &&
        rows[index(gammaId)]?.depth === 2 &&
        index(alphaId) < index(betaId) &&
        index(betaId) < index(gammaId)
      );
    }, 'page hierarchy and order did not survive reload');
    expect(nb.listPages().find((candidate) => candidate.id === betaId)?.parentId === alphaId, 'Beta parentId was lost after reload');
    expect(nb.listPages().find((candidate) => candidate.id === gammaId)?.parentId === betaId, 'Gamma parentId was lost after reload');
    await waitFor(
      async () => (await page.locator('[data-testid="trash-count"]').textContent())?.trim() === String(nb.listTrash().length),
      'trash count did not load after reload',
    );

    // Open Gamma, delete it, and check the active-page fallback and the trash entry.
    await page.locator(`[data-testid="page-${gammaId}"]`).click();
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === names[2],
      'nested page did not open after reload',
    );
    await waitFor(
      async () => (await page.locator('.endpaper-editor').textContent())?.includes(gammaText),
      'nested page content was missing after reload',
    );
    await page.locator(`[data-testid="delete-page-${gammaId}"]`).click();
    await page.locator(`[data-testid="confirm-delete-page-${gammaId}"]`).click();
    await waitFor(() => !nb.listPages().some((candidate) => candidate.id === gammaId), 'nested page was not deleted');
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'deleting the active nested page did not open a remaining page',
    );
    await waitFor(async () => (await page.locator(`[data-testid="page-${gammaId}"]`).count()) === 0, 'deleted nested page still shows in the sidebar');
    const trashAfterDelete = nb.listTrash();
    expect(trashAfterDelete.length === trashCountBeforeDelete + 1, `trash count after delete=${trashAfterDelete.length}`);
    expect(trashAfterDelete.some((entry) => entry.pageId === gammaId), 'deleted page is missing from the trash list');
    await waitFor(
      async () => (await page.locator('[data-testid="trash-count"]').textContent())?.trim() === String(trashAfterDelete.length),
      'trash toggle count did not update after delete',
    );
    if ((await page.locator('[data-testid="trash-panel"]').count()) === 0) {
      await page.locator('[data-testid="trash-toggle"]').click();
    }
    await page.waitForSelector('[data-testid="trash-panel"]');
    await page.locator(`[data-testid="trash-entry-${gammaId}"]`).waitFor();
    const trashEntryText = (await page.locator(`[data-testid="trash-entry-${gammaId}"]`).textContent()) ?? '';
    expect(trashEntryText.includes(names[2]), `trash entry missing its title: ${trashEntryText}`);
    expect(trashEntryText.includes('Deleted'), `trash entry missing its deleted time: ${trashEntryText}`);
    await shot('01h-page-trash.png');

    // History undo restores the page and removes its trash entry.
    const deleteOp = nb.listOps().find((op) => op.action === 'delete_page' && op.targetId === gammaId);
    expect(Boolean(deleteOp), 'delete_page op missing for the nested page');
    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]');
    await page.locator(`[data-testid="undo-op-${deleteOp.id}"]`).click();
    await waitFor(() => nb.listPages().some((candidate) => candidate.id === gammaId), 'undo delete did not restore the nested page');
    await waitFor(
      async () => (await page.locator(`[data-testid="op-row-${deleteOp.id}"]`).getAttribute('data-status')) === 'reverted',
      'delete_page op was not marked reverted',
    );
    await page.locator('[data-testid="history-close"]').click();
    await waitFor(() => !nb.listTrash().some((entry) => entry.pageId === gammaId), 'History undo did not remove the trash entry');
    await waitFor(async () => (await page.locator(`[data-testid="trash-entry-${gammaId}"]`).count()) === 0, 'trash panel still shows the undone page');
    await waitFor(
      async () => (await page.locator('[data-testid="trash-count"]').textContent())?.trim() === String(trashCountBeforeDelete),
      'trash count did not return after undo',
    );
    expect(nb.listPages().find((candidate) => candidate.id === gammaId)?.parentId === betaId, 'undo did not restore the page under its parent');
    await waitFor(async () => {
      const rows = await sidebarRows();
      return rows.find((candidate) => candidate.id === gammaId)?.depth === 2;
    }, 'undone page did not return under its parent in the sidebar');

    // Delete again, then use Trash Restore and check the content and parent.
    await page.locator(`[data-testid="page-${gammaId}"]`).click();
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === names[2],
      'restored nested page did not open for the second delete',
    );
    await page.locator(`[data-testid="delete-page-${gammaId}"]`).click();
    await page.locator(`[data-testid="confirm-delete-page-${gammaId}"]`).click();
    await waitFor(() => !nb.listPages().some((candidate) => candidate.id === gammaId), 'nested page was not deleted a second time');
    await waitFor(() => nb.listTrash().some((entry) => entry.pageId === gammaId), 'second delete did not create a trash entry');
    await waitFor(async () => (await page.locator(`[data-testid="trash-entry-${gammaId}"]`).count()) === 1, 'trash panel did not show the second delete');
    await page.locator(`[data-testid="trash-restore-${gammaId}"]`).click();
    await waitFor(() => nb.listPages().some((candidate) => candidate.id === gammaId), 'Trash Restore did not bring the page back');
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === names[2],
      'restored page did not open after Trash Restore',
    );
    await waitFor(async () => (await page.locator('.endpaper-editor').textContent())?.includes(gammaText), 'restored page content missing');
    await waitFor(async () => (await page.locator(`[data-testid="trash-entry-${gammaId}"]`).count()) === 0, 'restored page is still shown in trash');
    await waitFor(
      async () => (await page.locator('[data-testid="trash-count"]').textContent())?.trim() === String(trashCountBeforeDelete),
      'trash count did not return after restore',
    );
    expect(nb.listPages().find((candidate) => candidate.id === gammaId)?.parentId === betaId, 'restored page did not return under its parent');
    await waitFor(async () => {
      const rows = await sidebarRows();
      return rows.find((candidate) => candidate.id === gammaId)?.depth === 2;
    }, 'restored page did not appear at depth two in the sidebar');
    const restoreOp = nb
      .listOps()
      .find((op) => op.action === 'restore_trash_page' && op.targetId === gammaId && op.id > deleteOp.id);
    expect(Boolean(restoreOp), 'Trash Restore did not log a restore_trash_page op');
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'restored page did not settle before the next delete',
    );

    // Delete again and purge forever.
    await page.locator(`[data-testid="delete-page-${gammaId}"]`).click();
    await page.locator(`[data-testid="confirm-delete-page-${gammaId}"]`).click();
    await waitFor(() => !nb.listPages().some((candidate) => candidate.id === gammaId), 'nested page was not deleted for purge');
    await waitFor(async () => (await page.locator(`[data-testid="trash-entry-${gammaId}"]`).count()) === 1, 'trash entry was missing before purge');
    await page.locator(`[data-testid="trash-purge-${gammaId}"]`).click();
    await waitFor(() => !nb.listTrash().some((entry) => entry.pageId === gammaId), 'Delete forever did not remove the trash entry');
    await waitFor(async () => (await page.locator(`[data-testid="trash-entry-${gammaId}"]`).count()) === 0, 'trash panel still shows the purged page');
    expect(!nb.listPages().some((candidate) => candidate.id === gammaId), 'purged page should stay deleted');
    expect((await page.locator(`[data-testid="page-${gammaId}"]`).count()) === 0, 'purged page returned to the page list');
    await waitFor(
      async () => (await page.locator('[data-testid="trash-count"]').textContent())?.trim() === String(trashCountBeforeDelete),
      'trash count did not return after purge',
    );

    // A page with children cannot be deleted.
    const pagesBeforeBlocked = JSON.stringify(nb.listPages());
    const trashBeforeBlocked = JSON.stringify(nb.listTrash());
    await page.locator(`[data-testid="delete-page-${alphaId}"]`).click();
    await page.locator(`[data-testid="confirm-delete-page-${alphaId}"]`).click();
    const toast = page.locator('[data-testid="toast"]');
    await waitFor(
      async () => ((await toast.textContent()) ?? '').includes('child pages'),
      'deleting a page with children did not show the core error toast',
    );
    const blockedToast = (await toast.textContent()) ?? '';
    expect(blockedToast.includes('Delete failed:'), `toast missing the delete error prefix: ${blockedToast}`);
    expect(nb.listPages().some((candidate) => candidate.id === alphaId), 'page with children should stay after the rejected delete');
    expect(nb.listPages().some((candidate) => candidate.id === betaId), 'child page should stay after the rejected delete');
    expect(JSON.stringify(nb.listPages()) === pagesBeforeBlocked, 'rejected delete changed the page list');
    expect(JSON.stringify(nb.listTrash()) === trashBeforeBlocked, 'rejected delete added a trash entry');

    // Clean up the remaining temporary pages, children first.
    const deleteAndPurge = async (pageId, label) => {
      await page.locator(`[data-testid="delete-page-${pageId}"]`).click();
      await page.locator(`[data-testid="confirm-delete-page-${pageId}"]`).click();
      await waitFor(() => !nb.listPages().some((candidate) => candidate.id === pageId), `${label} was not deleted during cleanup`);
      await waitFor(() => nb.listTrash().some((entry) => entry.pageId === pageId), `${label} did not enter trash during cleanup`);
      await waitFor(async () => (await page.locator(`[data-testid="trash-purge-${pageId}"]`).count()) === 1, `${label} purge button missing`);
      await page.locator(`[data-testid="trash-purge-${pageId}"]`).click();
      await waitFor(() => !nb.listTrash().some((entry) => entry.pageId === pageId), `${label} was not purged during cleanup`);
    };
    await deleteAndPurge(betaId, 'Beta');
    await deleteAndPurge(alphaId, 'Alpha');

    await waitFor(() => JSON.stringify(nb.listTrash()) === trashBefore, 'trash did not return to its original entries after cleanup');
    await waitFor(() => JSON.stringify(nb.listPages()) === pagesBefore, 'page list and order were not restored after cleanup');
    expect(JSON.stringify(nb.getPage('page-today').blocks) === todayBefore, 'page-today content changed during hierarchy checks');
    if ((await page.locator('[data-testid="trash-panel"]').count()) > 0) {
      await page.locator('[data-testid="trash-toggle"]').click();
    }
    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'could not return to page-today after hierarchy cleanup',
    );
    await waitFor(async () => (await page.locator('.endpaper-editor .blk').count()) === 13, 'page-today editor did not return to 13 blocks');
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'save status did not settle after hierarchy cleanup',
    );
    expect((await page.locator('[data-testid="document-view"]').count()) === 1, 'document view is not active after hierarchy cleanup');
    await page.setViewportSize(originalViewport);
    await waitFor(
      async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width,
      'window did not return to its original width after hierarchy checks',
    );
    await shot('01h-page-hierarchy-clean.png');

    return {
      pageIds: tempIds,
      names,
      depths: { alpha: 0, beta: 1, gamma: 1 },
      nestedOnce: { betaUnder: alphaId, gammaUnder: alphaId, gammaDepthTwoUnderBeta: true },
      nestedAfterReload: true,
      trashEntryId: gammaId,
      restoredParent: nb.listPages().find((candidate) => candidate.id === gammaId)?.parentId,
      deleteOpId: deleteOp.id,
      restoreOpId: restoreOp?.id,
      blockedParentDeleteToast: blockedToast.trim(),
      layoutWidths: [1024, 1440],
      cleanup: 'temporary pages purged; original page list, order, page-today content and trash restored',
    };
  });

  let outlineId = null;
  let childId = null;
  let duneId = null;
  let breadthPageId = null;
  let breadth = null;

  await step('criterion 2: mixed paragraphs/outline on one page; Enter adds block, Tab indents, fold hides children', async () => {
    // Append two fresh top-level blocks, then indent the second one.
    await page.locator('[data-testid="add-block"]').click();
    await waitFor(async () => (await page.locator('.endpaper-editor.ProseMirror-focused').count()) === 1, 'editor did not focus after Add block');
    await page.waitForTimeout(150);
    await typeSlow('Outline test');
    const outline = await waitFor(() => nb.getPage('page-today').blocks.find((b) => b.text === 'Outline test'), 'new block "Outline test" was not saved');
    outlineId = outline.id;
    expect(outline.depth === 0, `outline depth=${outline.depth}`);
    await page.keyboard.press('Enter');
    await typeSlow('Indented child');
    await page.keyboard.press('Tab');
    const child = await waitFor(() => nb.getPage('page-today').blocks.find((b) => b.text === 'Indented child'), 'indented block was not saved');
    childId = child.id;
    expect(child.depth === 1, `child depth=${child.depth}`);
    const parentRow = raw.prepare('SELECT parent_id FROM blocks WHERE id = ?').get(child.id);
    expect(parentRow.parent_id === outline.id, `parent_id=${parentRow.parent_id}, expected ${outline.id}`);
    const domChild = page.locator(`[data-testid="block-${child.id}"]`);
    await domChild.waitFor();
    expect((await domChild.getAttribute('data-depth')) === '1', 'DOM depth attribute missing');
    const margin = await domChild.evaluate((el) => getComputedStyle(el).marginLeft);
    expect(margin === '24px', `indent margin=${margin}`);
    // Fold and unfold the parent.
    await page.locator(`[data-testid="block-${outline.id}"] .fold`).click();
    await waitFor(async () => !(await domChild.isVisible()), 'fold did not hide the indented child');
    await page.locator(`[data-testid="block-${outline.id}"] .fold`).click();
    await waitFor(async () => await domChild.isVisible(), 'unfold did not show the indented child');
    await shot('02-outline-and-fold.png');
    return { outlineId, childId, margin };
  });

  await step('criterion 2b: editor breadth creates quote, code and divider blocks and a UI link that coexist with a mention across reload', async () => {
    expect((await page.locator('[data-testid="document-view"]').count()) === 1, 'editor breadth check should start in document view');
    expect((await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'editor breadth check should start on page-today');
    const pagesBefore = JSON.stringify(nb.listPages());
    const todayBefore = JSON.stringify(nb.getPage('page-today').blocks);
    const trashBefore = JSON.stringify(nb.listTrash());
    const entitiesBefore = JSON.stringify(nb.listEntities({ limit: 100000 }));
    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));

    await page.locator('[data-testid="new-page"]').click();
    await waitFor(() => nb.listPages().length === 3, 'temporary editor breadth page was not created');
    const temp = nb.listPages().find((candidate) => candidate.title === 'Untitled page');
    expect(Boolean(temp), 'new editor breadth page should start as Untitled page');
    breadthPageId = temp.id;
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Untitled page', 'new editor breadth page did not open');
    await page.locator(`[data-testid="rename-page-${breadthPageId}"]`).click();
    const renameInput = page.locator('[data-testid="rename-page-input"]');
    await renameInput.waitFor();
    await renameInput.fill('Editor breadth');
    await renameInput.press('Enter');
    await waitFor(() => nb.listPages().find((candidate) => candidate.id === breadthPageId)?.title === 'Editor breadth', 'temporary editor breadth page was not renamed');
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Editor breadth', 'renamed editor breadth page did not open');

    await page.waitForTimeout(350);
    await page.locator('.endpaper-editor .blk-text').first().click();
    await page.waitForSelector('.endpaper-editor.ProseMirror-focused');
    await page.waitForTimeout(150);

    // A leading "> " turns the paragraph into a styled quote.
    await typeSlow('> Quoted line');
    const quote = await waitFor(
      () => nb.getPage(breadthPageId).blocks.find((block) => block.kind === 'quote' && block.text === 'Quoted line'),
      'typing "> " did not save a quote block',
    );
    expect(quote.tag === null && quote.depth === 0, `unexpected quote block: ${JSON.stringify(quote)}`);
    const quoteEl = page.locator(`[data-testid="block-${quote.id}"]`);
    await quoteEl.waitFor();
    expect(((await quoteEl.getAttribute('class')) ?? '').includes('blk-quote'), 'quote wrapper class missing');
    const quoteStyle = await quoteEl.evaluate((element) => ({
      border: getComputedStyle(element.querySelector('.blk-line')).borderLeftWidth,
      fontStyle: getComputedStyle(element.querySelector('.blk-text')).fontStyle,
    }));
    expect(parseFloat(quoteStyle.border) > 0 && quoteStyle.fontStyle === 'italic', `quote style missing: ${JSON.stringify(quoteStyle)}`);
    await shot('02b-editor-quote.png');

    // Enter splits the quote into a new paragraph; a triple-backtick prefix makes code.
    await page.keyboard.press('Enter');
    await page.waitForTimeout(100);
    await typeSlow('``` ');
    const code = await waitFor(
      () => nb.getPage(breadthPageId).blocks.find((block) => block.kind === 'code'),
      'typing the triple-backtick prefix did not save a code block',
    );
    expect(code.text === '' && code.tag === null, `unexpected empty code block: ${JSON.stringify(code)}`);
    await typeSlow('const x = 1;');
    await page.keyboard.press('Shift+Enter');
    await typeSlow('return x;');
    const codeText = 'const x = 1;\nreturn x;';
    await waitFor(
      () => nb.getPage(breadthPageId).blocks.find((block) => block.id === code.id && block.text === codeText),
      'Shift+Enter did not save a newline inside the code block',
    );
    const codeStyle = await page.locator(`[data-testid="block-${code.id}"] .blk-text`).evaluate((element) => ({
      font: getComputedStyle(element).fontFamily,
      text: element.textContent,
    }));
    expect(/mono|consolas|cascadia/i.test(codeStyle.font), `code block is not monospace: ${codeStyle.font}`);
    expect(codeStyle.text === codeText, `code block DOM text lost the newline: ${JSON.stringify(codeStyle.text)}`);
    await shot('02b-editor-code.png');

    // A line that is exactly three hyphens becomes an empty divider block.
    await page.locator('[data-testid="add-block"]').click();
    await waitFor(async () => (await page.locator('.endpaper-editor.ProseMirror-focused').count()) === 1, 'editor did not focus after Add block for the divider');
    await page.waitForTimeout(150);
    await typeSlow('---');
    const divider = await waitFor(
      () => nb.getPage(breadthPageId).blocks.find((block) => block.kind === 'divider'),
      'typing --- did not save a divider block',
    );
    expect(divider.text === '' && divider.tag === null, `unexpected divider block: ${JSON.stringify(divider)}`);
    await page.locator(`[data-testid="divider-${divider.id}"]`).waitFor();
    expect((await page.locator(`[data-testid="block-${divider.id}"] .divider-source`).textContent())?.trim() === '', 'divider should expose no editable raw text');

    // A paragraph with a real mention and a UI-inserted Markdown link.
    await page.locator('[data-testid="add-block"]').click();
    await waitFor(async () => (await page.locator('.endpaper-editor.ProseMirror-focused').count()) === 1, 'editor did not focus after Add block for the link block');
    await page.waitForTimeout(150);
    await typeSlow('See @Read');
    await page.locator('[data-testid="mention-option-page-page-reading"]').waitFor();
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="mention-page-page-reading"]');
    await typeSlow(' and ');
    const mentionText = 'See @[page:page-reading] and ';
    await waitFor(
      () => nb.getPage(breadthPageId).blocks.some((block) => block.text === mentionText),
      'the mention token was not saved before the link check',
    );

    await page.locator('[data-testid="insert-link"]').click();
    await page.waitForSelector('[data-testid="link-form"]');
    expect((await page.locator('[data-testid="link-text-input"]').inputValue()) === '', 'an empty selection should start with empty link text');
    await page.locator('[data-testid="link-text-input"]').fill('Endpaper docs');
    await page.locator('[data-testid="link-url-input"]').fill('javascript:alert(1)');
    await page.locator('[data-testid="link-submit"]').click();
    await waitFor(
      async () => ((await page.locator('[data-testid="link-error"]').textContent()) ?? '').includes('http'),
      'the link form did not reject a javascript URL',
    );
    expect((await page.locator('[data-testid="link-form"]').count()) === 1, 'an invalid URL should keep the link form open');
    expect(!nb.getPage(breadthPageId).blocks.some((block) => block.text.includes('javascript')), 'an invalid URL was persisted');
    await shot('02b-editor-link-error.png');

    await page.locator('[data-testid="link-url-input"]').fill('https://example.com/docs');
    await page.locator('[data-testid="link-submit"]').click();
    await waitFor(async () => (await page.locator('[data-testid="link-form"]').count()) === 0, 'the link form did not close after Insert');
    const expectedLinkText = 'See @[page:page-reading] and [Endpaper docs](https://example.com/docs)';
    const linkBlock = await waitFor(
      () => nb.getPage(breadthPageId).blocks.find((block) => block.text === expectedLinkText),
      'the DB block text did not store the Markdown link alongside the mention token',
    );
    const linkAnchor = page.locator(`[data-testid="block-${linkBlock.id}"] a[data-link]`);
    await linkAnchor.waitFor();
    expect((await linkAnchor.textContent())?.trim() === 'Endpaper docs', 'link anchor text mismatch');
    expect((await linkAnchor.getAttribute('href')) === 'https://example.com/docs', 'link anchor href mismatch');
    expect((await linkAnchor.getAttribute('target')) === '_blank', 'link anchor should open a new target');
    const rel = (await linkAnchor.getAttribute('rel')) ?? '';
    expect(rel.includes('noopener') && rel.includes('noreferrer'), `link anchor rel mismatch: ${rel}`);
    expect((await page.locator('[data-testid="mention-page-page-reading"]').count()) === 1, 'the mention pill disappeared after linking');

    // Typing after the link keeps its Markdown form intact.
    await typeSlow(' after.');
    const expectedSuffixText = `${expectedLinkText} after.`;
    await waitFor(
      () => nb.getPage(breadthPageId).blocks.some((block) => block.id === linkBlock.id && block.text === expectedSuffixText),
      'editing text after the link did not keep the Markdown link',
    );

    // With text selected, the link form starts from that text; Cancel changes nothing.
    await page.keyboard.press('Control+Shift+ArrowLeft');
    await page.keyboard.press('Control+Shift+ArrowLeft');
    await page.locator('[data-testid="insert-link"]').click();
    await page.waitForSelector('[data-testid="link-text-input"]');
    const prefilled = await page.locator('[data-testid="link-text-input"]').inputValue();
    expect(prefilled.length > 0, `selected text did not prefill the link text: ${prefilled}`);
    await page.locator('[data-testid="link-cancel"]').click();
    await waitFor(async () => (await page.locator('[data-testid="link-form"]').count()) === 0, 'link Cancel did not close the form');
    expect(nb.getPage(breadthPageId).blocks.some((block) => block.id === linkBlock.id && block.text === expectedSuffixText), 'link Cancel changed the saved block');

    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'editor breadth edits did not finish saving');
    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'editor breadth reload did not return to page-today');
    await page.locator(`[data-testid="page-${breadthPageId}"]`).click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Editor breadth', 'editor breadth page did not reopen after reload');
    const reloadedAnchor = page.locator(`[data-testid="block-${linkBlock.id}"] a[data-link]`);
    await reloadedAnchor.waitFor();
    expect((await reloadedAnchor.textContent())?.trim() === 'Endpaper docs', 'reloaded link label mismatch');
    expect((await reloadedAnchor.getAttribute('href')) === 'https://example.com/docs', 'reloaded link href mismatch');
    await page.locator('[data-testid="mention-page-page-reading"]').waitFor();
    expect(nb.getPage(breadthPageId).blocks.find((block) => block.id === linkBlock.id)?.text === expectedSuffixText, 'reload changed the stored Markdown link text');
    expect(nb.getPage(breadthPageId).blocks.find((block) => block.id === code.id)?.text === codeText, 'reload changed the code block newline');

    // Clicking the anchor must not navigate the app window.
    const urlBefore = page.url();
    await reloadedAnchor.click();
    await page.waitForTimeout(250);
    expect(page.url() === urlBefore, `clicking the link navigated the app window to ${page.url()}`);
    expect((await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Editor breadth', 'clicking the link left the current page');
    expect((await page.locator('[data-testid="document-view"]').count()) === 1, 'clicking the link left the document view');

    // The open link form and the new block kinds fit at 1024 and 1440 widths.
    const checkLayout = async (width, shotName) => {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === width, `window did not resize to ${width}px for editor breadth`);
      await page.waitForTimeout(150);
      const metrics = await page.evaluate(() => {
        const wrap = document.querySelector('.doc-wrap');
        const form = document.querySelector('[data-testid="link-form"]');
        const blocks = Array.from(document.querySelectorAll('.endpaper-editor .blk'));
        const rect = (element) => {
          const box = element.getBoundingClientRect();
          return { left: box.left, right: box.right };
        };
        return {
          innerWidth: window.innerWidth,
          docScroll: document.documentElement.scrollWidth,
          wrapScroll: wrap.scrollWidth,
          wrapClient: wrap.clientWidth,
          form: form ? rect(form) : null,
          blockRights: blocks.map((block) => rect(block).right),
        };
      });
      expect(metrics.docScroll <= width + 1, `editor breadth page scrolls sideways at ${width}px: ${JSON.stringify(metrics)}`);
      expect(metrics.wrapScroll <= metrics.wrapClient + 1, `editor breadth content overflows at ${width}px: ${JSON.stringify(metrics)}`);
      expect(metrics.form && metrics.form.left >= 0 && metrics.form.right <= width + 1, `link form leaves the viewport at ${width}px: ${JSON.stringify(metrics.form)}`);
      expect(metrics.blockRights.every((right) => right <= width + 1), `a block leaves the viewport at ${width}px: ${JSON.stringify(metrics.blockRights)}`);
      await shot(shotName);
    };
    await page.locator('[data-testid="insert-link"]').click();
    await page.waitForSelector('[data-testid="link-form"]');
    await checkLayout(1024, '02b-editor-breadth-1024.png');
    await checkLayout(1440, '02b-editor-breadth-1440.png');
    await page.setViewportSize(originalViewport);
    await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width, 'window did not return to its original width after editor breadth layout checks');
    await page.locator('[data-testid="link-cancel"]').click();
    await waitFor(async () => (await page.locator('[data-testid="link-form"]').count()) === 0, 'link form did not close after layout checks');
    await shot('02b-editor-breadth.png');

    breadth = { quoteId: quote.id, codeId: code.id, dividerId: divider.id, linkBlockId: linkBlock.id, codeText, pagesBefore, todayBefore, trashBefore, entitiesBefore, originalViewport };
    return {
      pageId: breadthPageId,
      quoteId: quote.id,
      codeId: code.id,
      dividerId: divider.id,
      linkBlockId: linkBlock.id,
      storedLinkText: expectedSuffixText,
      codeText,
      anchor: { text: 'Endpaper docs', href: 'https://example.com/docs', target: '_blank' },
      layoutWidths: [1024, 1440],
      reloadKept: ['quote', 'code, newline and divider', 'link anchor and mention token'],
    };
  });

  await step('criterion 2c: block selection deletes several blocks in one saved transaction; drag handles reorder a subtree across levels and persist', async () => {
    expect(Boolean(breadthPageId && breadth), 'editor breadth page from criterion 2b is missing');
    expect((await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Editor breadth', 'block selection check should start on the editor breadth page');
    const pageId = breadthPageId;
    const startingBlocks = nb.getPage(pageId).blocks;
    expect(
      JSON.stringify(startingBlocks.map((block) => block.kind)) === JSON.stringify(['quote', 'code', 'divider', 'paragraph']),
      `unexpected editor breadth page blocks: ${JSON.stringify(startingBlocks.map((block) => block.kind))}`,
    );
    for (const id of [breadth.quoteId, breadth.codeId, breadth.dividerId, breadth.linkBlockId]) {
      expect((await page.locator(`[data-testid="block-select-${id}"]`).count()) === 1, `block selection checkbox missing for ${id}`);
      expect((await page.locator(`[data-testid="drag-handle-${id}"]`).count()) === 1, `drag handle missing for ${id}`);
    }

    // Add a plain block and a query block, then select both through the gutter checkboxes.
    await page.locator('[data-testid="add-block"]').click();
    await waitFor(async () => (await page.locator('.endpaper-editor.ProseMirror-focused').count()) === 1, 'editor did not focus after Add block for Delete me');
    await page.waitForTimeout(150);
    await typeSlow('Delete me');
    const deleteMe = await waitFor(
      () => nb.getPage(pageId).blocks.find((block) => block.text === 'Delete me'),
      'temporary Delete me block was not saved',
    );
    await page.locator('[data-testid="add-query"]').click();
    const queryBlock = await waitFor(
      () => nb.getPage(pageId).blocks.find((block) => block.kind === 'query'),
      'temporary query block was not saved before the selection check',
    );
    await page.waitForSelector(`[data-testid="block-${queryBlock.id}"]`);
    expect(nb.getPage(pageId).blocks.length === 6, `expected 6 blocks before selection, got ${nb.getPage(pageId).blocks.length}`);

    const deleteSelect = page.locator(`[data-testid="block-select-${deleteMe.id}"]`);
    const querySelect = page.locator(`[data-testid="block-select-${queryBlock.id}"]`);
    await deleteSelect.check();
    await querySelect.check();
    await page.locator('[data-testid="block-selection-bar"]').waitFor();
    await waitFor(
      async () => (await page.locator('[data-testid="block-selection-count"]').textContent())?.trim() === '2 selected',
      'block selection bar did not show the selected count',
    );
    expect((await deleteSelect.isChecked()) && (await querySelect.isChecked()), 'selected gutter checkboxes should stay checked');
    await shot('02c-block-selection.png');

    const checkSelectionLayout = async (width, shotName) => {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === width, `window did not resize to ${width}px for block selection`);
      await page.waitForTimeout(150);
      const metrics = await page.evaluate(() => {
        const wrap = document.querySelector('.doc-wrap');
        const bar = document.querySelector('[data-testid="block-selection-bar"]');
        const box = bar ? bar.getBoundingClientRect() : null;
        return {
          innerWidth: window.innerWidth,
          docScroll: document.documentElement.scrollWidth,
          wrapScroll: wrap.scrollWidth,
          wrapClient: wrap.clientWidth,
          bar: box ? { left: box.left, right: box.right } : null,
        };
      });
      expect(metrics.docScroll <= width + 1, `block selection page scrolls sideways at ${width}px: ${JSON.stringify(metrics)}`);
      expect(metrics.wrapScroll <= metrics.wrapClient + 1, `block selection content overflows at ${width}px: ${JSON.stringify(metrics)}`);
      expect(metrics.bar && metrics.bar.left >= 0 && metrics.bar.right <= width + 1, `block selection bar leaves the viewport at ${width}px: ${JSON.stringify(metrics.bar)}`);
      await shot(shotName);
    };
    await checkSelectionLayout(1024, '02c-block-selection-1024.png');
    await checkSelectionLayout(1440, '02c-block-selection-1440.png');
    await page.setViewportSize(breadth.originalViewport);
    await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === breadth.originalViewport.width, 'window did not return to its original width after block selection layout checks');

    await page.locator('[data-testid="clear-block-selection"]').click();
    await waitFor(async () => (await page.locator('[data-testid="block-selection-bar"]').count()) === 0, 'Clear selection did not hide the selection bar');
    expect(!(await deleteSelect.isChecked()), 'Clear selection did not uncheck the selected block');

    await deleteSelect.check();
    await querySelect.check();
    await waitFor(
      async () => (await page.locator('[data-testid="block-selection-count"]').textContent())?.trim() === '2 selected',
      'block selection count did not return before Delete selected',
    );
    await page.locator('[data-testid="delete-selected-blocks"]').click();
    await waitFor(() => nb.getPage(pageId).blocks.length === 4, 'Delete selected did not remove both selected blocks from the database');
    const afterDelete = nb.getPage(pageId).blocks;
    expect(
      JSON.stringify(afterDelete.map(({ id, kind, depth }) => ({ id, kind, depth }))) ===
        JSON.stringify([
          { id: breadth.quoteId, kind: 'quote', depth: 0 },
          { id: breadth.codeId, kind: 'code', depth: 0 },
          { id: breadth.dividerId, kind: 'divider', depth: 0 },
          { id: breadth.linkBlockId, kind: 'paragraph', depth: 0 },
        ]),
      `Delete selected changed the other blocks: ${JSON.stringify(afterDelete.map((block) => block.id))}`,
    );
    expect(!afterDelete.some((block) => block.kind === 'query' || block.id === deleteMe.id), 'deleted blocks are still in the database');
    await waitFor(async () => (await page.locator('[data-testid="block-selection-bar"]').count()) === 0, 'selection bar stayed after deleting the selected blocks');
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'Delete selected did not finish saving');
    expect((await page.locator('.endpaper-editor .blk').count()) === 4, 'the editor did not show four blocks after Delete selected');
    expect((await page.locator('.endpaper-editor .blk-query').count()) === 0, 'the deleted query block is still in the DOM');

    // Build a parent with one indented child for the drag reorder.
    await page.locator('[data-testid="add-block"]').click();
    await waitFor(async () => (await page.locator('.endpaper-editor.ProseMirror-focused').count()) === 1, 'editor did not focus after Add block for the drag parent');
    await page.waitForTimeout(150);
    await typeSlow('Drag parent');
    const dragParent = await waitFor(
      () => nb.getPage(pageId).blocks.find((block) => block.text === 'Drag parent'),
      'drag parent block was not saved',
    );
    await page.keyboard.press('Enter');
    await page.waitForTimeout(100);
    await typeSlow('Drag child');
    await page.keyboard.press('Tab');
    const dragChild = await waitFor(
      () => nb.getPage(pageId).blocks.find((block) => block.text === 'Drag child' && block.depth === 1),
      'drag child block was not saved at depth one',
    );
    expect(raw.prepare('SELECT parent_id FROM blocks WHERE id = ?').get(dragChild.id)?.parent_id === dragParent.id, 'drag child is not parented by the drag parent');
    const quoteId = breadth.quoteId;
    const codeId = breadth.codeId;
    const dividerId = breadth.dividerId;
    const linkId = breadth.linkBlockId;
    expect(
      JSON.stringify(nb.getPage(pageId).blocks.map(({ id, depth }) => ({ id, depth }))) ===
        JSON.stringify([
          { id: quoteId, depth: 0 },
          { id: codeId, depth: 0 },
          { id: dividerId, depth: 0 },
          { id: linkId, depth: 0 },
          { id: dragParent.id, depth: 0 },
          { id: dragChild.id, depth: 1 },
        ]),
      'unexpected outline before the drag checks',
    );

    const order = () => nb.getPage(pageId).blocks.map(({ id, depth }) => ({ id, depth }));
    const domOrder = () =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll('.endpaper-editor .blk')).map((element) => element.getAttribute('data-id')),
      );
    const dragStart = async (fromId, targetId, position) => {
      await page.evaluate(
        ({ fromId, targetId, position }) => {
          const handle = document.querySelector(`[data-testid="drag-handle-${fromId}"]`);
          const target = document.querySelector(`[data-testid="block-${targetId}"]`);
          if (!handle || !target) throw new Error('drag elements are missing');
          const rect = target.getBoundingClientRect();
          const dataTransfer = new DataTransfer();
          const init = {
            bubbles: true,
            cancelable: true,
            dataTransfer,
            clientX: rect.left + rect.width / 2,
            clientY: position === 'before' ? rect.top + Math.min(4, rect.height / 4) : rect.bottom - Math.min(4, rect.height / 4),
          };
          window.__epDrag = { handle, target, dataTransfer, init };
          handle.dispatchEvent(new DragEvent('dragstart', init));
          target.dispatchEvent(new DragEvent('dragover', init));
        },
        { fromId, targetId, position },
      );
    };
    const dragIndicator = () =>
      page.evaluate(() => document.querySelector('.is-drop-before, .is-drop-after')?.className ?? null);
    const dragFinish = async () => {
      await page.evaluate(() => {
        const drag = window.__epDrag;
        drag.target.dispatchEvent(new DragEvent('drop', drag.init));
        drag.handle.dispatchEvent(new DragEvent('dragend', drag.init));
        delete window.__epDrag;
      });
      await page.waitForTimeout(120);
    };

    // Move the parent and its descendant together before the quote.
    await dragStart(dragParent.id, quoteId, 'before');
    expect(((await dragIndicator()) ?? '').includes('is-drop-before'), 'visible drop indicator missing for the before drop');
    await dragFinish();
    const afterFirstDrag = [
      { id: dragParent.id, depth: 0 },
      { id: dragChild.id, depth: 1 },
      { id: quoteId, depth: 0 },
      { id: codeId, depth: 0 },
      { id: dividerId, depth: 0 },
      { id: linkId, depth: 0 },
    ];
    await waitFor(
      () => JSON.stringify(order()) === JSON.stringify(afterFirstDrag),
      'dragging the parent before the quote did not move its subtree',
    );
    expect(
      JSON.stringify(await domOrder()) === JSON.stringify(afterFirstDrag.map((entry) => entry.id)),
      'DOM order after the subtree drag does not match the saved order',
    );
    expect(raw.prepare('SELECT parent_id FROM blocks WHERE id = ?').get(dragChild.id)?.parent_id === dragParent.id, 'the dragged subtree lost its parent link');
    await shot('02c-drag-subtree.png');

    // A drop inside the dragged block's own subtree is rejected without a visible indicator.
    const beforeInvalidDrag = order();
    await dragStart(dragParent.id, dragChild.id, 'after');
    expect((await dragIndicator()) === null, 'own-subtree drop should not show a drop indicator');
    await dragFinish();
    await page.waitForTimeout(250);
    expect(JSON.stringify(order()) === JSON.stringify(beforeInvalidDrag), 'own-subtree drop changed the block order');

    // Drag the child, now at depth one, after the top-level code block.
    await dragStart(dragChild.id, codeId, 'after');
    expect(((await dragIndicator()) ?? '').includes('is-drop-after'), 'visible drop indicator missing for the after drop');
    await dragFinish();
    const afterSecondDrag = [
      { id: dragParent.id, depth: 0 },
      { id: quoteId, depth: 0 },
      { id: codeId, depth: 0 },
      { id: dragChild.id, depth: 0 },
      { id: dividerId, depth: 0 },
      { id: linkId, depth: 0 },
    ];
    await waitFor(
      () => JSON.stringify(order()) === JSON.stringify(afterSecondDrag),
      'dragging the child after the code block did not set the target depth',
    );
    expect(raw.prepare('SELECT parent_id FROM blocks WHERE id = ?').get(dragChild.id)?.parent_id === pageId, 'the dragged child did not become a top-level block');
    expect(
      JSON.stringify(await domOrder()) === JSON.stringify(afterSecondDrag.map((entry) => entry.id)),
      'DOM order after the cross-level drag does not match the saved order',
    );
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'drag reorder did not finish saving');
    await shot('02c-drag-after.png');

    // Reload and verify the reordered outline, code newline and link persist.
    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'drag reload did not return to page-today');
    await page.locator(`[data-testid="page-${pageId}"]`).click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Editor breadth', 'editor breadth page did not reopen after the drag reload');
    await waitFor(
      async () => JSON.stringify(await domOrder()) === JSON.stringify(afterSecondDrag.map((entry) => entry.id)),
      'the reordered block order did not survive reload',
    );
    expect(JSON.stringify(order()) === JSON.stringify(afterSecondDrag), 'saved order or depths changed after reload');
    expect((await page.locator(`[data-testid="block-${linkId}"] a[data-link]`).getAttribute('href')) === 'https://example.com/docs', 'the link was lost after the drag reload');
    expect(nb.getPage(pageId).blocks.find((block) => block.id === codeId)?.text === breadth.codeText, 'the code block newline was lost after the drag reload');
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'save status did not settle after the drag reload');

    // Clean up the temporary page and put the page list, page-today, entities and trash back.
    await page.locator(`[data-testid="delete-page-${pageId}"]`).click();
    await page.locator(`[data-testid="confirm-delete-page-${pageId}"]`).click();
    await waitFor(() => !nb.listPages().some((candidate) => candidate.id === pageId), 'temporary editor breadth page was not deleted');
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'deleting the temporary editor breadth page did not return to page-today');
    expect((await page.locator(`[data-testid="page-${pageId}"]`).count()) === 0, 'deleted editor breadth page still shows in the sidebar');
    if ((await page.locator('[data-testid="trash-panel"]').count()) === 0) {
      await page.locator('[data-testid="trash-toggle"]').click();
    }
    await page.waitForSelector('[data-testid="trash-panel"]');
    await page.locator(`[data-testid="trash-entry-${pageId}"]`).waitFor();
    await page.locator(`[data-testid="trash-purge-${pageId}"]`).click();
    await waitFor(() => !nb.listTrash().some((entry) => entry.pageId === pageId), 'editor breadth trash entry was not purged during cleanup');
    await waitFor(
      async () => (await page.locator('[data-testid="trash-count"]').textContent())?.trim() === String(JSON.parse(breadth.trashBefore).length),
      'trash count was not restored after editor breadth cleanup',
    );
    if ((await page.locator('[data-testid="trash-panel"]').count()) > 0) {
      await page.locator('[data-testid="trash-toggle"]').click();
    }
    expect(JSON.stringify(nb.listPages()) === breadth.pagesBefore, 'editor breadth cleanup changed the page list');
    expect(JSON.stringify(nb.getPage('page-today').blocks) === breadth.todayBefore, 'editor breadth cleanup changed page-today content');
    expect(JSON.stringify(nb.listEntities({ limit: 100000 })) === breadth.entitiesBefore, 'editor breadth cleanup changed entities');
    await waitFor(() => JSON.stringify(nb.listTrash()) === breadth.trashBefore, 'editor breadth cleanup did not restore the trash baseline');
    await waitFor(async () => (await page.locator('.endpaper-editor .blk').count()) === 15, 'page-today editor did not return to its baseline blocks after editor breadth checks');
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'save status did not settle after editor breadth cleanup');
    await page.setViewportSize(breadth.originalViewport);
    await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === breadth.originalViewport.width, 'window did not return to its original width after editor breadth checks');
    await shot('02c-editor-breadth-clean.png');

    return {
      pageId,
      deletedIds: [deleteMe.id, queryBlock.id],
      dragParentId: dragParent.id,
      dragChildId: dragChild.id,
      dirtyOrder: afterSecondDrag,
      invalidDropRejected: true,
      reloadKeptOrderAndDepths: true,
      layoutWidths: [1024, 1440],
      cleanup: 'temporary page and trash entry purged; page list, page-today blocks, entities and trash restored',
    };
  });

  await step('criterion 3a: typing #tag at the end of a block creates an entity with typed fields', async () => {
    // Add a fresh top-level block with the Add block button, then type "Dune #book".
    await page.locator('[data-testid="add-block"]').click();
    await waitFor(async () => (await page.locator('.endpaper-editor.ProseMirror-focused').count()) === 1, 'editor did not focus after Add block');
    await page.waitForTimeout(150);
    await typeSlow('Dune #book');
    await page.keyboard.press('Space');
    const dune = await waitFor(() => nb.listEntities({ query: 'Dune' }).find((entity) => entity.tag === 'book' && entity.name === 'Dune'), 'Dune was not saved as a #book entity');
    duneId = dune.id;
    expect(dune.fields.author === '' && dune.fields.status === 'Up next' && dune.fields.rating === 0, `unexpected default fields ${JSON.stringify(dune.fields)}`);
    const blockRow = raw.prepare('SELECT text, tag FROM blocks WHERE id = ?').get(dune.id);
    expect(blockRow.text === 'Dune' && blockRow.tag === 'book', `block row=${JSON.stringify(blockRow)}`);
    await page.waitForSelector(`[data-testid="tag-${dune.id}"]`);
    expect((await page.locator(`[data-testid="tag-${dune.id}"]`).textContent())?.trim() === '#book', 'tag pill text mismatch');
    await page.waitForSelector(`[data-testid="chip-${dune.id}-status"]`);
    expect((await page.locator(`[data-testid="chip-${dune.id}-status"]`).textContent())?.trim() === 'Up next', 'status chip missing');
    expect((await page.locator(`[data-testid="chip-${dune.id}-author"]`).textContent())?.trim() === '—', 'author chip missing');
    await waitFor(async () => (await page.locator('[data-testid="side-tag-book"] .side-count').textContent())?.trim() === '5', 'sidebar #book count did not become 5');
    await shot('03-tag-entity.png');
    return { duneId, fields: dune.fields };
  });

  await step('criterion 3b: editing a field in the sentence/chip dialog and in the table stays in sync both ways', async () => {
    // Sentence side: open the field dialog from the chip and set Status = Reading.
    await page.locator('[data-testid="chip-book-hobbit-status"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    await page.locator('[data-testid="field-dialog"] select[data-field="status"]').selectOption('Reading');
    await page.locator('[data-testid="field-save"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });
    await waitFor(() => readEntity('book-hobbit')?.fields.status === 'Reading', 'DB status did not become Reading');
    await waitFor(async () => (await page.locator('[data-testid="chip-book-hobbit-status"]').textContent())?.trim() === 'Reading', 'document chip did not update to Reading');

    // Table side sees the same value.
    await page.locator('[data-testid="view-table"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    const statusSelect = page.locator('[data-testid="table-book-hobbit-status"]');
    await waitFor(async () => (await statusSelect.inputValue()) === 'Reading', 'table did not reflect document change');

    // Change it in the table; the document must reflect it.
    await statusSelect.selectOption('Finished');
    await waitFor(() => readEntity('book-hobbit')?.fields.status === 'Finished', 'DB status did not become Finished');
    await waitFor(async () => (await statusSelect.inputValue()) === 'Finished', 'table select did not settle on Finished');
    await page.locator('[data-testid="view-doc"]').click();
    await waitFor(async () => (await page.locator('[data-testid="chip-book-hobbit-status"]').textContent())?.trim() === 'Finished', 'document chip did not reflect table change');
    return { statusAfterTableEdit: readEntity('book-hobbit')?.fields.status };
  });

  await step('criterion 4: every tag opens table and board views; sort and filter work', async () => {
    // Tag pill in the document opens the table for that tag, not just #book.
    await page.locator('[data-testid="view-doc"]').click();
    await page.waitForSelector('[data-testid="document-view"]');
    await page.locator('[data-testid="tag-task-vet"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#task', 'tag pill should open the #task table');
    await waitFor(async () => (await page.locator('#bookTable tbody tr').count()) === 3, '#task table should have 3 rows');
    const taskHeaders = await page.locator('#bookTable thead th').evaluateAll((ths) => ths.map((th) => th.textContent.trim()));
    expect(taskHeaders.some((text) => text.includes('Due')), `#task table headers=${taskHeaders.join(',')}`);
    await page.locator('[data-testid="view-board"]').click();
    await page.waitForSelector('[data-testid="board-view"]');
    await waitFor(async () => (await page.locator('[data-testid="board-count-To do"]').textContent())?.trim() === '2', 'task board To do count should be 2');
    expect((await page.locator('[data-testid="board-count-Doing"]').textContent())?.trim() === '0', 'task board Doing count should be 0');
    expect((await page.locator('[data-testid="board-count-Done"]').textContent())?.trim() === '1', 'task board Done count should be 1');
    const taskBoardFilter = page.locator('[data-testid="board-filter"]');
    await taskBoardFilter.fill('vet');
    await waitFor(async () => (await page.locator('.board-card').count()) === 1, 'task board filter "vet" should show 1 card');
    await taskBoardFilter.fill('');
    await waitFor(async () => (await page.locator('.board-card').count()) === 3, 'clearing task board filter should show 3 cards');

    // Sidebar tag opens the #book table for the rest of this check.
    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#book', 'sidebar #book should open the #book table');
    const filter = page.locator('[data-testid="table-filter"]');
    await filter.fill('ursula');
    await waitFor(async () => (await page.locator('#bookTable tbody tr').count()) === 2, 'filter "ursula" did not narrow to 2 rows');
    const filteredIds = await page.locator('#bookTable tbody tr').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-entity-id')));
    expect(filteredIds.includes('book-left-hand') && filteredIds.includes('book-earthsea'), `filtered rows=${filteredIds.join(',')}`);
    await filter.fill('');
    await waitFor(async () => (await page.locator('#bookTable tbody tr').count()) === 5, 'clearing filter did not restore 5 rows');

    await page.locator('[data-testid="sort-status"]').click();
    await waitFor(async () => (await page.locator('th:has([data-testid="sort-status"])').getAttribute('aria-sort')) === 'ascending', 'status sort ascending missing aria-sort');
    let firstStatus = await page.locator('#bookTable tbody tr').first().locator('select[data-field="status"]').inputValue();
    expect(firstStatus === 'Finished', `ascending first status=${firstStatus}`);
    await page.locator('[data-testid="sort-status"]').click();
    await waitFor(async () => (await page.locator('th:has([data-testid="sort-status"])').getAttribute('aria-sort')) === 'descending', 'status sort descending missing aria-sort');
    firstStatus = await page.locator('#bookTable tbody tr').first().locator('select[data-field="status"]').inputValue();
    expect(firstStatus === 'Up next', `descending first status=${firstStatus}`);
    await shot('04-table.png');

    await page.locator('[data-testid="view-board"]').click();
    await page.waitForSelector('[data-testid="board-view"]');
    await waitFor(async () => (await page.locator('[data-testid="board-count-Up next"]').textContent())?.trim() === '2', 'board Up next count should be 2');
    const finishedCount = Number((await page.locator('[data-testid="board-count-Finished"]').textContent())?.trim());
    expect(finishedCount === 3, `board Finished count=${finishedCount}`);
    const readingCount = Number((await page.locator('[data-testid="board-count-Reading"]').textContent())?.trim());
    expect(readingCount === 0, `board Reading count=${readingCount}`);
    const boardFilter = page.locator('[data-testid="board-filter"]');
    await boardFilter.fill('hobbit');
    await waitFor(async () => (await page.locator('.board-card').count()) === 1, 'board filter "hobbit" should show 1 card');
    await boardFilter.fill('');
    await waitFor(async () => (await page.locator('.board-card').count()) === 5, 'clearing board filter should show 5 cards');
    await shot('05-board.png');
    return {
      filteredIds,
      ascendingFirst: 'Finished',
      descendingFirst: 'Up next',
      bookBoard: { upNext: 2, reading: 0, finished: 3 },
      taskBoard: { toDo: 2, doing: 0, done: 1 },
    };
  });

  await step('page management: create, type, rename, delete and undo delete restore content', async () => {
    await page.locator('[data-testid="view-doc"]').click();
    await page.waitForSelector('[data-testid="document-view"]');
    await page.locator('[data-testid="new-page"]').click();
    await waitFor(() => nb.listPages().length === 3, 'new page was not created');
    const scratch = nb.listPages().find((p) => p.title === 'Untitled page');
    expect(Boolean(scratch), 'new page should start as "Untitled page"');
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Untitled page', 'new page did not open');

    await page.waitForTimeout(350);
    await page.locator('.endpaper-editor .blk-text').first().click();
    await page.waitForSelector('.endpaper-editor.ProseMirror-focused');
    await page.waitForTimeout(150);
    await typeSlow('Page manage test');
    await waitFor(() => nb.getPage(scratch.id).blocks.some((b) => b.text === 'Page manage test'), 'text on the new page was not saved');

    await page.locator(`[data-testid="rename-page-${scratch.id}"]`).click();
    const renameInput = page.locator('[data-testid="rename-page-input"]');
    await renameInput.waitFor();
    await renameInput.fill('Scratch pad');
    await renameInput.press('Enter');
    await waitFor(() => nb.listPages().find((p) => p.id === scratch.id)?.title === 'Scratch pad', 'page rename was not saved');
    await waitFor(async () => (await page.locator(`[data-testid="page-${scratch.id}"]`).textContent())?.includes('Scratch pad'), 'sidebar did not show the new page title');
    expect((await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Scratch pad', 'document title did not update after rename');
    const renameRow = raw.prepare("SELECT id FROM op_log WHERE action = 'rename_page' AND target_id = ? ORDER BY id DESC LIMIT 1").get(scratch.id);
    expect(Boolean(renameRow), 'rename_page op missing');
    const renameRecord = nb.getOp(renameRow.id);
    expect(renameRecord.summary === 'You renamed page "Untitled page" to "Scratch pad"', `rename summary=${renameRecord.summary}`);

    await page.locator(`[data-testid="delete-page-${scratch.id}"]`).click();
    await page.locator(`[data-testid="confirm-delete-page-${scratch.id}"]`).click();
    await waitFor(() => !nb.listPages().some((p) => p.id === scratch.id), 'page was not deleted');
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'deleting the active page did not fall back to the first page');
    expect((await page.locator(`[data-testid="page-${scratch.id}"]`).count()) === 0, 'deleted page still shows in the sidebar');
    const deleteOp = raw.prepare("SELECT id FROM op_log WHERE action = 'delete_page' AND target_id = ? ORDER BY id DESC LIMIT 1").get(scratch.id);
    expect(Boolean(deleteOp), 'delete_page op missing');
    const deleteRecord = nb.getOp(deleteOp.id);
    expect(deleteRecord.summary === 'You deleted page "Scratch pad" with 1 blocks', `delete summary=${deleteRecord.summary}`);

    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]');
    await page.locator(`[data-testid="undo-op-${deleteOp.id}"]`).click();
    await waitFor(() => nb.listPages().some((p) => p.id === scratch.id && p.title === 'Scratch pad'), 'undo delete did not restore the page');
    await waitFor(async () => (await page.locator(`[data-testid="op-row-${deleteOp.id}"]`).getAttribute('data-status')) === 'reverted', 'delete page op was not marked reverted');
    await page.locator('[data-testid="history-close"]').click();
    await waitFor(async () => await page.locator(`[data-testid="page-${scratch.id}"]`).count() === 1, 'restored page missing from sidebar');
    await page.locator(`[data-testid="page-${scratch.id}"]`).click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Scratch pad', 'restored page did not open');
    await waitFor(async () => (await page.locator('.endpaper-editor').textContent())?.includes('Page manage test'), 'restored page block content missing');
    await shot('05b-page-restored.png');

    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'could not return to the seeded page');
    return { pageId: scratch.id, deleteOpId: deleteOp.id, restoredTitle: nb.listPages().find((p) => p.id === scratch.id)?.title };
  });

  await step('custom tag: type #idea, add typed fields in Tag settings, edit in table and see the chip in the document', async () => {
    await page.locator('[data-testid="view-doc"]').click();
    await page.waitForSelector('[data-testid="document-view"]');
    await page.locator('[data-testid="new-page"]').click();
    await waitFor(() => nb.listPages().some((p) => p.title === 'Untitled page'), 'new page for custom tag was not created');
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Untitled page', 'new page for custom tag did not open');
    await page.waitForTimeout(350);
    await page.locator('.endpaper-editor .blk-text').first().click();
    await waitFor(async () => (await page.locator('.endpaper-editor.ProseMirror-focused').count()) === 1, 'custom tag page editor did not take focus');
    await page.waitForTimeout(150);
    await typeSlow('Idea one #idea');
    await page.keyboard.press('Space');
    const idea = await waitFor(
      () => nb.listEntities({ query: 'Idea one' }).find((entity) => entity.tag === 'idea'),
      'custom tag entity was not saved',
    );
    expect(nb.getTag('idea')?.fields.length === 0, 'new custom tag should start with no fields');
    await page.waitForSelector(`[data-testid="tag-${idea.id}"]`);
    await page.locator(`[data-testid="tag-${idea.id}"]`).click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#idea', 'tag pill should open the #idea table');
    await waitFor(async () => (await page.locator('#bookTable tbody tr').count()) === 1, '#idea table should show 1 row');

    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    await page.locator('[data-testid="tag-field-add"]').click();
    await page.locator('[data-testid="field-label-0"]').fill('Status');
    await page.locator('[data-testid="field-type-0"]').selectOption('choice');
    await page.locator('[data-testid="field-options-0"]').fill('Open, Done');
    await page.locator('[data-testid="tag-field-add"]').click();
    await page.locator('[data-testid="field-label-1"]').fill('Effort');
    await page.locator('[data-testid="field-type-1"]').selectOption('number');
    await shot('05c-tag-settings.png');
    await page.locator('[data-testid="tag-settings-save"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]', { state: 'hidden' });
    const updatedTag = await waitFor(() => (nb.getTag('idea')?.fields.length === 2 ? nb.getTag('idea') : null), 'tag schema was not saved');
    expect(updatedTag.fields[0]?.key === 'status' && updatedTag.fields[0]?.type === 'choice', `field 0=${JSON.stringify(updatedTag.fields[0])}`);
    expect(updatedTag.fields[1]?.key === 'effort' && updatedTag.fields[1]?.type === 'number', `field 1=${JSON.stringify(updatedTag.fields[1])}`);
    const entityAfterSchema = readEntity(idea.id);
    expect(JSON.stringify(entityAfterSchema?.fields) === JSON.stringify({ status: 'Open', effort: 0 }), `entity fields=${JSON.stringify(entityAfterSchema?.fields)}`);
    const schemaOp = raw.prepare("SELECT id FROM op_log WHERE action = 'update_tag_schema' AND target_id = 'idea' ORDER BY id DESC LIMIT 1").get();
    expect(Boolean(schemaOp), 'update_tag_schema op missing');
    expect(nb.getOp(schemaOp.id)?.summary === 'You updated the fields of #idea (0 to 2 fields)', `schema summary=${nb.getOp(schemaOp.id)?.summary}`);

    await waitFor(async () => (await page.locator(`[data-testid="table-${idea.id}-status"]`).count()) === 1, 'Status column missing for custom tag');
    expect((await page.locator(`[data-testid="table-${idea.id}-status"]`).inputValue()) === 'Open', 'custom tag status default should be Open');
    await page.locator(`[data-testid="table-${idea.id}-status"]`).selectOption('Done');
    await waitFor(() => readEntity(idea.id)?.fields.status === 'Done', 'custom tag field edit did not save');
    await page.locator('[data-testid="view-doc"]').click();
    await waitFor(async () => (await page.locator(`[data-testid="chip-${idea.id}-status"]`).textContent())?.trim() === 'Done', 'document chip missing for custom tag field');
    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'could not return to today after custom tag check');
    return { ideaId: idea.id, fields: updatedTag.fields.map((field) => field.key), schemaOpId: schemaOp.id };
  });

  await step('tag management: rename a tag, edit its icon and color, reload, delete it and undo the delete', async () => {
    const ideaEntity = nb.listEntities({ query: 'Idea one' }).find((entity) => entity.tag === 'idea');
    expect(Boolean(ideaEntity), '#idea entity from the custom tag step is missing');
    const ideaId = ideaEntity.id;
    const ideaPageId = ideaEntity.pageId;
    expect(Boolean(ideaPageId), '#idea entity has no page');
    const fieldsBefore = nb.getTag('idea').fields.map((field) => field.key);
    expect(JSON.stringify(fieldsBefore) === JSON.stringify(['status', 'effort']), `#idea fields=${fieldsBefore.join(',')}`);
    const entityBefore = readEntity(ideaId);
    expect(
      entityBefore?.tag === 'idea' && entityBefore.fields.status === 'Done' && entityBefore.fields.effort === 0,
      `#idea entity before rename=${JSON.stringify(entityBefore)}`,
    );

    await page.locator('[data-testid="side-tag-idea"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#idea', 'sidebar #idea did not open its table');
    const readViews = async () => nb.listSavedViews();
    await page.locator('[data-testid="save-view-open"]').click();
    await page.locator('[data-testid="view-name-input"]').fill('Ideas default');
    await page.locator('[data-testid="view-save-submit"]').click();
    await waitFor(
      async () => (await readViews()).some((view) => view.tag === 'idea' && view.name === 'Ideas default'),
      'saved view for #idea was not stored',
    );
    const ideaView = (await readViews()).find((view) => view.tag === 'idea' && view.name === 'Ideas default');
    expect(Boolean(ideaView?.id), 'saved view for #idea has no id');

    const headerIcon = page.locator('[data-testid="tag-header-icon"]');
    await waitFor(
      async () =>
        (await headerIcon.getAttribute('data-icon')) === 'tag' &&
        (await headerIcon.getAttribute('data-color')) === 'gray',
      'new custom tag should start with the tag icon and gray color',
    );
    const beforeLook = await headerIcon.evaluate((element) => ({
      bg: getComputedStyle(element).backgroundColor,
      text: (element.textContent ?? '').trim(),
    }));
    const sidebarBefore = await page
      .locator('[data-testid="side-tag-idea"] .mini-tag')
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    const tagOrderBefore = await page
      .locator('.tag-list .side-tag')
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('data-testid')));
    expect(
      JSON.stringify(tagOrderBefore) === JSON.stringify(nb.listTags().map((tag) => `side-tag-${tag.name}`)),
      `sidebar tag order does not match listTags: ${tagOrderBefore.join(',')}`,
    );

    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    const dialog = page.locator('[data-testid="tag-settings-dialog"]');
    const nameInput = page.locator('[data-testid="tag-name-input"]');
    const renameButton = page.locator('[data-testid="tag-rename-button"]');
    expect((await nameInput.inputValue()) === 'idea', 'tag name input should start with the current name');
    expect((await page.locator('[data-testid="tag-icon-select"]').inputValue()) === 'tag', 'tag icon select should start on tag');
    expect((await page.locator('[data-testid="tag-color-select"]').inputValue()) === 'gray', 'tag color select should start on gray');

    await nameInput.fill('   ');
    await renameButton.click();
    await waitFor(
      async () => ((await page.locator('[data-testid="tag-settings-error"]').textContent()) ?? '').includes('Tag name is required'),
      'empty rename did not show the core error in the dialog',
    );
    expect(nb.getTag('idea') !== null, 'empty rename changed the tag name');
    await nameInput.fill('#Book');
    await renameButton.click();
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="tag-settings-error"]').textContent()) ?? '').includes(
          'A tag named #book already exists',
        ),
      'duplicate rename did not show the core error in the dialog',
    );
    expect(nb.getTag('idea') !== null && nb.getTag('book')?.fields.length === 3, 'duplicate rename wrote a tag change');

    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    await page.setViewportSize({ width: 1024, height: 900 });
    await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === 1024, 'window did not resize to 1024px for tag settings');
    const dialogFit = await dialog.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return {
        open: element.open,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        documentScrollWidth: document.documentElement.scrollWidth,
      };
    });
    expect(dialogFit.open, 'tag settings dialog should be open for the layout check');
    expect(dialogFit.left >= 0 && dialogFit.right <= dialogFit.innerWidth + 1, `tag settings dialog leaves the 1024px viewport: ${JSON.stringify(dialogFit)}`);
    expect(dialogFit.top >= 0 && dialogFit.bottom <= dialogFit.innerHeight + 1, `tag settings dialog leaves the 900px height: ${JSON.stringify(dialogFit)}`);
    expect(dialogFit.scrollWidth <= dialogFit.clientWidth + 1, `tag settings dialog scrolls sideways at 1024px: ${JSON.stringify(dialogFit)}`);
    expect(dialogFit.documentScrollWidth <= dialogFit.innerWidth + 1, `tag management page scrolls sideways at 1024px: ${JSON.stringify(dialogFit)}`);
    await page.setViewportSize(originalViewport);
    await waitFor(
      async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width,
      'window did not return to its original width after the tag settings layout check',
    );

    await nameInput.fill('#Spark');
    await renameButton.click();
    await waitFor(() => nb.getTag('spark') !== null && nb.getTag('idea') === null, 'tag rename did not persist');
    const renamedTag = nb.getTag('spark');
    expect(
      JSON.stringify(renamedTag.fields.map((field) => field.key)) === JSON.stringify(fieldsBefore),
      `tag fields changed on rename: ${JSON.stringify(renamedTag.fields)}`,
    );
    expect(renamedTag.icon === 'tag' && renamedTag.color === 'gray', 'rename changed tag appearance');
    await waitFor(async () => ((await dialog.locator('h2').textContent()) ?? '').includes('#spark'), 'tag settings title did not follow the rename');
    await waitFor(async () => (await nameInput.inputValue()) === 'spark', 'tag name input did not show the normalized name');
    await waitFor(
      async () =>
        (await page.locator('[data-testid="side-tag-spark"]').count()) === 1 &&
        (await page.locator('[data-testid="side-tag-idea"]').count()) === 0,
      'sidebar did not follow the rename',
    );
    await waitFor(async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#spark', 'table heading did not follow the rename');

    const entityAfterRename = readEntity(ideaId);
    expect(
      entityAfterRename?.tag === 'spark' && entityAfterRename.name === 'Idea one',
      `renamed entity row=${JSON.stringify(entityAfterRename)}`,
    );
    expect(
      JSON.stringify(entityAfterRename.fields) === JSON.stringify(entityBefore.fields),
      `rename lost entity fields: ${JSON.stringify(entityAfterRename.fields)}`,
    );
    expect(raw.prepare('SELECT tag, text FROM blocks WHERE id = ?').get(ideaId)?.tag === 'spark', 'blocks.tag was not renamed');
    for (const table of ['tags', 'blocks', 'entities', 'saved_views']) {
      const column = table === 'tags' ? 'name' : 'tag';
      const count = raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = 'idea'`).get();
      expect(Number(count.n) === 0, `${table} still contains the old tag name`);
    }
    await waitFor(
      async () =>
        (await page.locator('#bookTable tbody tr').count()) === 1 &&
        (await page.locator(`[data-testid="table-${ideaId}-status"]`).count()) === 1,
      'table contents did not survive the rename',
    );
    expect((await page.locator(`[data-testid="table-${ideaId}-status"]`).inputValue()) === 'Done', 'renamed tag table lost the status value');
    expect((await readViews()).find((view) => view.id === ideaView.id)?.tag === 'spark', 'saved view still points at the old tag name');
    await waitFor(async () => (await page.locator(`[data-testid="saved-view-${ideaView.id}"]`).count()) === 1, 'saved view for the renamed tag disappeared');
    const tagOrderAfterRename = await page
      .locator('.tag-list .side-tag')
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('data-testid')));
    expect(
      JSON.stringify(tagOrderAfterRename) === JSON.stringify(nb.listTags().map((tag) => `side-tag-${tag.name}`)),
      `sidebar tag order after rename: ${tagOrderAfterRename.join(',')}`,
    );
    expect((await page.locator('[data-testid="side-tag-spark"] .side-count').textContent())?.trim() === '1', 'renamed tag sidebar count should be 1');

    await page.locator('[data-testid="tag-icon-select"]').selectOption('star');
    await waitFor(() => nb.getTag('spark')?.icon === 'star', 'tag icon change did not persist');
    await page.locator('[data-testid="tag-color-select"]').selectOption('red');
    await waitFor(() => nb.getTag('spark')?.color === 'red', 'tag color change did not persist');
    const metaTag = nb.getTag('spark');
    expect(
      metaTag.icon === 'star' && metaTag.color === 'red' &&
        JSON.stringify(metaTag.fields.map((field) => field.key)) === JSON.stringify(fieldsBefore),
      `tag appearance change touched fields: ${JSON.stringify(metaTag)}`,
    );
    expect(JSON.stringify(readEntity(ideaId)?.fields) === JSON.stringify(entityBefore.fields), 'tag appearance change touched entity fields');
    await waitFor(
      async () =>
        (await headerIcon.getAttribute('data-icon')) === 'star' &&
        (await headerIcon.getAttribute('data-color')) === 'red',
      'tag header did not reflect the new icon and color',
    );
    const afterLook = await headerIcon.evaluate((element) => ({
      bg: getComputedStyle(element).backgroundColor,
      text: (element.textContent ?? '').trim(),
    }));
    expect(afterLook.text.length > 0 && afterLook.text !== beforeLook.text, `tag header glyph did not change: ${beforeLook.text} -> ${afterLook.text}`);
    expect(afterLook.bg !== beforeLook.bg, `tag header background did not change: ${beforeLook.bg}`);
    const sidebarAfter = await page
      .locator('[data-testid="side-tag-spark"] .mini-tag')
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(sidebarAfter !== sidebarBefore, `sidebar tag background did not change: ${sidebarBefore}`);
    const metaOps = raw.prepare("SELECT id FROM op_log WHERE action = 'update_tag_meta' AND target_id = 'spark' ORDER BY id").all();
    expect(metaOps.length === 2, `expected 2 update_tag_meta ops, got ${metaOps.length}`);
    expect(nb.getOp(metaOps[0].id)?.summary === 'You changed #spark icon from tag to star', `icon summary=${nb.getOp(metaOps[0].id)?.summary}`);
    expect(nb.getOp(metaOps[1].id)?.summary === 'You changed #spark color from gray to red', `color summary=${nb.getOp(metaOps[1].id)?.summary}`);
    await shot('05d-tag-renamed-appearance.png');

    await page.locator('[data-testid="tag-settings-close"]').click();
    await waitFor(async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0, 'tag settings did not close');
    await page.locator('[data-testid="view-doc"]').click();
    await page.waitForSelector('[data-testid="document-view"]');
    await page.locator(`[data-testid="page-${ideaPageId}"]`).click();
    await waitFor(async () => (await page.locator(`[data-testid="tag-${ideaId}"]`).textContent())?.trim() === '#spark', 'document tag pill did not follow the rename');
    expect((await page.locator(`[data-testid="chip-${ideaId}-status"]`).textContent())?.trim() === 'Done', 'document chip lost its field after the rename');
    expect((await page.locator(`[data-testid="tag-${ideaId}"]`).getAttribute('data-color')) === 'red', 'document tag pill did not take the palette color');
    await page.locator('[data-testid="view-board"]').click();
    await page.waitForSelector('[data-testid="board-view"]');
    await waitFor(async () => (await page.locator('[data-testid="board-view"] h1').textContent())?.trim() === '#spark', 'board header did not follow the rename');
    expect((await page.locator('[data-testid="board-view"] [data-testid="tag-header-icon"]').getAttribute('data-icon')) === 'star', 'board header icon mismatch');
    expect((await page.locator('[data-testid="board-view"] [data-testid="tag-header-icon"]').getAttribute('data-color')) === 'red', 'board header color mismatch');
    await shot('05e-tag-board-appearance.png');

    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'reload after the tag rename did not return to page-today');
    await page.locator('[data-testid="side-tag-spark"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#spark', 'renamed tag table did not survive reload');
    const reloadedIcon = page.locator('[data-testid="table-view"] [data-testid="tag-header-icon"]');
    expect((await reloadedIcon.getAttribute('data-icon')) === 'star', 'tag icon did not persist across reload');
    expect((await reloadedIcon.getAttribute('data-color')) === 'red', 'tag color did not persist across reload');
    expect((await reloadedIcon.textContent())?.trim() === '★', `reloaded tag icon glyph=${(await reloadedIcon.textContent())?.trim()}`);
    expect(nb.getTag('spark')?.icon === 'star' && nb.getTag('spark')?.color === 'red', 'reloaded tag appearance missing in the DB');

    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    await page.locator('[data-testid="tag-delete-button"]').click();
    await page.locator('[data-testid="tag-delete-confirm"]').waitFor();
    const confirmText = (await page.locator('[data-testid="tag-delete-confirm-panel"]').textContent()) ?? '';
    expect(
      confirmText.includes('blocks stay') && confirmText.includes('entity fields are removed') && confirmText.includes('History'),
      `delete confirmation text=${confirmText}`,
    );
    expect(nb.getTag('spark') !== null, 'delete confirmation changed the tag before the confirm click');
    await page.locator('[data-testid="tag-delete-confirm"]').click();
    await waitFor(() => nb.getTag('spark') === null, 'tag delete did not persist');
    await waitFor(async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0, 'tag settings dialog stayed open after delete');
    await waitFor(async () => (await page.locator('[data-testid="side-tag-spark"]').count()) === 0, 'sidebar still shows the deleted tag');
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#book', 'deleting the active tag did not move to the first remaining tag');
    const blockAfterDelete = raw.prepare('SELECT text, tag FROM blocks WHERE id = ?').get(ideaId);
    expect(blockAfterDelete?.text === 'Idea one' && blockAfterDelete.tag === null, `block after delete=${JSON.stringify(blockAfterDelete)}`);
    expect(nb.getEntity(ideaId) === null, 'deleted tag entity row still exists');
    expect(Number(raw.prepare('SELECT COUNT(*) AS n FROM entities WHERE id = ?').get(ideaId).n) === 0, 'deleted tag entity row count is not zero');
    expect(nb.listTags().map((tag) => tag.name).join(',') === 'book,project,task', 'deleted tag still in listTags');
    expect((await readViews()).every((view) => view.tag !== 'spark' && view.tag !== 'idea'), 'saved views for the deleted tag still exist');
    const tagOrderAfterDelete = await page
      .locator('.tag-list .side-tag')
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('data-testid')));
    expect(
      JSON.stringify(tagOrderAfterDelete) === JSON.stringify(nb.listTags().map((tag) => `side-tag-${tag.name}`)),
      `sidebar tag order after delete: ${tagOrderAfterDelete.join(',')}`,
    );
    const deleteRow = raw
      .prepare("SELECT id FROM op_log WHERE action = 'delete_tag' AND target_id = 'spark' ORDER BY id DESC LIMIT 1")
      .get();
    expect(Boolean(deleteRow), 'delete_tag op missing');
    const deleteRecord = nb.getOp(deleteRow.id);
    expect(deleteRecord.summary === 'You deleted tag #spark with 1 block and 1 entity', `delete summary=${deleteRecord.summary}`);

    await page.locator(`[data-testid="page-${ideaPageId}"]`).click();
    await waitFor(async () => (await page.locator(`[data-testid="block-${ideaId}"]`).count()) === 1, 'tagged block disappeared after tag delete');
    expect((await page.locator(`[data-testid="block-${ideaId}"] .blk-text`).textContent())?.trim() === 'Idea one', 'block text changed after tag delete');
    expect((await page.locator(`[data-testid="tag-${ideaId}"]`).count()) === 0, 'document still shows the deleted tag');
    expect((await page.locator(`[data-testid="chip-${ideaId}-status"]`).count()) === 0, 'document still shows deleted tag fields');
    await shot('05f-tag-deleted.png');

    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]');
    await page.locator(`[data-testid="undo-op-${deleteRow.id}"]`).click();
    await waitFor(() => nb.getTag('spark') !== null, 'History undo did not restore the deleted tag');
    await waitFor(async () => (await page.locator(`[data-testid="op-row-${deleteRow.id}"]`).getAttribute('data-status')) === 'reverted', 'delete_tag op was not marked reverted');
    const restoredTag = nb.getTag('spark');
    expect(
      JSON.stringify(restoredTag.fields.map((field) => field.key)) === JSON.stringify(fieldsBefore) &&
        restoredTag.icon === 'star' && restoredTag.color === 'red',
      `undo did not restore tag fields and appearance: ${JSON.stringify(restoredTag)}`,
    );
    const restoredEntity = readEntity(ideaId);
    expect(
      restoredEntity?.tag === 'spark' && restoredEntity.name === 'Idea one' &&
        JSON.stringify(restoredEntity.fields) === JSON.stringify(entityBefore.fields),
      `undo did not restore the entity row and fields: ${JSON.stringify(restoredEntity)}`,
    );
    expect(raw.prepare('SELECT tag FROM blocks WHERE id = ?').get(ideaId)?.tag === 'spark', 'undo did not restore blocks.tag');
    const undoRow = raw.prepare('SELECT id FROM op_log WHERE revert_of = ? ORDER BY id DESC LIMIT 1').get(deleteRow.id);
    expect(Boolean(undoRow), 'undo op for delete_tag missing');
    expect(nb.getOp(undoRow.id)?.summary.startsWith(`Undo of #${deleteRow.id}:`), 'undo summary for delete_tag missing');
    await page.locator('[data-testid="history-close"]').click();

    await waitFor(async () => (await page.locator('[data-testid="side-tag-spark"]').count()) === 1, 'restored tag is missing from the sidebar');
    await page.locator('[data-testid="side-tag-spark"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#spark', 'restored tag table did not open');
    await waitFor(async () => (await page.locator(`[data-testid="table-${ideaId}-status"]`).count()) === 1, 'restored table row is missing');
    expect((await page.locator(`[data-testid="table-${ideaId}-status"]`).inputValue()) === 'Done', 'restored table field value mismatch');
    expect((await page.locator('[data-testid="tag-header-icon"]').getAttribute('data-icon')) === 'star', 'restored tag header icon mismatch');
    expect(
      (await readViews()).some((view) => view.id === ideaView.id && view.tag === 'spark' && view.name === 'Ideas default'),
      'undo of delete_tag did not restore the saved view for the tag',
    );
    await waitFor(
      async () => (await page.locator(`[data-testid="saved-view-${ideaView.id}"]`).count()) === 1,
      'undo of delete_tag did not restore the saved view button',
    );
    await shot('05g-tag-restored.png');
    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'tag management check did not return to page-today');
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'save status did not settle after tag management checks');
    return {
      ideaId,
      renamedTag: 'spark',
      fields: fieldsBefore,
      appearance: { icon: 'star', color: 'red' },
      deleteOpId: deleteRow.id,
      undoOpId: undoRow.id,
      savedViewId: ideaView.id,
      layoutWidths: [1024, 1440],
      editOps: metaOps.length,
    };
  });

  await step('criterion 4b: field dialog retags a task, keeps compatible values and History undo restores the old tag and fields', async () => {
    const taskBefore = readEntity('task-library');
    const sparkSchema = nb.getTag('spark');
    expect(
      taskBefore?.tag === 'task' && taskBefore.fields.status === 'Done' && taskBefore.fields.due === 'Thu, Oct 22',
      `task-library before retag=${JSON.stringify(taskBefore)}`,
    );
    expect(
      sparkSchema !== null &&
        JSON.stringify(sparkSchema.fields.map((field) => field.key)) === JSON.stringify(['status', 'effort']),
      `spark schema before retag=${JSON.stringify(sparkSchema)}`,
    );

    await page.locator('[data-testid="edit-task-library"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    const tagSelect = page.locator('[data-testid="field-tag-select"]');
    expect((await tagSelect.inputValue()) === 'task', 'field dialog tag select should start on task');
    const tagOptions = await tagSelect.locator('option').evaluateAll((options) => options.map((option) => option.value));
    expect(
      JSON.stringify(tagOptions) === JSON.stringify([...nb.listTags().map((tag) => tag.name), '']),
      `field tag options=${JSON.stringify(tagOptions)}`,
    );
    await tagSelect.selectOption('spark');
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });
    await waitFor(() => readEntity('task-library')?.tag === 'spark', 'field dialog retag did not persist');
    const taskAfter = readEntity('task-library');
    expect(
      JSON.stringify(taskAfter?.fields) === JSON.stringify({ status: 'Done', effort: 0 }),
      `retagged fields=${JSON.stringify(taskAfter?.fields)}`,
    );
    expect(!('due' in (taskAfter?.fields ?? {})), 'retagged spark entity kept the old due field');
    expect(raw.prepare('SELECT tag FROM blocks WHERE id = ?').get('task-library')?.tag === 'spark', 'blocks.tag did not become spark');

    const retagRow = raw
      .prepare(
        "SELECT id, old_value, new_value FROM op_log WHERE action = 'update_block' AND field = 'tag' AND target_id = 'task-library' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(Boolean(retagRow), 'retag update_block tag op missing');
    const retagCount = raw
      .prepare("SELECT COUNT(*) AS n FROM op_log WHERE action = 'update_block' AND field = 'tag' AND target_id = 'task-library'")
      .get().n;
    expect(Number(retagCount) === 1, `expected one retag op, got ${retagCount}`);
    const oldPayload = JSON.parse(retagRow.old_value);
    const newPayload = JSON.parse(retagRow.new_value);
    expect(
      oldPayload.tag === 'task' && JSON.stringify(oldPayload.fields) === JSON.stringify(taskBefore.fields),
      `retag old payload=${retagRow.old_value}`,
    );
    expect(
      newPayload.tag === 'spark' && JSON.stringify(newPayload.fields) === JSON.stringify(taskAfter.fields),
      `retag new payload=${retagRow.new_value}`,
    );
    expect(
      nb.getOp(retagRow.id)?.summary === 'You changed task-library from #task to #spark',
      `retag summary=${nb.getOp(retagRow.id)?.summary}`,
    );

    await waitFor(
      async () => (await page.locator('[data-testid="tag-task-library"]').textContent())?.trim() === '#spark',
      'document tag pill did not become #spark',
    );
    expect((await page.locator('[data-testid="chip-task-library-status"]').textContent())?.trim() === 'Done', 'document status chip did not keep Done');
    expect((await page.locator('[data-testid="chip-task-library-effort"]').textContent())?.trim() === '0', 'document effort chip did not get the default 0');
    expect((await page.locator('[data-testid="chip-task-library-due"]').count()) === 0, 'document kept the dropped due chip');
    await waitFor(
      async () => (await page.locator('[data-testid="side-tag-spark"] .side-count').textContent())?.trim() === '2',
      'spark sidebar count did not become 2',
    );
    expect((await page.locator('[data-testid="side-tag-task"] .side-count').textContent())?.trim() === '2', 'task sidebar count should drop to 2');

    await page.locator('[data-testid="side-tag-spark"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await page.locator('#bookTable tbody tr').count()) === 2, 'spark table should show 2 rows after the retag');
    expect((await page.locator('[data-testid="table-task-library-status"]').inputValue()) === 'Done', 'spark table lost the compatible status');
    expect((await page.locator('[data-testid="table-task-library-effort"]').inputValue()) === '0', 'spark table effort should default to 0');
    expect((await page.locator('[data-testid="table-task-library-due"]').count()) === 0, 'spark table still shows due');
    await shot('05h-retag-spark.png');

    await page.locator('[data-testid="view-board"]').click();
    await page.waitForSelector('[data-testid="board-view"]');
    await waitFor(async () => (await page.locator('[data-testid="board-count-Done"]').textContent())?.trim() === '2', 'spark board Done count did not become 2');
    expect((await page.locator('[data-testid="board-count-Open"]').textContent())?.trim() === '0', 'spark board Open count should stay 0');
    expect((await page.locator('[data-testid="board-card-task-library"]').count()) === 1, 'retagged task card missing from the spark board');

    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]');
    await page.locator(`[data-testid="undo-op-${retagRow.id}"]`).click();
    await waitFor(() => readEntity('task-library')?.tag === 'task', 'History undo did not restore the task tag');
    await waitFor(async () => (await page.locator(`[data-testid="op-row-${retagRow.id}"]`).getAttribute('data-status')) === 'reverted', 'retag op was not marked reverted');
    const restoredTask = readEntity('task-library');
    expect(
      JSON.stringify(restoredTask?.fields) === JSON.stringify(taskBefore.fields),
      `undo restored fields=${JSON.stringify(restoredTask?.fields)}`,
    );
    expect(raw.prepare('SELECT tag FROM blocks WHERE id = ?').get('task-library')?.tag === 'task', 'undo did not restore blocks.tag');
    await page.locator('[data-testid="history-close"]').click();
    await waitFor(async () => (await page.locator('[data-testid="board-count-Done"]').textContent())?.trim() === '1', 'spark board Done count did not drop back to 1 after undo');
    expect((await page.locator('[data-testid="board-card-task-library"]').count()) === 0, 'retagged task card stayed on the spark board after undo');

    await page.locator('[data-testid="side-tag-task"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(async () => (await page.locator('[data-testid="table-task-library-status"]').count()) === 1, 'task table lost the restored row');
    expect((await page.locator('[data-testid="table-task-library-status"]').inputValue()) === 'Done', 'restored task table status mismatch');
    expect((await page.locator('[data-testid="table-task-library-due"]').inputValue()) === 'Thu, Oct 22', 'restored task table due mismatch');

    await page.locator('[data-testid="view-doc"]').click();
    await page.waitForSelector('[data-testid="document-view"]');
    await waitFor(async () => (await page.locator('[data-testid="tag-task-library"]').textContent())?.trim() === '#task', 'document tag pill did not return to #task');
    expect((await page.locator('[data-testid="chip-task-library-status"]').textContent())?.trim() === 'Done', 'document status chip did not return to Done');
    expect((await page.locator('[data-testid="chip-task-library-due"]').textContent())?.trim() === 'Thu, Oct 22', 'document due chip did not return');
    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'retag check did not return to page-today');
    await waitFor(async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved', 'save status did not settle after retag checks');
    return {
      retagOpId: retagRow.id,
      oldPayload,
      newPayload,
      restoredFields: restoredTask.fields,
    };
  });

  await step('criterion 4c: relation fields link an entity to a target-tag entity in the document, table and board', async () => {
    const bookTagBefore = nb.getTag('book');
    expect(Boolean(bookTagBefore), '#book tag is missing before the relation checks');
    const bookFieldsBefore = JSON.stringify(bookTagBefore.fields);
    const bookEntitiesBefore = JSON.stringify(
      nb.listEntities({ tag: 'book', limit: 100000 }).map((entity) => ({ id: entity.id, fields: entity.fields })),
    );
    const hobbitBefore = readEntity('book-hobbit');
    expect(
      hobbitBefore?.fields.nextTask === undefined && hobbitBefore?.fields.status === 'Finished',
      `hobbit fields before the relation check=${JSON.stringify(hobbitBefore?.fields)}`,
    );
    expect(Boolean(nb.getEntity('task-library')), 'task-library target entity is missing');

    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#book',
      'sidebar #book did not open its table for the relation check',
    );
    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    await page.locator('[data-testid="tag-field-add"]').click();
    await page.locator('[data-testid="field-label-3"]').fill('Next task');
    await page.locator('[data-testid="field-key-3"]').fill('nextTask');
    await page.locator('[data-testid="field-type-3"]').selectOption('relation');
    const relationTarget = page.locator('[data-testid="field-relation-target-3"]');
    await relationTarget.waitFor();
    const targetOptions = await relationTarget
      .locator('option')
      .evaluateAll((options) => options.map((option) => option.value));
    expect(
      targetOptions[0] === '' &&
        ['book', 'project', 'spark', 'task'].every((name) => targetOptions.includes(name)),
      `relation target options=${JSON.stringify(targetOptions)}`,
    );
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="tag-settings-error"]').textContent()) ?? '').includes(
          'needs a target tag',
        ),
      'a relation field without a target tag should not save',
    );
    expect(nb.getTag('book').fields.length === 3, 'a relation field without a target tag changed the schema');
    await relationTarget.selectOption('task');
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      () =>
        nb
          .getTag('book')
          ?.fields.some(
            (field) => field.key === 'nextTask' && field.type === 'relation' && field.targetTag === 'task',
          ),
      'the relation field was not saved',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0,
      'tag settings stayed open after saving the relation field',
    );
    const bookAfterAdd = nb.getTag('book');
    expect(
      JSON.stringify(bookAfterAdd.fields.slice(0, 3)) === bookFieldsBefore,
      `existing #book fields changed when the relation was added: ${JSON.stringify(bookAfterAdd.fields)}`,
    );
    expect(
      bookAfterAdd.fields[3].default === '' && bookAfterAdd.fields[3].targetTag === 'task',
      `new relation definition=${JSON.stringify(bookAfterAdd.fields[3])}`,
    );
    expect(readEntity('book-hobbit')?.fields.nextTask === '', 'existing entities should get the empty relation default');
    await waitFor(
      async () => (await page.locator('[data-testid="table-book-hobbit-nextTask"]').count()) === 1,
      'the table did not show the relation column',
    );
    expect(
      (await page.locator('[data-testid="table-book-hobbit-nextTask"]').inputValue()) === '',
      'the new relation column should start empty',
    );

    await page.locator('[data-testid="view-doc"]').click();
    await page.waitForSelector('[data-testid="document-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'the relation check should return to page-today',
    );
    await page.locator('[data-testid="chip-book-hobbit-status"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    const relationSelect = page.locator('[data-testid="field-relation-select"][data-field="nextTask"]');
    expect((await relationSelect.inputValue()) === '', 'the relation select should start on None');
    await relationSelect.selectOption('task-library');
    await page.locator('[data-testid="field-save"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });
    await waitFor(
      () => readEntity('book-hobbit')?.fields.nextTask === 'task-library',
      'the relation value did not persist',
    );
    const storedHobbit = JSON.parse(
      raw.prepare('SELECT fields_json FROM entities WHERE id = ?').get('book-hobbit').fields_json,
    );
    expect(storedHobbit.nextTask === 'task-library', `raw stored relation=${JSON.stringify(storedHobbit)}`);
    await waitFor(
      async () =>
        (await page.locator('[data-testid="chip-book-hobbit-nextTask"]').textContent())?.trim() ===
        'Return the library books',
      'the document chip did not show the target name',
    );
    await page.locator('[data-testid="chip-book-hobbit-nextTask"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    expect(
      (await page.locator('#field-dialog-title').textContent())?.trim() === 'Return the library books',
      'the relation chip did not open the target entity dialog',
    );
    expect(
      (await page.locator('[data-testid="field-tag-select"]').inputValue()) === 'task',
      'the relation chip should open a #task entity',
    );
    await page.locator('[data-testid="field-close"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });

    await page.locator('[data-testid="view-table"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="relation-book-hobbit-nextTask"]').count()) === 1,
      'the table relation link is missing',
    );
    expect(
      (await page.locator('[data-testid="relation-book-hobbit-nextTask"]').textContent())?.trim() ===
        'Return the library books',
      'the table relation link should show the target name',
    );
    expect(
      (await page.locator('[data-testid="table-book-hobbit-nextTask"]').inputValue()) === 'task-library',
      'the table relation select should hold the target id',
    );
    await page.locator('[data-testid="relation-book-hobbit-nextTask"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    expect(
      (await page.locator('#field-dialog-title').textContent())?.trim() === 'Return the library books',
      'the table relation link did not open the target dialog',
    );
    await page.locator('[data-testid="field-close"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });
    const relationFilter = page.locator('[data-testid="table-filter"]');
    await relationFilter.fill('Return the library');
    await waitFor(
      async () => (await page.locator('#bookTable tbody tr').count()) === 1,
      'the table filter did not match the rendered relation target name',
    );
    expect(
      (await page.locator('#bookTable tbody tr').getAttribute('data-entity-id')) === 'book-hobbit',
      'the relation filter should keep The Hobbit row',
    );
    await relationFilter.fill('');
    await waitFor(
      async () => (await page.locator('#bookTable tbody tr').count()) === 5,
      'clearing the relation filter did not restore 5 rows',
    );

    await page.locator('[data-testid="view-board"]').click();
    await page.waitForSelector('[data-testid="board-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="board-relation-book-hobbit-nextTask"]').count()) === 1,
      'the board relation link is missing',
    );
    expect(
      (await page.locator('[data-testid="board-relation-book-hobbit-nextTask"]').textContent())?.trim() ===
        'Return the library books',
      'the board relation should show the target name',
    );
    expect(
      ((await page.locator('[data-testid="board-card-book-hobbit"] .card-meta').textContent()) ?? '').includes(
        'Next task:',
      ),
      'the board card should label its relation',
    );
    await page.locator('[data-testid="board-relation-book-hobbit-nextTask"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    expect(
      (await page.locator('#field-dialog-title').textContent())?.trim() === 'Return the library books',
      'the board relation link did not open the target dialog',
    );
    await page.locator('[data-testid="field-close"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });

    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'the relation reload did not return to page-today',
    );
    await waitFor(
      async () =>
        (await page.locator('[data-testid="chip-book-hobbit-nextTask"]').textContent())?.trim() ===
        'Return the library books',
      'the relation chip did not survive the reload',
    );
    expect(readEntity('book-hobbit')?.fields.nextTask === 'task-library', 'the relation id did not survive reload');

    nb.deleteTag('task');
    const deleteTaskRow = raw
      .prepare("SELECT id FROM op_log WHERE action = 'delete_tag' AND target_id = 'task' ORDER BY id DESC LIMIT 1")
      .get();
    expect(Boolean(deleteTaskRow), 'delete_tag op for #task is missing');
    await waitFor(
      async () =>
        (await page.locator('[data-testid="chip-book-hobbit-nextTask"]').textContent())?.trim() === 'Missing entity',
      'a deleted relation target should render Missing entity',
      8000,
    );
    expect(
      nb.getEntity('book-hobbit')?.fields.nextTask === 'task-library',
      'deleting the target must keep the stored relation id',
    );
    expect(nb.getEntity('task-library') === null, 'the deleted task entity should be gone');
    await page.locator('[data-testid="chip-book-hobbit-nextTask"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    expect(
      (await page.locator('#field-dialog-title').textContent())?.trim() === 'The Hobbit',
      'a missing relation chip should open the owning entity dialog',
    );
    const missingSelect = page.locator('[data-testid="field-relation-select"][data-field="nextTask"]');
    expect((await missingSelect.inputValue()) === 'task-library', 'the field dialog should keep the missing id selected');
    const missingOptionText = (await missingSelect.locator('option:checked').textContent()) ?? '';
    expect(
      missingOptionText.includes('Missing entity'),
      `the missing relation option label=${missingOptionText}`,
    );
    await page.locator('[data-testid="field-save"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });
    expect(
      readEntity('book-hobbit')?.fields.nextTask === 'task-library',
      'saving the field dialog with a missing relation must not clear it',
    );
    nb.undoOp(deleteTaskRow.id);
    await waitFor(() => nb.getTag('task') !== null, 'undo did not restore the #task tag');
    await waitFor(
      async () =>
        (await page.locator('[data-testid="chip-book-hobbit-nextTask"]').textContent())?.trim() ===
        'Return the library books',
      'undo did not restore the relation label',
      8000,
    );

    await page.locator('[data-testid="chip-book-hobbit-status"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    await page.locator('[data-testid="field-relation-select"][data-field="nextTask"]').selectOption('');
    await page.locator('[data-testid="field-save"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });
    await waitFor(() => readEntity('book-hobbit')?.fields.nextTask === '', 'clearing the relation did not persist');
    await waitFor(
      async () => (await page.locator('[data-testid="chip-book-hobbit-nextTask"]').textContent())?.trim() === '—',
      'the cleared relation chip should show an em dash',
    );

    await page.locator('[data-testid="view-table"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="table-book-hobbit-nextTask"]').count()) === 1,
      'the relation table select is missing after clearing',
    );
    expect(
      (await page.locator('[data-testid="table-book-hobbit-nextTask"]').inputValue()) === '',
      'the cleared relation select should be empty',
    );
    expect(
      (await page.locator('[data-testid="relation-book-hobbit-nextTask"]').count()) === 0,
      'a cleared relation should not render a target link',
    );

    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    await page.locator('[data-testid="field-remove-3"]').click();
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(() => nb.getTag('book')?.fields.length === 3, 'the temporary relation field was not removed');
    await waitFor(
      async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0,
      'tag settings stayed open after removing the relation field',
    );
    expect(
      JSON.stringify(nb.getTag('book').fields) === bookFieldsBefore,
      `#book schema did not return to its previous state: ${JSON.stringify(nb.getTag('book').fields)}`,
    );
    expect(
      JSON.stringify(
        nb.listEntities({ tag: 'book', limit: 100000 }).map((entity) => ({ id: entity.id, fields: entity.fields })),
      ) === bookEntitiesBefore,
      '#book entity fields did not return to their previous state',
    );
    expect(
      (await page.locator('[data-testid="table-book-hobbit-nextTask"]').count()) === 0,
      'the removed relation field still shows a table column',
    );

    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'the relation check did not return to page-today',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'save status did not settle after the relation checks',
    );
    return {
      relationField: { key: 'nextTask', type: 'relation', targetTag: 'task', default: '' },
      storedTargetId: 'task-library',
      missingTarget: 'Missing entity',
      cleaned: true,
    };
  });

  await step('criterion 4d: formula and rollup fields derive values on read and update live', async () => {
    const bookTagBefore = nb.getTag('book');
    const taskTagBefore = nb.getTag('task');
    expect(Boolean(bookTagBefore && taskTagBefore), '#book and #task are required before the computed-field check');
    const bookSchemaBefore = JSON.stringify(bookTagBefore.fields);
    const taskSchemaBefore = JSON.stringify(taskTagBefore.fields);
    const bookEntitiesBefore = nb
      .listEntities({ tag: 'book', limit: 100000 })
      .map((entity) => ({ id: entity.id, fields: { ...entity.fields } }));
    const taskEntitiesBefore = nb
      .listEntities({ tag: 'task', limit: 100000 })
      .map((entity) => ({ id: entity.id, fields: { ...entity.fields } }));
    const hobbitBefore = readEntity('book-hobbit');
    expect(Boolean(hobbitBefore), 'book-hobbit is required before the computed-field check');
    const originalRating = Number(hobbitBefore.fields.rating);
    expect(
      Number.isInteger(originalRating) && originalRating >= 0 && originalRating <= 5,
      `original rating=${originalRating}`,
    );
    const raisedRating = (originalRating + 1) % 6;
    const changedRating = (originalRating + 2) % 6;
    const expectedDouble = (rating) =>
      typeof rating === 'number' && Number.isFinite(rating) ? String(rating * 2) : '—';

    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#book',
      'sidebar #book did not open its table for the computed-field check',
    );
    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    await page.locator('[data-testid="tag-field-add"]').click();
    await page.locator('[data-testid="field-label-3"]').fill('Double rating');
    await page.locator('[data-testid="field-key-3"]').fill('doubleRating');
    await page.locator('[data-testid="field-type-3"]').selectOption('formula');
    const formulaInput = page.locator('[data-testid="field-formula-3"]');
    await formulaInput.waitFor();
    expect(
      (await formulaInput.getAttribute('placeholder')) === 'rating * 2',
      'formula input should show the rating * 2 placeholder',
    );
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="tag-settings-error"]').textContent()) ?? '').includes(
          'needs an expression',
        ),
      'an empty formula should show a required error',
    );
    expect(nb.getTag('book').fields.length === 3, 'an empty formula changed the schema');
    await formulaInput.fill('rating +');
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="tag-settings-error"]').textContent()) ?? '').includes(
          'invalid syntax',
        ),
      'an invalid formula should show a syntax error',
    );
    expect(nb.getTag('book').fields.length === 3, 'an invalid formula changed the schema');
    await formulaInput.fill('rating * 2');
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      () =>
        nb
          .getTag('book')
          ?.fields.some(
            (field) => field.key === 'doubleRating' && field.type === 'formula' && field.formula === 'rating * 2',
          ),
      'the formula field was not saved',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0,
      'tag settings stayed open after saving the formula field',
    );
    const formulaField = nb.getTag('book').fields.find((field) => field.key === 'doubleRating');
    expect(formulaField.type === 'formula' && formulaField.formula === 'rating * 2', `formula definition=${JSON.stringify(formulaField)}`);
    expect(formulaField.default === undefined, 'a formula field must not store a default');
    await waitFor(async () => {
      for (const entity of bookEntitiesBefore) {
        const cell = page.locator(`[data-testid="table-${entity.id}-doubleRating"]`);
        if ((await cell.count()) !== 1) return false;
        if (((await cell.textContent()) ?? '').trim() !== expectedDouble(entity.fields.rating)) return false;
      }
      return true;
    }, 'the formula column did not show derived values for existing rows');
    expect(
      (await page.locator('[data-testid="table-book-hobbit-doubleRating"]').evaluate((element) => element.tagName)) ===
        'SPAN',
      'the formula column should be a read-only text cell, not an input or select',
    );
    await page.locator('[data-testid="sort-doubleRating"]').click();
    await waitFor(async () => {
      const values = await page.locator('#bookTable tbody tr').evaluateAll((rows) =>
        rows.map((row) => row.querySelector('[data-testid$="-doubleRating"]')?.textContent?.trim() ?? ''),
      );
      const numbers = values.map((value) => (value === '—' ? null : Number(value)));
      return (
        numbers.length > 0 &&
        numbers.every(
          (value, index) =>
            index === 0 ||
            numbers[index - 1] === null ||
            (value !== null && Number.isFinite(value) && numbers[index - 1] <= value),
        )
      );
    }, 'the formula column did not sort numerically');

    await page.locator('[data-testid="table-book-hobbit-rating"]').selectOption(String(raisedRating));
    await waitFor(
      () => nb.getEntity('book-hobbit')?.fields.rating === raisedRating,
      'the rating did not change through the table',
    );
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="table-book-hobbit-doubleRating"]').textContent()) ?? '').trim() ===
        String(raisedRating * 2),
      'the formula did not recalculate after the rating edit',
    );
    expect(readEntity('book-hobbit').fields.doubleRating === undefined, 'a derived value was stored in fields_json');

    await page.locator('[data-testid="view-doc"]').click();
    await page.waitForSelector('[data-testid="document-view"]');
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="chip-book-hobbit-doubleRating"]').textContent()) ?? '').trim() ===
        String(raisedRating * 2),
      'the document chip did not show the recomputed formula value',
    );
    await page.locator('[data-testid="chip-book-hobbit-doubleRating"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    expect(
      ((await page.locator('#field-dialog-title').textContent()) ?? '').trim() === 'The Hobbit',
      'the computed chip should open the owning field dialog',
    );
    expect(
      ((await page.locator('[data-testid="field-computed-doubleRating"]').textContent()) ?? '').trim() ===
        String(raisedRating * 2),
      'the field dialog did not show the computed value',
    );
    expect(
      (await page.locator('[data-testid="field-dialog"] input[data-field="doubleRating"], [data-testid="field-dialog"] select[data-field="doubleRating"]').count()) === 0,
      'the computed field should not render an editable input in the field dialog',
    );
    await page.locator('[data-testid="field-save"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });
    expect(readEntity('book-hobbit').fields.doubleRating === undefined, 'saving the field dialog stored a computed value');

    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'the computed-field reload did not return to page-today',
    );
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="chip-book-hobbit-doubleRating"]').textContent()) ?? '').trim() ===
        String(raisedRating * 2),
      'the formula chip did not survive the reload',
    );
    expect(
      nb.getTag('book').fields.find((field) => field.key === 'doubleRating')?.formula === 'rating * 2',
      'the formula definition did not survive the reload',
    );
    expect(readEntity('book-hobbit').fields.rating === raisedRating, 'the rating did not survive the reload');

    await page.locator('[data-testid="side-tag-task"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#task',
      'sidebar #task did not open its table for the rollup check',
    );
    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    await page.locator('[data-testid="tag-field-add"]').click();
    await page.locator('[data-testid="field-label-2"]').fill('Book');
    await page.locator('[data-testid="field-key-2"]').fill('book');
    await page.locator('[data-testid="field-type-2"]').selectOption('relation');
    await page.locator('[data-testid="field-relation-target-2"]').selectOption('book');
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      () =>
        nb
          .getTag('task')
          ?.fields.some(
            (field) => field.key === 'book' && field.type === 'relation' && field.targetTag === 'book',
          ),
      'the temporary task relation field was not saved',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0,
      'tag settings stayed open after saving the task relation field',
    );
    expect(readEntity('task-vet').fields.book === '', 'existing tasks should get the empty relation default');

    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    await page.locator('[data-testid="tag-field-add"]').click();
    await page.locator('[data-testid="field-label-3"]').fill('Book rating');
    await page.locator('[data-testid="field-key-3"]').fill('bookRating');
    await page.locator('[data-testid="field-type-3"]').selectOption('rollup');
    const relationControl = page.locator('[data-testid="field-rollup-relation-3"]');
    await relationControl.waitFor();
    const relationOptions = await relationControl
      .locator('option')
      .evaluateAll((options) => options.map((option) => option.value));
    expect(relationOptions.includes('book'), `rollup relation options=${JSON.stringify(relationOptions)}`);
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="tag-settings-error"]').textContent()) ?? '').includes(
          'needs a relation field',
        ),
      'a rollup without a relation field should not save',
    );
    expect(nb.getTag('task').fields.length === 3, 'a rollup without a relation field changed the schema');
    await relationControl.selectOption('book');
    const targetFieldControl = page.locator('[data-testid="field-rollup-field-3"]');
    await waitFor(async () => {
      const values = await targetFieldControl
        .locator('option')
        .evaluateAll((options) => options.map((option) => option.value));
      return values.includes('rating') && values.includes('doubleRating');
    }, 'the rollup target field selector did not list numeric and computed fields of #book');
    const targetFieldOptions = await targetFieldControl
      .locator('option')
      .evaluateAll((options) => options.map((option) => option.value));
    expect(
      !targetFieldOptions.includes('status') && !targetFieldOptions.includes('author'),
      `rollup target options included non-numeric fields: ${JSON.stringify(targetFieldOptions)}`,
    );
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="tag-settings-error"]').textContent()) ?? '').includes(
          'needs a target field',
        ),
      'a rollup without a target field should not save',
    );
    expect(nb.getTag('task').fields.length === 3, 'a rollup without a target field changed the schema');
    await targetFieldControl.selectOption('rating');
    const aggregateOptions = await page
      .locator('[data-testid="field-rollup-aggregate-3"] option')
      .evaluateAll((options) => options.map((option) => option.value));
    expect(
      JSON.stringify(aggregateOptions) === JSON.stringify(['sum', 'avg', 'min', 'max', 'count']),
      `rollup aggregate options=${JSON.stringify(aggregateOptions)}`,
    );
    expect(
      (await page.locator('[data-testid="field-rollup-aggregate-3"]').inputValue()) === 'sum',
      'a new rollup should start on Sum',
    );
    await page.locator('[data-testid="field-rollup-aggregate-3"]').selectOption('avg');

    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    for (const width of [1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(
        async () => (await page.evaluate(() => window.innerWidth)) === width,
        `window did not resize to ${width}px for computed field settings`,
      );
      const fit = await page.locator('[data-testid="tag-settings-dialog"]').evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          documentScrollWidth: document.documentElement.scrollWidth,
        };
      });
      expect(
        fit.left >= 0 && fit.right <= fit.innerWidth + 1,
        `computed field settings leave the ${width}px viewport: ${JSON.stringify(fit)}`,
      );
      expect(
        fit.top >= 0 && fit.bottom <= fit.innerHeight + 1,
        `computed field settings leave the 900px height at ${width}: ${JSON.stringify(fit)}`,
      );
      expect(
        fit.scrollWidth <= fit.clientWidth + 1,
        `computed field settings scroll sideways at ${width}: ${JSON.stringify(fit)}`,
      );
      expect(
        fit.documentScrollWidth <= fit.innerWidth + 1,
        `computed field settings page scrolls sideways at ${width}: ${JSON.stringify(fit)}`,
      );
    }
    await page.setViewportSize(originalViewport);
    await waitFor(
      async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width,
      'window did not return to its original width after computed field layout checks',
    );
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      () => nb.getTag('task')?.fields.some((field) => field.key === 'bookRating' && field.type === 'rollup'),
      'the rollup field was not saved',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0,
      'tag settings stayed open after saving the rollup field',
    );
    const rollupField = nb.getTag('task').fields.find((field) => field.key === 'bookRating');
    expect(
      JSON.stringify(rollupField.rollup) === JSON.stringify({ relationKey: 'book', fieldKey: 'rating', aggregate: 'avg' }),
      `rollup definition=${JSON.stringify(rollupField)}`,
    );
    expect(rollupField.default === undefined, 'a rollup field must not store a default');
    expect(readEntity('task-vet').fields.bookRating === undefined, 'a rollup value was stored in fields_json');
    await waitFor(
      async () => (await page.locator('[data-testid="table-task-vet-bookRating"]').count()) === 1,
      'the task table did not show the rollup column',
    );
    expect(
      ((await page.locator('[data-testid="table-task-vet-bookRating"]').textContent()) ?? '').trim() === '—',
      'an unlinked task should show a null rollup as an em dash',
    );

    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    await page.locator('[data-testid="tag-field-add"]').click();
    await page.locator('[data-testid="field-label-4"]').fill('Book count');
    await page.locator('[data-testid="field-key-4"]').fill('bookCount');
    await page.locator('[data-testid="field-type-4"]').selectOption('rollup');
    await page.locator('[data-testid="field-rollup-relation-4"]').selectOption('book');
    await waitFor(async () => {
      const values = await page
        .locator('[data-testid="field-rollup-field-4"] option')
        .evaluateAll((options) => options.map((option) => option.value));
      return values.includes('rating');
    }, 'the count rollup target field options were not ready');
    await page.locator('[data-testid="field-rollup-field-4"]').selectOption('rating');
    await page.locator('[data-testid="field-rollup-aggregate-4"]').selectOption('count');
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      () =>
        nb
          .getTag('task')
          ?.fields.some(
            (field) => field.key === 'bookCount' && field.type === 'rollup' && field.rollup?.aggregate === 'count',
          ),
      'the count rollup field was not saved',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0,
      'tag settings stayed open after saving the count rollup',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="table-task-vet-bookCount"]').count()) === 1,
      'the task table did not show the count rollup column',
    );
    expect(
      ((await page.locator('[data-testid="table-task-vet-bookCount"]').textContent()) ?? '').trim() === '0',
      'an unlinked task should show a count of 0',
    );
    expect(
      ((await page.locator('[data-testid="table-task-pie-bookRating"]').textContent()) ?? '').trim() === '—',
      'another unlinked task should show a null rollup',
    );
    expect(
      ((await page.locator('[data-testid="table-task-pie-bookCount"]').textContent()) ?? '').trim() === '0',
      'another unlinked task should show a count of 0',
    );

    await page.locator('[data-testid="table-task-vet-book"]').selectOption('book-hobbit');
    await waitFor(
      () => readEntity('task-vet')?.fields.book === 'book-hobbit',
      'the task relation did not persist',
    );
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="table-task-vet-bookRating"]').textContent()) ?? '').trim() ===
        String(raisedRating),
      'the task rollup did not show the linked book rating',
    );
    expect(
      ((await page.locator('[data-testid="table-task-vet-bookCount"]').textContent()) ?? '').trim() === '1',
      'a linked task should show a count of 1',
    );
    expect(
      ((await page.locator('[data-testid="table-task-pie-bookRating"]').textContent()) ?? '').trim() === '—',
      'a linked task should not change another task rollup',
    );
    const storedLinkedTask = readEntity('task-vet').fields;
    expect(
      storedLinkedTask.book === 'book-hobbit' &&
        storedLinkedTask.bookRating === undefined &&
        storedLinkedTask.bookCount === undefined,
      `stored task fields after linking=${JSON.stringify(storedLinkedTask)}`,
    );

    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await page.locator('[data-testid="view-board"]').click();
    await page.waitForSelector('[data-testid="board-view"]');
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="board-computed-book-hobbit-doubleRating"]').textContent()) ?? '').trim() ===
        String(raisedRating * 2),
      'the board card did not show the computed formula value',
    );
    expect(
      ((await page.locator('[data-testid="board-card-book-hobbit"] .card-meta').textContent()) ?? '').includes(
        'Double rating:',
      ),
      'the board card should label its computed field',
    );
    await page.locator('[data-testid="view-table"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#book',
      'the table did not return to #book after the board check',
    );
    await page.locator('[data-testid="table-book-hobbit-rating"]').selectOption(String(changedRating));
    await waitFor(
      () => nb.getEntity('book-hobbit')?.fields.rating === changedRating,
      'the target rating did not change for the rollup check',
    );
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="table-book-hobbit-doubleRating"]').textContent()) ?? '').trim() ===
        String(changedRating * 2),
      'the formula did not follow the second target rating change',
    );
    await page.locator('[data-testid="side-tag-task"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#task',
      'the task table did not open after changing the target rating',
    );
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="table-task-vet-bookRating"]').textContent()) ?? '').trim() ===
        String(changedRating),
      'the task rollup did not follow the changed target rating',
    );
    expect(
      ((await page.locator('[data-testid="table-task-vet-bookCount"]').textContent()) ?? '').trim() === '1',
      'the count rollup changed when only the target rating changed',
    );

    await page.locator('[data-testid="view-doc"]').click();
    await page.waitForSelector('[data-testid="document-view"]');
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="chip-task-vet-bookRating"]').textContent()) ?? '').trim() ===
        String(changedRating),
      'the task chip did not show the recomputed rollup',
    );
    await page.locator('[data-testid="chip-task-vet-bookRating"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    expect(
      ((await page.locator('#field-dialog-title').textContent()) ?? '').trim() === 'Book the vet for the dog',
      'the computed task chip should open its owning field dialog',
    );
    expect(
      ((await page.locator('[data-testid="field-computed-bookRating"]').textContent()) ?? '').trim() ===
        String(changedRating),
      'the task field dialog did not show the rollup value',
    );
    await page.locator('[data-testid="field-close"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });

    await page.locator('[data-testid="side-tag-task"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#task',
      'the task table did not open for rollup cleanup',
    );
    await page.locator('[data-testid="table-task-vet-book"]').selectOption('');
    await waitFor(() => readEntity('task-vet')?.fields.book === '', 'clearing the task relation did not persist');
    await waitFor(
      async () =>
        ((await page.locator('[data-testid="table-task-vet-bookRating"]').textContent()) ?? '').trim() === '—',
      'clearing the task relation did not clear the rollup',
    );
    expect(
      ((await page.locator('[data-testid="table-task-vet-bookCount"]').textContent()) ?? '').trim() === '0',
      'clearing the task relation did not return the count to 0',
    );

    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    for (const index of [4, 3, 2]) {
      await page.locator(`[data-testid="field-remove-${index}"]`).click();
      await waitFor(
        async () => (await page.locator(`[data-testid="tag-field-row-${index}"]`).count()) === 0,
        `task field row ${index} was not removed`,
      );
    }
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0,
      'tag settings stayed open after removing task computed fields',
    );
    await waitFor(
      async () =>
        (await page.locator('[data-testid="table-task-vet-bookRating"]').count()) === 0 &&
        (await page.locator('[data-testid="table-task-vet-bookCount"]').count()) === 0 &&
        (await page.locator('[data-testid="table-task-vet-book"]').count()) === 0,
      'task computed or relation columns stayed after removal',
    );
    expect(
      JSON.stringify(nb.getTag('task').fields) === taskSchemaBefore,
      `#task schema did not return to its previous state: ${JSON.stringify(nb.getTag('task').fields)}`,
    );

    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#book',
      'the book table did not open for formula cleanup',
    );
    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    await page.locator('[data-testid="field-remove-3"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="tag-field-row-3"]').count()) === 0,
      'the formula field row was not removed',
    );
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0,
      'tag settings stayed open after removing the formula field',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="table-book-hobbit-doubleRating"]').count()) === 0,
      'the formula column stayed after removal',
    );
    expect(
      JSON.stringify(nb.getTag('book').fields) === bookSchemaBefore,
      `#book schema did not return to its previous state: ${JSON.stringify(nb.getTag('book').fields)}`,
    );
    await page.locator('[data-testid="table-book-hobbit-rating"]').selectOption(String(originalRating));
    await waitFor(
      () => readEntity('book-hobbit')?.fields.rating === originalRating,
      'the original rating was not restored',
    );
    await waitFor(
      () =>
        JSON.stringify(
          nb.listEntities({ tag: 'book', limit: 100000 }).map((entity) => ({ id: entity.id, fields: entity.fields })),
        ) === JSON.stringify(bookEntitiesBefore),
      '#book entity fields did not return to their previous state',
    );
    await waitFor(
      () =>
        JSON.stringify(
          nb.listEntities({ tag: 'task', limit: 100000 }).map((entity) => ({ id: entity.id, fields: entity.fields })),
        ) === JSON.stringify(taskEntitiesBefore),
      '#task entity fields did not return to their previous state',
    );

    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'the computed-field check did not return to page-today',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'save status did not settle after the computed-field checks',
    );
    return {
      formula: { key: 'doubleRating', type: 'formula', formula: 'rating * 2' },
      rollup: { relationKey: 'book', fieldKey: 'rating', aggregate: 'avg', countKey: 'bookCount' },
      ratings: { originalRating, raisedRating, changedRating },
      layoutWidths: [1024, 1440],
      cleaned: true,
    };
  });

  let dateViewBaseline = null;

  await step('criterion 4e: date fields edit in the table and field dialog; calendar months and undated entities survive reload', async () => {
    expect((await page.locator('[data-testid="document-view"]').count()) === 1, 'date/calendar check should start in document view');
    expect((await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'date/calendar check should start on page-today');
    const bookBefore = nb.getTag('book');
    expect(Boolean(bookBefore), '#book must exist before the date/calendar check');
    expect(!bookBefore.fields.some((field) => field.key === 'published'), 'Published date field should not exist before the date/calendar check');
    dateViewBaseline = {
      schema: JSON.stringify(bookBefore.fields),
      entities: JSON.stringify(
        nb.listEntities({ tag: 'book', limit: 100000 }).map((entity) => ({ id: entity.id, fields: { ...entity.fields } })),
      ),
    };

    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#book',
      'sidebar #book did not open the table for the date check',
    );
    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    await page.locator('[data-testid="tag-field-add"]').click();
    await page.locator('[data-testid="field-label-3"]').fill('Published');
    await page.locator('[data-testid="field-key-3"]').fill('published');
    const typeSelect = page.locator('[data-testid="field-type-3"]');
    const typeOptions = await typeSelect.locator('option').evaluateAll((options) => options.map((option) => option.value));
    expect(typeOptions.includes('date'), `tag settings should offer the date type: ${JSON.stringify(typeOptions)}`);
    await typeSelect.selectOption('date');
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      () =>
        nb
          .getTag('book')
          ?.fields.some(
            (field) => field.key === 'published' && field.type === 'date' && field.label === 'Published',
          ),
      'the Published date field was not saved',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0,
      'tag settings stayed open after saving the date field',
    );
    const dateDef = nb.getTag('book').fields.find((field) => field.key === 'published');
    expect(dateDef?.default === '', `date field default=${dateDef?.default}`);
    expect(nb.getEntity('book-hobbit')?.fields.published === '', 'existing #book entities should get the empty date default');

    const tableDate = page.locator('[data-testid="table-book-hobbit-published"]');
    await tableDate.waitFor();
    expect((await tableDate.getAttribute('type')) === 'date', 'the table date cell should use input[type=date]');
    expect((await tableDate.inputValue()) === '', 'the new date cell should start empty');
    await tableDate.fill('2026-10-22');
    await tableDate.press('Enter');
    await waitFor(
      () => readEntity('book-hobbit')?.fields.published === '2026-10-22',
      'the table date edit did not store the date text',
    );
    const rawDateFields = JSON.parse(raw.prepare('SELECT fields_json FROM entities WHERE id = ?').get('book-hobbit').fields_json);
    expect(rawDateFields.published === '2026-10-22', 'the date was not stored as source text in fields_json');

    await page.locator('[data-testid="view-calendar"]').click();
    await page.waitForSelector('[data-testid="calendar-view"]');
    expect((await page.locator('[data-testid="view-bar"]').count()) === 0, 'calendar should not render table or board saved-view controls');
    const calendarTitle = page.locator('[data-testid="calendar-title"]');
    await waitFor(
      async () => (await calendarTitle.textContent())?.trim() === 'October 2026',
      'calendar did not open on the earliest dated entity month',
    );
    expect((await page.locator('[data-testid="calendar-date-field"]').count()) === 0, 'a single date field should not render the date field selector');
    const octoberCell = page.locator('[data-testid="calendar-day-2026-10-22"]');
    const hobbitChip = octoberCell.locator('[data-testid="calendar-entity-book-hobbit"]');
    await hobbitChip.waitFor();
    expect(
      (await page.locator('[data-testid="calendar-undated"] [data-testid="calendar-entity-book-hobbit"]').count()) === 0,
      'dated The Hobbit should not be in the undated section',
    );
    const undatedButton = page.locator('[data-testid="calendar-undated"] [data-testid="calendar-entity-book-secret-garden"]');
    await undatedButton.waitFor();
    await shot('04e-calendar.png');

    await hobbitChip.click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    expect(
      (await page.locator('#field-dialog-title').textContent())?.trim() === 'The Hobbit',
      'calendar entity chip did not open The Hobbit field dialog',
    );
    const dialogDate = page.locator('[data-testid="field-dialog"] input[data-field="published"]');
    await dialogDate.waitFor();
    expect((await dialogDate.getAttribute('type')) === 'date', 'the field dialog date input should use input[type=date]');
    expect((await dialogDate.inputValue()) === '2026-10-22', 'the field dialog date input should show the stored date');
    await page.locator('[data-testid="field-close"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });

    await undatedButton.click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    expect(
      (await page.locator('#field-dialog-title').textContent())?.trim() === 'The Secret Garden',
      'calendar undated name did not open The Secret Garden field dialog',
    );
    await page.locator('[data-testid="field-close"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });

    await page.locator('[data-testid="calendar-next"]').click();
    await waitFor(
      async () => (await calendarTitle.textContent())?.trim() === 'November 2026',
      'calendar Next month did not move to November 2026',
    );
    await page.locator('[data-testid="calendar-day-2026-11-22"]').waitFor();
    expect(
      (await page.locator('[data-testid="calendar-entity-book-hobbit"]').count()) === 0,
      'The Hobbit should not appear in the next month',
    );
    await page.locator('[data-testid="calendar-prev"]').click();
    await waitFor(
      async () => (await calendarTitle.textContent())?.trim() === 'October 2026',
      'calendar Previous month did not return to October 2026',
    );
    await octoberCell.locator('[data-testid="calendar-entity-book-hobbit"]').waitFor();

    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const checkCalendarFit = async (width, shotName) => {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(
        async () => (await page.evaluate(() => window.innerWidth)) === width,
        `window did not resize to ${width}px for the calendar`,
      );
      await page.waitForTimeout(150);
      await assertTopbarContained();
      const metrics = await page.evaluate(() => {
        const wrap = document.querySelector('.data-wrap');
        const view = document.querySelector('[data-testid="calendar-view"]');
        const grid = document.querySelector('.calendar-grid-wrap');
        const toolbar = document.querySelector('.calendar-toolbar');
        const edges = (element) => {
          const box = element.getBoundingClientRect();
          return { left: box.left, right: box.right };
        };
        return {
          innerWidth: window.innerWidth,
          docScroll: document.documentElement.scrollWidth,
          wrapScroll: wrap ? wrap.scrollWidth : 0,
          wrapClient: wrap ? wrap.clientWidth : 0,
          view: view ? edges(view) : null,
          grid: grid ? edges(grid) : null,
          toolbar: toolbar ? edges(toolbar) : null,
        };
      });
      expect(metrics.docScroll <= width + 1, `calendar page scrolls sideways at ${width}px: ${JSON.stringify(metrics)}`);
      expect(metrics.wrapScroll <= metrics.wrapClient + 1, `calendar content overflows at ${width}px: ${JSON.stringify(metrics)}`);
      for (const name of ['view', 'grid', 'toolbar']) {
        expect(
          metrics[name] && metrics[name].left >= 0 && metrics[name].right <= width + 1,
          `calendar ${name} leaves the viewport at ${width}px: ${JSON.stringify(metrics[name])}`,
        );
      }
      await shot(shotName);
    };
    await checkCalendarFit(1024, '04e-calendar-1024.png');
    await checkCalendarFit(1440, '04e-calendar-1440.png');
    await page.setViewportSize(originalViewport);
    await waitFor(
      async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width,
      'window did not return to its original width after calendar layout checks',
    );

    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'calendar reload did not return to page-today',
    );
    await page.locator('[data-testid="view-calendar"]').click();
    await page.waitForSelector('[data-testid="calendar-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="calendar-title"]').textContent())?.trim() === 'October 2026',
      'calendar month did not match the stored date after reload',
    );
    await page
      .locator('[data-testid="calendar-day-2026-10-22"] [data-testid="calendar-entity-book-hobbit"]')
      .waitFor();
    expect(nb.getTag('book')?.fields.find((field) => field.key === 'published')?.type === 'date', 'the date field definition did not survive reload');
    expect(readEntity('book-hobbit')?.fields.published === '2026-10-22', 'the date value did not survive reload');
    await shot('04e-calendar-reloaded.png');

    return {
      dateField: 'Published',
      dateValue: '2026-10-22',
      month: 'October 2026',
      undatedEntity: 'book-secret-garden',
      reloadKeptDate: true,
      layoutWidths: [1024, 1440],
    };
  });

  await step('criterion 4f: gallery cards filter and open field dialogs; date cleanup restores the #book baseline', async () => {
    expect(Boolean(dateViewBaseline), 'date/calendar baseline from criterion 4e is missing');
    expect(
      nb.getTag('book')?.fields.some((field) => field.key === 'published' && field.type === 'date'),
      'Published date field from criterion 4e is missing',
    );
    expect(readEntity('book-hobbit')?.fields.published === '2026-10-22', 'The Hobbit date from criterion 4e is missing');
    expect((await page.locator('[data-testid="calendar-view"]').count()) === 1, 'gallery check should start from the calendar view after its reload');

    await page.locator('[data-testid="view-gallery"]').click();
    await page.waitForSelector('[data-testid="gallery-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="gallery-view"] h1').textContent())?.trim() === '#book',
      'gallery did not open for #book',
    );
    expect((await page.locator('[data-testid="view-bar"]').count()) === 0, 'gallery should not render table or board saved-view controls');
    expect((await page.locator('[data-testid="save-view-open"]').count()) === 0, 'gallery should not be a saved-view kind');

    const bookIds = nb.listEntities({ tag: 'book', limit: 100000 }).map((entity) => entity.id);
    for (const id of bookIds) await page.locator(`[data-testid="gallery-card-${id}"]`).waitFor();
    await waitFor(
      async () =>
        (await page.locator('[data-testid="gallery-count"]').textContent())?.trim() ===
        `${bookIds.length} of ${bookIds.length}`,
      'gallery did not show all #book cards',
    );
    const hobbitCard = page.locator('[data-testid="gallery-card-book-hobbit"]');
    await hobbitCard.waitFor();
    const hobbitCardText = (await hobbitCard.textContent()) ?? '';
    expect(
      hobbitCardText.includes('The Hobbit') &&
        hobbitCardText.includes('J. R. R. Tolkien') &&
        hobbitCardText.includes('Published') &&
        hobbitCardText.includes('2026-10-22') &&
        hobbitCardText.includes('Finished'),
      `gallery card is missing the name, author, date or status: ${hobbitCardText}`,
    );
    const galleryTag = hobbitCard.locator('.tag');
    await galleryTag.waitFor();
    expect((await galleryTag.textContent())?.trim() === '#book', 'gallery card tag text mismatch');
    expect(
      (await galleryTag.getAttribute('data-color')) === 'green' && (await galleryTag.getAttribute('data-icon')) === 'book',
      'gallery card tag appearance mismatch',
    );
    const fieldCount = nb.getTag('book').fields.length;
    expect((await hobbitCard.locator('.gallery-field').count()) === fieldCount, 'gallery card did not render every schema field');
    expect(
      ((await page.locator('[data-testid="gallery-value-book-hobbit-author"]').textContent()) ?? '').trim() ===
        'J. R. R. Tolkien',
      'gallery author value mismatch',
    );
    expect(
      ((await page.locator('[data-testid="gallery-value-book-hobbit-published"]').textContent()) ?? '').trim() ===
        '2026-10-22',
      'gallery date value mismatch',
    );
    await shot('04f-gallery.png');

    const galleryFilter = page.locator('[data-testid="gallery-filter"]');
    await galleryFilter.fill('tolkien');
    await waitFor(
      async () => (await page.locator('[data-testid^="gallery-card-"]').count()) === 1,
      'gallery filter "tolkien" did not narrow to The Hobbit',
    );
    expect((await page.locator('[data-testid="gallery-card-book-hobbit"]').count()) === 1, 'gallery author filter did not keep The Hobbit');
    await waitFor(
      async () =>
        (await page.locator('[data-testid="gallery-count"]').textContent())?.trim() === `1 of ${bookIds.length}`,
      'gallery count did not follow the author filter',
    );
    await galleryFilter.fill('2026-10-22');
    await waitFor(
      async () => (await page.locator('[data-testid^="gallery-card-"]').count()) === 1,
      'gallery filter did not match a date field value',
    );
    expect((await page.locator('[data-testid="gallery-card-book-hobbit"]').count()) === 1, 'gallery date filter did not keep The Hobbit');
    await galleryFilter.fill('zzzz-no-gallery-match');
    await page.locator('[data-testid="gallery-empty"]').waitFor();
    expect(
      ((await page.locator('[data-testid="gallery-empty"]').textContent()) ?? '').includes(
        'No #book entities match this filter.',
      ),
      'gallery empty state is missing its filter message',
    );
    await waitFor(
      async () =>
        (await page.locator('[data-testid="gallery-count"]').textContent())?.trim() === `0 of ${bookIds.length}`,
      'gallery count did not show zero matches',
    );
    await galleryFilter.fill('');
    await waitFor(
      async () => (await page.locator('[data-testid^="gallery-card-"]').count()) === bookIds.length,
      'clearing the gallery filter did not restore every card',
    );

    await hobbitCard.click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    expect(
      (await page.locator('#field-dialog-title').textContent())?.trim() === 'The Hobbit',
      'clicking a gallery card did not open The Hobbit field dialog',
    );
    const galleryDialogDate = page.locator('[data-testid="field-dialog"] input[data-field="published"]');
    await galleryDialogDate.waitFor();
    expect((await galleryDialogDate.getAttribute('type')) === 'date', 'gallery field dialog date input should use input[type=date]');
    expect((await galleryDialogDate.inputValue()) === '2026-10-22', 'gallery field dialog lost The Hobbit date');
    await page.locator('[data-testid="field-close"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });

    const keyboardCard = page.locator('[data-testid="gallery-card-book-hobbit"]');
    await keyboardCard.focus();
    expect(
      await keyboardCard.evaluate((element) => document.activeElement === element),
      'gallery card should accept keyboard focus',
    );
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'visible' });
    expect(
      (await page.locator('#field-dialog-title').textContent())?.trim() === 'The Hobbit',
      'pressing Enter on a focused gallery card did not open its field dialog',
    );
    await page.locator('[data-testid="field-close"]').click();
    await page.waitForSelector('[data-testid="field-dialog"]', { state: 'hidden' });

    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const checkGalleryFit = async (width, shotName) => {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(
        async () => (await page.evaluate(() => window.innerWidth)) === width,
        `window did not resize to ${width}px for the gallery`,
      );
      await page.waitForTimeout(150);
      await assertTopbarContained();
      const metrics = await page.evaluate(() => {
        const wrap = document.querySelector('.data-wrap');
        const view = document.querySelector('[data-testid="gallery-view"]');
        const grid = document.querySelector('.gallery-grid');
        const cards = Array.from(document.querySelectorAll('.gallery-card'));
        return {
          innerWidth: window.innerWidth,
          docScroll: document.documentElement.scrollWidth,
          wrapScroll: wrap ? wrap.scrollWidth : 0,
          wrapClient: wrap ? wrap.clientWidth : 0,
          view: view ? { left: view.getBoundingClientRect().left, right: view.getBoundingClientRect().right } : null,
          grid: grid ? { left: grid.getBoundingClientRect().left, right: grid.getBoundingClientRect().right } : null,
          cardRights: cards.map((card) => card.getBoundingClientRect().right),
        };
      });
      expect(metrics.docScroll <= width + 1, `gallery page scrolls sideways at ${width}px: ${JSON.stringify(metrics)}`);
      expect(metrics.wrapScroll <= metrics.wrapClient + 1, `gallery content overflows at ${width}px: ${JSON.stringify(metrics)}`);
      expect(
        metrics.view && metrics.view.left >= 0 && metrics.view.right <= width + 1,
        `gallery view leaves the viewport at ${width}px: ${JSON.stringify(metrics.view)}`,
      );
      expect(
        metrics.grid && metrics.grid.left >= 0 && metrics.grid.right <= width + 1,
        `gallery grid leaves the viewport at ${width}px: ${JSON.stringify(metrics.grid)}`,
      );
      expect(
        metrics.cardRights.every((right) => right <= width + 1),
        `gallery card leaves the viewport at ${width}px: ${JSON.stringify(metrics.cardRights)}`,
      );
      await shot(shotName);
    };
    await checkGalleryFit(1024, '04f-gallery-1024.png');
    await checkGalleryFit(1440, '04f-gallery-1440.png');
    await page.setViewportSize(originalViewport);
    await waitFor(
      async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width,
      'window did not return to its original width after gallery layout checks',
    );

    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'gallery reload did not return to page-today',
    );
    await page.locator('[data-testid="view-gallery"]').click();
    await page.waitForSelector('[data-testid="gallery-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="gallery-filter"]').inputValue()) === '',
      'gallery filter should reset because gallery state is local',
    );
    await page.locator('[data-testid="gallery-card-book-hobbit"]').waitFor();
    expect(
      ((await page.locator('[data-testid="gallery-value-book-hobbit-published"]').textContent()) ?? '').trim() ===
        '2026-10-22',
      'gallery date value did not survive reload',
    );
    await shot('04f-gallery-reloaded.png');

    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#book',
      'sidebar #book did not open the table after the gallery reload',
    );
    const dateInputAfterReload = page.locator('[data-testid="table-book-hobbit-published"]');
    await dateInputAfterReload.waitFor();
    expect((await dateInputAfterReload.getAttribute('type')) === 'date', 'the reloaded table date input should keep input[type=date]');
    await dateInputAfterReload.fill('');
    await dateInputAfterReload.press('Enter');
    await waitFor(() => readEntity('book-hobbit')?.fields.published === '', 'clearing The Hobbit date did not persist');

    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    const dateRowIndex = nb.getTag('book').fields.findIndex((field) => field.key === 'published');
    expect(dateRowIndex >= 0, 'the Published field row was not found for cleanup');
    await page.locator(`[data-testid="field-remove-${dateRowIndex}"]`).click();
    await waitFor(
      async () => (await page.locator(`[data-testid="tag-field-row-${dateRowIndex}"]`).count()) === 0,
      'the Published field row was not removed',
    );
    await page.locator('[data-testid="tag-settings-save"]').click();
    await waitFor(
      () => !nb.getTag('book')?.fields.some((field) => field.key === 'published'),
      'the Published date field was not removed',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0,
      'tag settings stayed open after removing the date field',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="table-book-hobbit-published"]').count()) === 0,
      'the date column stayed after removing the date field',
    );
    expect(
      JSON.stringify(nb.getTag('book').fields) === dateViewBaseline.schema,
      '#book schema did not return to its pre-date baseline',
    );
    expect(
      JSON.stringify(
        nb.listEntities({ tag: 'book', limit: 100000 }).map((entity) => ({ id: entity.id, fields: { ...entity.fields } })),
      ) === dateViewBaseline.entities,
      '#book entity fields did not return to their pre-date baseline',
    );

    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'gallery cleanup did not return to page-today',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="document-view"]').count()) === 1,
      'gallery cleanup did not return to document view',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'save status did not settle after gallery cleanup',
    );
    await shot('04f-gallery-cleanup.png');

    return {
      cards: bookIds.length,
      filter: ['tolkien -> The Hobbit', '2026-10-22 -> The Hobbit', 'no match -> empty state'],
      openedBy: ['click', 'Enter'],
      reloadKeptDate: true,
      cleaned: true,
      layoutWidths: [1024, 1440],
    };
  });

  await step('criterion 4g: CSV and Markdown imports keep typed values, report skips and clean up', async () => {
    expect((await page.locator('[data-testid="document-view"]').count()) === 1, 'import check should start in document view');
    expect(
      (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'import check should start on page-today',
    );
    const baselinePages = nb.listPages();
    const baselinePageIds = new Set(baselinePages.map((candidate) => candidate.id));
    const pagesBefore = JSON.stringify(baselinePages);
    const todayBefore = JSON.stringify(nb.getPage('page-today').blocks);
    const trashBefore = JSON.stringify(nb.listTrash());
    const entitiesBefore = JSON.stringify(nb.listEntities({ limit: 100000 }));
    const bookSchemaBefore = JSON.stringify(nb.getTag('book')?.fields);
    const taskSchemaBefore = JSON.stringify(nb.getTag('task')?.fields);
    const tagNamesBefore = JSON.stringify(nb.listTags().map((tag) => tag.name));
    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));

    await page.locator('[data-testid="import-button"]').click();
    await page.waitForSelector('[data-testid="import-dialog"]');
    const tagOptions = await page
      .locator('[data-testid="import-tag-select"] option')
      .evaluateAll((options) => options.map((option) => option.value));
    expect(
      tagOptions.includes('book') && tagOptions.includes('task') && tagOptions.includes('project'),
      `import target tag selector is missing seeded tags: ${JSON.stringify(tagOptions)}`,
    );

    const checkImportFit = async (width, shotName) => {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(
        async () => (await page.evaluate(() => window.innerWidth)) === width,
        `window did not resize to ${width}px for the import dialog`,
      );
      await page.waitForTimeout(150);
      await assertTopbarContained();
      const metrics = await page.evaluate(() => {
        const dialog = document.querySelector('[data-testid="import-dialog"]');
        const rect = dialog ? dialog.getBoundingClientRect() : null;
        return {
          innerWidth: window.innerWidth,
          docScroll: document.documentElement.scrollWidth,
          dialog: rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null,
        };
      });
      expect(metrics.docScroll <= width + 1, `import dialog page scrolls sideways at ${width}px: ${JSON.stringify(metrics)}`);
      expect(
        metrics.dialog &&
          metrics.dialog.left >= 0 &&
          metrics.dialog.right <= width + 1 &&
          metrics.dialog.top >= 0 &&
          metrics.dialog.bottom <= 901,
        `import dialog leaves the viewport at ${width}px: ${JSON.stringify(metrics.dialog)}`,
      );
      await shot(shotName);
    };
    await checkImportFit(1024, '04g-import-dialog-1024.png');
    await checkImportFit(1440, '04g-import-dialog-1440.png');
    await page.setViewportSize(originalViewport);
    await waitFor(
      async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width,
      'window did not return to its original width after import layout checks',
    );

    // CSV: two valid typed rows, one row with an invalid choice and rating, and one unknown column.
    const csvText = [
      'Name,Author,Status,Rating,Shelf',
      'CSV Book One,"Le Guin, Ursula K.",Reading,4,Top',
      'CSV Book Two,Ursula K. Le Guin,Finished,5,Top',
      'Bad CSV Book,Broken Author,Borrowed,9,Top',
    ].join('\n');
    await page.locator('[data-testid="import-tag-select"]').selectOption('book');
    await page.locator('[data-testid="import-file-input"]').setInputFiles({
      name: 'Books.CSV',
      mimeType: 'text/csv',
      buffer: Buffer.from(csvText, 'utf8'),
    });
    await waitFor(
      async () => !(await page.locator('[data-testid="import-submit"]').isDisabled()),
      'import submit did not enable after reading the CSV file',
    );
    const csvPageTitle = 'Imported CSV Books';
    await page.locator('[data-testid="import-page-title"]').fill(csvPageTitle);
    await page.locator('[data-testid="import-submit"]').click();
    const csvResult = page.locator('[data-testid="import-result"]');
    await csvResult.waitFor();
    await waitFor(
      async () => (await csvResult.getAttribute('data-imported')) === '2',
      'CSV import result did not report 2 imported rows',
    );
    expect((await csvResult.getAttribute('data-kind')) === 'csv', 'CSV import result kind mismatch');
    expect((await csvResult.getAttribute('data-skipped')) === '1', 'CSV import result did not report 1 skipped row');
    expect((await csvResult.getAttribute('data-warnings')) === '1', 'CSV import result did not report the unknown-column warning');
    expect((await csvResult.getAttribute('data-pages')) === '1', 'CSV import result did not report one new page');
    const csvResultText = (await csvResult.textContent()) ?? '';
    expect(csvResultText.includes('Imported 2 rows'), `CSV import summary is missing its imported count: ${csvResultText}`);
    const csvSkip = page.locator('[data-testid="import-skipped-0"]');
    const csvSkipText = (await csvSkip.textContent()) ?? '';
    expect(csvSkipText.includes('Row 4'), `CSV skip should be row-numbered: ${csvSkipText}`);
    expect(csvSkipText.includes('Status') && csvSkipText.includes('Rating'), `CSV skip should name the bad fields: ${csvSkipText}`);
    expect((await csvSkip.getAttribute('data-kind')) === 'skip', 'CSV skipped row lost its data-kind');
    expect((await csvSkip.getAttribute('data-row')) === '4', 'CSV skipped row lost its data-row');
    const csvWarning = page.locator('[data-testid="import-skipped-1"]');
    await csvWarning.waitFor();
    expect((await csvWarning.getAttribute('data-kind')) === 'warning', 'CSV unknown column was not reported as a warning');
    expect(((await csvWarning.textContent()) ?? '').includes('Shelf'), 'CSV warning should name the ignored column');
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === csvPageTitle,
      'CSV import did not open the new page',
    );
    await shot('04g-import-csv-result.png');

    await waitFor(() => nb.listPages().length === baselinePages.length + 1, 'CSV import did not create exactly one page');
    const csvPage = nb.listPages().find((candidate) => !baselinePageIds.has(candidate.id));
    expect(Boolean(csvPage), 'CSV imported page is missing from the database');
    expect(csvPage.title === csvPageTitle, `CSV page title=${csvPage.title}`);
    const csvPageBlocks = nb.getPage(csvPage.id).blocks;
    expect(csvPageBlocks.length === 2, `CSV page should have 2 blocks, got ${csvPageBlocks.length}`);
    expect(
      csvPageBlocks.every((block) => block.kind === 'bullet' && block.tag === 'book' && block.depth === 0),
      'CSV blocks should be tagged top-level bullets',
    );
    expect(
      JSON.stringify(csvPageBlocks.map((block) => block.text)) === JSON.stringify(['CSV Book One', 'CSV Book Two']),
      `CSV block texts=${JSON.stringify(csvPageBlocks.map((block) => block.text))}`,
    );
    const csvEntities = nb
      .listEntities({ tag: 'book', limit: 100000 })
      .filter((entity) => entity.pageId === csvPage.id);
    expect(csvEntities.length === 2, `CSV page should have 2 book entities, got ${csvEntities.length}`);
    const csvOne = csvEntities.find((entity) => entity.name === 'CSV Book One');
    const csvTwo = csvEntities.find((entity) => entity.name === 'CSV Book Two');
    expect(Boolean(csvOne && csvTwo), 'CSV imported entity names are missing');
    expect(
      JSON.stringify(csvOne.fields) ===
        JSON.stringify({ author: 'Le Guin, Ursula K.', status: 'Reading', rating: 4 }),
      `CSV Book One fields=${JSON.stringify(csvOne.fields)}`,
    );
    expect(
      JSON.stringify(csvTwo.fields) ===
        JSON.stringify({ author: 'Ursula K. Le Guin', status: 'Finished', rating: 5 }),
      `CSV Book Two fields=${JSON.stringify(csvTwo.fields)}`,
    );
    expect(typeof csvOne.fields.rating === 'number' && typeof csvTwo.fields.rating === 'number', 'CSV ratings should be numbers');
    const rawCsvOne = JSON.parse(raw.prepare('SELECT fields_json FROM entities WHERE id = ?').get(csvOne.id).fields_json);
    expect(
      rawCsvOne.author === 'Le Guin, Ursula K.' && rawCsvOne.status === 'Reading' && rawCsvOne.rating === 4,
      `CSV fields_json mismatch: ${JSON.stringify(rawCsvOne)}`,
    );
    expect(nb.listEntities({ limit: 100000 }).some((entity) => entity.name === 'Bad CSV Book') === false, 'invalid CSV row became an entity');
    expect(
      raw.prepare("SELECT COUNT(*) AS n FROM blocks WHERE text = 'Bad CSV Book'").get().n === 0,
      'invalid CSV row became a block',
    );
    expect(
      raw.prepare("SELECT COUNT(*) AS n FROM op_log WHERE action = 'create_page' AND target_id = ?").get(csvPage.id).n === 1,
      'CSV create_page op is missing from op_log',
    );
    expect(
      raw
        .prepare("SELECT COUNT(*) AS n FROM op_log WHERE action = 'create_block' AND target_id IN (?, ?)")
        .get(csvOne.id, csvTwo.id).n === 2,
      'CSV create_block ops are missing from op_log',
    );
    expect(
      raw
        .prepare("SELECT COUNT(*) AS n FROM op_log WHERE action = 'update_field' AND target_id IN (?, ?)")
        .get(csvOne.id, csvTwo.id).n === 6,
      'CSV update_field ops are missing from op_log',
    );

    await page.locator('[data-testid="import-result-close"]').click();
    await page.waitForSelector('[data-testid="import-dialog"]', { state: 'hidden' });
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === csvPageTitle,
      'CSV imported page is not open after closing the result',
    );
    expect((await page.locator(`[data-testid="block-${csvOne.id}"]`).count()) === 1, 'CSV book block did not render');
    expect((await page.locator(`[data-testid="tag-${csvOne.id}"]`).textContent())?.trim() === '#book', 'CSV book block lost its tag');
    expect(
      (await page.locator(`[data-testid="chip-${csvOne.id}-author"]`).textContent())?.trim() === 'Le Guin, Ursula K.',
      'CSV book block did not show its typed author',
    );

    // Markdown: a new page with heading, paragraph, bullet, task, typed entities and one malformed line.
    const markdownText = [
      '# Imported Markdown Page',
      '',
      '## Reading notes',
      '',
      'A paragraph about imported notes.',
      '',
      '- A plain bullet',
      '',
      '- [x] Imported task #task [Status: Done, Due: Fri, Oct 23]',
      '',
      '- Markdown book #book [Author: Octavia E. Butler, Status: Reading, Rating: 5]',
      '',
      '- Malformed entity #book [Author: Missing bracket',
      '',
    ].join('\n');
    await page.locator('[data-testid="import-button"]').click();
    await page.waitForSelector('[data-testid="import-dialog"]');
    await page.locator('[data-testid="import-file-input"]').setInputFiles({
      name: 'notes.markdown',
      mimeType: 'text/markdown',
      buffer: Buffer.from(markdownText, 'utf8'),
    });
    await waitFor(
      async () => !(await page.locator('[data-testid="import-submit"]').isDisabled()),
      'import submit did not enable after reading the Markdown file',
    );
    await page.locator('[data-testid="import-submit"]').click();
    const mdResult = page.locator('[data-testid="import-result"]');
    await mdResult.waitFor();
    await waitFor(
      async () => (await mdResult.getAttribute('data-imported')) === '6',
      'Markdown import result did not report 6 imported blocks',
    );
    expect((await mdResult.getAttribute('data-kind')) === 'markdown', 'Markdown import result kind mismatch');
    expect((await mdResult.getAttribute('data-skipped')) === '1', 'Markdown import result did not report 1 skipped line');
    expect((await mdResult.getAttribute('data-warnings')) === '0', 'Markdown import result should have no warnings');
    expect((await mdResult.getAttribute('data-pages')) === '1', 'Markdown import result did not report one new page');
    expect(
      ((await mdResult.textContent()) ?? '').includes('Imported 6 blocks'),
      'Markdown import summary is missing its imported count',
    );
    const mdSkip = page.locator('[data-testid="import-skipped-0"]');
    const mdSkipText = (await mdSkip.textContent()) ?? '';
    expect(mdSkipText.includes('Line 13'), `Markdown skip should be line-numbered: ${mdSkipText}`);
    expect(mdSkipText.includes('Malformed entity fields'), `Markdown skip message=${mdSkipText}`);
    expect((await mdSkip.getAttribute('data-kind')) === 'skip', 'Markdown skipped line lost its data-kind');

    await waitFor(() => nb.listPages().length === baselinePages.length + 2, 'Markdown import did not create exactly one more page');
    const mdPage = nb
      .listPages()
      .find((candidate) => !baselinePageIds.has(candidate.id) && candidate.id !== csvPage.id);
    expect(Boolean(mdPage), 'Markdown imported page is missing from the database');
    expect(mdPage.title === 'Imported Markdown Page', `Markdown page title=${mdPage.title}`);
    const mdPageBlocks = nb.getPage(mdPage.id).blocks;
    expect(
      mdPageBlocks.map((block) => block.kind).join(',') === 'heading,paragraph,bullet,task,bullet,bullet',
      `Markdown block kinds=${JSON.stringify(mdPageBlocks.map((block) => block.kind))}`,
    );
    expect(
      JSON.stringify(mdPageBlocks.map((block) => block.tag)) === JSON.stringify([null, null, null, 'task', 'book', null]),
      `Markdown block tags=${JSON.stringify(mdPageBlocks.map((block) => block.tag))}`,
    );
    expect(
      JSON.stringify(mdPageBlocks.map((block) => block.text)) ===
        JSON.stringify([
          'Reading notes',
          'A paragraph about imported notes.',
          'A plain bullet',
          'Imported task',
          'Markdown book',
          'Malformed entity #book [Author: Missing bracket',
        ]),
      `Markdown block texts=${JSON.stringify(mdPageBlocks.map((block) => block.text))}`,
    );
    expect(mdPageBlocks.every((block) => block.depth === 0), 'Markdown blocks should be top-level');
    const mdTaskEntity = nb.getEntity(mdPageBlocks[3].id);
    const mdBookEntity = nb.getEntity(mdPageBlocks[4].id);
    expect(Boolean(mdTaskEntity && mdBookEntity), 'Markdown entities are missing');
    expect(
      JSON.stringify(mdTaskEntity.fields) === JSON.stringify({ status: 'Done', due: 'Fri, Oct 23' }),
      `Markdown task fields=${JSON.stringify(mdTaskEntity.fields)}`,
    );
    expect(
      JSON.stringify(mdBookEntity.fields) === JSON.stringify({ author: 'Octavia E. Butler', status: 'Reading', rating: 5 }),
      `Markdown book fields=${JSON.stringify(mdBookEntity.fields)}`,
    );
    expect(typeof mdBookEntity.fields.rating === 'number', 'Markdown rating should be a number');
    expect(nb.getEntity(mdPageBlocks[5].id) === null, 'Malformed Markdown line should not become an entity');
    const rawMdTask = JSON.parse(raw.prepare('SELECT fields_json FROM entities WHERE id = ?').get(mdTaskEntity.id).fields_json);
    const rawMdBook = JSON.parse(raw.prepare('SELECT fields_json FROM entities WHERE id = ?').get(mdBookEntity.id).fields_json);
    expect(rawMdTask.status === 'Done' && rawMdTask.due === 'Fri, Oct 23', `Markdown task fields_json=${JSON.stringify(rawMdTask)}`);
    expect(
      rawMdBook.author === 'Octavia E. Butler' && rawMdBook.status === 'Reading' && rawMdBook.rating === 5,
      `Markdown book fields_json=${JSON.stringify(rawMdBook)}`,
    );
    expect(
      raw.prepare("SELECT COUNT(*) AS n FROM op_log WHERE action = 'create_page' AND target_id = ?").get(mdPage.id).n === 1,
      'Markdown create_page op is missing from op_log',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Imported Markdown Page',
      'Markdown import did not open the new page',
    );
    await shot('04g-import-md-result.png');

    await page.locator('[data-testid="import-result-close"]').click();
    await page.waitForSelector('[data-testid="import-dialog"]', { state: 'hidden' });
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Imported Markdown Page',
      'Markdown imported page is not open after closing the result',
    );
    const headingEl = page.locator(`[data-testid="block-${mdPageBlocks[0].id}"]`);
    const taskEl = page.locator(`[data-testid="block-${mdPageBlocks[3].id}"]`);
    const bookEl = page.locator(`[data-testid="block-${mdPageBlocks[4].id}"]`);
    await headingEl.waitFor();
    await taskEl.waitFor();
    await bookEl.waitFor();
    expect(((await headingEl.getAttribute('class')) ?? '').includes('blk-heading'), 'Markdown heading did not render as a heading');
    expect(((await taskEl.getAttribute('class')) ?? '').includes('blk-task'), 'Markdown task did not render as a task');
    expect(((await bookEl.getAttribute('class')) ?? '').includes('blk-bullet'), 'Markdown book block did not render as a bullet');
    expect((await page.locator(`[data-testid="tag-${mdTaskEntity.id}"]`).textContent())?.trim() === '#task', 'Markdown task lost its tag pill');
    expect((await page.locator(`[data-testid="tag-${mdBookEntity.id}"]`).textContent())?.trim() === '#book', 'Markdown book lost its tag pill');
    expect(
      (await page.locator(`[data-testid="chip-${mdTaskEntity.id}-status"]`).textContent())?.trim() === 'Done',
      'Markdown task did not show its typed Done status',
    );
    expect(
      (await page.locator(`[data-testid="chip-${mdBookEntity.id}-author"]`).textContent())?.trim() === 'Octavia E. Butler',
      'Markdown book did not show its typed author',
    );

    // Cleanup: delete both imported pages through the UI, purge their trash entries, restore the baseline.
    if ((await page.locator('[data-testid="trash-panel"]').count()) === 0) {
      await page.locator('[data-testid="trash-toggle"]').click();
      await page.waitForSelector('[data-testid="trash-panel"]');
    }
    const deleteAndPurge = async (pageId, label) => {
      await page.locator(`[data-testid="delete-page-${pageId}"]`).click();
      await page.locator(`[data-testid="confirm-delete-page-${pageId}"]`).click();
      await waitFor(
        () => !nb.listPages().some((candidate) => candidate.id === pageId),
        `${label} was not deleted during import cleanup`,
      );
      await waitFor(
        () => nb.listTrash().some((entry) => entry.pageId === pageId),
        `${label} did not enter trash during import cleanup`,
      );
      await waitFor(
        async () => (await page.locator(`[data-testid="trash-purge-${pageId}"]`).count()) === 1,
        `${label} purge button missing during import cleanup`,
      );
      await page.locator(`[data-testid="trash-purge-${pageId}"]`).click();
      await waitFor(
        () => !nb.listTrash().some((entry) => entry.pageId === pageId),
        `${label} was not purged during import cleanup`,
      );
    };
    await deleteAndPurge(mdPage.id, 'Imported Markdown Page');
    await deleteAndPurge(csvPage.id, 'Imported CSV Books');

    await waitFor(
      () => JSON.stringify(nb.listPages()) === pagesBefore,
      'page list and order were not restored after import cleanup',
    );
    expect(JSON.stringify(nb.listTrash()) === trashBefore, 'trash did not return to its baseline after import cleanup');
    expect(
      JSON.stringify(nb.getPage('page-today').blocks) === todayBefore,
      'page-today blocks changed during the import check',
    );
    expect(
      JSON.stringify(nb.listEntities({ limit: 100000 })) === entitiesBefore,
      'entities did not return to their baseline after import cleanup',
    );
    expect(JSON.stringify(nb.getTag('book')?.fields) === bookSchemaBefore, '#book schema changed during the import check');
    expect(JSON.stringify(nb.getTag('task')?.fields) === taskSchemaBefore, '#task schema changed during the import check');
    expect(JSON.stringify(nb.listTags().map((tag) => tag.name)) === tagNamesBefore, 'import changed the tag list');

    if ((await page.locator('[data-testid="trash-panel"]').count()) > 0) {
      await page.locator('[data-testid="trash-toggle"]').click();
    }
    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'import cleanup did not return to page-today',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="document-view"]').count()) === 1,
      'import cleanup did not return to document view',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'save status did not settle after import cleanup',
    );
    await waitFor(
      async () => (await page.locator('.endpaper-editor .blk').count()) === JSON.parse(todayBefore).length,
      'page-today editor did not return to its baseline blocks after import cleanup',
    );
    await shot('04g-import-cleanup.png');

    return {
      csv: {
        imported: 2,
        skippedRows: 1,
        warningCount: 1,
        pageId: csvPage.id,
        entityIds: [csvOne.id, csvTwo.id],
        skippedRow: 4,
      },
      markdown: {
        importedBlocks: 6,
        skippedLines: 1,
        pageId: mdPage.id,
        blockKinds: ['heading', 'paragraph', 'bullet', 'task', 'book bullet', 'malformed bullet'],
        taskId: mdTaskEntity.id,
        bookId: mdBookEntity.id,
      },
      layoutWidths: [1024, 1440],
      cleanup: 'imported pages deleted and purged; pages, page-today blocks, entities, tag schemas and trash restored',
    };
  });

  await step('criterion 4h: bulk editing changes fields, retags and deletes selected table rows in one op each and one History undo restores the batch', async () => {
    expect((await page.locator('[data-testid="document-view"]').count()) === 1, 'bulk editing check should start in document view');
    expect(
      (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'bulk editing check should start on page-today',
    );
    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const baselinePages = JSON.stringify(nb.listPages());
    const baselineToday = JSON.stringify(nb.getPage('page-today').blocks);
    const baselineEntities = JSON.stringify(nb.listEntities({ limit: 100000 }));
    const baselineTags = JSON.stringify(nb.listTags());
    const baselineTrash = JSON.stringify(nb.listTrash());
    const baselineList = JSON.parse(baselineEntities);
    const baselineOpMax = Number(raw.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM op_log').get().id);
    const selectedIds = ['book-hobbit', 'book-secret-garden'];
    const childId = 'b-hobbit-note';
    const before = Object.fromEntries(selectedIds.map((id) => [id, readEntity(id)]));
    expect(Boolean(before['book-hobbit'] && before['book-secret-garden']), 'bulk editing needs two stable #book entities');
    expect(selectedIds.every((id) => before[id].tag === 'book'), 'bulk editing entities should be #book');
    const bookSchemaBefore = nb.getTag('book');
    const sparkSchema = nb.getTag('spark');
    expect(Boolean(bookSchemaBefore && sparkSchema), 'bulk editing baseline tags are missing');
    const expectedSparkFields = Object.fromEntries(
      selectedIds.map((id) => [id, fieldsForTagChange(before[id].fields, bookSchemaBefore, sparkSchema)]),
    );
    const maxOp = () => Number(raw.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM op_log').get().id);
    const addedOps = (afterId) =>
      raw.prepare('SELECT id, action, status, old_value, new_value, revert_of FROM op_log WHERE id > ? ORDER BY id').all(afterId);

    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    const bookCount = nb.listEntities({ tag: 'book', limit: 100000 }).length;
    await waitFor(
      async () => (await page.locator('#bookTable tbody tr').count()) === bookCount,
      'bulk editing did not open the full #book table',
    );
    for (const id of selectedIds) {
      expect((await page.locator(`[data-testid="select-entity-${id}"]`).count()) === 1, `row checkbox missing for ${id}`);
    }
    await shot('04h-bulk-table.png');

    // Header select-all covers the currently filtered rows; unchecking it clears them again.
    await page.locator('[data-testid="select-all-entities"]').check();
    await waitFor(
      async () => ((await page.locator('[data-testid="bulk-count"]').textContent()) ?? '').trim() === `${bookCount} selected`,
      'select-all did not select every filtered row',
    );
    await page.locator('[data-testid="select-all-entities"]').uncheck();
    await waitFor(
      async () => (await page.locator('[data-testid="bulk-bar"]').count()) === 0,
      'clearing select-all did not hide the bulk bar',
    );

    for (const id of selectedIds) await page.locator(`[data-testid="select-entity-${id}"]`).check();
    await page.waitForSelector('[data-testid="bulk-bar"]');
    await waitFor(
      async () => ((await page.locator('[data-testid="bulk-count"]').textContent()) ?? '').trim() === '2 selected',
      'bulk count did not report the two selected entities',
    );
    const selectAllState = await page.locator('[data-testid="select-all-entities"]').evaluate((element) => ({
      checked: element.checked,
      indeterminate: element.indeterminate,
    }));
    expect(
      !selectAllState.checked && selectAllState.indeterminate,
      `partial selection should make select-all indeterminate: ${JSON.stringify(selectAllState)}`,
    );

    for (const width of [1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(
        async () => (await page.evaluate(() => window.innerWidth)) === width,
        `window did not resize to ${width}px for bulk controls`,
      );
      await page.waitForTimeout(120);
      const metrics = await page.evaluate(() => {
        const bar = document.querySelector('[data-testid="bulk-bar"]');
        const rect = bar ? bar.getBoundingClientRect() : null;
        return {
          innerWidth: window.innerWidth,
          docScroll: document.documentElement.scrollWidth,
          bar: rect ? { left: rect.left, right: rect.right } : null,
        };
      });
      expect(metrics.docScroll <= width + 1, `bulk controls scroll the page sideways at ${width}px: ${JSON.stringify(metrics)}`);
      expect(
        metrics.bar && metrics.bar.left >= -1 && metrics.bar.right <= width + 1,
        `bulk bar leaves the viewport at ${width}px: ${JSON.stringify(metrics.bar)}`,
      );
      for (const testId of [
        'bulk-field-select',
        'bulk-field-value',
        'bulk-apply-field',
        'bulk-tag-select',
        'bulk-apply-tag',
        'bulk-delete',
        'bulk-clear',
      ]) {
        expect(await page.locator(`[data-testid="${testId}"]`).isVisible(), `bulk control ${testId} is not visible at ${width}px`);
      }
      await shot(`04h-bulk-controls-${width}.png`);
    }
    await page.setViewportSize(originalViewport);
    await waitFor(
      async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width,
      'window did not return to its original width after bulk layout checks',
    );

    // One field change for the selected rows.
    const beforeFieldOp = maxOp();
    await page.locator('[data-testid="bulk-field-select"]').selectOption('status');
    await waitFor(
      async () => (await page.locator('[data-testid="bulk-field-value"]').evaluate((element) => element.tagName)) === 'SELECT',
      'choosing a choice field did not render a select for its bulk value',
    );
    await page.locator('[data-testid="bulk-field-value"]').selectOption('Reading');
    await page.locator('[data-testid="bulk-apply-field"]').click();
    await waitFor(
      () => selectedIds.every((id) => readEntity(id)?.fields.status === 'Reading'),
      'bulk field edit did not save both selected rows',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="bulk-bar"]').count()) === 0,
      'bulk selection was not cleared after the field action',
    );
    const fieldOps = addedOps(beforeFieldOp);
    expect(
      fieldOps.length === 1 && fieldOps[0].action === 'bulk_update_field',
      `bulk field action should add exactly one op: ${JSON.stringify(fieldOps)}`,
    );
    expect(fieldOps[0].status === 'applied' && fieldOps[0].revert_of === null, 'bulk field op status mismatch');
    const fieldOpId = fieldOps[0].id;
    const fieldOp = nb.getOp(fieldOpId);
    expect(fieldOp.summary === 'You set Status to "Reading" on 2 entities', `bulk field summary=${fieldOp.summary}`);
    expect(
      JSON.stringify(fieldOp.oldValue.entityIds) === JSON.stringify(selectedIds) &&
        fieldOp.oldValue.values['book-hobbit'] === before['book-hobbit'].fields.status &&
        fieldOp.newValue.values['book-secret-garden'] === 'Reading',
      `bulk field payload mismatch: ${JSON.stringify(fieldOp.oldValue)} -> ${JSON.stringify(fieldOp.newValue)}`,
    );
    const afterFieldList = nb.listEntities({ limit: 100000 });
    expect(afterFieldList.length === baselineList.length, 'bulk field edit changed the entity count');
    for (const entity of afterFieldList) {
      const was = baselineList.find((candidate) => candidate.id === entity.id);
      expect(Boolean(was), `bulk field edit changed the entity set: ${entity.id}`);
      const expectedFields = selectedIds.includes(entity.id) ? { ...was.fields, status: 'Reading' } : was.fields;
      expect(
        JSON.stringify(entity.fields) === JSON.stringify(expectedFields),
        `bulk field edit affected the wrong rows or fields for ${entity.id}: ${JSON.stringify(entity.fields)}`,
      );
    }
    for (const id of selectedIds) {
      await waitFor(
        async () => (await page.locator(`[data-testid="table-${id}-status"]`).inputValue()) === 'Reading',
        `bulk field edit did not render in the table row ${id}`,
      );
    }

    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]');
    await page.waitForSelector(`[data-testid="op-row-${fieldOpId}"]`);
    const fieldSummary = (await page.locator(`[data-testid="op-summary-${fieldOpId}"]`).textContent()) ?? '';
    expect(fieldSummary.includes('You set Status to "Reading" on 2 entities'), `History bulk field summary=${fieldSummary}`);
    expect((await page.locator(`[data-testid="undo-op-${fieldOpId}"]`).count()) === 1, 'bulk field op should have one History undo button');
    await page.locator(`[data-testid="undo-op-${fieldOpId}"]`).click();
    await waitFor(() => nb.getOp(fieldOpId)?.status === 'reverted', 'History undo did not revert the bulk field op');
    await waitFor(
      async () => (await page.locator(`[data-testid="op-row-${fieldOpId}"]`).getAttribute('data-status')) === 'reverted',
      'History row did not show the bulk field op as reverted',
    );
    for (const id of selectedIds) {
      expect(JSON.stringify(readEntity(id)?.fields) === JSON.stringify(before[id].fields), `bulk field undo did not restore ${id}`);
    }
    const fieldUndoRow = raw
      .prepare('SELECT id, action, revert_of FROM op_log WHERE revert_of = ? ORDER BY id DESC LIMIT 1')
      .get(fieldOpId);
    expect(
      Boolean(fieldUndoRow) && fieldUndoRow.revert_of === fieldOpId && fieldUndoRow.action === 'bulk_update_field',
      'bulk field inverse op shape mismatch',
    );
    const fieldUndo = nb.getOp(fieldUndoRow.id);
    expect(fieldUndo.summary.startsWith(`Undo of #${fieldOpId}:`), `bulk field inverse summary=${fieldUndo.summary}`);
    await page.locator('[data-testid="history-close"]').click();
    for (const id of selectedIds) {
      await waitFor(
        async () => (await page.locator(`[data-testid="table-${id}-status"]`).inputValue()) === before[id].fields.status,
        `table did not restore status for ${id} after undo`,
      );
    }

    // One tag change for the selected rows, then one undo.
    for (const id of selectedIds) await page.locator(`[data-testid="select-entity-${id}"]`).check();
    await page.waitForSelector('[data-testid="bulk-bar"]');
    const beforeTagOp = maxOp();
    await page.locator('[data-testid="bulk-tag-select"]').selectOption('spark');
    await page.locator('[data-testid="bulk-apply-tag"]').click();
    await waitFor(() => selectedIds.every((id) => readEntity(id)?.tag === 'spark'), 'bulk tag edit did not retag both selected rows');
    await waitFor(
      async () => (await page.locator('[data-testid="bulk-bar"]').count()) === 0,
      'bulk selection was not cleared after the tag action',
    );
    const tagOps = addedOps(beforeTagOp);
    expect(
      tagOps.length === 1 && tagOps[0].action === 'bulk_set_tag',
      `bulk tag action should add exactly one op: ${JSON.stringify(tagOps)}`,
    );
    const tagOpId = tagOps[0].id;
    const tagOp = nb.getOp(tagOpId);
    expect(tagOp.summary === 'You set the tag of 2 entities to #spark', `bulk tag summary=${tagOp.summary}`);
    for (const id of selectedIds) {
      expect(
        JSON.stringify(readEntity(id)?.fields) === JSON.stringify(expectedSparkFields[id]),
        `bulk tag fields mismatch for ${id}: ${JSON.stringify(readEntity(id)?.fields)}`,
      );
      expect((await page.locator(`[data-testid="table-row-${id}"]`).count()) === 0, `retagged row ${id} still shows in the #book table`);
    }
    expect(
      nb.listEntities({ tag: 'spark', limit: 100000 }).some((entity) => entity.id === 'book-hobbit'),
      'retagged entity is missing from the spark tag',
    );
    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]');
    await page.waitForSelector(`[data-testid="op-row-${tagOpId}"]`);
    await page.locator(`[data-testid="undo-op-${tagOpId}"]`).click();
    await waitFor(() => nb.getOp(tagOpId)?.status === 'reverted', 'History undo did not revert the bulk tag op');
    for (const id of selectedIds) {
      expect(readEntity(id)?.tag === before[id].tag, `bulk tag undo did not restore the tag of ${id}`);
      expect(JSON.stringify(readEntity(id)?.fields) === JSON.stringify(before[id].fields), `bulk tag undo did not restore the fields of ${id}`);
    }
    const tagUndoRow = raw
      .prepare('SELECT id, action, revert_of FROM op_log WHERE revert_of = ? ORDER BY id DESC LIMIT 1')
      .get(tagOpId);
    expect(
      Boolean(tagUndoRow) && tagUndoRow.revert_of === tagOpId && tagUndoRow.action === 'bulk_set_tag',
      'bulk tag inverse op shape mismatch',
    );
    const tagUndo = nb.getOp(tagUndoRow.id);
    expect(tagUndo.summary.startsWith(`Undo of #${tagOpId}:`), `bulk tag inverse summary=${tagUndo.summary}`);
    await page.locator('[data-testid="history-close"]').click();
    for (const id of selectedIds) {
      await page.waitForSelector(`[data-testid="table-row-${id}"]`);
      await waitFor(
        async () => (await page.locator(`[data-testid="table-${id}-status"]`).inputValue()) === before[id].fields.status,
        `table did not restore status for ${id} after tag undo`,
      );
    }

    // One delete for the selected rows plus descendants, then one undo in document view.
    for (const id of selectedIds) await page.locator(`[data-testid="select-entity-${id}"]`).check();
    await page.waitForSelector('[data-testid="bulk-bar"]');
    const beforeDeleteOp = maxOp();
    await page.locator('[data-testid="bulk-delete"]').click();
    await waitFor(() => selectedIds.every((id) => nb.getEntity(id) === null), 'bulk delete did not remove both selected entities');
    await waitFor(
      async () => (await page.locator('[data-testid="bulk-bar"]').count()) === 0,
      'bulk selection was not cleared after delete',
    );
    const deleteOps = addedOps(beforeDeleteOp);
    expect(
      deleteOps.length === 1 && deleteOps[0].action === 'bulk_delete_entities',
      `bulk delete should add exactly one op: ${JSON.stringify(deleteOps)}`,
    );
    const deleteOpId = deleteOps[0].id;
    const deleteOp = nb.getOp(deleteOpId);
    expect(deleteOp.newValue === null, 'bulk delete newValue should be null');
    expect(deleteOp.summary === 'You deleted 2 entities and 3 blocks', `bulk delete summary=${deleteOp.summary}`);
    expect(
      Array.isArray(deleteOp.oldValue.blocks) &&
        deleteOp.oldValue.blocks.length === 3 &&
        Array.isArray(deleteOp.oldValue.entities) &&
        deleteOp.oldValue.entities.length === 2 &&
        deleteOp.oldValue.entities[0].fields.author === before['book-hobbit'].fields.author,
      `bulk delete snapshot mismatch: ${JSON.stringify(deleteOp.oldValue)}`,
    );
    expect(
      Number(raw.prepare('SELECT COUNT(*) AS n FROM blocks WHERE id IN (?, ?, ?)').get('book-hobbit', childId, 'book-secret-garden').n) === 0,
      'bulk delete left selected blocks or their child behind',
    );
    expect(
      Number(raw.prepare('SELECT COUNT(*) AS n FROM entities WHERE id IN (?, ?)').get('book-hobbit', 'book-secret-garden').n) === 0,
      'bulk delete left entity rows behind',
    );
    expect(
      nb.getEntity('book-left-hand') !== null && nb.getEntity('task-vet') !== null,
      'bulk delete removed a non-selected sibling or other entity',
    );
    expect(nb.getPage('page-today').blocks.some((block) => block.id === 'b-intro'), 'bulk delete removed a non-selected sibling block');
    expect(nb.getPage('page-reading').blocks.some((block) => block.id === 'book-left-hand'), 'bulk delete changed another page');

    await page.locator('[data-testid="view-doc"]').click();
    await page.waitForSelector('[data-testid="document-view"]');
    await waitFor(
      async () => (await page.locator('[data-testid="block-book-hobbit"]').count()) === 0,
      'deleted entity block still renders in the document',
    );
    expect((await page.locator(`[data-testid="block-${childId}"]`).count()) === 0, 'deleted entity child block still renders in the document');
    expect((await page.locator('[data-testid="block-book-secret-garden"]').count()) === 0, 'second deleted entity block still renders in the document');
    expect((await page.locator('[data-testid="block-b-intro"]').count()) === 1, 'bulk delete removed an unrelated document block');
    await shot('04h-bulk-deleted.png');

    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]');
    await page.waitForSelector(`[data-testid="op-row-${deleteOpId}"]`);
    const deleteSummary = (await page.locator(`[data-testid="op-summary-${deleteOpId}"]`).textContent()) ?? '';
    expect(deleteSummary.includes('You deleted 2 entities and 3 blocks'), `History bulk delete summary=${deleteSummary}`);
    expect((await page.locator(`[data-testid="undo-op-${deleteOpId}"]`).count()) === 1, 'bulk delete op should have one History undo button');
    await page.locator(`[data-testid="undo-op-${deleteOpId}"]`).click();
    await waitFor(
      () => nb.getEntity('book-hobbit') !== null && nb.getEntity('book-secret-garden') !== null,
      'History undo did not restore the deleted entities',
    );
    await waitFor(
      async () =>
        (await page.locator('[data-testid="block-book-hobbit"]').count()) === 1 &&
        (await page.locator(`[data-testid="block-${childId}"]`).count()) === 1 &&
        (await page.locator('[data-testid="block-book-secret-garden"]').count()) === 1,
      'History undo did not restore the deleted blocks and child into the document',
    );
    await waitFor(
      async () =>
        (await page.locator('[data-testid="chip-book-hobbit-status"]').textContent())?.trim() === String(before['book-hobbit'].fields.status),
      'restored document chip did not show the old status',
    );
    expect(JSON.stringify(readEntity('book-hobbit')?.fields) === JSON.stringify(before['book-hobbit'].fields), 'bulk delete undo did not restore the entity fields');
    const deleteUndoRow = raw
      .prepare('SELECT id, action, revert_of FROM op_log WHERE revert_of = ? ORDER BY id DESC LIMIT 1')
      .get(deleteOpId);
    expect(
      Boolean(deleteUndoRow) && deleteUndoRow.revert_of === deleteOpId && deleteUndoRow.action === 'bulk_delete_entities',
      'bulk delete inverse op shape mismatch',
    );
    const deleteUndo = nb.getOp(deleteUndoRow.id);
    expect(deleteUndo.summary.startsWith(`Undo of #${deleteOpId}:`), `bulk delete inverse summary=${deleteUndo.summary}`);
    await page.locator('[data-testid="history-close"]').click();

    // Everything returns to the pre-step baseline, and later checks start in the usual document view.
    const allNewOps = addedOps(baselineOpMax);
    expect(
      allNewOps.length === 6,
      `bulk editing should leave 3 actions and 3 inverse rows, got ${allNewOps.length}: ${JSON.stringify(allNewOps.map((op) => op.action))}`,
    );
    expect(
      allNewOps.filter((op) => op.revert_of === null && op.action.startsWith('bulk_')).length === 3,
      'bulk editing did not log exactly one forward op per bulk action',
    );
    expect(allNewOps.filter((op) => op.revert_of !== null).length === 3, 'bulk editing did not log one inverse row per undo');
    expect(JSON.stringify(nb.listPages()) === baselinePages, 'bulk editing changed the page list');
    expect(JSON.stringify(nb.getPage('page-today').blocks) === baselineToday, 'bulk editing did not restore page-today blocks');
    expect(JSON.stringify(nb.listEntities({ limit: 100000 })) === baselineEntities, 'bulk editing did not restore entities and fields');
    expect(JSON.stringify(nb.listTags()) === baselineTags, 'bulk editing changed the tag list');
    expect(JSON.stringify(nb.listTrash()) === baselineTrash, 'bulk editing changed trash');
    if ((await page.locator('[data-testid="document-view"]').count()) !== 1) {
      await page.locator('[data-testid="view-doc"]').click();
      await page.waitForSelector('[data-testid="document-view"]');
    }
    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'bulk editing did not leave page-today open',
    );
    await waitFor(async () => (await page.locator('[data-testid="document-view"]').count()) === 1, 'bulk editing did not leave document view ready');
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'save status did not settle after bulk editing',
    );
    await waitFor(
      async () => (await page.locator('.endpaper-editor .blk').count()) === JSON.parse(baselineToday).length,
      'page-today editor did not return to its baseline block count after bulk editing',
    );
    await shot('04h-bulk-cleanup.png');

    return {
      editedField: 'status',
      editedValue: 'Reading',
      retaggedTo: 'spark',
      deletedEntityIds: selectedIds,
      deletedDescendantId: childId,
      ops: { field: fieldOpId, tag: tagOpId, delete: deleteOpId, totalNew: allNewOps.length },
      layoutWidths: [1024, 1440],
      cleanup: 'status, tag and delete undone once each; pages, page-today blocks, entities, tags and trash match the pre-step baseline',
    };
  });

  let pendingOpId = null;

  await step('criterion 5: MCP reads entities; approval connection queues writes in History; approve applies them', async () => {
    // Register the connection through the UI; default policy is approval.
    await page.locator('[data-testid="connections-button"]').click();
    await page.waitForSelector('[data-testid="connections-drawer"]');
    await page.locator('[data-testid="connection-name-input"]').fill('claude');
    expect((await page.locator('[data-testid="connection-policy-input"]').inputValue()) === 'approval', 'new connection default should be approval');
    await page.locator('[data-testid="connection-add"]').click();
    await page.waitForSelector('[data-testid="connection-claude"]');
    await shot('06-connections.png');
    await page.locator('[data-testid="connections-close"]').click();

    const cliPath = path.resolve(appRoot, '../../packages/mcp/dist/cli.js');
    mcpTransport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, '--notebook', notebookPath, '--connection', 'claude'],
      stderr: 'ignore',
    });
    mcpClient = new Client({ name: 'endpaper-e2e', version: '1.0.0' });
    await mcpClient.connect(mcpTransport);
    const tools = await mcpClient.listTools();
    expect(tools.tools.length === 10, `expected 10 MCP tools, got ${tools.tools.length}`);
    const search = await mcpCall('search_entities', { tag: 'book' });
    expect(search.count === 5, `MCP search_entities should see 5 books, got ${search.count}`);
    const got = await mcpCall('get_entity', { id: 'book-hobbit' });
    expect(got.entity.fields.status === 'Finished', `MCP get_entity status=${got.entity.fields.status}`);

    const queued = await mcpCall('update_entity_fields', { id: 'book-hobbit', fields: { status: 'Reading' } });
    expect(queued.status === 'pending', `agent write should be pending, got ${queued.status}`);
    pendingOpId = queued.opIds[0];
    expect(readEntity('book-hobbit')?.fields.status === 'Finished', 'pending agent write changed the entity too early');

    await waitFor(async () => (await page.locator('[data-testid="pending-badge"]').textContent())?.trim() === '1', 'pending badge did not appear', 6000);
    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]');
    const pendingRow = page.locator(`[data-testid="op-row-${pendingOpId}"]`);
    await pendingRow.waitFor();
    expect((await pendingRow.getAttribute('data-status')) === 'pending', 'history row should be pending');
    const pendingSummary = (await page.locator(`[data-testid="op-summary-${pendingOpId}"]`).textContent()) ?? '';
    expect(pendingSummary.includes('Agent claude changed Status of #book "The Hobbit" from "Finished" to "Reading"'), `pending summary=${pendingSummary}`);
    await shot('07-history-pending.png');

    await page.locator(`[data-testid="approve-op-${pendingOpId}"]`).click();
    await waitFor(() => readEntity('book-hobbit')?.fields.status === 'Reading', 'approve did not apply the agent change');
    await waitFor(async () => (await pendingRow.getAttribute('data-status')) === 'applied', 'history row did not become applied');
    expect((await page.locator(`[data-testid="op-summary-${pendingOpId}"]`).textContent())?.includes('Agent claude changed Status'), 'applied op lost agent attribution');
    await page.locator('[data-testid="history-close"]').click();
    await page.locator('[data-testid="view-doc"]').click();
    await waitFor(async () => (await page.locator('[data-testid="chip-book-hobbit-status"]').textContent())?.trim() === 'Reading', 'document did not show approved status');
    return { pendingOpId, pendingSummary, statusAfterApprove: readEntity('book-hobbit')?.fields.status };
  });

  await step('criterion 5b: direct connection applies immediately, History shows agent attribution and Undo restores', async () => {
    await page.locator('[data-testid="connections-button"]').click();
    await page.waitForSelector('[data-testid="connections-drawer"]');
    await page.locator('[data-testid="connection-policy-claude"]').selectOption('direct');
    await waitFor(() => nb.getConnection('claude')?.policy === 'direct', 'connection policy did not switch to direct');
    await page.locator('[data-testid="connections-close"]').click();

    const direct = await mcpCall('update_entity_fields', { id: 'book-hobbit', fields: { rating: 1 } });
    expect(direct.status === 'applied', `direct write should apply immediately, got ${direct.status}`);
    const directOpId = direct.opIds[0];
    expect(readEntity('book-hobbit')?.fields.rating === 1, 'direct rating write was not applied');
    await waitFor(async () => {
      const row = raw.prepare('SELECT id FROM op_log WHERE id = ?').get(directOpId);
      return Boolean(row);
    }, 'direct op missing from database');
    await waitFor(async () => (await page.locator('[data-testid="chip-book-hobbit-rating"]').textContent())?.trim() === '★☆☆☆☆', 'document did not pick up direct agent write', 6000);

    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]');
    const directRow = page.locator(`[data-testid="op-row-${directOpId}"]`);
    await directRow.waitFor();
    const directSummary = (await page.locator(`[data-testid="op-summary-${directOpId}"]`).textContent()) ?? '';
    expect(directSummary.includes('Agent claude changed Rating of #book "The Hobbit" from 4 to 1'), `direct summary=${directSummary}`);
    expect((await directRow.getAttribute('data-status')) === 'applied', 'direct op should be applied');
    await page.locator(`[data-testid="undo-op-${directOpId}"]`).click();
    await waitFor(() => readEntity('book-hobbit')?.fields.rating === 4, 'undo did not restore rating 4');
    await waitFor(async () => (await directRow.getAttribute('data-status')) === 'reverted', 'original op should be marked reverted after undo');
    await page.locator('[data-testid="history-close"]').click();
    await waitFor(async () => (await page.locator('[data-testid="chip-book-hobbit-rating"]').textContent())?.trim() === '★★★★☆', 'document did not show restored rating');

    // A direct agent create_entity shows up in the document with attribution.
    const created = await mcpCall('create_entity', {
      tag: 'book',
      text: 'Dune Messiah',
      fields: { author: 'Frank Herbert', status: 'Reading', rating: 5 },
    });
    expect(created.status === 'applied', `direct create should apply, got ${created.status}`);
    const messiahId = created.entity.id;
    await waitFor(() => readEntity(messiahId)?.name === 'Dune Messiah', 'agent-created entity missing from DB');
    await page.waitForSelector(`[data-testid="block-${messiahId}"]`, { timeout: 8000 });
    expect((await page.locator(`[data-testid="tag-${messiahId}"]`).textContent())?.trim() === '#book', 'agent-created block should have #book pill');
    const recent = await mcpCall('get_recent_changes', { limit: 10 });
    expect(recent.changes.some((op) => op.id === directOpId && op.status === 'reverted'), 'get_recent_changes should show the reverted op');
    expect(recent.changes.some((op) => op.action === 'create_entity' && op.actorName === 'claude' && op.status === 'applied'), 'agent create_entity op missing');
    await shot('08-document-final.png');
    return { directOpId, directSummary, messiahId };
  });

  await step('criterion 6: export whole notebook to Markdown and JSON as files', async () => {
    await page.locator('[data-testid="export-button"]').click();
    await page.waitForSelector('[data-testid="toast"]');
    const toastText = (await page.locator('[data-testid="toast"]').textContent()) ?? '';
    expect(toastText.includes('Exported Markdown and JSON'), `unexpected toast: ${toastText}`);
    const lines = toastText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const mdPath = lines.find((line) => line.endsWith('.md'));
    const jsonPath = lines.find((line) => line.endsWith('.json'));
    expect(Boolean(mdPath && jsonPath), `could not find export paths in toast: ${toastText}`);
    expect(existsSync(mdPath) && existsSync(jsonPath), 'export files were not written');
    const md = readFileSync(mdPath, 'utf8');
    const json = JSON.parse(readFileSync(jsonPath, 'utf8'));
    expect(md.includes('# Thursday, October 22') && md.includes('## Reading'), 'markdown missing page/heading');
    expect(md.includes('Dune #book') && md.includes('Dune Messiah #book'), 'markdown missing entities');
    expect(md.includes('- [x] Return the library books #task'), 'markdown missing done task');
    expect(json.format === 'endpaper-notebook' && json.version === 1, 'json header mismatch');
    const today = json.pages.find((p) => p.id === 'page-today');
    expect(today && today.blocks.some((b) => b.text === 'Dune Messiah'), 'json missing agent-created entity block');
    expect(Array.isArray(json.opLog) && json.opLog.length > 0, 'json missing opLog');
    expect(
      Array.isArray(json.savedViews) &&
        json.savedViews.some((view) => view.name === 'Ideas default' && view.tag === 'spark'),
      'json export missing savedViews',
    );
    expect(existsSync(jsonPath), 'json export missing');
    const readmeRows = raw.prepare('SELECT table_name, description FROM readme ORDER BY table_name').all();
    expect(readmeRows.length === 12, 'readme table incomplete');
    const exportedDir = path.dirname(mdPath);
    expect(exportedDir.includes('Exports'), `exports not under Exports directory: ${exportedDir}`);
    return { mdPath, jsonPath, mdLines: md.split('\n').length, jsonEntities: json.entities.length };
  });

  await step('sync: encrypted push and pull across two devices, field-level auto-merge, same-field conflict, ciphertext only on server', async () => {
    const syncData = path.join(tmp, 'sync-server.sqlite');
    const syncToken = 'e2e-sync-token';
    const server = await startSyncServer(syncData, syncToken);
    let deviceB = null;
    try {
      await page.locator('[data-testid="sync-button"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
      await page.locator('[data-testid="sync-server-url"]').fill(server.url);
      await page.locator('[data-testid="sync-notebook-id"]').fill('e2e-sync-nb');
      await page.locator('[data-testid="sync-passphrase"]').fill('correct horse battery staple');
      await page.locator('[data-testid="sync-token"]').fill(syncToken);
      await page.locator('[data-testid="sync-enable"]').click();
      await page.waitForSelector('[data-testid="sync-now"]');
      expect((await page.locator('[data-testid="sync-info-server"]').textContent())?.trim() === server.url, 'sync drawer did not show the configured server');

      const serverMeta = async () =>
        (await (await fetch(`${server.url}/v1/notebooks/e2e-sync-nb`, { headers: { authorization: `Bearer ${syncToken}` } })).json());
      await waitFor(async () => (await serverMeta()).revision === 1, 'auto-sync should push revision 1 without a manual click');
      await waitFor(async () => (await page.locator('[data-testid="sync-info-revision"]').textContent())?.trim() === '1', 'sync info did not show revision 1 after auto push');
      const firstStatus = 'auto-sync pushed revision 1';
      expect((await page.locator('[data-testid="sync-auto"]').isChecked()) === true, 'auto-sync should default to on');
      await page.locator('[data-testid="sync-auto"]').click();
      await waitFor(() => nb.getSyncConfig().autoSync === false, 'auto-sync toggle did not turn off');
      await page.locator('[data-testid="sync-close"]').click();
      const latest = await (
        await fetch(`${server.url}/v1/notebooks/e2e-sync-nb/latest`, { headers: { authorization: `Bearer ${syncToken}` } })
      ).json();
      expect(latest.revision === 1, `server revision=${latest.revision}`);
      const envelopeText = JSON.stringify(latest.envelope);
      expect(envelopeText.length > 100, 'encrypted envelope too small');
      expect(!envelopeText.includes('The Hobbit') && !envelopeText.includes('Rain all morning') && !envelopeText.includes('Tolkien'), 'server snapshot leaked plaintext');
      expect(!envelopeText.includes('"pages"'), 'server snapshot leaked plaintext JSON keys');
      expect(latest.envelope.alg === 'aes-256-gcm', 'envelope algorithm mismatch');

      deviceB = Notebook.open(path.join(tmp, 'DeviceB.sqlite'));
      deviceB.configureSync({ serverUrl: server.url, notebookId: 'e2e-sync-nb', passphrase: 'correct horse battery staple', token: syncToken });
      const bPull = await deviceB.syncNow({ force: 'pull' });
      expect(bPull.action === 'pulled', `device B pull action=${bPull.action}`);
      expect(deviceB.getEntity('book-hobbit')?.fields.status === 'Reading', 'device B did not receive the app status after pull');
      expect(deviceB.getEntity('book-hobbit')?.fields.rating === 4, 'device B did not receive the app rating after pull');
      expect(deviceB.listPages().length === 4, `device B page count=${deviceB.listPages().length}`);

      deviceB.updateEntityFields('book-hobbit', { status: 'Finished', rating: 5 });
      const bPush = await deviceB.syncNow();
      expect(bPush.action === 'pushed' && bPush.remoteRevision === 2, `device B push=${JSON.stringify(bPush)}`);
      await page.locator('[data-testid="sync-button"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
      await page.locator('[data-testid="sync-now"]').click();
      const pullStatus = await waitFor(async () => {
        const text = (await page.locator('[data-testid="sync-status"]').textContent())?.trim();
        return text && text.includes('Pulled') ? text : null;
      }, 'second app sync should pull the device B change');
      await page.locator('[data-testid="sync-close"]').click();
      await waitFor(async () => (await page.locator('[data-testid="chip-book-hobbit-status"]').textContent())?.trim() === 'Finished', 'document did not show pulled status');
      expect((await page.locator('[data-testid="chip-book-hobbit-rating"]').textContent())?.trim() === '★★★★★', 'document did not show pulled rating');

      deviceB.updateEntityFields('book-hobbit', { author: 'Frank Herbert' });
      const bPush2 = await deviceB.syncNow();
      expect(bPush2.action === 'pushed' && bPush2.remoteRevision === 3, `device B second push=${JSON.stringify(bPush2)}`);

      await page.locator('[data-testid="side-tag-book"]').click();
      await page.waitForSelector('[data-testid="table-view"]');
      await waitFor(async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === '#book', 'sync step should open the #book table');
      const authorInput = page.locator('[data-testid="table-book-hobbit-author"]');
      const ratingSelect = page.locator('[data-testid="table-book-hobbit-rating"]');
      await ratingSelect.selectOption('2');
      await waitFor(() => readEntity('book-hobbit')?.fields.rating === 2, 'local rating edit did not save');
      await page.locator('[data-testid="sync-button"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
      await page.locator('[data-testid="sync-now"]').click();
      const mergedStatus = await waitFor(async () => {
        const text = (await page.locator('[data-testid="sync-status"]').textContent())?.trim();
        return text && text.includes('Merged') ? text : null;
      }, 'sync should auto-merge edits to different fields');
      expect(readEntity('book-hobbit')?.fields.author === 'Frank Herbert', 'auto-merge did not keep the remote author');
      expect(readEntity('book-hobbit')?.fields.rating === 2, 'auto-merge did not keep the local rating');
      expect(readEntity('book-hobbit')?.fields.status === 'Finished', 'auto-merge lost the unchanged status');
      await waitFor(async () => (await authorInput.inputValue()) === 'Frank Herbert', 'table did not show the merged author');
      expect((await ratingSelect.inputValue()) === '2', 'table did not show the merged rating');
      await shot('10-sync-merged.png');
      await page.locator('[data-testid="sync-close"]').click();
      const bPullMerge = await deviceB.syncNow();
      expect(bPullMerge.action === 'pulled' && bPullMerge.remoteRevision === 4, `device B pull after merge=${JSON.stringify(bPullMerge)}`);
      const bMergedFields = deviceB.getEntity('book-hobbit')?.fields;
      expect(
        bMergedFields?.author === 'Frank Herbert' && bMergedFields?.status === 'Finished' && bMergedFields?.rating === 2,
        `device B merged fields=${JSON.stringify(bMergedFields)}`,
      );

      // Same field changed on both sides is a real conflict.
      deviceB.updateEntityFields('book-hobbit', { status: 'Reading' });
      const bPush3 = await deviceB.syncNow();
      expect(bPush3.action === 'pushed' && bPush3.remoteRevision === 5, `device B conflict push=${JSON.stringify(bPush3)}`);
      const statusSelect = page.locator('[data-testid="table-book-hobbit-status"]');
      await statusSelect.selectOption('Up next');
      await waitFor(() => readEntity('book-hobbit')?.fields.status === 'Up next', 'local status edit did not save');
      await page.locator('[data-testid="sync-button"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
      await page.locator('[data-testid="sync-now"]').click();
      const conflictStatus = await waitFor(async () => {
        const text = (await page.locator('[data-testid="sync-status"]').textContent())?.trim();
        return text && text.includes('Conflict') && text.includes('status') ? text : null;
      }, 'sync should report a conflict when both sides changed the same field');
      await shot('10-sync-conflict.png');
      await page.locator('[data-testid="sync-force-pull"]').click();
      const forcedStatus = await waitFor(async () => {
        const text = (await page.locator('[data-testid="sync-status"]').textContent())?.trim();
        return text && text.includes('Pulled') ? text : null;
      }, 'force pull should resolve the conflict');
      await page.locator('[data-testid="sync-close"]').click();
      await waitFor(() => readEntity('book-hobbit')?.fields.status === 'Reading', 'force pull did not replace local state with remote');
      const finalFields = readEntity('book-hobbit')?.fields;
      expect(finalFields?.author === 'Frank Herbert' && finalFields?.rating === 2, `final fields=${JSON.stringify(finalFields)}`);
      await waitFor(async () => (await statusSelect.inputValue()) === 'Reading', 'table did not refresh after force pull');

      // Auto-sync pull while the app stays open.
      await page.locator('[data-testid="sync-button"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
      await page.locator('[data-testid="sync-auto"]').click();
      await waitFor(() => nb.getSyncConfig().autoSync === true, 'auto-sync did not turn on');
      await page.locator('[data-testid="sync-close"]').click();
      deviceB.updateEntityFields('book-hobbit', { author: 'Auto Merge Author' });
      const bPush4 = await deviceB.syncNow();
      expect(bPush4.action === 'pushed' && bPush4.remoteRevision === 6, `device B auto pull push=${JSON.stringify(bPush4)}`);
      await waitFor(() => readEntity('book-hobbit')?.fields.author === 'Auto Merge Author', 'auto-sync did not pull the remote author', 8000);
      await waitFor(async () => (await authorInput.inputValue()) === 'Auto Merge Author', 'table did not refresh after auto-sync pull', 8000);

      // Auto-sync conflict banner, then manual resolution.
      await page.locator('[data-testid="sync-button"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
      await page.locator('[data-testid="sync-auto"]').click();
      await waitFor(() => nb.getSyncConfig().autoSync === false, 'auto-sync did not turn off before conflict check');
      await page.locator('[data-testid="sync-close"]').click();
      deviceB.updateEntityFields('book-hobbit', { rating: 3 });
      const bPush5 = await deviceB.syncNow();
      expect(bPush5.action === 'pushed' && bPush5.remoteRevision === 7, `device B auto conflict push=${JSON.stringify(bPush5)}`);
      await ratingSelect.selectOption('5');
      await waitFor(() => readEntity('book-hobbit')?.fields.rating === 5, 'local conflict rating edit did not save');
      await page.locator('[data-testid="sync-button"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
      await page.locator('[data-testid="sync-auto"]').click();
      await waitFor(() => nb.getSyncConfig().autoSync === true, 'auto-sync did not turn on for conflict check');
      await page.locator('[data-testid="sync-close"]').click();
      const banner = page.locator('[data-testid="sync-conflict-banner"]');
      await banner.waitFor({ state: 'visible', timeout: 8000 });
      const bannerText = (await banner.textContent()) ?? '';
      expect(bannerText.includes('Conflict') && bannerText.includes('rating'), `conflict banner text=${bannerText}`);
      expect((await page.locator('[data-testid="sync-button"] .sync-alert-dot').count()) === 1, 'sync button should show the conflict dot');
      expect(readEntity('book-hobbit')?.fields.rating === 5, 'auto-sync conflict should not overwrite local state');
      await shot('10b-sync-conflict-banner.png');
      await page.locator('[data-testid="sync-banner-open"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
      await page.locator('[data-testid="sync-force-pull"]').click();
      const resolvedStatus = await waitFor(async () => {
        const text = (await page.locator('[data-testid="sync-status"]').textContent())?.trim();
        return text && text.includes('Pulled') ? text : null;
      }, 'force pull from banner should resolve the auto-sync conflict');
      await waitFor(async () => (await page.locator('[data-testid="sync-conflict-banner"]').count()) === 0, 'conflict banner did not clear after resolution');
      await page.locator('[data-testid="sync-close"]').click();
      await waitFor(() => readEntity('book-hobbit')?.fields.rating === 3, 'force pull did not apply the remote rating');
      await waitFor(async () => (await ratingSelect.inputValue()) === '3', 'table did not refresh after conflict resolution');
      return {
        serverUrl: server.url,
        firstStatus,
        pullStatus,
        mergedStatus,
        conflictStatus,
        forcedStatus,
        autoPullAuthor: readEntity('book-hobbit')?.fields.author,
        autoConflictBanner: bannerText.trim(),
        resolvedStatus,
        serverRevision: 7,
      };
    } finally {
      try {
        deviceB?.close();
      } catch {}
      try {
        server.child.kill();
      } catch {}
    }
  });

  await step('accounts: real accounts UI drives registration, claims, invitations, viewer and editor access, and the last-owner guard', async () => {
    const accountsData = path.join(tmp, 'sync-accounts.sqlite');
    const server = await startSyncServer(accountsData, null, ['--accounts']);
    const notebookId = 'e2e-accounts-nb';
    const ownerName = 'e2e-owner';
    const viewerName = 'e2e-viewer';
    const ownerPassword = 'owner account pass 123';
    const viewerPassword = 'viewer account pass 456';
    const accountsPassphrase = 'accounts e2e passphrase';
    let childWindowId = null;
    let childPage = null;
    let syncDb = null;

    const accountsCall = (pathname, options = {}) => syncApiCall(server.url, pathname, options);

    const tokenFromUi = async () => {
      const value = await childPage.locator('[data-testid="session-token"]').inputValue();
      const stored = await childPage.evaluate(() => window.localStorage.getItem('endpaper.syncAccountToken'));
      expect(value.length >= 32 && value === stored, 'the session token field and localStorage should contain the same session token');
      return value;
    };

    const setChildWidth = async (width) => {
      // Windows applies a one-pixel rounding step to setContentSize. Adjust from
      // the measured inner width so the layout check really runs at 1024 or 1440.
      let requestedWidth = width - 1;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await electronApp.evaluate(({ BrowserWindow }, args) => {
          const win = BrowserWindow.fromId(args.id);
          if (!win || win.isDestroyed()) throw new Error('accounts window is gone');
          win.setContentSize(args.width, 900);
        }, { id: childWindowId, width: requestedWidth });
        await new Promise((resolve) => setTimeout(resolve, 150));
        const current = await childPage.evaluate(() => window.innerWidth);
        if (current === width) return;
        requestedWidth -= current - width;
      }
      const actual = await childPage.evaluate(() => window.innerWidth);
      expect(actual === width, `accounts window did not resize to ${width}: actual ${actual}`);
    };

    const assertLayout = async (width, label) => {
      const metrics = await childPage.evaluate(() => {
        const visible = (element) => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        };
        const elements = Array.from(document.querySelectorAll('main [data-testid], main button, main input, main select')).filter(visible);
        const outside = Array.from(new Set(elements.filter((element) => {
          const rect = element.getBoundingClientRect();
          return rect.left < -1 || rect.right > window.innerWidth + 1;
        }).map((element) => element.getAttribute('data-testid') || element.id || element.tagName)));
        return {
          width: window.innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          bodyWidth: document.body.scrollWidth,
          outside,
        };
      });
      expect(metrics.width === width, `${label} viewport width is ${metrics.width}, expected ${width}`);
      expect(metrics.documentWidth <= width + 1 && metrics.bodyWidth <= width + 1, `${label} has horizontal overflow: ${JSON.stringify(metrics)}`);
      expect(metrics.outside.length === 0, `${label} has controls outside the viewport: ${metrics.outside.join(', ')}`);
      return metrics;
    };

    try {
      const windowPromise = electronApp.waitForEvent('window');
      childWindowId = await electronApp.evaluate(({ BrowserWindow }, args) => {
        const win = new BrowserWindow({
          width: 1440,
          height: 960,
          useContentSize: true,
          show: true,
          backgroundColor: '#f3ede1',
          webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
        });
        globalThis.__endpaperAccountsWindow = win;
        win.loadURL(args.url).catch((error) => console.error(error));
        return win.id;
      }, { url: `${server.url}/ui` });
      childPage = await windowPromise;
      childPage.setDefaultTimeout(15000);
      childPage.on('pageerror', (error) => consoleErrors.push(`accounts pageerror: ${error}`));
      childPage.on('console', (message) => {
        if (message.type() !== 'error') return;
        const text = message.text();
        if (text.includes('Failed to load resource: the server responded with a status of 409 (Conflict)')) {
          expectedConsoleErrors.push(`accounts expected 409: ${text}`);
          return;
        }
        consoleErrors.push(`accounts console: ${text}`);
      });
      await childPage.waitForSelector('[data-testid="register-submit"]', { timeout: 20000 });
      await childPage.bringToFront();

      await setChildWidth(1024);
      await assertLayout(1024, 'accounts sign-in screen at 1024');
      await setChildWidth(1440);
      await assertLayout(1440, 'accounts sign-in screen at 1440');

      await childPage.locator('[data-testid="register-username"]').fill(ownerName);
      await childPage.locator('[data-testid="register-password"]').fill(ownerPassword);
      await childPage.locator('[data-testid="register-submit"]').click();
      await waitFor(
        async () => (await childPage.locator('[data-testid="signed-in-username"]').textContent())?.trim() === ownerName,
        'owner registration did not open the accounts workspace',
      );
      const ownerToken = await tokenFromUi();
      const ownerMe = await accountsCall('/api/me', { token: ownerToken });
      expect(ownerMe.status === 200 && ownerMe.body.user.username === ownerName, `owner /api/me failed: ${ownerMe.text}`);
      const ownerId = ownerMe.body.user.id;

      await childPage.locator('[data-testid="claim-notebook-id"]').fill(notebookId);
      await childPage.locator('[data-testid="claim-submit"]').click();
      await waitFor(
        async () => (await childPage.locator('[data-testid="selected-notebook-id"]').textContent())?.trim() === notebookId,
        'claim did not select the new notebook',
      );
      await childPage.locator(`[data-testid="member-row-${ownerId}"]`).waitFor();
      expect(
        (await childPage.locator(`[data-testid="member-role-${ownerId}"]`).inputValue()) === 'owner',
        'claimed notebook did not show the owner role',
      );

      await childPage.locator('[data-testid="invite-role"]').selectOption('viewer');
      await childPage.locator('[data-testid="invite-create"]').click();
      await childPage.locator('[data-testid="invite-result"]').waitFor({ state: 'visible' });
      const inviteCode = await childPage.locator('[data-testid="invite-code"]').inputValue();
      expect(inviteCode.length >= 20, `invitation code is too short: ${inviteCode}`);

      await childPage.bringToFront();
      await childPage.locator('[data-testid="invite-copy"]').click();
      await waitFor(
        async () => (await childPage.locator('[data-testid="accounts-status"]').textContent())?.includes('Invitation code copied.'),
        'copy invitation code did not report success',
      );
      const copySelection = await childPage.evaluate(() => {
        const input = document.getElementById('invite-code');
        return { value: input.value, start: input.selectionStart, end: input.selectionEnd };
      });
      expect(
        copySelection.value === inviteCode && copySelection.start === 0 && copySelection.end === inviteCode.length,
        `copy action did not leave the invitation code selected: ${JSON.stringify(copySelection)}`,
      );

      await setChildWidth(1024);
      await assertLayout(1024, 'owner workspace with invitation at 1024');
      await setChildWidth(1440);
      await assertLayout(1440, 'owner workspace with invitation at 1440');

      await childPage.locator('[data-testid="logout"]').click();
      await childPage.locator('[data-testid="register-submit"]').waitFor({ state: 'visible' });
      await waitFor(
        async () => (await childPage.evaluate(() => window.localStorage.getItem('endpaper.syncAccountToken'))) === null,
        'owner sign-out did not clear the local session token',
      );
      expect((await accountsCall('/api/me', { token: ownerToken })).status === 401, 'sign-out did not revoke the old owner session');

      await childPage.locator('[data-testid="register-username"]').fill(viewerName);
      await childPage.locator('[data-testid="register-password"]').fill(viewerPassword);
      await childPage.locator('[data-testid="register-submit"]').click();
      await waitFor(
        async () => (await childPage.locator('[data-testid="signed-in-username"]').textContent())?.trim() === viewerName,
        'viewer registration did not open the accounts workspace',
      );
      const viewerToken = await tokenFromUi();
      const viewerMe = await accountsCall('/api/me', { token: viewerToken });
      expect(viewerMe.status === 200 && viewerMe.body.user.username === viewerName, `viewer /api/me failed: ${viewerMe.text}`);
      const viewerId = viewerMe.body.user.id;

      await childPage.locator('[data-testid="invite-accept-code"]').fill(inviteCode);
      await childPage.locator('[data-testid="invite-accept-submit"]').click();
      await waitFor(
        async () => (await childPage.locator('[data-testid="selected-notebook-id"]').textContent())?.trim() === notebookId,
        'accepting the invitation did not open the notebook',
      );
      await childPage.locator(`[data-testid="member-row-${viewerId}"]`).waitFor();
      await waitFor(
        async () => (await childPage.locator(`[data-testid="member-role-${viewerId}"]`).inputValue()) === 'viewer',
        'viewer UI did not show the invited viewer role',
      );
      expect(
        (await childPage.locator(`[data-testid="member-role-${ownerId}"]`).inputValue()) === 'owner',
        'viewer UI did not show the other member as owner',
      );
      expect(
        (await childPage.locator(`[data-testid="member-save-${viewerId}"]`).count()) === 0,
        'a viewer should not see owner role-management controls',
      );

      const viewerMembership = await accountsCall('/api/me', { token: viewerToken });
      expect(
        viewerMembership.body.memberships.some((membership) => membership.notebookId === notebookId && membership.role === 'viewer'),
        `viewer membership mismatch: ${viewerMembership.text}`,
      );
      const viewerGet = await accountsCall(`/v1/notebooks/${notebookId}`, { token: viewerToken });
      expect(viewerGet.status === 200 && viewerGet.body.revision === 0, `viewer GET should succeed at revision 0: ${viewerGet.text}`);
      const accountsEnvelope = encryptSnapshot(
        nb.exportSyncSnapshot(notebookId),
        deriveSyncKey(accountsPassphrase, notebookId),
        notebookId,
      );
      const putBody = { baseRevision: 0, deviceId: 'e2e-accounts-device', envelope: accountsEnvelope };
      const viewerPut = await accountsCall(`/v1/notebooks/${notebookId}`, { method: 'PUT', token: viewerToken, body: putBody });
      expect(viewerPut.status === 403, `viewer PUT should be forbidden: ${viewerPut.text}`);
      const afterViewerPut = await accountsCall(`/v1/notebooks/${notebookId}`, { token: viewerToken });
      expect(afterViewerPut.body.revision === 0, 'viewer PUT changed the stored revision');

      await childPage.locator('[data-testid="logout"]').click();
      await childPage.locator('[data-testid="register-submit"]').waitFor({ state: 'visible' });
      await childPage.locator('[data-testid="login-username"]').fill(ownerName);
      await childPage.locator('[data-testid="login-password"]').fill(ownerPassword);
      await childPage.locator('[data-testid="login-submit"]').click();
      await waitFor(
        async () => (await childPage.locator('[data-testid="signed-in-username"]').textContent())?.trim() === ownerName,
        'owner sign-in did not open the accounts workspace',
      );
      const ownerToken2 = await tokenFromUi();
      expect(ownerToken2 !== ownerToken, 'signing in again should create a fresh session token');
      await waitFor(
        async () => (await childPage.locator('[data-testid="selected-notebook-id"]').textContent())?.trim() === notebookId,
        'signing back in did not select the owned notebook',
      );
      await waitFor(
        async () => (await childPage.locator(`[data-testid="member-role-${viewerId}"]`).inputValue()) === 'viewer',
        'owner UI did not load the viewer member after sign-in',
      );

      await childPage.locator(`[data-testid="member-role-${viewerId}"]`).selectOption('editor');
      await childPage.locator(`[data-testid="member-save-${viewerId}"]`).click();
      await waitFor(
        async () => (await childPage.locator('[data-testid="accounts-status"]').textContent())?.includes(`Saved ${viewerName} as editor.`),
        'owner role change did not report success',
      );
      await waitFor(
        async () => (await childPage.locator(`[data-testid="member-role-${viewerId}"]`).inputValue()) === 'editor',
        'owner UI did not show the promoted editor role',
      );
      const ownerMembers = await accountsCall(`/api/notebooks/${notebookId}/members`, { token: ownerToken2 });
      expect(
        ownerMembers.status === 200 && ownerMembers.body.members.find((member) => member.userId === viewerId)?.role === 'editor',
        `owner members API did not show the editor role: ${ownerMembers.text}`,
      );

      await setChildWidth(1024);
      await assertLayout(1024, 'owner workspace with two members at 1024');
      await setChildWidth(1440);
      await assertLayout(1440, 'owner workspace with two members at 1440');

      const viewerLogin = await accountsCall('/api/login', {
        method: 'POST',
        body: { username: viewerName, password: viewerPassword },
      });
      expect(viewerLogin.status === 200, `viewer API login failed: ${viewerLogin.text}`);
      const editorToken = viewerLogin.body.token;
      const editorPut = await accountsCall(`/v1/notebooks/${notebookId}`, {
        method: 'PUT',
        token: editorToken,
        body: putBody,
      });
      expect(editorPut.status === 201 && editorPut.body.revision === 1, `editor PUT should succeed: ${editorPut.text}`);
      const editorLatest = await accountsCall(`/v1/notebooks/${notebookId}/latest`, { token: editorToken });
      expect(
        editorLatest.status === 200 && editorLatest.body.revision === 1 && editorLatest.body.envelope.alg === 'aes-256-gcm',
        `editor GET of the uploaded envelope failed: ${editorLatest.text}`,
      );

      await childPage.locator(`[data-testid="member-role-${ownerId}"]`).selectOption('viewer');
      await childPage.locator(`[data-testid="member-save-${ownerId}"]`).click();
      await childPage.locator('[data-testid="accounts-error"]').waitFor({ state: 'visible' });
      const lastOwnerError = (await childPage.locator('[data-testid="accounts-error"]').textContent())?.trim() ?? '';
      expect(lastOwnerError.includes('at least one owner'), `last-owner demote error did not reach the UI: ${lastOwnerError}`);
      await waitFor(
        async () => expectedConsoleErrors.length === 1,
        `the intentional last-owner conflict should produce exactly one expected network console entry, got ${expectedConsoleErrors.length}`,
      );
      const directDemote = await accountsCall(`/api/notebooks/${notebookId}/members/${ownerId}`, {
        method: 'PATCH',
        token: ownerToken2,
        body: { role: 'viewer' },
      });
      expect(
        directDemote.status === 409 && directDemote.body.message.includes('at least one owner'),
        `last-owner demote should return 409: ${directDemote.text}`,
      );
      const ownerMembersAfter = await accountsCall(`/api/notebooks/${notebookId}/members`, { token: ownerToken2 });
      expect(
        ownerMembersAfter.body.members.find((member) => member.userId === ownerId)?.role === 'owner',
        'the last-owner guard did not leave the owner role in place',
      );

      syncDb = new DatabaseSync(accountsData);
      syncDb.exec('PRAGMA busy_timeout = 5000;');
      const memberRows = syncDb
        .prepare('SELECT user_id, role FROM notebook_members WHERE notebook_id = ? ORDER BY role')
        .all(notebookId);
      const rolesByUser = Object.fromEntries(memberRows.map((row) => [row.user_id, row.role]));
      expect(memberRows.length === 2 && rolesByUser[ownerId] === 'owner' && rolesByUser[viewerId] === 'editor', `stored membership mismatch: ${JSON.stringify(memberRows)}`);
      const invitationRows = syncDb
        .prepare('SELECT id, accepted_by, accepted_at, token_hash FROM invitations WHERE notebook_id = ?')
        .all(notebookId);
      expect(
        invitationRows.length === 1 && invitationRows[0].accepted_by === viewerId && Boolean(invitationRows[0].accepted_at),
        `stored invitation mismatch: ${JSON.stringify(invitationRows)}`,
      );
      expect(!JSON.stringify(invitationRows).includes(inviteCode), 'the plaintext invitation code was stored');
      const userRows = syncDb.prepare('SELECT username, password_hash, password_salt FROM users').all();
      expect(userRows.length === 2, `user count=${userRows.length}`);
      expect(
        userRows.every((row) => /^[0-9a-f]{128}$/.test(row.password_hash) && /^[0-9a-f]{32}$/.test(row.password_salt)),
        'password hashes or salts are not stored as expected',
      );
      const userText = JSON.stringify(userRows);
      expect(!userText.includes(ownerPassword) && !userText.includes(viewerPassword), 'a password was stored in plaintext');
      const sessionRows = syncDb.prepare('SELECT token_hash FROM sessions').all();
      const sessionText = JSON.stringify(sessionRows);
      expect(sessionRows.every((row) => /^[0-9a-f]{64}$/.test(row.token_hash)), 'session tokens are not stored as SHA-256 hashes');
      expect(
        ![ownerToken2, viewerToken, editorToken].some((token) => sessionText.includes(token)),
        'a plaintext session token was stored',
      );

      await childPage.locator(`[data-testid="member-remove-${viewerId}"]`).click();
      await waitFor(
        async () => (await childPage.locator(`[data-testid="member-row-${viewerId}"]`).count()) === 0,
        'owner removal did not clear the member row from the UI',
      );
      const remainingMembers = await accountsCall(`/api/notebooks/${notebookId}/members`, { token: ownerToken2 });
      expect(
        remainingMembers.status === 200 &&
          remainingMembers.body.members.length === 1 &&
          remainingMembers.body.members[0].userId === ownerId &&
          remainingMembers.body.members[0].role === 'owner',
        `owner UI removal did not leave only the owner: ${remainingMembers.text}`,
      );
      const removedEditorAccess = await accountsCall(`/v1/notebooks/${notebookId}`, { token: editorToken });
      expect(removedEditorAccess.status === 403, `a removed editor should lose v1 access: ${removedEditorAccess.text}`);
      const remainingRows = syncDb
        .prepare('SELECT user_id, role FROM notebook_members WHERE notebook_id = ?')
        .all(notebookId);
      expect(
        remainingRows.length === 1 && remainingRows[0].user_id === ownerId && remainingRows[0].role === 'owner',
        `owner UI removal did not persist: ${JSON.stringify(remainingRows)}`,
      );

      return {
        serverUrl: server.url,
        notebookId,
        owner: { id: ownerId, username: ownerName },
        viewer: { id: viewerId, username: viewerName },
        invitationRole: 'viewer',
        copyActionReported: true,
        copyCodeSelected: true,
        roles: { afterInvitation: 'owner/viewer', afterOwnerChange: 'owner/editor' },
        viewerGetStatus: viewerGet.status,
        viewerPutStatus: viewerPut.status,
        editorPutStatus: editorPut.status,
        editorRevision: editorPut.body.revision,
        lastOwnerUiError: lastOwnerError,
        lastOwnerApiStatus: directDemote.status,
        removedEditorUi: true,
        removedEditorV1Status: removedEditorAccess.status,
        layoutWidths: [1024, 1440],
      };
    } finally {
      try {
        if (childPage) await childPage.close();
      } catch {}
      if (childWindowId !== null) {
        try {
          await electronApp.evaluate(({ BrowserWindow }, id) => {
            const win = BrowserWindow.fromId(id);
            if (win && !win.isDestroyed()) win.close();
          }, childWindowId);
        } catch {}
      }
      try {
        syncDb?.close();
      } catch {}
      try {
        server.child.kill();
      } catch {}
    }
  });

  await step('sharing: owner share links drive Viewer and Editor sync access, landing pages, copy, revoke, and hashed storage (P2-02)', async () => {
    const sharingData = path.join(tmp, 'sync-sharing.sqlite');
    const server = await startSyncServer(sharingData, null, ['--accounts']);
    const notebookId = 'e2e-sharing-nb';
    const ownerName = 'e2e-share-owner';
    const ownerPassword = 'share owner account 123';
    const passphrase = 'sharing e2e passphrase';
    let ownerWindowId = null;
    let landingWindowId = null;
    let ownerPage = null;
    let landingPage = null;
    let syncDb = null;

    const sharingCall = (pathname, options = {}) => syncApiCall(server.url, pathname, options);

    const openChildWindow = async (url, globalName) => {
      const windowPromise = electronApp.waitForEvent('window');
      const windowId = await electronApp.evaluate(({ BrowserWindow }, args) => {
        const win = new BrowserWindow({
          width: 1440,
          height: 960,
          useContentSize: true,
          show: true,
          backgroundColor: '#f3ede1',
          webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
        });
        globalThis[args.globalName] = win;
        win.loadURL(args.url).catch((error) => console.error(error));
        return win.id;
      }, { url, globalName });
      const child = await windowPromise;
      child.setDefaultTimeout(20000);
      return { windowId, child };
    };

    const closeChildWindow = async (child, windowId) => {
      try {
        if (child && !child.isClosed()) await child.close();
      } catch {}
      if (windowId !== null) {
        try {
          await electronApp.evaluate(({ BrowserWindow }, id) => {
            const win = BrowserWindow.fromId(id);
            if (win && !win.isDestroyed()) win.close();
          }, windowId);
        } catch {}
      }
    };

    const setChildWidth = async (childPage, windowId, width, label) => {
      let requestedWidth = width - 1;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await electronApp.evaluate(({ BrowserWindow }, args) => {
          const win = BrowserWindow.fromId(args.id);
          if (!win || win.isDestroyed()) throw new Error(`${args.label} window is gone`);
          win.setContentSize(args.width, 900);
        }, { id: windowId, width: requestedWidth, label });
        await new Promise((resolve) => setTimeout(resolve, 150));
        const current = await childPage.evaluate(() => window.innerWidth);
        if (current === width) return;
        requestedWidth -= current - width;
      }
      const actual = await childPage.evaluate(() => window.innerWidth);
      expect(actual === width, `${label} window did not resize to ${width}: actual ${actual}`);
    };

    const assertChildLayout = async (childPage, width, label) => {
      const metrics = await childPage.evaluate(() => {
        const visible = (element) => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        };
        const elements = Array.from(document.querySelectorAll('main [data-testid], main button, main input, main select')).filter(visible);
        const outside = Array.from(new Set(elements.filter((element) => {
          const rect = element.getBoundingClientRect();
          return rect.left < -1 || rect.right > window.innerWidth + 1;
        }).map((element) => element.getAttribute('data-testid') || element.id || element.tagName)));
        return {
          width: window.innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          bodyWidth: document.body.scrollWidth,
          outside,
        };
      });
      expect(metrics.width === width, `${label} viewport width is ${metrics.width}, expected ${width}`);
      expect(metrics.documentWidth <= width + 1 && metrics.bodyWidth <= width + 1, `${label} has horizontal overflow: ${JSON.stringify(metrics)}`);
      expect(metrics.outside.length === 0, `${label} has controls outside the viewport: ${metrics.outside.join(', ')}`);
      return metrics;
    };

    try {
      const ownerWindow = await openChildWindow(`${server.url}/ui`, '__endpaperSharingOwnerWindow');
      ownerWindowId = ownerWindow.windowId;
      ownerPage = ownerWindow.child;
      ownerPage.on('pageerror', (error) => consoleErrors.push(`sharing owner pageerror: ${error}`));
      ownerPage.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(`sharing owner console: ${message.text()}`);
      });
      await ownerPage.waitForSelector('[data-testid="register-submit"]', { timeout: 20000 });
      await ownerPage.bringToFront();

      await ownerPage.locator('[data-testid="register-username"]').fill(ownerName);
      await ownerPage.locator('[data-testid="register-password"]').fill(ownerPassword);
      await ownerPage.locator('[data-testid="register-submit"]').click();
      await waitFor(
        async () => (await ownerPage.locator('[data-testid="signed-in-username"]').textContent())?.trim() === ownerName,
        'share owner registration did not open the accounts workspace',
      );
      const ownerToken = await ownerPage.locator('[data-testid="session-token"]').inputValue();
      expect(ownerToken.length >= 32, `owner session token is too short: ${ownerToken}`);
      const ownerMe = await sharingCall('/api/me', { token: ownerToken });
      expect(ownerMe.status === 200 && ownerMe.body.user.username === ownerName, `share owner /api/me failed: ${ownerMe.text}`);
      const ownerId = ownerMe.body.user.id;

      await ownerPage.locator('[data-testid="claim-notebook-id"]').fill(notebookId);
      await ownerPage.locator('[data-testid="claim-submit"]').click();
      await waitFor(
        async () => (await ownerPage.locator('[data-testid="selected-notebook-id"]').textContent())?.trim() === notebookId,
        'share owner claim did not select the new notebook',
      );
      await ownerPage.locator(`[data-testid="member-row-${ownerId}"]`).waitFor();
      await ownerPage.locator('[data-testid="share-links-panel"]').waitFor({ state: 'visible' });

      const ownerEnvelope = encryptSnapshot(
        nb.exportSyncSnapshot(notebookId),
        deriveSyncKey(passphrase, notebookId),
        notebookId,
      );
      const ownerPut = await sharingCall(`/v1/notebooks/${notebookId}`, {
        method: 'PUT',
        token: ownerToken,
        body: { baseRevision: 0, deviceId: 'e2e-share-owner-device', envelope: ownerEnvelope },
      });
      expect(ownerPut.status === 201 && ownerPut.body.revision === 1, `owner encrypted snapshot upload failed: ${ownerPut.text}`);

      await ownerPage.locator('[data-testid="share-link-role"]').selectOption('viewer');
      await ownerPage.locator('[data-testid="share-link-expires"]').selectOption('7');
      await ownerPage.locator('[data-testid="share-link-create"]').click();
      await ownerPage.locator('[data-testid="share-link-result"]').waitFor({ state: 'visible' });
      const viewerUrl = await ownerPage.locator('[data-testid="share-link-url"]').inputValue();
      expect(viewerUrl.startsWith(`${server.url}/share/`), `Viewer share link URL is not absolute or on the server: ${viewerUrl}`);
      const viewerToken = new URL(viewerUrl).pathname.slice('/share/'.length);
      expect(viewerToken.length >= 40, `Viewer share token is too short: ${viewerToken}`);
      const viewerRow = ownerPage.locator('[data-testid^="share-link-row-"][data-role="viewer"][data-status="active"]');
      await viewerRow.waitFor();
      const viewerRowId = (await viewerRow.getAttribute('data-testid')).slice('share-link-row-'.length);
      expect(viewerRowId.length > 8, `Viewer share link id is missing: ${viewerRowId}`);
      await waitFor(
        async () => ((await ownerPage.locator('[data-testid="accounts-status"]').textContent()) ?? '').includes('Share link created for role viewer.'),
        'Viewer share link creation did not report success',
      );
      const viewerCreatedStatus = (await ownerPage.locator('[data-testid="share-link-created-status"]').textContent()) ?? '';
      expect(
        viewerCreatedStatus.includes('Share link created for role viewer.') && viewerCreatedStatus.includes('shown only once'),
        `Viewer share link one-time status is wrong: ${viewerCreatedStatus}`,
      );

      await ownerPage.bringToFront();
      await ownerPage.locator('[data-testid="share-link-copy"]').click();
      await waitFor(async () => {
        const status = (await ownerPage.locator('[data-testid="accounts-status"]').textContent()) ?? '';
        const error = (await ownerPage.locator('[data-testid="accounts-error"]').textContent()) ?? '';
        return status.includes('Share link copied.') || error.includes('Copy failed. The value is selected');
      }, 'share link copy did not report success or select the URL as a fallback');
      const viewerCopyStatus = (await ownerPage.locator('[data-testid="accounts-status"]').textContent()) ?? '';
      const viewerCopyError = (await ownerPage.locator('[data-testid="accounts-error"]').textContent()) ?? '';
      const copySelection = await ownerPage.evaluate(() => {
        const input = document.getElementById('share-link-url');
        return { value: input.value, start: input.selectionStart, end: input.selectionEnd };
      });
      expect(
        copySelection.value === viewerUrl && copySelection.start === 0 && copySelection.end === viewerUrl.length,
        `share link copy did not leave the full URL selected: ${JSON.stringify(copySelection)}`,
      );

      await setChildWidth(ownerPage, ownerWindowId, 1024, 'share owner');
      await assertChildLayout(ownerPage, 1024, 'owner share panel with a Viewer link at 1024');
      await setChildWidth(ownerPage, ownerWindowId, 1440, 'share owner');
      await assertChildLayout(ownerPage, 1440, 'owner share panel with a Viewer link at 1440');

      const landingWindow = await openChildWindow(viewerUrl, '__endpaperSharingLandingWindow');
      landingWindowId = landingWindow.windowId;
      landingPage = landingWindow.child;
      landingPage.on('pageerror', (error) => consoleErrors.push(`sharing landing pageerror: ${error}`));
      landingPage.on('console', (message) => {
        if (message.type() !== 'error') return;
        const text = message.text();
        if (/status of 410\b/i.test(text) || /410 \(Gone\)/i.test(text)) {
          expectedConsoleErrors.push(`sharing expected 410: ${text}`);
          return;
        }
        consoleErrors.push(`sharing landing console: ${text}`);
      });
      await landingPage.waitForSelector('[data-testid="share-landing"]', { timeout: 20000 });
      expect(
        ((await landingPage.locator('[data-testid="share-role"]').textContent()) ?? '').trim() === 'Viewer: read-only',
        `Viewer landing role mismatch: ${await landingPage.locator('[data-testid="share-role"]').textContent()}`,
      );
      expect(
        ((await landingPage.locator('[data-testid="share-notebook-id"]').textContent()) ?? '').trim() === notebookId,
        `Viewer landing notebook id mismatch: ${await landingPage.locator('[data-testid="share-notebook-id"]').textContent()}`,
      );
      expect(
        (await landingPage.locator('[data-testid="share-token-value"]').inputValue()) === viewerToken,
        'Viewer landing page did not show the share token',
      );
      expect(
        ((await landingPage.locator('[data-testid="share-server-url"]').textContent()) ?? '').trim() === server.url,
        `Viewer landing server URL mismatch: ${await landingPage.locator('[data-testid="share-server-url"]').textContent()}`,
      );
      const viewerExpiresAt = await landingPage.locator('[data-testid="share-expires"]').getAttribute('data-expires');
      expect(
        Boolean(viewerExpiresAt) && Date.parse(viewerExpiresAt) - Date.now() > 6 * 24 * 60 * 60 * 1000,
        `Viewer landing expiry is missing or too soon: ${viewerExpiresAt}`,
      );
      expect(
        ((await landingPage.locator('[data-testid="share-expires"]').textContent()) ?? '').trim().startsWith('Expires '),
        'Viewer landing page did not format its expiry',
      );
      const instructions = await landingPage.locator('[data-testid="share-instructions"]').innerText();
      expect(
        instructions.includes('Sync drawer') && instructions.includes('Bearer token') && instructions.includes('shared out of band'),
        `Viewer landing setup instructions are incomplete: ${instructions}`,
      );
      const viewerLandingText = await landingPage.locator('body').innerText();
      expect(!viewerLandingText.includes(passphrase), 'Viewer landing page leaked the notebook passphrase');
      expect(!viewerLandingText.includes('The Hobbit'), 'Viewer landing page leaked notebook plaintext');

      await landingPage.bringToFront();
      await landingPage.locator('[data-testid="share-token-copy"]').click();
      await waitFor(async () => {
        const status = (await landingPage.locator('[data-testid="share-copy-status"]').textContent()) ?? '';
        return status.includes('Share token copied.') || status.includes('Copy failed. The token is selected');
      }, 'landing share token copy did not report success or select the token as a fallback');
      const landingCopySelection = await landingPage.evaluate(() => {
        const input = document.getElementById('share-token-value');
        return { value: input.value, start: input.selectionStart, end: input.selectionEnd };
      });
      expect(
        landingCopySelection.value === viewerToken &&
          landingCopySelection.start === 0 &&
          landingCopySelection.end === viewerToken.length,
        `landing token copy did not select the full token: ${JSON.stringify(landingCopySelection)}`,
      );

      const viewerMeta = await sharingCall(`/v1/notebooks/${notebookId}`, { token: viewerToken });
      expect(viewerMeta.status === 200 && viewerMeta.body.revision === 1, `Viewer share GET metadata failed: ${viewerMeta.text}`);
      const viewerLatest = await sharingCall(`/v1/notebooks/${notebookId}/latest`, { token: viewerToken });
      expect(
        viewerLatest.status === 200 && JSON.stringify(viewerLatest.body.envelope) === JSON.stringify(ownerEnvelope),
        `Viewer share GET latest did not return the owner's real encrypted envelope: ${viewerLatest.text}`,
      );
      const viewerPut = await sharingCall(`/v1/notebooks/${notebookId}`, {
        method: 'PUT',
        token: viewerToken,
        body: { baseRevision: 1, deviceId: 'e2e-share-viewer-device', envelope: ownerEnvelope },
      });
      expect(viewerPut.status === 403, `Viewer share token PUT should be forbidden: ${viewerPut.text}`);
      expect(
        (await sharingCall(`/v1/notebooks/${notebookId}`, { token: viewerToken })).body.revision === 1,
        'Viewer share token PUT changed the stored revision',
      );
      const viewerApiMe = await sharingCall('/api/me', { token: viewerToken });
      expect(viewerApiMe.status === 401, `share token must not be accepted by /api/me: ${viewerApiMe.text}`);

      await ownerPage.bringToFront();
      await ownerPage.locator('[data-testid="share-link-role"]').selectOption('editor');
      await ownerPage.locator('[data-testid="share-link-expires"]').selectOption('1');
      await ownerPage.locator('[data-testid="share-link-create"]').click();
      const editorUrl = await waitFor(async () => {
        const value = await ownerPage.locator('[data-testid="share-link-url"]').inputValue().catch(() => '');
        return value && value !== viewerUrl && value.startsWith(`${server.url}/share/`) ? value : null;
      }, 'Editor share link did not appear after creation');
      await waitFor(
        async () => ((await ownerPage.locator('[data-testid="accounts-status"]').textContent()) ?? '').includes('Share link created for role editor.'),
        'Editor share link creation did not report success',
      );
      const editorToken = new URL(editorUrl).pathname.slice('/share/'.length);
      expect(editorToken.length >= 40 && editorToken !== viewerToken, `Editor share token is missing or repeated: ${editorToken}`);
      await waitFor(
        async () => (await ownerPage.locator('[data-testid^="share-link-row-"]').count()) === 2,
        'share link list did not refresh to two links',
      );
      const editorRow = ownerPage.locator('[data-testid^="share-link-row-"][data-role="editor"][data-status="active"]');
      await editorRow.waitFor();
      const editorRowId = (await editorRow.getAttribute('data-testid')).slice('share-link-row-'.length);
      expect(editorRowId !== viewerRowId, 'Viewer and Editor share links reused the same id');
      const listUiText = await ownerPage.locator('[data-testid="share-link-list"]').innerText();
      expect(
        !listUiText.includes(viewerToken) && !listUiText.includes(editorToken),
        'the UI share link list exposed a plaintext token',
      );
      expect(
        listUiText.includes('Viewer: read-only') && listUiText.includes('Editor: can edit') && listUiText.includes('active'),
        `the UI share link list is missing roles or statuses: ${listUiText}`,
      );

      const ownerList = await sharingCall(`/api/notebooks/${notebookId}/share-links`, { token: ownerToken });
      expect(ownerList.status === 200 && ownerList.body.links.length === 2, `owner share link list failed: ${ownerList.text}`);
      const listedRoles = ownerList.body.links.map((link) => link.role).sort().join(',');
      expect(listedRoles === 'editor,viewer', `owner share link list has wrong roles: ${ownerList.text}`);
      expect(
        ownerList.body.links.every((link) => !('token' in link) && !('tokenHash' in link) && !('url' in link)),
        `owner share link list exposed token material: ${ownerList.text}`,
      );
      expect(
        !ownerList.text.includes(viewerToken) && !ownerList.text.includes(editorToken),
        'owner share link API exposed a plaintext token',
      );

      await setChildWidth(ownerPage, ownerWindowId, 1024, 'share owner');
      await assertChildLayout(ownerPage, 1024, 'owner share panel with two links at 1024');
      await setChildWidth(ownerPage, ownerWindowId, 1440, 'share owner');
      await assertChildLayout(ownerPage, 1440, 'owner share panel with two links at 1440');

      const editorEnvelope = encryptSnapshot(
        nb.exportSyncSnapshot(notebookId),
        deriveSyncKey(passphrase, notebookId),
        notebookId,
      );
      const editorPut = await sharingCall(`/v1/notebooks/${notebookId}`, {
        method: 'PUT',
        token: editorToken,
        body: { baseRevision: 1, deviceId: 'e2e-share-editor-device', envelope: editorEnvelope },
      });
      expect(
        editorPut.status === 200 && editorPut.body.revision === 2,
        `Editor share token PUT should store revision 2: ${editorPut.text}`,
      );
      const editorLatest = await sharingCall(`/v1/notebooks/${notebookId}/latest`, { token: editorToken });
      expect(
        editorLatest.status === 200 &&
          editorLatest.body.revision === 2 &&
          JSON.stringify(editorLatest.body.envelope) === JSON.stringify(editorEnvelope),
        `Editor share token did not read back its encrypted envelope: ${editorLatest.text}`,
      );
      expect(
        (await sharingCall(`/v1/notebooks/${notebookId}/latest`, { token: viewerToken })).body.revision === 2,
        'Viewer share token did not see the later Editor revision',
      );

      syncDb = new DatabaseSync(sharingData);
      syncDb.exec('PRAGMA busy_timeout = 5000;');
      const shareRows = syncDb
        .prepare(
          'SELECT id, notebook_id, role, token_hash, created_by, created_at, expires_at, revoked_at FROM share_links WHERE notebook_id = ? ORDER BY created_at, id',
        )
        .all(notebookId);
      expect(shareRows.length === 2, `share_links row count=${shareRows.length}`);
      const viewerRowDb = shareRows.find((row) => row.id === viewerRowId);
      const editorRowDb = shareRows.find((row) => row.id === editorRowId);
      expect(Boolean(viewerRowDb && editorRowDb), `stored share link ids mismatch: ${JSON.stringify(shareRows)}`);
      expect(
        viewerRowDb.role === 'viewer' &&
          editorRowDb.role === 'editor' &&
          viewerRowDb.notebook_id === notebookId &&
          editorRowDb.notebook_id === notebookId,
        `stored share link roles mismatch: ${JSON.stringify(shareRows)}`,
      );
      expect(
        viewerRowDb.token_hash === sha256(viewerToken) && editorRowDb.token_hash === sha256(editorToken),
        'share_links did not store the SHA-256 hashes of the two tokens',
      );
      expect(
        shareRows.every((row) => /^[0-9a-f]{64}$/.test(row.token_hash)),
        'share token hashes are not 64-character hex strings',
      );
      expect(
        shareRows.every((row) => row.created_by === ownerId),
        `share link creator mismatch: ${JSON.stringify(shareRows)}`,
      );
      expect(Boolean(viewerRowDb.expires_at && editorRowDb.expires_at), 'created share links should have expiries');
      expect(shareRows.every((row) => row.revoked_at === null), 'new share links should not be revoked');
      const shareRowsText = JSON.stringify(shareRows);
      expect(
        !shareRowsText.includes(viewerToken) && !shareRowsText.includes(editorToken),
        'share_links stored a plaintext token',
      );

      await ownerPage.bringToFront();
      await ownerPage.locator(`[data-testid="share-link-revoke-${editorRowId}"]`).click();
      await waitFor(
        async () => (await ownerPage.locator(`[data-testid="share-link-row-${editorRowId}"]`).getAttribute('data-status')) === 'revoked',
        'revoking the Editor link did not refresh its list row to revoked',
      );
      await waitFor(
        async () => ((await ownerPage.locator('[data-testid="accounts-status"]').textContent()) ?? '').includes('Revoked the editor share link.'),
        'Editor share link revocation did not report success',
      );
      expect(
        (await ownerPage.locator(`[data-testid="share-link-revoke-${editorRowId}"]`).count()) === 0,
        'a revoked share link still shows a Revoke button',
      );
      expect(
        (await ownerPage.locator(`[data-testid="share-link-row-${viewerRowId}"]`).getAttribute('data-status')) === 'active',
        'revoking the Editor link changed the Viewer link status',
      );

      const revokedMeta = await sharingCall(`/v1/notebooks/${notebookId}`, { token: editorToken });
      expect(revokedMeta.status === 401, `revoked Editor share token should get 401: ${revokedMeta.text}`);
      const revokedLatest = await sharingCall(`/v1/notebooks/${notebookId}/latest`, { token: editorToken });
      expect(revokedLatest.status === 401, `revoked Editor share token latest should get 401: ${revokedLatest.text}`);
      const viewerAfterRevoke = await sharingCall(`/v1/notebooks/${notebookId}/latest`, { token: viewerToken });
      expect(
        viewerAfterRevoke.status === 200 && viewerAfterRevoke.body.revision === 2,
        'revoking the Editor link should leave the active Viewer link working',
      );

      const revokedLanding = await sharingCall(new URL(editorUrl).pathname);
      expect(
        revokedLanding.status === 410 &&
          revokedLanding.text.includes('data-testid="share-unavailable"') &&
          revokedLanding.text.includes('data-reason="revoked"') &&
          !revokedLanding.text.includes(editorToken),
        `revoked share landing response is wrong: status=${revokedLanding.status}`,
      );
      await landingPage.bringToFront();
      const revokedNavigation = await landingPage.goto(editorUrl, { waitUntil: 'load', timeout: 30000 });
      expect(
        Boolean(revokedNavigation) && revokedNavigation.status() === 410,
        `revoked share landing navigation status=${revokedNavigation ? revokedNavigation.status() : 'none'}`,
      );
      await landingPage.waitForSelector('[data-testid="share-unavailable"]', { timeout: 20000 });
      expect(
        (await landingPage.locator('[data-testid="share-unavailable"]').getAttribute('data-reason')) === 'revoked',
        'revoked share landing page did not mark the revoked reason',
      );
      const revokedLandingText = await landingPage.locator('body').innerText();
      expect(revokedLandingText.includes('revoked'), `revoked share landing page has unclear copy: ${revokedLandingText}`);
      expect((await landingPage.locator('[data-testid="share-expired"]').count()) === 1, 'revoked share landing page is missing its unavailable marker');
      expect(!revokedLandingText.includes(editorToken), 'revoked share landing page exposed its token');

      const finalList = await sharingCall(`/api/notebooks/${notebookId}/share-links`, { token: ownerToken });
      expect(finalList.status === 200 && finalList.body.links.length === 2, `final share link list failed: ${finalList.text}`);
      const revokedSummary = finalList.body.links.find((link) => link.id === editorRowId);
      const activeSummary = finalList.body.links.find((link) => link.id === viewerRowId);
      expect(revokedSummary?.status === 'revoked' && Boolean(revokedSummary.revokedAt), `revoked summary mismatch: ${finalList.text}`);
      expect(activeSummary?.status === 'active' && activeSummary.revokedAt === null, `active summary mismatch: ${finalList.text}`);
      const finalEditorRow = syncDb.prepare('SELECT revoked_at FROM share_links WHERE id = ?').get(editorRowId);
      expect(Boolean(finalEditorRow?.revoked_at), 'share_links did not persist revoked_at for the revoked Editor link');

      return {
        serverUrl: server.url,
        notebookId,
        owner: { id: ownerId, username: ownerName },
        links: 2,
        viewer: {
          id: viewerRowId,
          role: 'viewer',
          getStatus: viewerMeta.status,
          latestRevision: viewerLatest.body.revision,
          putStatus: viewerPut.status,
          apiMeStatus: viewerApiMe.status,
        },
        editor: {
          id: editorRowId,
          role: 'editor',
          putStatus: editorPut.status,
          latestRevision: editorLatest.body.revision,
          revokedTokenStatus: revokedMeta.status,
          revokedLandingStatus: revokedNavigation.status(),
        },
        landingWindow: true,
        landingShowedRoleNotebookToken: true,
        instructionsVerified: true,
        copyReported: viewerCopyStatus.includes('Share link copied.') || viewerCopyError.includes('Copy failed.'),
        tokenHashesAtRest: true,
        revokedThroughUi: true,
        layoutWidths: [1024, 1440],
      };
    } finally {
      await closeChildWindow(landingPage, landingWindowId);
      await closeChildWindow(ownerPage, ownerWindowId);
      try {
        syncDb?.close();
      } catch {}
      try {
        server.child.kill();
      } catch {}
    }
  });

  await step('comments + live sync: two accounts share comments and field edits through authenticated SSE without server plaintext (P2-03)', async () => {
    const liveData = path.join(tmp, 'sync-live.sqlite');
    const server = await startSyncServer(liveData, null, ['--accounts']);
    const notebookId = 'e2e-live-nb';
    const passphrase = 'live collaboration passphrase';
    const accountPassword = 'live account password 123';
    const suffix = Date.now().toString(36);
    const liveAuthor = `Live coauthor ${suffix}`;
    const editorComment = `Editor live comment ${suffix}`;
    const editorComment2 = `Editor follow-up comment ${suffix}`;
    const ownerComment = `Owner live comment ${suffix}`;
    const ownerBlockText = `Owner live block ${suffix}`;
    let deviceB = null;
    let sseController = null;
    let sseReader = null;
    let sseText = '';
    let sseLoop = null;
    let originalViewport = null;
    let evidence = null;

    try {
      const liveCall = (pathname, options = {}) => syncApiCall(server.url, pathname, options);
      const register = async (username) => {
        const res = await liveCall('/api/register', { method: 'POST', body: { username, password: accountPassword } });
        expect(res.status === 201 && res.body?.token, `live register ${username} failed: ${res.text}`);
        return res.body;
      };
      const owner = await register('e2e-live-owner');
      const editor = await register('e2e-live-editor');
      const claim = await liveCall(`/api/notebooks/${notebookId}/claim`, { method: 'POST', token: owner.token });
      expect(claim.status === 201 && claim.body.role === 'owner', `live owner claim failed: ${claim.text}`);
      const invite = await liveCall(`/api/notebooks/${notebookId}/invitations`, { method: 'POST', token: owner.token, body: { role: 'editor' } });
      expect(invite.status === 201 && invite.body?.code, `live editor invitation failed: ${invite.text}`);
      const accepted = await liveCall(`/api/invitations/${invite.body.code}/accept`, { method: 'POST', token: editor.token });
      expect(accepted.status === 200 && accepted.body.role === 'editor', `live invitation accept failed: ${accepted.text}`);

      // Configure the main app's existing notebook with owner A's session token.
      await page.locator('[data-testid="sync-button"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
      if ((await page.locator('[data-testid="sync-disable"]').count()) > 0) {
        await page.locator('[data-testid="sync-disable"]').click();
        await page.waitForSelector('[data-testid="sync-enable"]');
      }
      await page.locator('[data-testid="sync-server-url"]').fill(server.url);
      await page.locator('[data-testid="sync-notebook-id"]').fill(notebookId);
      await page.locator('[data-testid="sync-passphrase"]').fill(passphrase);
      await page.locator('[data-testid="sync-token"]').fill(owner.token);
      await page.locator('[data-testid="sync-enable"]').click();
      await page.waitForSelector('[data-testid="sync-now"]');
      await waitFor(async () => {
        const meta = await liveCall(`/v1/notebooks/${notebookId}`, { token: owner.token });
        return meta.status === 200 && meta.body.revision === 1;
      }, 'auto-sync did not push the main notebook as live revision 1');
      await page.locator('[data-testid="sync-close"]').click();

      // Device B is a second Notebook with the same notebook id and passphrase, using B's editor session token.
      deviceB = Notebook.open(path.join(tmp, 'LiveDeviceB.sqlite'));
      deviceB.configureSync({ serverUrl: server.url, notebookId, passphrase, token: editor.token });
      const bFirst = await deviceB.syncNow();
      expect(bFirst.action === 'conflict', `fresh live device B should conflict with seed state: ${JSON.stringify(bFirst)}`);
      const bPull = await deviceB.syncNow({ force: 'pull' });
      expect(bPull.action === 'pulled' && bPull.remoteRevision === 1, `device B pull failed: ${JSON.stringify(bPull)}`);

      // Raise the timer so only an SSE-triggered sync can update the app within the assertion window.
      await electronApp.evaluate((_, value) => {
        process.env.ENDPAPER_SYNC_INTERVAL_MS = value;
      }, '60000');
      await page.reload();
      await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
      await waitFor(
        async () => (await page.evaluate(() => window.endpaper.getInfo())).syncIntervalMs === 60000,
        'sync interval was not raised to 60000 ms before the SSE-only check',
      );
      await waitFor(async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22', 'reload did not open page-today');
      const timerStartedAt = Date.now();

      await page.locator('[data-testid="sync-button"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
      await waitFor(async () => (await page.locator('[data-testid="live-sync-status"]').getAttribute('data-state')) === 'live', 'live watcher did not report live after reload');
      expect(((await page.locator('[data-testid="live-sync-status"]').textContent()) ?? '').includes('Live updates connected'), 'live status copy is missing');
      await page.locator('[data-testid="sync-close"]').click();

      // Comments panel: empty at first, Chinese copy, then back to English.
      await page.locator('[data-testid="comments-toggle"]').click();
      await page.waitForSelector('[data-testid="comments-panel"]');
      await page.locator('[data-testid="comment-empty"]').waitFor();
      expect((await page.locator('[data-testid="comments-count"]').textContent())?.trim() === '0', 'comments count should start at 0');
      await page.locator('[data-testid="comment-submit"]').click();
      await waitFor(async () => (await page.locator('[data-testid="comment-error"]').textContent())?.trim() === 'Write a comment first.', 'empty comment did not show the localized error');
      await setLanguagePreference('zh');
      await waitFor(async () => ((await page.locator('[data-testid="comments-toggle"]').textContent()) ?? '').includes('评论'), 'comments toggle did not switch to Chinese');
      expect(((await page.locator('[data-testid="comment-submit"]').textContent()) ?? '').trim() === '发表评论', 'comment submit copy did not switch to Chinese');
      expect((await page.locator('[data-testid="comment-input"]').getAttribute('placeholder')) === '写下评论…', 'comment placeholder did not switch to Chinese');
      await setLanguagePreference('en');
      await waitFor(async () => ((await page.locator('[data-testid="comments-toggle"]').textContent()) ?? '').includes('Comments'), 'comments toggle did not switch back to English');
      await page.locator('[data-testid="page-title"]').click();

      // Renderer listener evidence, including unsubscribe behavior.
      await page.evaluate(() => {
        window.__endpaperLiveRevisions = [];
        window.__endpaperLiveUnsubscribed = [];
        window.endpaper.onSyncRevision((revision) => window.__endpaperLiveRevisions.push(revision));
        const off = window.endpaper.onSyncRevision((revision) => window.__endpaperLiveUnsubscribed.push(revision));
        off();
      });

      // A raw encrypted-stream subscriber verifies event payloads and later plaintext absence.
      sseController = new AbortController();
      const sseResponse = await fetch(`${server.url}/v1/notebooks/${notebookId}/events`, {
        headers: { accept: 'text/event-stream', authorization: `Bearer ${editor.token}` },
        signal: sseController.signal,
      });
      expect(sseResponse.status === 200 && (sseResponse.headers.get('content-type') ?? '').includes('text/event-stream'), 'editor SSE stream did not open');
      sseReader = sseResponse.body.getReader();
      const sseDecoder = new TextDecoder();
      sseLoop = (async () => {
        try {
          for (;;) {
            const { value, done } = await sseReader.read();
            if (done) break;
            sseText += sseDecoder.decode(value, { stream: true });
          }
        } catch {
          // The controller aborts this loop during cleanup.
        }
      })();
      await waitFor(() => sseText.includes('data: {"revision":1}'), 'raw SSE stream did not receive the initial revision');

      // Device B edits an entity field and adds a comment, then pushes.
      const fieldResult = deviceB.updateEntityFields('book-hobbit', { author: liveAuthor });
      expect(fieldResult.status === 'applied', 'device B field edit did not apply');
      const bComment = deviceB.addComment('page-today', editorComment, 'Editor B');
      const pushedAt = Date.now();
      const bPush = await deviceB.syncNow();
      expect(bPush.action === 'pushed' && bPush.remoteRevision === 2, `device B live push failed: ${JSON.stringify(bPush)}`);
      expect(bComment.author === 'Editor B' && bComment.body === editorComment, 'device B comment shape is wrong');

      await waitFor(async () => (await page.locator(`[data-testid="comment-body-${bComment.id}"]`).textContent())?.trim() === editorComment, 'SSE-driven pull did not show the device B comment without Sync now', 10000);
      const commentNoticeMs = Date.now() - pushedAt;
      await waitFor(async () => (await page.locator('[data-testid="chip-book-hobbit-author"]').textContent())?.trim() === liveAuthor, 'SSE-driven pull did not show the device B field edit', 10000);
      const fieldNoticeMs = Date.now() - pushedAt;
      await waitFor(async () => (await page.locator('[data-testid="comments-count"]').textContent())?.trim() === '1', 'comment count did not update after the SSE pull');
      expect((await page.locator(`[data-testid="comment-author-${bComment.id}"]`).textContent())?.trim() === 'Editor B', 'synced comment author is wrong');
      expect((await page.locator(`[data-testid="comment-time-${bComment.id}"]`).getAttribute('datetime')) === bComment.createdAt, 'synced comment time is wrong');
      expect(commentNoticeMs < 10000 && fieldNoticeMs < 10000 && Date.now() - timerStartedAt < 59000, `the SSE-only timing is inconclusive: comment ${commentNoticeMs} ms, field ${fieldNoticeMs} ms, since timer start ${Date.now() - timerStartedAt} ms`);
      await waitFor(async () => await page.evaluate(() => window.__endpaperLiveRevisions.includes(2)), 'renderer onSyncRevision did not receive revision 2', 5000);
      expect((await page.evaluate(() => window.__endpaperLiveUnsubscribed.length)) === 0, 'onSyncRevision unsubscribe did not remove its listener');
      await waitFor(() => sseText.includes('data: {"revision":2}'), 'raw SSE stream did not receive revision 2');

      // The comments panel fits both required widths.
      originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      for (const width of [1024, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === width, `window did not resize to ${width}px for comments`);
        await page.waitForTimeout(100);
        const metrics = await page.evaluate(() => {
          const panel = document.querySelector('[data-testid="comments-panel"]')?.getBoundingClientRect() ?? null;
          const toggle = document.querySelector('[data-testid="comments-toggle"]')?.getBoundingClientRect() ?? null;
          return {
            width: window.innerWidth,
            documentWidth: document.documentElement.scrollWidth,
            panel: panel ? { left: panel.left, right: panel.right, width: panel.width } : null,
            toggle: toggle ? { left: toggle.left, right: toggle.right, width: toggle.width } : null,
          };
        });
        expect(metrics.width === width, `comments viewport width ${metrics.width}, expected ${width}`);
        expect(metrics.documentWidth <= width + 1, `comments panel scrolls the page sideways at ${width}px: ${JSON.stringify(metrics)}`);
        expect(metrics.panel && metrics.panel.left >= -1 && metrics.panel.right <= width + 1 && metrics.panel.width > 200, `comments panel leaves the viewport at ${width}px: ${JSON.stringify(metrics.panel)}`);
        expect(metrics.toggle && metrics.toggle.left >= -1 && metrics.toggle.right <= width + 1, `comments toggle leaves the viewport at ${width}px: ${JSON.stringify(metrics.toggle)}`);
        for (const testId of ['comment-input', 'comment-submit', 'comment-list']) {
          expect(await page.locator(`[data-testid="${testId}"]`).isVisible(), `comment control ${testId} is not visible at ${width}px`);
        }
        await shot(`12-live-comments-${width}.png`);
      }
      await page.setViewportSize(originalViewport);
      await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width, 'window did not return to its original width after comments layout checks');

      // Electron A adds a comment through the UI, then pushes it with Sync now.
      await page.locator('[data-testid="comment-input"]').fill(ownerComment);
      await page.locator('[data-testid="comment-submit"]').click();
      await page.locator('.comment-body').filter({ hasText: ownerComment }).waitFor({ state: 'visible' });
      await waitFor(() => nb.listComments('page-today').some((comment) => comment.body === ownerComment), 'owner comment was not stored');
      const ownerCommentRecord = nb.listComments('page-today').find((comment) => comment.body === ownerComment);
      expect(ownerCommentRecord?.author === 'You', 'locally added comment should have author You');
      expect((await page.locator('[data-testid="comment-input"]').inputValue()) === '', 'comment input was not cleared after post');
      expect((await page.locator('[data-testid="comments-count"]').textContent())?.trim() === '2', 'comment count did not reach 2 after local add');
      const ownerAddOp = nb.listOps(20).find((op) => op.action === 'add_comment' && op.newValue?.body === ownerComment);
      expect(Boolean(ownerAddOp && ownerAddOp.targetId === 'page-today'), 'owner comment did not write an add_comment op targeting page-today');

      await page.locator('[data-testid="sync-button"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
      await page.locator('[data-testid="sync-now"]').click();
      await waitFor(async () => {
        const text = (await page.locator('[data-testid="sync-status"]').textContent())?.trim();
        return text && text.includes('Pushed') ? text : null;
      }, 'manual sync did not push the owner comment');
      await page.locator('[data-testid="sync-close"]').click();
      const bPullOwner = await deviceB.syncNow();
      expect(bPullOwner.action === 'pulled' && bPullOwner.remoteRevision === 3, `device B did not pull the owner comment: ${JSON.stringify(bPullOwner)}`);
      expect(deviceB.listComments('page-today').some((comment) => comment.id === ownerCommentRecord.id && comment.body === ownerComment && comment.author === 'You'), 'device B did not see the owner comment');
      expect(deviceB.getEntity('book-hobbit')?.fields.author === liveAuthor, 'device B lost the live author field');

      // Edit safety: keep the editor focused and typing while B pushes another revision.
      await page.locator('[data-testid="add-block"]').click();
      await page.waitForSelector('.endpaper-editor.ProseMirror-focused');
      await page.waitForTimeout(150);
      await page.keyboard.type(ownerBlockText, { delay: 5 });
      await waitFor(() => nb.getPage('page-today').blocks.some((block) => block.text === ownerBlockText), 'owner editor text did not save locally');
      const bComment2 = deviceB.addComment('page-today', editorComment2, 'Editor B');
      const bPush2 = await deviceB.syncNow();
      expect(bPush2.action === 'pushed' && bPush2.remoteRevision === 4, `device B follow-up push failed: ${JSON.stringify(bPush2)}`);
      await waitFor(async () => await page.evaluate(() => window.__endpaperLiveRevisions.includes(4)), 'watcher did not deliver revision 4 while the editor was focused', 5000);
      await page.waitForTimeout(600);
      expect((await page.locator(`[data-testid="comment-body-${bComment2.id}"]`).count()) === 0, 'a remote revision replaced the document while the editor had focus');
      expect((await page.locator('.endpaper-editor').innerText()).includes(ownerBlockText), 'the focused editor lost its text');

      // Losing focus flushes the pending notification; the local block and remote comment merge and push.
      await page.locator('[data-testid="page-title"]').click();
      await waitFor(async () => (await page.locator(`[data-testid="comment-body-${bComment2.id}"]`).textContent())?.trim() === editorComment2, 'queued live pull did not run after the editor lost focus', 10000);
      await waitFor(async () => (await liveCall(`/v1/notebooks/${notebookId}`, { token: owner.token })).body.revision === 5, 'the deferred live sync did not merge and push revision 5', 10000);
      expect((await page.locator('[data-testid="comments-count"]').textContent())?.trim() === '3', 'comment count did not reach 3 after the merged pull');
      expect((await page.locator('.endpaper-editor').innerText()).includes(ownerBlockText), 'the merged page lost the owner block');
      const bFinalPull = await deviceB.syncNow();
      expect(bFinalPull.action === 'pulled' && bFinalPull.remoteRevision === 5, `device B did not pull the merged revision 5: ${JSON.stringify(bFinalPull)}`);
      expect(deviceB.getPage('page-today').blocks.some((block) => block.text === ownerBlockText), 'device B did not receive the owner block');
      expect(deviceB.listComments('page-today').some((comment) => comment.id === ownerCommentRecord.id), 'device B did not keep the owner comment after merge');
      expect(deviceB.listComments('page-today').some((comment) => comment.id === bComment2.id && comment.author === 'Editor B'), 'device B lost its own follow-up comment');

      // SSE payload and server storage never carry notebook plaintext.
      await waitFor(() => sseText.includes('data: {"revision":5}'), 'raw SSE stream did not receive revision 5');
      const sseData = sseText.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice('data: '.length)));
      expect(sseData.length >= 5, `raw SSE stream had only ${sseData.length} data frames`);
      expect(sseData.every((payload) => payload && Object.keys(payload).length === 1 && Object.prototype.hasOwnProperty.call(payload, 'revision') && Number.isInteger(payload.revision)), `SSE data lines carried more than a revision: ${JSON.stringify(sseData)}`);
      expect(sseText.split('\n').filter((line) => line.startsWith('event:')).every((line) => line === 'event: revision'), 'SSE stream had a non-revision event type');
      for (const secret of [liveAuthor, editorComment, editorComment2, ownerComment, ownerBlockText]) {
        expect(!sseText.includes(secret), `SSE stream leaked notebook plaintext: ${secret}`);
      }
      expect(!sseText.includes('envelope') && !sseText.includes('aes-256-gcm'), 'SSE stream leaked envelope fields');
      const serverRaw = Buffer.concat(
        [liveData, `${liveData}-wal`, `${liveData}-shm`].filter((file) => existsSync(file)).map((file) => readFileSync(file)),
      ).toString('latin1');
      for (const secret of [liveAuthor, editorComment, editorComment2, ownerComment, ownerBlockText]) {
        expect(!serverRaw.includes(secret), `server SQLite bytes leaked notebook plaintext: ${secret}`);
      }
      const latestResponse = await liveCall(`/v1/notebooks/${notebookId}/latest`, { token: owner.token });
      expect(latestResponse.status === 200 && latestResponse.body.revision === 5, `final encrypted snapshot metadata is wrong: ${latestResponse.text.slice(0, 200)}`);
      expect(!latestResponse.text.includes(editorComment) && !latestResponse.text.includes(ownerComment) && !latestResponse.text.includes(liveAuthor), 'encrypted snapshot response leaked plaintext');

      evidence = {
        users: { owner: owner.user.id, editor: editor.user.id, editorRole: 'editor' },
        liveTimerMs: 60000,
        commentNoticeMs,
        fieldNoticeMs,
        rendererRevisions: await page.evaluate(() => window.__endpaperLiveRevisions),
        sseFrames: sseData.map((payload) => payload.revision),
        sseOnlyRevision: true,
        commentCount: nb.listComments('page-today').length,
        mergeRevision: 5,
        layoutWidths: [1024, 1440],
        serverPlaintextLeaked: false,
        ownerCommentPushedWithManualSync: true,
        deferredPullRespectedEditorFocus: true,
      };
    } finally {
      try { sseController?.abort(); } catch {}
      try { await sseLoop; } catch {}
      try { await sseReader?.cancel(); } catch {}
      if (originalViewport) {
        try { await page.setViewportSize(originalViewport); } catch {}
      }
      try { deviceB?.close(); } catch {}
      try {
        await page.evaluate(async () => {
          try { await window.endpaper.stopSyncWatch(); } catch {}
          try { await window.endpaper.disableSync(); } catch {}
        });
      } catch {}
      try {
        await electronApp.evaluate((_, value) => {
          process.env.ENDPAPER_SYNC_INTERVAL_MS = value;
        }, env.ENDPAPER_SYNC_INTERVAL_MS);
      } catch {}
      try {
        await page.reload();
        await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
      } catch {}
      try { server.child.kill(); } catch {}
    }

    expect(nb.getSyncConfig().configured === false, 'cleanup did not disable live sync configuration');
    expect((await page.evaluate(() => window.endpaper.getInfo())).syncIntervalMs === 400, 'cleanup did not restore the E2E sync interval');
    return evidence;
  });

  await step('web + mobile: /app unlocks an encrypted snapshot in a real browser window at phone and desktop widths (P2-04)', async () => {
    const webData = path.join(tmp, 'sync-web.sqlite');
    const server = await startSyncServer(webData, null, ['--accounts']);
    const notebookId = 'e2e-web-nb';
    const passphrase = 'web reader passphrase 42';
    const accountPassword = 'web account password 123';
    const suffix = Date.now().toString(36);
    const webPageTitle = `Web field notes ${suffix}`;
    const webHeading = `Web heading ${suffix}`;
    const webParagraph = `Web paragraph ${suffix}`;
    const webBullet = `Web nested bullet ${suffix}`;
    const webEntityName = `Web guide ${suffix}`;
    const webAuthor = `Web author ${suffix}`;
    const webAuthor2 = `Web author updated ${suffix}`;
    const webTaskText = `Web task ${suffix}`;
    const webQuote = `Web quote ${suffix}`;
    const webComment = `Web comment ${suffix}`;
    const webCall = (pathname, options = {}) => syncApiCall(server.url, pathname, options);
    let webBook = null;
    let webChild = null;
    let webWindowId = null;
    let evidence = null;

    const setWebSize = async (width, height) => {
      let requestedWidth = width - 1;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await electronApp.evaluate(({ BrowserWindow }, args) => {
          const win = BrowserWindow.fromId(args.id);
          if (!win || win.isDestroyed()) throw new Error('web window is gone');
          win.setContentSize(args.width, args.height);
        }, { id: webWindowId, width: requestedWidth, height });
        await new Promise((resolve) => setTimeout(resolve, 150));
        const current = await webChild.evaluate(() => window.innerWidth);
        if (current === width) return;
        requestedWidth -= current - width;
      }
      const actual = await webChild.evaluate(() => window.innerWidth);
      expect(actual === width, `web window did not resize to ${width}: actual ${actual}`);
    };

    const assertWebLayout = async (width, label) => {
      const metrics = await webChild.evaluate(() => {
        const visible = (element) => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        };
        const testElements = Array.from(document.querySelectorAll('[data-testid]')).filter(visible);
        const outside = Array.from(new Set(testElements.filter((element) => {
          const rect = element.getBoundingClientRect();
          return rect.left < -1 || rect.right > window.innerWidth + 1;
        }).map((element) => element.getAttribute('data-testid'))));
        const controls = Array.from(document.querySelectorAll('button, input')).filter((element) => visible(element) && !element.disabled);
        const small = controls.filter((element) => element.getBoundingClientRect().height < 43).map((element) => `${element.getAttribute('data-testid') || element.tagName}:${Math.round(element.getBoundingClientRect().height)}`);
        return {
          width: window.innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          bodyWidth: document.body.scrollWidth,
          outside,
          small,
        };
      });
      expect(metrics.width === width, `${label} viewport width is ${metrics.width}, expected ${width}`);
      expect(metrics.documentWidth <= width + 1 && metrics.bodyWidth <= width + 1, `${label} has horizontal overflow: ${JSON.stringify(metrics)}`);
      expect(metrics.outside.length === 0, `${label} has elements outside the viewport: ${metrics.outside.join(', ')}`);
      expect(metrics.small.length === 0, `${label} has undersized controls: ${metrics.small.join(', ')}`);
      return metrics;
    };

    const webText = async (testId) => (await webChild.locator(`[data-testid="${testId}"]`).textContent()) ?? '';
    const blockText = async (blockId) => (await webChild.locator(`[data-testid="web-block-${blockId}"]`).textContent()) ?? '';

    try {
      const register = await webCall('/api/register', { method: 'POST', body: { username: 'e2e-web-owner', password: accountPassword } });
      expect(register.status === 201 && register.body?.token, `web owner registration failed: ${register.text}`);
      const owner = register.body;
      const claim = await webCall(`/api/notebooks/${notebookId}/claim`, { method: 'POST', token: owner.token });
      expect(claim.status === 201 && claim.body.role === 'owner', `web owner claim failed: ${claim.text}`);

      webBook = Notebook.open(path.join(tmp, 'WebNotebook.sqlite'));
      const seedPage = webBook.createPage(webPageTitle);
      webBook.savePage(seedPage.id, [
        { id: 'web-heading', kind: 'heading', text: webHeading, tag: null, depth: 0 },
        { id: 'web-paragraph', kind: 'paragraph', text: webParagraph, tag: null, depth: 0 },
        { id: 'web-bullet', kind: 'bullet', text: webBullet, tag: null, depth: 1 },
        { id: 'web-book', kind: 'bullet', text: webEntityName, tag: 'book', depth: 0 },
        { id: 'web-task', kind: 'task', text: webTaskText, tag: 'task', depth: 0 },
        { id: 'web-quote', kind: 'quote', text: webQuote, tag: null, depth: 0 },
        { id: 'web-code', kind: 'code', text: 'const webAnswer = 42;\nconsole.log(webAnswer);', tag: null, depth: 0 },
        { id: 'web-divider', kind: 'divider', text: '', tag: null, depth: 0 },
        { id: 'web-query', kind: 'query', text: JSON.stringify({ version: 1, tag: 'book', filter: 'guide', sort: 'name', direction: 'asc', limit: 10 }), tag: null, depth: 0 },
        { id: 'web-attachment', kind: 'attachment', text: JSON.stringify({ version: 1, fileName: 'web-guide.txt', mimeType: 'text/plain', data: Buffer.from('web attachment bytes').toString('base64') }), tag: null, depth: 0 },
      ]);
      expect(webBook.updateEntityFields('web-book', { author: webAuthor, status: 'Reading', rating: 4 }).status === 'applied', 'web seed entity fields did not apply');
      expect(webBook.updateEntityFields('web-task', { status: 'Done' }).status === 'applied', 'web task status did not apply');
      const webCommentRecord = webBook.addComment(seedPage.id, webComment, 'Web Tester');
      webBook.configureSync({ serverUrl: server.url, notebookId, passphrase, token: owner.token });
      const seedPush = await webBook.syncNow();
      expect(seedPush.action === 'pushed' && seedPush.remoteRevision === 1, `web seed snapshot push failed: ${JSON.stringify(seedPush)}`);

      const shareLink = await webCall(`/api/notebooks/${notebookId}/share-links`, {
        method: 'POST',
        token: owner.token,
        body: { role: 'viewer', expiresInDays: 1 },
      });
      expect(shareLink.status === 201 && shareLink.body?.token, `web viewer share link creation failed: ${shareLink.text}`);
      const viewerToken = shareLink.body.token;

      const manifestResponse = await fetch(`${server.url}/app/manifest.webmanifest`);
      const manifest = await manifestResponse.json();
      expect(manifestResponse.status === 200 && manifest.display === 'standalone' && manifest.start_url === '/app/', `web manifest is not installable: ${JSON.stringify(manifest)}`);

      const windowPromise = electronApp.waitForEvent('window');
      webWindowId = await electronApp.evaluate(({ BrowserWindow }, args) => {
        const win = new BrowserWindow({
          width: 390,
          height: 844,
          useContentSize: true,
          show: true,
          backgroundColor: '#f3ede1',
          webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
        });
        globalThis.__endpaperWebWindow = win;
        win.loadURL(args.url).catch((error) => console.error(error));
        return win.id;
      }, { url: `${server.url}/app/` });
      webChild = await windowPromise;
      webChild.setDefaultTimeout(15000);
      webChild.on('pageerror', (error) => consoleErrors.push(`web pageerror: ${error}`));
      webChild.on('console', (message) => {
        if (message.type() !== 'error') return;
        const text = message.text();
        if (text.includes('status of 401 (Unauthorized)')) {
          expectedConsoleErrors.push(`web expected 401: ${text}`);
          return;
        }
        consoleErrors.push(`web console: ${text}`);
      });
      await webChild.waitForSelector('[data-testid="web-unlock"]', { timeout: 20000 });
      await webChild.bringToFront();
      await setWebSize(390, 844);
      await assertWebLayout(390, 'web unlock at 390x844');

      const manifestHref = await webChild.evaluate(() => document.querySelector('link[rel="manifest"]')?.getAttribute('href') ?? '');
      const viewportMeta = await webChild.evaluate(() => document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? '');
      expect(manifestHref === '/app/manifest.webmanifest', `web manifest link missing: ${manifestHref}`);
      expect(viewportMeta.includes('width=device-width'), `web viewport meta missing: ${viewportMeta}`);
      expect((await webChild.locator('[data-testid="web-server-url"]').inputValue()) === server.url, 'web unlock server origin is wrong');
      await webChild.screenshot({ path: path.join(artifactDir, '32-web-unlock-390.png'), scale: 'css', timeout: 30000, animations: 'disabled' });
      shots.push('32-web-unlock-390.png');

      // An empty token gets a clear 401 message and never shows app content.
      await webChild.locator('[data-testid="web-notebook-id"]').fill(notebookId);
      await webChild.locator('[data-testid="web-passphrase"]').fill(passphrase);
      await webChild.locator('[data-testid="web-unlock"]').click();
      await waitFor(async () => (await webText('web-error')).includes('HTTP 401'), 'empty web token did not show a clear 401 error');
      expect((await webChild.locator('[data-testid="web-app"]').count()) === 0, 'web app content appeared after a 401');
      await waitFor(() => expectedConsoleErrors.some((entry) => entry.startsWith('web expected 401')), 'the intentional web 401 console entry was not recorded');

      // A wrong passphrase fails authentication without revealing any snapshot content.
      await webChild.locator('[data-testid="web-token"]').fill(viewerToken);
      await webChild.locator('[data-testid="web-passphrase"]').fill('definitely the wrong passphrase');
      await webChild.locator('[data-testid="web-unlock"]').click();
      await waitFor(async () => (await webText('web-error')).includes('Could not decrypt'), 'wrong web passphrase did not show a clear decryption error');
      expect((await webChild.locator('[data-testid="web-app"]').count()) === 0, 'web app content appeared after a wrong passphrase');
      const wrongPageText = await webChild.locator('body').innerText();
      for (const secret of [webPageTitle, webParagraph, webAuthor, webComment]) {
        expect(!wrongPageText.includes(secret), `wrong-passphrase web page revealed snapshot plaintext: ${secret}`);
      }
      const wrongPassphraseError = await webText('web-error');

      await webChild.locator('[data-testid="web-passphrase"]').fill(passphrase);
      await webChild.locator('[data-testid="web-unlock"]').click();
      await webChild.waitForSelector('[data-testid="web-app"]', { timeout: 20000 });
      await waitFor(async () => (await webText('web-sync-status')).includes('Revision 1'), 'web app did not report the loaded revision');
      expect((await webText('web-notebook-id')).trim() === notebookId, 'web notebook id header is wrong');
      expect((await webText('web-readonly')).includes('Read-only'), 'web read-only notice is missing');
      expect((await webChild.locator('[contenteditable="true"]').count()) === 0, 'web app exposed editable content');
      const unlockedStorage = await webChild.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length, cookie: document.cookie }));
      expect(unlockedStorage.local === 0 && unlockedStorage.session === 0 && unlockedStorage.cookie === '', `web unlock persisted state: ${JSON.stringify(unlockedStorage)}`);
      await assertWebLayout(390, 'web app at 390x844');

      // Phone navigation stacks the pages drawer above the document.
      expect(await webChild.locator('[data-testid="web-pages-toggle"]').isVisible(), 'phone pages toggle is not visible');
      await webChild.locator('[data-testid="web-pages-toggle"]').click();
      await webChild.waitForSelector('[data-testid="web-pages"]', { state: 'visible' });
      await webChild.locator(`[data-testid="web-page-${seedPage.id}"]`).click();
      await waitFor(async () => (await webText('web-document-title')).trim() === webPageTitle, 'web page navigation did not open the seeded page');
      const depth = await webChild.locator('[data-testid="web-block-web-bullet"]').getAttribute('data-depth');
      expect(depth === '1', `nested web bullet lost its depth: ${depth}`);
      expect((await blockText('web-heading')).includes(webHeading), 'web heading block did not render');
      expect((await blockText('web-paragraph')).includes(webParagraph), 'web paragraph block did not render');
      expect((await blockText('web-bullet')).includes(webBullet), 'web nested bullet did not render');
      expect((await blockText('web-book')).includes(webEntityName) && (await blockText('web-book')).includes(webAuthor), 'web entity block or its field values did not render');
      const webTaskBox = webChild.locator('[data-testid="web-block-web-task"] input[type="checkbox"]');
      expect((await webTaskBox.isChecked()) && (await webTaskBox.isDisabled()), 'web task checkbox did not show its checked, read-only state');
      expect((await blockText('web-quote')).includes(webQuote), 'web quote block did not render');
      expect((await blockText('web-code')).includes('const webAnswer = 42;') && (await blockText('web-code')).includes('\n'), 'web code block did not keep its preformatted text');
      expect((await webChild.locator('[data-testid="web-block-web-divider"] hr').count()) === 1, 'web divider block did not render');
      expect((await blockText('web-query')).includes('Inline view of #book'), 'web query block did not render a friendly summary');
      expect((await blockText('web-attachment')).includes('web-guide.txt'), 'web attachment block did not show its file name');
      expect(/\d+ B/.test(await blockText('web-attachment')), 'web attachment block did not show its size');
      expect((await webChild.locator(`[data-testid="web-comment-body-${webCommentRecord.id}"]`).textContent())?.trim() === webComment, 'web page comment did not render');
      await webChild.screenshot({ path: path.join(artifactDir, '32-web-phone-390.png'), scale: 'css', timeout: 30000, animations: 'disabled' });
      shots.push('32-web-phone-390.png');
      await assertWebLayout(390, 'web document at 390x844');

      // Data tab: tags and entity cards, including a field value and a computed value.
      await webChild.locator('[data-testid="web-tab-data"]').click();
      await webChild.waitForSelector('[data-testid="web-data"]', { state: 'visible' });
      const entityCard = webChild.locator('[data-testid="web-entity-web-book"]');
      await entityCard.waitFor({ state: 'visible' });
      const entityText = (await entityCard.textContent()) ?? '';
      expect(entityText.includes(webEntityName) && entityText.includes('#book') && entityText.includes(webAuthor) && entityText.includes('Reading'), `web entity card is missing values: ${entityText}`);
      expect((await webChild.locator('[data-testid="web-entity-book-hobbit"]').count()) === 1, 'seeded web entity card is missing');

      // Search over entity field values opens the entity card.
      await webChild.locator('[data-testid="web-pages-toggle"]').click();
      await webChild.waitForSelector('[data-testid="web-search-input"]', { state: 'visible' });
      await webChild.locator('[data-testid="web-search-input"]').fill(webAuthor);
      await webChild.waitForSelector('[data-testid="web-search-hit-entity-web-book"]', { state: 'visible' });
      expect(((await webText('web-search-hit-entity-web-book')).includes(webEntityName)), 'web field-value search hit is wrong');
      await webChild.locator('[data-testid="web-search-hit-entity-web-book"]').click();
      await webChild.waitForSelector('[data-testid="web-data"]', { state: 'visible' });
      await webChild.locator('[data-testid="web-entity-web-book"]').waitFor({ state: 'visible' });

      // Search over a page title opens the page document.
      await webChild.locator('[data-testid="web-pages-toggle"]').click();
      await webChild.locator('[data-testid="web-search-input"]').fill(webPageTitle);
      await webChild.waitForSelector(`[data-testid="web-search-hit-page-${seedPage.id}"]`, { state: 'visible' });
      await webChild.locator(`[data-testid="web-search-hit-page-${seedPage.id}"]`).click();
      await waitFor(async () => (await webText('web-document-title')).trim() === webPageTitle, 'web page search hit did not navigate to the page');

      // Refresh loads a newer revision and rerenders the changed entity value.
      expect(webBook.updateEntityFields('web-book', { author: webAuthor2 }).status === 'applied', 'web refresh seed edit did not apply');
      const refreshPush = await webBook.syncNow();
      expect(refreshPush.action === 'pushed' && refreshPush.remoteRevision === 2, `web refresh push failed: ${JSON.stringify(refreshPush)}`);
      await webChild.locator('[data-testid="web-tab-data"]').click();
      await webChild.waitForSelector('[data-testid="web-data"]', { state: 'visible' });
      await webChild.locator('[data-testid="web-refresh"]').click();
      await waitFor(async () => (await webText('web-sync-status')).includes('Revision 2'), 'web refresh did not load revision 2');
      await waitFor(async () => (await webText('web-entity-web-book')).includes(webAuthor2), 'web refresh did not show the updated entity field value');

      // Desktop width keeps a two-column reader without overflow.
      await setWebSize(1440, 1024);
      await assertWebLayout(1440, 'web app at 1440x1024');
      expect(await webChild.locator('[data-testid="web-pages"]').isVisible(), 'desktop pages navigation is not visible');
      expect(await webChild.locator('[data-testid="web-page-' + seedPage.id + '"]').isVisible(), 'desktop page entry is not visible');
      await webChild.screenshot({ path: path.join(artifactDir, '32-web-desktop-1440.png'), scale: 'css', timeout: 30000, animations: 'disabled' });
      shots.push('32-web-desktop-1440.png');

      // Lock returns to the unlock screen without keeping secrets in browser storage.
      await webChild.locator('[data-testid="web-lock"]').click();
      await webChild.waitForSelector('[data-testid="web-unlock"]', { state: 'visible' });
      expect((await webChild.locator('[data-testid="web-app"]').count()) === 0, 'web app content survived lock');
      const lockedFields = await webChild.evaluate(() => {
        const value = (id) => document.querySelector(`[data-testid="${id}"]`)?.value ?? '';
        return { notebookId: value('web-notebook-id'), token: value('web-token'), passphrase: value('web-passphrase'), local: localStorage.length, session: sessionStorage.length, cookie: document.cookie };
      });
      expect(lockedFields.notebookId === '' && lockedFields.token === '' && lockedFields.passphrase === '', 'web lock kept credential fields populated');
      expect(lockedFields.local === 0 && lockedFields.session === 0 && lockedFields.cookie === '', `web lock kept browser storage: ${JSON.stringify(lockedFields)}`);

      // Reload proves the service worker registration persists and its cache holds only the app shell.
      await webChild.reload();
      await webChild.waitForSelector('[data-testid="web-unlock"]', { timeout: 20000 });
      await waitFor(() => webChild.evaluate(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller)), 'web service worker did not control the reloaded page', 15000);
      const swState = await webChild.evaluate(async () => {
        if (!('serviceWorker' in navigator)) return null;
        const registration = await navigator.serviceWorker.ready;
        const cacheNames = await caches.keys();
        const paths = [];
        for (const name of cacheNames) {
          const cache = await caches.open(name);
          for (const request of await cache.keys()) paths.push(new URL(request.url).pathname);
        }
        return {
          scope: registration.scope,
          active: Boolean(registration.active),
          controller: Boolean(navigator.serviceWorker.controller),
          cacheNames,
          paths: Array.from(new Set(paths)).sort(),
        };
      });
      expect(Boolean(swState && swState.active && swState.controller), `web service worker is not active: ${JSON.stringify(swState)}`);
      expect(swState.scope === `${server.url}/app/`, `web service worker scope is wrong: ${swState.scope}`);
      expect(swState.cacheNames.length === 1 && swState.cacheNames[0] === 'endpaper-web-shell-v1', `web service worker cache names are wrong: ${JSON.stringify(swState.cacheNames)}`);
      const shellPaths = ['/app/', '/app/app.js', '/app/app.css', '/app/manifest.webmanifest', '/app/icon.svg'];
      expect(swState.paths.every((entry) => shellPaths.includes(entry)), `web service worker cached something beyond the app shell: ${JSON.stringify(swState.paths)}`);
      expect(swState.paths.includes('/app/app.js') && swState.paths.includes('/app/'), `web service worker did not cache the app shell: ${JSON.stringify(swState.paths)}`);

      // Neither the encrypted response nor the server SQLite/WAL bytes hold plaintext or the passphrase.
      const latestResponse = await webCall(`/v1/notebooks/${notebookId}/latest`, { token: owner.token });
      expect(latestResponse.status === 200 && latestResponse.body.revision === 2, `web final encrypted revision is wrong: ${latestResponse.text.slice(0, 200)}`);
      const secrets = [passphrase, webPageTitle, webParagraph, webBullet, webEntityName, webAuthor, webAuthor2, webQuote, webComment, webTaskText, 'const webAnswer = 42;'];
      for (const secret of secrets) {
        expect(!latestResponse.text.includes(secret), `encrypted latest response leaked plaintext: ${secret}`);
      }
      const serverBytes = Buffer.concat(
        [webData, `${webData}-wal`, `${webData}-shm`].filter((file) => existsSync(file)).map((file) => readFileSync(file)),
      ).toString('latin1');
      for (const secret of secrets) {
        expect(!serverBytes.includes(secret), `web sync server storage leaked plaintext or passphrase: ${secret}`);
      }
      const appShellResponse = await (await fetch(`${server.url}/app/`)).text();
      expect(!appShellResponse.includes(passphrase) && !appShellResponse.includes(webParagraph), 'web app static shell leaked credentials or notebook plaintext');

      evidence = {
        notebookId,
        viewerShareTokenUsed: true,
        shareRole: shareLink.body.role,
        manifest: { display: manifest.display, start_url: manifest.start_url, linked: manifestHref },
        phoneViewport: '390x844',
        desktopViewport: '1440x1024',
        wrongPassphraseError,
        unauthorizedError: 'HTTP 401',
        refreshRevision: 2,
        entityCard: 'web-entity-web-book',
        search: {
          entity: 'web-search-hit-entity-web-book',
          page: `web-search-hit-page-${seedPage.id}`,
        },
        blocks: ['heading', 'paragraph', 'bullet', 'task', 'quote', 'code', 'divider', 'query', 'attachment'].map((kind) => `web-block-web-${kind === 'paragraph' ? 'paragraph' : kind}`),
        serviceWorker: swState,
        serverPlaintextLeaked: false,
        passphraseLeaked: false,
      };
    } finally {
      try {
        if (webChild) await webChild.close();
      } catch {}
      if (webWindowId !== null) {
        try {
          await electronApp.evaluate(({ BrowserWindow }, id) => {
            const win = BrowserWindow.fromId(id);
            if (win && !win.isDestroyed()) win.close();
          }, webWindowId);
        } catch {}
      }
      try {
        webBook?.close();
      } catch {}
      try {
        server.child.kill();
      } catch {}
    }

    return evidence;
  });

  await step('history depth: named versions, restore points, undo and redo work through the History panel (P3-01)', async () => {
    const suffix = Date.now().toString(36);
    const versionName = `E2E checkpoint ${suffix}`;
    const contentFields = (snapshot) => {
      const { tags, pages, blocks, entities, comments, connections } = snapshot;
      return JSON.stringify({ tags, pages, blocks, entities, comments, connections });
    };
    const baselineSnapshot = nb.exportSyncSnapshot('e2e-history');
    const baselineContent = contentFields(baselineSnapshot);
    const baselinePages = nb.listPages().map((entry) => entry.id);
    const baselineRevision = nb.getRevision();
    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));

    await page.locator('[data-testid="view-doc"]').click();
    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'could not open page-today for the history check',
    );

    // History opens on an empty version list and rejects an empty name in place.
    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]');
    await page.waitForSelector('[data-testid="version-empty"]');
    expect((await page.locator('[data-testid="version-count"]').textContent())?.trim() === '0', 'version count should start at 0');
    await page.locator('[data-testid="save-version"]').click();
    await waitFor(
      async () => ((await page.locator('[data-testid="version-error"]').textContent()) ?? '').includes('Version name is required'),
      'empty version name did not show the core validation error',
    );
    expect(nb.listVersions().length === 0, 'an empty version name created a version');

    await page.locator('[data-testid="version-name-input"]').fill(versionName);
    await page.locator('[data-testid="save-version"]').click();
    await waitFor(() => nb.listVersions().some((entry) => entry.name === versionName), 'named version was not saved');
    const version = nb.listVersions().find((entry) => entry.name === versionName);
    await page.waitForSelector(`[data-testid="version-${version.id}"]`);
    expect(
      (await page.locator(`[data-testid="version-${version.id}"]`).getAttribute('data-kind')) === 'named',
      'named version row kind is wrong',
    );
    const versionRowText = (await page.locator(`[data-testid="version-${version.id}"]`).textContent()) ?? '';
    expect(
      versionRowText.includes(versionName) && versionRowText.includes('Named version'),
      `version row is missing its name or kind: ${versionRowText}`,
    );
    expect(/[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}:\d{2}/.test(versionRowText), `version row is missing a readable time: ${versionRowText}`);
    expect((await page.locator('[data-testid="version-count"]').textContent())?.trim() === '1', 'version count did not become 1');

    // Duplicate names are rejected, case-insensitively, and write nothing.
    await page.locator('[data-testid="version-name-input"]').fill(versionName.toLowerCase());
    await page.locator('[data-testid="save-version"]').click();
    await waitFor(
      async () => ((await page.locator('[data-testid="version-error"]').textContent()) ?? '').includes('already exists'),
      'duplicate version name did not show the core validation error',
    );
    expect(nb.listVersions().length === 1, 'duplicate version name wrote another version');
    await page.locator('[data-testid="version-name-input"]').fill('');

    // Make a visible change: a temporary page. It becomes the active page.
    await page.locator('[data-testid="history-close"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]', { state: 'hidden' });
    await page.locator('[data-testid="new-page"]').click();
    await waitFor(() => nb.listPages().length === baselinePages.length + 1, 'new temporary page was not created');
    const tempPage = nb.listPages().find((entry) => !baselinePages.includes(entry.id));
    expect(Boolean(tempPage), 'could not identify the temporary page');
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Untitled page',
      'new temporary page did not open',
    );
    await page.waitForSelector(`[data-testid="page-${tempPage.id}"]`);
    const changedContent = contentFields(nb.exportSyncSnapshot('e2e-history'));
    expect(changedContent !== baselineContent, 'creating the temporary page did not change content');

    // Restore the named version through History. The missing active page falls back.
    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]');
    await page.locator(`[data-testid="restore-version-${version.id}"]`).click();
    await waitFor(() => !nb.listPages().some((entry) => entry.id === tempPage.id), 'restoring the version did not remove the temporary page');
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'restore did not fall back from the removed active page',
    );
    await waitFor(
      () => nb.listVersions().some((entry) => entry.kind === 'restore-point' && entry.restoreOf?.id === version.id),
      'restore did not create an automatic restore point',
    );
    const restorePoint = nb.listVersions().find((entry) => entry.kind === 'restore-point' && entry.restoreOf?.id === version.id);
    await page.waitForSelector(`[data-testid="version-${restorePoint.id}"]`);
    expect(
      (await page.locator(`[data-testid="version-${restorePoint.id}"]`).getAttribute('data-kind')) === 'restore-point',
      'restore point row kind is wrong',
    );
    const restorePointText = (await page.locator(`[data-testid="version-${restorePoint.id}"]`).textContent()) ?? '';
    expect(
      restorePointText.includes('Restore point') && restorePointText.includes(`Saved automatically before restoring ${versionName}`),
      `restore point row is missing its reason: ${restorePointText}`,
    );
    expect(contentFields(nb.exportSyncSnapshot('e2e-history')) === baselineContent, 'restored content differs from the saved version');
    const restoreOp = nb.listOps(20).find((op) => op.action === 'restore_version' && op.status === 'applied');
    expect(Boolean(restoreOp && restoreOp.targetId === version.id), 'restore_version op was not appended');
    expect(
      (restoreOp.summary ?? '').includes(`You restored version "${versionName}"`),
      `restore summary is not readable: ${restoreOp.summary}`,
    );
    await page.waitForSelector(`[data-testid="op-row-${restoreOp.id}"]`);
    expect(
      ((await page.locator(`[data-testid="op-summary-${restoreOp.id}"]`).textContent()) ?? '').includes(versionName),
      'History did not show the restore summary',
    );

    // The History panel with the versions area fits both supported widths.
    for (const width of [1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === width, `window did not resize to ${width}px for History`);
      await page.waitForTimeout(80);
      const metrics = await page.evaluate(() => {
        const box = (id) => {
          const rect = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
          return rect ? { left: rect.left, right: rect.right, width: rect.width } : null;
        };
        return { width: window.innerWidth, documentWidth: document.documentElement.scrollWidth, drawer: box('history-drawer'), panel: box('versions-panel'), list: box('version-list') };
      });
      expect(metrics.width === width, `History viewport width ${metrics.width}, expected ${width}`);
      expect(metrics.documentWidth <= width + 1, `History scrolls the page sideways at ${width}px: ${JSON.stringify(metrics)}`);
      expect(
        metrics.drawer && metrics.drawer.left >= -1 && metrics.drawer.right <= width + 1,
        `History drawer leaves the viewport at ${width}px: ${JSON.stringify(metrics.drawer)}`,
      );
      expect(
        metrics.panel && metrics.panel.left >= -1 && metrics.panel.right <= width + 1 && metrics.panel.width > 200,
        `versions panel leaves the viewport at ${width}px: ${JSON.stringify(metrics.panel)}`,
      );
      expect(
        metrics.list && metrics.list.left >= -1 && metrics.list.right <= width + 1,
        `version list leaves the viewport at ${width}px: ${JSON.stringify(metrics.list)}`,
      );
      for (const id of ['version-name-input', 'save-version', 'version-count']) {
        expect(await page.locator(`[data-testid="${id}"]`).isVisible(), `version control ${id} is not visible at ${width}px`);
      }
      expect(await page.locator(`[data-testid="restore-version-${version.id}"]`).isVisible(), `restore button is not visible at ${width}px`);
      expect(await page.locator(`[data-testid="delete-version-${version.id}"]`).isVisible(), `delete button is not visible at ${width}px`);
      await shot(`33-history-versions-${width}.png`);
    }
    await page.setViewportSize(originalViewport);
    await waitFor(
      async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width,
      'window did not return to its original width after History layout checks',
    );

    // Undo the restore through History: the pre-restore page set returns and redo becomes available.
    await page.locator(`[data-testid="undo-op-${restoreOp.id}"]`).click();
    await waitFor(() => nb.listPages().some((entry) => entry.id === tempPage.id), 'undoing the restore did not bring the temporary page back');
    await waitFor(
      async () => (await page.locator(`[data-testid="op-row-${restoreOp.id}"]`).getAttribute('data-status')) === 'reverted',
      'restore op was not marked reverted',
    );
    const restoreUndo = nb.listOps(20).find((op) => op.revertOf === restoreOp.id && op.status === 'applied');
    expect(Boolean(restoreUndo), 'undo of restore did not append an undo row');
    await page.waitForSelector(`[data-testid="redo-op-${restoreUndo.id}"]`);
    expect(
      (await page.locator(`[data-testid="op-row-${restoreUndo.id}"]`).getAttribute('data-revert-of')) === String(restoreOp.id),
      'undo row does not point back to the restore',
    );
    expect(
      contentFields(nb.exportSyncSnapshot('e2e-history')) === changedContent,
      'undoing the restore did not restore the pre-restore content',
    );

    // Redo through History reapplies the restore and appends a linked redo row.
    await page.locator(`[data-testid="redo-op-${restoreUndo.id}"]`).click();
    await waitFor(() => !nb.listPages().some((entry) => entry.id === tempPage.id), 'redo did not reapply the restore');
    const redoOp = nb.listOps(20).find((op) => op.redoOf === restoreUndo.id && op.status === 'applied');
    expect(Boolean(redoOp && redoOp.action === 'restore_version' && redoOp.revertOf === null), 'redo did not append a linked applied row');
    await page.waitForSelector(`[data-testid="op-row-${redoOp.id}"]`);
    expect(
      (await page.locator(`[data-testid="op-row-${redoOp.id}"]`).getAttribute('data-redo-of')) === String(restoreUndo.id),
      'redo row does not point back to its undo row',
    );
    const redoSummary = (await page.locator(`[data-testid="op-summary-${redoOp.id}"]`).textContent()) ?? '';
    expect(
      redoSummary.startsWith(`Redo of #${restoreUndo.id}:`) && redoSummary.includes(`restored version "${versionName}"`),
      `redo summary is not readable: ${redoSummary}`,
    );
    expect(contentFields(nb.exportSyncSnapshot('e2e-history')) === baselineContent, 'redo did not restore the saved version state');

    // Undo the redo. Then undo the original temporary page creation to finish at the safe baseline.
    await page.locator(`[data-testid="undo-op-${redoOp.id}"]`).click();
    await waitFor(() => nb.listPages().some((entry) => entry.id === tempPage.id), 'undoing the redo did not return to the pre-restore page set');
    await waitFor(
      async () => (await page.locator(`[data-testid="op-row-${redoOp.id}"]`).getAttribute('data-status')) === 'reverted',
      'redo op was not marked reverted after undo',
    );
    const secondUndo = nb.listOps(20).find((op) => op.revertOf === redoOp.id && op.status === 'applied');
    expect(Boolean(secondUndo), 'undo of the redo did not append an undo row');
    expect(
      contentFields(nb.exportSyncSnapshot('e2e-history')) === changedContent,
      'undoing the redo did not restore the changed state',
    );
    const createPageOp = nb
      .listOps(5000)
      .find((op) => op.action === 'create_page' && op.targetId === tempPage.id && op.revertOf === null && op.redoOf === null && op.status === 'applied');
    expect(Boolean(createPageOp), 'temporary create_page op was not found');
    await page.locator(`[data-testid="undo-op-${createPageOp.id}"]`).click();
    await waitFor(() => !nb.listPages().some((entry) => entry.id === tempPage.id), 'undoing the temporary page creation did not remove it');
    expect(contentFields(nb.exportSyncSnapshot('e2e-history')) === baselineContent, 'cleanup did not restore the content baseline');

    // Delete the named version and its restore point through History.
    for (const target of nb.listVersions()) {
      await page.locator(`[data-testid="delete-version-${target.id}"]`).click();
      await waitFor(() => !nb.listVersions().some((entry) => entry.id === target.id), `version ${target.name} was not deleted`);
      await waitFor(async () => (await page.locator(`[data-testid="version-${target.id}"]`).count()) === 0, 'a deleted version row is still visible');
    }
    await page.waitForSelector('[data-testid="version-empty"]');
    expect(nb.listVersions().length === 0, 'versions were not cleaned up');
    expect((await page.locator('[data-testid="version-count"]').textContent())?.trim() === '0', 'version count did not return to 0');
    expect(JSON.stringify(nb.listPages().map((entry) => entry.id)) === JSON.stringify(baselinePages), 'page list did not return to baseline');
    expect(contentFields(nb.exportSyncSnapshot('e2e-history')) === baselineContent, 'final content did not return to baseline');
    expect(nb.getRevision() > baselineRevision, 'the version and redo flow should append to the op log');

    // New History copy is localized through the shared English source + zh dictionary.
    await page.locator('[data-testid="history-close"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]', { state: 'hidden' });
    await setLanguagePreference('zh');
    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector('[data-testid="versions-panel"]');
    await waitFor(
      async () => ((await page.locator('[data-testid="versions-panel"]').textContent()) ?? '').includes('版本'),
      'versions panel copy did not switch to Chinese',
    );
    expect(
      ((await page.locator('[data-testid="save-version"]').textContent()) ?? '').trim() === '保存版本',
      'save version copy did not switch to Chinese',
    );
    await page.locator('[data-testid="history-close"]').click();
    await setLanguagePreference('en');
    await waitFor(async () => (await page.evaluate(() => document.documentElement.lang)) === 'en', 'language did not switch back to English');

    return {
      version: { id: version.id, name: version.name, kind: version.kind },
      restorePoint: { id: restorePoint.id, name: restorePoint.name, kind: restorePoint.kind, restoreOf: restorePoint.restoreOf },
      restoreOpId: restoreOp.id,
      restoreUndoId: restoreUndo.id,
      redoOpId: redoOp.id,
      secondUndoId: secondUndo.id,
      createPageUndoId: createPageOp.id,
      layoutWidths: [1024, 1440],
      contentReturnedToBaseline: true,
      pagesReturnedToBaseline: true,
      versionsReturnedToEmpty: true,
      opLogAppendOnlyRevisionGrowth: nb.getRevision() - baselineRevision,
    };
  });

  await step('sync depth: guided same-field, delete-versus-edit and older op-log conflicts resolve in the Sync drawer, and server snapshots prune through the UI (P3-02)', async () => {
    const syncData = path.join(tmp, 'sync-depth-server.sqlite');
    const syncToken = 'e2e-depth-token';
    const notebookId = 'e2e-depth-nb';
    const passphrase = 'depth e2e passphrase';
    const suffix = Date.now().toString(36);
    const server = await startSyncServer(syncData, syncToken);
    const tokenCall = (pathname, options = {}) => syncApiCall(server.url, pathname, { token: syncToken, ...options });
    const serverRevision = async () => {
      const meta = await tokenCall(`/v1/notebooks/${notebookId}`);
      return meta.status === 200 ? Number(meta.body.revision) : -1;
    };
    const openSync = async () => {
      await page.locator('[data-testid="sync-button"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
    };
    const closeSync = async () => {
      await page.locator('[data-testid="sync-close"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]', { state: 'hidden' });
    };
    const pageBlocks = (notebook, pageId) =>
      notebook.getPage(pageId).blocks.map(({ id, kind, text, tag, depth }) => ({ id, kind, text, tag, depth }));
    let deviceB = null;
    let bRaw = null;
    try {
      expect(nb.getSyncConfig().configured === false, 'sync should be unconfigured before the P3-02 check');
      expect((await page.evaluate(() => window.endpaper.getInfo())).syncIntervalMs === 400, 'the E2E sync interval was not restored before the P3-02 check');
      const startFields = { ...nb.getEntity('book-hobbit').fields };
      const statusField = nb.listTags().find((tag) => tag.name === 'book').fields.find((field) => field.key === 'status');
      const statuses = statusField?.options ?? ['Up next', 'Reading', 'Finished'];
      const alternatives = statuses.filter((value) => value !== startFields.status);
      expect(alternatives.length >= 2, 'the #book status field needs two alternative values for the same-field check');
      const localStatus = alternatives[0];
      const remoteStatus = alternatives[1];
      const mergedRating = Number(startFields.rating) === 5 ? 3 : 5;

      // Configure the real app through the Sync drawer, then turn auto-sync off
      // so every conflict below is raised by an explicit Sync now click.
      await openSync();
      await page.locator('[data-testid="sync-server-url"]').fill(server.url);
      await page.locator('[data-testid="sync-notebook-id"]').fill(notebookId);
      await page.locator('[data-testid="sync-passphrase"]').fill(passphrase);
      await page.locator('[data-testid="sync-token"]').fill(syncToken);
      await page.locator('[data-testid="sync-enable"]').click();
      await page.waitForSelector('[data-testid="sync-now"]');
      await waitFor(async () => (await serverRevision()) === 1, 'the app did not auto-push its initial encrypted snapshot');
      await page.locator('[data-testid="sync-auto"]').click();
      await waitFor(() => nb.getSyncConfig().autoSync === false, 'auto-sync did not turn off for the depth check');
      await closeSync();

      deviceB = Notebook.open(path.join(tmp, 'DepthDeviceB.sqlite'));
      deviceB.configureSync({ serverUrl: server.url, notebookId, passphrase, token: syncToken });
      const bJoined = await deviceB.syncNow({ force: 'pull' });
      expect(bJoined.action === 'pulled' && bJoined.remoteRevision === 1, `device B could not pull the depth baseline: ${JSON.stringify(bJoined)}`);

      // 1. Same-field conflict: device B pushes a status change and an unrelated
      //    rating change; the app edits status differently and resolves the clash.
      deviceB.updateEntityFields('book-hobbit', { status: remoteStatus, rating: mergedRating });
      const bSamePush = await deviceB.syncNow();
      expect(bSamePush.action === 'pushed' && bSamePush.remoteRevision === 2, `device B same-field push failed: ${JSON.stringify(bSamePush)}`);
      expect(nb.updateEntityFields('book-hobbit', { status: localStatus }).status === 'applied', 'the app-local status edit did not apply');
      await openSync();
      await page.locator('[data-testid="sync-now"]').click();
      await page.waitForSelector('[data-testid="conflict-item-0"]');
      expect(await page.locator('[data-testid="conflict-apply"]').isDisabled(), 'Apply must be disabled before a side is chosen');
      expect((await page.locator('[data-testid="conflict-kind-0"]').textContent())?.trim() === 'Same field', 'the same-field conflict kind label is wrong');
      expect((await page.locator('[data-testid="conflict-item-0"]').getAttribute('data-kind')) === 'same-field', 'the same-field data-kind is wrong');
      const sameCard = (await page.locator('[data-testid="conflict-item-0"]').textContent()) ?? '';
      expect(sameCard.includes('The Hobbit') && sameCard.includes('status'), `same-field card is missing its label or field: ${sameCard}`);
      expect(
        ((await page.locator('[data-testid="conflict-local-preview-0"]').textContent()) ?? '').includes(localStatus),
        'the same-field local preview misses the local status',
      );
      expect(
        ((await page.locator('[data-testid="conflict-remote-preview-0"]').textContent()) ?? '').includes(remoteStatus),
        'the same-field remote preview misses the remote status',
      );
      await page.locator('[data-testid="conflict-local-0"]').check();
      await waitFor(async () => !(await page.locator('[data-testid="conflict-apply"]').isDisabled()), 'Apply did not enable after choosing a side');
      await page.locator('[data-testid="conflict-apply"]').click();
      const sameResolvedStatus = await waitFor(async () => {
        const text = (await page.locator('[data-testid="sync-status"]').textContent())?.trim() ?? '';
        return text.includes('Merged') && text.includes('revision 3') ? text : null;
      }, 'the guided same-field resolution did not push the merged snapshot');
      await shot('34-sync-depth-same-field-resolved.png');
      await waitFor(async () => (await page.locator('[data-testid="conflict-panel"]').count()) === 0, 'the conflict panel did not clear after resolving');
      expect(nb.getEntity('book-hobbit')?.fields.status === localStatus, 'the chosen local status did not win');
      expect(nb.getEntity('book-hobbit')?.fields.rating === mergedRating, 'the non-conflicting remote rating change was lost');
      await waitFor(async () => (await serverRevision()) === 3, 'the server did not store the resolved merge as revision 3');
      const bAfterSame = await deviceB.syncNow();
      expect(bAfterSame.action === 'pulled' && bAfterSame.remoteRevision === 3, `device B pull after the guided merge failed: ${JSON.stringify(bAfterSame)}`);
      expect(
        deviceB.getEntity('book-hobbit')?.fields.status === localStatus && deviceB.getEntity('book-hobbit')?.fields.rating === mergedRating,
        'device B did not receive the guided merged snapshot',
      );
      await closeSync();

      // 2. Delete-versus-edit: both sides first have a temporary paragraph, the
      //    app deletes it, device B edits it, and the user keeps the edited remote.
      const tempBlockId = `e2e-depth-temp-${suffix}`;
      const tempText = 'Temporary delete-versus-edit paragraph';
      expect(!pageBlocks(nb, 'page-today').some((block) => block.id === tempBlockId), 'the temporary depth paragraph already exists');
      nb.savePage('page-today', [...pageBlocks(nb, 'page-today'), { id: tempBlockId, kind: 'paragraph', text: tempText, tag: null, depth: 0 }]);
      await openSync();
      await page.locator('[data-testid="sync-now"]').click();
      await waitFor(async () => (await serverRevision()) === 4, 'the temporary paragraph was not pushed as revision 4');
      expect((await deviceB.syncNow()).action === 'pulled', 'device B did not pull the temporary paragraph');
      await closeSync();

      nb.savePage('page-today', pageBlocks(nb, 'page-today').filter((block) => block.id !== tempBlockId));
      const bEditedBlocks = pageBlocks(deviceB, 'page-today').map((block) =>
        block.id === tempBlockId ? { ...block, text: 'Edited on device B' } : block,
      );
      deviceB.savePage('page-today', bEditedBlocks);
      const bDeleteEditPush = await deviceB.syncNow();
      expect(bDeleteEditPush.action === 'pushed' && bDeleteEditPush.remoteRevision === 5, `device B delete-versus-edit push failed: ${JSON.stringify(bDeleteEditPush)}`);
      await openSync();
      await page.locator('[data-testid="sync-now"]').click();
      await page.waitForSelector('[data-testid="conflict-item-0"]');
      expect((await page.locator('[data-testid="conflict-kind-0"]').textContent())?.trim() === 'Delete vs edit', 'the delete-versus-edit kind label is wrong');
      expect((await page.locator('[data-testid="conflict-item-0"]').getAttribute('data-kind')) === 'delete-vs-edit', 'the delete-versus-edit data-kind is wrong');
      const deleteCard = (await page.locator('[data-testid="conflict-item-0"]').textContent()) ?? '';
      expect(deleteCard.includes(tempText), `delete-versus-edit card does not name the paragraph: ${deleteCard}`);
      expect(((await page.locator('[data-testid="conflict-local-preview-0"]').textContent()) ?? '').includes('Deleted on this side'), 'local delete preview is missing');
      expect(((await page.locator('[data-testid="conflict-remote-preview-0"]').textContent()) ?? '').includes('Edited on device B'), 'remote edit preview is missing');
      await page.locator('[data-testid="conflict-remote-0"]').check();
      await page.locator('[data-testid="conflict-apply"]').click();
      const deleteResolvedStatus = await waitFor(async () => {
        const text = (await page.locator('[data-testid="sync-status"]').textContent())?.trim() ?? '';
        return text.includes('Merged') && text.includes('revision 6') ? text : null;
      }, 'the guided delete-versus-edit resolution did not push the merged snapshot');
      await shot('34-sync-depth-delete-vs-edit-resolved.png');
      await waitFor(async () => (await page.locator('[data-testid="conflict-panel"]').count()) === 0, 'the delete-versus-edit panel did not clear');
      expect(nb.getPage('page-today').blocks.find((block) => block.id === tempBlockId)?.text === 'Edited on device B', 'the kept remote paragraph is missing from the app');
      expect((await serverRevision()) === 6, 'the server did not store the delete-versus-edit merge as revision 6');
      const bAfterDelete = await deviceB.syncNow();
      expect(bAfterDelete.action === 'pulled' && bAfterDelete.remoteRevision === 6, `device B pull after delete-versus-edit failed: ${JSON.stringify(bAfterDelete)}`);
      expect(deviceB.getPage('page-today').blocks.find((block) => block.id === tempBlockId)?.text === 'Edited on device B', 'device B did not receive the restored paragraph');
      await closeSync();

      // 3. Older op-log conflict: change an old row directly in both SQLite files
      //    (there is no API for editing history) and add a newer remote op.
      const oldOp = nb.listOps(5000).slice(-1)[0];
      expect(Boolean(oldOp), 'could not pick an older op-log row for the depth conflict');
      expect(deviceB.getOp(oldOp.id)?.actorName === oldOp.actorName, 'both synced notebooks should begin with the same older op row');
      const localActor = `depth local rewrite ${suffix}`;
      const remoteActor = `depth remote rewrite ${suffix}`;
      raw.prepare('UPDATE op_log SET actor_name = ? WHERE id = ?').run(localActor, oldOp.id);
      bRaw = new DatabaseSync(path.join(tmp, 'DepthDeviceB.sqlite'));
      bRaw.prepare('UPDATE op_log SET actor_name = ? WHERE id = ?').run(remoteActor, oldOp.id);
      bRaw.close();
      bRaw = null;
      const appendedAuthor = `Depth remote author ${suffix}`;
      const bNewOp = deviceB.updateEntityFields('book-hobbit', { author: appendedAuthor });
      const bNewOpId = bNewOp.opIds[0];
      expect(typeof bNewOpId === 'number', 'the newer remote op did not append');
      const bOpLogPush = await deviceB.syncNow();
      expect(bOpLogPush.action === 'pushed' && bOpLogPush.remoteRevision === 7, `device B older-op-log push failed: ${JSON.stringify(bOpLogPush)}`);
      await openSync();
      await page.locator('[data-testid="sync-now"]').click();
      await page.waitForSelector('[data-testid="conflict-item-0"]');
      expect((await page.locator('[data-testid="conflict-kind-0"]').textContent())?.trim() === 'Older change log', 'the older-op-log kind label is wrong');
      expect((await page.locator('[data-testid="conflict-item-0"]').getAttribute('data-conflict-id')) === 'oplog', 'the older-op-log conflict id is not oplog');
      const oldLogCard = (await page.locator('[data-testid="conflict-item-0"]').textContent()) ?? '';
      expect(oldLogCard.includes('opLog') && oldLogCard.includes('history'), `older-op-log card copy is wrong: ${oldLogCard}`);
      expect(await page.locator('[data-testid="conflict-local-0"]').isEnabled(), 'the older-op-log local choice is missing');
      expect(await page.locator('[data-testid="conflict-remote-0"]').isEnabled(), 'the older-op-log remote choice is missing');
      await shot('34-sync-depth-oplog-pending.png');
      await page.locator('[data-testid="conflict-local-0"]').check();
      await page.locator('[data-testid="conflict-apply"]').click();
      const oldResolvedStatus = await waitFor(async () => {
        const text = (await page.locator('[data-testid="sync-status"]').textContent())?.trim() ?? '';
        return text.includes('Merged') && text.includes('revision 8') ? text : null;
      }, 'the guided older-op-log resolution did not push the merged snapshot');
      await waitFor(async () => (await page.locator('[data-testid="conflict-panel"]').count()) === 0, 'the older-op-log panel did not clear');
      expect((await serverRevision()) === 8, 'the server did not store the older-op-log merge as revision 8');
      const bAfterOld = await deviceB.syncNow();
      expect(bAfterOld.action === 'pulled' && bAfterOld.remoteRevision === 8, `device B pull after older-op-log resolution failed: ${JSON.stringify(bAfterOld)}`);
      await waitFor(() => {
        const ops = deviceB.listOps(5000);
        return (
          ops.some((op) => op.id === oldOp.id && op.actorName === localActor) &&
          !ops.some((op) => op.actorName === remoteActor) &&
          !ops.some((op) => op.id === bNewOpId) &&
          deviceB.getEntity('book-hobbit')?.fields.author === appendedAuthor
        );
      }, 'device B did not receive the chosen local op-log history with the merged author change');
      const mergedOps = deviceB.listOps(5000);
      expect(mergedOps.some((op) => op.id === oldOp.id && op.actorName === localActor), 'the chosen local op-log history did not win');
      expect(
        !mergedOps.some((op) => op.actorName === remoteActor),
        `the unchosen remote history should not survive: ${JSON.stringify(
          mergedOps.filter((op) => op.actorName?.includes('rewrite')).map((op) => ({ id: op.id, actorName: op.actorName })),
        )}`,
      );
      expect(!mergedOps.some((op) => op.id === bNewOpId), 'a newer op from the unchosen side should not be in the chosen history');
      expect(deviceB.getEntity('book-hobbit')?.fields.author === appendedAuthor, 'the non-history author change should still merge');
      await closeSync();

      // 4. Prune server snapshots through the Sync drawer. keep=3 keeps revisions
      //    6, 7 and 8; 1 through 5 must be gone and latest must stay intact.
      const opsBeforePrune = nb.listOps(5000).length;
      const latestBeforePrune = await tokenCall(`/v1/notebooks/${notebookId}/latest`);
      expect(latestBeforePrune.status === 200 && latestBeforePrune.body.revision === 8, 'the latest revision should be 8 before pruning');
      await openSync();
      expect((await page.locator('[data-testid="prune-keep-input"]').inputValue()) === '5', 'the prune input should default to 5');
      await page.locator('[data-testid="prune-keep-input"]').fill('0');
      await page.locator('[data-testid="prune-history-button"]').click();
      await waitFor(
        async () => ((await page.locator('[data-testid="prune-error"]').textContent()) ?? '').includes('1 to 1000'),
        'invalid prune input did not show the validation error',
      );
      await page.locator('[data-testid="prune-keep-input"]').fill('3');
      await page.locator('[data-testid="prune-history-button"]').click();
      const pruneStatus = await waitFor(async () => {
        const text = (await page.locator('[data-testid="prune-status"]').textContent())?.trim();
        return text && text.includes('Kept the newest 3') && text.includes('Pruned 5') ? text : null;
      }, 'the prune status did not report the kept and pruned counts');
      expect(pruneStatus.includes('Latest revision: 8') && pruneStatus.includes('oldest kept: 6'), `prune status metadata is wrong: ${pruneStatus}`);
      const pruneDb = new DatabaseSync(syncData);
      let remainingRevisions = null;
      try {
        remainingRevisions = pruneDb
          .prepare('SELECT revision FROM snapshots WHERE notebook_id = ? ORDER BY revision')
          .all(notebookId)
          .map((row) => row.revision);
      } finally {
        pruneDb.close();
      }
      expect(JSON.stringify(remainingRevisions) === JSON.stringify([6, 7, 8]), `server snapshot rows after prune: ${JSON.stringify(remainingRevisions)}`);
      expect((await tokenCall(`/v1/notebooks/${notebookId}/revisions/5`)).status === 404, 'a pruned revision should return 404');
      expect((await tokenCall(`/v1/notebooks/${notebookId}/revisions/6`)).status === 200, 'the oldest kept revision should remain readable');
      const latestAfterPrune = await tokenCall(`/v1/notebooks/${notebookId}/latest`);
      expect(latestAfterPrune.status === 200 && latestAfterPrune.body.revision === 8, 'the latest revision disappeared after pruning');
      expect(JSON.stringify(latestAfterPrune.body.envelope) === JSON.stringify(latestBeforePrune.body.envelope), 'pruning changed the latest envelope');
      expect(nb.getSyncConfig().baseRemoteRevision === 8 && nb.getSyncConfig().serverUrl === server.url, 'pruning disturbed the local sync settings');
      expect(nb.listOps(5000).length === opsBeforePrune, 'pruning changed the local op_log');
      await shot('34-sync-depth-pruned.png');
      await page.locator('[data-testid="prune-history-button"]').click();
      await waitFor(
        async () => ((await page.locator('[data-testid="prune-status"]').textContent()) ?? '').includes('Pruned 0'),
        'a repeated prune should report zero pruned revisions',
      );
      expect((await serverRevision()) === 8, 'the repeated prune changed the latest revision');
      await closeSync();

      return {
        notebookId,
        sameField: { localStatus, remoteStatus, mergedRating, resolvedRevision: 3 },
        deleteVsEdit: { blockId: tempBlockId, keptSide: 'remote', resolvedRevision: 6 },
        olderOpLog: { opId: oldOp.id, keptSide: 'local', newerRemoteOpLost: bNewOpId, resolvedRevision: 8 },
        prune: { keep: 3, remainingRevisions, status: pruneStatus },
      };
    } finally {
      try {
        bRaw?.close();
      } catch {}
      try {
        deviceB?.close();
      } catch {}
      try {
        await page.evaluate(async () => {
          try {
            await window.endpaper.stopSyncWatch();
          } catch {}
          try {
            await window.endpaper.disableSync();
          } catch {}
        });
      } catch {}
      try {
        await page.reload();
        await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
      } catch {}
      try {
        server.child.kill();
      } catch {}
    }
    expect(nb.getSyncConfig().configured === false, 'cleanup did not disable the depth sync configuration');
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'the reload after the depth check did not show page-today',
    );
  });

  await step('MCP breadth and connection tokens: scoped page and schema tools and per-connection tokens (P3-03)', async () => {
    const suffix = Date.now().toString(36);
    const connectionA = `token-approval-${suffix}`;
    const connectionB = `token-direct-${suffix}`;
    const wrongToken = `wrong-${'x'.repeat(36)}-${suffix}`;
    const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const baselineTags = JSON.stringify(nb.listTags());
    const baselineConnections = JSON.stringify(nb.listConnections());
    const baselineSchema = nb.getTag('book');
    const baselineFields = { ...nb.getEntity('book-hobbit').fields };
    const clients = [];
    const trackedOps = [];
    let tokenA = null;
    let tokenB = null;
    let connectionDrawerOpen = false;
    let historyDrawerOpen = false;

    const openConnections = async () => {
      if (!connectionDrawerOpen) {
        await page.locator('[data-testid="connections-button"]').click();
        await page.waitForSelector('[data-testid="connections-drawer"]');
        connectionDrawerOpen = true;
      }
    };
    const closeConnections = async () => {
      if (connectionDrawerOpen) {
        await page.locator('[data-testid="connections-close"]').click();
        await page.waitForSelector('[data-testid="connections-drawer"]', { state: 'hidden' });
        connectionDrawerOpen = false;
      }
    };
    const openHistory = async () => {
      await page.locator('[data-testid="history-button"]').click();
      await page.waitForSelector('[data-testid="history-drawer"]');
      historyDrawerOpen = true;
    };
    const closeHistory = async () => {
      if (historyDrawerOpen) {
        await page.locator('[data-testid="history-close"]').click();
        await page.waitForSelector('[data-testid="history-drawer"]', { state: 'hidden' });
        historyDrawerOpen = false;
      }
    };
    const launch = async (connection, options = {}) => {
      const pair = await openMcpClient(connection, options);
      clients.push(pair);
      return pair;
    };
    const assertUnauthorized = async (raw, label) => {
      expect(raw.isError === true, `${label} should return an MCP tool error`);
      expect(/^Unauthorized:/.test(raw.text), `${label} should be unauthorized: ${raw.text}`);
      expect(raw.data === null, `${label} must not return data`);
    };
    const schemaKeyList = (schema) => schema.fields.map((field) => field.key).join(',');

    try {
      expect(
        nb.listConnections().every((connection) => connection.hasToken === false),
        'connections should have no tokens before the P3-03 check',
      );
      expect(nb.getConnection('claude')?.policy === 'direct', 'the existing claude connection should still be direct');
      const legacy = await launch('claude');
      const legacyBefore = await callMcpRaw(legacy.client, 'list_tags');
      expect(!legacyBefore.isError && legacyBefore.data.connection.name === 'claude', 'the legacy no-token connection should still work');
      expect(legacyBefore.data.tags.some((tag) => tag.name === 'book'), 'legacy list_tags should still return the book tag');

      // Add two temporary connections through the real drawer. A uses approval, B direct.
      await openConnections();
      await page.locator('[data-testid="connection-name-input"]').fill(connectionA);
      await page.locator('[data-testid="connection-policy-input"]').selectOption('approval');
      await page.locator('[data-testid="connection-add"]').click();
      await page.waitForSelector(`[data-testid="connection-${connectionA}"]`);
      await page.locator('[data-testid="connection-name-input"]').fill(connectionB);
      await page.locator('[data-testid="connection-policy-input"]').selectOption('direct');
      await page.locator('[data-testid="connection-add"]').click();
      await page.waitForSelector(`[data-testid="connection-${connectionB}"]`);
      expect(nb.getConnection(connectionA)?.policy === 'approval', 'temporary approval connection missing');
      expect(nb.getConnection(connectionB)?.policy === 'direct', 'temporary direct connection missing');
      for (const connection of [connectionA, connectionB]) {
        expect(
          (await page.locator(`[data-testid="connection-token-status-${connection}"]`).getAttribute('data-state')) === 'none',
          `new connection ${connection} should start with no token`,
        );
        expect(
          ((await page.locator(`[data-testid="connection-token-status-${connection}"]`).textContent()) ?? '').trim() ===
            'No token set',
          `new connection ${connection} should show no-token status`,
        );
      }

      // Generate a one-time token for each connection and read it from the field, not the clipboard.
      await page.locator(`[data-testid="connection-token-generate-${connectionA}"]`).click();
      await page.waitForSelector(`[data-testid="connection-token-value-${connectionA}"]`);
      tokenA = await waitFor(
        async () => {
          const value = await page.locator(`[data-testid="connection-token-value-${connectionA}"]`).inputValue();
          return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
        },
        'the approval connection did not show its generated token',
      );
      await page.locator(`[data-testid="connection-token-generate-${connectionB}"]`).click();
      await page.waitForSelector(`[data-testid="connection-token-value-${connectionB}"]`);
      tokenB = await waitFor(
        async () => {
          const value = await page.locator(`[data-testid="connection-token-value-${connectionB}"]`).inputValue();
          return /^[A-Za-z0-9_-]{43}$/.test(value) && value !== tokenA ? value : null;
        },
        'the direct connection did not show a distinct generated token',
      );
      for (const [connection, token] of [
        [connectionA, tokenA],
        [connectionB, tokenB],
      ]) {
        expect(
          (await page.locator(`[data-testid="connection-token-status-${connection}"]`).getAttribute('data-state')) === 'active',
          `${connection} should show an active token`,
        );
        expect(
          await page.locator(`[data-testid="connection-token-value-${connection}"]`).getAttribute('readonly') !== null,
          `${connection} token field should be read only`,
        );
        expect(
          ((await page.locator(`[data-testid="connection-token-generate-${connection}"]`).textContent()) ?? '').trim() ===
            'Rotate token',
          `${connection} should offer Rotate token after its first token`,
        );
        expect(
          await page.locator(`[data-testid="connection-token-revoke-${connection}"]`).isVisible(),
          `${connection} should offer Revoke token`,
        );
        const help = (await page.locator(`[data-testid="connection-token-help-${connection}"]`).textContent()) ?? '';
        expect(help.includes('--token') && help.includes('ENDPAPER_CONNECTION_TOKEN'), `${connection} token help is missing CLI guidance`);
        expect(help.includes(token) === false, `${connection} token help must not embed the actual token`);
        const command = (await page.locator(`[data-testid="mcp-command-${connection}"]`).textContent()) ?? '';
        expect(command.includes('--notebook') && command.includes(connection), `${connection} MCP command is missing its arguments`);
        expect(command.includes(token) === false, `${connection} MCP command must not embed the actual token`);
      }
      const drawerText = (await page.locator('[data-testid="connections-drawer"]').textContent()) ?? '';
      expect(!drawerText.includes(tokenA) && !drawerText.includes(tokenB), 'drawer text must not expose token values');

      // The copy control either copies or falls back to selecting the read-only field.
      await page.locator(`[data-testid="connection-token-copy-${connectionA}"]`).click();
      const copyStatus = await waitFor(async () => {
        const locator = page.locator(`[data-testid="connection-token-copy-status-${connectionA}"]`);
        if ((await locator.count()) === 0) return null;
        return (await locator.textContent())?.trim() || null;
      }, 'the token copy control did not report a result');
      expect(
        copyStatus === 'Token copied.' || copyStatus === 'Copy failed. The token is selected; copy it manually.',
        `unexpected copy status: ${copyStatus}`,
      );
      expect(
        (await page.locator(`[data-testid="connection-token-value-${connectionA}"]`).inputValue()) === tokenA,
        'the read-only token field changed after copy',
      );

      // The expanded token controls fit the real drawer at both supported widths.
      for (const width of [1024, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await waitFor(async () => (await page.evaluate(() => window.innerWidth)) === width, `window did not resize to ${width}px for connections`);
        await page.waitForTimeout(80);
        const metrics = await page.evaluate(
          ({ first, second }) => {
            const box = (id) => {
              const element = document.querySelector(`[data-testid="${id}"]`);
              if (!element) return null;
              const rect = element.getBoundingClientRect();
              return { left: rect.left, right: rect.right, width: rect.width, height: rect.height };
            };
            const drawer = document.querySelector('[data-testid="connections-drawer"]');
            const ids = [
              'connection-name-input',
              'connection-policy-input',
              'connection-add',
              'connections-close',
              `mcp-command-${first}`,
              `connection-policy-${first}`,
              `connection-token-status-${first}`,
              `connection-token-generate-${first}`,
              `connection-token-revoke-${first}`,
              `connection-token-value-${first}`,
              `connection-token-copy-${first}`,
              `connection-token-help-${first}`,
              `mcp-command-${second}`,
              `connection-token-status-${second}`,
              `connection-token-generate-${second}`,
              `connection-token-revoke-${second}`,
              `connection-token-value-${second}`,
              `connection-token-copy-${second}`,
              `connection-token-help-${second}`,
            ];
            return {
              width: window.innerWidth,
              documentWidth: document.documentElement.scrollWidth,
              drawer: drawer
                ? (() => {
                    const rect = drawer.getBoundingClientRect();
                    return {
                      left: rect.left,
                      right: rect.right,
                      width: rect.width,
                      scrollWidth: drawer.scrollWidth,
                      clientWidth: drawer.clientWidth,
                    };
                  })()
                : null,
              cards: [first, second].map((name) => box(`connection-${name}`)),
              controls: ids.map((id) => ({ id, box: box(id) })),
            };
          },
          { first: connectionA, second: connectionB },
        );
        expect(metrics.width === width, `connections viewport width ${metrics.width}, expected ${width}`);
        expect(metrics.documentWidth <= width + 1, `connections drawer scrolls the page sideways at ${width}px: ${JSON.stringify(metrics)}`);
        expect(
          metrics.drawer && metrics.drawer.left >= -1 && metrics.drawer.right <= width + 1,
          `connections drawer leaves the viewport at ${width}px: ${JSON.stringify(metrics.drawer)}`,
        );
        expect(
          metrics.drawer && metrics.drawer.scrollWidth <= metrics.drawer.clientWidth + 1,
          `connections drawer scrolls sideways at ${width}px: ${JSON.stringify(metrics.drawer)}`,
        );
        for (const card of metrics.cards) {
          expect(card && card.width > 200 && card.left >= -1 && card.right <= width + 1, `connection card leaves the drawer at ${width}px`);
        }
        for (const control of metrics.controls) {
          expect(
            control.box && control.box.width > 0 && control.box.left >= -1 && control.box.right <= width + 1,
            `connection control ${control.id} leaves the viewport at ${width}px: ${JSON.stringify(control.box)}`,
          );
        }
        await shot(`35-connections-tokens-${width}.png`);
      }
      await page.setViewportSize(originalViewport);
      await waitFor(
        async () => (await page.evaluate(() => window.innerWidth)) === originalViewport.width,
        'window did not return to its original width after connection layout checks',
      );

      // Closing the drawer discards the plaintext fields. Reopening shows active status only.
      await closeConnections();
      const stateText = await page.evaluate(async () => JSON.stringify(await window.endpaper.getState()));
      const storageText = await page.evaluate(() => JSON.stringify({ ...localStorage }));
      for (const token of [tokenA, tokenB]) {
        expect(!stateText.includes(token), 'renderer state must not expose a plaintext connection token');
        expect(!stateText.includes(sha256(token)), 'renderer state must not expose a token hash');
        expect(!storageText.includes(token), 'localStorage must not contain a plaintext connection token');
      }
      await openConnections();
      for (const connection of [connectionA, connectionB]) {
        expect(
          (await page.locator(`[data-testid="connection-token-value-${connection}"]`).count()) === 0,
          `${connection} plaintext token should be gone after closing the drawer`,
        );
        expect(
          (await page.locator(`[data-testid="connection-token-status-${connection}"]`).getAttribute('data-state')) === 'active',
          `${connection} token should still be active after reopening the drawer`,
        );
      }
      await closeConnections();

      // SQLite stores only SHA-256 hashes, never the plaintext token.
      for (const [connection, token] of [
        [connectionA, tokenA],
        [connectionB, tokenB],
      ]) {
        const row = raw.prepare('SELECT token_hash FROM connections WHERE name = ?').get(connection);
        expect(row?.token_hash === sha256(token), `${connection} token_hash is not the SHA-256 of its token`);
        expect(row.token_hash !== token, `${connection} stored the plaintext token`);
      }
      const rawBytes = ['', '-wal', '-shm']
        .filter((suffixPart) => existsSync(`${notebookPath}${suffixPart}`))
        .map((suffixPart) => readFileSync(`${notebookPath}${suffixPart}`).toString('latin1'))
        .join('\n');
      expect(!rawBytes.includes(tokenA) && !rawBytes.includes(tokenB), 'SQLite bytes must not contain a plaintext connection token');

      const clientA = await launch(connectionA, { token: tokenA });
      const clientB = await launch(connectionB, { token: tokenB });
      const readA = await callMcpRaw(clientA.client, 'get_tag_schema', { tag: '#BOOK' });
      expect(!readA.isError && readA.data.connection.name === connectionA, 'authorized get_tag_schema failed');
      expect(JSON.stringify(readA.data.schema.fields) === JSON.stringify(baselineSchema.fields), 'get_tag_schema should return the seeded #book fields');

      const noTokenA = await launch(connectionA);
      const wrongA = await launch(connectionA, { token: wrongToken });
      const crossB = await launch(connectionB, { token: tokenA });
      const crossA = await launch(connectionA, { token: tokenB });
      assertUnauthorized(await callMcpRaw(noTokenA.client, 'list_tags'), 'missing token list_tags');
      assertUnauthorized(await callMcpRaw(wrongA.client, 'list_tags'), 'wrong token list_tags');
      assertUnauthorized(await callMcpRaw(crossB.client, 'list_tags'), 'connection A token used for connection B');
      assertUnauthorized(await callMcpRaw(crossA.client, 'list_tags'), 'connection B token used for connection A');
      const wrongText = (await callMcpRaw(wrongA.client, 'list_tags')).text;
      expect(!wrongText.includes(tokenA) && !wrongText.includes(tokenB) && !wrongText.includes(wrongToken), 'unauthorized errors must not echo secrets');
      const deniedRevision = nb.getRevision();
      const deniedOps = nb.listOps(5000).length;
      assertUnauthorized(
        await callMcpRaw(noTokenA.client, 'update_tag_schema', {
          tag: 'book',
          fields: [...baselineSchema.fields, { key: 'unauthorizedTemp', label: 'Unauthorized temp', type: 'text' }],
        }),
        'missing token update_tag_schema',
      );
      assertUnauthorized(
        await callMcpRaw(noTokenA.client, 'update_entity_fields', { id: 'book-hobbit', fields: { rating: 0 } }),
        'missing token update_entity_fields',
      );
      expect(nb.getRevision() === deniedRevision && nb.listOps(5000).length === deniedOps, 'unauthorized MCP calls must not write ops');
      expect(JSON.stringify(nb.getTag('book').fields) === JSON.stringify(baselineSchema.fields), 'unauthorized MCP calls must not change the schema');
      expect(nb.getEntity('book-hobbit').fields.rating === baselineFields.rating, 'unauthorized MCP calls must not change entity fields');

      // Scoped page reads work for an approval connection.
      const pagesA = await callMcpRaw(clientA.client, 'list_pages');
      expect(!pagesA.isError && pagesA.data.connection.name === connectionA, 'list_pages should work for the approval connection');
      expect(JSON.stringify(pagesA.data.pages) === JSON.stringify(nb.listPages()), 'list_pages should return the canonical page order');
      expect(pagesA.data.pages.some((page) => page.id === 'page-today'), 'list_pages should include page-today');
      const pageA = await callMcpRaw(clientA.client, 'get_page', { pageId: 'page-today' });
      expect(!pageA.isError && pageA.data.page.id === 'page-today', 'get_page should return page-today');
      expect(JSON.stringify(pageA.data.blocks) === JSON.stringify(nb.getPageContent('page-today').blocks), 'get_page blocks differ from core page content');
      expect(
        pageA.data.blocks.length === nb.getPageContent('page-today').blocks.length,
        `get_page should return every page-today content block, got ${pageA.data.blocks.length}`,
      );
      expect(pageA.data.blocks.every((block) => block.kind !== 'page' && block.id !== 'page-today'), 'get_page must exclude the page row');
      expect(
        pageA.data.blocks.find((block) => block.id === 'b-hobbit-note')?.parentId === 'book-hobbit',
        'get_page should preserve nested parent ids',
      );
      expect(pageA.data.blocks.find((block) => block.text === 'The Hobbit')?.tag === 'book', 'get_page should include block tags');

      // Approval schema write: queue, view in History, approve, then undo from History.
      const approvalField = 'agentPendingTemp';
      const approvalFields = [...baselineSchema.fields, { key: approvalField, label: 'Agent pending temp', type: 'text', default: 'queued' }];
      const queued = await callMcpRaw(clientA.client, 'update_tag_schema', { tag: 'book', fields: approvalFields });
      expect(!queued.isError && queued.data.status === 'pending', `approval update_tag_schema should be pending: ${queued.text}`);
      expect(queued.data.connection.name === connectionA, 'pending schema response should include the connection');
      expect(queued.data.opIds.length === 1, 'queued schema update should return one op id');
      expect(
        JSON.stringify(queued.data.schema.fields) === JSON.stringify(baselineSchema.fields),
        'pending schema response should show the current schema',
      );
      expect(schemaKeyList(queued.data.pendingSchema) === schemaKeyList({ fields: approvalFields }), 'pending schema response should show the proposed fields');
      const approvalOpId = queued.data.opIds[0];
      trackedOps.push(approvalOpId);
      expect(
        nb.getEntity('book-hobbit').fields[approvalField] === undefined &&
          JSON.stringify(nb.getTag('book').fields) === JSON.stringify(baselineSchema.fields),
        'a pending schema change must not mutate tags or entities',
      );
      await openHistory();
      await page.waitForSelector(`[data-testid="op-row-${approvalOpId}"]`);
      const approvalRow = page.locator(`[data-testid="op-row-${approvalOpId}"]`);
      expect((await approvalRow.getAttribute('data-status')) === 'pending', 'History should show the schema change as pending');
      const pendingSchemaSummary = (await page.locator(`[data-testid="op-summary-${approvalOpId}"]`).textContent()) ?? '';
      expect(
        pendingSchemaSummary.includes(`Agent ${connectionA} updated the fields of #book`),
        `pending schema History summary should show the agent: ${pendingSchemaSummary}`,
      );
      await page.locator(`[data-testid="approve-op-${approvalOpId}"]`).click();
      await waitFor(
        () => nb.getTag('book').fields.some((field) => field.key === approvalField),
        'approving the schema op did not add the field',
      );
      await waitFor(async () => (await approvalRow.getAttribute('data-status')) === 'applied', 'the schema op did not become applied');
      const approvedRead = await callMcpRaw(clientA.client, 'get_tag_schema', { tag: 'book' });
      expect(
        approvedRead.data.schema.fields.some((field) => field.key === approvalField),
        'approved agent schema change is not readable through MCP',
      );
      const approvedEntity = await callMcpRaw(clientA.client, 'get_entity', { id: 'book-hobbit' });
      expect(approvedEntity.data.entity.fields[approvalField] === 'queued', 'approved schema change did not apply the new field default');
      await page.waitForSelector(`[data-testid="undo-op-${approvalOpId}"]`);
      await page.locator(`[data-testid="undo-op-${approvalOpId}"]`).click();
      await waitFor(
        () => JSON.stringify(nb.getTag('book').fields) === JSON.stringify(baselineSchema.fields),
        'undoing the approved schema change did not restore the old schema',
      );
      await waitFor(
        () => nb.getEntity('book-hobbit').fields[approvalField] === undefined,
        'undoing the approved schema change did not remove the temporary field value',
      );
      expect(
        JSON.stringify(nb.getEntity('book-hobbit').fields) === JSON.stringify(baselineFields),
        'undoing the approved schema change did not restore the old entity field map',
      );
      await closeHistory();

      // Direct schema write applies immediately, is attributed, and can be undone.
      const directField = 'agentDirectTemp';
      const directFields = [...baselineSchema.fields, { key: directField, label: 'Agent direct temp', type: 'text', default: 'now' }];
      const applied = await callMcpRaw(clientB.client, 'update_tag_schema', { tag: 'book', fields: directFields });
      expect(!applied.isError && applied.data.status === 'applied', `direct update_tag_schema should apply: ${applied.text}`);
      expect(applied.data.pendingSchema === undefined, 'a direct schema write should not return a pending schema');
      expect(applied.data.connection.name === connectionB, 'direct schema response should include the connection');
      expect(applied.data.opIds.length === 1, 'direct schema write should return one op id');
      const directOpId = applied.data.opIds[0];
      trackedOps.push(directOpId);
      expect(nb.getTag('book').fields.some((field) => field.key === directField), 'direct schema write did not apply the field');
      expect(nb.getEntity('book-hobbit').fields[directField] === 'now', 'direct schema write did not apply the new field default');
      const directRead = await callMcpRaw(clientB.client, 'get_tag_schema', { tag: 'book' });
      expect(directRead.data.schema.fields.some((field) => field.key === directField), 'direct schema write is not readable through MCP');
      const directRecent = await callMcpRaw(clientB.client, 'get_recent_changes', { limit: 50 });
      const directOp = directRecent.data.changes.find((op) => op.id === directOpId);
      expect(
        directOp && directOp.action === 'update_tag_schema' && directOp.actorKind === 'agent' && directOp.actorName === connectionB && directOp.status === 'applied',
        'History should attribute the direct schema op to the direct connection',
      );
      nb.undoOp(directOpId);
      await waitFor(
        () => JSON.stringify(nb.getTag('book').fields) === JSON.stringify(baselineSchema.fields),
        'undoing the direct schema op did not restore the old schema',
      );
      expect(JSON.stringify(nb.getEntity('book-hobbit').fields) === JSON.stringify(baselineFields), 'direct schema undo did not restore the old fields');
      const afterUndoRead = await callMcpRaw(clientA.client, 'get_tag_schema', { tag: 'book' });
      expect(
        JSON.stringify(afterUndoRead.data.schema.fields) === JSON.stringify(baselineSchema.fields),
        'MCP get_tag_schema did not pick up the undone schema without reconnecting',
      );

      // Rotate B's token from the drawer. The old token fails at once; the new token works through the env fallback.
      await openConnections();
      await page.locator(`[data-testid="connection-token-generate-${connectionB}"]`).click();
      await page.waitForSelector(`[data-testid="connection-token-value-${connectionB}"]`);
      const rotatedTokenB = await waitFor(
        async () => {
          const value = await page.locator(`[data-testid="connection-token-value-${connectionB}"]`).inputValue();
          return /^[A-Za-z0-9_-]{43}$/.test(value) && value !== tokenB ? value : null;
        },
        'rotating the direct connection token did not show a new token',
      );
      expect(nb.verifyConnectionToken(connectionB, tokenB) === false, 'the old token should stop verifying after rotation');
      expect(nb.verifyConnectionToken(connectionB, rotatedTokenB) === true, 'the new token should verify after rotation');
      assertUnauthorized(await callMcpRaw(clientB.client, 'list_tags'), 'rotated-out token');
      const rotatedB = await launch(connectionB, { envToken: rotatedTokenB });
      const rotatedTags = await callMcpRaw(rotatedB.client, 'list_tags');
      expect(!rotatedTags.isError && rotatedTags.data.connection.name === connectionB, 'the ENVIRONMENT token fallback should authorize the rotated token');
      tokenB = rotatedTokenB;

      // Revoke both tokens from the drawer, verify immediate rejection, then delete the temporary connections.
      await page.locator(`[data-testid="connection-token-revoke-${connectionA}"]`).click();
      await waitFor(
        async () => (await page.locator(`[data-testid="connection-token-status-${connectionA}"]`).getAttribute('data-state')) === 'none',
        'revoking token A did not update the drawer status',
      );
      expect(nb.getConnection(connectionA).hasToken === false, 'revoking token A did not clear the local hash');
      assertUnauthorized(await callMcpRaw(clientA.client, 'list_tags'), 'revoked token A');
      expect((await page.locator(`[data-testid="connection-token-value-${connectionA}"]`).count()) === 0, 'revoked token A should not remain displayed');
      await page.locator(`[data-testid="connection-token-revoke-${connectionB}"]`).click();
      await waitFor(
        async () => (await page.locator(`[data-testid="connection-token-status-${connectionB}"]`).getAttribute('data-state')) === 'none',
        'revoking token B did not update the drawer status',
      );
      expect(nb.getConnection(connectionB).hasToken === false, 'revoking token B did not clear the local hash');
      expect((await page.locator(`[data-testid="connection-token-value-${connectionB}"]`).count()) === 0, 'revoked token B should not remain displayed');
      assertUnauthorized(await callMcpRaw(rotatedB.client, 'list_tags'), 'revoked rotated token B');
      for (const connection of [connectionA, connectionB]) {
        expect(
          (await page.locator(`[data-testid="connection-token-revoke-${connection}"]`).count()) === 0,
          `${connection} should hide Revoke token after revocation`,
        );
        await page.locator(`[data-testid="connection-delete-${connection}"]`).click();
        await page.waitForSelector(`[data-testid="connection-${connection}"]`, { state: 'hidden' });
        expect(nb.getConnection(connection) === null, `${connection} was not deleted through the UI`);
      }
      await closeConnections();

      expect(JSON.stringify(nb.listConnections()) === baselineConnections, 'cleanup did not restore the original connection list and token state');
      expect(JSON.stringify(nb.listTags()) === baselineTags, 'cleanup did not restore the seeded tag schemas');
      expect(JSON.stringify(nb.getEntity('book-hobbit').fields) === JSON.stringify(baselineFields), 'cleanup did not restore the seeded entity fields');
      const legacyAfter = await callMcpRaw(legacy.client, 'list_tags');
      expect(!legacyAfter.isError && legacyAfter.data.tags.some((tag) => tag.name === 'book'), 'the no-token legacy connection should still work after cleanup');

      return {
        connections: { approval: connectionA, direct: connectionB },
        tokenLength: tokenA.length,
        tokenStorage: 'sqlite sha256 only, not in state, localStorage, sync snapshots or drawer after close',
        pages: { count: pagesA.data.pages.length, pageTodayBlocks: pageA.data.blocks.length },
        approvalSchema: { opId: approvalOpId, queued: 'pending', approved: 'applied', undone: 'restored' },
        directSchema: { opId: directOpId, status: 'applied', undone: true, field: directField },
        rotation: { oldTokenRejected: true, envFallbackAuthorized: true },
        revokedAndDeleted: true,
        layoutWidths: [1024, 1440],
        cleanup: 'temporary connections, tokens and schema fields removed; seeded tags, fields and original connections restored',
      };
    } finally {
      for (const pair of clients) await closeMcpClient(pair);
      try {
        await page.setViewportSize(originalViewport);
      } catch {}
      try {
        await closeHistory();
      } catch {}
      try {
        await closeConnections();
      } catch {}
      try {
        for (const opId of [...trackedOps].reverse()) {
          const op = nb.getOp(opId);
          if (!op) continue;
          if (op.status === 'pending') nb.rejectOp(opId);
          else if (op.status === 'applied' && op.actorKind === 'agent') nb.undoOp(opId);
        }
      } catch {}
      try {
        if (JSON.stringify(nb.getTag('book')?.fields) !== JSON.stringify(baselineSchema.fields)) {
          nb.updateTagSchema('book', baselineSchema.fields);
        }
      } catch {}
      for (const connection of [connectionA, connectionB]) {
        try {
          if (nb.getConnection(connection)) nb.deleteConnection(connection);
        } catch {}
      }
    }
  });

  await step('criterion 36: updater UI stays disabled in normal dev, then reads a local feed through electron-updater', async () => {
    await page.locator('[data-testid="update-open-button"]').click();
    await page.waitForSelector('[data-testid="updates-drawer"]');
    const devStatus = page.locator('[data-testid="update-status"]');
    await waitFor(
      async () => (await devStatus.getAttribute('data-enabled')) === 'false',
      'normal dev launch should leave update checks disabled',
    );
    expect((await devStatus.getAttribute('data-state')) === 'idle', 'normal dev update status should stay idle');
    expect(
      ((await devStatus.textContent()) ?? '').includes('packaged'),
      'disabled updater copy should explain that checks are for packaged builds',
    );
    for (const id of ['update-check-button', 'update-download-button', 'update-install-button']) {
      expect(await page.locator(`[data-testid="${id}"]`).isDisabled(), `${id} should be disabled in normal dev`);
    }
    await page.locator('[data-testid="updates-close"]').click();
    await page.waitForSelector('[data-testid="updates-drawer"]', { state: 'detached' });

    const requests = [];
    const updateBytes = Buffer.from('Endpaper local update feed metadata check. No installer is downloaded.');
    const sha512 = createHash('sha512').update(updateBytes).digest('base64');
    const latestYml = [
      'version: 0.2.0-alpha.2',
      'files:',
      '  - url: Endpaper-Setup-0.2.0-alpha.2.exe',
      `    sha512: ${sha512}`,
      `    size: ${updateBytes.length}`,
      'path: Endpaper-Setup-0.2.0-alpha.2.exe',
      `sha512: ${sha512}`,
      'releaseDate: "2026-12-28T00:00:00.000Z"',
      'releaseName: Endpaper 0.2.0-alpha.2',
      '',
    ].join('\n');
    const feed = createServer((request, response) => {
      const requestUrl = request.url ?? '';
      requests.push(requestUrl);
      if (requestUrl === '/latest.yml' || requestUrl.startsWith('/latest.yml?')) {
        response.writeHead(200, { 'content-type': 'text/yaml' });
        response.end(latestYml);
      } else {
        response.writeHead(404, { 'content-type': 'text/plain' });
        response.end('Not found');
      }
    });
    await new Promise((resolve, reject) => {
      feed.once('error', reject);
      feed.listen(0, '127.0.0.1', resolve);
    });
    const address = feed.address();
    const port = address && typeof address === 'object' ? address.port : 0;
    let updateApp = null;
    try {
      updateApp = await electron.launch({
        executablePath: electronPath,
        args: ['.'],
        cwd: appRoot,
        env: {
          ...env,
          ENDPAPER_NOTEBOOK: path.join(tmp, 'update-Notebook.sqlite'),
          ENDPAPER_USER_DATA_DIR: path.join(tmp, 'update-user-data'),
          ENDPAPER_UPDATE_DEV_FEED_URL: `http://127.0.0.1:${port}/`,
          ENDPAPER_SYNC_INTERVAL_MS: '60000',
        },
      });
      const updatePage = await updateApp.firstWindow();
      updatePage.setDefaultTimeout(15000);
      await updatePage.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
      await updatePage.locator('[data-testid="update-open-button"]').click();
      await updatePage.waitForSelector('[data-testid="updates-drawer"]');
      const status = updatePage.locator('[data-testid="update-status"]');
      await waitFor(
        async () => (await status.getAttribute('data-state')) === 'available',
        'electron-updater did not read the local latest.yml as an available update',
        20000,
      );
      expect((await status.getAttribute('data-enabled')) === 'true', 'dev feed override should enable update checks');
      expect((await status.getAttribute('data-version')) === '0.2.0-alpha.2', 'available status has the wrong version');
      expect(((await status.textContent()) ?? '').includes('0.2.0-alpha.2'), 'available status does not name the version');
      expect(!(await updatePage.locator('[data-testid="update-check-button"]').isDisabled()), 'check should be enabled after an available result');
      expect(!(await updatePage.locator('[data-testid="update-download-button"]').isDisabled()), 'download should be enabled for an available update');
      expect(await updatePage.locator('[data-testid="update-install-button"]').isDisabled(), 'install must stay disabled before a download finishes');
      expect(requests.length > 0, 'the local update feed did not receive a request');
      expect(
        requests.every((requestUrl) => requestUrl === '/latest.yml' || requestUrl.startsWith('/latest.yml?')),
        `unexpected update requests: ${requests.join(', ')}`,
      );
      return {
        devDisabled: true,
        localFeed: 'generic latest.yml',
        state: 'available',
        version: '0.2.0-alpha.2',
        requests,
        downloaded: false,
        installed: false,
      };
    } finally {
      if (updateApp) await updateApp.close().catch(() => {});
      await new Promise((resolve) => feed.close(() => resolve()));
    }
  });

  await step('criterion 37: settings dialog hosts language, system mode follows a zh locale in real Electron, and core messages localize', async () => {
    const viewportBefore = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const dialogLayouts = [];
    for (const width of [1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await waitFor(
        async () => (await page.evaluate(() => window.innerWidth)) === width,
        `window did not resize to ${width}px for the settings dialog check`,
      );
      await openSettings();
      const layout = await page.evaluate(() => {
        const dialog = document.querySelector('[data-testid="settings-dialog"]');
        const rect = dialog.getBoundingClientRect();
        return {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          scrollWidth: dialog.scrollWidth,
          clientWidth: dialog.clientWidth,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
        };
      });
      expect(
        layout.left >= -1 && layout.top >= -1 && layout.right <= layout.innerWidth + 1 && layout.bottom <= layout.innerHeight + 1,
        `settings dialog leaves the ${width}px viewport: ${JSON.stringify(layout)}`,
      );
      expect(
        layout.scrollWidth <= layout.clientWidth + 1,
        `settings dialog overflows sideways at ${width}px: ${JSON.stringify(layout)}`,
      );
      dialogLayouts.push({ width, height: Math.round(layout.bottom - layout.top), fits: true });
      await page.keyboard.press('Escape');
      await waitFor(
        async () => (await page.locator('[data-testid="settings-dialog"]').count()) === 0,
        'Escape did not close the settings dialog',
      );
    }
    await page.setViewportSize({ width: viewportBefore.width, height: viewportBefore.height });
    await waitFor(
      async () => (await page.evaluate(() => window.innerWidth)) === viewportBefore.width,
      'window did not return to its original width after the settings layout check',
    );

    // Focus, keyboard containment, Escape and backdrop dismissal.
    await openSettings();
    expect(
      (await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))) === 'language-select',
      'focus should land on the language select when Settings opens',
    );
    await page.keyboard.press('Tab');
    expect(
      await page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="settings-dialog"]'))),
      'Tab focus must stay inside the modal settings dialog',
    );
    await page.keyboard.press('Escape');
    await waitFor(
      async () => (await page.locator('[data-testid="settings-dialog"]').count()) === 0,
      'Escape did not close the settings dialog after focus moved',
    );
    await openSettings();
    await page.mouse.click(4, 4);
    await waitFor(
      async () => (await page.locator('[data-testid="settings-dialog"]').count()) === 0,
      'clicking the backdrop did not close the settings dialog',
    );

    // Simulate a zh system/browser locale only on this page, from the next reload on.
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'language', { configurable: true, get: () => 'zh-CN' });
      Object.defineProperty(Navigator.prototype, 'languages', { configurable: true, get: () => ['zh-CN', 'zh', 'en'] });
    });

    const baselineData = JSON.stringify({ tags: nb.listTags(), entity: nb.getEntity('book-hobbit') });
    await openSettings();
    await page.locator('[data-testid="language-select"]').selectOption('system');
    await closeSettings();
    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    expect((await page.evaluate(() => navigator.language)) === 'zh-CN', 'the zh-CN navigator.language override was not active');
    await waitFor(
      async () => (await page.evaluate(() => document.documentElement.lang)) === 'zh-CN',
      'system mode with a zh locale did not set document lang zh-CN',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="view-doc"]').textContent())?.trim() === '文档',
      'system mode with a zh locale did not show the Chinese UI',
    );
    expect(
      (await page.evaluate(() => window.localStorage.getItem('endpaper.languagePreference'))) === 'system',
      'choosing System did not store the system preference',
    );
    await openSettings();
    expect(
      (await page.locator('[data-testid="language-select"]').inputValue()) === 'system',
      'Settings should still show the system preference after reload',
    );
    const effectiveHint = page.locator('[data-testid="settings-effective-language"]');
    expect((await effectiveHint.getAttribute('data-effective-language')) === 'zh', 'system mode did not report the effective zh locale');
    expect(
      ((await effectiveHint.textContent()) ?? '').includes('简体中文'),
      'the system-mode hint should name the effective language',
    );
    expect(
      JSON.stringify({ tags: nb.listTags(), entity: nb.getEntity('book-hobbit') }) === baselineData,
      'following the system locale changed notebook data',
    );
    await closeSettings();

    // Explicit English must override the zh navigator locale and survive a reload.
    await setLanguagePreference('en');
    await waitFor(
      async () => (await page.locator('[data-testid="view-doc"]').textContent())?.trim() === 'Document',
      'explicit English did not override the zh system locale',
    );
    await waitFor(
      async () => (await page.evaluate(() => document.documentElement.lang)) === 'en',
      'explicit English did not set document lang en',
    );
    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(
      async () => (await page.locator('[data-testid="view-doc"]').textContent())?.trim() === 'Document',
      'explicit English did not persist across reload under a zh navigator locale',
    );
    expect((await page.evaluate(() => navigator.language)) === 'zh-CN', 'navigator.language should still be overridden to zh-CN');
    expect(
      (await page.evaluate(() => window.localStorage.getItem('endpaper.languagePreference'))) === 'en',
      'explicit English was not stored as en',
    );

    // Explicit zh then core message localization: History summary and a thrown tag error.
    await setLanguagePreference('zh');
    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(
      async () => (await page.locator('[data-testid="view-doc"]').textContent())?.trim() === '文档',
      'explicit zh did not persist across reload',
    );
    const dataBeforeCoreMessages = JSON.stringify({ tags: nb.listTags(), entity: nb.getEntity('book-hobbit') });
    const originalRating = nb.getEntity('book-hobbit').fields.rating;
    const changedRating = originalRating === 5 ? 4 : 5;
    const changed = nb.updateEntityFields('book-hobbit', { rating: changedRating });
    const opId = changed.opIds[0];
    const dataAfterCoreChange = JSON.stringify({ tags: nb.listTags(), entity: nb.getEntity('book-hobbit') });
    expect(
      JSON.stringify({ tags: nb.listTags(), entity: nb.getEntity('book-hobbit') }) !== dataBeforeCoreMessages,
      'the core rating change for the History message check should change data once',
    );
    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector(`[data-testid="op-summary-${opId}"]`);
    const zhSummary = (await page.locator(`[data-testid="op-summary-${opId}"]`).textContent()) ?? '';
    expect(
      zhSummary.includes('你将') && zhSummary.includes('改为') && zhSummary.includes('The Hobbit') && zhSummary.includes('Rating'),
      `History summary was not localized in Chinese: ${zhSummary}`,
    );
    expect(
      zhSummary.includes(String(originalRating)) && zhSummary.includes(String(changedRating)),
      `localized History summary lost its field values: ${zhSummary}`,
    );
    await page.locator('[data-testid="history-close"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]', { state: 'hidden' });

    // Duplicate tag name and invalid tag name from the real Tag settings dialog.
    await page.locator('[data-testid="side-tag-book"]').click();
    await page.waitForSelector('[data-testid="table-view"]');
    await page.locator('[data-testid="tag-settings-button"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]');
    await page.locator('[data-testid="tag-name-input"]').fill('task');
    await page.locator('[data-testid="tag-rename-button"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="tag-settings-error"]').textContent())?.trim() === '名为 #task 的标签已存在',
      'duplicate tag rename did not show the localized core error',
    );
    await page.locator('[data-testid="tag-name-input"]').fill('bad name!');
    await page.locator('[data-testid="tag-rename-button"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="tag-settings-error"]').textContent())?.trim() === '无效的标签名称：bad name!',
      'invalid tag rename did not show the localized core error with the raw value',
    );
    await page.locator('[data-testid="tag-settings-close"]').click();
    await page.waitForSelector('[data-testid="tag-settings-dialog"]', { state: 'hidden' });

    expect(
      JSON.stringify({ tags: nb.listTags(), entity: nb.getEntity('book-hobbit') }) === dataAfterCoreChange,
      'localized messages and failed tag validation must not change notebook data',
    );

    // Switching language re-renders the same History row in English.
    const dataAfterCoreMessages = JSON.stringify({ tags: nb.listTags(), entity: nb.getEntity('book-hobbit') });
    await setLanguagePreference('en');
    await waitFor(
      async () => (await page.locator('[data-testid="view-doc"]').textContent())?.trim() === 'Document',
      'switching back to English after the core message check failed',
    );
    await page.locator('[data-testid="history-button"]').click();
    await page.waitForSelector(`[data-testid="op-summary-${opId}"]`);
    const enSummary = (await page.locator(`[data-testid="op-summary-${opId}"]`).textContent()) ?? '';
    expect(
      enSummary.includes('You changed Rating of #book "The Hobbit"') &&
        enSummary.includes(`from ${originalRating} to ${changedRating}`),
      `History summary did not switch back to English: ${enSummary}`,
    );
    await page.locator('[data-testid="history-close"]').click();
    await page.waitForSelector('[data-testid="history-drawer"]', { state: 'hidden' });
    expect(
      JSON.stringify({ tags: nb.listTags(), entity: nb.getEntity('book-hobbit') }) === dataAfterCoreMessages,
      'switching language after the core message check changed notebook data',
    );

    // Clean up: restore the entity field and finish on explicit English.
    if (nb.getEntity('book-hobbit').fields.rating !== originalRating) {
      nb.updateEntityFields('book-hobbit', { rating: originalRating });
    }
    expect(nb.getEntity('book-hobbit').fields.rating === originalRating, 'cleanup did not restore the original rating');
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    expect(
      (await page.evaluate(() => window.localStorage.getItem('endpaper.languagePreference'))) === 'en',
      'the final language preference should be explicit English',
    );
    await waitFor(
      async () => (await page.evaluate(() => document.documentElement.lang)) === 'en',
      'the final document lang should be en',
    );
    return {
      settingsDialog: { layouts: dialogLayouts, focus: 'language-select', escape: true, backdrop: true },
      systemLocale: {
        mechanism: 'page.addInitScript overriding Navigator.prototype.language/languages to zh-CN on this page only, then page.reload()',
        preference: 'system',
        documentLang: 'zh-CN',
        effectiveHint: 'zh',
        restoredExplicitEnglish: true,
      },
      coreMessages: {
        zhSummary: zhSummary.trim(),
        enSummary: enSummary.trim(),
        zhTagError: '名为 #task 的标签已存在',
        zhInvalidTagError: '无效的标签名称：bad name!',
      },
      dataUnchanged: true,
      finalPreference: 'en',
    };
  });

  await step('criterion 38: P3-06 large notebook search and chunked views stay responsive', async () => {
    const SCALE_TAG = 'scalee2e';
    const ARCHIVE_TAG = 'archivee2e';
    const SCALE_ENTITIES = 3000;
    const ARCHIVE_ENTITIES = 1500;
    const STATE_LIMIT = 2000;
    const TABLE_CHUNK = 50;
    const BOARD_CHUNK = 25;
    const GALLERY_CHUNK = 50;
    const CALENDAR_CHUNK = 50;
    const BUDGET_MS = 3000;
    const pad = (value, width) => String(value).padStart(width, '0');
    const scaleId = (index) => `scale-e2e-${pad(index, 4)}`;
    const archiveId = (index) => `archive-e2e-${pad(index, 4)}`;
    const baseline = {
      tags: JSON.stringify(nb.listTags()),
      pages: JSON.stringify(nb.listPages()),
      entities: JSON.stringify(nb.listEntities({ limit: 100000 })),
      today: JSON.stringify(nb.getPage('page-today')),
      revision: nb.getRevision(),
    };
    const savedViewsBefore = JSON.stringify(nb.listSavedViews());
    const timings = {};
    let revisionAfterViewCleanup = 0;
    expect(
      (await page.locator(`[data-testid="side-tag-${SCALE_TAG}"]`).count()) === 0,
      'the temporary scale tag should not exist before criterion 38',
    );

    // Synthetic data lives in the shared notebook file. Inserting it on the
    // test's raw connection adds no op_log row and moves only data_version on
    // the app's connection, so the poll must pick it up without a reload.
    const scaleFields = normalizeTagFields([
      { key: 'status', label: 'Status', type: 'choice', options: ['Backlog', 'Doing', 'Done'] },
      { key: 'score', label: 'Score', type: 'number', default: 0 },
      { key: 'owner', label: 'Owner', type: 'text', default: '' },
      { key: 'note', label: 'Note', type: 'text', default: '' },
      { key: 'due', label: 'Due', type: 'date', default: '' },
      { key: 'doubled', label: 'Doubled', type: 'formula', formula: 'score * 2' },
    ]);
    const archiveFields = normalizeTagFields([
      { key: 'note', label: 'Note', type: 'text', default: '' },
    ]);
    raw.exec('PRAGMA busy_timeout = 5000;');
    let datasetBlocks = 0;
    raw.exec('BEGIN IMMEDIATE');
    try {
      const insertTag = raw.prepare('INSERT INTO tags (name, icon, color, schema_json) VALUES (?, ?, ?, ?)');
      insertTag.run(SCALE_TAG, 'star', 'blue', JSON.stringify(scaleFields));
      insertTag.run(ARCHIVE_TAG, 'tag', 'gray', JSON.stringify(archiveFields));
      const insertPage = raw.prepare(
        "INSERT INTO blocks (id, parent_id, page_parent_id, position, kind, text, tag) VALUES (?, NULL, NULL, ?, 'page', ?, NULL)",
      );
      const insertBlock = raw.prepare(
        'INSERT INTO blocks (id, parent_id, position, kind, text, tag) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertEntity = raw.prepare('INSERT INTO entities (id, tag, fields_json) VALUES (?, ?, ?)');
      for (let page = 1; page <= 3; page += 1) {
        insertPage.run(`scale-e2e-page-${page}`, 100 + page, `Scale E2E Page ${page}`);
        datasetBlocks += 1;
      }
      for (let index = 0; index < SCALE_ENTITIES; index += 1) {
        const id = scaleId(index);
        const parent = `scale-e2e-page-${(index % 3) + 1}`;
        const status = ['Backlog', 'Doing', 'Done'][index % 3];
        const fields = {
          status,
          score: index % 100,
          owner: `Owner ${pad(index % 50, 2)}`,
          note: index === 1500 ? 'needle-marker-e2e-1500' : '',
          due: index % 20 === 0 ? `2026-10-${pad(1 + (Math.floor(index / 20) % 28), 2)}` : '',
        };
        insertBlock.run(id, parent, index + 1, 'bullet', `0 Scale E2E Item ${pad(index, 4)}`, SCALE_TAG);
        insertEntity.run(id, SCALE_TAG, JSON.stringify(fields));
        datasetBlocks += 1;
      }
      for (let index = 0; index < ARCHIVE_ENTITIES; index += 1) {
        const id = archiveId(index);
        const parent = `scale-e2e-page-${(index % 3) + 1}`;
        insertBlock.run(
          id,
          parent,
          SCALE_ENTITIES + index + 1,
          'bullet',
          `Z-Archive E2E Item ${pad(index, 4)}`,
          ARCHIVE_TAG,
        );
        insertEntity.run(id, ARCHIVE_TAG, JSON.stringify({ note: index === 1499 ? 'needle-archive-e2e' : '' }));
        datasetBlocks += 1;
      }
      raw.exec('COMMIT');
    } catch (error) {
      try {
        raw.exec('ROLLBACK');
      } catch {}
      throw error;
    }

    try {
      const expectedEntities = JSON.parse(baseline.entities).length + SCALE_ENTITIES + ARCHIVE_ENTITIES;
      expect(nb.listEntities({ limit: 100000 }).length === expectedEntities, 'the synthetic entities were not inserted');
      expect(nb.getState().entities.length === STATE_LIMIT, 'the app state should hold the first 2000 sorted entities');

      // The app notices the raw insert through data_version and reloads state.
      await waitFor(
        async () => (await page.locator(`[data-testid="side-tag-${SCALE_TAG}"]`).count()) === 1,
        'the open app did not pick up the raw synthetic dataset',
        12000,
      );
      const timeOriginBefore = await page.evaluate(() => performance.timeOrigin);

      // Open the large tag in Table: first paint must render one chunk only.
      let started = Date.now();
      await page.locator(`[data-testid="side-tag-${SCALE_TAG}"]`).click();
      await waitFor(
        async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === `#${SCALE_TAG}`,
        'the scale table did not open',
        8000,
      );
      await waitFor(
        async () => (await page.locator('#bookTable tbody tr').count()) === TABLE_CHUNK,
        `the scale table first paint should render ${TABLE_CHUNK} rows`,
        8000,
      );
      timings.tableOpenMs = Date.now() - started;
      expect(timings.tableOpenMs < BUDGET_MS, `opening the large table took ${timings.tableOpenMs}ms`);
      expect(
        ((await page.locator('[data-testid="table-count"]').textContent()) ?? '').trim() === `${STATE_LIMIT} of ${STATE_LIMIT}`,
        'the table count should describe the full 2000-row filtered set',
      );
      expect((await page.locator('#bookTable tbody tr').count()) === TABLE_CHUNK, 'only one table chunk should be in the DOM');

      started = Date.now();
      await page.locator('[data-testid="table-show-more"]').click();
      await waitFor(
        async () => (await page.locator('#bookTable tbody tr').count()) === TABLE_CHUNK * 2,
        'table-show-more should add the next 50 rows',
        5000,
      );
      timings.tableShowMoreMs = Date.now() - started;
      expect(timings.tableShowMoreMs < BUDGET_MS, `table-show-more took ${timings.tableShowMoreMs}ms`);

      // Filter and sort across the full 2000-row set, not just the rendered chunk.
      const tableFilter = page.locator('[data-testid="table-filter"]');
      await tableFilter.fill('Doing');
      await waitFor(
        async () => ((await page.locator('[data-testid="table-count"]').textContent()) ?? '').trim() === '667 of 2000',
        'the Doing filter should count all 667 matching rows of the full set',
        5000,
      );
      await waitFor(
        async () => (await page.locator('#bookTable tbody tr').count()) === TABLE_CHUNK,
        'changing the filter should reset the table to one chunk',
        5000,
      );
      const scoreHeader = page.locator('th:has([data-testid="sort-score"])');
      await page.locator('[data-testid="sort-score"]').click();
      await waitFor(async () => (await scoreHeader.getAttribute('aria-sort')) === 'ascending', 'Score should sort ascending');
      await page.locator('[data-testid="sort-score"]').click();
      await waitFor(async () => (await scoreHeader.getAttribute('aria-sort')) === 'descending', 'Score should sort descending');
      await waitFor(
        async () =>
          (await page.locator('#bookTable tbody tr').first().getAttribute('data-entity-id')) === 'scale-e2e-0199',
        'Score descending over the full filtered set should lead with item 0199',
        5000,
      );

      // Save this filter and sort as a saved view, change the live state, then
      // reapply the saved view and prove the full-set behavior comes back.
      await page.locator('[data-testid="save-view-open"]').click();
      await page.locator('[data-testid="view-name-input"]').fill('Scale Doing Desc');
      await page.locator('[data-testid="view-save-submit"]').click();
      await waitFor(
        async () => (await page.locator('[data-testid^="saved-view-"]').count()) === 1,
        'the scale saved view was not created',
      );
      const scaleView = nb.listSavedViews().find((view) => view.tag === SCALE_TAG && view.kind === 'table');
      expect(Boolean(scaleView), 'the scale saved view should be stored in the saved_views table');
      expect(
        scaleView.filter === 'Doing' && scaleView.sortField === 'score' && scaleView.sortDirection === 'desc',
        `unexpected scale saved view: ${JSON.stringify(scaleView)}`,
      );
      await tableFilter.fill('');
      await page.locator('[data-testid="sort-name"]').click();
      await waitFor(
        async () => (await page.locator('th:has([data-testid="sort-name"])').getAttribute('aria-sort')) === 'ascending',
        'clearing the saved view sort should sort by Name ascending',
      );
      await waitFor(
        async () => (await page.locator('#bookTable tbody tr').count()) === TABLE_CHUNK,
        'clearing the filter should return to one chunk',
      );
      started = Date.now();
      await page.locator(`[data-testid="saved-view-${scaleView.id}"]`).click();
      await waitFor(async () => (await tableFilter.inputValue()) === 'Doing', 'the saved view did not reapply its filter');
      await waitFor(async () => (await scoreHeader.getAttribute('aria-sort')) === 'descending', 'the saved view did not reapply its Score sort');
      await waitFor(
        async () =>
          (await page.locator('#bookTable tbody tr').count()) === TABLE_CHUNK &&
          (await page.locator('#bookTable tbody tr').first().getAttribute('data-entity-id')) === 'scale-e2e-0199',
        'the reapplied saved view should lead with item 0199 and render one chunk',
        5000,
      );
      timings.savedViewApplyMs = Date.now() - started;
      expect(timings.savedViewApplyMs < BUDGET_MS, `applying the saved view took ${timings.savedViewApplyMs}ms`);

      // Search over the 4500-entity corpus narrows to the unique hit, and a
      // nonsense query reports no matches instead of freezing.
      const searchInput = page.locator('[data-testid="global-search"]');
      await searchInput.click();
      started = Date.now();
      await searchInput.fill('needle-marker-e2e-1500');
      await page.waitForSelector('[data-testid="search-hit-entity-scale-e2e-1500"]', { timeout: 5000 });
      timings.searchHitMs = Date.now() - started;
      expect(timings.searchHitMs < BUDGET_MS, `searching for a unique hit took ${timings.searchHitMs}ms`);
      expect(
        (await page.locator('[data-testid^="search-hit-"]').count()) === 1,
        'the unique needle should narrow search to exactly one hit',
      );
      started = Date.now();
      await searchInput.fill('no-such-p3-06-scale-token-xyzzy');
      await page.waitForSelector('[data-testid="search-empty"]', { timeout: 5000 });
      timings.searchMissMs = Date.now() - started;
      expect(timings.searchMissMs < BUDGET_MS, `searching for a missing token took ${timings.searchMissMs}ms`);
      await page.locator('[data-testid="global-search-clear"]').click();
      await waitFor(
        async () => (await page.locator('[data-testid="search-results"]').count()) === 0,
        'clearing search did not close the results panel',
      );

      // Board: three status columns, 25 cards each on first paint.
      started = Date.now();
      await page.locator('[data-testid="view-board"]').click();
      await waitFor(
        async () => (await page.locator('[data-testid="board-view"] h1').textContent())?.trim() === `#${SCALE_TAG}`,
        'the scale board did not open',
      );
      await waitFor(
        async () => (await page.locator('[data-testid="board-view"] .board-card').count()) === BOARD_CHUNK * 3,
        'the scale board first paint should render 25 cards in each of 3 columns',
        8000,
      );
      timings.boardOpenMs = Date.now() - started;
      expect(timings.boardOpenMs < BUDGET_MS, `opening the large board took ${timings.boardOpenMs}ms`);
      expect(
        ((await page.locator('[data-testid="board-count-Doing"]').textContent()) ?? '').trim() === '667',
        'the board column count should still describe the full filtered set',
      );
      started = Date.now();
      await page.locator('[data-testid="board-show-more"]').click();
      await waitFor(
        async () => (await page.locator('[data-testid="board-view"] .board-card').count()) === BOARD_CHUNK * 6,
        'board-show-more should add 25 cards per column',
        5000,
      );
      timings.boardShowMoreMs = Date.now() - started;
      expect(timings.boardShowMoreMs < BUDGET_MS, `board-show-more took ${timings.boardShowMoreMs}ms`);

      // Gallery: 50 cards first, then 100 after Show more.
      started = Date.now();
      await page.locator('[data-testid="view-gallery"]').click();
      await waitFor(
        async () => (await page.locator('[data-testid="gallery-view"] h1').textContent())?.trim() === `#${SCALE_TAG}`,
        'the scale gallery did not open',
      );
      await waitFor(
        async () => (await page.locator('[data-testid^="gallery-card-"]').count()) === GALLERY_CHUNK,
        'the scale gallery first paint should render 50 cards',
        8000,
      );
      timings.galleryOpenMs = Date.now() - started;
      expect(timings.galleryOpenMs < BUDGET_MS, `opening the large gallery took ${timings.galleryOpenMs}ms`);
      started = Date.now();
      await page.locator('[data-testid="gallery-show-more"]').click();
      await waitFor(
        async () => (await page.locator('[data-testid^="gallery-card-"]').count()) === GALLERY_CHUNK * 2,
        'gallery-show-more should add the next 50 cards',
        5000,
      );
      timings.galleryShowMoreMs = Date.now() - started;
      expect(timings.galleryShowMoreMs < BUDGET_MS, `gallery-show-more took ${timings.galleryShowMoreMs}ms`);

      // Calendar: the month grid is bounded; the undated section renders one
      // 50-chip chunk and grows on demand.
      started = Date.now();
      await page.locator('[data-testid="view-calendar"]').click();
      await waitFor(
        async () => (await page.locator('[data-testid="calendar-view"] h1').textContent())?.trim() === `#${SCALE_TAG}`,
        'the scale calendar did not open',
      );
      await waitFor(
        async () => (await page.locator('[data-testid="calendar-undated-show-more"]').count()) === 1,
        'the calendar undated list should be chunked for the large tag',
        8000,
      );
      expect(
        (await page.locator('[data-testid="calendar-undated"] [data-testid^="calendar-entity-"]').count()) === CALENDAR_CHUNK,
        'the calendar undated list should render only its first 50-chip chunk',
      );
      timings.calendarOpenMs = Date.now() - started;
      expect(timings.calendarOpenMs < BUDGET_MS, `opening the large calendar took ${timings.calendarOpenMs}ms`);
      started = Date.now();
      await page.locator('[data-testid="calendar-undated-show-more"]').click();
      await waitFor(
        async () =>
          (await page.locator('[data-testid="calendar-undated"] [data-testid^="calendar-entity-"]').count()) ===
          CALENDAR_CHUNK * 2,
        'calendar-undated-show-more should add the next 50 chips',
        5000,
      );
      timings.calendarShowMoreMs = Date.now() - started;
      expect(timings.calendarShowMoreMs < BUDGET_MS, `calendar undated show more took ${timings.calendarShowMoreMs}ms`);

      // Back to the table: the saved view is still listed and applies to the
      // full filtered set after the view switch.
      await page.locator('[data-testid="view-table"]').click();
      await waitFor(
        async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === `#${SCALE_TAG}`,
        'the scale table did not reopen',
      );
      await waitFor(
        async () => (await page.locator(`[data-testid="saved-view-${scaleView.id}"]`).count()) === 1,
        'the scale saved view disappeared after switching views',
      );
      await page.locator(`[data-testid="saved-view-${scaleView.id}"]`).click();
      await waitFor(async () => (await page.locator('[data-testid="table-filter"]').inputValue()) === 'Doing', 'the saved view filter was lost after switching views');
      await waitFor(
        async () =>
          (await page.locator('#bookTable tbody tr').count()) === TABLE_CHUNK &&
          (await page.locator('#bookTable tbody tr').first().getAttribute('data-entity-id')) === 'scale-e2e-0199',
        'the saved view sort should apply to the full set after switching views',
        5000,
      );
      expect(
        (await page.evaluate(() => performance.timeOrigin)) === timeOriginBefore,
        'the large-dataset interactions should not reload the window',
      );

      // Cleanup: delete the saved view through the UI, remove the synthetic
      // rows on the raw connection, and prove the baseline is restored.
      await page.locator(`[data-testid="view-delete-${scaleView.id}"]`).click();
      await waitFor(
        async () => (await page.locator('[data-testid^="saved-view-"]').count()) === 0,
        'deleting the scale saved view failed',
      );
      revisionAfterViewCleanup = nb.getRevision();
      expect(revisionAfterViewCleanup > baseline.revision, 'saving and deleting the scale view should append two notebook ops');
      raw.exec('BEGIN IMMEDIATE');
      try {
        raw.prepare("DELETE FROM entities WHERE id LIKE 'scale-e2e-%' OR id LIKE 'archive-e2e-%'").run();
        raw.prepare("DELETE FROM blocks WHERE id LIKE 'scale-e2e-%' OR id LIKE 'archive-e2e-%'").run();
        raw.prepare('DELETE FROM tags WHERE name IN (?, ?)').run(SCALE_TAG, ARCHIVE_TAG);
        raw.exec('COMMIT');
      } catch (error) {
        try {
          raw.exec('ROLLBACK');
        } catch {}
        throw error;
      }
      await waitFor(
        async () => (await page.locator(`[data-testid="side-tag-${SCALE_TAG}"]`).count()) === 0,
        'the open app did not drop the removed scale tag after cleanup',
        12000,
      );
      expect(JSON.stringify(nb.listTags()) === baseline.tags, 'cleanup did not restore the baseline tags');
      expect(JSON.stringify(nb.listPages()) === baseline.pages, 'cleanup did not restore the baseline pages');
      expect(
        JSON.stringify(nb.listEntities({ limit: 100000 })) === baseline.entities,
        'cleanup did not restore the baseline entities',
      );
      expect(JSON.stringify(nb.getPage('page-today')) === baseline.today, 'cleanup did not restore page-today');
      expect(
        nb.getRevision() === revisionAfterViewCleanup,
        'raw dataset cleanup should not append op_log rows after the view delete',
      );
      expect(JSON.stringify(nb.listSavedViews()) === savedViewsBefore, 'cleanup did not restore the baseline saved views');
      await page.locator('[data-testid="view-doc"]').click();
      await page.waitForSelector('[data-testid="document-view"]');
      await waitFor(
        async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
        'the scale check did not return to page-today in document view',
      );
      await waitFor(
        async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
        'save status did not settle after the scale check',
      );
      console.log(
        `[p3-06-e2e] 4500 entities (3000 scalee2e + 1500 archivee2e, ${datasetBlocks} blocks), 2000 in app state; timings ms: ${JSON.stringify(
          timings,
        )}`,
      );
      return {
        dataset: {
          scaleEntities: SCALE_ENTITIES,
          archiveEntities: ARCHIVE_ENTITIES,
          blocks: datasetBlocks,
          pages: 3,
          tags: [SCALE_TAG, ARCHIVE_TAG],
          stateEntities: STATE_LIMIT,
          rawInsertAddedOps: 0,
        },
        chunks: {
          table: TABLE_CHUNK,
          boardPerColumn: BOARD_CHUNK,
          gallery: GALLERY_CHUNK,
          calendarUndated: CALENDAR_CHUNK,
        },
        timingsMs: timings,
        budgetMs: BUDGET_MS,
        search: { hit: 'needle-marker-e2e-1500 -> 1 hit', miss: 'no matches' },
        savedView: { name: 'Scale Doing Desc', filter: 'Doing', sort: 'score desc', fullSetCount: 667, firstRow: 'scale-e2e-0199' },
        cleanup: 'saved view deleted from SQLite, raw rows removed, baseline tags/pages/entities/page-today/saved views compared equal, raw cleanup added no op_log rows',
        noReload: true,
      };
    } finally {
      // Safety cleanup if an assertion failed before the happy-path cleanup.
      try {
        raw.prepare("DELETE FROM entities WHERE id LIKE 'scale-e2e-%' OR id LIKE 'archive-e2e-%'").run();
        raw.prepare("DELETE FROM blocks WHERE id LIKE 'scale-e2e-%' OR id LIKE 'archive-e2e-%'").run();
        raw.prepare('DELETE FROM tags WHERE name IN (?, ?)').run(SCALE_TAG, ARCHIVE_TAG);
      } catch {}
      try {
        for (const view of nb.listSavedViews().filter((candidate) => candidate.tag === SCALE_TAG)) {
          nb.deleteSavedView(view.id);
        }
      } catch {}
    }
  });

  await step('criterion 39: P3-06 external Notebook API and raw SQL edits reach the open app without reload', async () => {
    expect(
      (await page.locator('[data-testid="document-view"]').count()) === 1 &&
        (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'criterion 39 should start on page-today in document view',
    );
    const coreUrl = pathToFileURL(path.resolve(appRoot, '../../packages/core/dist/index.js')).href;
    const scriptPath = path.join(tmp, 'p3-06-external-edit.mjs');
    writeFileSync(
      scriptPath,
      [
        `import { Notebook } from ${JSON.stringify(coreUrl)};`,
        "import { DatabaseSync } from 'node:sqlite';",
        'const [mode, file, entityId, field, value] = process.argv.slice(2);',
        'if (mode === "api") {',
        '  const notebook = Notebook.open(file);',
        '  try { notebook.updateEntityFields(entityId, { [field]: value }); } finally { notebook.close(); }',
        '} else if (mode === "raw") {',
        '  const raw = new DatabaseSync(file);',
        '  try {',
        '    const row = raw.prepare("SELECT fields_json FROM entities WHERE id = ?").get(entityId);',
        '    if (!row) throw new Error("entity missing: " + entityId);',
        '    const fields = JSON.parse(row.fields_json);',
        '    fields[field] = value;',
        '    raw.prepare("UPDATE entities SET fields_json = ? WHERE id = ?").run(JSON.stringify(fields), entityId);',
        '  } finally { raw.close(); }',
        '} else {',
        '  throw new Error("unknown mode: " + mode);',
        '}',
        '',
      ].join('\n'),
    );
    const hobbitBefore = nb.getEntity('book-hobbit');
    const baselineFields = JSON.stringify(hobbitBefore.fields);
    const baselineStoredFields = (
      raw.prepare('SELECT fields_json FROM entities WHERE id = ?').get('book-hobbit')
    ).fields_json;
    const baselineStatus = hobbitBefore.fields.status;
    const baselineAuthor = hobbitBefore.fields.author;
    const baselineRevision = nb.getRevision();
    const baselineTimeOrigin = await page.evaluate(() => performance.timeOrigin);
    const targetStatus = baselineStatus === 'Finished' ? 'Reading' : 'Finished';
    const rawAuthor = `Raw P3-06 ${Date.now()}`;
    const timings = {};
    try {
      // 1) A normal Notebook API edit in a separate OS process: one new op.
      let started = Date.now();
      await execFileAsync(process.execPath, [scriptPath, 'api', notebookPath, 'book-hobbit', 'status', targetStatus]);
      await waitFor(
        async () => (await page.locator('[data-testid="chip-book-hobbit-status"]').textContent())?.trim() === targetStatus,
        'the open app did not show the external Notebook API status edit',
        8000,
      );
      timings.apiEditMs = Date.now() - started;
      expect(timings.apiEditMs < 5000, `the external Notebook API edit took ${timings.apiEditMs}ms to appear`);
      const apiRevision = nb.getRevision();
      expect(apiRevision > baselineRevision, 'the external Notebook API edit should append an op_log row');
      expect(nb.getEntity('book-hobbit').fields.status === targetStatus, 'the external Notebook API edit is not in the shared file');
      expect(
        (await page.evaluate(() => performance.timeOrigin)) === baselineTimeOrigin,
        'the external Notebook API edit reloaded the window',
      );

      // 2) Direct SQL on fields_json with no op_log row. data_version is the
      // only signal, and the revision must be unchanged.
      const revisionBeforeRaw = nb.getRevision();
      const stampBeforeRaw = nb.getChangeStamp();
      started = Date.now();
      await execFileAsync(process.execPath, [scriptPath, 'raw', notebookPath, 'book-hobbit', 'author', rawAuthor]);
      const stampAfterRaw = nb.getChangeStamp();
      expect(stampAfterRaw.revision === revisionBeforeRaw, 'the raw SQL edit must not append an op_log row');
      expect(stampAfterRaw.dataVersion !== stampBeforeRaw.dataVersion, 'the raw SQL edit must move data_version');
      await waitFor(
        async () => (await page.locator('[data-testid="chip-book-hobbit-author"]').textContent())?.trim() === rawAuthor,
        'the open app did not show the raw SQL author edit without an op',
        8000,
      );
      timings.rawEditMs = Date.now() - started;
      expect(timings.rawEditMs < 5000, `the raw SQL edit took ${timings.rawEditMs}ms to appear`);
      expect(nb.getEntity('book-hobbit').fields.author === rawAuthor, 'the raw SQL edit is not in the shared file');
      expect(
        (await page.evaluate(() => performance.timeOrigin)) === baselineTimeOrigin,
        'the raw SQL edit reloaded the window',
      );

      // Restore through the same external paths and wait for the UI and file
      // to match the baseline again.
      await execFileAsync(process.execPath, [scriptPath, 'api', notebookPath, 'book-hobbit', 'status', baselineStatus]);
      await waitFor(
        async () => (await page.locator('[data-testid="chip-book-hobbit-status"]').textContent())?.trim() === baselineStatus,
        'the restored status did not reach the document',
        8000,
      );
      await execFileAsync(process.execPath, [scriptPath, 'raw', notebookPath, 'book-hobbit', 'author', baselineAuthor]);
      await waitFor(
        async () => (await page.locator('[data-testid="chip-book-hobbit-author"]').textContent())?.trim() === baselineAuthor,
        'the restored author did not reach the document',
        8000,
      );
      expect(
        JSON.stringify(nb.getEntity('book-hobbit').fields) === baselineFields,
        'external-edit cleanup did not restore the Hobbit fields',
      );
      expect(
        (await page.evaluate(() => performance.timeOrigin)) === baselineTimeOrigin,
        'external edit cleanup reloaded the window',
      );
      console.log(`[p3-06-e2e] external edits without reload, timings ms: ${JSON.stringify(timings)}`);
      return {
        externalProcess: 'node temp script importing packages/core/dist/index.js (own SQLite connections)',
        apiEdit: {
          field: 'status',
          from: baselineStatus,
          to: targetStatus,
          observedMs: timings.apiEditMs,
          revisionBefore: baselineRevision,
          revisionAfter: apiRevision,
          appendedOp: true,
          noReload: true,
        },
        rawSqlEdit: {
          field: 'author',
          value: rawAuthor,
          observedMs: timings.rawEditMs,
          revisionBefore: revisionBeforeRaw,
          revisionAfter: stampAfterRaw.revision,
          revisionUnchanged: true,
          dataVersionMoved: true,
          noReload: true,
        },
        restore: { status: baselineStatus, author: baselineAuthor, fieldsEqualBaseline: true },
        cleanup: 'temp external script deleted; Hobbit fields restored via the external paths; appended normal op rows remain as history',
      };
    } finally {
      rmSync(scriptPath, { force: true });
      try {
        if (nb.getEntity('book-hobbit').fields.status !== baselineStatus) {
          nb.updateEntityFields('book-hobbit', { status: baselineStatus });
        }
      } catch {}
      try {
        const current = nb.getEntity('book-hobbit');
        if (current && JSON.stringify(current.fields) !== baselineFields) {
          // Restore the exact stored fields_json (source values only).
          raw.prepare('UPDATE entities SET fields_json = ? WHERE id = ?').run(baselineStoredFields, 'book-hobbit');
        }
      } catch {}
    }
  });

  await step('criterion 40: saved views persist in SQLite, export as JSON, migrate once, follow tag changes, and sync encrypted with deletion', async () => {
    const suffix = Date.now().toString(36);
    const tempTag = `p307tag${suffix}`;
    const renamedTag = `${tempTag}renamed`;
    const viewName = `P307View${suffix}`;
    const legacyId = `legacy-p307-${suffix}`;
    const legacyName = `LegacyP307View${suffix}`;
    const otherNotebookPath = path.join(tmp, 'OtherProfileNotebook.sqlite');
    const otherLegacyViews = [{ id: `other-profile-${suffix}`, name: 'Other profile view' }];
    const legacyStorageKey = 'endpaper.savedViews';
    const syncKeys = [
      'serverUrl',
      'notebookId',
      'token',
      'key',
      'deviceId',
      'autoSync',
      'baseRemoteRevision',
      'baseLocalHash',
      'baseSnapshot',
      'lastSyncedAt',
    ];
    const baseline = {
      views: nb.listSavedViews(),
      tags: JSON.stringify(nb.listTags()),
      pages: JSON.stringify(nb.listPages()),
      entities: JSON.stringify(nb.listEntities({ limit: 100000 })),
      today: JSON.stringify(nb.getPage('page-today')),
      trash: JSON.stringify(nb.listTrash()),
      syncState: nb.getSyncStateValues(),
      legacyStore: await page.evaluate((key) => window.localStorage.getItem(key), legacyStorageKey),
    };
    const restoreSyncState = () => {
      const restore = {};
      for (const key of syncKeys) restore[key] = baseline.syncState[key] ?? null;
      nb.setSyncStateValues(restore);
    };
    const tempBlockIds = [`p307-${suffix}-alpha`, `p307-${suffix}-beta`, `p307-${suffix}-gamma`];
    let tempPageId = null;
    let primaryViewId = null;
    let server = null;
    let deviceB = null;
    let syncEvidence = null;
    let renameOpId = null;
    let deleteOpId = null;
    try {
      nb.ensureTag(tempTag);
      nb.updateTagSchema(tempTag, [
        { key: 'status', label: 'Status', type: 'choice', options: ['Open', 'Done'] },
        { key: 'score', label: 'Score', type: 'number', default: 0 },
      ]);
      const tempPage = nb.createPage(`Portable P307 page ${suffix}`);
      tempPageId = tempPage.id;
      nb.savePage(tempPage.id, [
        { id: tempBlockIds[0], kind: 'bullet', text: `Alpha ${suffix}`, tag: tempTag, depth: 0 },
        { id: tempBlockIds[1], kind: 'bullet', text: `Beta ${suffix}`, tag: tempTag, depth: 0 },
        { id: tempBlockIds[2], kind: 'bullet', text: `Gamma ${suffix}`, tag: tempTag, depth: 0 },
      ]);
      nb.updateEntityFields(tempBlockIds[0], { status: 'Open', score: 1 });
      nb.updateEntityFields(tempBlockIds[1], { status: 'Done', score: 3 });
      nb.updateEntityFields(tempBlockIds[2], { status: 'Open', score: 2 });

      await waitFor(
        async () => (await page.locator(`[data-testid="side-tag-${tempTag}"]`).count()) === 1,
        'the open app did not pick up the temporary saved-view tag',
        12000,
      );
      await page.locator(`[data-testid="side-tag-${tempTag}"]`).click();
      await page.waitForSelector('[data-testid="table-view"]');
      await waitFor(
        async () => (await page.locator('[data-testid="table-view"] h1').textContent())?.trim() === `#${tempTag}`,
        'the temporary saved-view table did not open',
      );
      await waitFor(
        async () => (await page.locator('#bookTable tbody tr').count()) === 3,
        'the temporary table should show its three entities',
      );

      const tableFilter = page.locator('[data-testid="table-filter"]');
      await tableFilter.fill(`Alpha ${suffix}`);
      await waitFor(
        async () => (await page.locator('#bookTable tbody tr').count()) === 1,
        'the temporary table filter did not narrow to one row',
      );
      const scoreHeader = page.locator('th:has([data-testid="sort-score"])');
      await page.locator('[data-testid="sort-score"]').click();
      await waitFor(
        async () => (await scoreHeader.getAttribute('aria-sort')) === 'ascending',
        'the temporary table Score sort did not start ascending',
      );
      await page.locator('[data-testid="sort-score"]').click();
      await waitFor(
        async () => (await scoreHeader.getAttribute('aria-sort')) === 'descending',
        'the temporary table Score sort did not become descending',
      );
      const columnsMenu = page.locator('details.columns-menu');
      if (!(await columnsMenu.evaluate((element) => element.open))) {
        await page.locator('[data-testid="columns-toggle"]').click();
      }
      await page.locator('[data-testid="column-checkbox-status"]').uncheck();
      if (await columnsMenu.evaluate((element) => element.open)) {
        await page.locator('[data-testid="columns-toggle"]').click();
      }
      await waitFor(
        async () => (await page.locator('[data-testid="sort-status"]').count()) === 0,
        'hiding Status did not hide its temporary table column',
      );

      await page.locator('[data-testid="save-view-open"]').click();
      await page.locator('[data-testid="view-name-input"]').fill(viewName);
      await page.locator('[data-testid="view-save-submit"]').click();
      await waitFor(
        async () => (await page.locator('[data-testid="view-name-input"]').count()) === 0,
        'saving the temporary view did not close the form',
      );
      const primaryView = await waitFor(
        () => nb.listSavedViews().find((view) => view.tag === tempTag && view.name === viewName),
        'the saved view did not reach the saved_views table',
      );
      primaryViewId = primaryView.id;
      expect(
        primaryView.kind === 'table' &&
          primaryView.filter === `Alpha ${suffix}` &&
          primaryView.sortField === 'score' &&
          primaryView.sortDirection === 'desc' &&
          JSON.stringify(primaryView.columns) === JSON.stringify(['name', 'score']) &&
          !Number.isNaN(Date.parse(primaryView.createdAt)),
        `unexpected SQLite saved view: ${JSON.stringify(primaryView)}`,
      );
      const appStateAfterSave = await page.evaluate(() => window.endpaper.getState());
      expect(
        appStateAfterSave.savedViews.some((view) => view.id === primaryView.id),
        'the real renderer NotebookState did not include the saved view',
      );
      const createOpRow = raw
        .prepare("SELECT id FROM op_log WHERE action = 'create_saved_view' AND target_id = ?")
        .get(primaryView.id);
      expect(Boolean(createOpRow), 'create_saved_view op missing');
      const createOp = nb.getOp(createOpRow.id);
      expect(
        createOp?.targetTable === 'saved_views' && createOp.newValue?.id === primaryView.id,
        `unexpected create_saved_view op: ${JSON.stringify(createOp)}`,
      );
      const profileAfterCreate = await page.evaluate(
        (key) => window.localStorage.getItem(key),
        legacyStorageKey,
      );
      expect(
        profileAfterCreate === null || !profileAfterCreate.includes(viewName),
        'the saved view was still written to localStorage as its persistence',
      );
      expect(
        (await page.locator(`[data-testid="saved-view-${primaryView.id}"]`).getAttribute('aria-pressed')) === 'true',
        'the new SQLite-backed view did not highlight in the real app',
      );

      // Reload: list and view content come back from the notebook file, not a profile store.
      await page.reload();
      await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
      await waitFor(
        async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
        'the saved-view reload did not return to page-today',
      );
      await page.locator(`[data-testid="side-tag-${tempTag}"]`).click();
      await page.waitForSelector('[data-testid="table-view"]');
      await waitFor(
        async () => (await page.locator(`[data-testid="saved-view-${primaryView.id}"]`).count()) === 1,
        'the SQLite-backed saved view did not survive reload',
      );
      expect(
        (await page.locator(`[data-testid="saved-view-${primaryView.id}"]`).getAttribute('aria-pressed')) === 'false',
        'a saved view should not auto-apply after reload',
      );
      await page.locator(`[data-testid="saved-view-${primaryView.id}"]`).click();
      await waitFor(
        async () => (await tableFilter.inputValue()) === `Alpha ${suffix}`,
        'the reloaded saved view did not restore its filter',
      );
      await waitFor(
        async () => (await scoreHeader.getAttribute('aria-sort')) === 'descending',
        'the reloaded saved view did not restore its Score sort',
      );
      expect(
        (await page.locator('#bookTable tbody tr').count()) === 1 &&
          (await page.locator('#bookTable tbody tr').first().getAttribute('data-entity-id')) === tempBlockIds[0] &&
          (await page.locator('[data-testid="sort-status"]').count()) === 0,
        'the reloaded saved view did not restore its rows and visible columns',
      );

      // Real Export MD + JSON includes camelCase savedViews and omits names from Markdown.
      await page.locator('[data-testid="export-button"]').click();
      const exportToast = await waitFor(async () => {
        const text = (await page.locator('[data-testid="toast"]').textContent()) ?? '';
        return text.includes('Exported Markdown and JSON') ? text : null;
      }, 'the real Export button did not report success');
      const exportLines = exportToast.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const exportJsonPath = exportLines.find((line) => line.endsWith('.json'));
      const exportMarkdownPath = exportLines.find((line) => line.endsWith('.md'));
      expect(Boolean(exportJsonPath && exportMarkdownPath), `export toast did not name both files: ${exportToast}`);
      const exportedNotebook = JSON.parse(readFileSync(exportJsonPath, 'utf8'));
      expect(
        Array.isArray(exportedNotebook.savedViews) &&
          exportedNotebook.savedViews.some(
            (view) => view.id === primaryView.id && view.name === viewName && view.tag === tempTag,
          ),
        'JSON export did not include the saved view in its camelCase shape',
      );
      expect(
        !readFileSync(exportMarkdownPath, 'utf8').includes(viewName),
        'Markdown export should omit saved views',
      );

      // Legacy profile data for this path migrates once. Invalid and orphan
      // records are skipped. Only this path's entry is removed; another
      // notebook's legacy entry stays untouched.
      const legacyRecord = {
        id: legacyId,
        tag: tempTag,
        name: legacyName,
        kind: 'table',
        filter: `Gamma ${suffix}`,
        sortField: ' name ',
        sortDirection: 'asc',
        columns: ['status', 'score'],
        createdAt: '2024-02-03T04:05:06.000Z',
      };
      const legacyBadKindId = `legacy-bad-kind-${suffix}`;
      const legacyBadTagId = `legacy-bad-tag-${suffix}`;
      const legacyStore = {
        [notebookPath]: [
          legacyRecord,
          null,
          { ...legacyRecord, id: legacyBadKindId, kind: 'calendar' },
          { ...legacyRecord, id: legacyBadTagId, name: 'No such tag', tag: `missing${suffix}` },
        ],
        [otherNotebookPath]: otherLegacyViews,
      };
      await page.evaluate(
        ({ key, payload }) => window.localStorage.setItem(key, payload),
        { key: legacyStorageKey, payload: JSON.stringify(legacyStore) },
      );
      await page.reload();
      await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
      const migratedView = await waitFor(
        () => nb.listSavedViews().find((view) => view.id === legacyId),
        'the legacy profile view was not migrated into the notebook',
        12000,
      );
      expect(
        migratedView.tag === tempTag &&
          migratedView.name === legacyName &&
          migratedView.filter === `Gamma ${suffix}` &&
          migratedView.sortField === 'name' &&
          JSON.stringify(migratedView.columns) === JSON.stringify(['name', 'status', 'score']) &&
          migratedView.createdAt === legacyRecord.createdAt,
        `legacy migration did not preserve and normalize the view: ${JSON.stringify(migratedView)}`,
      );
      expect(
        !nb.listSavedViews().some((view) => view.id === legacyBadKindId || view.id === legacyBadTagId),
        'invalid or orphan legacy views were imported',
      );
      expect(
        Number(
          raw.prepare("SELECT COUNT(*) AS n FROM op_log WHERE action = 'create_saved_view' AND target_id = ?").get(legacyId).n,
        ) === 1,
        'legacy migration did not append exactly one create_saved_view op',
      );
      await waitFor(async () => {
        const rawStore = await page.evaluate((key) => window.localStorage.getItem(key), legacyStorageKey);
        if (rawStore === null) return false;
        const parsed = JSON.parse(rawStore);
        return (
          !Object.prototype.hasOwnProperty.call(parsed, notebookPath) &&
          JSON.stringify(parsed[otherNotebookPath]) === JSON.stringify(otherLegacyViews)
        );
      }, 'legacy cleanup should remove only the migrated notebook path and keep other profile entries');
      await waitFor(
        async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
        'the migration reload did not return to page-today',
      );
      await page.locator(`[data-testid="side-tag-${tempTag}"]`).click();
      await page.waitForSelector('[data-testid="table-view"]');
      await waitFor(
        async () => (await page.locator(`[data-testid="saved-view-${legacyId}"]`).count()) === 1,
        'the migrated view did not appear in the real table view bar',
      );
      await page.locator(`[data-testid="saved-view-${legacyId}"]`).click();
      await waitFor(
        async () => (await tableFilter.inputValue()) === `Gamma ${suffix}`,
        'the migrated view did not apply its filter',
      );
      await waitFor(
        async () => (await page.locator('#bookTable tbody tr').count()) === 1,
        'the migrated view did not apply its rows',
      );

      // A second reload must not create the migrated view again.
      await page.reload();
      await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
      await waitFor(
        async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
        'the migration idempotence reload did not return to page-today',
      );
      expect(
        nb.listSavedViews().filter((view) => view.id === legacyId).length === 1 &&
          Number(
            raw.prepare("SELECT COUNT(*) AS n FROM op_log WHERE action = 'create_saved_view' AND target_id = ?").get(legacyId).n,
          ) === 1,
        'legacy migration ran twice or duplicated the migrated view',
      );
      const afterSecondMigrationReload = await page.evaluate(
        (key) => window.localStorage.getItem(key),
        legacyStorageKey,
      );
      expect(
        afterSecondMigrationReload !== null &&
          !afterSecondMigrationReload.includes(notebookPath) &&
          afterSecondMigrationReload.includes('Other profile view'),
        'legacy cleanup did not stay limited to the migrated path after reload',
      );

      // Tag rename and delete update or remove SQLite views; History undo of
      // delete_tag restores the tag and the exact saved views.
      await page.locator(`[data-testid="side-tag-${tempTag}"]`).click();
      await page.waitForSelector('[data-testid="table-view"]');
      await page.locator('[data-testid="tag-settings-button"]').click();
      await page.waitForSelector('[data-testid="tag-settings-dialog"]');
      const tagDialog = page.locator('[data-testid="tag-settings-dialog"]');
      await page.locator('[data-testid="tag-name-input"]').fill(renamedTag);
      await page.locator('[data-testid="tag-rename-button"]').click();
      await waitFor(
        () => nb.getTag(renamedTag) !== null && nb.getTag(tempTag) === null,
        'renaming the temporary tag did not persist',
      );
      expect(
        nb.listSavedViews()
          .filter((view) => view.id === primaryViewId || view.id === legacyId)
          .every((view) => view.tag === renamedTag),
        'renaming the tag did not move both SQLite saved views to the new name',
      );
      const renameRow = raw
        .prepare("SELECT id FROM op_log WHERE action = 'rename_tag' AND target_id = ? ORDER BY id DESC LIMIT 1")
        .get(tempTag);
      expect(Boolean(renameRow), 'rename_tag op missing for the saved-view tag');
      renameOpId = renameRow.id;
      await waitFor(
        async () => ((await tagDialog.locator('h2').textContent()) ?? '').includes(`#${renamedTag}`),
        'tag settings did not show the renamed tag',
      );
      await tagDialog.locator('[data-testid="tag-delete-button"]').click();
      await page.locator('[data-testid="tag-delete-confirm"]').waitFor();
      await page.locator('[data-testid="tag-delete-confirm"]').click();
      await waitFor(() => nb.getTag(renamedTag) === null, 'deleting the renamed tag did not persist');
      await waitFor(
        async () => (await page.locator('[data-testid="tag-settings-dialog"]').count()) === 0,
        'tag settings stayed open after deleting the temporary tag',
      );
      expect(
        nb.listSavedViews().filter((view) => view.tag === renamedTag).length === 0,
        'deleting the tag left its saved views behind',
      );
      expect(
        JSON.stringify(nb.listSavedViews()) === JSON.stringify(baseline.views),
        'deleting the temporary tag changed unrelated saved views',
      );
      const deleteRow = raw
        .prepare("SELECT id, old_value FROM op_log WHERE action = 'delete_tag' AND target_id = ? ORDER BY id DESC LIMIT 1")
        .get(renamedTag);
      expect(Boolean(deleteRow), 'delete_tag op missing for the saved-view tag');
      deleteOpId = deleteRow.id;
      const deleteSnapshots = JSON.parse(deleteRow.old_value ?? 'null');
      expect(
        Array.isArray(deleteSnapshots?.savedViews) && deleteSnapshots.savedViews.length === 2,
        'delete_tag payload did not snapshot both saved views for undo',
      );
      await page.locator('[data-testid="history-button"]').click();
      await page.waitForSelector('[data-testid="history-drawer"]');
      await page.locator(`[data-testid="undo-op-${deleteOpId}"]`).click();
      await waitFor(() => nb.getTag(renamedTag) !== null, 'History undo did not restore the deleted tag');
      await waitFor(
        () => {
          const restored = nb.listSavedViews().filter(
            (view) => view.id === primaryViewId || view.id === legacyId,
          );
          return restored.length === 2 && restored.every((view) => view.tag === renamedTag);
        },
        'History undo of delete_tag did not restore both saved views',
      );
      await waitFor(
        async () => (await page.locator(`[data-testid="op-row-${deleteOpId}"]`).getAttribute('data-status')) === 'reverted',
        'delete_tag op was not marked reverted after undo',
      );
      await page.locator('[data-testid="history-close"]').click();
      await waitFor(
        async () => (await page.locator(`[data-testid="side-tag-${renamedTag}"]`).count()) === 1,
        'History undo did not restore the tag in the sidebar',
      );
      await page.locator(`[data-testid="side-tag-${renamedTag}"]`).click();
      await page.waitForSelector('[data-testid="table-view"]');
      await waitFor(
        async () =>
          (await page.locator(`[data-testid="saved-view-${primaryViewId}"]`).count()) === 1 &&
          (await page.locator(`[data-testid="saved-view-${legacyId}"]`).count()) === 1,
        'History undo did not restore the saved views in the real UI',
      );

      // Encrypted transport through a real sync server to a second Notebook.
      // The push carries both views inside the ciphertext; a deletion from
      // device B then comes back through the same server.
      const syncToken = 'p307-sync-token';
      const syncNotebookId = 'e2e-p307-sync';
      const syncPassphrase = 'p307 portable views passphrase';
      server = await startSyncServer(path.join(tmp, 'p307-sync-server.sqlite'), syncToken);
      nb.configureSync({
        serverUrl: server.url,
        notebookId: syncNotebookId,
        passphrase: syncPassphrase,
        token: syncToken,
      });
      const pushed = await nb.syncNow({ force: 'push' });
      expect(pushed.action === 'pushed' && pushed.remoteRevision === 1, `saved-view push=${JSON.stringify(pushed)}`);
      const latest = await syncApiCall(server.url, `/v1/notebooks/${syncNotebookId}/latest`, { token: syncToken });
      expect(latest.status === 200 && latest.body?.revision === 1, 'sync server did not store revision 1');
      expect(latest.body.envelope.alg === 'aes-256-gcm', 'saved-view envelope algorithm mismatch');
      const envelopeText = JSON.stringify(latest.body.envelope);
      for (const secret of [viewName, legacyName]) {
        expect(!envelopeText.includes(secret), `the encrypted envelope leaked a saved-view name: ${secret}`);
        expect(!latest.text.includes(secret), `the sync API response leaked a saved-view name: ${secret}`);
      }
      const serverBytes = Buffer.concat(
        [path.join(tmp, 'p307-sync-server.sqlite'), path.join(tmp, 'p307-sync-server.sqlite-wal'), path.join(tmp, 'p307-sync-server.sqlite-shm')]
          .filter((candidate) => existsSync(candidate))
          .map((candidate) => readFileSync(candidate)),
      ).toString('latin1');
      for (const secret of [viewName, legacyName, syncPassphrase]) {
        expect(!serverBytes.includes(secret), `the sync server file leaked saved-view plaintext or passphrase: ${secret}`);
      }
      deviceB = Notebook.open(path.join(tmp, 'p307-deviceB.sqlite'));
      deviceB.configureSync({
        serverUrl: server.url,
        notebookId: syncNotebookId,
        passphrase: syncPassphrase,
        token: syncToken,
      });
      const bPull = await deviceB.syncNow({ force: 'pull' });
      expect(bPull.action === 'pulled' && bPull.remoteRevision === 1, `device B saved-view pull=${JSON.stringify(bPull)}`);
      const bViews = deviceB.listSavedViews();
      expect(
        bViews.some((view) => view.id === primaryViewId && view.tag === renamedTag && view.name === viewName) &&
          bViews.some((view) => view.id === legacyId && view.tag === renamedTag && view.name === legacyName),
        `device B did not receive both saved views: ${JSON.stringify(bViews)}`,
      );
      expect(
        deviceB.getState().savedViews.some((view) => view.id === primaryViewId && view.name === viewName),
        'device B NotebookState did not include the synced saved view',
      );
      const removedOnB = deviceB.deleteSavedView(legacyId);
      expect(removedOnB.id === legacyId, 'device B did not delete the legacy synced view');
      const bPush = await deviceB.syncNow();
      expect(bPush.action === 'pushed' && bPush.remoteRevision === 2, `device B saved-view deletion push=${JSON.stringify(bPush)}`);
      const pulledBack = await nb.syncNow();
      expect(pulledBack.action === 'pulled' && pulledBack.remoteRevision === 2, `main device saved-view pull-back=${JSON.stringify(pulledBack)}`);
      expect(
        !nb.listSavedViews().some((view) => view.id === legacyId),
        'the synced deletion did not remove the saved view on the first device',
      );
      expect(
        nb.listSavedViews().some((view) => view.id === primaryViewId && view.tag === renamedTag),
        'the synced deletion removed the wrong saved view',
      );
      await waitFor(
        async () =>
          (await page.locator(`[data-testid="saved-view-${legacyId}"]`).count()) === 0 &&
          (await page.locator(`[data-testid="saved-view-${primaryViewId}"]`).count()) === 1,
        'the real app did not show the synced deletion of the legacy saved view',
        12000,
      );
      syncEvidence = {
        notebookId: syncNotebookId,
        revisionAfterPush: 1,
        revisionAfterDeletionPush: 2,
        deviceBPulledBothViews: true,
        deletionSyncedBack: true,
        envelopeContainsViewNames: false,
        serverBytesContainPlaintext: false,
      };
    } finally {
      try {
        restoreSyncState();
      } catch {}
      try {
        deviceB?.close();
      } catch {}
      try {
        server?.child.kill();
      } catch {}
      try {
        for (const view of nb.listSavedViews()) {
          if (
            view.id === primaryViewId ||
            view.id === legacyId ||
            view.tag === tempTag ||
            view.tag === renamedTag
          ) {
            nb.deleteSavedView(view.id);
          }
        }
      } catch {}
      try {
        if (nb.getTag(renamedTag)) nb.deleteTag(renamedTag);
      } catch {}
      try {
        if (nb.getTag(tempTag)) nb.deleteTag(tempTag);
      } catch {}
      try {
        if (tempPageId && nb.listPages().some((candidate) => candidate.id === tempPageId)) {
          nb.deletePage(tempPageId);
        }
      } catch {}
      try {
        if (tempPageId && nb.listTrash().some((entry) => entry.pageId === tempPageId)) {
          nb.purgeTrashPage(tempPageId);
        }
      } catch {}
      try {
        await page.evaluate(
          ({ key, value }) => {
            if (value === null) window.localStorage.removeItem(key);
            else window.localStorage.setItem(key, value);
          },
          { key: legacyStorageKey, value: baseline.legacyStore },
        );
      } catch {}
    }

    expect(
      JSON.stringify(nb.listSavedViews()) === JSON.stringify(baseline.views),
      'saved-view criterion cleanup did not restore the baseline views',
    );
    expect(JSON.stringify(nb.listTags()) === baseline.tags, 'saved-view cleanup did not restore tags');
    expect(JSON.stringify(nb.listPages()) === baseline.pages, 'saved-view cleanup did not restore pages');
    expect(
      JSON.stringify(nb.listEntities({ limit: 100000 })) === baseline.entities,
      'saved-view cleanup did not restore entities',
    );
    expect(JSON.stringify(nb.getPage('page-today')) === baseline.today, 'saved-view cleanup changed page-today');
    expect(JSON.stringify(nb.listTrash()) === baseline.trash, 'saved-view cleanup did not restore trash');
    expect(
      JSON.stringify(nb.getSyncStateValues()) === JSON.stringify(baseline.syncState),
      'saved-view cleanup did not restore the local sync state',
    );
    await waitFor(
      async () =>
        (await page.locator(`[data-testid="side-tag-${tempTag}"]`).count()) === 0 &&
        (await page.locator(`[data-testid="side-tag-${renamedTag}"]`).count()) === 0,
      'the open app still shows a temporary saved-view tag after cleanup',
      12000,
    );
    await page.locator('[data-testid="view-doc"]').click();
    await page.waitForSelector('[data-testid="document-view"]');
    await page.locator('[data-testid="page-page-today"]').click();
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'saved-view criterion did not return to page-today',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'save status did not settle after saved-view checks',
    );
    return {
      savedView: {
        id: primaryViewId,
        name: viewName,
        tag: tempTag,
        renamedTag,
        kind: 'table',
        columns: ['name', 'score'],
        reloads: 4,
        sqliteTable: 'saved_views',
        notebookStateIncludes: true,
        jsonExportIncludes: true,
        markdownExportOmits: true,
      },
      legacyMigration: {
        id: legacyId,
        preservedCreatedAt: true,
        invalidSkipped: 2,
        migratedOnce: true,
        currentPathCleared: true,
        otherPathPreserved: true,
      },
      tagMaintenance: { renameOpId, deleteOpId, renameUpdatedViews: true, undoRestoredViews: true },
      sync: syncEvidence,
      cleanup: {
        views: 'baseline restored',
        tags: 'baseline restored',
        pages: 'baseline restored',
        entities: 'baseline restored',
        trash: 'baseline restored',
        syncState: 'baseline restored',
        localStorage: 'baseline restored',
      },
    };
  });

  await step('criterion 41: P3-08 large attachments stream into the blob store, dedupe, survive reload, open exactly and auto-clean temp files', async () => {
    expect(
      (await page.locator('[data-testid="document-view"]').count()) === 1,
      'criterion 41 should start in document view',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'criterion 41 should start on page-today',
    );
    const baselineBlocks = JSON.stringify(nb.getPage('page-today').blocks);
    const baselineBlobs = JSON.stringify(nb.listAttachmentBlobs());
    const attachmentDir = env.ENDPAPER_ATTACHMENT_TEMP_DIR || path.join(tmpdir(), 'endpaper-attachments');
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const fileName = `large-attachment-${stamp}.bin`;
    const bytes = Buffer.alloc(6 * 1024 * 1024 + 777);
    Buffer.from(`endpaper-large-${stamp}`).copy(bytes, 0);
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = (bytes[index] + index * 31 + (index >> 8)) & 0xff;
    }
    const largePath = path.join(tmp, fileName);
    writeFileSync(largePath, bytes);
    const expectedHash = createHash('sha256').update(bytes).digest('hex');
    const fileInput = page.locator('[data-testid="attach-file-input"]');
    const findAttachment = (name) =>
      nb.getPage('page-today').blocks.find((block) => {
        if (block.kind !== 'attachment') return false;
        try {
          return JSON.parse(block.text).fileName === name;
        } catch {
          return false;
        }
      });

    // A real file on disk above the old 5 MB inline cap goes through the attach input.
    await fileInput.setInputFiles(largePath);
    const block = await waitFor(
      () => findAttachment(fileName),
      'the >5 MB attachment block was not saved',
      20000,
    );
    const spec = JSON.parse(block.text);
    expect(
      spec.version === 2 &&
        spec.fileName === fileName &&
        spec.mimeType === 'application/octet-stream' &&
        spec.size === bytes.length &&
        spec.blobId === expectedHash &&
        !('data' in spec),
      `the >5 MB attachment is not a content-addressed v2 reference: ${block.text}`,
    );
    expect(block.text.length < 400, `large attachment block text should stay small: ${block.text.length}`);
    expect(!block.text.includes(bytes.subarray(0, 96).toString('base64')), 'large attachment block text holds base64 data');
    const info = nb.getAttachmentBlobInfo(spec.blobId);
    expect(info && info.size === bytes.length, 'blob metadata is missing or has the wrong size');
    expect(info.chunkCount > 1, `expected multiple blob chunks, got ${info.chunkCount}`);
    const chunkRows = raw
      .prepare('SELECT seq, data FROM attachment_blob_chunks WHERE blob_id = ? ORDER BY seq')
      .all(spec.blobId);
    expect(chunkRows.length === info.chunkCount, `chunk rows=${chunkRows.length} expected=${info.chunkCount}`);
    expect(
      Buffer.concat(chunkRows.map((row) => Buffer.from(row.data))).equals(bytes),
      'the stored blob chunks do not reassemble to the source file',
    );
    expect(nb.verifyAttachmentBlob(spec.blobId), 'the stored blob does not verify against its SHA-256 id');
    await page.locator(`[data-testid="attachment-${block.id}"]`).waitFor();
    await waitFor(
      async () => (await page.locator(`[data-testid="attachment-name-${block.id}"]`).textContent())?.trim() === fileName,
      'the large attachment card did not show its file name',
    );
    const sizeText = (await page.locator(`[data-testid="attachment-size-${block.id}"]`).textContent())?.trim();
    expect(sizeText === `${(bytes.length / (1024 * 1024)).toFixed(1)} MB`, `large attachment size text is wrong: ${sizeText}`);
    const exported = JSON.parse(nb.exportJSON());
    const exportedBlob = (exported.blobs ?? []).find((candidate) => candidate.id === spec.blobId);
    expect(
      exportedBlob && exportedBlob.chunks.length === info.chunkCount,
      'JSON export does not include the large attachment blob chunks',
    );
    expect(
      Buffer.concat(exportedBlob.chunks.map((chunk) => Buffer.from(chunk, 'base64'))).equals(bytes),
      'JSON export blob chunks do not rebuild the original bytes',
    );
    const syncSnapshot = nb.exportSyncSnapshot('e2e-large-attachments');
    expect(
      syncSnapshot.blobs?.some((blob) => blob.id === spec.blobId && blob.size === bytes.length),
      'the sync snapshot does not include the large attachment blob',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'the large attachment did not finish saving',
    );

    // Reload: the small reference and the rendered card persist.
    await page.reload();
    await page.waitForSelector('[data-testid="save-status"]', { timeout: 20000 });
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'reload after the large attachment did not return to page-today',
    );
    await page.locator(`[data-testid="attachment-${block.id}"]`).waitFor();
    expect(
      (await page.locator(`[data-testid="attachment-name-${block.id}"]`).textContent())?.trim() === fileName &&
        nb.getPage('page-today').blocks.find((candidate) => candidate.id === block.id)?.text === block.text,
      'the large attachment v2 block did not persist across reload',
    );

    // Importing the same bytes again dedupes the blob row and shares the content id.
    await page.locator('[data-testid="attach-file-input"]').setInputFiles(largePath);
    const second = await waitFor(() => {
      const sameFile = nb
        .getPage('page-today')
        .blocks.filter((candidate) => candidate.kind === 'attachment' && candidate.id !== block.id)
        .filter((candidate) => {
          try {
            return JSON.parse(candidate.text).fileName === fileName;
          } catch {
            return false;
          }
        });
      return sameFile.length > 0 ? sameFile[0] : null;
    }, 'importing the same large file twice did not create a second block', 20000);
    expect(
      JSON.parse(second.text).blobId === spec.blobId,
      'the duplicate import did not reuse the same content-addressed blob id',
    );
    expect(
      Number(raw.prepare('SELECT COUNT(*) AS n FROM attachment_blobs WHERE id = ?').get(spec.blobId).n) === 1,
      'duplicate import stored a second blob row',
    );
    expect(
      Number(raw.prepare('SELECT COUNT(*) AS n FROM attachment_blob_chunks WHERE blob_id = ?').get(spec.blobId).n) ===
        info.chunkCount,
      'duplicate import added chunk rows',
    );
    await page.locator(`[data-testid="attachment-remove-${second.id}"]`).click();
    await waitFor(
      () => !nb.getPage('page-today').blocks.some((candidate) => candidate.id === second.id),
      'removing the duplicate large attachment did not delete its block',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'save status did not settle after removing the duplicate attachment',
    );

    // Open writes the stored chunks to a temp file with the exact bytes, then the TTL removes it.
    const beforeOpen = new Set(existsSync(attachmentDir) ? readdirSync(attachmentDir) : []);
    await page.locator(`[data-testid="attachment-open-${block.id}"]`).click();
    const openedPath = await waitFor(() => {
      if (!existsSync(attachmentDir)) return null;
      const entry = readdirSync(attachmentDir).find(
        (candidate) => !beforeOpen.has(candidate) && candidate.endsWith(`-${fileName}`),
      );
      return entry ? path.join(attachmentDir, entry) : null;
    }, 'Open did not write the >5 MB attachment temp file', 15000);
    expect(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/.test(path.basename(openedPath)),
      `large attachment temp file name is not uuid-prefixed: ${openedPath}`,
    );
    expect(readFileSync(openedPath).equals(bytes), 'the opened large attachment temp file does not match the source bytes');
    await waitFor(
      () => !existsSync(openedPath),
      'the opened large attachment temp file was not auto-removed after the TTL',
      20000,
    );

    // Cleanup: remove the attachment through the card, restore the block baseline and drop only this run's blob.
    await page.locator(`[data-testid="attachment-remove-${block.id}"]`).click();
    await waitFor(
      () => !nb.getPage('page-today').blocks.some((candidate) => candidate.id === block.id),
      'removing the large attachment did not delete its block',
    );
    await waitFor(
      () => !nb.getPage('page-today').blocks.some((candidate) => candidate.kind === 'attachment'),
      'other attachment blocks remain on page-today after cleanup',
    );
    expect(JSON.stringify(nb.getPage('page-today').blocks) === baselineBlocks, 'large attachment cleanup did not restore page-today blocks');
    await waitFor(
      async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
      'save status did not settle after removing the large attachment',
    );
    raw.prepare('DELETE FROM attachment_blob_chunks WHERE blob_id = ?').run(spec.blobId);
    raw.prepare('DELETE FROM attachment_blobs WHERE id = ?').run(spec.blobId);
    expect(JSON.stringify(nb.listAttachmentBlobs()) === baselineBlobs, 'large attachment cleanup did not restore blob metadata');
    rmSync(largePath, { force: true });
    return {
      version: 2,
      bytes: bytes.length,
      blockTextBytes: block.text.length,
      chunkCount: info.chunkCount,
      chunkBytes: ATTACHMENT_BLOB_CHUNK_BYTES,
      blobId: spec.blobId,
      deduped: true,
      reloaded: true,
      openedTempFileBytes: bytes.length,
      tempFileAutoRemoved: true,
      jsonExportBlob: true,
      syncSnapshotBlob: true,
      cleanup: 'block, blob rows, source and temp files restored',
    };
  });

  await step('criterion 42: P3-09 deleted-page trash syncs inside encrypted revisions, exports in JSON, restores on a second device, and refreshes the live Trash panel without reload', async () => {
    await waitFor(
      async () => (await page.locator('[data-testid="document-view"]').count()) === 1,
      'criterion 42 should start in document view',
    );
    await waitFor(
      async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Thursday, October 22',
      'criterion 42 should start on page-today',
    );
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const syncNotebookId = `e2e-p309-${suffix}`;
    const syncToken = `p309-token-${suffix}`;
    const syncPassphrase = 'p309 correct horse battery staple';
    const pageTitle = `P309 Trash ${suffix}`;
    const pageText = `P309 trash body ${suffix}`;
    const syncData = path.join(tmp, `p309-sync-${suffix}.sqlite`);
    const baseline = {
      pages: JSON.stringify(nb.listPages()),
      tags: JSON.stringify(nb.listTags()),
      entities: JSON.stringify(nb.listEntities({ limit: 100000 })),
      today: JSON.stringify(nb.getPage('page-today').blocks),
      trash: JSON.stringify(nb.exportSyncSnapshot('p309-baseline').trash ?? []),
      trashMeta: JSON.stringify(nb.listTrash()),
      syncState: { ...nb.getSyncStateValues() },
    };
    const baselineTrashCount = nb.listTrash().length;
    const timeOriginBefore = await page.evaluate(() => performance.timeOrigin);
    const sortedSyncState = () =>
      JSON.stringify(Object.fromEntries(Object.entries(nb.getSyncStateValues()).sort(([a], [b]) => a.localeCompare(b))));
    let server = null;
    let deviceB = null;
    let tempPageId = null;
    let serverTrashRevision = 0;
    try {
      server = await startSyncServer(syncData, syncToken);
      const serverLatest = (id = syncNotebookId) =>
        syncApiCall(server.url, `/v1/notebooks/${id}/latest`, { token: syncToken });
      const serverRevision = async () => {
        const latest = await serverLatest();
        return latest.status === 200 ? Number(latest.body?.revision ?? 0) : 0;
      };

      await page.locator('[data-testid="sync-button"]').click();
      await page.waitForSelector('[data-testid="sync-drawer"]');
      await page.locator('[data-testid="sync-server-url"]').fill(server.url);
      await page.locator('[data-testid="sync-notebook-id"]').fill(syncNotebookId);
      await page.locator('[data-testid="sync-passphrase"]').fill(syncPassphrase);
      await page.locator('[data-testid="sync-token"]').fill(syncToken);
      await page.locator('[data-testid="sync-enable"]').click();
      await page.waitForSelector('[data-testid="sync-now"]');
      await waitFor(async () => (await serverRevision()) >= 1, 'auto-sync did not push the initial encrypted revision', 20000);
      expect((await page.locator('[data-testid="sync-auto"]').isChecked()) === true, 'auto-sync should be on for trash sync');
      await page.locator('[data-testid="sync-close"]').click();

      // Create and type the page through the real app, then delete it through the
      // sidebar confirmation so deletePage writes the trash_pages row.
      const pageIdsBefore = new Set(nb.listPages().map((page) => page.id));
      await page.locator('[data-testid="new-page"]').click();
      await waitFor(() => nb.listPages().length === pageIdsBefore.size + 1, 'temporary P3-09 page was not created');
      const tempPage = nb.listPages().find((page) => !pageIdsBefore.has(page.id));
      expect(Boolean(tempPage), 'could not identify the temporary P3-09 page');
      tempPageId = tempPage.id;
      await waitFor(
        async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === 'Untitled page',
        'new P3-09 page did not open',
      );
      await page.locator(`[data-testid="rename-page-${tempPageId}"]`).click();
      const renameInput = page.locator('[data-testid="rename-page-input"]');
      await renameInput.waitFor();
      await renameInput.fill(pageTitle);
      await renameInput.press('Enter');
      await waitFor(
        () => nb.listPages().find((page) => page.id === tempPageId)?.title === pageTitle,
        'P3-09 page did not rename',
      );
      await waitFor(
        async () => (await page.locator('[data-testid="page-title"]').textContent())?.trim() === pageTitle,
        'renamed P3-09 page did not open',
      );
      await page.waitForTimeout(350);
      await page.locator('.endpaper-editor .blk-text').first().click();
      await page.waitForSelector('.endpaper-editor.ProseMirror-focused');
      await page.waitForTimeout(150);
      await page.keyboard.type(pageText);
      await waitFor(
        () => nb.getPage(tempPageId).blocks.some((block) => block.text.includes(pageText)),
        'typed P3-09 page text was not saved',
        20000,
      );
      await waitFor(
        async () => (await page.locator('[data-testid="save-status"]').textContent())?.trim() === 'Saved',
        'P3-09 page did not settle before delete',
      );
      await waitFor(async () => (await serverRevision()) >= 1, 'server lost the P3-09 setup revision', 20000);
      const beforeDeleteRevision = await serverRevision();

      await page.locator(`[data-testid="delete-page-${tempPageId}"]`).click();
      await page.locator(`[data-testid="confirm-delete-page-${tempPageId}"]`).click();
      await waitFor(
        () => !nb.listPages().some((page) => page.id === tempPageId),
        'P3-09 page was not deleted through the app',
      );
      await waitFor(
        () => nb.listTrash().some((entry) => entry.pageId === tempPageId),
        'P3-09 delete did not write a trash entry',
      );
      const storedRow = raw
        .prepare('SELECT title, deleted_at, snapshot_json FROM trash_pages WHERE page_id = ?')
        .get(tempPageId);
      expect(Boolean(storedRow), 'trash_pages has no row for the deleted P3-09 page');
      expect(storedRow.title === pageTitle, `trash_pages title=${storedRow.title}`);
      expect(typeof storedRow.deleted_at === 'string' && storedRow.deleted_at.length > 0, 'trash_pages deleted_at is missing');
      const storedSnapshot = JSON.parse(storedRow.snapshot_json);
      expect(
        storedSnapshot.page?.text === pageTitle &&
          Array.isArray(storedSnapshot.blocks) &&
          storedSnapshot.blocks.some((block) => String(block.text).includes(pageText)),
        'trash_pages snapshot does not hold the full deleted page content',
      );
      expect(
        !raw.prepare("SELECT value FROM sync_state WHERE key = 'trash.pages'").get(),
        'the legacy trash.pages key still exists after migration',
      );

      if ((await page.locator('[data-testid="trash-panel"]').count()) === 0) {
        await page.locator('[data-testid="trash-toggle"]').click();
      }
      await page.waitForSelector(`[data-testid="trash-entry-${tempPageId}"]`, { timeout: 15000 });
      await waitFor(
        async () => (await page.locator(`[data-testid="trash-entry-${tempPageId}"]`).textContent())?.includes(pageTitle),
        'Trash panel did not show the deleted P3-09 title',
      );
      await shot('42-trash-sync-panel.png');

      await page.locator('[data-testid="export-button"]').click();
      await page.waitForSelector('[data-testid="toast"]');
      const exportToast = (await page.locator('[data-testid="toast"]').textContent()) ?? '';
      const exportPaths = exportToast
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const markdownExportPath = exportPaths.find((line) => line.endsWith('.md'));
      const jsonExportPath = exportPaths.find((line) => line.endsWith('.json'));
      expect(Boolean(markdownExportPath), `could not find Markdown export path in toast: ${exportToast}`);
      expect(Boolean(jsonExportPath), `could not find JSON export path in toast: ${exportToast}`);
      const exportedMarkdown = readFileSync(markdownExportPath, 'utf8');
      expect(
        !exportedMarkdown.includes(pageTitle) && !exportedMarkdown.includes(pageText),
        'Markdown export included deleted-page trash content',
      );
      const exported = JSON.parse(readFileSync(jsonExportPath, 'utf8'));
      const exportedTrash = (exported.trash ?? []).find((entry) => entry.pageId === tempPageId);
      expect(Boolean(exportedTrash), 'JSON export does not include the deleted P3-09 page');
      expect(
        exportedTrash.title === pageTitle &&
          exportedTrash.snapshot?.page?.text === pageTitle &&
          exportedTrash.snapshot.blocks.some((block) => String(block.text).includes(pageText)),
        'JSON export trash entry lost the title or full snapshot',
      );
      expect(
        typeof exportedTrash.deletedAt === 'string' && !('snapshot_json' in exportedTrash),
        'JSON export trash entry is not camelCase',
      );

      const syncKey = deriveSyncKey(syncPassphrase, syncNotebookId);
      const withTrash = await waitFor(async () => {
        const latest = await serverLatest();
        const revision = Number(latest.body?.revision ?? 0);
        if (latest.status !== 200 || revision <= beforeDeleteRevision) return null;
        let remote;
        try {
          remote = decryptSnapshot(latest.body.envelope, syncKey, syncNotebookId);
        } catch {
          return null;
        }
        if (!remote.trash?.some((entry) => entry.pageId === tempPageId)) return null;
        serverTrashRevision = revision;
        return { latest, remote };
      }, 'auto-sync did not push an encrypted revision containing the deleted page', 25000);
      expect(withTrash.latest.body?.envelope?.alg === 'aes-256-gcm', 'trash revision is not AES-256-GCM encrypted');
      expect(!withTrash.latest.text.includes(pageTitle), 'encrypted API response leaked the trashed page title');
      expect(!withTrash.latest.text.includes(pageText), 'encrypted API response leaked the trashed page body');
      const serverFilesText = Buffer.concat(
        [syncData, `${syncData}-wal`, `${syncData}-shm`]
          .filter((candidate) => existsSync(candidate))
          .map((candidate) => readFileSync(candidate)),
      ).toString('latin1');
      expect(!serverFilesText.includes(pageTitle), 'sync server SQLite files leaked the trashed page title');
      expect(!serverFilesText.includes(pageText), 'sync server SQLite files leaked the trashed page body');
      expect(
        Array.isArray(withTrash.remote.trash) &&
          withTrash.remote.trash.some((entry) => entry.pageId === tempPageId && entry.snapshot.page.text === pageTitle),
        'decrypted remote snapshot does not carry the full trash entry',
      );

      deviceB = Notebook.open(path.join(tmp, `p309-device-b-${suffix}.sqlite`));
      deviceB.configureSync({
        serverUrl: server.url,
        notebookId: syncNotebookId,
        passphrase: syncPassphrase,
        token: syncToken,
      });
      const bPull = await deviceB.syncNow({ force: 'pull' });
      expect(bPull.action === 'pulled', `device B trash pull action=${bPull.action}`);
      expect(
        deviceB.listTrash().some((entry) => entry.pageId === tempPageId),
        'device B did not receive the trash metadata',
      );
      expect(
        deviceB.getState().trash.some((entry) => entry.pageId === tempPageId),
        'device B NotebookState did not include the synced trash entry',
      );
      expect(!deviceB.listPages().some((page) => page.id === tempPageId), 'device B should not have the deleted page active');
      expect(
        deviceB.exportSyncSnapshot(syncNotebookId).trash?.some((entry) => entry.pageId === tempPageId),
        'device B snapshot did not include trash',
      );

      const bRestored = deviceB.restoreTrashPage(tempPageId);
      expect(bRestored.title === pageTitle, `device B restored title=${bRestored.title}`);
      expect(!deviceB.listTrash().some((entry) => entry.pageId === tempPageId), 'device B restore left a trash entry');
      expect(
        deviceB.getPage(tempPageId).blocks.some((block) => String(block.text).includes(pageText)),
        'device B restore lost the deleted page content',
      );
      const restoredPush = await deviceB.syncNow();
      expect(restoredPush.action === 'pushed' && restoredPush.remoteRevision > serverTrashRevision,
        `device B restore push=${JSON.stringify(restoredPush)}`);

      await waitFor(
        () =>
          nb.listPages().some((page) => page.id === tempPageId) &&
          !nb.listTrash().some((entry) => entry.pageId === tempPageId),
        'app A did not auto-pull the restored page and trash removal',
        25000,
      );
      await waitFor(
        async () => (await page.locator(`[data-testid="trash-entry-${tempPageId}"]`).count()) === 0,
        'the open Trash panel did not remove the entry after auto-sync',
        20000,
      );
      await waitFor(
        async () => (await page.locator(`[data-testid="page-${tempPageId}"]`).count()) === 1,
        'the sidebar did not show the auto-restored page',
        15000,
      );
      expect(
        (await page.locator('[data-testid="trash-count"]').textContent())?.trim() === String(baselineTrashCount),
        'the trash count did not return after the synced restore',
      );
      expect(
        Math.abs((await page.evaluate(() => performance.timeOrigin)) - timeOriginBefore) < 1,
        'criterion 42 reloaded the Electron renderer during the synced restore',
      );

      // Prove the live panel also picks up a trash addition arriving from
      // another device without a manual toggle or reload.
      const beforeSecondDeleteRevision = await serverRevision();
      deviceB.deletePage(tempPageId);
      const bDeletePush = await deviceB.syncNow();
      expect(bDeletePush.action === 'pushed' && bDeletePush.remoteRevision > beforeSecondDeleteRevision,
        `device B trash delete push=${JSON.stringify(bDeletePush)}`);
      await waitFor(
        () => nb.listTrash().some((entry) => entry.pageId === tempPageId),
        'app A did not auto-pull the trash entry created on device B',
        25000,
      );
      await waitFor(
        async () => (await page.locator(`[data-testid="trash-entry-${tempPageId}"]`).count()) === 1,
        'the open Trash panel did not show the entry arriving from device B',
        20000,
      );
      await waitFor(
        async () => (await page.locator('[data-testid="trash-count"]').textContent())?.trim() === String(baselineTrashCount + 1),
        'the trash count did not update for the entry arriving from device B',
      );

      deviceB.restoreTrashPage(tempPageId);
      const secondRestorePush = await deviceB.syncNow();
      expect(secondRestorePush.action === 'pushed' && secondRestorePush.remoteRevision > bDeletePush.remoteRevision,
        `device B second restore push=${JSON.stringify(secondRestorePush)}`);
      await waitFor(
        () =>
          nb.listPages().some((page) => page.id === tempPageId) &&
          !nb.listTrash().some((entry) => entry.pageId === tempPageId),
        'app A did not auto-pull the second synced restore',
        25000,
      );
      await waitFor(
        async () => (await page.locator(`[data-testid="trash-entry-${tempPageId}"]`).count()) === 0,
        'the open Trash panel did not clear after the second synced restore',
        20000,
      );
      expect(
        Math.abs((await page.evaluate(() => performance.timeOrigin)) - timeOriginBefore) < 1,
        'criterion 42 reloaded the Electron renderer during synced trash updates',
      );
    } finally {
      try {
        deviceB?.close();
      } catch {}
      try {
        server?.child?.kill();
      } catch {}
      try {
        if (tempPageId) {
          if (nb.listPages().some((page) => page.id === tempPageId)) nb.deletePage(tempPageId);
          if (nb.listTrash().some((entry) => entry.pageId === tempPageId)) nb.purgeTrashPage(tempPageId);
        }
      } catch {}
      try {
        if ((await page.locator('[data-testid="sync-drawer"]').count()) > 0) {
          await page.locator('[data-testid="sync-close"]').click();
        }
        await page.locator('[data-testid="sync-button"]').click();
        await page.waitForSelector('[data-testid="sync-drawer"]', { timeout: 4000 });
        if ((await page.locator('[data-testid="sync-disable"]').count()) > 0) {
          await page.locator('[data-testid="sync-disable"]').click();
          await page.waitForSelector('[data-testid="sync-enable"]', { timeout: 6000 });
        }
        await page.locator('[data-testid="sync-close"]').click();
      } catch {}
      try {
        const allKeys = new Set([...Object.keys(nb.getSyncStateValues()), ...Object.keys(baseline.syncState)]);
        const restoreSync = {};
        for (const key of allKeys) restoreSync[key] = baseline.syncState[key] ?? null;
        nb.setSyncStateValues(restoreSync);
      } catch {}
    }

    expect(JSON.stringify(nb.listPages()) === baseline.pages, 'P3-09 cleanup did not restore pages');
    expect(JSON.stringify(nb.listTags()) === baseline.tags, 'P3-09 cleanup did not restore tags');
    expect(JSON.stringify(nb.listEntities({ limit: 100000 })) === baseline.entities, 'P3-09 cleanup did not restore entities');
    expect(JSON.stringify(nb.getPage('page-today').blocks) === baseline.today, 'P3-09 cleanup changed page-today');
    expect(JSON.stringify(nb.listTrash()) === baseline.trashMeta, 'P3-09 cleanup did not restore trash metadata');
    expect(JSON.stringify(nb.exportSyncSnapshot('p309-after').trash ?? []) === baseline.trash, 'P3-09 cleanup did not restore full trash snapshots');
    expect(sortedSyncState() === JSON.stringify(Object.fromEntries(Object.entries(baseline.syncState).sort(([a], [b]) => a.localeCompare(b)))), 'P3-09 cleanup did not restore sync state');
    expect(Math.abs((await page.evaluate(() => performance.timeOrigin)) - timeOriginBefore) < 1, 'P3-09 cleanup reloaded the renderer');
    if ((await page.locator('[data-testid="trash-panel"]').count()) > 0) {
      await page.locator('[data-testid="trash-toggle"]').click();
    }
    return {
      trashPageId: tempPageId,
      contentTable: 'trash_pages',
      legacyKeyRemoved: true,
      trashTableRowIncludesSnapshot: true,
      jsonExportIncludesTrash: true,
      markdownExportUnchanged: true,
      encryptedRevision: serverTrashRevision,
      ciphertextLeakedTitle: false,
      serverBytesLeakedPlaintext: false,
      deviceBPulledTrash: true,
      deviceBRestoredAndPushed: true,
      appAPulledWithoutReload: true,
      trashPanelPickedUpSyncedRestore: true,
      trashPanelPickedUpSyncedAddition: true,
      cleanup: 'pages, blocks, tags, entities, trash and sync state restored',
    };
  });

  const failed = results.filter((r) => !r.ok);
  const meaningfulConsoleErrors = consoleErrors.filter((e) => !/favicon/i.test(e));
  const summary = {
    passed: results.length - failed.length,
    failed: failed.length,
    consoleErrors: meaningfulConsoleErrors,
    expectedConsoleErrors,
    notebookPath,
    artifacts: shots,
    results,
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = failed.length > 0 || meaningfulConsoleErrors.length > 0 ? 1 : 0;
} catch (error) {
  console.error('FATAL', error);
  console.log(JSON.stringify({ results, consoleErrors }, null, 2));
  process.exitCode = 1;
} finally {
  try {
    if (mcpClient) await mcpClient.close();
  } catch {}
  try {
    if (mcpTransport) await mcpTransport.close();
  } catch {}
  try {
    raw?.close();
  } catch {}
  try {
    nb?.close();
  } catch {}
  try {
    if (electronApp) await electronApp.close();
  } catch {}
  if ((process.exitCode ?? 0) === 0) {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
}
