/**
 * The one-time re-encryption of the settings, and what a launch makes of an
 * interrupted one. Keys, settings and files are real; only Electron is faked.
 */

import { createHash } from 'node:crypto';
import type * as NodeFs from 'node:fs';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, parse } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { safeStorage } from 'electron';
import Store from 'electron-store';
import log from 'electron-log';
import type { StoreType } from '../../../shared/types/config.js';
import { decryptedByKeychain, encryptedByKeychain } from '../../../../tests/mocks/safeStorage.js';
import { readKeyFile } from '../security/encryptionKey.js';
import { schema } from './configSchema.js';
import type { OpenedSettings } from './openSettings.js';
import { openSettings } from './openSettings.js';
import type { Recovery } from './rekeyConfigStore.js';
import { recoverRekey, rekeyConfigStore } from './rekeyConfigStore.js';

const h = vi.hoisted(() => ({
  dir: '',
  keychain: true,
  beforeOperation: null as ((operation: string, file: string, target?: string) => void) | null,
}));

vi.mock('electron', async () => {
  const mocks = await import('../../../../tests/mocks/safeStorage.js');
  return {
    app: { getName: () => 'GogChat', getPath: () => h.dir },
    safeStorage: mocks.fakeSafeStorage(h),
  };
});

// electron-store writes through its own copy of node:fs, so this only sees the
// operations of the migration itself.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      h.beforeOperation?.('rename', from, to);
      actual.renameSync(from, to);
    },
    writeFileSync: (file: string, data: string | Buffer, options?: NodeFs.WriteFileOptions) => {
      const flushed = typeof options === 'object' && options?.flush === true;
      h.beforeOperation?.(flushed ? 'write+flush' : 'write', file);
      actual.writeFileSync(file, data, options);
    },
    rmSync: (file: string, options?: NodeFs.RmOptions) => {
      h.beforeOperation?.('remove', file);
      actual.rmSync(file, options);
    },
    openSync: (file: string, flags: string) => {
      h.beforeOperation?.('open', file);
      return actual.openSync(file, flags);
    },
  };
});

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const CONFIG = 'config.json';
const BACKUP = 'config.json.bak';
const STAGED_CONFIG = 'config.rekey.json';
const KEY = 'encryption-key.enc';
const STAGED_KEY = 'encryption-key.enc.new';
const JOURNAL = 'rekey.step';

const NEW_KEY = 'cd'.repeat(32);
const SAVED = {
  app: { startHidden: true, accountLabels: { 1: 'Ops' }, retainedAccountIndices: [0, 1] },
  accountWindows: { 1: { bounds: { x: 5, y: 6, width: 900, height: 700 }, isMaximized: false } },
};

const legacyKey = (): string => createHash('sha256').update(`GogChat-${h.dir}`).digest('hex');
const files = (): string[] => readdirSync(h.dir).sort();
const has = (name: string): boolean => files().includes(name);
const withoutSetAside = (): string[] => files().filter((name) => !name.includes('.damaged-'));

/** Write a settings file that only `encryptionKey` opens. `label` tells two copies apart. */
function writeSettings(name: string, encryptionKey: string, label = 'Ops'): void {
  const { name: base, ext } = parse(name);
  new Store<Record<string, unknown>>({
    cwd: h.dir,
    name: base,
    fileExtension: ext.slice(1),
    encryptionKey,
  }).set({ ...SAVED, app: { ...SAVED.app, accountLabels: { 1: label } } });
}

function writeKey(name: string, key: string): void {
  writeFileSync(join(h.dir, name), encryptedByKeychain(key));
}

function writeJournal(step: string): void {
  writeFileSync(join(h.dir, JOURNAL), step);
}

function storedKey(): string {
  return decryptedByKeychain(readFileSync(join(h.dir, KEY)));
}

/** The label in config.json, when `encryptionKey` opens it. */
function labelUnder(encryptionKey: string): unknown {
  return new Store<StoreType>({ cwd: h.dir, encryptionKey }).get('app').accountLabels?.['1'];
}

async function recover(): Promise<Recovery> {
  const live = await readKeyFile(join(h.dir, KEY), h.keychain);
  const staged = await readKeyFile(join(h.dir, STAGED_KEY), h.keychain);
  return recoverRekey(h.dir, { live, staged, derived: legacyKey() });
}

