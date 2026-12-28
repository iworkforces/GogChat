import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { app, safeStorage } from 'electron';
import log from 'electron-log';
import { writeFileAtomic } from './atomicFile.js';

export const ENCRYPTION_KEY_FILE = 'encryption-key.enc';

/** A 256-bit key as hexadecimal text. */
const KEY_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * What a key file says about the settings beside it.
 *
 * - `damaged`: the Keychain works, but this file will never yield a key.
 * - `unavailable`: the file or the Keychain cannot be read right now. The key
 *   may be fine, so nothing that depends on it may be replaced.
 */
export type KeyFile =
  { status: 'valid'; key: string } | { status: 'missing' | 'damaged' | 'unavailable' };

/** MUST be called AFTER app.whenReady() so the OS credential-store identity is stable. */
export function isKeychainAvailable(): boolean {
  return safeStorage.isEncryptionAvailable();
}

/**
 * The key that versions without SafeStorage used. Still the settings key
 * until the migration has run, and wherever there is no Keychain.
 */
export function deriveLegacyKey(): string {
  const keyMaterial = `${app.getName()}-${app.getPath('userData')}`;
  return createHash('sha256').update(keyMaterial).digest('hex');
}

/** Read and decrypt a key file. Never changes the file. */
export function readKeyFile(file: string, keychainAvailable: boolean): KeyFile {
  const name = path.basename(file);
  let encrypted: Buffer;
  try {
    if (!fs.statSync(file, { throwIfNoEntry: false })) return { status: 'missing' };
    encrypted = fs.readFileSync(file);
  } catch (error: unknown) {
    log.warn(`[EncryptionKey] ${name} cannot be read:`, error);
    return { status: 'unavailable' };
  }
  if (!keychainAvailable) {
    log.warn(`[EncryptionKey] The Keychain is unavailable, so ${name} cannot be decrypted`);
    return { status: 'unavailable' };
  }

  let key: string;
  try {
    key = safeStorage.decryptString(encrypted);
  } catch {
    log.warn(`[EncryptionKey] The Keychain works but cannot decrypt ${name}`);
    return { status: 'damaged' };
  }
  if (!KEY_PATTERN.test(key)) {
    log.warn(`[EncryptionKey] ${name} does not hold a 256-bit key`);
    return { status: 'damaged' };
  }
  log.info(`[EncryptionKey] Retrieved encryption key from SafeStorage (${name})`);
  return { status: 'valid', key };
}

/** Store a new random key in `file` and return it. */
export function writeNewKey(file: string): string {
  const key = randomBytes(32).toString('hex');
  writeFileAtomic(file, safeStorage.encryptString(key));
  return key;
}

/** Create the settings key. Returns the derived key when a new one cannot be stored. */
export function createEncryptionKey(): string {
  try {
    const key = writeNewKey(path.join(app.getPath('userData'), ENCRYPTION_KEY_FILE));
    log.info('[EncryptionKey] Generated new encryption key, stored in SafeStorage');
    return key;
  } catch (error: unknown) {
    log.warn('[EncryptionKey] A new key cannot be stored, using the derived key:', error);
    return deriveLegacyKey();
  }
}
