/**
 * Re-encrypt the settings under the SafeStorage key, and repair a run that was
 * interrupted.
 *
 * Every step is complete on disk before the next one starts:
 *
 * 1. `encryption-key.enc.new` gets the new key.
 * 2. `config.rekey.json` gets the settings under that key.
 * 3. `config.json` becomes `config.json.bak`.
 * 4. `config.rekey.json` becomes `config.json`.
 * 5. `encryption-key.enc.new` becomes `encryption-key.enc`.
 * 6. The new key opens `config.json`. Only then the backup goes.
 *
 * `rekey.step` records the last finished step. A power cut can lose it, so
 * {@link recoverRekey} looks for a key that opens a settings file and uses the
 * recorded step only to choose between two copies.
 *
 * @module rekeyConfigStore
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { app } from 'electron';
import log from 'electron-log';
import Store from 'electron-store';
import { describeError } from '../../../shared/logSanitizer.js';
import type { StoreType } from '../../../shared/types/config.js';
import { writeFileAtomic } from '../security/atomicFile.js';
import type { KeyFile } from '../security/encryptionKey.js';
import {
  encryptNewKey,
  ENCRYPTION_KEY_FILE,
  isKeychainAvailable,
} from '../security/encryptionKey.js';
import { schema } from './configSchema.js';

export const SETTINGS_FILE = 'config.json';
export const STAGED_KEY_FILE = `${ENCRYPTION_KEY_FILE}.new`;
const BACKUP_FILE = `${SETTINGS_FILE}.bak`;
const STAGED_SETTINGS_FILE = 'config.rekey.json';
const JOURNAL_FILE = 'rekey.step';

/** Everything a migration can leave behind, including half-written temporary files. */
const LEFTOVER_PATTERN =
  /^(config\.json\.bak|config\.rekey\.json|encryption-key\.enc\.new|rekey\.step)(\.tmp.*)?$/;

type RekeyStep = 'prepared' | 'aside' | 'installed' | 'keyed';

interface RekeyPaths {
  settings: string;
  backup: string;
  stagedSettings: string;
  key: string;
  stagedKey: string;
  journal: string;
}

export interface RekeyKeys {
  live: KeyFile;
  staged: KeyFile;
  derived: string;
}

export type Recovery =
  | { settled: true; live: KeyFile }
  /** The files cannot be settled now. `saved` is what a readable copy holds. */
  | { settled: false; saved?: StoreType | undefined };

interface FoundSettings {
  file: string;
  key: string;
  saved: StoreType;
}

function rekeyPaths(directory: string): RekeyPaths {
  return {
    settings: path.join(directory, SETTINGS_FILE),
    backup: path.join(directory, BACKUP_FILE),
    stagedSettings: path.join(directory, STAGED_SETTINGS_FILE),
    key: path.join(directory, ENCRYPTION_KEY_FILE),
    stagedKey: path.join(directory, STAGED_KEY_FILE),
    journal: path.join(directory, JOURNAL_FILE),
  };
}

/** False only when there is no such file. Throws when that cannot be told. */
export function exists(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false }) !== undefined;
}

/** Rename a damaged file in its folder, so that a new one can take its place. */
export function setAside(file: string): void {
  const aside = `${file}.damaged-${Date.now()}`;
  fs.renameSync(file, aside);
  log.warn(`[Config] Set ${path.basename(file)} aside as ${path.basename(aside)}`);
}

/** Null when the file was read but this key or the schema rejects its contents. */
export function openUnlessRejected(open: () => Store<StoreType>): Store<StoreType> | null {
  try {
    return open();
  } catch (error: unknown) {
    const isRejected =
      error instanceof SyntaxError ||
      // conf does not export this error class.
      (error instanceof Error && error.message.startsWith('Config schema violation'));
    if (!isRejected) throw error;
    return null;
  }
}

function openEncryptedStore(file: string, encryptionKey: string): Store<StoreType> {
  const { dir, name, ext } = path.parse(file);
  return new Store<StoreType>({
    cwd: dir,
    name,
    fileExtension: ext.slice(1),
    schema,
    encryptionKey,
    cache: true,
  });
}

function remove(file: string): void {
  fs.rmSync(file, { force: true });
}

