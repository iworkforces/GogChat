import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { app, safeStorage } from 'electron';
import log from 'electron-log';
import { describeError } from '../../../shared/logSanitizer.js';
import { writeFileAtomic } from './atomicFile.js';

export const ENCRYPTION_KEY_FILE = 'encryption-key.enc';

/** A 256-bit key as hexadecimal text. */
const KEY_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * What a key file says about the settings beside it.
 *
 * - `isOutdated`: the OS asks to encrypt the key again, see {@link renewKeyFile}.
 * - `damaged`: the Keychain works, but this file will never yield a key.
 * - `unavailable`: the file or the Keychain cannot be read right now. The key
 *   may be fine, so nothing that depends on it may be replaced.
 */
export type KeyFile =
  | { status: 'valid'; key: string; isOutdated: boolean }
  | { status: 'missing' | 'damaged' | 'unavailable' };

/**
 * Whether the Keychain answers with our key. Waits as long as macOS asks the user.
 *
 * Encrypts a probe, because `isAsyncEncryptionAvailable()` can also be true
 * after the user has denied access. An empty probe would always succeed.
 *
 * MUST be called AFTER app.whenReady() so the OS credential-store identity is stable.
 */
export async function isKeychainAvailable(): Promise<boolean> {
  try {
    await safeStorage.encryptStringAsync('probe');
    return true;
  } catch (error: unknown) {
    log.warn('[EncryptionKey] The Keychain is unavailable:', describeError(error));
    return false;
  }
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
export async function readKeyFile(file: string, keychainAvailable: boolean): Promise<KeyFile> {
  const name = path.basename(file);
  let encrypted: Buffer;
  try {
    if (!fs.statSync(file, { throwIfNoEntry: false })) return { status: 'missing' };
    encrypted = fs.readFileSync(file);
  } catch (error: unknown) {
    log.warn(`[EncryptionKey] ${name} cannot be read:`, describeError(error));
    return { status: 'unavailable' };
  }
  if (!keychainAvailable) {
    log.warn(`[EncryptionKey] The Keychain is unavailable, so ${name} cannot be decrypted`);
    return { status: 'unavailable' };
  }

  let decrypted: Electron.DecryptStringAsyncReturnValue;
  try {
    decrypted = await safeStorage.decryptStringAsync(encrypted);
  } catch {
    log.warn(`[EncryptionKey] The Keychain works but cannot decrypt ${name}`);
    return { status: 'damaged' };
  }
  if (!KEY_PATTERN.test(decrypted.result)) {
    log.warn(`[EncryptionKey] ${name} does not hold a 256-bit key`);
    return { status: 'damaged' };
  }
  log.info(`[EncryptionKey] Retrieved encryption key from SafeStorage (${name})`);
  return { status: 'valid', key: decrypted.result, isOutdated: decrypted.shouldReEncrypt };
}

/** A new random key, and the same key encrypted for a key file. */
export async function encryptNewKey(): Promise<{ key: string; encrypted: Buffer }> {
  const key = randomBytes(32).toString('hex');
  return { key, encrypted: await safeStorage.encryptStringAsync(key) };
}

/** Create the settings key. Returns the derived key when a new one cannot be stored. */
export async function createEncryptionKey(): Promise<string> {
  try {
    const { key, encrypted } = await encryptNewKey();
    writeFileAtomic(path.join(app.getPath('userData'), ENCRYPTION_KEY_FILE), encrypted);
    log.info('[EncryptionKey] Generated new encryption key, stored in SafeStorage');
    return key;
  } catch (error: unknown) {
    log.warn(
      '[EncryptionKey] A new key cannot be stored, using the derived key:',
      describeError(error)
    );
    return deriveLegacyKey();
  }
}

/** Encrypt the same key again, as the OS asked. The old file stays when that fails. */
export async function renewKeyFile(file: string, key: string): Promise<void> {
  const name = path.basename(file);
  try {
    writeFileAtomic(file, await safeStorage.encryptStringAsync(key));
    log.info(`[EncryptionKey] Encrypted ${name} again`);
  } catch (error: unknown) {
    log.warn(
      `[EncryptionKey] ${name} cannot be encrypted again, keeping the old file:`,
      describeError(error)
    );
  }
}
