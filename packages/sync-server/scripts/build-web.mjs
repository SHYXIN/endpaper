import { build } from 'esbuild';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = path.join(packageRoot, 'web');
const outDir = path.join(packageRoot, 'dist', 'web');

mkdirSync(outDir, { recursive: true });

// The browser entry bundles its own scrypt implementation and the
// browser-safe core modules. No Node built-ins or server code are imported.
await build({
  entryPoints: [path.join(packageRoot, 'src', 'web', 'app.ts')],
  outfile: path.join(outDir, 'app.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome110', 'safari16.4', 'firefox113'],
  legalComments: 'none',
  sourcemap: false,
  logLevel: 'warning',
});
const leftoverTypeScriptOutput = [
  'app.js.map',
  'app.d.ts',
  'crypto.js',
  'crypto.js.map',
  'crypto.d.ts',
];
for (const file of leftoverTypeScriptOutput) {
  rmSync(path.join(outDir, file), { force: true });
}

const staticFiles = ['index.html', 'app.css', 'manifest.webmanifest', 'sw.js', 'icon.svg'];
for (const file of staticFiles) {
  copyFileSync(path.join(sourceDir, file), path.join(outDir, file));
}
