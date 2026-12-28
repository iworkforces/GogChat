/**
 * Unit tests for the encrypted settings store.
 *
 * The store, its encryption and its files are real, because the point of
 * most cases is what is left on disk. Only Electron is faked.
 */

import { createHash } from 'node:crypto';
import type * as NodeFs from 'node:fs';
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
import { basename, dirname, join } from 'node:path';
import type { Mock } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Store from 'electron-store';
import log from 'electron-log';
import type { FakeKeychain } from '../../tests/mocks/safeStorage.js';
import { decryptedByKeychain, encryptedByKeychain } from '../../tests/mocks/safeStorage.js';
import type * as ConfigModule from './config.js';

type FileHook = (target: string, destination?: string) => void;

interface TestState extends FakeKeychain {
  dir: string;
  beforeRename: FileHook | null;
  beforeWrite: FileHook | null;
}

const h = vi.hoisted((): TestState => ({
  dir: '',
  keychain: true,
  beforeRename: null,
  beforeWrite: null,
}));

vi.mock('electron', async () => {
  const mocks = await import('../../tests/mocks/safeStorage.js');
  return {
    app: {
      getName: () => 'gogchat',
      getPath: () => h.dir,
      getAppPath: () => '/fake/app/path',
    },
    safeStorage: mocks.fakeSafeStorage(h),
  };
});

// electron-store writes through its own copy of node:fs, so these hooks only
// reach the renames and writes of the app itself.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      h.beforeRename?.(from, to);
      actual.renameSync(from, to);
    },
    writeFileSync: (file: string, ...rest: [string | Buffer]) => {
      h.beforeWrite?.(file);
      actual.writeFileSync(file, ...rest);
    },
  };
});

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('./utils/platform/packageInfo', () => ({
  getPackageInfo: vi.fn(() => ({ version: '0.0.0' })),
}));

vi.mock('./utils/config/configCache', () => ({
  addCacheLayer: vi.fn((store: unknown) => store),
  isCachedStore: vi.fn(() => false),
}));

const STORED_KEY = 'ab'.repeat(32);
const SETTINGS = 'config.json';
const KEY_FILE = 'encryption-key.enc';

const inProfile = (name: string): string => join(h.dir, name);
const contents = (name: string): Buffer => readFileSync(inProfile(name));
const derivedKey = (): string => createHash('sha256').update(`gogchat-${h.dir}`).digest('hex');

/** Write settings without the product schema, the way an older version left them. */
function seedSettings(encryptionKey: string, settings: Record<string, unknown>): void {
  new Store<Record<string, unknown>>({ cwd: h.dir, encryptionKey }).set(settings);
}

function readSettings(encryptionKey: string): Record<string, unknown> {
  return new Store<Record<string, unknown>>({ cwd: h.dir, encryptionKey }).store;
}

function storedKey(): string {
  return decryptedByKeychain(contents(KEY_FILE));
}

function filesSetAside(): string[] {
  return readdirSync(h.dir).filter((name) => name.includes('.damaged-'));
}

function logText(): string {
  return JSON.stringify(
    [log.info, log.warn, log.error, log.debug].flatMap((method) => vi.mocked(method).mock.calls)
  );
}

/** Import config.ts afresh and open the store, like a new launch of the app. */
async function launch(): Promise<typeof ConfigModule> {
  vi.resetModules();
  const config = await import('./config.js');
  await config.initializeStore();
  return config;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  h.dir = mkdtempSync(join(tmpdir(), 'gogchat-config-'));
  h.keychain = true;
  h.question = undefined;
  h.onAsk = undefined;
  h.isOutdated = false;
  h.beforeRename = null;
  h.beforeWrite = null;
});

afterEach(() => {
  rmSync(h.dir, { recursive: true, force: true });
});

describe('Config Store', () => {
  it('should export a store instance', async () => {
    const { default: config } = await launch();
    expect(config).toBeDefined();
  });

  it('should be callable with get/set methods', async () => {
    const { default: config } = await launch();

    config.set('app.startHidden', true);
    expect(config.get('app.startHidden')).toBe(true);
  });

  it('should support window bounds configuration', async () => {
    const { configGet, configSet } = await launch();

    expect(configGet('window.bounds')).toEqual({ x: null, y: null, width: 800, height: 600 });
    configSet('window.bounds', { x: 1, y: 2, width: 900, height: 700 });
    expect(configGet('window.bounds')).toEqual({ x: 1, y: 2, width: 900, height: 700 });
  });

  it('should support app configuration', async () => {
    const { configGet } = await launch();

    expect(configGet('app.autoCheckForUpdates')).toBe(true);
  });

  it('should throw error if accessed before initialization', async () => {
    const { default: config } = await import('./config.js');

    expect(() => config.get('app.autoCheckForUpdates')).toThrow('Store not initialized');
  });
});

