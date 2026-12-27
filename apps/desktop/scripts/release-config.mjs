import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const LINUX_SIZES = [16, 32, 48, 64, 128, 256, 512, 1024];
const ICNS_TYPES = ['icp4', 'icp5', 'icp6', 'ic07', 'ic08', 'ic09', 'ic10'];

export function readPngSize(buffer) {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('not a PNG file');
  }
  if (buffer.subarray(12, 16).toString('ascii') !== 'IHDR') throw new Error('PNG has no IHDR chunk');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export function readIco(buffer) {
  if (buffer.length < 6 || buffer.readUInt16LE(0) !== 0 || buffer.readUInt16LE(2) !== 1) {
    throw new Error('not an ICO file');
  }
  const count = buffer.readUInt16LE(4);
  if (buffer.length < 6 + count * 16) throw new Error('ICO directory is truncated');
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const at = 6 + index * 16;
    const width = buffer[at] || 256;
    const height = buffer[at + 1] || 256;
    const bytes = buffer.readUInt32LE(at + 8);
    const offset = buffer.readUInt32LE(at + 12);
    if (offset + bytes > buffer.length) throw new Error('ICO image is outside the file');
    const payload = buffer.subarray(offset, offset + bytes);
    entries.push({
      width,
      height,
      bytes,
      format: payload.subarray(0, 8).equals(PNG_SIGNATURE) ? 'png' : 'dib',
    });
  }
  return entries;
}

export function readIcns(buffer) {
  if (buffer.length < 8 || buffer.subarray(0, 4).toString('ascii') !== 'icns') {
    throw new Error('not an ICNS file');
  }
  if (buffer.readUInt32BE(4) !== buffer.length) throw new Error('ICNS length does not match its header');
  const chunks = [];
  let offset = 8;
  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) throw new Error('ICNS chunk header is truncated');
    const type = buffer.subarray(offset, offset + 4).toString('ascii');
    const length = buffer.readUInt32BE(offset + 4);
    if (length < 8 || offset + length > buffer.length) throw new Error(`invalid ICNS chunk ${type}`);
    const payload = buffer.subarray(offset + 8, offset + length);
    chunks.push({
      type,
      bytes: length - 8,
      format: payload.subarray(0, 8).equals(PNG_SIGNATURE) ? 'png' : 'other',
    });
    offset += length;
  }
  return chunks;
}

function readBundleConfig(appRoot) {
  const desktop = JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  return { desktop, build: desktop.build ?? {} };
}

function targetEntries(target) {
  if (!target) return [];
  if (typeof target === 'string') return [{ target, arch: [] }];
  return (Array.isArray(target) ? target : [target]).map((entry) =>
    typeof entry === 'string' ? { target: entry, arch: [] } : entry,
  );
}

function hasTarget(target, name, arch) {
  return targetEntries(target).some(
    (entry) => entry.target === name && (arch === undefined || entry.arch?.includes(arch)),
  );
}

function readText(filePath) {
  return readFileSync(filePath, 'utf8');
}

function findWorkflowMatrixJob(workflow) {
  for (const job of Object.values(workflow.jobs ?? {})) {
    const include = job?.strategy?.matrix?.include;
    if (Array.isArray(include)) return job;
  }
  return null;
}

