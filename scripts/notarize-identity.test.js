/**
 * Contract tests: notarize bundleId matches app identity (no productFilename derivation),
 * and the hooks submit only signed builds.
 */
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const require = createRequire(import.meta.url);

const ROOT = join(import.meta.dirname, '..');
const EXPECTED_APP_ID = 'com.ocworkforces.gogchat';

describe('notarize identity (KD7)', () => {
  it('exports APP_ID / NOTARIZE_BUNDLE_ID matching appIdentity', () => {
    const identity = require('./app-identity.cjs');
    expect(identity.APP_ID).toBe(EXPECTED_APP_ID);
    expect(identity.NOTARIZE_BUNDLE_ID).toBe(EXPECTED_APP_ID);
    expect(identity.PRODUCT_NAME).toBe('GogChat');
  });

  it('matches src/shared/appIdentity.ts appId', () => {
    const ts = readFileSync(join(ROOT, 'src/shared/appIdentity.ts'), 'utf8');
    expect(ts).toContain(`appId: '${EXPECTED_APP_ID}'`);
  });

  it('matches electron-builder.yml appId', () => {
    const yml = readFileSync(join(ROOT, 'electron-builder.yml'), 'utf8');
    expect(yml).toMatch(new RegExp(`^appId:\\s*${EXPECTED_APP_ID}\\s*$`, 'm'));
  });

  it('notarize.cjs uses NOTARIZE_BUNDLE_ID and does not derive from productFilename', () => {
    const src = readFileSync(join(ROOT, 'scripts/notarize.cjs'), 'utf8');
    expect(src).toContain("require('./app-identity.cjs')");
    expect(src).toContain('bundleId: NOTARIZE_BUNDLE_ID');
    expect(src).not.toContain('ocworkforcess');
    expect(src).not.toMatch(/bundleId:\s*`com\.ocworkforces\.\$\{/);
    expect(src).not.toMatch(/bundleId:\s*`com\.ocworkforcess/);
    expect(src).toContain('APPLE_APP_PASSWORD');
  });
});

describe('notarize hooks', () => {
  const CREDENTIALS = {
    APPLE_ID: 'fixture-apple-id',
    APPLE_TEAM_ID: 'fixture-team-id',
    APPLE_APP_PASSWORD: 'fixture-app-password',
  };
  const { afterSign, artifactBuildCompleted } = require('./notarize.cjs');

  let tmp;
  let callLog;

  // The real @electron/notarize runs against these stand-ins, so nothing reaches Apple.
  function stubTool(name) {
    const script = `#!/bin/sh
echo "${name} $*" >> "${callLog}"
if [ "$1 $2" = "notarytool submit" ]; then echo '{"id":"fixture","status":"Accepted"}'; fi
`;
    writeFileSync(join(tmp, name), script, { mode: 0o755 });
  }

  function toolCalls() {
    return existsSync(callLog) ? readFileSync(callLog, 'utf8').trim().split('\n') : [];
  }

  function appleSteps() {
    return toolCalls().flatMap((call) => {
      const [, step, file] =
        call.match(/^xcrun (notarytool submit|stapler staple)(?: -v)? (\S+)/) ?? [];
      return step ? [`${step} ${basename(file)}`] : [];
    });
  }

  async function runHooks({ signed, artifact = 'GogChat-1.0.0-arm64.dmg' }) {
    const packager = { forceCodeSigning: signed, appInfo: { productFilename: 'GogChat' } };
    await afterSign({ electronPlatformName: 'darwin', appOutDir: tmp, packager });
    await artifactBuildCompleted({ file: join(tmp, artifact), packager });
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'gogchat-notarize-'));
    callLog = join(tmp, 'calls.log');
    ['xcrun', 'ditto', 'codesign'].forEach(stubTool);
    vi.stubEnv('PATH', `${tmp}:${process.env.PATH}`);
    for (const [name, value] of Object.entries(CREDENTIALS)) vi.stubEnv(name, value);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('submits and staples the app first and then the DMG', async () => {
    await runHooks({ signed: true });

    expect(appleSteps()).toEqual([
      'notarytool submit GogChat.zip',
      'stapler staple GogChat.app',
      'notarytool submit GogChat-1.0.0-arm64.dmg',
      'stapler staple GogChat-1.0.0-arm64.dmg',
    ]);
    const submissions = toolCalls().filter((call) => call.includes('notarytool submit'));
    for (const submission of submissions) {
      expect(submission).toContain(
        '--apple-id fixture-apple-id --password fixture-app-password --team-id fixture-team-id'
      );
    }
  });

  it.each(Object.keys(CREDENTIALS))(
    'stops a signed build without %s and names only the variable',
    async (missing) => {
      vi.stubEnv(missing, '');
      const packager = { forceCodeSigning: true, appInfo: { productFilename: 'GogChat' } };

      const errors = await Promise.all([
        afterSign({ electronPlatformName: 'darwin', appOutDir: tmp, packager }).catch((e) => e),
        artifactBuildCompleted({ file: join(tmp, 'GogChat.dmg'), packager }).catch((e) => e),
      ]);

      for (const error of errors) {
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toContain(missing);
        for (const value of Object.values(CREDENTIALS)) expect(error.message).not.toContain(value);
      }
      expect(toolCalls()).toEqual([]);
    }
  );

  it.each([
    ['without credentials', ''],
    ['with credentials left in the shell', 'fixture'],
  ])('lets an unsigned build finish %s and never contacts Apple', async (_name, value) => {
    for (const name of Object.keys(CREDENTIALS)) vi.stubEnv(name, value);

    await runHooks({ signed: false });

    expect(toolCalls()).toEqual([]);
  });

  it.each(['GogChat-1.0.0-arm64.zip', 'GogChat-1.0.0-arm64.dmg.blockmap'])(
    'leaves the finished artifact %s alone',
    async (artifact) => {
      await runHooks({ signed: true, artifact });

      expect(appleSteps()).toEqual(['notarytool submit GogChat.zip', 'stapler staple GogChat.app']);
    }
  );
});
