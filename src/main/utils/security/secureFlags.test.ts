/**
 * Unit tests for the secureFlags helper — OS safeStorage-backed security flags.
 * The file is real; only Electron is faked.
 */

import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import log from 'electron-log';
import type { FakeKeychain } from '../../../../tests/mocks/safeStorage.js';
import { decryptedByKeychain, encryptedByKeychain } from '../../../../tests/mocks/safeStorage.js';
import {
  getDisableCdpTelemetry,
  getDisableCertPinning,
  setDisableCdpTelemetry,
  setDisableCertPinning,
} from './secureFlags.js';

const h = vi.hoisted((): FakeKeychain & { dir: string } => ({ dir: '', keychain: true }));

vi.mock('electron', async () => {
  const mocks = await import('../../../../tests/mocks/safeStorage.js');
  return { app: { getPath: () => h.dir }, safeStorage: mocks.fakeSafeStorage(h) };
});

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let file: string;
const seed = (plaintext: string): void => writeFileSync(file, encryptedByKeychain(plaintext));
const stored = (): unknown => JSON.parse(decryptedByKeychain(readFileSync(file)));

beforeEach(() => {
  vi.clearAllMocks();
  h.dir = mkdtempSync(join(tmpdir(), 'gogchat-flags-'));
  h.keychain = true;
  h.question = undefined;
  h.isOutdated = false;
  file = join(h.dir, 'secure-flags.enc');
});

afterEach(() => {
  chmodSync(h.dir, 0o700);
  rmSync(h.dir, { recursive: true, force: true });
});

describe('secureFlags', () => {
  describe('getDisableCertPinning', () => {
    it('returns false when the secure-flags file does not exist', async () => {
      expect(await getDisableCertPinning()).toBe(false);
    });

    it('returns false when safeStorage is unavailable, and keeps the file', async () => {
      seed('{"disableCertPinning":true}');
      const before = readFileSync(file);
      h.keychain = false;

      expect(await getDisableCertPinning()).toBe(false);

      expect(readFileSync(file)).toEqual(before);
      h.keychain = true;
      expect(await getDisableCertPinning()).toBe(true);
    });

    it('returns false when decryption throws', async () => {
      writeFileSync(file, 'garbage');

      expect(await getDisableCertPinning()).toBe(false);
      expect(log.warn).toHaveBeenCalled();
    });

    it.each([
      ['is not valid JSON', 'not-json'],
      ['is not an object', '42'],
      ['is null', 'null'],
      ['does not hold the flag', '{}'],
      ['holds the string "true" (no coercion)', '{"disableCertPinning":"true"}'],
    ])('returns false when the decrypted payload %s', async (_label, plaintext) => {
      seed(plaintext);

      expect(await getDisableCertPinning()).toBe(false);
    });

    it('returns true only when the persisted flag is exactly boolean true', async () => {
      seed('{"disableCertPinning":true}');

      expect(await getDisableCertPinning()).toBe(true);
    });
  });

  describe('setDisableCertPinning', () => {
    it('rejects when safeStorage is unavailable', async () => {
      h.keychain = false;

      await expect(setDisableCertPinning(true)).rejects.toThrow(/safeStorage unavailable/);
      expect(existsSync(file)).toBe(false);
    });

    it('rejects when the file cannot be replaced, and keeps the old one', async () => {
      await setDisableCertPinning(true);
      chmodSync(h.dir, 0o500);

      await expect(setDisableCdpTelemetry(true)).rejects.toThrow('EACCES');

      chmodSync(h.dir, 0o700);
      expect(stored()).toEqual({ disableCertPinning: true });
      await setDisableCdpTelemetry(true);
      expect(stored()).toEqual({ disableCertPinning: true, disableCdpTelemetry: true });
    });

    it('round-trips a true value through encrypted storage', async () => {
      await setDisableCertPinning(true);

      expect(await getDisableCertPinning()).toBe(true);
      expect(readFileSync(file, 'utf8')).not.toContain('disableCertPinning');
    });

    it('round-trips a false value through encrypted storage', async () => {
      await setDisableCertPinning(true);
      await setDisableCertPinning(false);

      expect(await getDisableCertPinning()).toBe(false);
    });

    it('preserves other (future) flags when updating one key', async () => {
      seed('{"futureFlag":"keep","disableCertPinning":false}');

      await setDisableCertPinning(true);

      expect(stored()).toEqual({ futureFlag: 'keep', disableCertPinning: true });
    });

    it('keeps both flags when two writes overlap', async () => {
      await Promise.all([setDisableCertPinning(true), setDisableCdpTelemetry(true)]);

      expect(stored()).toEqual({ disableCertPinning: true, disableCdpTelemetry: true });
      expect(readdirSync(h.dir)).toEqual(['secure-flags.enc']);
    });
  });

  describe('disableCdpTelemetry', () => {
    it('defaults to false when safeStorage is unavailable', async () => {
      seed('{"disableCdpTelemetry":true}');
      h.keychain = false;

      expect(await getDisableCdpTelemetry()).toBe(false);
    });

    it('defaults to false when the encrypted flags blob is tampered', async () => {
      writeFileSync(file, 'tampered');

      expect(await getDisableCdpTelemetry()).toBe(false);
    });

    it('round-trips a telemetry kill switch without changing cert pinning default', async () => {
      await setDisableCdpTelemetry(true);

      expect(await getDisableCdpTelemetry()).toBe(true);
      expect(await getDisableCertPinning()).toBe(false);
    });
  });

  describe('flags encrypted under an outdated key', () => {
    beforeEach(() => {
      seed('{"disableCdpTelemetry":true}');
      h.isOutdated = true;
    });

    it('are encrypted again', async () => {
      const inode = (): number => statSync(file).ino;
      const before = inode();

      expect(await getDisableCdpTelemetry()).toBe(true);

      expect(inode()).not.toBe(before);
      expect(stored()).toEqual({ disableCdpTelemetry: true });
    });

    it('stay as they are when that fails', async () => {
      const before = readFileSync(file);
      chmodSync(h.dir, 0o500);

      expect(await getDisableCdpTelemetry()).toBe(true);

      expect(readFileSync(file)).toEqual(before);
      expect(log.warn).toHaveBeenCalled();
    });

    it('do not drop a flag that is written at the same time', async () => {
      await Promise.all([getDisableCdpTelemetry(), setDisableCertPinning(true)]);

      expect(stored()).toEqual({ disableCertPinning: true, disableCdpTelemetry: true });
    });
  });
});
