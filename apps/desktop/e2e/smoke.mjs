import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';

const require = createRequire(import.meta.url);
const electronPath = require('electron');
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(path.join(tmpdir(), 'endpaper-smoke-'));
const notebookPath = path.join(tmp, 'Notebook.sqlite');
mkdirSync(path.join(appRoot, 'e2e-artifacts'), { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));
delete env.ELECTRON_RUN_AS_NODE;
env.ENDPAPER_NOTEBOOK = notebookPath;

const errors = [];
const electronApp = await electron.launch({
  executablePath: electronPath,
  args: ['.'],
  cwd: appRoot,
  env,
});
try {
  const page = await electronApp.firstWindow();
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForSelector('[data-testid="save-status"]', { timeout: 15000 });
  await page.waitForTimeout(1200);
  console.log('title:', await page.title());
  console.log('h1:', await page.locator('[data-testid="page-title"]').textContent());
  console.log('blocks:', await page.locator('.blk').count());
  console.log('editor html snippet:', (await page.locator('.endpaper-editor').innerHTML()).slice(0, 900));
  console.log('errors:', JSON.stringify(errors));
  await page.screenshot({ path: path.join(appRoot, 'e2e-artifacts', 'smoke.png') });
} finally {
  await electronApp.close();
}
