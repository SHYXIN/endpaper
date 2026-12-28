import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Notebook } from '@endpaper/core';

const defaultExePath = fileURLToPath(new URL('../release/win-unpacked/Endpaper.exe', import.meta.url));
const exePath = process.env.ENDPAPER_SMOKE_EXE ? path.resolve(process.env.ENDPAPER_SMOKE_EXE) : defaultExePath;
const mcpWrapper = path.join(path.dirname(exePath), 'resources', 'endpaper-mcp.cmd');
const tempRoot = mkdtempSync(path.join(tmpdir(), 'endpaper-packaged-'));
const dbPath = path.join(tempRoot, 'Notebook.sqlite');
const userDataDir = path.join(tempRoot, 'user-data');
const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));

const seed = Notebook.open(dbPath);
seed.createConnection('claude', 'approval');
seed.close();

let app;
try {
  app = await electron.launch({
    executablePath: exePath,
    args: [],
    env: {
      ...env,
      ENDPAPER_NOTEBOOK: dbPath,
      ENDPAPER_USER_DATA_DIR: userDataDir,
      ENDPAPER_SYNC_INTERVAL_MS: '60000',
      ENDPAPER_DISABLE_UPDATE_CHECK: '1',
    },
    timeout: 30000,
  });
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="sync-button"]', { timeout: 30000 });
  await page.locator('[data-testid="settings-button"]').click();
  await page.waitForSelector('[data-testid="settings-dialog"]');
  await page.locator('[data-testid="language-select"]').selectOption('zh');
  await page.waitForFunction(() => document.querySelector('[data-testid="view-doc"]')?.textContent?.trim() === '文档');
  await page.locator('[data-testid="language-select"]').selectOption('en');
  await page.locator('[data-testid="settings-close"]').click();
  const info = await page.evaluate(() => window.endpaper.getInfo());
  assert.equal(info.mcpMode, 'bundled');
  assert.equal(info.mcpExecutable.toLowerCase(), mcpWrapper.toLowerCase());
  assert.equal(info.notebookPath, dbPath);
  await page.locator('[data-testid="connections-button"]').click();
  await page.waitForSelector('[data-testid="connections-drawer"]');
  const command = (await page.locator('[data-testid="mcp-command-claude"]').textContent())?.trim() ?? '';
  assert.match(command, /endpaper-mcp\.cmd.*--notebook/);
  assert.ok(!command.includes('--mcp-server'));
  await page.locator('[data-testid="connections-close"]').click();
  console.log(JSON.stringify({ packagedApp: true, mcpMode: info.mcpMode, command }));
  await app.close();
  app = null;

  const transport = new StdioClientTransport({
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/c', mcpWrapper, '--notebook', dbPath, '--connection', 'claude'],
    env,
  });
  const client = new Client({ name: 'endpaper-packaged-smoke', version: '0.0.0' });
  await client.connect(transport);
  const tools = await client.listTools();
  console.log(JSON.stringify({ mcpConnected: true, tools: tools.tools.map((tool) => tool.name) }));
  assert.equal(tools.tools.length, 10);
  const tags = await client.callTool({ name: 'list_tags', arguments: {} });
  const tagsText = tags.content.find((item) => item.type === 'text')?.text ?? '';
  assert.ok(tagsText.includes('book'));
  const search = await client.callTool({ name: 'search_entities', arguments: { query: 'Hobbit' } });
  const searchText = search.content.find((item) => item.type === 'text')?.text ?? '';
  assert.ok(searchText.includes('Hobbit'));
  console.log(JSON.stringify({ bundledMcp: true, toolCount: tools.tools.length, searchPreview: searchText.slice(0, 120) }));
  await client.close();
} finally {
  if (app) await app.close().catch(() => {});
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
      break;
    } catch (error) {
      if (attempt === 19) console.error('Could not remove the smoke test temp folder:', error);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}
