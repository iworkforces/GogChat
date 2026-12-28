#!/usr/bin/env node

/**
 * Packaged preload presence verifier.
 * Proves lib/preload/index.js and every CommonJS chunk it requires are included, in
 * app.asar (with app.asar.unpacked) or in a loose folder. Checks every app under --dist.
 * Presence is not execution — pair with Todo 7's built-CJS Playwright fixture.
 *
 * Usage:
 *   bun scripts/verify-packaged-preload.js --dist dist
 *   bun scripts/verify-packaged-preload.js --root path/to/app
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openPackagedAsar } from './packaged-asar.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const REQUIRE_RE = /require\((['"])([^'"]+)\1\)/g;

export function collectRequiredSpecifiers(source) {
  const specs = new Set();
  for (const match of source.matchAll(REQUIRE_RE)) {
    const spec = match[2];
    if (spec && (spec.startsWith('./') || spec.startsWith('../'))) {
      specs.add(spec);
    }
  }
  return [...specs];
}

/**
 * Find the packaged apps under a folder: every app.asar, plus one loose lib/preload/index.js.
 */
function findPreloads(searchRoot) {
  const candidates = [
    path.join(searchRoot, 'lib/preload/index.js'),
    path.join(searchRoot, 'Contents/Resources/app/lib/preload/index.js'),
    path.join(searchRoot, 'resources/app/lib/preload/index.js'),
  ];
  const archives = new Set();
  let loose = candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
  if (!loose && fs.existsSync(searchRoot) && fs.statSync(searchRoot).isDirectory()) {
    const stack = [searchRoot];
    while (stack.length > 0) {
      const dir = stack.pop();
      if (!dir) continue;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.name === 'app.asar' || entry.name === 'app.asar.unpacked') {
          // The unpacked folder alone means that the archive is missing, which is an error.
          archives.add(path.join(dir, 'app.asar'));
        } else if (
          entry.isFile() &&
          entry.name === 'index.js' &&
          dir.endsWith(`${path.sep}preload`)
        ) {
          loose ??= full;
        } else if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') {
          stack.push(full);
        }
      }
    }
  }
  return { archives: [...archives].sort(), loose };
}

function checkPreload(entry, source, hasFile) {
  const required = collectRequiredSpecifiers(source);
  const missing = required.filter((spec) => {
    const resolved = path.resolve(path.dirname(entry), spec);
    return !hasFile(resolved) && !hasFile(`${resolved}.js`);
  });
  return {
    ok: missing.length === 0,
    entry,
    required,
    missing,
    error: missing.length === 0 ? null : `missing preload chunks: ${missing.join(', ')}`,
  };
}

function checkArchive(archive) {
  try {
    const { files, read } = openPackagedAsar(archive);
    if (!files.includes('lib/preload/index.js')) {
      throw new Error(`missing lib/preload/index.js in ${archive}`);
    }
    const packed = new Set(files.map((file) => path.resolve(archive, file)));
    const result = checkPreload(
      path.resolve(archive, 'lib/preload/index.js'),
      read('lib/preload/index.js'),
      (file) => packed.has(file)
    );
    return result.ok ? result : { ...result, error: `${result.error} in ${archive}` };
  } catch (error) {
    return { ok: false, entry: null, required: [], missing: [], error: error.message };
  }
}

/**
 * Check every packaged app under a folder. The result describes the first app that
 * fails, or the first app when all pass; `entries` names each entry that passed.
 */
export function verifyPackagedPreload(searchRoot) {
  const { archives, loose } = findPreloads(searchRoot);
  const results = archives.map(checkArchive);
  if (loose) results.push(checkPreload(loose, fs.readFileSync(loose, 'utf8'), fs.existsSync));
  if (results.length === 0) {
    return {
      ok: false,
      error: `missing lib/preload/index.js under ${searchRoot}`,
      entry: null,
      missing: [],
    };
  }
  const entries = results.filter((result) => result.ok).map((result) => result.entry);
  return { ...(results.find((result) => !result.ok) ?? results[0]), entries };
}

function parseArgs(argv) {
  const args = { dist: null, root: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dist') args.dist = argv[i + 1];
    if (argv[i] === '--root') args.root = argv[i + 1];
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const searchRoot = args.root
    ? path.resolve(args.root)
    : args.dist
      ? path.resolve(args.dist)
      : path.join(repoRoot, 'lib');
  const result = verifyPackagedPreload(searchRoot);
  if (!result.ok) {
    console.error(`[verify-packaged-preload] FAIL ${result.error}`);
    process.exit(1);
  }
  for (const entry of result.entries) {
    console.log(`[verify-packaged-preload] OK entry=${entry}`);
  }
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