describe('initializeStore', () => {
  it('should return the same store instance on subsequent calls (singleton)', async () => {
    const { initializeStore } = await import('./config.js');
    const store1 = await initializeStore();
    const store2 = await initializeStore();
    expect(store1).toBe(store2);
  });

  it('creates an encrypted pair on a fresh install and reuses it later', async () => {
    const first = await launch();
    first.configSet('app.startHidden', true);
    const key = storedKey();

    const second = await launch();

    expect(second.configGet('app.startHidden')).toBe(true);
    expect(second.isSessionOnlyStore()).toBe(false);
    expect(storedKey()).toBe(key);
    expect(readdirSync(h.dir).sort()).toEqual([SETTINGS, KEY_FILE]);
    expect(contents(SETTINGS).toString()).not.toContain('startHidden');
  });

  it('should migrate settings under the derived key when there is no key file', async () => {
    seedSettings(derivedKey(), { app: { autoCheckForUpdates: false } });

    const { configGet } = await launch();

    expect(configGet('app.autoCheckForUpdates')).toBe(false);
    expect(storedKey()).not.toBe(derivedKey());
    expect(readSettings(storedKey())['app']).toEqual(
      expect.objectContaining({ autoCheckForUpdates: false })
    );
    expect(readdirSync(h.dir).sort()).toEqual([SETTINGS, KEY_FILE]);
    expect(log.info).toHaveBeenCalledWith(
      '[Config] Starting migration from legacy to SafeStorage encryption'
    );
    expect(log.info).toHaveBeenCalledWith('[Config] Migration to SafeStorage encryption complete');
  });

  it('continues with the legacy store when SafeStorage is unavailable', async () => {
    h.keychain = false;
    seedSettings(derivedKey(), { app: { startHidden: true } });

    const { configGet, isSessionOnlyStore } = await launch();

    expect(configGet('app.startHidden')).toBe(true);
    expect(isSessionOnlyStore()).toBe(false);
    expect(readSettings(derivedKey())['app']).toEqual(
      expect.objectContaining({ startHidden: true })
    );
    expect(existsSync(inProfile(KEY_FILE))).toBe(false);
  });

  it('saves settings under the derived key on a fresh install without a Keychain', async () => {
    h.keychain = false;
    const first = await launch();
    first.configSet('app.startHidden', true);

    const second = await launch();

    expect(second.configGet('app.startHidden')).toBe(true);
    expect(second.isSessionOnlyStore()).toBe(false);
    expect(existsSync(inProfile(KEY_FILE))).toBe(false);
  });

  it('should handle migration error gracefully and continue with legacy key', async () => {
    seedSettings(derivedKey(), { app: { startHidden: true } });
    h.beforeWrite = () => {
      throw new Error('disk full');
    };

    const { configGet, configSet } = await launch();
    configSet('app.hideMenuBar', true);

    expect(configGet('app.startHidden')).toBe(true);
    expect(readSettings(derivedKey())['app']).toEqual(
      expect.objectContaining({ startHidden: true, hideMenuBar: true })
    );
    expect(existsSync(inProfile(KEY_FILE))).toBe(false);
    expect(log.error).toHaveBeenCalledWith(
      '[Config] Migration failed, continuing with legacy key:',
      expect.objectContaining({ message: 'disk full' })
    );
  });

  it('should migrate all data entries from old store to new store', async () => {
    seedSettings(derivedKey(), {
      window: { bounds: { x: 10, y: 20, width: 1024, height: 768 }, isMaximized: true },
      app: { autoCheckForUpdates: false },
      _meta: { cacheVersion: '1.0.0', lastAppVersion: '0.0.0', lastUpdated: 100 },
      accountWindows: { 1: { isMaximized: true } },
    });

    await launch();

    expect(readSettings(storedKey())).toMatchObject({
      window: { bounds: { x: 10, y: 20, width: 1024, height: 768 }, isMaximized: true },
      app: { autoCheckForUpdates: false },
      _meta: { cacheVersion: '1.0.0', lastAppVersion: '0.0.0', lastUpdated: 100 },
      accountWindows: { 1: { isMaximized: true } },
    });
  });

  it('writes the new ciphertext before it replaces the legacy file', async () => {
    seedSettings(derivedKey(), { app: { startHidden: true } });
    const renames: string[] = [];
    h.beforeRename = (from, to) => {
      if (from.endsWith('.tmp')) return;
      expect(existsSync(inProfile('config.rekey.json')) || renames.length > 1).toBe(true);
      renames.push(`${basename(from)} > ${basename(to ?? '')}`);
    };

    await launch();

    expect(renames).toEqual([
      'config.json > config.json.bak',
      'config.rekey.json > config.json',
      'encryption-key.enc.new > encryption-key.enc',
    ]);
  });

  it('drops the staged key when the rekeyed store cannot open', async () => {
    seedSettings(derivedKey(), { app: { startHidden: true } });
    h.beforeWrite = (file) => {
      // The staged settings then hold something the new key does not open.
      if (basename(file) === 'encryption-key.enc.new.tmp') {
        writeFileSync(inProfile('config.rekey.json'), 'not settings');
      }
    };

    const { configGet } = await launch();

    expect(configGet('app.startHidden')).toBe(true);
    expect(readdirSync(h.dir)).toEqual([SETTINGS]);
    expect(log.error).toHaveBeenCalledWith(
      '[Config] Migration failed, continuing with legacy key:',
      expect.any(SyntaxError)
    );
  });

  it('restores a crashed rekey before the store opens', async () => {
    seedSettings(derivedKey(), { app: { startHidden: true } });
    writeFileSync(inProfile('config.json.bak'), contents(SETTINGS));
    rmSync(inProfile(SETTINGS));

    const { configGet } = await launch();

    expect(configGet('app.startHidden')).toBe(true);
    expect(readdirSync(h.dir).sort()).toEqual([SETTINGS, KEY_FILE]);
  });

  it.each([
    ['EACCES', Object.assign(new Error('busy'), { code: 'EACCES' })],
    ['a plain Error', new Error('no-code')],
    ['a string', 'boom'],
    ['null', null],
  ])('aborts migration when moving the legacy config fails with %s', async (_label, thrown) => {
    seedSettings(derivedKey(), { app: { startHidden: true } });
    h.beforeRename = () => {
      throw thrown;
    };

    const { configGet } = await launch();

    expect(configGet('app.startHidden')).toBe(true);
    expect(readdirSync(h.dir)).toEqual([SETTINGS]);
    expect(log.error).toHaveBeenCalledWith(
      '[Config] Migration failed, continuing with legacy key:',
      thrown
    );
  });

  it('logs a failed restore and drops the staged key', async () => {
    seedSettings(derivedKey(), { app: { startHidden: true } });
    const moveError = Object.assign(new Error('move failed'), { code: 'EIO' });
    const restoreError = Object.assign(new Error('restore failed'), { code: 'EIO' });
    h.beforeRename = (from) => {
      if (basename(from) === 'config.rekey.json') throw moveError;
      if (basename(from) === 'config.json.bak') throw restoreError;
    };

    const failed = await launch();

    expect(failed.isSessionOnlyStore()).toBe(true);
    expect(failed.configGet('app.startHidden')).toBe(true);
    rmSync(dirname(failed.getStore().path), { recursive: true });
    expect(existsSync(inProfile('config.json.bak'))).toBe(true);
    expect(existsSync(inProfile(KEY_FILE))).toBe(false);
    expect(existsSync(inProfile('encryption-key.enc.new'))).toBe(false);
    expect(log.error).toHaveBeenCalledWith(
      '[Config] Failed to restore legacy config:',
      expect.objectContaining({ message: 'restore failed' })
    );
    expect(log.error).toHaveBeenCalledWith(
      '[Config] Migration failed, continuing with legacy key:',
      moveError
    );

    h.beforeRename = null;
    const restored = await launch();
    expect(restored.isSessionOnlyStore()).toBe(false);
    expect(restored.configGet('app.startHidden')).toBe(true);
  });
});

