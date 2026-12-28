/**
 * Reading, deriving and creating the settings key. The files are real; only
 * Electron is faked.
 */

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import log from 'electron-log';
import { encryptedByKeychain as encrypt } from '../../../../tests/mocks/safeStorage.js';
import {
  createEncryptionKey,
  deriveLegacyKey,
  isKeychainAvailable,
  readKeyFile,
} from './encryptionKey.js';

const h = vi.hoisted(() => ({ dir: '', keychain: true }));

vi.mock('electron', async () => {
  const mocks = await import('../../../../tests/mocks/safeStorage.js');
  return {
    app: { getName: () => 'gogchat', getPath: () => h.dir },
    safeStorage: mocks.fakeSafeStorage(h),
  };
});

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const KEY = 'ab'.repeat(32);

let keyFile: string;

beforeEach(() => {
  vi.clearAllMocks();
  h.dir = mkdtempSync(join(tmpdir(), 'gogchat-key-'));
  h.keychain = true;
  keyFile = join(h.dir, 'encryption-key.enc');
});

afterEach(() => {
  rmSync(h.dir, { recursive: true, force: true });
});

describe('readKeyFile', () => {
  it('returns the stored key', async () => {
    writeFileSync(keyFile, encrypt(KEY));

    expect(await readKeyFile(keyFile, await isKeychainAvailable())).toEqual({
      status: 'valid',
      key: KEY,
      isOutdated: false,
    });
  });

  it('reports a missing file', async () => {
    expect(await readKeyFile(keyFile, true)).toEqual({ status: 'missing' });
  });

  it('keeps the file while the Keychain is denied and reads it on the next launch', async () => {
    const contents = encrypt(KEY);
    writeFileSync(keyFile, contents);

    h.keychain = false;
    expect(await readKeyFile(keyFile, await isKeychainAvailable())).toEqual({
      status: 'unavailable',
    });
    expect(readFileSync(keyFile)).toEqual(contents);

    h.keychain = true;
    expect(await readKeyFile(keyFile, await isKeychainAvailable())).toEqual({
      status: 'valid',
      key: KEY,
      isOutdated: false,
    });
  });

  it('treats a file it may not read as unavailable', async () => {
    writeFileSync(keyFile, encrypt(KEY));
    chmodSync(keyFile, 0o000);

    expect(await readKeyFile(keyFile, true)).toEqual({ status: 'unavailable' });
    expect(log.warn).toHaveBeenCalledWith(
      '[EncryptionKey] encryption-key.enc cannot be read:',
      expect.objectContaining({ code: 'EACCES' })
    );
  });

  it.each([
    ['is empty', Buffer.alloc(0)],
    ['was tampered with', Buffer.from('tampered')],
    ['was cut short', encrypt(KEY).subarray(0, 90)],
    ['does not hold 64 hexadecimal characters', encrypt('not a key')],
  ])('reports damage and keeps the file when it %s', async (_label, contents) => {
    writeFileSync(keyFile, contents);

    expect(await readKeyFile(keyFile, true)).toEqual({ status: 'damaged' });
    expect(readFileSync(keyFile)).toEqual(contents);
  });
});

describe('deriveLegacyKey', () => {
  it('hashes the app name and the user data path', () => {
    const expected = createHash('sha256').update(`gogchat-${h.dir}`).digest('hex');

    expect(deriveLegacyKey()).toBe(expected);
  });
});

describe('createEncryptionKey', () => {
  it('stores a new random key for later launches', async () => {
    const key = await createEncryptionKey();

    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toBe(deriveLegacyKey());
    expect(readFileSync(keyFile)).toEqual(encrypt(key));
    expect(await readKeyFile(keyFile, true)).toEqual({ status: 'valid', key, isOutdated: false });
  });

  it('falls back to the derived key when the new key cannot be stored', async () => {
    chmodSync(h.dir, 0o500);

    expect(await createEncryptionKey()).toBe(deriveLegacyKey());

    chmodSync(h.dir, 0o700);
    expect(existsSync(keyFile)).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      '[EncryptionKey] A new key cannot be stored, using the derived key:',
      expect.objectContaining({ code: 'EACCES' })
    );
  });
});