export function validateReleaseConfig(root = repoRoot) {
  const errors = [];
  const check = (condition, message) => {
    if (!condition) errors.push(message);
  };
  const appRoot = path.join(root, 'apps', 'desktop');
  const buildDir = path.join(appRoot, 'build');
  const { desktop, build } = readBundleConfig(appRoot);

  check(build.directories?.buildResources === 'build', 'builder buildResources must be build');
  check(build.win?.icon === 'build/icon.ico', 'win.icon must point at build/icon.ico');
  check(build.mac?.icon === 'build/icon.icns', 'mac.icon must point at build/icon.icns');
  check(build.linux?.icon === 'build/icons', 'linux.icon must point at build/icons');
  check(existsSync(path.join(buildDir, 'icon.svg')), 'build/icon.svg is missing');

  try {
    const png = readPngSize(readFileSync(path.join(buildDir, 'icon.png')));
    check(png.width === png.height && png.width >= 512, `build/icon.png must be square and at least 512px (got ${png.width}x${png.height})`);
    for (const size of LINUX_SIZES) {
      const file = path.join(buildDir, 'icons', `${size}x${size}.png`);
      check(existsSync(file), `Linux icon ${size}x${size}.png is missing`);
      if (existsSync(file)) {
        const dims = readPngSize(readFileSync(file));
        check(dims.width === size && dims.height === size, `${size}x${size}.png has the wrong dimensions`);
      }
    }
  } catch (error) {
    errors.push(`PNG icon validation failed: ${error.message}`);
  }

  try {
    const ico = readIco(readFileSync(path.join(buildDir, 'icon.ico')));
    const sizes = ico.map((entry) => entry.width);
    for (const size of ICO_SIZES) check(sizes.includes(size), `icon.ico is missing ${size}px`);
    check(ico.every((entry) => entry.width === entry.height), 'icon.ico contains a non-square entry');
  } catch (error) {
    errors.push(`ICO icon validation failed: ${error.message}`);
  }

  try {
    const icns = readIcns(readFileSync(path.join(buildDir, 'icon.icns')));
    for (const type of ICNS_TYPES) check(icns.some((chunk) => chunk.type === type), `icon.icns is missing ${type}`);
    check(icns.every((chunk) => chunk.format === 'png'), 'icon.icns has a non-PNG chunk');
  } catch (error) {
    errors.push(`ICNS icon validation failed: ${error.message}`);
  }

  check(hasTarget(build.win?.target, 'nsis', 'x64'), 'Windows nsis x64 target is required');
  check(build.win?.signtoolOptions?.signingHashAlgorithms?.includes('sha256'), 'Windows signtool SHA-256 is required');
  check(build.win?.verifyUpdateCodeSignature === true, 'Windows update signature verification must stay enabled');
  check(build.win?.signtoolOptions?.publisherName === undefined, 'Do not hardcode a Windows publisherName before a certificate is chosen');
  check(build.nsis?.oneClick === false, 'NSIS must keep the interactive wizard (oneClick false)');
  check(build.nsis?.perMachine === false, 'NSIS must keep per-user installs');
  check(build.nsis?.allowToChangeInstallationDirectory === true, 'NSIS must allow choosing the install directory');
  check(build.nsis?.installerIcon === 'build/icon.ico', 'NSIS installer icon must use the custom mark');

  check(build.mac?.category?.startsWith('public.app-category.') === true, 'mac.category must be a public.app-category value');
  check(build.mac?.hardenedRuntime === true, 'mac hardenedRuntime must be enabled for notarization');
  for (const target of ['dmg', 'zip']) {
    for (const arch of ['x64', 'arm64']) check(hasTarget(build.mac?.target, target, arch), `mac ${target} ${arch} target is required`);
  }
  for (const key of ['entitlements', 'entitlementsInherit']) {
    const file = build.mac?.[key];
    check(Boolean(file && existsSync(path.join(appRoot, file))), `mac ${key} file is missing`);
  }
  const entitlementsPath = path.join(appRoot, 'build', 'entitlements.mac.plist');
  if (existsSync(entitlementsPath)) {
    const plist = readText(entitlementsPath);
    for (const entitlement of [
      'com.apple.security.cs.allow-jit',
      'com.apple.security.cs.allow-unsigned-executable-memory',
      'com.apple.security.cs.allow-dyld-environment-variables',
    ]) {
      check(plist.includes(entitlement), `mac entitlements are missing ${entitlement}`);
    }
  }

  check(hasTarget(build.linux?.target, 'AppImage', 'x64'), 'Linux AppImage x64 target is required');
  check(hasTarget(build.linux?.target, 'deb', 'x64'), 'Linux deb x64 target is required');
  check(build.linux?.category === 'Office', 'Linux category must be Office');
  check(build.linux?.executableName === 'endpaper', 'Linux executableName must be endpaper');
  check(build.linux?.desktop?.entry?.Name === 'Endpaper', 'Linux desktop entry Name is missing');
  check(build.linux?.desktop?.entry?.StartupWMClass === 'Endpaper', 'Linux desktop StartupWMClass is missing');

  const publishers = Array.isArray(build.publish) ? build.publish : build.publish ? [build.publish] : [];
  check(publishers.length === 1, 'There must be one electron-builder publish provider');
  check(
    publishers[0]?.provider === 'github' && publishers[0]?.owner === 'SHYXIN' && publishers[0]?.repo === 'endpaper',
    'publish must target GitHub SHYXIN/endpaper',
  );
  check(publishers[0]?.releaseType === 'prerelease', 'The alpha release channel must publish as a prerelease');

  check(Boolean(desktop.dependencies?.['electron-updater']), 'electron-updater must be a runtime dependency');
  for (const script of ['package:win', 'package:mac', 'package:linux', 'package:linux:dir', 'dist:check']) {
    check(typeof desktop.scripts?.[script] === 'string', `desktop script ${script} is missing`);
  }

  const workflowPath = path.join(root, '.github', 'workflows', 'release.yml');
  if (!existsSync(workflowPath)) {
    errors.push('.github/workflows/release.yml is missing');
  } else {
    const workflowText = readText(workflowPath);
    let workflow;
    try {
      workflow = parseYaml(workflowText);
    } catch (error) {
      errors.push(`release workflow is not valid YAML: ${error.message}`);
    }
    if (workflow) {
      const triggers = workflow.on ?? workflow[true];
      check(Boolean(triggers?.workflow_dispatch), 'release workflow needs workflow_dispatch');
      check(Array.isArray(triggers?.push?.tags) && triggers.push.tags.includes('v*'), 'release workflow needs a v* tag push trigger');
      const job = findWorkflowMatrixJob(workflow);
      check(Boolean(job), 'release workflow needs a platform matrix job');
      if (job) {
        const include = job.strategy.matrix.include;
        const systems = include.map((entry) => entry.os);
        for (const os of ['windows-latest', 'macos-latest', 'ubuntu-latest']) {
          check(systems.includes(os), `release matrix is missing ${os}`);
        }
        const stepsText = JSON.stringify(job.steps ?? []);
        for (const token of [
          'pnpm install --frozen-lockfile',
          'pnpm dist:check',
          'pnpm build',
          'pnpm package:win',
          'pnpm package:mac',
          'pnpm package:linux',
        ]) {
          check(stepsText.includes(token), `release workflow is missing: ${token}`);
        }
      }
      for (const token of [
        'actions/upload-artifact',
        'GH_TOKEN',
        'WIN_CSC_LINK',
        'WIN_CSC_KEY_PASSWORD',
        'APPLE_ID',
        'APPLE_APP_SPECIFIC_PASSWORD',
        'APPLE_TEAM_ID',
      ]) {
        check(workflowText.includes(token), `release workflow is missing ${token}`);
      }
      check(workflow.permissions?.contents === 'write', 'release workflow permissions.contents must be write for publishing');
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      icons: { png: 'icon.png', ico: 'icon.ico', icns: 'icon.icns', linux: 'build/icons' },
      targets: ['win nsis x64', 'mac dmg+zip x64+arm64', 'linux AppImage+deb x64'],
      publish: 'github SHYXIN/endpaper',
    },
  };
}