describe('settings that cannot be read right now', () => {
  function seedPair(): { settings: Buffer; key: Buffer } {
    seedSettings(STORED_KEY, { app: { startHidden: true, accountLabels: { 0: 'Payroll' } } });
    writeFileSync(inProfile(KEY_FILE), encryptedByKeychain(STORED_KEY));
    return { settings: contents(SETTINGS), key: contents(KEY_FILE) };
  }

  it.each([
    [
      'the Keychain is denied',
      (): void => void (h.keychain = false),
      (): void => void (h.keychain = true),
      'Keychain is unavailable',
    ],
    [
      'the key file cannot be read',
      (): void => chmodSync(inProfile(KEY_FILE), 0o000),
      (): void => chmodSync(inProfile(KEY_FILE), 0o600),
      'EACCES',
    ],
    [
      'the settings file cannot be read',
      (): void => chmodSync(inProfile(SETTINGS), 0o000),
      (): void => chmodSync(inProfile(SETTINGS), 0o600),
      'EACCES',
    ],
  ])(
    'uses defaults for one session when %s, and the saved settings on the next launch',
    async (_label, block, unblock, reason) => {
      const saved = seedPair();
      block();

      const denied = await launch();

      expect(denied.isSessionOnlyStore()).toBe(true);
      expect(denied.configGet('app.startHidden')).toBe(false);
      denied.configSet('app.hideMenuBar', true);
      expect(denied.configGet('app.hideMenuBar')).toBe(true);
      expect(() => denied.configSet('app.hideMenuBar', 'yes' as never)).toThrow('schema');
      const sessionFile = denied.getStore().path;
      expect(dirname(sessionFile)).not.toBe(h.dir);
      expect(readdirSync(h.dir).sort()).toEqual([SETTINGS, KEY_FILE]);
      expect(logText()).toContain(reason);

      unblock();
      expect(contents(SETTINGS)).toEqual(saved.settings);
      expect(contents(KEY_FILE)).toEqual(saved.key);

      const allowed = await launch();

      expect(allowed.isSessionOnlyStore()).toBe(false);
      expect(allowed.configGet('app.startHidden')).toBe(true);
      expect(allowed.configGet('app.hideMenuBar')).toBe(false);
      rmSync(dirname(sessionFile), { recursive: true });
    }
  );

  it('creates no settings beside a key file it cannot decrypt', async () => {
    h.keychain = false;
    writeFileSync(inProfile(KEY_FILE), encryptedByKeychain(STORED_KEY));

    const { getStore, isSessionOnlyStore } = await launch();

    expect(isSessionOnlyStore()).toBe(true);
    expect(readdirSync(h.dir)).toEqual([KEY_FILE]);
    rmSync(dirname(getStore().path), { recursive: true });
  });

  it('keeps settings that no key opens while the Keychain is denied', async () => {
    h.keychain = false;
    seedSettings(STORED_KEY, { app: { startHidden: true } });
    const saved = contents(SETTINGS);

    const { getStore, isSessionOnlyStore } = await launch();

    expect(isSessionOnlyStore()).toBe(true);
    expect(contents(SETTINGS)).toEqual(saved);
    expect(readdirSync(h.dir)).toEqual([SETTINGS]);
    rmSync(dirname(getStore().path), { recursive: true });
  });

  it('logs neither keys nor setting values', async () => {
    seedPair();
    h.keychain = false;
    rmSync(dirname((await launch()).getStore().path), { recursive: true });
    h.keychain = true;
    await launch();
    writeFileSync(inProfile(KEY_FILE), encryptedByKeychain('0123'));
    await launch();

    expect(logText()).not.toContain(STORED_KEY);
    expect(logText()).not.toContain(derivedKey());
    expect(logText()).not.toContain('0123');
    expect(logText()).not.toContain('Payroll');
  });
});

