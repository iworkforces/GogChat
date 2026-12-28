import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const ELECTRON_BUILDER_WIN_YML_PATH = path.join(PROJECT_ROOT, 'electron-builder.win.yml');
const ELECTRON_BUILDER_YML_PATH = path.join(PROJECT_ROOT, 'electron-builder.yml');
const ELECTRON_BUILDER_SIGN_YML_PATH = path.join(PROJECT_ROOT, 'electron-builder.sign.yml');
const PACKAGE_JSON_PATH = path.join(PROJECT_ROOT, 'package.json');

function readPackageJson() {
  return JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf-8'));
}

function packageScript(name) {
  const packageJson = readPackageJson();
  const script = packageJson.scripts[name];
  expect(typeof script).toBe('string');
  return script;
}

function readElectronBuilderConfig() {
  return fs.readFileSync(ELECTRON_BUILDER_YML_PATH, 'utf-8');
}

function readElectronBuilderWinConfig() {
  return fs.readFileSync(ELECTRON_BUILDER_WIN_YML_PATH, 'utf-8');
}

function readElectronBuilderSigningConfig() {
  return fs.readFileSync(ELECTRON_BUILDER_SIGN_YML_PATH, 'utf-8');
}

describe('Windows package scaffold scripts', () => {
  it('preserves the existing macOS package script semantics', () => {
    // Host-arch pin keeps local `package` to a single DMG even when electron-builder.yml
    // documents both arm64 and x64 as supported packaging targets.
    expect(packageScript('package')).toBe(
      'BUILD_ENV=${BUILD_ENV:-production} bun run build:prod && BUILD_ENV=${BUILD_ENV:-production} electron-builder --mac --$(if [ "$(uname -m)" = arm64 ]; then echo arm64; else echo x64; fi)'
    );
  });

  it('defines arch-pinned macOS release package scripts with shared signing helper', () => {
    expect(packageScript('package:mac:arm64')).toBe('bash ./scripts/package-mac-arch.sh arm64');
    expect(packageScript('package:mac:x64')).toBe('bash ./scripts/package-mac-arch.sh x64');
    // package:mac:release remains an arm64 alias for local/backward-compatible use.
    expect(packageScript('package:mac:release')).toBe('bash ./scripts/package-mac-arch.sh arm64');
    expect(packageScript('package:mac:artifacts')).toBe(
      'bun scripts/verify-macos-package-artifacts.js --dist dist --manifest --require-arch arm64 --require-arch x64'
    );
    expect(packageScript('package')).not.toContain('--publish never');

    const packageHelper = fs.readFileSync(
      path.join(PROJECT_ROOT, 'scripts/package-mac-arch.sh'),
      'utf-8'
    );
    expect(packageHelper).toContain('bun scripts/mac-release-signing.js --release');
    expect(packageHelper).toContain('if [[ -n "${MAC_CSC_LINK:-}" ]]; then');
    expect(packageHelper).toContain(
      'electron-builder --config electron-builder.sign.yml --mac --"${ARCH}" --publish never'
    );
    expect(packageHelper).toContain('CSC_IDENTITY_AUTO_DISCOVERY=false');
    expect(packageHelper).toContain('arm64');
    expect(packageHelper).toContain('x64');
    expect(packageHelper).not.toContain('amd64');
  });

  it('uses the signing overlay with hardened runtime and entitlements for macOS release packages', () => {
    const config = readElectronBuilderSigningConfig();

    expect(config).toContain('extends: electron-builder.yml');
    expect(config).toContain('mac:\n  hardenedRuntime: true');
    expect(config).toContain('entitlements: entitlements.mac.plist');
    expect(config).toContain('entitlementsInherit: entitlements.mac.inherit.plist');
  });

  it('defines publish-never NSIS package scripts for Electron x64 and arm64', () => {
    expect(packageScript('package:win:x64')).toBe(
      'bun run build:prod && electron-builder --config electron-builder.win.yml --win nsis:x64 --publish never'
    );
    expect(packageScript('package:win:arm64')).toBe(
      'bun run build:prod && electron-builder --config electron-builder.win.yml --win nsis:arm64 --publish never'
    );
  });

  it('uses Electron builder arch names and never release-publishing modes', () => {
    const packageHelper = fs.readFileSync(
      path.join(PROJECT_ROOT, 'scripts/package-mac-arch.sh'),
      'utf-8'
    );
    const builderScripts = [
      packageHelper,
      packageScript('package:win:x64'),
      packageScript('package:win:arm64'),
    ];

    expect(builderScripts.join('\n')).not.toContain('amd64');
    expect(builderScripts.join('\n')).not.toMatch(/--publish\s+(always|onTag|onTagOrDraft)/);
    for (const script of builderScripts) {
      expect(script).toContain('--publish never');
    }
  });

  it('exposes a local Windows artifact manifest path for later packaging proof', () => {
    expect(packageScript('package:win:artifacts')).toBe(
      'bun scripts/verify-windows-package-artifacts.js --dist dist --manifest --require-arch x64 --require-arch arm64'
    );
  });

  it('exposes a release signing policy gate without changing local Windows package scripts', () => {
    expect(packageScript('package:win:signing-policy')).toBe(
      'bun scripts/verify-windows-signing-policy.js --release'
    );
    expect(packageScript('package:win:x64')).not.toContain('verify-windows-signing-policy');
    expect(packageScript('package:win:arm64')).not.toContain('verify-windows-signing-policy');
  });

  it('defines separate NSIS x64 and arm64 Windows targets in electron-builder config', () => {
    const config = readElectronBuilderConfig();

    expect(config).toContain('win:\n  icon: resources/icons/normal/win.ico');
    expect(config).toContain('    - target: nsis\n      arch:\n        - x64\n        - arm64');
    expect(config).toContain('nsis:\n  buildUniversalInstaller: false');
    expect(config).toContain(
      "  artifactName: '${productName}-${version}-windows-${arch}-setup.${ext}'"
    );
    expect(config).toContain("artifactName: '${productName}-${version}-${arch}.${ext}'");
    expect(config).not.toMatch(/\n\s+- (ia32|universal)\b/i);
    expect(config).not.toMatch(/\n\s+- target: (portable|msi|msix|zip)\b/i);
  });

  it('keeps macOS dmg target free of multi-arch lists so CLI pins stay single-arch', () => {
    const config = readElectronBuilderConfig();

    // Listing both arches under target.arch makes electron-builder build all of
    // them even when the CLI only passes --x64 or --arm64.
    expect(config).toContain('  target:\n    - target: dmg');
    expect(config).not.toMatch(/target:\s*\n\s+- target: dmg\s*\n\s+arch:/);
    expect(config).not.toMatch(/\n\s+- (ia32|universal)\b/i);
    expect(config).toContain('Supported packaging arches: arm64');
  });

  it('leaves the minimum macOS version to the Electron bundle in every builder config', () => {
    const configs = fs
      .readdirSync(PROJECT_ROOT)
      .filter((name) => /^electron-builder.*\.yml$/.test(name));
    expect(configs).toEqual(
      expect.arrayContaining(['electron-builder.yml', 'electron-builder.sign.yml'])
    );

    // Electron raises this value in its own bundle; a number typed here would overwrite it.
    for (const name of configs) {
      const config = fs.readFileSync(path.join(PROJECT_ROOT, name), 'utf-8');
      expect(config, name).not.toMatch(/minimumSystemVersion/i);
    }
  });

  it('keeps the base mac protocol registration unchanged', () => {
    const config = readElectronBuilderConfig();

    expect(config).toContain(
      "protocols:\n  name: 'GogChat'\n  schemes:\n    - gogchat\n    - https"
    );
  });

  it('uses a Windows overlay that registers only the gogchat protocol', () => {
    const config = readElectronBuilderWinConfig();

    expect(config).toContain('extends: electron-builder.yml');
    expect(config).toContain("protocols:\n  name: 'GogChat'\n  schemes:\n    - gogchat");
    expect(config).not.toContain('https');
  });
});

