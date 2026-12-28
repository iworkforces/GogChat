/**
 * Electron `safeStorage` stand-in with a switchable Keychain.
 * Like the real one, it refuses ciphertext that was changed or cut short and
 * returns an empty string for an empty buffer.
 */

import { createHash } from 'node:crypto';

const CHECKSUM_LENGTH = 64;

function checksum(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface FakeSafeStorage {
  isEncryptionAvailable: () => boolean;
  encryptString: (value: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

export function fakeSafeStorage(state: { keychain: boolean }): FakeSafeStorage {
  const requireKeychain = (): void => {
    if (!state.keychain) throw new Error('Keychain access denied');
  };
  return {
    isEncryptionAvailable: () => state.keychain,
    encryptString: (value) => {
      requireKeychain();
      return Buffer.from(`${checksum(value)}${Buffer.from(value).toString('base64')}`);
    },
    decryptString: (encrypted) => {
      requireKeychain();
      if (encrypted.length === 0) return '';
      const text = encrypted.toString();
      const value = Buffer.from(text.slice(CHECKSUM_LENGTH), 'base64').toString();
      if (text.slice(0, CHECKSUM_LENGTH) !== checksum(value)) {
        throw new Error('Error while decrypting the ciphertext');
      }
      return value;
    },
  };
}