describe('an open Keychain question', () => {
  /** Start the app, and let one timer pass while macOS waits for the user. */
  async function launchWhileAsking(): Promise<{
    config: typeof ConfigModule;
    opened: Promise<unknown>;
    onOpened: Mock;
    answer: () => void;
  }> {
    let answer = (): void => undefined;
    h.question = new Promise((resolve) => (answer = resolve));
    const asked = new Promise<void>((resolve) => (h.onAsk = resolve));
    const config = await import('./config.js');
    const onOpened = vi.fn();
    const opened = config.initializeStore().then(onOpened);
    await asked;
    // Only runs when startup leaves the main process free.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { config, opened, onOpened, answer };
  }

  beforeEach(() => {
    seedSettings(STORED_KEY, { app: { startHidden: true } });
    writeFileSync(inProfile(KEY_FILE), encryptedByKeychain(STORED_KEY));
  });

  it('holds back the store, not the main process, until the user allows access', async () => {
    const { config, opened, onOpened, answer } = await launchWhileAsking();

    expect(onOpened).not.toHaveBeenCalled();
    expect(() => config.getStore()).toThrow('Store not initialized');

    answer();
    await opened;
    expect(config.configGet('app.startHidden')).toBe(true);
    expect(config.isSessionOnlyStore()).toBe(false);
  });

  it('leads to a temporary store when the user denies access', async () => {
    const { config, opened, answer } = await launchWhileAsking();

    h.keychain = false;
    answer();
    await opened;

    expect(config.isSessionOnlyStore()).toBe(true);
    expect(readdirSync(h.dir).sort()).toEqual([SETTINGS, KEY_FILE]);
    rmSync(dirname(config.getStore().path), { recursive: true });
  });
});

