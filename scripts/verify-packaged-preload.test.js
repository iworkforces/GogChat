import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';

import { createPackageWithOptions } from '@electron/asar';
import { afterEach, describe, expect, it } from 'vitest';

import { collectRequiredSpecifiers, verifyPackagedPreload } from './verify-packaged-preload.js';

const temps = [];

function makeTree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-preload-'));
  temps.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('verify-packaged-preload', () => {
  it('fails when the preload entry is missing', () => {
    const root = makeTree({ 'readme.txt': 'no preload' });
    const result = verifyPackagedPreload(root);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/missing lib\/preload\/index\.js/);
  });

  it('fails when a required CommonJS chunk is missing', () => {
    const root = makeTree({
      'lib/preload/index.js': "require('./chunk-a.js');\nmodule.exports = {};\n",
    });
    const result = verifyPackagedPreload(root);
    expect(result.ok).toBe(false);
    expect(result.missing).toContain('./chunk-a.js');
  });

  it('passes when the entry and required chunks exist', () => {
    const root = makeTree({
      'lib/preload/index.js': "require('./chunk-a.js');\nmodule.exports = {};\n",
      'lib/preload/chunk-a.js': 'module.exports = {};\n',
    });
    const result = verifyPackagedPreload(root);
    expect(result.ok).toBe(true);
    expect(result.missing).toEqual([]);
  });

  it('collects only relative require specifiers', () => {
    const specs = collectRequiredSpecifiers(
      "require('electron'); require('./local.js'); require('../shared.js');"
    );
    expect(specs).toEqual(['./local.js', '../shared.js']);
  });
});

describe('verify-packaged-preload with app.asar', () => {
  const PRELOAD = {
    'lib/preload/index.js': `const a=require("./chunk-a.js");module.exports=a;`,
    'lib/preload/chunk-a.js': 'module.exports = {};\n',
    'node_modules/unpacked/package.json': '{}',
  };

  /** Packs a real archive with one unpacked module into a dist/<folder>/GogChat.app. */
  async function pack(dist, folder, files) {
    const app = path.join(dist, folder, 'GogChat.app');
    const archive = path.join(app, 'Contents/Resources/app.asar');
    // The promise resolves before the returned stream has written everything.
    await finished(
      await createPackageWithOptions(makeTree(files), archive, {
        unpackDir: 'node_modules/unpacked',
      })
    );
    return app;
  }

  it('finds the entry and its chunks inside the archive', async () => {
    const app = await pack(makeTree({}), 'mac-arm64', PRELOAD);
    const result = verifyPackagedPreload(app);
    expect(result.error).toBeNull();
    expect(result.ok).toBe(true);
    expect(result.entry).toBe(path.join(app, 'Contents/Resources/app.asar/lib/preload/index.js'));
    expect(result.required).toEqual(['./chunk-a.js']);
  });

  it.each([
    ['lib/preload/chunk-a.js', /missing preload chunks: \.\/chunk-a\.js/],
    ['lib/preload/index.js', /missing lib\/preload\/index\.js/],
  ])('fails when the archive has no %s', async (file, error) => {
    const files = { ...PRELOAD };
    delete files[file];
    const result = verifyPackagedPreload(await pack(makeTree({}), 'mac-arm64', files));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(error);
  });

  it('checks every app that electron-builder left in dist', async () => {
    const dist = makeTree({});
    await pack(dist, 'mac-arm64', PRELOAD);
    await pack(dist, 'mac', PRELOAD);
    expect(verifyPackagedPreload(dist)).toMatchObject({ ok: true, missing: [] });
    expect(verifyPackagedPreload(dist).entries).toHaveLength(2);

    const broken = { ...PRELOAD };
    delete broken['lib/preload/chunk-a.js'];
    await pack(dist, 'mac-other', broken);
    const result = verifyPackagedPreload(dist);
    expect(result.ok).toBe(false);
    expect(result.missing).toEqual(['./chunk-a.js']);
    expect(result.error).toContain('mac-other');
  });

  it('reports a damaged or missing archive as an error', async () => {
    const app = await pack(makeTree({}), 'mac-arm64', PRELOAD);
    const archive = path.join(app, 'Contents/Resources/app.asar');
    fs.writeFileSync(archive, 'not an archive');
    expect(verifyPackagedPreload(app)).toMatchObject({ ok: false, missing: [] });
    expect(verifyPackagedPreload(app).error).toMatch(/cannot read .*app\.asar/);

    fs.rmSync(archive);
    expect(verifyPackagedPreload(app).error).toMatch(/cannot read .*app\.asar/);
  });
});
