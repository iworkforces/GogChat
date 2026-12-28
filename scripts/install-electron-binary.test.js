import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installElectron } from './install-electron-binary.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const LAUNCHER = 'Electron.app/Contents/MacOS/Electron';
const FRAMEWORK =
  'Electron.app/Contents/Frameworks/Electron Framework.framework/Electron Framework';

let tmp;
let electronDir;
let archive;

function writeFile(filePath, content, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode });
}

function httpError(status) {
  return Object.assign(new Error(`Response code ${status}`), { response: { status } });
}

function networkError(code) {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
}

function installedVersion() {
  return {
    version: fs.readFileSync(path.join(electronDir, 'dist', 'version'), 'utf-8'),
    pathTxt: fs.readFileSync(path.join(electronDir, 'path.txt'), 'utf-8'),
  };
}

const OLD_COPY = { version: 'old', pathTxt: 'old launcher path' };
const NEW_COPY = { version: 'new', pathTxt: LAUNCHER };

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-install-electron-'));

  electronDir = path.join(tmp, 'electron');
  writeFile(path.join(electronDir, 'dist', 'version'), OLD_COPY.version);
  writeFile(path.join(electronDir, 'path.txt'), OLD_COPY.pathTxt);

  const bundle = path.join(tmp, 'bundle');
  writeFile(path.join(bundle, LAUNCHER), '#!/bin/sh\nexit 0\n', 0o755);
  writeFile(path.join(bundle, FRAMEWORK), '');
  writeFile(path.join(bundle, 'version'), NEW_COPY.version);
  archive = path.join(tmp, 'electron.zip');
  expect(spawnSync('ditto', ['-c', '-k', bundle, archive]).status).toBe(0);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('installElectron', () => {
  it.each([
    ['HTTP 429', httpError(429)],
    ['HTTP 504', httpError(504)],
    ['ECONNRESET', networkError('ECONNRESET')],
    ['UND_ERR_CONNECT_TIMEOUT', networkError('UND_ERR_CONNECT_TIMEOUT')],
  ])('downloads again after %s and then replaces the installed copy', async (reason, error) => {
    const copyDuringDownload = [];
    const download = vi
      .fn()
      .mockImplementationOnce(async () => {
        copyDuringDownload.push(installedVersion());
        throw error;
      })
      .mockImplementationOnce(async () => {
        copyDuringDownload.push(installedVersion());
        return archive;
      });
    const pause = vi.fn().mockResolvedValue(undefined);

    await installElectron({ electronDir, download, pause });

    expect(copyDuringDownload).toEqual([OLD_COPY, OLD_COPY]);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(`attempt 1 of 3.*${reason}`));
    expect(installedVersion()).toEqual(NEW_COPY);
  });

  it.each([
    ['a missing version', httpError(404)],
    ['a refused request', httpError(403)],
    ['a wrong checksum', new Error('Generated checksum did not match expected checksum.')],
  ])('gives up at once on %s and keeps the installed copy', async (_name, error) => {
    const download = vi.fn().mockRejectedValue(error);
    const pause = vi.fn();

    await expect(installElectron({ electronDir, download, pause })).rejects.toBe(error);

    expect(download).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
    expect(installedVersion()).toEqual(OLD_COPY);
  });

  it('stops after three attempts with growing pauses and keeps the installed copy', async () => {
    const lastError = httpError(504);
    const download = vi
      .fn()
      .mockRejectedValueOnce(httpError(502))
      .mockRejectedValueOnce(networkError('ETIMEDOUT'))
      .mockRejectedValue(lastError);
    const pause = vi.fn().mockResolvedValue(undefined);

    await expect(installElectron({ electronDir, download, pause })).rejects.toBe(lastError);

    expect(download).toHaveBeenCalledTimes(3);
    const pauses = pause.mock.calls.map(([ms]) => ms);
    expect(pauses).toHaveLength(2);
    expect(pauses[0]).toBeGreaterThan(0);
    expect(pauses[1]).toBeGreaterThan(pauses[0]);
    expect(installedVersion()).toEqual(OLD_COPY);
  });
});

describe('install-electron-binary module', () => {
  it('does not start an installation when it is imported', () => {
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '--eval', "import './scripts/install-electron-binary.js';"],
      {
        cwd: PROJECT_ROOT,
        // A started run would print the skip message for this platform.
        env: { ...process.env, npm_config_platform: 'win32' },
        encoding: 'utf-8',
      }
    );

    expect(result).toMatchObject({ status: 0, stdout: '' });
  });
});
