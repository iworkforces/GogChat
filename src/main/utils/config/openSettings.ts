/**
 * Decide which key opens the saved settings, and what happens when none does.
 *
 * A settings file is given up only when every key that could fit was tried.
 * Otherwise this session runs on a temporary store and the files stay as they
 * are, so the next launch finds them again.
 *
 * | Key file            | Settings open with a key | Settings open with no key | No settings    |
 * | ------------------- | ------------------------ | ------------------------- | -------------- |
 * | valid               | use them                 | set settings aside        | use stored key |
 * | damaged             | use them, set key aside  | set both aside            | set key aside  |
 * | missing             | use them, then migrate   | set settings aside        | create a key   |
 * | missing, no Keychain| use them                 | temporary store           | derived key    |
 * | unavailable         | use them                 | temporary store           | temporary store|
 *
 * The keys to try are the stored key and the derived key. "Set aside" means
 * renamed in the same folder. A settings file that cannot be read at all also
 * leads to the temporary store.
 *
 * @module openSettings
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { app } from 'electron';
import log from 'electron-log';
import type Store from 'electron-store';
import type { StoreType } from '../../../shared/types/config.js';
import {
  createEncryptionKey,
  deriveLegacyKey,
  ENCRYPTION_KEY_FILE,
  isKeychainAvailable,
  readKeyFile,
} from '../security/encryptionKey.js';
import { recoverRekey, rekeyConfigStore } from './rekeyConfigStore.js';

const SETTINGS_FILE = 'config.json';

/** Opens the settings of a folder. Must throw, and change nothing, when the key does not fit. */
type OpenStore = (directory: string, encryptionKey: string) => Store<StoreType>;

export interface OpenedSettings {
  store: Store<StoreType>;
  /** The saved settings could not be read. Changes to `store` end with this session. */
  sessionOnly: boolean;
}

/** True when the file was read but this key or the schema rejects its contents. */
function isRejected(error: unknown): boolean {
  return (
    error instanceof SyntaxError ||
    // conf does not export this error class.
    (error instanceof Error && error.message.startsWith('Config schema violation'))
  );
}

function openWithAny(open: OpenStore, directory: string, keys: string[]): Store<StoreType> | null {
  for (const key of keys) {
    try {
      return open(directory, key);
    } catch (error: unknown) {
      if (!isRejected(error)) throw error;
    }
  }
  return null;
}

function setAside(file: string): void {
  const aside = `${file}.damaged-${Date.now()}`;
  fs.renameSync(file, aside);
  log.warn(`[Config] Set ${path.basename(file)} aside as ${path.basename(aside)}`);
}

function migrate(store: Store<StoreType>): Store<StoreType> {
  try {
    return rekeyConfigStore(store) ?? store;
  } catch (error: unknown) {
    log.error('[Config] Migration failed, continuing with legacy key:', error);
    return store;
  }
}

/** Returns null when the saved settings may be fine but cannot be read right now. */
function openSavedSettings(open: OpenStore): Store<StoreType> | null {
  recoverRekey();

  const directory = app.getPath('userData');
  const settingsFile = path.join(directory, SETTINGS_FILE);
  const keyPath = path.join(directory, ENCRYPTION_KEY_FILE);
  const keychainAvailable = isKeychainAvailable();
  const keyFile = readKeyFile(keyPath, keychainAvailable);
  const derivedKey = deriveLegacyKey();
  const hasSettings = fs.statSync(settingsFile, { throwIfNoEntry: false }) !== undefined;

  if (hasSettings) {
    const keys = keyFile.status === 'valid' ? [keyFile.key, derivedKey] : [derivedKey];
    const store = openWithAny(open, directory, keys);
    if (store && keyFile.status === 'missing' && keychainAvailable) return migrate(store);
    if (store && keyFile.status === 'damaged') {
      try {
        setAside(keyPath);
      } catch (error: unknown) {
        log.warn('[Config] The damaged key file cannot be set aside:', error);
      }
    }
    if (store) return store;
    if (keyFile.status === 'missing' && !keychainAvailable) {
      log.warn(
        '[Config] The derived key does not open the settings and the Keychain is unavailable'
      );
      return null;
    }
  }
  if (keyFile.status === 'unavailable') return null;

  if (hasSettings) {
    log.warn('[Config] The settings are damaged: no key opens them or the schema rejects them');
    setAside(settingsFile);
  }
  if (keyFile.status === 'damaged') setAside(keyPath);
  if (keyFile.status === 'valid') return open(directory, keyFile.key);
  return open(directory, keychainAvailable ? createEncryptionKey() : derivedKey);
}

/** MUST be called AFTER app.whenReady(), see {@link isKeychainAvailable}. */
export function openSettings(open: OpenStore): OpenedSettings {
  try {
    const store = openSavedSettings(open);
    if (store) return { store, sessionOnly: false };
  } catch (error: unknown) {
    log.error('[Config] The settings cannot be opened:', error);
  }
  log.warn(
    '[Config] Using default settings for this session only, the saved files stay as they are'
  );
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-session-'));
  return { store: open(directory, randomBytes(32).toString('hex')), sessionOnly: true };
}
