import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';

import { createPackageWithOptions, uncacheAll } from '@electron/asar';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  packageNameFromSpecifier,
  extractExternalPackagesFromSource,
  extractExternalPackagesFromDir,
  parseRsbuildStringExternals,
  listPackagedPackages,
  classifyPackage,
  buildClosureReport,
} from './verify-packaged-dependency-closure.js';

describe('packageNameFromSpecifier', () => {
  it('extracts bare and scoped package names', () => {
    expect(packageNameFromSpecifier('electron-log')).toBe('electron-log');
    expect(packageNameFromSpecifier('electron-log/main')).toBe('electron-log');
    expect(packageNameFromSpecifier('@rslib/core')).toBe('@rslib/core');
    expect(packageNameFromSpecifier('@rslib/core/foo')).toBe('@rslib/core');
  });

  it('ignores relative, node builtins, and electron', () => {
    expect(packageNameFromSpecifier('./local.js')).toBeNull();
    expect(packageNameFromSpecifier('node:fs')).toBeNull();
    expect(packageNameFromSpecifier('fs')).toBeNull();
    expect(packageNameFromSpecifier('electron')).toBeNull();
    expect(packageNameFromSpecifier('electron/main')).toBeNull();
  });
});

describe('extractExternalPackagesFromSource', () => {
  it('finds static, dynamic, and require forms', () => {
    const src = `
      import log from 'electron-log';
      import('electron-store');
      const x = require('auto-launch');
      export { y } from 'electron-context-menu';
      import './relative.js';
      import 'node:path';
    `;
    const found = extractExternalPackagesFromSource(src);
    expect([...found].sort()).toEqual([
      'auto-launch',
      'electron-context-menu',
      'electron-log',
      'electron-store',
    ]);
  });

  it('finds imports in minified output', () => {
    const src =
      'import{app as e}from"electron";import*as o from"auto-launch";import t from"electron-log";' +
      'import n,{x as r}from"electron-store";import"side-effect";export*from"electron-context-menu";' +
      'export{e as i}from"re-exported";import"./0.js";';
    expect([...extractExternalPackagesFromSource(src)].sort()).toEqual([
      'auto-launch',
      'electron-context-menu',
      'electron-log',
      'electron-store',
      're-exported',
      'side-effect',
    ]);
  });
});

describe('parseRsbuildStringExternals', () => {
  it('extracts string externals only', () => {
    const cfg = `
      output: {
        externals: [
          'electron',
          /^electron\\/.*/,
          'electron-log',
          'auto-launch',
        ],
      },
    `;
    const found = parseRsbuildStringExternals(cfg);
    expect(found.has('electron-log')).toBe(true);
    expect(found.has('auto-launch')).toBe(true);
    expect(found.has('electron')).toBe(false);
  });
});

describe('listPackagedPackages + closure failure', () => {
  let tmp;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-closure-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('lists packages under a fixture node_modules tree', () => {
    const nm = path.join(tmp, 'node_modules');
    fs.mkdirSync(path.join(nm, 'electron-log'), { recursive: true });
    fs.mkdirSync(path.join(nm, '@scope', 'pkg'), { recursive: true });
    const pkgs = listPackagedPackages(tmp);
    expect(pkgs.has('electron-log')).toBe(true);
    expect(pkgs.has('@scope/pkg')).toBe(true);
  });

  it('fails report when a required runtime package is absent from fixture', () => {
    const libDir = path.join(tmp, 'lib', 'main');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'index.js'),
      `import log from 'electron-log';\nimport store from 'electron-store';\n`
    );

    const fixture = path.join(tmp, 'app');
    fs.mkdirSync(path.join(fixture, 'node_modules', 'electron-log'), { recursive: true });
    // electron-store intentionally missing

    const packageJsonPath = path.join(tmp, 'package.json');
    fs.writeFileSync(
      packageJsonPath,
      JSON.stringify({
        version: '0.0.0-test',
        dependencies: { 'electron-log': '1', 'electron-store': '1' },
        devDependencies: { '@rspack/core': '1' },
      })
    );

    const report = buildClosureReport({
      root: tmp,
      libDir: path.join(tmp, 'lib'),
      packageJsonPath,
      rsbuildPath: path.join(tmp, 'missing-rsbuild.js'),
      fixture,
    });

    expect(report.runtimeExternals).toEqual(
      expect.arrayContaining(['electron-log', 'electron-store'])
    );
    expect(report.missingRuntime).toContain('electron-store');
    expect(report.missingRuntime).not.toContain('electron-log');
    expect(report.hash).toMatch(/^[a-f0-9]{16}$/);
    expect(report.packageVersion).toBe('0.0.0-test');
  });
});

describe('classifyPackage', () => {
  const packageJson = {
    dependencies: { 'electron-log': '1', '@rslib/core': '1' },
    devDependencies: { '@rspack/core': '1', vitest: '1' },
  };

  it('marks runtime externals as runtime-required', () => {
    const r = classifyPackage('electron-log', {
      runtimeExternals: new Set(['electron-log']),
      packageJson,
    });
    expect(r.classification).toBe('runtime-required');
  });

  it('marks @rspack as build-only when not imported', () => {
    const r = classifyPackage('@rspack/core', {
      runtimeExternals: new Set(),
      packageJson,
    });
    expect(r.classification).toBe('build-only');
  });

  it('marks @rslib/core in dependencies with no import as unresolved', () => {
    const r = classifyPackage('@rslib/core', {
      runtimeExternals: new Set(),
      packageJson,
    });
    expect(r.classification).toBe('unresolved');
  });
});