describe('a key encrypted under an outdated Keychain key', () => {
  beforeEach(() => {
    seedSettings(STORED_KEY, { app: { startHidden: true } });
    writeFileSync(inProfile(KEY_FILE), encryptedByKeychain(STORED_KEY));
    h.isOutdated = true;
  });

  it('is encrypted again once the settings are open', async () => {
    const before = statSync(inProfile(KEY_FILE)).ino;

    const { configGet } = await launch();

    expect(configGet('app.startHidden')).toBe(true);
    expect(statSync(inProfile(KEY_FILE)).ino).not.toBe(before);
    expect(storedKey()).toBe(STORED_KEY);
    expect(readdirSync(h.dir).sort()).toEqual([SETTINGS, KEY_FILE]);
  });

  it('stays as it is when that fails', async () => {
    const key = contents(KEY_FILE);
    h.beforeWrite = () => {
      throw new Error('disk full');
    };

    const { configGet, isSessionOnlyStore } = await launch();

    expect(configGet('app.startHidden')).toBe(true);
    expect(isSessionOnlyStore()).toBe(false);
    expect(contents(KEY_FILE)).toEqual(key);
    expect(log.warn).toHaveBeenCalledWith(
      '[EncryptionKey] encryption-key.enc cannot be encrypted again, keeping the old file:',
      expect.objectContaining({ message: 'disk full' })
    );
  });
});
describe('damaged settings or key', () => {
  it.each([
    ['is empty', (): Buffer => Buffer.alloc(0)],
    ['cannot be decrypted', (): Buffer => Buffer.from('damaged')],
    ['does not hold 64 hexadecimal characters', (): Buffer => encryptedByKeychain('not a key')],
  ])('starts over with a new pair when the key file %s', async (_label, damage) => {
    seedSettings(STORED_KEY, { app: { startHidden: true } });
    writeFileSync(inProfile(KEY_FILE), damage());
    const settings = contents(SETTINGS);

    const first = await launch();

    expect(first.isSessionOnlyStore()).toBe(false);
    expect(first.configGet('app.startHidden')).toBe(false);
    const aside = filesSetAside();
    expect(aside).toHaveLength(2);
    for (const name of aside) expect(logText()).toContain(name);
    const [asideSettings, asideKey] = [...aside].sort();
    expect(contents(asideSettings ?? '')).toEqual(settings);
    expect(contents(asideKey ?? '')).toEqual(damage());

    first.configSet('app.hideMenuBar', true);
    const second = await launch();

    expect(second.configGet('app.hideMenuBar')).toBe(true);
    expect(filesSetAside()).toEqual(aside);
  });

  it('sets a damaged key aside when there are no settings', async () => {
    writeFileSync(inProfile(KEY_FILE), 'damaged');

    const { configSet } = await launch();
    configSet('app.startHidden', true);

    expect(filesSetAside()).toHaveLength(1);
    expect((await launch()).configGet('app.startHidden')).toBe(true);
  });

  it('opens settings under the derived key beside a damaged key file', async () => {
    seedSettings(derivedKey(), { app: { startHidden: true } });
    writeFileSync(inProfile(KEY_FILE), 'damaged');

    expect((await launch()).configGet('app.startHidden')).toBe(true);
    expect(filesSetAside()).toEqual([expect.stringMatching(/^encryption-key\.enc\.damaged-\d+$/)]);

    expect((await launch()).configGet('app.startHidden')).toBe(true);
    expect(readSettings(storedKey())['app']).toEqual(
      expect.objectContaining({ startHidden: true })
    );
  });

  it('still opens those settings when the damaged key cannot be moved', async () => {
    seedSettings(derivedKey(), { app: { startHidden: true } });
    writeFileSync(inProfile(KEY_FILE), 'damaged');
    h.beforeRename = () => {
      throw Object.assign(new Error('read-only'), { code: 'EROFS' });
    };

    const { configGet, isSessionOnlyStore } = await launch();

    expect(configGet('app.startHidden')).toBe(true);
    expect(isSessionOnlyStore()).toBe(false);
    expect(logText()).toContain('EROFS');
  });

  it.each([
    ['is not a settings file', (): void => writeFileSync(inProfile(SETTINGS), 'damaged')],
    ['is empty', (): void => writeFileSync(inProfile(SETTINGS), '')],
    [
      'was cut short',
      (): void => writeFileSync(inProfile(SETTINGS), contents(SETTINGS).subarray(0, 40)),
    ],
    ['does not match the schema', (): void => seedSettings(STORED_KEY, { window: 'wide' })],
  ])('replaces only the settings file when it %s', async (_label, damage) => {
    seedSettings(STORED_KEY, { app: { startHidden: true } });
    writeFileSync(inProfile(KEY_FILE), encryptedByKeychain(STORED_KEY));
    damage();
    const settings = contents(SETTINGS);
    const key = contents(KEY_FILE);

    const { configGet, configSet, isSessionOnlyStore } = await launch();
    configSet('app.hideMenuBar', true);

    expect(isSessionOnlyStore()).toBe(false);
    expect(configGet('app.startHidden')).toBe(false);
    expect(contents(KEY_FILE)).toEqual(key);
    expect(readSettings(STORED_KEY)['app']).toEqual(expect.objectContaining({ hideMenuBar: true }));
    const [aside, ...rest] = filesSetAside();
    expect(rest).toEqual([]);
    expect(aside).toMatch(/^config\.json\.damaged-\d+$/);
    expect(contents(aside ?? '')).toEqual(settings);
    expect(logText()).toContain(aside);
  });

  it('replaces settings that no key opens when there is no key file', async () => {
    seedSettings(STORED_KEY, { app: { startHidden: true } });

    const { configGet } = await launch();

    expect(configGet('app.startHidden')).toBe(false);
    expect(filesSetAside()).toEqual([expect.stringMatching(/^config\.json\.damaged-\d+$/)]);
    expect(readSettings(storedKey())['app']).toBeDefined();
  });

  it('leaves the legacy file in place when a key file already exists', async () => {
    seedSettings(derivedKey(), { app: { startHidden: true } });
    writeFileSync(inProfile(KEY_FILE), encryptedByKeychain(STORED_KEY));
    const key = contents(KEY_FILE);

    const { configGet, isSessionOnlyStore } = await launch();

    expect(configGet('app.startHidden')).toBe(true);
    expect(isSessionOnlyStore()).toBe(false);
    expect(contents(KEY_FILE)).toEqual(key);
    expect(readSettings(derivedKey())['app']).toEqual(
      expect.objectContaining({ startHidden: true })
    );
    expect(filesSetAside()).toEqual([]);
  });
});

