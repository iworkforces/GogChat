/**
 * Electron `safeStorage` stand-in with a Keychain that tests can control.
 * Like the real one, it refuses ciphertext that was changed or cut short, and
 * returns an empty string for an empty buffer.
 */

import { createHash } from 'node:crypto';

const CHECKSUM_LENGTH = 64;

export interface FakeKeychain {
  keychain: boolean;
  /** An open Keychain question. Every call waits for it. */
  question?: Promise<void> | undefined;
  /** Told when a call starts to wait for the Keychain. */
  onAsk?: (() => void) | undefined;
  /** Report values as encrypted under an outdated key. */
  isOutdated?: boolean | undefined;
}

export interface FakeSafeStorage {
  isAsyncEncryptionAvailable: () => Promise<boolean>;
  encryptStringAsync: (value: string) => Promise<Buffer>;
  decryptStringAsync: (encrypted: Buffer) => Promise<{ result: string; shouldReEncrypt: boolean }>;
}

function checksum(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** What `encryptStringAsync` returns, for files that a test writes itself. */
export function encryptedByKeychain(value: string): Buffer {
  return Buffer.from(`${checksum(value)}${Buffer.from(value).toString('base64')}`);
}

export function decryptedByKeychain(encrypted: Buffer): string {
  if (encrypted.length === 0) return '';
  const text = encrypted.toString();
  const value = Buffer.from(text.slice(CHECKSUM_LENGTH), 'base64').toString();
  if (text.slice(0, CHECKSUM_LENGTH) !== checksum(value)) {
    throw new Error('Error while decrypting the ciphertext');
  }
  return value;
}

export function fakeSafeStorage(state: FakeKeychain): FakeSafeStorage {
  const askKeychain = async (): Promise<void> => {
    state.onAsk?.();
    await state.question;
    if (!state.keychain) throw new Error('Keychain access denied');
  };
  return {
    // Also resolves to true after the user has denied access, as in Electron.
    isAsyncEncryptionAvailable: () => Promise.resolve(true),
    encryptStringAsync: async (value) => {
      await askKeychain();
      return encryptedByKeychain(value);
    },
    decryptStringAsync: async (encrypted) => {
      await askKeychain();
      return {
        result: decryptedByKeychain(encrypted),
        shouldReEncrypt: state.isOutdated ?? false,
      };
    },
  };
}