async function launch(): Promise<OpenedSettings> {
  const opened = await openSettings(
    (cwd, encryptionKey) => new Store<StoreType>({ cwd, schema, encryptionKey })
  );
  if (opened.sessionOnly) rmSync(dirname(opened.store.path), { recursive: true });
  return opened;
}

type Disk = Map<string, Buffer>;

function readDisk(): Disk {
  return new Map(files().map((name) => [name, readFileSync(join(h.dir, name))]));
}

function writeDisk(disk: Disk): void {
  for (const name of files()) rmSync(join(h.dir, name));
  for (const [name, contents] of disk) writeFileSync(join(h.dir, name), contents);
}

/** Every state a power cut during `action` can leave behind, by the step that did not run. */
async function statesDuring(action: () => Promise<unknown>): Promise<Array<[string, Disk]>> {
  const states: Array<[string, Disk]> = [];
  h.beforeOperation = (operation, file, target) => {
    h.beforeOperation = null;
    const step = [operation, basename(file), basename(target ?? '')].join(' ').trim();
    states.push([`before ${step}`, readDisk()]);
    h.beforeOperation = record;
  };
  const record = h.beforeOperation;
  try {
    await action();
  } finally {
    h.beforeOperation = null;
  }
  states.push(['after the last step', readDisk()]);
  return states;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.dir = mkdtempSync(join(tmpdir(), 'gogchat-rekey-'));
  h.keychain = true;
  h.beforeOperation = null;
});

afterEach(() => {
  h.beforeOperation = null;
  rmSync(h.dir, { recursive: true, force: true });
});

describe('rekeyConfigStore', () => {
  const openLegacy = (): Store<StoreType> =>
    new Store<StoreType>({ cwd: h.dir, encryptionKey: legacyKey() });

  it('re-encrypts the live config and leaves no side files', async () => {
    writeSettings(CONFIG, legacyKey());

    const next = await rekeyConfigStore(openLegacy());

    expect(next?.path).toBe(join(h.dir, CONFIG));
    expect(next?.store).toMatchObject(SAVED);
    expect(new Store({ cwd: h.dir, encryptionKey: storedKey() }).store).toMatchObject(SAVED);
    expect(files()).toEqual([CONFIG, KEY]);
  });

  it('writes every file completely before it gets its final name', async () => {
    writeSettings(CONFIG, legacyKey());
    const operations: string[] = [];
    h.beforeOperation = (operation, file, target) =>
      operations.push([operation, basename(file), basename(target ?? '')].join(' ').trim());

    await rekeyConfigStore(openLegacy());

    const journalStep = [`write+flush ${JOURNAL}.tmp`, `rename ${JOURNAL}.tmp ${JOURNAL}`];
    expect(operations).toEqual([
      `remove ${STAGED_CONFIG}`,
      `write+flush ${STAGED_KEY}.tmp`,
      `rename ${STAGED_KEY}.tmp ${STAGED_KEY}`,
      // Opened to flush what electron-store wrote.
      `open ${STAGED_CONFIG}`,
      ...journalStep,
      `rename ${CONFIG} ${BACKUP}`,
      ...journalStep,
      `rename ${STAGED_CONFIG} ${CONFIG}`,
      ...journalStep,
      `rename ${STAGED_KEY} ${KEY}`,
      ...journalStep,
      `remove ${BACKUP}`,
      `remove ${JOURNAL}`,
    ]);
  });

  it('does not pause between the staged key and the last clean-up step', async () => {
    writeSettings(CONFIG, legacyKey());
    let hasPaused: boolean | undefined;
    const steps: string[] = [];
    h.beforeOperation = (operation, file) => {
      if (hasPaused === undefined) {
        hasPaused = false;
        void Promise.resolve().then(() => (hasPaused = true));
      }
      steps.push(`${operation} ${basename(file)} ${hasPaused}`);
    };

    await rekeyConfigStore(openLegacy());

    expect(steps.at(-1)).toBe(`remove ${JOURNAL} false`);
    expect(hasPaused).toBe(true);
  });

  it('changes nothing when the new key cannot be encrypted', async () => {
    writeSettings(CONFIG, legacyKey());
    const before = readDisk();
    vi.spyOn(safeStorage, 'encryptStringAsync')
      .mockResolvedValueOnce(Buffer.from('probe'))
      .mockRejectedValueOnce(new Error('Keychain locked'));

    await expect(rekeyConfigStore(openLegacy())).rejects.toThrow('Keychain locked');

    expect(readDisk()).toEqual(before);
  });

  it('skips the entry that conf reserves', async () => {
    writeSettings(CONFIG, legacyKey());
    const legacy = {
      store: { ...openLegacy().store, __internal__: { migrations: { version: '0.0.0' } } },
    } as unknown as Store<StoreType>;

    expect((await rekeyConfigStore(legacy))?.store).toMatchObject(SAVED);
  });

  it('still imports data when the legacy config file is already absent', async () => {
    const legacy = { store: SAVED } as unknown as Store<StoreType>;

    expect((await rekeyConfigStore(legacy))?.store).toMatchObject(SAVED);
    expect(files()).toEqual([CONFIG, KEY]);
  });

  it('does not move the config when SafeStorage is unavailable', async () => {
    h.keychain = false;
    writeSettings(CONFIG, legacyKey());

    expect(await rekeyConfigStore(openLegacy())).toBeNull();

    expect(labelUnder(legacyKey())).toBe('Ops');
    expect(files()).toEqual([CONFIG]);
  });

  it('does not start beside an existing key file', async () => {
    writeSettings(CONFIG, legacyKey());
    writeKey(KEY, NEW_KEY);

    expect(await rekeyConfigStore(openLegacy())).toBeNull();

    expect(storedKey()).toBe(NEW_KEY);
    expect(files()).toEqual([CONFIG, KEY]);
  });

  it('puts the backup back when the new key does not open the new settings', async () => {
    writeSettings(CONFIG, legacyKey());
    h.beforeOperation = (operation, file) => {
      if (operation === 'rename' && basename(file) === STAGED_KEY) {
        h.beforeOperation = null;
        writeFileSync(join(h.dir, CONFIG), 'cut short');
      }
    };

    const { store, sessionOnly } = await launch();

    expect(sessionOnly).toBe(false);
    expect(store.store).toMatchObject(SAVED);
    expect(labelUnder(legacyKey())).toBe('Ops');
    expect(files()).toEqual([CONFIG]);
    expect(log.error).toHaveBeenCalledWith(
      '[Config] Migration failed, continuing with legacy key:',
      expect.any(SyntaxError)
    );
  });

  it('finishes when the backup cannot be removed, and removes it on the next launch', async () => {
    writeSettings(CONFIG, legacyKey());
    h.beforeOperation = (operation, file) => {
      if (operation === 'remove' && basename(file) === BACKUP) throw new Error('busy');
    };

    expect((await launch()).store.store).toMatchObject(SAVED);
    expect(has(BACKUP)).toBe(true);

    h.beforeOperation = null;
    expect((await launch()).store.store).toMatchObject(SAVED);
    expect(files()).toEqual([CONFIG, KEY]);
  });
});