describe('unsigned macOS packages', () => {
  const adhocBuild = 'electron-builder --config electron-builder.adhoc.yml';
  const sealCheck = 'bash scripts/verify-mac-adhoc-seal.sh "${ARCH}"';

  it('uses an ad-hoc overlay without hardened runtime and leaves the base config alone', () => {
    const config = fs.readFileSync(path.join(PROJECT_ROOT, 'electron-builder.adhoc.yml'), 'utf-8');

    expect(config).toContain('extends: electron-builder.yml');
    expect(config).toMatch(/^ {2}identity: '-'$/m);
    expect(config).toMatch(/^ {2}hardenedRuntime: false$/m);
    // electron-builder counts the ad-hoc signature as signed and would start its own notarization.
    expect(config).toMatch(/^ {2}notarize: false$/m);
    // The signing overlay extends the base file and could not undo these.
    expect(readElectronBuilderConfig()).not.toMatch(/^\s*(identity|hardenedRuntime):/m);
    for (const overlay of [config, readElectronBuilderConfig()]) {
      expect(overlay).not.toMatch(/^\s*requirements:/m);
    }
  });

  it('seals and checks the release package only without MAC_CSC_LINK', () => {
    const helper = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts/package-mac-arch.sh'), 'utf-8');
    const [, signed, unsigned] = helper.match(
      /if \[\[ -n "\$\{MAC_CSC_LINK:-\}" \]\]; then\n([\s\S]*?)\nelse\n([\s\S]*?)\nfi\n/
    );

    expect(signed).toContain('electron-builder.sign.yml');
    expect(signed).not.toContain('adhoc');
    expect(unsigned).toContain(`${adhocBuild} --mac --"\${ARCH}" --publish never\n`);
    expect(unsigned).not.toContain('electron-builder.sign.yml');
    expect(unsigned.indexOf(sealCheck)).toBeGreaterThan(unsigned.indexOf(adhocBuild));
    for (const name of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_PASSWORD']) {
      expect(unsigned).toContain(`-u ${name}`);
    }
  });

  it('seals and checks the local DMG only without --enable-code-sign', () => {
    const script = fs.readFileSync(path.join(PROJECT_ROOT, 'build-macOS-dmg.sh'), 'utf-8');
    const [, signed, unsigned] = script.match(
      /\n( +print_success "Code signing: enabled"\n[\s\S]*?)\nelse\n([\s\S]*?)\nfi\n/
    );

    expect(signed).toContain('electron-builder.sign.yml');
    expect(signed).not.toContain('adhoc');
    expect(unsigned).toContain('electron-builder.adhoc.yml');
    expect(unsigned).not.toContain('electron-builder.sign.yml');
    expect(script.indexOf(sealCheck)).toBeGreaterThan(
      script.indexOf('bunx electron-builder --mac')
    );
    expect(script).toMatch(
      /if \[ "\$\{ENABLE_CODE_SIGN\}" != "true" \]; then\n\s+bash scripts\/verify-mac-adhoc-seal\.sh "\$\{ARCH\}"\nfi\n/
    );
  });
});

