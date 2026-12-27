import { signingReadiness } from './release-config.mjs';

const args = process.argv.slice(2);

function usage() {
  return [
    'Usage: node apps/desktop/scripts/verify-release-signing.mjs [options]',
    '',
    'Options:',
    '  --platform <win|mac|linux|all>  Platform to inspect (default: win).',
    '  --require-signing               Exit non-zero when the signing certificate is not configured.',
    '  --require-notarization          Also require Apple notarization credentials (mac only).',
    '  --help                          Show this help.',
    '',
    'This checks environment variable presence only. It does not sign or verify an artifact.',
  ].join('\n');
}

function parseArgs(argv) {
  let platform = 'win';
  let requireSigning = false;
  let requireNotarization = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      console.log(usage());
      process.exit(0);
    } else if (arg === '--platform') {
      platform = argv[++index];
    } else if (arg.startsWith('--platform=')) {
      platform = arg.slice('--platform='.length);
    } else if (arg === '--require-signing') {
      requireSigning = true;
    } else if (arg === '--require-notarization') {
      requireNotarization = true;
    } else {
      console.error(`Unknown option: ${arg}\n\n${usage()}`);
      process.exit(2);
    }
  }
  if (!['win', 'mac', 'linux', 'all'].includes(platform)) {
    console.error(`Invalid platform: ${platform}\n\n${usage()}`);
    process.exit(2);
  }
  if (requireNotarization && !['mac', 'all'].includes(platform)) {
    console.error('--require-notarization only applies to --platform mac or all.');
    process.exit(2);
  }
  return { platform, requireSigning, requireNotarization };
}

function reportOne(platform, options) {
  const result = signingReadiness(platform, process.env);
  let failed = false;
  console.log(`Platform: ${platform}`);

  if (platform === 'linux') {
    console.log('  Status: no code-signing step. AppImage and deb are unsigned.');
    return false;
  }

  if (result.ready) {
    console.log('  Signing certificate: configured. electron-builder will sign the build.');
  } else {
    console.log(`  Signing certificate: MISSING (${result.missing.join(', ')}).`);
    console.log('  Unsigned local and CI builds remain allowed when signing is not required.');
    if (options.requireSigning) failed = true;
  }

  if (platform === 'mac') {
    if (result.notarizationConfigured) {
      console.log('  Apple notarization: configured.');
    } else if (result.notarizationPartial) {
      console.log('  Apple notarization: INCOMPLETE environment. Use one complete credential set.');
      if (result.notarizationMissing.length) console.log(`  Missing at least: ${result.notarizationMissing.join(', ')}.`);
      failed = true;
    } else {
      console.log('  Apple notarization: not configured. electron-builder will skip notarization.');
      if (options.requireNotarization) failed = true;
    }
  }

  if (platform === 'win' && result.ready) {
    console.log('  Publisher name: not hardcoded. Signing credentials decide the certificate subject.');
  }
  return failed;
}

const options = parseArgs(args);
const platforms = options.platform === 'all' ? ['win', 'mac'] : [options.platform];
let failed = false;
for (const platform of platforms) failed = reportOne(platform, options) || failed;

if (failed) {
  console.error('\nRESULT: required release credentials are missing or incomplete.');
  process.exitCode = 1;
} else {
  console.log('\nRESULT: release signing preflight passed (presence check only; no artifact was signed).');
}