describe('validateAndUpdateCacheVersion', () => {
  const seedMeta = (meta: Record<string, unknown>): void => {
    writeFileSync(inProfile(KEY_FILE), encryptedByKeychain(STORED_KEY));
    seedSettings(STORED_KEY, { _meta: meta });
  };

  it('should update metadata when cache version is different', async () => {
    seedMeta({ cacheVersion: '0.9.0', lastAppVersion: '0.0.0', lastUpdated: 0 });

    const { configGet } = await launch();

    expect(configGet('_meta')).toEqual(expect.objectContaining({ cacheVersion: '1.0.0' }));
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Cache invalidation triggered'));
  });

  it('should update metadata when app version is different', async () => {
    seedMeta({ cacheVersion: '1.0.0', lastAppVersion: '0.0.1-old', lastUpdated: 0 });

    const { configGet } = await launch();

    expect(configGet('_meta')).toEqual(expect.objectContaining({ lastAppVersion: '0.0.0' }));
  });

  it('should not update metadata when versions match', async () => {
    seedMeta({ cacheVersion: '1.0.0', lastAppVersion: '0.0.0', lastUpdated: 500 });

    const { configGet } = await launch();

    expect(configGet('_meta')).toEqual(expect.objectContaining({ lastUpdated: 500 }));
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('Cache version valid'));
  });

  it('should handle error in validateAndUpdateCacheVersion gracefully', async () => {
    const { getPackageInfo } = await import('./utils/platform/packageInfo.js');
    vi.mocked(getPackageInfo).mockImplementationOnce(() => {
      throw new Error('package.json is gone');
    });

    const { getStore } = await launch();

    expect(getStore()).toBeDefined();
    expect(log.error).toHaveBeenCalledWith(
      '[Config] Failed to validate cache version:',
      expect.any(Error)
    );
  });

  it('should handle missing _meta fields gracefully', async () => {
    seedMeta({});

    const { configGet } = await launch();

    expect(configGet('_meta')).toEqual(
      expect.objectContaining({ cacheVersion: '1.0.0', lastAppVersion: '0.0.0' })
    );
  });
});

