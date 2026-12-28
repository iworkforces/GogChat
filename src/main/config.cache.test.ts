/**
 * The settings cache as the app gets it: real electron-store, real file, no
 * switch for tests. conf reads through the same `node:fs` object as this file,
 * so a spy on it counts the decryptions.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Store from 'electron-store';
import type { StoreType } from '../shared/types/config.js';
import { asAccountIndex } from '../shared/types/branded.js';
import type * as ConfigModule from './config.js';

const h = vi.hoisted(() => ({ dir: '', keychain: true }));

vi.mock('electron', async () => {
  const mocks = await import('../../tests/mocks/safeStorage.js');
  return {
    app: { getName: () => 'gogchat', getPath: () => h.dir, getAppPath: () => '/fake/app/path' },
    safeStorage: mocks.fakeSafeStorage(h),
  };
});

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('./utils/platform/packageInfo', () => ({
  getPackageInfo: vi.fn(() => ({ version: '0.0.0' })),
}));

let config: typeof ConfigModule;
let reads: MockInstance<typeof fs.readFileSync>;

const settingsReads = (): number =>
  reads.mock.calls.filter(([file]) => file === join(h.dir, 'config.json')).length;

function readManySettings(): void {
  for (let i = 0; i < 5; i++) {
    config.configGet('app.startHidden');
    config.configGet('app.accountLabels');
    config.configGet('app');
    config.configGet('window.bounds');
    config.configGet('accountWindows');
    config.configGet('memory');
  }
}

async function launch(): Promise<void> {
  vi.resetModules();
  config = await import('./config.js');
  await config.initializeStore();
  reads = vi.spyOn(fs, 'readFileSync');
}

beforeEach(() => {
  h.dir = fs.mkdtempSync(join(tmpdir(), 'gogchat-cache-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('settings cache', () => {
  it.each([
    ['a new store', (): void => undefined],
    [
      'a store that was just re-encrypted',
      (): void => {
        const encryptionKey = createHash('sha256').update(`gogchat-${h.dir}`).digest('hex');
        new Store({ cwd: h.dir, encryptionKey }).set('app', { startHidden: true });
      },
    ],
  ])('reads the file of %s once for any number of settings', async (_label, seed) => {
    seed();
    await launch();

    readManySettings();

    expect(settingsReads()).toBe(1);
  });

  it('returns the new value after a write, and reads the file once more', async () => {
    await launch();
    readManySettings();

    config.configSet('app.startHidden', true);
    expect(config.configGet('app.startHidden')).toBe(true);

    reads.mockClear();
    readManySettings();
    expect(settingsReads()).toBe(0);
  });

  it('keeps a section and the keys below it in agreement', async () => {
    await launch();
    const store = config.getStore();
    const expectAgreement = (startHidden: boolean): void => {
      expect(config.configGet('app.startHidden')).toBe(startHidden);
      expect(config.configGet('app')?.startHidden).toBe(startHidden);
      expect(store.store.app?.startHidden).toBe(startHidden);
    };
    expectAgreement(false);

    config.configSet('app', { ...store.get('app'), startHidden: true });
    expectAgreement(true);

    config.configSet('app.startHidden', false);
    expectAgreement(false);

    config.configSet('app.startHidden', true);
    store.delete('app');
    expectAgreement(false);

    config.configSet('app', { startHidden: true } as StoreType['app']);
    store.clear();
    expectAgreement(false);
  });

  it('hands out frozen values, which their owners copy before a change', async () => {
    await launch();
    expect(Object.isFrozen(config.configGet('app.accountLabels'))).toBe(true);
    const windows = await import('./utils/account/accountWindowsStore.js');
    const retained = await import('./utils/account/retainedAccounts.js');
    const labels = await import('./utils/platform/accountLabelStore.js');
    const [first, second] = [asAccountIndex(1), asAccountIndex(2)];
    const state = (x: number): StoreType['window'] => ({
      bounds: { x, y: 10, width: 900, height: 700 },
      isMaximized: false,
    });

    // The second change of each kind starts from a value that is in the cache.
    await windows.persistAccountWindowState(first, state(1));
    await windows.persistAccountWindowState(second, state(2));
    await windows.persistAccountWindowState(first, state(3));
    await windows.deleteAccountWindowState(second);
    retained.retainAccount(second);
    retained.retainAccount(first);
    retained.removeRetainedAccount(second);
    labels.setStoredAccountLabel(first, 'Ops');
    labels.setStoredAccountLabel(second, 'Sales');
    labels.setStoredAccountLabel(first, '');

    expect(config.configGet('accountWindows')).toEqual({ 1: state(3) });
    expect(config.configGet('app.retainedAccountIndices')).toEqual([0, 1]);
    expect(config.configGet('app.accountLabels')).toEqual({ 2: 'Sales' });
  });
});