function flush(file: string): void {
  const descriptor = fs.openSync(file, 'r+');
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Leftovers cost a check on the next launch, never a setting. */
function removeLeftovers(files: string[]): void {
  try {
    files.forEach(remove);
  } catch (error: unknown) {
    log.error('[Config] Failed to finish encryption migration cleanup:', describeError(error));
  }
}

/** The staged settings are complete only once a step after `prepared` was recorded. */
function areStagedSettingsComplete(journal: string): boolean {
  try {
    if (!exists(journal)) return false;
    return ['aside', 'installed', 'keyed'].includes(fs.readFileSync(journal, 'utf8'));
  } catch (error: unknown) {
    log.info('[Config] The migration journal cannot be read:', describeError(error));
    return false;
  }
}

function findSettings(
  paths: RekeyPaths,
  keys: string[]
): { found: FoundSettings | null; hasUnreadable: boolean } {
  const copies = areStagedSettingsComplete(paths.journal)
    ? [paths.stagedSettings, paths.backup]
    : [paths.backup, paths.stagedSettings];
  let hasUnreadable = false;
  for (const file of [paths.settings, ...copies]) {
    try {
      if (!exists(file)) continue;
      for (const key of keys) {
        const store = openUnlessRejected(() => openEncryptedStore(file, key));
        if (store) return { found: { file, key, saved: store.store }, hasUnreadable };
      }
    } catch (error: unknown) {
      log.warn(`[Config] ${path.basename(file)} cannot be read:`, describeError(error));
      hasUnreadable = true;
    }
  }
  return { found: null, hasUnreadable };
}

/**
 * Move the settings that opened, and their key, into place. Returns the key
 * file that is live now, or null when that would replace a file that may only
 * be unreadable right now.
 */
function install(
  paths: RekeyPaths,
  keys: RekeyKeys,
  found: FoundSettings,
  mayOpenLater: boolean
): KeyFile | null {
  let live = keys.live;
  if (found.file !== paths.settings) {
    if (exists(paths.settings)) {
      if (mayOpenLater) return null;
      setAside(paths.settings);
    }
    if (found.key === keys.derived && live.status === 'valid') {
      // Beside this key the migration would never start again.
      setAside(paths.key);
      live = { status: 'missing' };
    }
    fs.renameSync(found.file, paths.settings);
  }
  if (keys.staged.status === 'valid' && found.key === keys.staged.key) {
    if (live.status === 'unavailable') return null;
    if (live.status !== 'missing') setAside(paths.key);
    fs.renameSync(paths.stagedKey, paths.key);
    live = keys.staged;
  }
  return live;
}

/**
 * Settle what an interrupted migration left behind.
 * Called before the live store opens. Runs without a pause between its steps,
 * and each of them leaves a state that the next launch can settle.
 */
export function recoverRekey(directory: string, keys: RekeyKeys): Recovery {
  const leftovers = fs.readdirSync(directory).filter((name) => LEFTOVER_PATTERN.test(name));
  if (leftovers.length === 0) return { settled: true, live: keys.live };
  log.info(`[Config] Settling an interrupted migration: ${leftovers.join(', ')}`);

  const paths = rekeyPaths(directory);
  const usableKeys = [keys.live, keys.staged].flatMap((file) =>
    file.status === 'valid' ? [file.key] : []
  );
  const { found, hasUnreadable } = findSettings(paths, [...usableKeys, keys.derived]);
  const mayOpenLater =
    hasUnreadable || [keys.live, keys.staged].some(({ status }) => status === 'unavailable');
  if (!found && mayOpenLater) return { settled: false };

  try {
    const live = found ? install(paths, keys, found, mayOpenLater) : keys.live;
    if (!live) return { settled: false, saved: found?.saved };

    // The backup may go only after the new key has opened the settings in their place.
    const isStillLegacy = found?.key === keys.derived;
    if (found && !isStillLegacy) openEncryptedStore(paths.settings, found.key);
    if (!found) {
      [paths.backup, paths.stagedSettings, paths.stagedKey].filter(exists).forEach(setAside);
    }
    removeLeftovers(
      leftovers
        .filter((name) => !(isStillLegacy && name === BACKUP_FILE))
        .map((name) => path.join(directory, name))
    );
    return { settled: true, live };
  } catch (error: unknown) {
    log.error('[Config] Failed to restore legacy config:', describeError(error));
    return { settled: false, saved: found?.saved };
  }
}

/** Put the old settings back. The key goes first: beside it no new migration would start. */
function rollback(paths: RekeyPaths, isMovedAside: boolean): void {
  try {
    remove(paths.key);
    removeLeftovers([paths.stagedSettings, paths.stagedKey, paths.journal]);
    if (isMovedAside) fs.renameSync(paths.backup, paths.settings);
  } catch (error: unknown) {
    log.error('[Config] Failed to restore legacy config:', describeError(error));
  }
}

/**
 * Returns the store under the new key, or null when the migration must not start.
 * When it throws, the derived key opens the settings again unless the log says
 * that restoring them failed too.
 */
export async function rekeyConfigStore(store: Store<StoreType>): Promise<Store<StoreType> | null> {
  log.info('[Config] Starting migration from legacy to SafeStorage encryption');
  if (!(await isKeychainAvailable())) return null;

  const paths = rekeyPaths(app.getPath('userData'));
  if (exists(paths.key)) return null;
  const newKey = await encryptNewKey();

  // No await from here on: a pause between two steps would add states to recover from.
  const recordStep = (step: RekeyStep): void => writeFileAtomic(paths.journal, step);

  let isMovedAside = false;
  let next: Store<StoreType>;
  try {
    remove(paths.stagedSettings);
    writeFileAtomic(paths.stagedKey, newKey.encrypted);

    // Conf reserves __internal__ and throws if a caller sets it.
    const saved = Object.entries(store.store).filter(([key]) => key !== '__internal__');
    openEncryptedStore(paths.stagedSettings, newKey.key).set(Object.fromEntries(saved));
    flush(paths.stagedSettings);
    recordStep('prepared');

    if (exists(paths.settings)) {
      fs.renameSync(paths.settings, paths.backup);
      isMovedAside = true;
    }
    recordStep('aside');
    fs.renameSync(paths.stagedSettings, paths.settings);
    recordStep('installed');
    fs.renameSync(paths.stagedKey, paths.key);
    recordStep('keyed');
    next = openEncryptedStore(paths.settings, newKey.key);
  } catch (error: unknown) {
    rollback(paths, isMovedAside);
    throw error;
  }
  removeLeftovers([paths.backup, paths.journal]);
  log.info('[Config] Migration to SafeStorage encryption complete');
  return next;
}
