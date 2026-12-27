import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import react from '@vitejs/plugin-react';
import { build as viteBuild } from 'vite';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptDir, '..');
const dist = path.join(appRoot, 'dist');

rmSync(dist, { recursive: true, force: true });

await viteBuild({
  root: path.join(appRoot, 'src/renderer'),
  configFile: false,
  base: './',
  plugins: [react()],
  build: {
    outDir: path.join(dist, 'renderer'),
    emptyOutDir: true,
    target: 'chrome140',
  },
  logLevel: 'warn',
});

const nodeBuild = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  external: ['electron', 'electron-updater'],
  sourcemap: false,
  logLevel: 'warning',
};

await esbuild({
  ...nodeBuild,
  entryPoints: [path.join(appRoot, 'src/main/index.ts')],
  outfile: path.join(dist, 'main/index.cjs'),
});

await esbuild({
  ...nodeBuild,
  entryPoints: [path.join(appRoot, 'src/preload/index.ts')],
  outfile: path.join(dist, 'preload/index.cjs'),
});

await esbuild({
  ...nodeBuild,
  entryPoints: [path.join(appRoot, 'src/mcp/cli.ts')],
  outfile: path.join(dist, 'mcp/cli.cjs'),
});

console.log('Built Endpaper desktop app.');
