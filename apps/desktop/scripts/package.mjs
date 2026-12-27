import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv[2];
const argsByTarget = {
  win: ['--win'],
  mac: ['--mac'],
  linux: ['--linux'],
  'linux-dir': ['--linux', 'dir', '--x64'],
};

if (!target || !argsByTarget[target]) {
  console.error('Usage: node scripts/package.mjs <win|mac|linux|linux-dir>');
  process.exit(2);
}

const publish = process.env.ENDPAPER_PUBLISH || 'never';
if (publish !== 'never' && publish !== 'always') {
  console.error('ENDPAPER_PUBLISH must be "never" or "always".');
  process.exit(2);
}
if (publish === 'always' && !process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
  console.error('Publishing needs GH_TOKEN or GITHUB_TOKEN with contents:write access.');
  process.exit(2);
}

const builderCli = require.resolve('electron-builder/out/cli/cli.js');
const builderArgs = [...argsByTarget[target], '--publish', publish];
const env = { ...process.env };

// GitHub Actions exposes an unset secret as an empty string. electron-builder's
// Mac signer treats a present-but-empty CSC_LINK as configured, so remove empty
// signing values before invoking it.
if (target === 'mac') {
  if (!env.CSC_LINK && env.MAC_CSC_LINK) env.CSC_LINK = env.MAC_CSC_LINK;
  if (!env.CSC_KEY_PASSWORD && env.MAC_CSC_KEY_PASSWORD) env.CSC_KEY_PASSWORD = env.MAC_CSC_KEY_PASSWORD;
}
for (const key of [
  'WIN_CSC_LINK',
  'WIN_CSC_KEY_PASSWORD',
  'CSC_LINK',
  'CSC_KEY_PASSWORD',
  'CSC_INSTALLER_LINK',
  'CSC_INSTALLER_KEY_PASSWORD',
  'CSC_KEYCHAIN',
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_TEAM_ID',
  'APPLE_API_KEY',
  'APPLE_API_KEY_ID',
  'APPLE_API_ISSUER',
  'APPLE_KEYCHAIN',
  'APPLE_KEYCHAIN_PROFILE',
]) {
  if (env[key] !== undefined && env[key].trim() === '') delete env[key];
}

// Signing stays opt-in through electron-builder's native CSC_LINK flow. Do not
// let an unrelated login-keychain certificate sign a build that has no secret.
if (target === 'mac' && !env.CSC_LINK) env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';

if (env.ENDPAPER_BUILDER_DRY_RUN === '1') {
  console.log(JSON.stringify({
    target,
    publish,
    args: builderArgs,
    env: { CSC_IDENTITY_AUTO_DISCOVERY: env.CSC_IDENTITY_AUTO_DISCOVERY },
    signingConfigured: Boolean(env.CSC_LINK && env.CSC_KEY_PASSWORD),
  }));
  process.exit(0);
}

const result = spawnSync(process.execPath, [builderCli, ...builderArgs], {
  cwd: appRoot,
  env,
  stdio: 'inherit',
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