describe('signed macOS packages', () => {
  it('requires a signature and leaves every submission to scripts/notarize.cjs', () => {
    const config = readElectronBuilderSigningConfig();
    const mac = config.match(/^mac:\n((?: {2}.*\n)+)/m)[1];
    const dmg = config.match(/^dmg:\n((?: {2}.*\n)+)/m)[1];

    expect(config).toMatch(/^forceCodeSigning: true$/m);
    expect(config).toMatch(/^artifactBuildCompleted: scripts\/notarize\.cjs$/m);
    expect(mac).toMatch(/^ {2}notarize: false$/m);
    expect(dmg).toMatch(/^ {2}sign: true$/m);
    expect(dmg).toMatch(/^ {2}writeUpdateInfo: false$/m);
    expect(readElectronBuilderConfig()).toMatch(/^afterSign: scripts\/notarize\.cjs$/m);
    expect(readElectronBuilderConfig()).not.toContain('forceCodeSigning');
  });

  it('passes one config file to electron-builder in the local script', () => {
    const script = fs.readFileSync(path.join(PROJECT_ROOT, 'build-macOS-dmg.sh'), 'utf-8');

    expect(script).toContain('    CONFIG_FILE="electron-builder.sign.yml"\n');
    expect(script).toContain('    CONFIG_FILE="electron-builder.adhoc.yml"\n');
    expect(script).toContain(
      'bunx electron-builder --mac --"${ARCH}" --config "${CONFIG_FILE}" --publish never\n'
    );
    expect(script.match(/--config /g)).toHaveLength(1);
  });

  it.each(['APPLE_ID', 'APPLE_TEAM_ID', 'APPLE_APP_PASSWORD'])(
    'stops the local signed build without %s before it touches the output folders',
    (missing) => {
      const credentials = {
        APPLE_ID: 'fixture-apple-id',
        APPLE_TEAM_ID: 'fixture-team-id',
        APPLE_APP_PASSWORD: 'fixture-app-password',
      };
      delete credentials[missing];
      // Without node_modules here, the script cannot get as far as cleaning or building.
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-local-sign-'));
      const result = spawnSync(
        'bash',
        [
          path.join(PROJECT_ROOT, 'build-macOS-dmg.sh'),
          '--environment',
          'production',
          '--enable-code-sign',
        ],
        { cwd, env: { PATH: process.env.PATH, ...credentials }, encoding: 'utf-8' }
      );
      fs.rmSync(cwd, { recursive: true, force: true });

      expect(result.status).toBe(1);
      const output = `${result.stdout}${result.stderr}`;
      expect(output).toContain(missing);
      for (const value of Object.values(credentials)) expect(output).not.toContain(value);
    }
  );
});

describe('install-electron-binary platform handling', () => {
  it('skips the macOS-only installer on non-Darwin package targets', () => {
    const result = spawnSync(process.execPath, ['scripts/install-electron-binary.js'], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        npm_config_platform: 'win32',
      },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Skipping macOS-only Electron binary installer for win32');
    expect(result.stdout).toContain('upstream Electron install behavior');
  });
});

describe('production dependencies', () => {
  // electron-builder refuses to package an app that lists one of these as a runtime dependency.
  it.each(['electron', 'electron-builder', 'electron-prebuilt', 'electron-rebuild'])(
    'keeps %s out of dependencies',
    (name) => {
      expect(
        readPackageJson().dependencies,
        `package.json lists "${name}" under dependencies. It belongs in devDependencies.`
      ).not.toHaveProperty([name]);
    }
  );

  it.each(['electron', 'electron-builder'])('declares %s in devDependencies', (name) => {
    expect(
      readPackageJson().devDependencies,
      `package.json must list "${name}" in devDependencies.`
    ).toHaveProperty([name]);
  });
});