describe('rekeyConfigStore recovery', () => {
  it('restores a bak left beside a key when there is no journal', async () => {
    writeSettings(BACKUP, legacyKey());
    writeKey(KEY, NEW_KEY);

    await recover();

    expect(labelUnder(legacyKey())).toBe('Ops');
    expect(withoutSetAside()).toEqual([CONFIG]);
  });

  it('drops side files from a prepared journal and keeps the live config', async () => {
    writeSettings(CONFIG, legacyKey());
    writeSettings(STAGED_CONFIG, NEW_KEY, 'staged');
    writeKey(STAGED_KEY, NEW_KEY);
    writeJournal('prepared');

    await recover();

    expect(labelUnder(legacyKey())).toBe('Ops');
    expect(files()).toEqual([CONFIG]);
  });

  it('puts the live file back when prepared died after the rename', async () => {
    writeSettings(BACKUP, legacyKey());
    writeSettings(STAGED_CONFIG, NEW_KEY, 'staged');
    writeKey(STAGED_KEY, NEW_KEY);
    writeKey(KEY, 'ef'.repeat(32));
    writeJournal('prepared');

    await recover();

    expect(labelUnder(legacyKey())).toBe('Ops');
    expect(withoutSetAside()).toEqual([CONFIG]);
  });

  it('finishes an aside commit when the staged config and key are both present', async () => {
    writeSettings(BACKUP, legacyKey());
    writeSettings(STAGED_CONFIG, NEW_KEY, 'staged');
    writeKey(STAGED_KEY, NEW_KEY);
    writeJournal('aside');

    await recover();

    expect(labelUnder(NEW_KEY)).toBe('staged');
    expect(storedKey()).toBe(NEW_KEY);
    expect(files()).toEqual([CONFIG, KEY]);
  });

  it.each(['aside', 'installed', 'prepared', '', 'inst', 'nonsense', null])(
    'finishes the key install when the config was replaced and the journal says %j',
    async (step) => {
      writeSettings(CONFIG, NEW_KEY);
      writeSettings(BACKUP, legacyKey(), 'old');
      writeKey(STAGED_KEY, NEW_KEY);
      if (step !== null) writeJournal(step);

      await recover();

      expect(labelUnder(NEW_KEY)).toBe('Ops');
      expect(storedKey()).toBe(NEW_KEY);
      expect(files()).toEqual([CONFIG, KEY]);
    }
  );

  it('restores the bak when installed has no staged key', async () => {
    writeFileSync(join(h.dir, CONFIG), 'partial');
    writeSettings(BACKUP, legacyKey());
    writeKey(KEY, NEW_KEY);
    writeJournal('installed');

    await recover();

    expect(labelUnder(legacyKey())).toBe('Ops');
    expect(withoutSetAside()).toEqual([CONFIG]);
    expect(files()).toHaveLength(3);
  });

  it('keeps the new config when installed has no bak and no staged key', async () => {
    writeSettings(CONFIG, NEW_KEY);
    writeKey(KEY, NEW_KEY);
    writeJournal('installed');

    await recover();

    expect(labelUnder(NEW_KEY)).toBe('Ops');
    expect(files()).toEqual([CONFIG, KEY]);
  });

  it.each(['keyed', null])(
    'deletes only the bak after a finished commit (journal %j)',
    async (step) => {
      writeSettings(CONFIG, NEW_KEY);
      writeSettings(BACKUP, legacyKey(), 'old');
      writeKey(KEY, NEW_KEY);
      if (step !== null) writeJournal(step);

      await recover();

      expect(labelUnder(NEW_KEY)).toBe('Ops');
      expect(storedKey()).toBe(NEW_KEY);
      expect(files()).toEqual([CONFIG, KEY]);
    }
  );

  it('drops staged files from a crash before the journal and leaves the live config', async () => {
    writeSettings(CONFIG, legacyKey());
    writeKey(STAGED_KEY, NEW_KEY);
    writeFileSync(join(h.dir, `${STAGED_CONFIG}.tmp-1234567890abcdef`), 'half');
    // electron-store creates the staged file with defaults before the settings go in.
    new Store<StoreType>({
      cwd: h.dir,
      name: 'config.rekey',
      schema,
      encryptionKey: NEW_KEY,
    });

    await recover();

    expect(labelUnder(legacyKey())).toBe('Ops');
    expect(files()).toEqual([CONFIG]);
  });

  it('sets a backup aside when nothing opens any copy', async () => {
    writeFileSync(join(h.dir, CONFIG), 'damaged');
    writeFileSync(join(h.dir, BACKUP), 'damaged too');
    writeKey(STAGED_KEY, NEW_KEY);

    const { store, sessionOnly } = await launch();

    expect(sessionOnly).toBe(false);
    expect(store.get('app').startHidden).toBe(false);
    expect(withoutSetAside()).toEqual([CONFIG, KEY]);
    // The staged key exists nowhere else, and one of the damaged files may need it.
    expect(files().filter((name) => name.startsWith(`${STAGED_KEY}.damaged-`))).toHaveLength(1);
    expect(files()).toHaveLength(5);
  });

  it('shows the settings of the backup and changes nothing while the Keychain is denied', async () => {
    writeSettings(CONFIG, NEW_KEY);
    writeSettings(BACKUP, legacyKey());
    writeKey(STAGED_KEY, NEW_KEY);
    writeJournal('installed');
    const before = readDisk();

    h.keychain = false;
    const denied = await launch();

    expect(denied.sessionOnly).toBe(true);
    expect(withoutSetAside()).toEqual([CONFIG, BACKUP, STAGED_KEY, JOURNAL]);
    expect(readDisk().get(CONFIG)).toEqual(before.get(CONFIG));

    h.keychain = true;
    const allowed = await launch();

    expect(allowed.sessionOnly).toBe(false);
    expect(allowed.store.store).toMatchObject(SAVED);
    expect(files()).toEqual([CONFIG, KEY]);
  });

  it('leaves every file alone when neither the settings nor a backup can be read', async () => {
    writeSettings(CONFIG, NEW_KEY);
    writeKey(STAGED_KEY, NEW_KEY);
    const before = readDisk();

    h.keychain = false;

    expect((await launch()).sessionOnly).toBe(true);
    expect(readDisk()).toEqual(before);
  });

  it('keeps the settings visible when a repair step fails, and repairs on the next launch', async () => {
    writeSettings(BACKUP, legacyKey());
    h.beforeOperation = (operation) => {
      if (operation === 'rename') throw new Error('read-only');
    };

    const failed = await launch();

    expect(failed.sessionOnly).toBe(true);
    expect(has(BACKUP)).toBe(true);
    expect(has(CONFIG)).toBe(false);

    h.beforeOperation = null;
    expect((await launch()).store.store).toMatchObject(SAVED);
    expect(files()).toEqual([CONFIG, KEY]);
  });
});

