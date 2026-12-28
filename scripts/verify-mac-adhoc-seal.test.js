import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const VERIFIER = path.join(import.meta.dirname, 'verify-mac-adhoc-seal.sh');
const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>GogChat</string>
<key>CFBundleIdentifier</key><string>com.example.fixture</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
`;

let root;

function appPath(folder) {
  return path.join(root, 'dist', folder, 'GogChat.app');
}

function makeApp(folder) {
  const contents = path.join(appPath(folder), 'Contents');
  fs.mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(contents, 'Resources'));
  fs.copyFileSync('/usr/bin/true', path.join(contents, 'MacOS', 'GogChat'));
  fs.writeFileSync(path.join(contents, 'Info.plist'), INFO_PLIST);
  fs.writeFileSync(path.join(contents, 'Resources', 'app.asar'), 'packed app');
}

function codesign(folder, ...args) {
  const result = spawnSync('codesign', [...args, appPath(folder)], { encoding: 'utf-8' });
  expect(result.status, result.stderr).toBe(0);
}

function verify(arch) {
  return spawnSync('bash', [VERIFIER, arch], { cwd: root, encoding: 'utf-8' });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-adhoc-seal-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('verify-mac-adhoc-seal', () => {
  it.each([
    ['arm64', 'mac-arm64'],
    ['x64', 'mac'],
  ])('accepts a sealed ad-hoc %s bundle', (arch, folder) => {
    makeApp(folder);
    codesign(folder, '--force', '--sign', '-');

    expect(verify(arch)).toMatchObject({ status: 0 });
  });

  it('rejects a bundle without a signature', () => {
    makeApp('mac-arm64');
    codesign('mac-arm64', '--remove-signature');

    const result = verify('arm64');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('not sealed');
  });

  it('rejects a bundle whose resources changed after signing', () => {
    makeApp('mac-arm64');
    codesign('mac-arm64', '--force', '--sign', '-');
    fs.appendFileSync(path.join(appPath('mac-arm64'), 'Contents/Resources/app.asar'), 'changed');

    const result = verify('arm64');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('not sealed');
  });

  it('rejects an ad-hoc bundle with hardened runtime, which cannot load its frameworks', () => {
    makeApp('mac-arm64');
    codesign('mac-arm64', '--force', '--options', 'runtime', '--sign', '-');

    const result = verify('arm64');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('hardened runtime');
  });

  it('rejects a bundle signed with a real identity', () => {
    fs.mkdirSync(path.dirname(appPath('mac-arm64')), { recursive: true });
    fs.symlinkSync('/System/Applications/Calculator.app', appPath('mac-arm64'));

    const result = verify('arm64');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('not ad hoc');
  });

  it('rejects an architecture that was not packaged', () => {
    makeApp('mac-arm64');
    codesign('mac-arm64', '--force', '--sign', '-');

    expect(verify('x64').status).not.toBe(0);
  });
});
