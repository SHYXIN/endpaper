import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  iconInventory,
  readIcns,
  readIco,
  readPngSize,
  repoRoot,
  signingReadiness,
  validateReleaseConfig,
} from '../scripts/release-config.mjs';

const appRoot = path.join(repoRoot, 'apps', 'desktop');
const build = JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8')).build;
const workflowPath = path.join(repoRoot, '.github', 'workflows', 'release.yml');
const workflowText = readFileSync(workflowPath, 'utf8');
const workflow = parseYaml(workflowText) as {
  on: { workflow_dispatch: unknown; push: { tags: string[] } };
  jobs: { package: { strategy: { matrix: { include: Array<{ os: string; target: string }> } }; steps: unknown[] } };
};

function signingEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    'CSC_LINK',
    'CSC_KEY_PASSWORD',
    'WIN_CSC_LINK',
    'WIN_CSC_KEY_PASSWORD',
    'MAC_CSC_LINK',
    'MAC_CSC_KEY_PASSWORD',
    'APPLE_ID',
    'APPLE_APP_SPECIFIC_PASSWORD',
    'APPLE_TEAM_ID',
    'APPLE_API_KEY',
    'APPLE_API_KEY_ID',
    'APPLE_API_ISSUER',
    'APPLE_KEYCHAIN_PROFILE',
  ]) {
    delete env[key];
  }
  return env;
}

function runNodeScript(script: string, args: string[], env: NodeJS.ProcessEnv = signingEnv()) {
  return spawnSync(process.execPath, [path.join(appRoot, 'scripts', script), ...args], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
  });
}