describe('getStore', () => {
  it('should throw before initializeStore is called', async () => {
    const { getStore } = await import('./config.js');
    expect(() => getStore()).toThrow(
      'Store not initialized. Call initializeStore() before using the store.'
    );
  });

  it('should return the store instance after initialization', async () => {
    const { getStore } = await launch();
    expect(getStore()).toBeInstanceOf(Store);
  });
});

describe('Store Proxy', () => {
  it('should proxy get trap to the underlying store', async () => {
    const { default: config, getStore } = await launch();

    expect(config.get('app')).toEqual(getStore().get('app'));
    expect(config.path).toBe(inProfile(SETTINGS));
  });

  it('should proxy set trap to the underlying store', async () => {
    const { default: config, getStore } = await launch();

    Reflect.set(config, 'testProperty', 'test-value');

    expect(Reflect.get(getStore(), 'testProperty')).toBe('test-value');
  });

  it('should proxy has trap to check if property exists in store', async () => {
    const { default: config } = await launch();

    expect('get' in config).toBe(true);
    expect('noSuchMember' in config).toBe(false);
  });

  it('should proxy ownKeys trap to return keys from store', async () => {
    const { default: config, getStore } = await launch();

    expect(Reflect.ownKeys(config)).toEqual(Reflect.ownKeys(getStore()));
  });

  it('should proxy getOwnPropertyDescriptor trap', async () => {
    const { default: config } = await launch();
    Reflect.set(config, 'testProperty', 'test-value');

    expect(Object.getOwnPropertyDescriptor(config, 'testProperty')).toEqual(
      expect.objectContaining({ value: 'test-value' })
    );
  });

  it('should bind function properties to the store instance', async () => {
    const { default: config } = await launch();
    const { get } = config;

    expect(get('app.autoCheckForUpdates')).toBe(true);
  });

  it('should throw from all proxy traps when store is not initialized', async () => {
    const { default: config } = await import('./config.js');

    expect(() => config.path).toThrow('Store not initialized');
    expect(() => Reflect.set(config, 'test', 'val')).toThrow('Store not initialized');
    expect(() => 'get' in config).toThrow('Store not initialized');
    expect(() => Object.keys(config)).toThrow('Store not initialized');
    expect(() => Object.getOwnPropertyDescriptor(config, 'get')).toThrow('Store not initialized');
  });
});

describe('Cache layer behavior in config', () => {
  it('should skip cache layer in test environment (NODE_ENV=test)', async () => {
    const { addCacheLayer } = await import('./utils/config/configCache.js');
    await launch();

    expect(addCacheLayer).not.toHaveBeenCalled();
  });

  it('should call clearCache on CachedStore when version changes', async () => {
    const { isCachedStore } = await import('./utils/config/configCache.js');
    vi.mocked(isCachedStore).mockReturnValueOnce(true);
    const clearCache = vi.fn();
    Object.defineProperty(Store.prototype, 'clearCache', { value: clearCache, configurable: true });

    try {
      await launch();
      expect(clearCache).toHaveBeenCalledOnce();
    } finally {
      Reflect.deleteProperty(Store.prototype, 'clearCache');
    }
  });
});
