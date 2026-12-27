import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const help = [
  'Usage: node apps/desktop/scripts/verify-installer.mjs [--skip-build]',
  '',
  'Builds the Windows NSIS installer, installs it silently into a unique temp directory,',
  'runs the bundled packaged smoke test against the installed app, then uninstalls it.',
  '',
  'Options:',
  '  --skip-build   Reuse the existing installer instead of running pnpm package:win.',
  '',
  'This is Windows-only and refuses to run when Endpaper is already installed or running.',
].join('\n');

const options = process.argv.slice(2);
if (options.includes('--help') || options.includes('-h')) {
  console.log(help);
  process.exit(0);
}
const unknown = options.filter((option) => option !== '--skip-build' && option !== '--preflight');
if (unknown.length) {
  console.error(`Unknown option: ${unknown[0]}\n\n${help}`);
  process.exit(2);
}
const skipBuild = options.includes('--skip-build') || process.env.ENDPAPER_INSTALLER_SKIP_BUILD === '1';
const preflightOnly = options.includes('--preflight');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, message, timeoutMs = 60000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await sleep(250);
  }
  throw new Error(message);
}

function expectedInstallerPath() {
  const pkg = JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  return path.join(appRoot, 'release', `Endpaper-Setup-${pkg.version}.exe`);
}

function existingInstallLocations() {
  const candidates = [];
  if (process.env.LOCALAPPDATA) {
    candidates.push(
      path.join(process.env.LOCALAPPDATA, 'Programs', 'Endpaper', 'Endpaper.exe'),
      path.join(process.env.LOCALAPPDATA, 'Programs', 'endpaper', 'Endpaper.exe'),
      path.join(process.env.LOCALAPPDATA, 'Endpaper', 'Endpaper.exe'),
    );
  }
  for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    if (root) candidates.push(path.join(root, 'Endpaper', 'Endpaper.exe'));
  }
  const found = new Map();
  const add = (candidate) => {
    if (candidate && existsSync(candidate)) found.set(path.resolve(candidate).toLowerCase(), path.resolve(candidate));
  };
  for (const candidate of candidates) add(candidate);

  if (process.platform === 'win32') {
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      "$keys=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
      "Get-ItemProperty $keys | Where-Object { $_.DisplayName -like 'Endpaper*' } | ForEach-Object { if ($_.InstallLocation) { $_.InstallLocation } }",
    ].join('; ');
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 20000,
    });
    for (const line of (result.stdout ?? '').split(/\r?\n/)) {
      const location = line.trim();
      if (location) add(path.join(location, 'Endpaper.exe'));
    }
  }
  return [...found.values()];
}

function isEndpaperRunning() {
  if (process.platform !== 'win32') return false;
  const result = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq Endpaper.exe', '/NH', '/FO', 'CSV'], {
    encoding: 'utf8',
    timeout: 20000,
  });
  return (result.stdout ?? '').toLowerCase().includes('"endpaper.exe"');
}

function assertSafeTempRoot(tempRoot) {
  const resolved = path.resolve(tempRoot);
  const tmp = path.resolve(os.tmpdir());
  const relative = path.relative(tmp, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !path.basename(resolved).startsWith('endpaper-installer-')) {
    throw new Error(`Refusing to remove an unexpected temp path: ${resolved}`);
  }
  return resolved;
}

function run(command, args, runOptions = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', timeout: 180000, ...runOptions });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${result.status ?? 'no status'}`);
}

function findUninstaller(installDir) {
  return readdirSync(installDir).find((name) => /^Uninstall.*\.exe$/i.test(name)) ?? null;
}

function assertInstallation(installDir) {
  for (const relative of [
    'Endpaper.exe',
    'resources/app.asar',
    'resources/app-update.yml',
    'resources/endpaper-mcp.cmd',
    'resources/icon.png',
  ]) {
    if (!existsSync(path.join(installDir, relative))) throw new Error(`Installed app is missing ${relative}`);
  }
  const updateConfig = readFileSync(path.join(installDir, 'resources/app-update.yml'), 'utf8');
  for (const token of ['provider: github', 'owner: SHYXIN', 'repo: endpaper']) {
    if (!updateConfig.includes(token)) throw new Error(`Installed app-update.yml is missing ${token}`);
  }
  return findUninstaller(installDir);
}

