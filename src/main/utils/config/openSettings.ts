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
 * leads to the temporary store. An interrupted migration is settled first.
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
import { describeError } from '../../../shared/logSanitizer.js';
import type { StoreType } from '../../../shared/types/config.js';
import type { KeyFile } from '../security/encryptionKey.js';
import {
  createEncryptionKey,
  deriveLegacyKey,
  ENCRYPTION_KEY_FILE,
  isKeychainAvailable,
  readKeyFile,
  renewKeyFile,
} from '../security/encryptionKey.js';
import {
  exists,
  openUnlessRejected,
  recoverRekey,
  rekeyConfigStore,
  setAside,
  SETTINGS_FILE,
  STAGED_KEY_FILE,
} from './rekeyConfigStore.js';

/** Opens the settings of a folder. Must throw, and change nothing, when the key does not fit. */
type OpenStore = (directory: string, encryptionKey: string) => Store<StoreType>;

export interface OpenedSettings {
  store: Store<StoreType>;
  /** The saved settings could not be opened in place. Changes to `store` end with this session. */
  sessionOnly: boolean;
}

/** `store` is null when the files must stay as they are. `saved` is what could still be read. */
type Outcome = { store: Store<StoreType> } | { store: null; saved?: StoreType | undefined };

function openWithAny(open: OpenStore, directory: string, keys: string[]): Store<StoreType> | null {
  for (const key of keys) {
    const store = openUnlessRejected(() => open(directory, key));
    if (store) return store;
  }
  return null;
}

async function migrate(
  open: OpenStore,
  directory: string,
  legacy: Store<StoreType>
): Promise<Outcome> {
  const saved = legacy.store;
  try {
    return { store: (await rekeyConfigStore(legacy)) ?? legacy };
  } catch (error: unknown) {
    log.error('[Config] Migration failed, continuing with legacy key:', describeError(error));
    // Opening a file that was not restored would create defaults in its place.
    const isRestored = exists(path.join(directory, SETTINGS_FILE));
    const store = isRestored ? openWithAny(open, directory, [deriveLegacyKey()]) : null;
    return store ? { store } : { store: null, saved };
  }
}

async function openWithKeyFile(
  open: OpenStore,
  directory: string,
  keyFile: KeyFile,
  keychainAvailable: boolean
): Promise<Outcome> {
  const settingsFile = path.join(directory, SETTINGS_FILE);
  const keyPath = path.join(directory, ENCRYPTION_KEY_FILE);
  const derivedKey = deriveLegacyKey();
  const hasSettings = exists(settingsFile);
  if (hasSettings) {
    const keys = keyFile.status === 'valid' ? [keyFile.key, derivedKey] : [derivedKey];
    const store = openWithAny(open, directory, keys);
    if (store && keyFile.status === 'missing' && keychainAvailable) {
      return migrate(open, directory, store);
    }
    if (store && keyFile.status === 'damaged') {
      try {
        setAside(keyPath);
      } catch (error: unknown) {
        log.warn('[Config] The damaged key file cannot be set aside:', describeError(error));
      }
    }
    if (store) return { store };
    if (keyFile.status === 'missing' && !keychainAvailable) {
      log.warn(
        '[Config] The derived key does not open the settings and the Keychain is unavailable'
      );
      return { store: null };
    }
  }
  if (keyFile.status === 'unavailable') return { store: null };

  if (hasSettings) {
    log.warn('[Config] The settings are damaged: no key opens them or the schema rejects them');
    setAside(settingsFile);
  }
  if (keyFile.status === 'damaged') setAside(keyPath);
  if (keyFile.status === 'valid') return { store: open(directory, keyFile.key) };
  return { store: open(directory, keychainAvailable ? await createEncryptionKey() : derivedKey) };
}

async function openSavedSettings(open: OpenStore): Promise<Outcome> {
  const directory = app.getPath('userData');
  const keyPath = path.join(directory, ENCRYPTION_KEY_FILE);
  const keychainAvailable = await isKeychainAvailable();
  const recovery = recoverRekey(directory, {
    live: await readKeyFile(keyPath, keychainAvailable),
    staged: await readKeyFile(path.join(directory, STAGED_KEY_FILE), keychainAvailable),
    derived: deriveLegacyKey(),
  });
  if (!recovery.settled) return { store: null, saved: recovery.saved };

  const { live } = recovery;
  const outcome = await openWithKeyFile(open, directory, live, keychainAvailable);
  if (outcome.store && live.status === 'valid' && live.isOutdated) {
    await renewKeyFile(keyPath, live.key);
  }
  return outcome;
}

/**
 * MUST be called AFTER app.whenReady(), see {@link isKeychainAvailable}. Waits
 * for an open Keychain question: an early answer would show defaults to a user
 * who is about to allow access.
 */
export async function openSettings(open: OpenStore): Promise<OpenedSettings> {
  let saved: StoreType | undefined;
  try {
    const outcome = await openSavedSettings(open);
    if (outcome.store) return { store: outcome.store, sessionOnly: false };
    saved = outcome.saved;
  } catch (error: unknown) {
    log.error('[Config] The settings cannot be opened:', describeError(error));
  }
  log.warn(
    `[Config] Using ${saved ? 'a copy of the saved' : 'default'} settings for this session only, the saved files stay as they are`
  );
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-session-'));
  const store = open(directory, randomBytes(32).toString('hex'));
  if (saved) store.set(saved);
  return { store, sessionOnly: true };
}