describe('release configuration', () => {
  it('validates icons, builder targets, publish provider and release workflow together', () => {
    const result = validateReleaseConfig(repoRoot);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('ships a branded SVG plus valid PNG, ICO and ICNS assets in every configured size', () => {
    const svg = readFileSync(path.join(appRoot, 'build', 'icon.svg'), 'utf8');
    expect(svg).toContain('<svg');
    expect(svg).toContain('viewBox="0 0 1024 1024"');
    expect(svg).toContain('Endpaper');
    expect(svg.toLowerCase()).not.toContain('electron');

    const png = readPngSize(readFileSync(path.join(appRoot, 'build', 'icon.png')));
    expect(png).toEqual({ width: 1024, height: 1024 });
    const ico = readIco(readFileSync(path.join(appRoot, 'build', 'icon.ico')));
    expect(ico.map((entry: { width: number }) => entry.width)).toEqual([16, 24, 32, 48, 64, 128, 256]);
    expect(ico.every((entry: { width: number; height: number; format: string }) => entry.width === entry.height && entry.format === 'png')).toBe(true);
    const icns = readIcns(readFileSync(path.join(appRoot, 'build', 'icon.icns')));
    expect(icns.map((chunk: { type: string }) => chunk.type)).toEqual([
      'icp4',
      'icp5',
      'icp6',
      'ic07',
      'ic08',
      'ic09',
      'ic10',
      'ic11',
      'ic12',
      'ic13',
      'ic14',
    ]);
    expect(icns.every((chunk: { format: string }) => chunk.format === 'png')).toBe(true);

    const inventory = iconInventory();
    expect(inventory.linux).toEqual([
      '1024x1024.png',
      '128x128.png',
      '16x16.png',
      '256x256.png',
      '32x32.png',
      '48x48.png',
      '512x512.png',
      '64x64.png',
    ]);
    expect(build.win.icon).toBe('build/icon.ico');
    expect(build.mac.icon).toBe('build/icon.icns');
    expect(build.linux.icon).toBe('build/icons');
  });

  it('defines Windows NSIS, macOS dmg/zip for both architectures, and Linux AppImage/deb', () => {
    expect(build.win.target).toEqual([{ target: 'nsis', arch: ['x64'] }]);
    expect(build.win.artifactName).toBe('Endpaper-Setup-${version}.${ext}');
    for (const target of ['dmg', 'zip']) {
      for (const arch of ['x64', 'arm64']) {
        expect(build.mac.target).toContainEqual({ target, arch: ['x64', 'arm64'] });
        expect(arch).toBeTruthy();
      }
    }
    expect(build.mac.category).toBe('public.app-category.productivity');
    expect(build.mac.hardenedRuntime).toBe(true);
    expect(existsSync(path.join(appRoot, build.mac.entitlements))).toBe(true);
    expect(existsSync(path.join(appRoot, build.mac.entitlementsInherit))).toBe(true);
    expect(build.linux.target).toEqual([
      { target: 'AppImage', arch: ['x64'] },
      { target: 'deb', arch: ['x64'] },
    ]);
    expect(build.linux.executableName).toBe('endpaper');
    expect(build.linux.category).toBe('Office');
    expect(build.linux.desktop.entry).toMatchObject({
      Name: 'Endpaper',
      Categories: 'Office;Utility;',
      StartupWMClass: 'Endpaper',
      Terminal: 'false',
    });
    expect(build.nsis).toMatchObject({
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      installerIcon: 'build/icon.ico',
    });
  });

  it('keeps signing opt-in without embedded keys or a hard-coded publisher', () => {
    expect(build.win.signtoolOptions).toEqual({ signingHashAlgorithms: ['sha256'] });
    const configText = JSON.stringify(build);
    expect(configText).not.toContain('publisherName');
    expect(configText).not.toContain('certificateFile');
    expect(configText).not.toContain('certificatePassword');
    expect(configText).not.toContain('BEGIN PRIVATE KEY');
    expect(configText).not.toContain('.pfx');
    expect(build.win.forceCodeSigning).toBeUndefined();
  });

  it('configures GitHub Releases publishing and electron-updater as a runtime dependency', () => {
    const desktop = JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
    expect(desktop.dependencies['electron-updater']).toMatch(/^\^?\d/);
    expect(build.publish).toEqual([
      { provider: 'github', owner: 'SHYXIN', repo: 'endpaper', releaseType: 'prerelease' },
    ]);
    expect(desktop.scripts['package:win']).toContain('scripts/package.mjs win');
    expect(desktop.scripts['package:mac']).toContain('scripts/package.mjs mac');
    expect(desktop.scripts['package:linux']).toContain('scripts/package.mjs linux');
    expect(desktop.scripts['package:linux:dir']).toContain('scripts/package.mjs linux-dir');
    expect(desktop.scripts['dist:check']).toContain('verify-release-config.mjs');
    expect(build.win.verifyUpdateCodeSignature).toBe(true);
    for (const icon of ['build/icon.png']) {
      expect(build.extraResources).toContainEqual({ from: icon, to: icon === 'build/icon.png' ? 'icon.png' : icon });
    }
  });

  it('has a valid workflow with manual and tag triggers, all three runners, packaging and uploads', () => {
    expect(workflow.on.workflow_dispatch).toBeTruthy();
    expect(workflow.on.push.tags).toContain('v*');
    const include = workflow.jobs.package.strategy.matrix.include;
    expect(include.map((entry) => entry.os)).toEqual(['windows-latest', 'macos-latest', 'ubuntu-latest']);
    expect(include.map((entry) => entry.target)).toEqual(['win', 'mac', 'linux']);
    const steps = JSON.stringify(workflow.jobs.package.steps);
    for (const command of [
      'pnpm install --frozen-lockfile',
      'pnpm dist:check',
      'pnpm build',
      'pnpm package:win',
      'pnpm package:mac',
      'pnpm package:linux',
    ]) {
      expect(steps).toContain(command);
    }
    for (const token of ['actions/upload-artifact', 'GH_TOKEN', 'WIN_CSC_LINK', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']) {
      expect(workflowText).toContain(token);
    }
    expect(workflowText).toContain('contents: write');
    expect(workflowText).not.toMatch(/ghp_[A-Za-z0-9]{20,}/);
    expect(workflowText).toContain("secrets.GH_TOKEN || github.token");
  });

  it('reports signing readiness without exposing secret values', () => {
    expect(signingReadiness('win', {})).toMatchObject({
      ready: false,
      missing: ['WIN_CSC_LINK or CSC_LINK', 'WIN_CSC_KEY_PASSWORD or CSC_KEY_PASSWORD'],
    });
    expect(signingReadiness('win', { WIN_CSC_LINK: 'cert.pfx', WIN_CSC_KEY_PASSWORD: 'password' }).ready).toBe(true);
    expect(signingReadiness('linux', {})).toMatchObject({ ready: true, note: 'Linux AppImage and deb builds are unsigned.' });
    const mac = signingReadiness('mac', {
      CSC_LINK: 'certificate.p12',
      CSC_KEY_PASSWORD: 'password',
      APPLE_ID: 'release@example.test',
      APPLE_APP_SPECIFIC_PASSWORD: 'app-password',
      APPLE_TEAM_ID: 'TEAMID1234',
    });
    expect(mac).toMatchObject({ ready: true, notarizationConfigured: true, notarizationPartial: false });
    expect(signingReadiness('mac', { APPLE_ID: 'release@example.test' })).toMatchObject({
      ready: false,
      notarizationConfigured: false,
      notarizationPartial: true,
    });
  });

  it('fails --require-signing when signing credentials are absent and passes an informational check', () => {
    const missing = runNodeScript('verify-release-signing.mjs', ['--platform', 'win', '--require-signing']);
    expect(missing.status).toBe(1);
    expect(`${missing.stdout}${missing.stderr}`).toContain('WIN_CSC_LINK or CSC_LINK');
    expect(`${missing.stdout}${missing.stderr}`).toContain('required release credentials are missing');

    const informational = runNodeScript('verify-release-signing.mjs', ['--platform', 'win']);
    expect(informational.status).toBe(0);
    expect(informational.stdout).toContain('Unsigned local and CI builds remain allowed');

    const provided = runNodeScript('verify-release-signing.mjs', ['--platform', 'win', '--require-signing'], {
      ...signingEnv(),
      WIN_CSC_LINK: 'presence-check-cert.pfx',
      WIN_CSC_KEY_PASSWORD: 'presence-check-password',
    });
    expect(provided.status).toBe(0);
    expect(provided.stdout).not.toContain('presence-check-password');
  });

  it('requires notarization credentials separately for macOS', () => {
    const certOnly = {
      ...signingEnv(),
      CSC_LINK: 'certificate.p12',
      CSC_KEY_PASSWORD: 'password',
    };
    const withoutNotarization = runNodeScript(
      'verify-release-signing.mjs',
      ['--platform', 'mac', '--require-signing', '--require-notarization'],
      certOnly,
    );
    expect(withoutNotarization.status).toBe(1);
    expect(`${withoutNotarization.stdout}${withoutNotarization.stderr}`).toContain('Apple notarization: not configured');

    const withNotarization = runNodeScript(
      'verify-release-signing.mjs',
      ['--platform', 'mac', '--require-signing', '--require-notarization'],
      {
        ...certOnly,
        APPLE_ID: 'release@example.test',
        APPLE_APP_SPECIFIC_PASSWORD: 'app-password',
        APPLE_TEAM_ID: 'TEAMID1234',
      },
    );
    expect(withNotarization.status).toBe(0);
  });

  it('keeps package:publish never by default and exposes explicit platform presets', () => {
    for (const [target, flag] of [['win', '--win'], ['mac', '--mac'], ['linux', '--linux']]) {
      const result = runNodeScript('package.mjs', [target], {
        ...signingEnv(),
        ENDPAPER_BUILDER_DRY_RUN: '1',
      });
      expect(result.status).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.args).toEqual([flag, '--publish', 'never']);
      expect(output.publish).toBe('never');
    }
    const macDryRun = runNodeScript('package.mjs', ['mac'], { ...signingEnv(), ENDPAPER_BUILDER_DRY_RUN: '1' });
    expect(JSON.parse(macDryRun.stdout.trim()).env.CSC_IDENTITY_AUTO_DISCOVERY).toBe('false');
    expect(JSON.parse(macDryRun.stdout.trim()).signingConfigured).toBe(false);
    const macSigningDryRun = runNodeScript('package.mjs', ['mac'], {
      ...signingEnv(),
      ENDPAPER_BUILDER_DRY_RUN: '1',
      MAC_CSC_LINK: 'presence-check-certificate.p12',
      MAC_CSC_KEY_PASSWORD: 'presence-check-password',
    });
    expect(JSON.parse(macSigningDryRun.stdout.trim()).signingConfigured).toBe(true);
    expect(JSON.parse(macSigningDryRun.stdout.trim()).env.CSC_IDENTITY_AUTO_DISCOVERY).toBeUndefined();
    const publishDryRun = runNodeScript('package.mjs', ['win'], {
      ...signingEnv(),
      ENDPAPER_BUILDER_DRY_RUN: '1',
      ENDPAPER_PUBLISH: 'always',
      GH_TOKEN: 'dry-run-token',
    });
    expect(JSON.parse(publishDryRun.stdout.trim()).args).toEqual(['--win', '--publish', 'always']);
    const noToken = runNodeScript('package.mjs', ['win'], {
      ...signingEnv(),
      ENDPAPER_BUILDER_DRY_RUN: '1',
      ENDPAPER_PUBLISH: 'always',
    });
    expect(noToken.status).toBe(2);
    expect(noToken.stderr).toContain('GH_TOKEN or GITHUB_TOKEN');
  });

  it('documents installer automation and keeps the interactive NSIS wizard', () => {
    const installer = readFileSync(path.join(appRoot, 'scripts', 'verify-installer.mjs'), 'utf8');
    expect(installer).toContain("'/S'");
    expect(installer).toContain('`/D=${installDir}`');
    expect(installer).toContain('Refusing to run the installer smoke because Endpaper is already installed');
    expect(installer).toContain('packaged-smoke.mjs');
    expect(installer).toContain('autoUpdateInstallationAttempted: false');
    expect(build.nsis.oneClick).toBe(false);
    expect(build.nsis.allowToChangeInstallationDirectory).toBe(true);
    const help = runNodeScript('verify-installer.mjs', ['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--skip-build');
    expect(help.stdout).toContain('refuses to run when Endpaper is already installed or running');
  });
});
