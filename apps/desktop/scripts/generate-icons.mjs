import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';

const require = createRequire(import.meta.url);
const electronPath = require('electron');
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptDir, '..');
const buildDir = path.join(appRoot, 'build');
const svg = readFileSync(path.join(buildDir, 'icon.svg'), 'utf8');
const workDir = mkdtempSync(path.join(tmpdir(), 'endpaper-icon-'));
const entry = path.join(workDir, 'main.cjs');
const html = [
  '<!doctype html>',
  '<html><head><meta charset="utf-8"><style>',
  'html,body{margin:0;width:1024px;height:1024px;background:transparent;overflow:hidden}',
  'svg{display:block;width:1024px;height:1024px}',
  '</style></head><body>',
  svg,
  '</body></html>',
].join('');

writeFileSync(
  entry,
  [
    "const { app, BrowserWindow } = require('electron');",
    "app.commandLine.appendSwitch('force-device-scale-factor', '1');",
    "const path = require('node:path');",
    'app.whenReady().then(() => {',
    '  const win = new BrowserWindow({',
    '    width: 1024, height: 1024, frame: false, transparent: true, backgroundColor: "#00000000", show: false,',
    '    webPreferences: { offscreen: true, backgroundThrottling: false },',
    '  });',
    `  void win.loadFile(${JSON.stringify(path.join(workDir, 'icon.html'))});`,
    '});',
    '',
  ].join('\n'),
);
writeFileSync(path.join(workDir, 'icon.html'), html);

const sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const linuxSizes = [16, 32, 48, 64, 128, 256, 512, 1024];

function pngSize(buffer) {
  if (buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Icon render did not produce a PNG.');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

let app;
try {
  app = await electron.launch({ executablePath: electronPath, args: [entry], env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' } });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1024, height: 1024 });
  await page.waitForLoadState('load');
  await page.waitForFunction(() => Boolean(document.querySelector('svg')));
  const master = await page.screenshot({ type: 'png', omitBackground: true, animations: 'disabled' });
  if (pngSize(master).width !== 1024 || pngSize(master).height !== 1024) {
    throw new Error(`Icon render was ${JSON.stringify(pngSize(master))}, expected 1024x1024.`);
  }

  const resized = await app.evaluate(({ nativeImage }, payload) => {
    const image = nativeImage.createFromBuffer(Buffer.from(payload.pngBase64, 'base64'));
    const out = {};
    for (const size of payload.sizes) {
      const tile = image.resize({ width: size, height: size, quality: 'best' });
      out[size] = tile.toPNG().toString('base64');
    }
    return out;
  }, { pngBase64: master.toString('base64'), sizes });
  const pngs = new Map(Object.entries(resized).map(([size, value]) => [Number(size), Buffer.from(value, 'base64')]));

  writeFileSync(path.join(buildDir, 'icon.png'), pngs.get(1024));
  mkdirSync(path.join(buildDir, 'icons'), { recursive: true });
  for (const size of linuxSizes) {
    writeFileSync(path.join(buildDir, 'icons', `${size}x${size}.png`), pngs.get(size));
  }

  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  const icoHeader = Buffer.alloc(6);
  icoHeader.writeUInt16LE(0, 0);
  icoHeader.writeUInt16LE(1, 2);
  icoHeader.writeUInt16LE(icoSizes.length, 4);
  const icoDirectory = [];
  const icoImages = [];
  let icoOffset = 6 + icoSizes.length * 16;
  for (const size of icoSizes) {
    const png = pngs.get(size);
    const entryBytes = Buffer.alloc(16);
    entryBytes[0] = size === 256 ? 0 : size;
    entryBytes[1] = size === 256 ? 0 : size;
    entryBytes[2] = 0;
    entryBytes[3] = 0;
    entryBytes.writeUInt16LE(1, 4);
    entryBytes.writeUInt16LE(32, 6);
    entryBytes.writeUInt32LE(png.length, 8);
    entryBytes.writeUInt32LE(icoOffset, 12);
    icoDirectory.push(entryBytes);
    icoImages.push(png);
    icoOffset += png.length;
  }
  writeFileSync(path.join(buildDir, 'icon.ico'), Buffer.concat([icoHeader, ...icoDirectory, ...icoImages]));

  const icnsTypes = [
    ['icp4', 16],
    ['icp5', 32],
    ['icp6', 64],
    ['ic07', 128],
    ['ic08', 256],
    ['ic09', 512],
    ['ic10', 1024],
    ['ic11', 32],
    ['ic12', 64],
    ['ic13', 256],
    ['ic14', 512],
  ];
  const icnsChunks = icnsTypes.map(([type, size]) => {
    const png = pngs.get(size);
    const header = Buffer.alloc(8);
    header.write(type, 0, 'ascii');
    header.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([header, png]);
  });
  const icnsHeader = Buffer.alloc(8);
  icnsHeader.write('icns', 0, 'ascii');
  icnsHeader.writeUInt32BE(8 + icnsChunks.reduce((sum, chunk) => sum + chunk.length, 0), 4);
  writeFileSync(path.join(buildDir, 'icon.icns'), Buffer.concat([icnsHeader, ...icnsChunks]));

  console.log(`Generated Endpaper icons from build/icon.svg: ${sizes.join(', ')} px.`);
} finally {
  if (app) await app.close().catch(() => {});
  rmSync(workDir, { recursive: true, force: true });
}