// Every case opens dozens of real stores, which a busy machine cannot do in five seconds.
describe('a migration interrupted at any step', { timeout: 60_000 }, () => {
  function migrationStates(): Promise<Array<[string, Disk]>> {
    writeSettings(CONFIG, legacyKey());
    return statesDuring(launch);
  }

  /** Reads the settings a launch shows, also from a temporary store before it is removed. */
  async function settingsAtLaunch(): Promise<{
    settings: Partial<StoreType>;
    sessionOnly: boolean;
  }> {
    const { store, sessionOnly } = await openSettings(
      (cwd, encryptionKey) => new Store<StoreType>({ cwd, schema, encryptionKey })
    );
    const settings = store.store;
    if (sessionOnly) rmSync(dirname(store.path), { recursive: true });
    return { settings, sessionOnly };
  }

  it('shows the saved settings on the next launch', async () => {
    const states = await migrationStates();
    expect(states.length).toBeGreaterThan(12);

    for (const [step, disk] of states) {
      writeDisk(disk);

      const { settings, sessionOnly } = await settingsAtLaunch();

      expect(settings, step).toMatchObject(SAVED);
      expect(sessionOnly, step).toBe(false);
      expect(files(), step).toEqual([CONFIG, KEY]);
    }
  });

  it.each([JOURNAL, STAGED_KEY, STAGED_CONFIG, KEY, CONFIG])(
    'shows them also when %s is empty or cut short',
    async (damaged) => {
      for (const [step, disk] of await migrationStates()) {
        const contents = disk.get(damaged);
        // Without a second copy there is nothing left to show.
        const hasCopy = disk.has(BACKUP) || (damaged !== CONFIG && damaged !== KEY);
        if (!contents || !hasCopy) continue;

        for (const length of [0, Math.floor(contents.length / 2)]) {
          writeDisk(new Map(disk).set(damaged, contents.subarray(0, length)));

          expect((await settingsAtLaunch()).settings, `${step}, ${length} bytes`).toMatchObject(
            SAVED
          );
          expect((await settingsAtLaunch()).settings, `${step}, ${length} bytes`).toMatchObject(
            SAVED
          );
          expect(withoutSetAside(), `${step}, ${length} bytes`).toEqual([CONFIG, KEY]);
        }
      }
    }
  );

  it('shows them while the Keychain is denied as long as a copy opens without it', async () => {
    for (const [step, disk] of await migrationStates()) {
      writeDisk(disk);
      const hasReadableCopy = disk.has(BACKUP) || !(disk.has(KEY) || disk.has(STAGED_KEY));

      h.keychain = false;
      const denied = await settingsAtLaunch();
      if (hasReadableCopy) expect(denied.settings, step).toMatchObject(SAVED);

      h.keychain = true;
      expect((await settingsAtLaunch()).settings, step).toMatchObject(SAVED);
      expect(files(), step).toEqual([CONFIG, KEY]);
    }
  });

  it('ends the same way when the recovery is interrupted too', async () => {
    for (const [step, disk] of await migrationStates()) {
      writeDisk(disk);
      for (const [recoveryStep, midRecovery] of await statesDuring(recover)) {
        writeDisk(midRecovery);

        await recover();
        const once = readDisk();
        await recover();

        expect(readDisk(), `${step}, ${recoveryStep}`).toEqual(once);
        expect((await settingsAtLaunch()).settings, `${step}, ${recoveryStep}`).toMatchObject(
          SAVED
        );
      }
    }
  });
});
