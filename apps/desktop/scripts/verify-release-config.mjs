import { iconInventory, validateReleaseConfig } from './release-config.mjs';

const result = validateReleaseConfig();
console.log('Endpaper release configuration check');
if (!result.ok) {
  console.error('\nRelease configuration problems:');
  for (const error of result.errors) console.error(`- ${error}`);
  process.exit(1);
}
console.log(JSON.stringify(iconInventory(), null, 2));
console.log(`Targets: ${result.summary.targets.join(', ')}`);
console.log(`Publish: ${result.summary.publish}`);
console.log('\nOK: release targets, icons, signing options, updater publishing and workflow are configured.');
console.log('This is a static configuration check. It did not build, sign, notarize or publish an artifact.');