describe('extractExternalPackagesFromDir', () => {
  let tmp;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-libscan-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('scans nested js files', () => {
    fs.mkdirSync(path.join(tmp, 'chunks'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'main.js'), `import 'electron-log';`);
    fs.writeFileSync(path.join(tmp, 'chunks', 'a.js'), `import('auto-launch')`);
    const found = extractExternalPackagesFromDir(tmp);
    expect(found.has('electron-log')).toBe(true);
    expect(found.has('auto-launch')).toBe(true);
  });
});

describe('packaged app.asar', () => {
  const BUNDLE = `import*as a from"auto-launch";import{b}from"electron-log";export{a,b};`;
  let tmp;
  let app;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-closure-asar-'));
    app = path.join(tmp, 'GogChat.app');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function write(root, files) {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
  }

  /** Packs a real archive. auto-launch goes to app.asar.unpacked. */
  async function pack({ resources = 'Contents/Resources', without = [] } = {}) {
    const source = path.join(tmp, 'source');
    const files = {
      'package.json': '{}',
      'lib/main/index.js': BUNDLE,
      'node_modules/auto-launch/package.json': '{}',
      'node_modules/electron-log/package.json': '{}',
      'node_modules/@scope/pkg/package.json': '{}',
      'node_modules/@scope/pkg/node_modules/nested/package.json': '{}',
    };
    for (const file of without) delete files[file];
    write(source, files);
    const archive = path.join(app, resources, 'app.asar');
    // The promise resolves before the returned stream has written everything.
    await finished(
      await createPackageWithOptions(source, archive, { unpackDir: 'node_modules/auto-launch' })
    );
    return archive;
  }

  function report(options = {}) {
    const root = path.join(tmp, 'repo');
    write(root, {
      'package.json': JSON.stringify({ version: '0.0.0-test' }),
      'lib/main/index.js': `import stale from 'only-in-the-working-tree';`,
    });
    return buildClosureReport({ root, artifact: app, ...options });
  }

  it.each(['Contents/Resources', 'resources'])(
    'finds packed and unpacked modules under %s',
    async (resources) => {
      const archive = await pack({ resources });
      expect(fs.existsSync(`${archive}.unpacked/node_modules/auto-launch/package.json`)).toBe(true);

      const result = report();

      expect(result.packagedPackages).toEqual(['@scope/pkg', 'auto-launch', 'electron-log']);
      expect(result.missingRuntime).toEqual([]);
    }
  );

  it('takes the imports from the packaged bundle and not from the working tree', async () => {
    await pack();

    expect(report().emittedImports).toEqual(['auto-launch', 'electron-log']);
    expect(report({ artifact: null }).emittedImports).toEqual(['only-in-the-working-tree']);
  });

  it('names a module that is missing from the archive', async () => {
    await pack({ without: ['node_modules/electron-log/package.json'] });

    expect(report().missingRuntime).toEqual(['electron-log']);
  });

  it('names an unpacked module that the archive lists but the package lost', async () => {
    const archive = await pack();
    fs.rmSync(`${archive}.unpacked/node_modules/auto-launch`, { recursive: true });

    expect(report().missingRuntime).toEqual(['auto-launch']);
  });

  it('reports a missing, damaged, cut off or bundle-less archive as an error', async () => {
    expect(() => report()).toThrow(/no app\.asar/);

    const archive = await pack();
    const content = fs.readFileSync(archive);
    fs.rmSync(archive);
    expect(() => report()).toThrow(/app\.asar/);

    fs.writeFileSync(archive, 'not an archive');
    expect(() => report()).toThrow(/app\.asar/);

    fs.writeFileSync(archive, content.subarray(0, content.length - 1));
    uncacheAll();
    expect(() => report()).toThrow(/app\.asar/);

    fs.rmSync(path.join(tmp, 'source'), { recursive: true });
    await pack({ without: ['lib/main/index.js'] });
    uncacheAll();
    expect(() => report()).toThrow(/no lib bundle/);
  });

  it('exits 1 with the reason when the archive cannot be read', () => {
    write(app, { 'Contents/Resources/app.asar': 'not an archive' });
    const reportPath = path.join(tmp, 'report.json');

    const result = spawnSync(
      process.execPath,
      [
        path.join(import.meta.dirname, 'verify-packaged-dependency-closure.js'),
        '--artifact',
        app,
        '--report',
        reportPath,
      ],
      { encoding: 'utf8' }
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^\[closure\] FAIL: cannot read .*app\.asar/);
    expect(fs.existsSync(reportPath)).toBe(false);
  });

  it.each(['Contents/Resources/app', 'resources/app', '.'])(
    'still reads a loose app folder at %s',
    (folder) => {
      write(path.join(app, folder), {
        'lib/main/index.js': BUNDLE,
        'node_modules/auto-launch/package.json': '{}',
      });

      const result = report();

      expect(result.emittedImports).toEqual(['auto-launch', 'electron-log']);
      expect(result.packagedPackages).toEqual(['auto-launch']);
      expect(result.missingRuntime).toEqual(['electron-log']);
    }
  );
});