async function main() {
  if (process.platform !== 'win32') throw new Error('The installer automation runs only on Windows.');

  const existing = existingInstallLocations();
  if (existing.length) {
    console.error('\nRefusing to run the installer smoke because Endpaper is already installed:');
    for (const location of existing) console.error(`  - ${location}`);
    console.error('The NSIS installer may replace or unregister that installation. Uninstall it first, or run on a clean CI runner.');
    process.exit(1);
  }
  if (isEndpaperRunning()) {
    console.error('\nRefusing to run the installer smoke while Endpaper is running. Close it first.');
    process.exit(1);
  }
  if (preflightOnly) {
    console.log('Preflight OK: no existing Endpaper installation or process was found.');
    return;
  }

  if (!skipBuild) {
    console.log('\nBuilding the Windows installer with pnpm package:win ...');
    run('pnpm', ['package:win'], { cwd: repoRoot, shell: true, timeout: 600000 });
  }

  // Recheck after the build in case an installation appeared while it ran.
  const existingAfterBuild = existingInstallLocations();
  if (existingAfterBuild.length) throw new Error(`Endpaper installation appeared during the build: ${existingAfterBuild[0]}`);
  if (isEndpaperRunning()) throw new Error('Endpaper started running during the build; refusing to touch the system installer state.');

  const installer = expectedInstallerPath();
  if (!existsSync(installer)) throw new Error(`Installer does not exist: ${installer}`);

  const tempRoot = assertSafeTempRoot(mkdtempSync(path.join(os.tmpdir(), 'endpaper-installer-')));
  const installDir = path.join(tempRoot, 'app');
  let installationMayExist = false;
  let uninstallAttempted = false;

  try {
    console.log(`\nInstalling silently into ${installDir} ...`);
    installationMayExist = true;
    // NSIS requires /D= to be the final argument and unquoted. windowsVerbatimArguments
    // keeps that contract even when the temp directory contains spaces.
    run(installer, ['/S', `/D=${installDir}`], {
      windowsVerbatimArguments: true,
      timeout: 180000,
    });
    await waitFor(
      () => existsSync(path.join(installDir, 'Endpaper.exe')),
      'installed Endpaper.exe did not appear',
      60000,
    );
    const uninstaller = assertInstallation(installDir);
    if (!uninstaller) throw new Error('Installed app is missing its uninstaller');

    console.log('\nRunning the bundled smoke test against the installed app ...');
    run(process.execPath, [path.join(appRoot, 'e2e', 'packaged-smoke.mjs')], {
      cwd: appRoot,
      timeout: 180000,
      env: {
        ...process.env,
        ENDPAPER_SMOKE_EXE: path.join(installDir, 'Endpaper.exe'),
        ENDPAPER_DISABLE_UPDATE_CHECK: '1',
      },
    });

    console.log('\nUninstalling silently ...');
    uninstallAttempted = true;
    run(path.join(installDir, uninstaller), ['/S'], { timeout: 180000 });
    await waitFor(
      () => !existsSync(path.join(installDir, 'Endpaper.exe')) && !existsSync(path.join(installDir, uninstaller)),
      'the silent uninstaller did not remove the installed app',
      90000,
    );
    installationMayExist = false;
    console.log(JSON.stringify({
      installer,
      installDir,
      installedResourcesVerified: true,
      installedAppSmoke: true,
      silentlyUninstalled: true,
      autoUpdateInstallationAttempted: false,
    }, null, 2));
  } finally {
    if (installationMayExist && !uninstallAttempted) {
      try {
        const uninstaller = findUninstaller(installDir);
        if (uninstaller) {
          spawnSync(path.join(installDir, uninstaller), ['/S'], { stdio: 'ignore', timeout: 120000 });
          await waitFor(
            () => !existsSync(path.join(installDir, 'Endpaper.exe')),
            'cleanup uninstaller did not remove the temp installation',
            60000,
          ).catch(() => {});
        }
      } catch {
        // Best-effort cleanup; the temp path is verified again below.
      }
    }
    try {
      const safeRoot = assertSafeTempRoot(tempRoot);
      mkdirSync(safeRoot, { recursive: true });
      rmSync(safeRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (error) {
      console.error(`Could not remove temp folder ${tempRoot}: ${error.message}`);
    }
  }
}

main().catch((error) => {
  console.error(`\nInstaller verification failed: ${error.message}`);
  process.exitCode = 1;
});
