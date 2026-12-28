/**
 * notarize.cjs — every submission to Apple for macOS builds
 *
 * electron-builder awaits both hooks:
 * - afterSign submits and staples the signed app before it goes into the DMG.
 * - artifactBuildCompleted submits and staples the signed DMG, so a checksum taken
 *   after the build describes the final file.
 *
 * Only a build that requires a signature is submitted (forceCodeSigning in
 * electron-builder.sign.yml). It needs these environment variables and stops
 * without them; every other build finishes without contacting Apple:
 * - APPLE_ID: Your Apple ID email
 * - APPLE_TEAM_ID: Your Apple Developer Team ID
 * - APPLE_APP_PASSWORD: App-specific password for your Apple ID
 *
 * bundleId is the fixed app identity from scripts/app-identity.cjs
 * (same as src/shared/appIdentity.ts / electron-builder.yml appId).
 * Never derive it from productFilename.
 */
const path = require('node:path');
const { notarize } = require('@electron/notarize');
const { NOTARIZE_BUNDLE_ID } = require('./app-identity.cjs');

const CREDENTIALS = ['APPLE_ID', 'APPLE_TEAM_ID', 'APPLE_APP_PASSWORD'];

async function notarizeAndStaple(packager, file) {
  if (!packager.forceCodeSigning) {
    console.log('[notarize] Skipping: this build does not require a signature');
    return;
  }

  const missing = CREDENTIALS.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`[notarize] A signed build cannot be notarized without ${missing.join(', ')}`);
  }

  console.log(`[notarize] Notarizing ${path.basename(file)} (${NOTARIZE_BUNDLE_ID})...`);
  await notarize({
    bundleId: NOTARIZE_BUNDLE_ID,
    tool: 'notarytool',
    appPath: file,
    appleId: process.env['APPLE_ID'],
    appleIdPassword: process.env['APPLE_APP_PASSWORD'],
    teamId: process.env['APPLE_TEAM_ID'],
  });
}

async function afterSign({ electronPlatformName, appOutDir, packager }) {
  if (electronPlatformName === 'darwin') {
    await notarizeAndStaple(
      packager,
      path.join(appOutDir, `${packager.appInfo.productFilename}.app`)
    );
  }
}

async function artifactBuildCompleted({ file, packager }) {
  if (file.endsWith('.dmg')) {
    await notarizeAndStaple(packager, file);
  }
}

module.exports = { afterSign, artifactBuildCompleted };