function hasValue(env, key) {
  return typeof env[key] === 'string' && env[key].trim().length > 0;
}

function firstPresent(env, keys) {
  return keys.some((key) => hasValue(env, key));
}

export function signingReadiness(platform, env = process.env) {
  if (platform === 'win') {
    const link = firstPresent(env, ['WIN_CSC_LINK', 'CSC_LINK']);
    const password = firstPresent(env, ['WIN_CSC_KEY_PASSWORD', 'CSC_KEY_PASSWORD']);
    return {
      platform,
      ready: link && password,
      missing: [
        ...(link ? [] : ['WIN_CSC_LINK or CSC_LINK']),
        ...(password ? [] : ['WIN_CSC_KEY_PASSWORD or CSC_KEY_PASSWORD']),
      ],
    };
  }
  if (platform === 'mac') {
    const link = firstPresent(env, ['MAC_CSC_LINK', 'CSC_LINK']);
    const password = firstPresent(env, ['MAC_CSC_KEY_PASSWORD', 'CSC_KEY_PASSWORD']);
    const groups = [
      ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'],
      ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'],
      ['APPLE_KEYCHAIN_PROFILE'],
    ];
    const configured = groups.find((group) => group.every((name) => hasValue(env, name)));
    const partialGroups = groups.filter(
      (group) => group.some((name) => hasValue(env, name)) && !group.every((name) => hasValue(env, name)),
    );
    const partialMissing = partialGroups.flatMap((group) => group.filter((name) => !hasValue(env, name)));
    return {
      platform,
      ready: link && password,
      missing: [
        ...(link ? [] : ['MAC_CSC_LINK or CSC_LINK']),
        ...(password ? [] : ['MAC_CSC_KEY_PASSWORD or CSC_KEY_PASSWORD']),
      ],
      notarizationConfigured: Boolean(configured),
      notarizationPartial: Boolean(configured) ? false : partialGroups.length > 0,
      notarizationMissing: partialMissing,
    };
  }
  if (platform === 'linux') {
    return { platform, ready: true, missing: [], note: 'Linux AppImage and deb builds are unsigned.' };
  }
  throw new Error(`Unknown signing platform: ${platform}`);
}

export function iconInventory(root = repoRoot) {
  const buildDir = path.join(root, 'apps', 'desktop', 'build');
  return {
    png: readPngSize(readFileSync(path.join(buildDir, 'icon.png'))),
    ico: readIco(readFileSync(path.join(buildDir, 'icon.ico'))).map((entry) => `${entry.width}x${entry.height}`),
    icns: readIcns(readFileSync(path.join(buildDir, 'icon.icns'))).map((chunk) => chunk.type),
    linux: readdirSync(path.join(buildDir, 'icons')).filter((name) => name.endsWith('.png')).sort(),
  };
}
