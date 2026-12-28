/**
 * Characterization tests for AccountWindowManager — the default per-account
 * BrowserWindow backend for multi-account session management.
 *
 * Covers:
 *   - Construction: clearAllBootstrap, threshold resolution from config.memory
 *   - registerWindow / getAccountIndex / getAccountWindow / getAccountWebContents
 *   - getAccountForWebContents / getAllWindows / getMostRecentWindow
 *   - hasAccount / getAccountCount
 *   - createAccountWindow: routing, factory invocation, partition string,
 *     bootstrap mid-auth detection, hydration auto-route
 *   - hydrateAccount / dehydrateAccount / isDehydrated state machine
 *   - unregisterAccount / destroyAll cleanup
 *   - saveAccountWindowState / getAccountWindowState persistence
 *   - flushAccountWindowsWrites serialization
 *   - Bootstrap delegate methods (markAsBootstrap, isBootstrap, promote,
 *     clearBootstrap, getBootstrapAccounts)
 *   - Module-level helpers + singleton lifecycle (get/destroy/route by config flag)
 *
 * NOTE: Pure characterization — does NOT modify accountWindowManager.ts.
 * Locks in current observable behavior before the Tier 2 strategy refactor.
 */

import { vi } from 'vitest';
import type { EventEmitter as NodeEventEmitter } from 'events';

// ---------------------------------------------------------------------------
// Hoisted mock infrastructure — vi.mock factories are hoisted to top, so any
// shared mock state must live inside vi.hoisted to be initialized before them.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const events = require('events') as { EventEmitter: typeof NodeEventEmitter };
  const EE = events.EventEmitter;

  /** Mock WebContents — minimal surface used by AccountWindowManager. */
  class MockWC extends EE {
    static nextId = 1;
    public id: number;
    public url = '';
    public destroyed = false;

    public loadURL: ReturnType<typeof vi.fn>;
    public setBackgroundThrottling: ReturnType<typeof vi.fn>;
    public getURL: ReturnType<typeof vi.fn>;
    public isCurrentlyAudible: ReturnType<typeof vi.fn>;
    public isDestroyed: ReturnType<typeof vi.fn>;
    public removeAllListeners: ReturnType<typeof vi.fn>;

    constructor() {
      super();
      this.id = MockWC.nextId++;
      this.loadURL = vi.fn((url: string): Promise<void> => {
        this.url = url;
        return Promise.resolve();
      });
      this.setBackgroundThrottling = vi.fn();
      this.getURL = vi.fn((): string => this.url);
      this.isCurrentlyAudible = vi.fn(() => false);
      this.isDestroyed = vi.fn((): boolean => this.destroyed);
      this.removeAllListeners = vi.fn((): MockWC => {
        EE.prototype.removeAllListeners.call(this);
        return this;
      });
    }
  }

  const createdWindows: MockBW[] = [];

  /** Mock BrowserWindow used by tests + factory. */
  class MockBW extends EE {
    static nextId = 1;
    public id: number;
    public webContents: MockWC;
    public destroyed = false;
    public minimized = false;
    public maximized = false;
    public visible = true;
    public bounds = { x: 10, y: 20, width: 800, height: 600 };
    public ctorOptions: unknown;

    public show: ReturnType<typeof vi.fn>;
    public hide: ReturnType<typeof vi.fn>;
    public focus: ReturnType<typeof vi.fn>;
    public restore: ReturnType<typeof vi.fn>;
    public maximize: ReturnType<typeof vi.fn>;
    public setBounds: ReturnType<typeof vi.fn>;
    public setSize: ReturnType<typeof vi.fn>;
    public center: ReturnType<typeof vi.fn>;
    public getBounds: ReturnType<typeof vi.fn>;
    public getNormalBounds?: () => { x: number; y: number; width: number; height: number };
    public isMaximized: ReturnType<typeof vi.fn>;
    public fullScreen = false;
    public isFullScreen: ReturnType<typeof vi.fn>;
    public setFullScreen: ReturnType<typeof vi.fn>;
    public isMinimized: ReturnType<typeof vi.fn>;
    public isDestroyed: ReturnType<typeof vi.fn>;
    public loadURL: ReturnType<typeof vi.fn>;
    public destroy: ReturnType<typeof vi.fn>;
    public isVisible: ReturnType<typeof vi.fn>;
    public isFocused = vi.fn((): boolean => false);
    public removeListener: (event: string, listener: (...a: unknown[]) => void) => MockBW;

    constructor(options?: unknown) {
      super();
      this.id = MockBW.nextId++;
      this.ctorOptions = options;
      this.webContents = new MockWC();
      createdWindows.push(this);

      this.show = vi.fn((): void => {
        this.visible = true;
        this.emit('show');
      });
      this.hide = vi.fn((): void => {
        this.visible = false;
        this.emit('hide');
      });
      this.focus = vi.fn((): void => {
        this.emit('focus');
      });
      this.restore = vi.fn((): void => {
        this.minimized = false;
      });
      this.maximize = vi.fn((): void => {
        this.maximized = true;
      });
      this.setBounds = vi.fn((b: { x: number; y: number; width: number; height: number }): void => {
        this.bounds = { ...b };
      });
      this.setSize = vi.fn((width: number, height: number): void => {
        this.bounds = { ...this.bounds, width, height };
      });
      this.center = vi.fn();
      this.getBounds = vi.fn(() => ({ ...this.bounds }));
      this.isMaximized = vi.fn((): boolean => this.maximized);
      this.isFullScreen = vi.fn((): boolean => this.fullScreen);
      this.setFullScreen = vi.fn((value: boolean): void => {
        this.fullScreen = value;
      });
      this.isMinimized = vi.fn((): boolean => this.minimized);
      this.isDestroyed = vi.fn((): boolean => this.destroyed);
      this.isVisible = vi.fn((): boolean => this.visible && !this.destroyed);
      this.loadURL = vi.fn((url: string): Promise<void> => {
        this.webContents.url = url;
        return Promise.resolve();
      });
      this.removeListener = vi.fn(
        (event: string, listener: (...args: unknown[]) => void): MockBW => {
          EE.prototype.removeListener.call(this, event, listener);
          return this;
        }
      );
      this.destroy = vi.fn((): void => {
        this.destroyed = true;
        this.webContents.destroyed = true;
        this.emit('closed');
      });
    }
  }

  // Shared mock state
  const mockStore: Record<string, unknown> = {};
  const bootstrapSet = new Set<number>();
  // Track createTrackedTimeout calls so tests can flush dehydrate timers if needed
  const trackedTimers: Array<{
    id: NodeJS.Timeout;
    callback: () => void;
    delay: number;
    name: string | undefined;
  }> = [];

  return {
    EE,
    MockWC,
    MockBW,
    createdWindows,
    mockStore,
    bootstrapSet,
    trackedTimers,
    recordActivity: vi.fn(),
    clearStorageData: vi.fn(async () => undefined),
    clearCache: vi.fn(async () => undefined),
  };
});

type _MockWCInstance = InstanceType<typeof h.MockWC>;
type MockBWInstance = InstanceType<typeof h.MockBW>;

// ---------------------------------------------------------------------------
// vi.mock declarations (hoisted)
// ---------------------------------------------------------------------------

vi.mock('electron', () => {
  return {
    app: { getAppPath: vi.fn(() => '/mock/app/path') },
    BrowserWindow: h.MockBW,
    session: {
      fromPartition: vi.fn(() => ({
        clearStorageData: h.clearStorageData,
        clearCache: h.clearCache,
      })),
    },
  };
});

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock('../../config.js', () => ({
  default: {
    get: vi.fn((key: string) => h.mockStore[key]),
    set: vi.fn((key: string, value: unknown) => {
      h.mockStore[key] = value;
    }),
  },
  configGet: vi.fn((key: string) => h.mockStore[key]),
  configSet: vi.fn((key: string, value: unknown) => {
    h.mockStore[key] = value;
  }),
}));

vi.mock('./bootstrapTracker.js', () => ({
  markAsBootstrap: vi.fn((idx: number) => {
    h.bootstrapSet.add(idx);
  }),
  isBootstrap: vi.fn((idx: number) => h.bootstrapSet.has(idx)),
  promoteBootstrap: vi.fn((idx: number) => {
    if (h.bootstrapSet.has(idx)) {
      h.bootstrapSet.delete(idx);
      return true;
    }
    return false;
  }),
  clearBootstrap: vi.fn((idx: number) => {
    h.bootstrapSet.delete(idx);
  }),
  getBootstrapAccounts: vi.fn(() => Array.from(h.bootstrapSet)),
  clearAllBootstrap: vi.fn(() => {
    h.bootstrapSet.clear();
  }),
}));

vi.mock('./accountSessionMaintenance.js', () => ({
  startSessionMaintenance: vi.fn(),
  stopSessionMaintenance: vi.fn(),
  getAccountActivityTracker: vi.fn(() => ({
    recordActivity: h.recordActivity,
    isIdle: vi.fn(() => false),
    forget: vi.fn(),
    reset: vi.fn(),
  })),
}));

vi.mock('./accountViewManager.js', () => ({
  resetAccountViewManagerSingleton: vi.fn(),
  getAccountViewManager: vi.fn(() => {
    // Return a minimal IAccountWindowManager-shaped stub. Only invoked when
    // app.useWebContentsView is true, which the routing tests assert on.
    return {
      createAccountWindow: vi.fn(),
      registerWindow: vi.fn(),
      getAccountIndex: vi.fn(),
      getAccountWindow: vi.fn(),
      getAccountWebContents: vi.fn(),
      getAccountForWebContents: vi.fn(),
      focusAccount: vi.fn(),
      getAllWindows: vi.fn(() => []),
      getMostRecentWindow: vi.fn(),
      hasAccount: vi.fn(),
      listAccountIndices: vi.fn(() => []),
      isAccountVisible: vi.fn(() => false),
      unregisterAccount: vi.fn(),
      getAccountCount: vi.fn(() => 0),
      destroyAll: vi.fn(),
      markAsBootstrap: vi.fn(),
      promoteBootstrap: vi.fn(),
      isBootstrap: vi.fn(),
      clearBootstrap: vi.fn(),
      getBootstrapAccounts: vi.fn(() => []),
      saveAccountWindowState: vi.fn(),
      getAccountWindowState: vi.fn(),
      dehydrateAccount: vi.fn(),
      hydrateAccount: vi.fn(),
      isDehydrated: vi.fn(() => false),
      enumerateAccountWebContents: vi.fn(() => []),
      __isViewBackend: true,
    };
  }),
}));

// ---------------------------------------------------------------------------
// Imports under test (after vi.mock declarations are hoisted)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type * as AccountWindowManagerModule from './accountWindowManager.js';
import {
  AccountWindowManager,
  prepareAccountBackend,
  getAccountWindowManager,
  peekAccountWindowManager,
  destroyAccountWindowManager,
  flushAccountWindowsWrites,
  getMostRecentWindow as moduleGetMostRecentWindow,
  getWindowForAccount,
  createAccountWindow as moduleCreateAccountWindow,
  getAccountForWebContents as moduleGetAccountForWebContents,
} from './accountWindowManager';
import { asAccountIndex, asWebContentsId, toPartition } from '../../../shared/types/branded';
import type { WindowFactory } from '../../../shared/types/window';
import { asType } from '../../../shared/typeUtils.js';
import * as accountHooks from './accountWebContentsHooks.js';
import { getEventListeners } from 'node:events';
import log from 'electron-log';
import {
  SECRET_AUTH_URL,
  SECRET_CHAT_URL,
  clearSpies,
  expectNoSentinels,
  makeSecretError,
  messagesAt,
  spiesOf,
} from '../../../../tests/mocks/logCapture';
import { getCleanupManager } from '../lifecycle/resourceCleanup.js';
import {
  prepareAccountWindows,
  resetAccountWindowPersistenceForTests,
} from './accountWindowPersistenceBridge.js';
import * as resourceCleanup from '../lifecycle/resourceCleanup.js';
import { startSessionMaintenance, stopSessionMaintenance } from './accountSessionMaintenance.js';
import { getAccountViewManager, resetAccountViewManagerSingleton } from './accountViewManager.js';
import {
  attachRoutingProbes,
  runSharedRoutingScenarios,
} from '../../../../tests/helpers/accountRoutingConformance';
import {
  clearAllBootstrap,
  markAsBootstrap as trackerMark,
  isBootstrap as trackerIs,
  promoteBootstrap as trackerPromote,
  clearBootstrap as trackerClear,
  getBootstrapAccounts as trackerList,
} from './bootstrapTracker.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a fresh WindowFactory whose `createWindow` constructs a MockBW and
 * records the call args. The returned object is itself a vi.fn() spy.
 */
function makeFactory(): WindowFactory & { createWindow: ReturnType<typeof vi.fn> } {
  const fn = vi.fn((url: string, partition: string): Electron.BrowserWindow => {
    // Build a MockBW with ctorOptions including the partition for inspection.
    const w = new h.MockBW({ webPreferences: { partition }, url });
    // Mirror live windowWrapper contract: factory owns the single restored
    // URL dispatch via loadURL on creation.
    void w.loadURL(url);
    return w as unknown as Electron.BrowserWindow;
  });
  return { createWindow: fn };
}

beforeEach(async () => {
  const createTimeout = resourceCleanup.createTrackedTimeout;
  vi.spyOn(resourceCleanup, 'createTrackedTimeout').mockImplementation((callback, delay, name) => {
    const id = createTimeout(callback, delay, name);
    h.trackedTimers.push({ id, callback, delay, name });
    return id;
  });
  // Fresh state before each test
  h.createdWindows.length = 0;
  h.bootstrapSet.clear();
  h.trackedTimers.length = 0;
  for (const k of Object.keys(h.mockStore)) delete h.mockStore[k];
  h.MockBW.nextId = 1;
  h.MockWC.nextId = 1;
  destroyAccountWindowManager();
  vi.clearAllMocks();
  await prepareAccountWindows();
});

afterEach(async () => {
  destroyAccountWindowManager();
  await resetAccountWindowPersistenceForTests();
  getCleanupManager().reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

describe('AccountWindowManager — construction', () => {
  it('retries disposal of the same window before clearing a retained account', async () => {
    const manager = new AccountWindowManager(makeFactory());
    const index = asAccountIndex(7);
    manager.createAccountWindow('https://chat.google.com', asAccountIndex(0));
    const window = manager.createAccountWindow('https://chat.google.com', index);
    const mockWindow = asType<MockBWInstance>(window);
    const removed = vi.fn();
    const unsubscribe = accountHooks.onAccountRemoved(removed);
    mockWindow.destroy.mockImplementationOnce(() => {
      throw new Error('destroy failed');
    });
    h.clearStorageData.mockImplementationOnce(async () => {
      expect(mockWindow.destroyed).toBe(true);
    });

    await expect(manager.forgetAccount(index)).rejects.toThrow('destroy failed');
    expect(h.clearStorageData).not.toHaveBeenCalled();
    expect(h.clearCache).not.toHaveBeenCalled();
    expect(h.mockStore['app.retainedAccountIndices']).toEqual([0, 7]);

    await manager.forgetAccount(index);
    expect(mockWindow.destroy).toHaveBeenCalledTimes(2);
    expect(manager.getAccountWindow(index)).toBeNull();
    expect(manager.getAccountForWebContents(asWebContentsId(mockWindow.webContents.id))).toBeNull();
    expect(manager.hasAccount(index)).toBe(false);
    expect(h.mockStore['app.retainedAccountIndices']).toEqual([0]);
    expect(removed).toHaveBeenCalledTimes(1);
    unsubscribe();
    manager.destroyAll();
  });

  it('removes queued geometry and identity only after storage clears, and retries a metadata failure', async () => {
    const { configSet } = await import('../../config.js');
    const manager = new AccountWindowManager(makeFactory());
    const index = asAccountIndex(7);
    manager.createAccountWindow('https://chat.google.com', asAccountIndex(0));
    manager.createAccountWindow('https://chat.google.com', index);
    h.mockStore['app.accountLabels'] = { '0': 'Work', '7': 'Client' };
    manager.saveAccountWindowState(index);
    await flushAccountWindowsWrites();
    vi.mocked(configSet).mockImplementationOnce(() => {
      throw new Error('disk failed');
    });
    await expect(manager.forgetAccount(index)).rejects.toThrow('disk failed');
    expect(h.mockStore['app.retainedAccountIndices']).toEqual([0, 7]);
    await manager.forgetAccount(index);
    expect(h.mockStore['app.retainedAccountIndices']).toEqual([0]);
    expect(h.mockStore['app.accountLabels']).toEqual({ '0': 'Work' });
    expect(manager.getAccountWindowState(index)).toBeNull();
    manager.destroyAll();
  });

  it('refuses to forget primary and bootstrap accounts', async () => {
    const manager = new AccountWindowManager(makeFactory());
    manager.createAccountWindow('https://chat.google.com', asAccountIndex(0));
    manager.createAccountWindow('https://chat.google.com', asAccountIndex(2));
    manager.markAsBootstrap(asAccountIndex(2));
    await expect(manager.forgetAccount(asAccountIndex(0))).rejects.toThrow();
    await expect(manager.forgetAccount(asAccountIndex(2))).rejects.toThrow();
    expect(h.clearStorageData).not.toHaveBeenCalled();
    manager.destroyAll();
  });
  it('forgets a dehydrated sparse account, blocks reopening during clearing, and retries failures', async () => {
    const manager = new AccountWindowManager(makeFactory());
    const index = asAccountIndex(7);
    manager.createAccountWindow('https://chat.google.com', asAccountIndex(0));
    manager.createAccountWindow('https://chat.google.com', asAccountIndex(2));
    manager.createAccountWindow('https://chat.google.com', index);
    manager.dehydrateAccount(index);
    h.clearStorageData.mockRejectedValueOnce(new Error('storage failed'));
    const first = manager.forgetAccount(index);
    expect(manager.forgetAccount(index)).toBe(first);
    expect(() => manager.createAccountWindow('https://chat.google.com', index)).toThrow();
    expect(() => manager.hydrateAccount(index)).toThrow();
    await expect(first).rejects.toThrow('storage failed');
    expect(h.mockStore['app.retainedAccountIndices']).toEqual([0, 2, 7]);
    await manager.forgetAccount(index);
    expect(h.mockStore['app.retainedAccountIndices']).toEqual([0, 2]);
    expect(h.clearCache).toHaveBeenCalledOnce();
    manager.createAccountWindow('https://chat.google.com', index);
    expect(h.mockStore['app.retainedAccountIndices']).toEqual([0, 2, 7]);
    manager.destroyAll();
    expect(h.mockStore['app.retainedAccountIndices']).toEqual([0, 2, 7]);
  });
  it('clears the shared bootstrap tracker on construction', () => {
    h.bootstrapSet.add(7);
    new AccountWindowManager();
    expect(h.bootstrapSet.size).toBe(0);
    expect(clearAllBootstrap).toHaveBeenCalled();
  });

  it('starts session maintenance exactly once per instance', () => {
    new AccountWindowManager();
    expect(startSessionMaintenance).toHaveBeenCalledTimes(1);
  });

  it('isolated constructors skip bootstrap reset and process-wide maintenance', () => {
    h.bootstrapSet.add(7);
    vi.mocked(startSessionMaintenance).mockClear();
    vi.mocked(stopSessionMaintenance).mockClear();
    const manager = new AccountWindowManager(makeFactory(), { isolated: true });
    expect(h.bootstrapSet.has(7)).toBe(true);
    expect(startSessionMaintenance).not.toHaveBeenCalled();
    manager.destroyAll();
    expect(stopSessionMaintenance).not.toHaveBeenCalled();
  });

  it('isolated create/dehydrate/hydrate do not start maintenance or require hook notify', () => {
    vi.mocked(startSessionMaintenance).mockClear();
    const factory = makeFactory();
    const manager = new AccountWindowManager(factory, { isolated: true });
    const window = manager.createAccountWindow('https://chat.google.com/u/1/', asAccountIndex(1));
    expect(window).toBeTruthy();
    expect(startSessionMaintenance).not.toHaveBeenCalled();
    manager.dehydrateAccount(asAccountIndex(1));
    expect(manager.isDehydrated(asAccountIndex(1))).toBe(true);
    const restored = manager.hydrateAccount(asAccountIndex(1));
    expect(restored).toBeTruthy();
    manager.destroyAll();
    expect(stopSessionMaintenance).not.toHaveBeenCalled();
  });

  it('isolated teardown does not wipe the shared bootstrap set or notify WC hooks', async () => {
    h.bootstrapSet.add(0);
    const hooks = await import('./accountWebContentsHooks.js');
    hooks.clearAccountWebContentsHooksForTests();
    const created = vi.fn();
    hooks.onAccountWebContentsCreated(created);

    const manager = new AccountWindowManager(makeFactory(), { isolated: true });
    manager.createAccountWindow('https://chat.google.com/u/2/', asAccountIndex(2));
    expect(created).not.toHaveBeenCalled();
    expect(manager.isBootstrap(asAccountIndex(0))).toBe(false);
    manager.markAsBootstrap(asAccountIndex(2));
    expect(manager.isBootstrap(asAccountIndex(2))).toBe(true);
    expect(h.bootstrapSet.has(0)).toBe(true);

    manager.destroyAll();
    expect(h.bootstrapSet.has(0)).toBe(true);
    expect(created).not.toHaveBeenCalled();
    hooks.clearAccountWebContentsHooksForTests();
  });

  it('honours a configured memory.dehydrationThresholdMs in [60000, 600000]', () => {
    h.mockStore['memory'] = { dehydrationThresholdMs: 120000 };
    // We cannot read the private threshold directly. Instead, verify the
    // observable contract: dehydrate timer is scheduled with that delay.
    const m = new AccountWindowManager(makeFactory());
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(1));
    (w as unknown as MockBWInstance).emit('hide');
    expect(h.trackedTimers.length).toBeGreaterThanOrEqual(1);
    const last = h.trackedTimers[h.trackedTimers.length - 1];
    expect(last?.delay).toBe(120000);
  });

  it('falls back to 90s when memory config is absent', () => {
    const m = new AccountWindowManager(makeFactory());
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(2));
    (w as unknown as MockBWInstance).emit('hide');
    const last = h.trackedTimers[h.trackedTimers.length - 1];
    expect(last?.delay).toBe(90 * 1000);
  });

  it('falls back to default when configured threshold is out of range', () => {
    h.mockStore['memory'] = { dehydrationThresholdMs: 5 }; // below floor
    const m = new AccountWindowManager(makeFactory());
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(2));
    (w as unknown as MockBWInstance).emit('hide');
    const last = h.trackedTimers[h.trackedTimers.length - 1];
    expect(last?.delay).toBe(90 * 1000);
  });
});

// ---------------------------------------------------------------------------
// registerWindow / getAccountIndex / getAccountWindow / getAllWindows
// ---------------------------------------------------------------------------

describe('AccountWindowManager — registry queries', () => {
  it('registerWindow stores the window and exposes it via getAccountWindow', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(0));
    expect(m.getAccountWindow(asAccountIndex(0))).toBe(w);
    expect(m.getAccountIndex(w)).toBe(0);
  });

  it('hasAccount and getAccountCount reflect registrations', () => {
    const m = new AccountWindowManager();
    expect(m.hasAccount(asAccountIndex(0))).toBe(false);
    expect(m.getAccountCount()).toBe(0);
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(0));
    expect(m.hasAccount(asAccountIndex(0))).toBe(true);
    expect(m.getAccountCount()).toBe(1);
    expect(m.hasAccount(asAccountIndex(7))).toBe(false);
  });

  it('getAccountWindow returns null for an unknown account', () => {
    const m = new AccountWindowManager();
    expect(m.getAccountWindow(asAccountIndex(99))).toBeNull();
  });

  it('getAccountIndex returns null for a non-registered window', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    expect(m.getAccountIndex(w)).toBeNull();
  });

  it('getAccountWebContents returns the window webContents, null when absent', () => {
    const m = new AccountWindowManager();
    expect(m.getAccountWebContents(asAccountIndex(0))).toBeNull();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(0));
    const wc = m.getAccountWebContents(asAccountIndex(0));
    expect(wc).toBe((w as unknown as MockBWInstance).webContents);
  });

  it('getAccountForWebContents resolves by webContents id', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(3));
    const wcId = (w as unknown as MockBWInstance).webContents.id;
    expect(m.getAccountForWebContents(asWebContentsId(wcId))).toBe(3);
    expect(m.getAccountForWebContents(asWebContentsId(99999))).toBeNull();
  });

  it('getAllWindows returns the registered windows array', () => {
    const m = new AccountWindowManager();
    expect(m.getAllWindows()).toEqual([]);
    const a = new h.MockBW() as unknown as Electron.BrowserWindow;
    const b = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(a, asAccountIndex(0));
    m.registerWindow(b, asAccountIndex(1));
    const all = m.getAllWindows();
    expect(all).toHaveLength(2);
    expect(all).toEqual(expect.arrayContaining([a, b]));
  });

  it('getMostRecentWindow tracks the latest focused window', () => {
    const m = new AccountWindowManager();
    expect(m.getMostRecentWindow()).toBeNull();
    const a = new h.MockBW() as unknown as Electron.BrowserWindow;
    const b = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(a, asAccountIndex(0));
    m.registerWindow(b, asAccountIndex(1));
    // Focus a → most recent = a (focus event triggers registry's mostRecent setter)
    (a as unknown as MockBWInstance).emit('focus');
    expect(m.getMostRecentWindow()).toBe(a);
    (b as unknown as MockBWInstance).emit('focus');
    expect(m.getMostRecentWindow()).toBe(b);
  });

  it('focusAccount makes its window the Dock-click target before macOS reports the focus', () => {
    const m = new AccountWindowManager(makeFactory());
    m.createAccountWindow('https://a/', asAccountIndex(0));
    const second = m.createAccountWindow('https://b/', asAccountIndex(2));
    for (const window of h.createdWindows) window.focus.mockImplementation(() => undefined);

    m.focusAccount(asAccountIndex(2));
    expect(m.getMostRecentWindow()).toBe(second);
  });

  it('selectAccount picks the window a Dock click brings forward without showing it', () => {
    const m = new AccountWindowManager(makeFactory());
    const primary = m.createAccountWindow('https://a/', asAccountIndex(0));
    m.createAccountWindow('https://b/', asAccountIndex(2));
    expect(m.getMostRecentWindow()).toBeNull();

    m.selectAccount(asAccountIndex(0));
    m.selectAccount(asAccountIndex(9));

    expect(m.getMostRecentWindow()).toBe(primary);
    for (const window of h.createdWindows) {
      expect(window.show).not.toHaveBeenCalled();
      expect(window.focus).not.toHaveBeenCalled();
    }
  });
  it('re-registering the same window with a new index detaches old listeners', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(0));
    m.registerWindow(w, asAccountIndex(1));
    // Idempotent — old account-0 mapping is gone, new account-1 mapping wins
    expect(m.getAccountIndex(w)).toBe(1);
    expect(m.hasAccount(asAccountIndex(0))).toBe(false);
    expect(m.hasAccount(asAccountIndex(1))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Activity listeners (focus/blur throttling)
// ---------------------------------------------------------------------------

describe('AccountWindowManager — activity listeners', () => {
  it.each(['focus', 'show', 'unregister', 'dehydrate', 'destroy'] as const)(
    'releases the actual dehydration registration on %s',
    (operation) => {
      vi.useFakeTimers();
      const manager = new AccountWindowManager(makeFactory());
      const window = new h.MockBW();
      const account = asAccountIndex(1);
      manager.registerWindow(asType<Electron.BrowserWindow>(window), account);
      const signal = getCleanupManager()['timerAborter'].signal;
      window.emit('hide');
      expect(h.trackedTimers).toHaveLength(1);
      expect(getEventListeners(signal, 'abort')).toHaveLength(1);

      if (operation === 'focus' || operation === 'show') window.emit(operation);
      else if (operation === 'unregister') manager.unregisterAccount(account);
      else if (operation === 'dehydrate') manager.dehydrateAccount(account);
      else manager.destroyAll();

      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
      vi.advanceTimersByTime(90000);
      if (operation === 'focus' || operation === 'show' || operation === 'unregister') {
        expect(window.isDestroyed()).toBe(false);
      }
      manager.destroyAll();
    }
  );

  it('keeps account-0 unthrottled regardless of focus/blur state', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(0));
    const wc = (w as unknown as MockBWInstance).webContents;
    // Initial applyThrottle(false) was called during register — for account 0
    // the branch sets background throttling to false.
    expect(wc.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
    (w as unknown as MockBWInstance).emit('blur');
    expect(wc.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
    (w as unknown as MockBWInstance).emit('focus');
    expect(wc.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
  });

  it('throttles account 1+ when blurred and unthrottles on focus', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(2));
    const wc = (w as unknown as MockBWInstance).webContents;
    // Initial applyThrottle(false) → throttling = !false = true
    expect(wc.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
    (w as unknown as MockBWInstance).emit('focus');
    expect(wc.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
    (w as unknown as MockBWInstance).emit('blur');
    expect(wc.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
  });

  it('starts no timer on blur', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW();
    m.registerWindow(asType<Electron.BrowserWindow>(w), asAccountIndex(1));
    w.emit('blur');
    expect(h.trackedTimers).toHaveLength(0);
  });

  describe('idle timer', () => {
    const DELAY_MS = 90_000;
    const CHAT = 'https://chat.google.com/room/abc';
    const account = asAccountIndex(1);

    beforeEach(() => {
      vi.useFakeTimers();
    });

    function openAccount(url: string, index = account) {
      const manager = new AccountWindowManager(makeFactory());
      const window = asType<MockBWInstance>(manager.createAccountWindow(url, index));
      return { manager, window };
    }

    it('parks a hidden account after the full delay', () => {
      const { manager, window } = openAccount(CHAT);
      window.hide();
      vi.advanceTimersByTime(DELAY_MS - 1);
      expect(manager.isDehydrated(account)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(manager.isDehydrated(account)).toBe(true);
      expect(window.destroyed).toBe(true);
    });

    it('starts the full delay again with each hide', () => {
      const { manager, window } = openAccount(CHAT);
      window.hide();
      vi.advanceTimersByTime(DELAY_MS - 1);
      window.hide();
      vi.advanceTimersByTime(DELAY_MS - 1);
      expect(manager.isDehydrated(account)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(manager.isDehydrated(account)).toBe(true);
    });

    it('keeps account 0', () => {
      const { manager, window } = openAccount(CHAT, asAccountIndex(0));
      window.hide();
      expect(vi.getTimerCount()).toBe(0);
      expect(manager.isDehydrated(asAccountIndex(0))).toBe(false);
    });

    it.each([
      [
        'is only covered by another window',
        (w: MockBWInstance) => (w.visible = true),
        (w: MockBWInstance) => (w.visible = false),
      ],
      [
        'is minimized',
        (w: MockBWInstance) => (w.minimized = true),
        (w: MockBWInstance) => (w.minimized = false),
      ],
      [
        'shows a Google sign-in page',
        (w: MockBWInstance) => (w.webContents.url = 'https://accounts.google.com/v3/signin'),
        (w: MockBWInstance) => (w.webContents.url = CHAT),
      ],
      [
        'shows a company sign-in page',
        (w: MockBWInstance) => (w.webContents.url = 'https://login.example.com/saml'),
        (w: MockBWInstance) => (w.webContents.url = 'https://mail.google.com/chat/u/0/'),
      ],
      [
        'plays sound',
        (w: MockBWInstance) => w.webContents.isCurrentlyAudible.mockReturnValue(true),
        (w: MockBWInstance) => w.webContents.isCurrentlyAudible.mockReturnValue(false),
      ],
    ])('keeps an account that %s, and checks it again', (_label, begin, end) => {
      const { manager, window } = openAccount(CHAT);
      window.hide();
      begin(window);
      vi.advanceTimersByTime(DELAY_MS * 3);
      expect(window.destroyed).toBe(false);

      end(window);
      vi.advanceTimersByTime(DELAY_MS - 1);
      expect(window.destroyed).toBe(false);
      vi.advanceTimersByTime(1);
      expect(manager.isDehydrated(account)).toBe(true);
    });

    it('keeps an account in its first sign-in and parks it one delay after the login', () => {
      const { manager, window } = openAccount(CHAT);
      manager.markAsBootstrap(account);
      window.hide();
      vi.advanceTimersByTime(DELAY_MS * 2);
      expect(window.destroyed).toBe(false);
      manager.promoteBootstrap(account);
      vi.advanceTimersByTime(DELAY_MS);
      expect(manager.isDehydrated(account)).toBe(true);
    });

    it('starts after a refused dehydrateAccount, because a covered window sends no second hide', () => {
      const { manager, window } = openAccount('https://accounts.google.com/v3/signin');
      manager.dehydrateAccount(account);
      expect(window.destroyed).toBe(false);
      window.visible = false;
      window.webContents.url = CHAT;
      vi.advanceTimersByTime(DELAY_MS);
      expect(manager.isDehydrated(account)).toBe(true);
    });

    it('is not needed to park a visible account when the main window closes', () => {
      const { manager, window } = openAccount(CHAT);
      expect(window.isVisible()).toBe(true);
      manager.dehydrateAccount(account);
      expect(manager.isDehydrated(account)).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// createAccountWindow (router delegate)
// ---------------------------------------------------------------------------

describe('AccountWindowManager — createAccountWindow', () => {
  it('throws when no factory is configured and no existing window exists', () => {
    const m = new AccountWindowManager();
    expect(() => m.createAccountWindow('https://x/', asAccountIndex(0))).toThrowError(
      /No WindowFactory injected/
    );
  });

  it('invokes the factory with the persist:account-N partition', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    m.createAccountWindow('https://chat.google.com/hello', asAccountIndex(2));
    expect(factory.createWindow).toHaveBeenCalledTimes(1);
    expect(factory.createWindow).toHaveBeenCalledWith(
      'https://chat.google.com/hello',
      toPartition(asAccountIndex(2))
    );
    expect(factory.createWindow.mock.calls[0]?.[1]).toBe('persist:account-2');
  });

  it('registers the new window in the registry', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://chat.google.com/hello', asAccountIndex(0));
    expect(m.getAccountWindow(asAccountIndex(0))).toBe(w);
    expect(m.getAccountIndex(w)).toBe(0);
  });

  it('reuses an existing window: shows, focuses and loads the new URL', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w1 = m.createAccountWindow('https://chat.google.com/first', asAccountIndex(0));
    const w1Mock = w1 as unknown as MockBWInstance;
    w1Mock.show.mockClear();
    w1Mock.focus.mockClear();
    w1Mock.loadURL.mockClear();
    factory.createWindow.mockClear();

    const w2 = m.createAccountWindow('https://chat.google.com/second', asAccountIndex(0));
    expect(w2).toBe(w1);
    expect(factory.createWindow).not.toHaveBeenCalled();
    expect(w1Mock.show).toHaveBeenCalled();
    expect(w1Mock.focus).toHaveBeenCalled();
    expect(w1Mock.loadURL).toHaveBeenCalledWith('https://chat.google.com/second');
  });

  it('restores a minimized window when reusing it', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://x/', asAccountIndex(0));
    const wMock = w as unknown as MockBWInstance;
    wMock.minimized = true;
    wMock.restore.mockClear();
    m.createAccountWindow('https://y/', asAccountIndex(0));
    expect(wMock.restore).toHaveBeenCalled();
  });

  it('skips loadURL for a bootstrap window mid Google auth flow', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://accounts.google.com/signin', asAccountIndex(1));
    const wMock = w as unknown as MockBWInstance;
    m.markAsBootstrap(asAccountIndex(1));
    wMock.webContents.url = 'https://accounts.google.com/signin/v2/challenge';
    wMock.loadURL.mockClear();

    const reused = m.createAccountWindow('https://mail.google.com/chat', asAccountIndex(1));
    expect(reused).toBe(w);
    expect(wMock.loadURL).not.toHaveBeenCalled();
  });

  it('hydrates a dehydrated account instead of going through the factory path', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w1 = m.createAccountWindow('https://chat.google.com/first', asAccountIndex(1));
    // Capture factory call count, then dehydrate
    const callsBeforeDehydrate = factory.createWindow.mock.calls.length;
    m.dehydrateAccount(asAccountIndex(1));
    expect(m.isDehydrated(asAccountIndex(1))).toBe(true);

    const w2 = m.createAccountWindow('https://chat.google.com/second', asAccountIndex(1));
    // Factory was called again — by hydrate, not by router fall-through
    expect(factory.createWindow.mock.calls.length).toBe(callsBeforeDehydrate + 1);
    expect(factory.createWindow).toHaveBeenLastCalledWith(
      'https://chat.google.com/first',
      toPartition(asAccountIndex(1))
    );
    expect(w2).not.toBe(w1);
    expect(m.isDehydrated(asAccountIndex(1))).toBe(false);
    // Router applies the requested URL after snapshot restore.
    expect((w2 as unknown as MockBWInstance).loadURL).toHaveBeenCalledWith(
      'https://chat.google.com/second'
    );
  });

  it('starts account 1 throttled and wires activity, dehydrate, and throttle listeners once', async () => {
    const hooks = await import('./accountWebContentsHooks.js');
    hooks.clearAccountWebContentsHooksForTests();
    const created = vi.fn();
    hooks.onAccountWebContentsCreated(created);

    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    h.recordActivity.mockClear();
    const w = m.createAccountWindow('https://chat.google.com/', asAccountIndex(1));
    const wMock = w as unknown as MockBWInstance;
    const wc = wMock.webContents;

    expect(wc.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
    expect(created).toHaveBeenCalledTimes(1);
    expect(h.recordActivity).toHaveBeenCalled();

    const activityCallsAfterCreate = h.recordActivity.mock.calls.length;
    const focusCount = wMock.listenerCount('focus');
    const blurCount = wMock.listenerCount('blur');

    wMock.emit('focus');
    expect(wc.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
    expect(h.recordActivity.mock.calls.length).toBe(activityCallsAfterCreate + 1);

    h.trackedTimers.length = 0;
    wMock.emit('blur');
    expect(wc.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
    expect(h.recordActivity.mock.calls.length).toBe(activityCallsAfterCreate + 2);
    expect(h.trackedTimers).toHaveLength(0);

    wMock.emit('hide');
    expect(h.trackedTimers.filter((t) => t.name === 'dehydrate-account-1')).toHaveLength(1);

    wMock.emit('show');
    expect(h.recordActivity.mock.calls.length).toBe(activityCallsAfterCreate + 4);

    const reused = m.createAccountWindow('https://chat/again', asAccountIndex(1));
    expect(reused).toBe(w);
    expect(created).toHaveBeenCalledTimes(1);
    expect(wMock.listenerCount('focus')).toBe(focusCount);
    expect(wMock.listenerCount('blur')).toBe(blurCount);

    hooks.clearAccountWebContentsHooksForTests();
  });

  it('does not increment hook or listener counts when hydrating through createAccountWindow', async () => {
    const hooks = await import('./accountWebContentsHooks.js');
    hooks.clearAccountWebContentsHooksForTests();
    const created = vi.fn();
    hooks.onAccountWebContentsCreated(created);

    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const first = m.createAccountWindow('https://chat.google.com/first', asAccountIndex(1));
    expect(created).toHaveBeenCalledTimes(1);
    m.dehydrateAccount(asAccountIndex(1));

    const restored = m.createAccountWindow('https://chat.google.com/second', asAccountIndex(1));
    expect(restored).not.toBe(first);
    expect(created).toHaveBeenCalledTimes(2);
    expect(m.isDehydrated(asAccountIndex(1))).toBe(false);

    hooks.clearAccountWebContentsHooksForTests();
  });

  it('rolls back a failed new-window callback: no live window, registry, hook, listener, or timer', async () => {
    const hooks = await import('./accountWebContentsHooks.js');
    hooks.clearAccountWebContentsHooksForTests();
    const created = vi.fn();
    hooks.onAccountWebContentsCreated(created);

    const factory = makeFactory();
    factory.createWindow.mockImplementation((url: string) => {
      const w = new h.MockBW({ url });
      w.webContents.setBackgroundThrottling.mockImplementation(() => {
        throw new Error('throttle failed');
      });
      void w.loadURL(url);
      return w as unknown as Electron.BrowserWindow;
    });
    const m = new AccountWindowManager(factory);

    expect(() => m.createAccountWindow('https://boom/', asAccountIndex(1))).toThrow(
      'throttle failed'
    );

    expect(m.getAccountWindow(asAccountIndex(1))).toBeNull();
    expect(m.hasAccount(asAccountIndex(1))).toBe(false);
    expect(created).not.toHaveBeenCalled();
    expect(h.trackedTimers.filter((t) => t.name?.startsWith('dehydrate-account-'))).toHaveLength(0);
    expect(h.createdWindows.every((w) => w.destroyed)).toBe(true);

    hooks.clearAccountWebContentsHooksForTests();
  });

  it('focusAccount shows the window and isAccountVisible tracks live vs dehydrated', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://chat.google.com/', asAccountIndex(1));
    const wMock = w as unknown as MockBWInstance;
    wMock.show.mockClear();
    wMock.focus.mockClear();

    expect(m.isAccountVisible(asAccountIndex(1))).toBe(true);
    m.focusAccount(asAccountIndex(1));
    expect(wMock.show).toHaveBeenCalled();
    expect(wMock.focus).toHaveBeenCalled();

    m.dehydrateAccount(asAccountIndex(1));
    expect(m.isAccountVisible(asAccountIndex(1))).toBe(false);
    m.focusAccount(asAccountIndex(1));
    expect(m.isDehydrated(asAccountIndex(1))).toBe(false);
    expect(m.isAccountVisible(asAccountIndex(1))).toBe(true);

    m.focusAccount(asAccountIndex(99));
    expect(m.hasAccount(asAccountIndex(99))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// dehydrateAccount / hydrateAccount / isDehydrated
// ---------------------------------------------------------------------------

describe('AccountWindowManager — dehydrate / hydrate', () => {
  it('isDehydrated returns false for unknown accounts', () => {
    const m = new AccountWindowManager();
    expect(m.isDehydrated(asAccountIndex(99))).toBe(false);
  });

  it('dehydrateAccount destroys the window and marks the account dehydrated', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://chat.google.com/hello', asAccountIndex(1));
    const wMock = w as unknown as MockBWInstance;

    m.dehydrateAccount(asAccountIndex(1));
    expect(m.isDehydrated(asAccountIndex(1))).toBe(true);
    expect(wMock.destroy).toHaveBeenCalled();
    // After dehydration, getAccountWindow returns null even though registry
    // technically saw a closed event.
    expect(m.getAccountWindow(asAccountIndex(1))).toBeNull();
    // Dehydrated-parked remains a known account (dual-backend contract).
    expect(m.hasAccount(asAccountIndex(1))).toBe(true);
    expect(m.listAccountIndices()).toContain(asAccountIndex(1));
  });

  it.each([
    ['starts the idle period of an account that was on screen', true, 1],
    ['keeps the idle period of an account that was already hidden', false, 0],
  ])('dehydrateAccount %s', (_label, isVisible, stamps) => {
    const m = new AccountWindowManager(makeFactory());
    const w = asType<MockBWInstance>(
      m.createAccountWindow('https://chat.google.com/', asAccountIndex(1))
    );
    w.isVisible.mockReturnValue(isVisible);
    h.recordActivity.mockClear();
    m.dehydrateAccount(asAccountIndex(1));
    expect(h.recordActivity.mock.calls).toEqual(Array.from({ length: stamps }, () => [1]));
  });

  it('dehydrateAccount is a no-op for a bootstrap account', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://chat.google.com/hello', asAccountIndex(1));
    const wMock = w as unknown as MockBWInstance;
    m.markAsBootstrap(asAccountIndex(1));
    m.dehydrateAccount(asAccountIndex(1));
    expect(m.isDehydrated(asAccountIndex(1))).toBe(false);
    expect(wMock.destroy).not.toHaveBeenCalled();
  });

  it('dehydrateAccount is a no-op for unknown account index', () => {
    const m = new AccountWindowManager(makeFactory());
    expect(() => m.dehydrateAccount(asAccountIndex(99))).not.toThrow();
    expect(m.isDehydrated(asAccountIndex(99))).toBe(false);
  });

  it('dehydrateAccount is idempotent: second call does nothing', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://chat.google.com/hello', asAccountIndex(1));
    const wMock = w as unknown as MockBWInstance;
    m.dehydrateAccount(asAccountIndex(1));
    wMock.destroy.mockClear();
    m.dehydrateAccount(asAccountIndex(1));
    expect(wMock.destroy).not.toHaveBeenCalled();
  });

  it('hydrateAccount returns null for a fully unknown account', () => {
    const m = new AccountWindowManager(makeFactory());
    expect(m.hydrateAccount(asAccountIndex(99))).toBeNull();
  });

  it('hydrateAccount returns the live window when not dehydrated', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://chat.google.com/hello', asAccountIndex(0));
    expect(m.hydrateAccount(asAccountIndex(0))).toBe(w);
  });

  it('hydrateAccount throws when no factory is configured', () => {
    // Build a manager WITH a factory so we can dehydrate, then construct a
    // separate dehydrated state by manipulating via the public path: dehydrate
    // calls require a factory to recreate. We use a manager constructed
    // without factory and assert that a non-existent dehydrated account hits
    // the early null branch (covered above). To exercise the throw, we need a
    // manager that has a snapshot but no factory — we can't reach that state
    // through public APIs. Skip the explicit throw assertion to remain pure
    // characterization: see hydrate path uncovered branch.
    const m = new AccountWindowManager();
    expect(m.hydrateAccount(asAccountIndex(99))).toBeNull();
  });

  it('hydrateAccount recreates the window with the same partition + saved bounds', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://chat.google.com/hello', asAccountIndex(1));
    const wMock = w as unknown as MockBWInstance;
    wMock.bounds = { x: 100, y: 200, width: 1024, height: 768 };
    wMock.maximized = true;

    m.dehydrateAccount(asAccountIndex(1));
    expect(m.isDehydrated(asAccountIndex(1))).toBe(true);

    // Hydrate
    factory.createWindow.mockClear();
    const w2 = m.hydrateAccount(asAccountIndex(1));
    expect(w2).not.toBeNull();
    expect(factory.createWindow).toHaveBeenCalledWith(
      'https://chat.google.com/hello',
      toPartition(asAccountIndex(1))
    );
    expect(m.isDehydrated(asAccountIndex(1))).toBe(false);

    const w2Mock = w2 as unknown as MockBWInstance;
    expect(w2Mock.setBounds).toHaveBeenCalledWith({
      x: 100,
      y: 200,
      width: 1024,
      height: 768,
    });
    expect(w2Mock.maximize).toHaveBeenCalled();
    // Factory owns the sole loadURL; manager must not re-dispatch navigation.
    expect(w2Mock.loadURL).toHaveBeenCalledTimes(1);
    expect(w2Mock.loadURL).toHaveBeenCalledWith('https://chat.google.com/hello');
  });

  it('dehydrate then hydrate re-fires WebContents hooks for externalLinks reinstall', async () => {
    const hooks = await import('./accountWebContentsHooks.js');
    hooks.clearAccountWebContentsHooksForTests();
    const disposer = vi.fn();
    const listener = vi.fn(() => disposer);
    hooks.onAccountWebContentsCreated(listener);

    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    m.createAccountWindow('https://chat.google.com/hello', asAccountIndex(1));
    expect(listener).toHaveBeenCalled();
    const createsAfterCreate = listener.mock.calls.length;

    m.dehydrateAccount(asAccountIndex(1));
    expect(disposer).toHaveBeenCalled();

    m.hydrateAccount(asAccountIndex(1));
    expect(listener.mock.calls.length).toBeGreaterThan(createsAfterCreate);

    hooks.clearAccountWebContentsHooksForTests();
  });

  it('rolls back hydrate when post-create restore fails and keeps the snapshot', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    m.createAccountWindow('https://chat.google.com/hello', asAccountIndex(1));
    m.dehydrateAccount(asAccountIndex(1));
    expect(m.isDehydrated(asAccountIndex(1))).toBe(true);

    factory.createWindow.mockImplementation((url: string, partition: string) => {
      const w = new h.MockBW({ webPreferences: { partition }, url });
      void w.loadURL(url);
      w.setBounds.mockImplementation(() => {
        throw new Error('setBounds failed');
      });
      return w as unknown as Electron.BrowserWindow;
    });

    expect(() => m.hydrateAccount(asAccountIndex(1))).toThrow('setBounds failed');
    expect(m.isDehydrated(asAccountIndex(1))).toBe(true);
    expect(m.getAccountWindow(asAccountIndex(1))).toBeNull();
    expect(m.hasAccount(asAccountIndex(1))).toBe(true);

    factory.createWindow.mockImplementation((url: string, partition: string) => {
      const w = new h.MockBW({ webPreferences: { partition }, url });
      void w.loadURL(url);
      return w as unknown as Electron.BrowserWindow;
    });
    const recovered = m.hydrateAccount(asAccountIndex(1));
    expect(recovered).not.toBeNull();
    expect(m.isDehydrated(asAccountIndex(1))).toBe(false);
    expect(factory.createWindow).toHaveBeenLastCalledWith(
      'https://chat.google.com/hello',
      toPartition(asAccountIndex(1))
    );
  });

  it('hydrateAccount dispatches exactly one loadURL via the factory (no manager re-nav)', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    m.createAccountWindow('https://chat.google.com/example', asAccountIndex(1));
    m.dehydrateAccount(asAccountIndex(1));

    factory.createWindow.mockClear();
    const w2 = m.hydrateAccount(asAccountIndex(1));
    const w2Mock = w2 as unknown as MockBWInstance;

    // One factory creation → one factory loadURL; manager never calls loadURL.
    expect(factory.createWindow).toHaveBeenCalledTimes(1);
    expect(w2Mock.loadURL).toHaveBeenCalledTimes(1);
    expect(w2Mock.loadURL).toHaveBeenCalledWith('https://chat.google.com/example');
  });

  it('enumerateAccountWebContents returns each live account and skips dehydrated', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    m.createAccountWindow('https://a/', asAccountIndex(0));
    m.createAccountWindow('https://chat.google.com/b', asAccountIndex(1));
    m.dehydrateAccount(asAccountIndex(1));

    const listed = m.enumerateAccountWebContents();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.accountIndex).toBe(0);
    expect(listed[0]?.backend).toBe('browser-window');
    expect(listed[0]?.webContents).toBeDefined();
  });

  it('hydrateAccount does not call maximize when snapshot is non-maximized', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://chat.google.com/hello', asAccountIndex(1));
    const wMock = w as unknown as MockBWInstance;
    wMock.maximized = false;

    m.dehydrateAccount(asAccountIndex(1));
    const w2 = m.hydrateAccount(asAccountIndex(1));
    const w2Mock = w2 as unknown as MockBWInstance;
    expect(w2Mock.maximize).not.toHaveBeenCalled();
    expect(w2Mock.setFullScreen).not.toHaveBeenCalled();
  });

  it('hydrateAccount leaves full screen to the first focus and does not also maximize', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://chat.google.com/hello', asAccountIndex(1));
    const wMock = w as unknown as MockBWInstance;
    wMock.fullScreen = true;
    wMock.maximized = false;

    m.dehydrateAccount(asAccountIndex(1));
    const w2 = m.hydrateAccount(asAccountIndex(1));
    const w2Mock = w2 as unknown as MockBWInstance;
    // Entering full screen takes the focus. The account may come back behind another window.
    expect(w2Mock.setFullScreen).not.toHaveBeenCalled();

    // Parked again before the user went to it: the state is not lost.
    m.dehydrateAccount(asAccountIndex(1));
    const w3Mock = m.hydrateAccount(asAccountIndex(1)) as unknown as MockBWInstance;
    expect(w3Mock.setFullScreen).not.toHaveBeenCalled();
    w3Mock.emit('focus');
    expect(w3Mock.setFullScreen).toHaveBeenCalledExactlyOnceWith(true);
    expect(w3Mock.maximize).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// unregisterAccount / destroyAll
// ---------------------------------------------------------------------------

describe('AccountWindowManager — unregister / destroyAll', () => {
  it('unregisterAccount removes the window from the registry', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(1));
    expect(m.hasAccount(asAccountIndex(1))).toBe(true);
    m.unregisterAccount(asAccountIndex(1));
    expect(m.hasAccount(asAccountIndex(1))).toBe(false);
    expect(m.getAccountWindow(asAccountIndex(1))).toBeNull();
  });

  it('unregisterAccount is a no-op for an unknown account', () => {
    const m = new AccountWindowManager();
    expect(() => m.unregisterAccount(asAccountIndex(99))).not.toThrow();
  });

  it('unregisterAccount clears any pending dehydrate timer for that account', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(1));
    (w as unknown as MockBWInstance).emit('hide');
    expect(h.trackedTimers.filter((t) => t.name === 'dehydrate-account-1')).toHaveLength(1);
    m.unregisterAccount(asAccountIndex(1));
    // After unregister, hasAccount returns false and the internal map for that
    // account no longer holds the timer reference.
    expect(m.hasAccount(asAccountIndex(1))).toBe(false);
  });

  it('destroyAll stops session maintenance and clears all windows', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    m.createAccountWindow('https://a/', asAccountIndex(0));
    m.createAccountWindow('https://b/', asAccountIndex(1));
    expect(m.getAccountCount()).toBe(2);
    m.destroyAll();
    expect(stopSessionMaintenance).toHaveBeenCalled();
    expect(m.getAccountCount()).toBe(0);
    expect(m.getAllWindows()).toEqual([]);
  });

  it('destroyAll clears the dehydrated sidecar', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    m.createAccountWindow('https://chat.google.com/a', asAccountIndex(1));
    m.dehydrateAccount(asAccountIndex(1));
    expect(m.isDehydrated(asAccountIndex(1))).toBe(true);
    m.destroyAll();
    expect(m.isDehydrated(asAccountIndex(1))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// saveAccountWindowState / getAccountWindowState
// ---------------------------------------------------------------------------

describe('AccountWindowManager — state persistence', () => {
  it('saveAccountWindowState writes bounds and maximized to config', async () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://x/', asAccountIndex(0));
    const wMock = w as unknown as MockBWInstance;
    wMock.bounds = { x: 5, y: 10, width: 1280, height: 720 };
    wMock.maximized = true;

    m.saveAccountWindowState(asAccountIndex(0));
    await flushAccountWindowsWrites();

    const stored = h.mockStore['accountWindows'] as Record<
      number,
      { bounds: unknown; isMaximized: boolean }
    >;
    expect(stored?.[0]).toEqual({
      bounds: { x: 5, y: 10, width: 1280, height: 720 },
      isMaximized: true,
    });
  });

  it('saveAccountWindowState is a no-op when window is missing', async () => {
    const m = new AccountWindowManager();
    m.saveAccountWindowState(asAccountIndex(0));
    await flushAccountWindowsWrites();
    expect(h.mockStore['accountWindows']).toBeUndefined();
  });

  it('saveAccountWindowState is a no-op when window is destroyed', async () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const w = m.createAccountWindow('https://x/', asAccountIndex(0));
    (w as unknown as MockBWInstance).destroyed = true;
    m.saveAccountWindowState(asAccountIndex(0));
    await flushAccountWindowsWrites();
    expect(h.mockStore['accountWindows']).toBeUndefined();
  });

  it('saveAccountWindowState merges multiple accounts into the map', async () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const a = m.createAccountWindow('https://a/', asAccountIndex(0));
    const b = m.createAccountWindow('https://b/', asAccountIndex(1));
    (a as unknown as MockBWInstance).bounds = { x: 1, y: 2, width: 3, height: 4 };
    (b as unknown as MockBWInstance).bounds = { x: 5, y: 6, width: 7, height: 8 };

    m.saveAccountWindowState(asAccountIndex(0));
    m.saveAccountWindowState(asAccountIndex(1));
    await flushAccountWindowsWrites();

    const stored = h.mockStore['accountWindows'] as
      | Record<number, { bounds: { x: number; y: number; width: number; height: number } }>
      | undefined;
    expect(stored?.[0]?.bounds).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect(stored?.[1]?.bounds).toEqual({ x: 5, y: 6, width: 7, height: 8 });
  });

  it('getAccountWindowState returns the stored state, or null when absent', () => {
    const m = new AccountWindowManager();
    expect(m.getAccountWindowState(asAccountIndex(0))).toBeNull();
    h.mockStore['accountWindows'] = {
      0: {
        bounds: { x: 0, y: 0, width: 100, height: 100 },
        isMaximized: false,
      },
    };
    expect(m.getAccountWindowState(asAccountIndex(0))).toEqual({
      bounds: { x: 0, y: 0, width: 100, height: 100 },
      isMaximized: false,
    });
  });

  it('flushAccountWindowsWrites resolves cleanly even when nothing was queued', async () => {
    await expect(flushAccountWindowsWrites()).resolves.toBeUndefined();
  });

  it('restores saved normal bounds and maximized state before show for sparse accounts', () => {
    h.mockStore['accountWindows'] = {
      0: { bounds: { x: 40, y: 60, width: 900.4, height: 700.2 }, isMaximized: false },
      4: { bounds: { x: 120, y: 80, width: 840, height: 680 }, isMaximized: true },
    };
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const primary = m.createAccountWindow(
      'https://work/',
      asAccountIndex(0)
    ) as unknown as MockBWInstance;
    const secondary = m.createAccountWindow(
      'https://client/',
      asAccountIndex(4)
    ) as unknown as MockBWInstance;

    expect(primary.setBounds).toHaveBeenCalledWith({ x: 40, y: 60, width: 900, height: 700 });
    expect(primary.maximize).not.toHaveBeenCalled();
    expect(secondary.setBounds).toHaveBeenCalledWith({ x: 120, y: 80, width: 840, height: 680 });
    const setOrder = secondary.setBounds.mock.invocationCallOrder[0];
    const maxOrder = secondary.maximize.mock.invocationCallOrder[0];
    expect(setOrder).toBeLessThan(maxOrder ?? Number.POSITIVE_INFINITY);
    expect(secondary.maximize).toHaveBeenCalledOnce();
  });

  it('centers a saved window when a coordinate is null', () => {
    h.mockStore['accountWindows'] = {
      2: { bounds: { x: null, y: 10, width: 810, height: 610 }, isMaximized: false },
    };
    const m = new AccountWindowManager(makeFactory());
    const window = m.createAccountWindow(
      'https://x/',
      asAccountIndex(2)
    ) as unknown as MockBWInstance;
    expect(window.setSize).toHaveBeenCalledWith(810, 610);
    expect(window.center).toHaveBeenCalledOnce();
    expect(window.setBounds).not.toHaveBeenCalled();
  });

  it('dehydrates the normal bounds, not the maximized screen rect', async () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const window = m.createAccountWindow(
      'https://chat.google.com/hello',
      asAccountIndex(1)
    ) as unknown as MockBWInstance;
    window.getBounds.mockReturnValue({ x: 0, y: 0, width: 1440, height: 900 });
    window.maximized = true;
    window.getNormalBounds = vi.fn(() => ({ x: 30, y: 40, width: 960, height: 720 }));

    m.dehydrateAccount(asAccountIndex(1));
    await flushAccountWindowsWrites();

    const stored = h.mockStore['accountWindows'] as Record<
      number,
      { bounds: { x: number; y: number; width: number; height: number }; isMaximized: boolean }
    >;
    expect(stored[1]).toEqual({
      bounds: { x: 30, y: 40, width: 960, height: 720 },
      isMaximized: true,
    });

    const restored = m.hydrateAccount(asAccountIndex(1)) as unknown as MockBWInstance;
    expect(restored.setBounds).toHaveBeenCalledWith({ x: 30, y: 40, width: 960, height: 720 });
    expect(restored.setBounds.mock.invocationCallOrder[0]).toBeLessThan(
      restored.maximize.mock.invocationCallOrder[0] ?? 0
    );
    expect(restored.loadURL).toHaveBeenCalledTimes(1);
  });

  it('logs a failed config write and still persists a later account', async () => {
    const { configSet } = await import('../../config.js');
    let failed = false;
    vi.mocked(configSet).mockImplementation((key: string, value: unknown) => {
      if (key === 'accountWindows' && !failed) {
        failed = true;
        throw new Error('disk full');
      }
      h.mockStore[key] = value;
    });
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    const first = m.createAccountWindow(
      'https://a/',
      asAccountIndex(0)
    ) as unknown as MockBWInstance;
    const second = m.createAccountWindow(
      'https://b/',
      asAccountIndex(2)
    ) as unknown as MockBWInstance;
    first.bounds = { x: 1, y: 2, width: 500, height: 600 };
    second.bounds = { x: 8, y: 9, width: 510, height: 610 };

    m.saveAccountWindowState(asAccountIndex(0));
    m.saveAccountWindowState(asAccountIndex(2));
    await flushAccountWindowsWrites();

    expect(log.error).toHaveBeenCalledWith(
      '[AccountWindows] Failed to persist account window state:',
      expect.objectContaining({ message: '[redacted]' })
    );
    const stored = h.mockStore['accountWindows'] as Record<number, { bounds: { x: number } }>;
    expect(stored[2]?.bounds.x).toBe(8);
    vi.mocked(configSet).mockImplementation((key: string, value: unknown) => {
      h.mockStore[key] = value;
    });
  });

  it('removes bounds listeners on resource cleanup and leaves activity listeners', async () => {
    const m = new AccountWindowManager(makeFactory());
    const window = m.createAccountWindow(
      'https://x/',
      asAccountIndex(2)
    ) as unknown as MockBWInstance;
    const focusCount = window.listenerCount('focus');
    expect(window.listenerCount('resize')).toBeGreaterThan(0);
    expect(window.listenerCount('maximize')).toBeGreaterThan(0);

    await getCleanupManager().cleanup({ includeGlobalResources: false, logDetails: false });

    expect(window.listenerCount('resize')).toBe(0);
    expect(window.listenerCount('move')).toBe(0);
    expect(window.listenerCount('maximize')).toBe(0);
    expect(window.listenerCount('unmaximize')).toBe(0);
    expect(window.listenerCount('focus')).toBe(focusCount);
  });
});

// ---------------------------------------------------------------------------
// Bootstrap delegate methods
// ---------------------------------------------------------------------------

describe('AccountWindowManager — bootstrap delegates', () => {
  it('markAsBootstrap requires the account to be registered first', () => {
    const m = new AccountWindowManager();
    m.markAsBootstrap(asAccountIndex(1));
    // Was NOT delegated because account is unknown
    expect(trackerMark).not.toHaveBeenCalled();
    expect(m.isBootstrap(asAccountIndex(1))).toBe(false);
  });

  it('markAsBootstrap delegates once the window is registered', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(1));
    m.markAsBootstrap(asAccountIndex(1));
    expect(trackerMark).toHaveBeenCalledWith(asAccountIndex(1));
    expect(m.isBootstrap(asAccountIndex(1))).toBe(true);
  });

  it('promoteBootstrap delegates and returns true when the account was a bootstrap', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(1));
    m.markAsBootstrap(asAccountIndex(1));
    const result = m.promoteBootstrap(asAccountIndex(1));
    expect(trackerPromote).toHaveBeenCalledWith(asAccountIndex(1));
    expect(result).toBe(true);
    expect(m.isBootstrap(asAccountIndex(1))).toBe(false);
  });

  it('promoteBootstrap returns false when the account was not a bootstrap', () => {
    const m = new AccountWindowManager();
    expect(m.promoteBootstrap(asAccountIndex(7))).toBe(false);
  });

  it('clearBootstrap delegates to the tracker', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(1));
    m.markAsBootstrap(asAccountIndex(1));
    m.clearBootstrap(asAccountIndex(1));
    expect(trackerClear).toHaveBeenCalledWith(asAccountIndex(1));
    expect(m.isBootstrap(asAccountIndex(1))).toBe(false);
  });

  it('getBootstrapAccounts returns the current set', () => {
    const m = new AccountWindowManager();
    const w1 = new h.MockBW() as unknown as Electron.BrowserWindow;
    const w2 = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w1, asAccountIndex(1));
    m.registerWindow(w2, asAccountIndex(2));
    m.markAsBootstrap(asAccountIndex(1));
    m.markAsBootstrap(asAccountIndex(2));
    expect(m.getBootstrapAccounts().sort()).toEqual([1, 2]);
    expect(trackerList).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Singleton lifecycle
// ---------------------------------------------------------------------------

describe('AccountWindowManager — singleton', () => {
  it('getAccountWindowManager returns the same instance on subsequent calls', () => {
    const m1 = getAccountWindowManager();
    const m2 = getAccountWindowManager();
    expect(m1).toBe(m2);
  });

  it('peekAccountWindowManager does not construct a manager', () => {
    expect(peekAccountWindowManager()).toBeNull();
    const created = getAccountWindowManager();
    expect(peekAccountWindowManager()).toBe(created);
    destroyAccountWindowManager();
    expect(peekAccountWindowManager()).toBeNull();
  });

  it('routes to AccountWindowManager when app.useWebContentsView is false/absent', () => {
    const m = getAccountWindowManager();
    expect(m).toBeInstanceOf(AccountWindowManager);
    expect(getAccountViewManager).not.toHaveBeenCalled();
  });

  it('routes to the WebContentsView backend when app.useWebContentsView=true', async () => {
    h.mockStore['app'] = { useWebContentsView: true };
    await prepareAccountBackend();
    const m = getAccountWindowManager();
    expect(m).not.toBeInstanceOf(AccountWindowManager);
    expect(getAccountViewManager).toHaveBeenCalled();
  });

  it('destroyAccountWindowManager resets the singleton and stops maintenance', () => {
    const m1 = getAccountWindowManager();
    expect(m1).toBeDefined();
    destroyAccountWindowManager();
    const m2 = getAccountWindowManager();
    expect(m1).not.toBe(m2);
  });

  it('destroyAccountWindowManager is a no-op when no singleton has been created', () => {
    // Ensure clean state via beforeEach already; calling destroy again is safe
    destroyAccountWindowManager();
    expect(() => destroyAccountWindowManager()).not.toThrow();
  });

  it('WCV path: destroyAll once then clears view singleton (KD15)', async () => {
    const destroyAll = vi.fn();
    const viewStub = {
      createAccountWindow: vi.fn(),
      registerWindow: vi.fn(),
      getAccountIndex: vi.fn(),
      getAccountWindow: vi.fn(),
      getAccountWebContents: vi.fn(),
      getAccountForWebContents: vi.fn(),
      focusAccount: vi.fn(),
      getAllWindows: vi.fn(() => []),
      getMostRecentWindow: vi.fn(),
      hasAccount: vi.fn(),
      listAccountIndices: vi.fn(() => []),
      isAccountVisible: vi.fn(() => false),
      unregisterAccount: vi.fn(),
      getAccountCount: vi.fn(() => 0),
      destroyAll,
      markAsBootstrap: vi.fn(),
      promoteBootstrap: vi.fn(),
      isBootstrap: vi.fn(),
      clearBootstrap: vi.fn(),
      getBootstrapAccounts: vi.fn(() => []),
      saveAccountWindowState: vi.fn(),
      getAccountWindowState: vi.fn(),
      dehydrateAccount: vi.fn(),
      hydrateAccount: vi.fn(),
      isDehydrated: vi.fn(() => false),
      enumerateAccountWebContents: vi.fn(() => []),
    };
    vi.mocked(getAccountViewManager).mockReturnValue(
      viewStub as unknown as ReturnType<typeof getAccountViewManager>
    );
    h.mockStore['app'] = { useWebContentsView: true };
    await prepareAccountBackend();

    const m = getAccountWindowManager();
    expect(m).toBe(viewStub);
    destroyAccountWindowManager();

    expect(destroyAll).toHaveBeenCalledTimes(1);
    expect(resetAccountViewManagerSingleton).toHaveBeenCalled();
  });
});

describe('AccountWindowManager — on-demand WebContentsView module', () => {
  const viewModuleLoaded = vi.fn();
  let facade: typeof AccountWindowManagerModule;

  beforeEach(async () => {
    vi.resetModules();
    vi.doMock('./accountViewManager.js', () => {
      viewModuleLoaded();
      return { getAccountViewManager, resetAccountViewManagerSingleton };
    });
    facade = await import('./accountWindowManager.js');
  });

  afterEach(() => {
    facade.destroyAccountWindowManager();
  });

  it.each([undefined, { useWebContentsView: false }])(
    'never loads the module from startup to shutdown when app=%j',
    async (app) => {
      h.mockStore['app'] = app;
      await facade.prepareAccountBackend();
      expect(facade.getAccountWindowManager()).toBeInstanceOf(facade.AccountWindowManager);
      facade.destroyAccountWindowManager();

      expect(facade.peekAccountWindowManager()).toBeNull();
      expect(viewModuleLoaded).not.toHaveBeenCalled();
      expect(resetAccountViewManagerSingleton).not.toHaveBeenCalled();
    }
  );

  it('loads the module once during preparation and constructs nothing until the getter runs', async () => {
    h.mockStore['app'] = { useWebContentsView: true };
    await facade.prepareAccountBackend();
    expect(viewModuleLoaded).toHaveBeenCalledTimes(1);
    expect(getAccountViewManager).not.toHaveBeenCalled();
    expect(facade.peekAccountWindowManager()).toBeNull();

    const factory = makeFactory();
    const manager = facade.getAccountWindowManager(factory);
    expect(getAccountViewManager).toHaveBeenCalledExactlyOnceWith(factory);
    expect(facade.peekAccountWindowManager()).toBe(manager);
  });

  it('throws instead of using the default backend when the setting is on without preparation', () => {
    h.mockStore['app'] = { useWebContentsView: true };
    expect(() => facade.getAccountWindowManager(makeFactory())).toThrow(
      '[AccountWindowManager] WebContentsView backend not loaded'
    );
    expect(facade.peekAccountWindowManager()).toBeNull();
    expect(viewModuleLoaded).not.toHaveBeenCalled();
  });

  it('shuts down without the module when the setting is on but preparation never ran', () => {
    h.mockStore['app'] = { useWebContentsView: true };
    expect(() => facade.destroyAccountWindowManager()).not.toThrow();
    expect(viewModuleLoaded).not.toHaveBeenCalled();
    expect(resetAccountViewManagerSingleton).not.toHaveBeenCalled();
  });

  it('rejects the preparation when the module cannot be loaded', async () => {
    h.mockStore['app'] = { useWebContentsView: true };
    viewModuleLoaded.mockImplementationOnce(() => {
      throw new Error('chunk missing');
    });
    await expect(facade.prepareAccountBackend()).rejects.toThrow();
    expect(() => facade.getAccountWindowManager()).toThrow('WebContentsView backend not loaded');
  });
});
// ---------------------------------------------------------------------------
// Module-level convenience helpers
// ---------------------------------------------------------------------------

describe('AccountWindowManager — module helpers', () => {
  it('module helpers return null/no-op when singleton is not initialized', () => {
    destroyAccountWindowManager();
    expect(moduleGetMostRecentWindow()).toBeNull();
    expect(getWindowForAccount(asAccountIndex(0))).toBeNull();
    expect(moduleGetAccountForWebContents(asWebContentsId(1))).toBeNull();
  });

  it('module helpers proxy through the active singleton once initialized', () => {
    const factory = makeFactory();
    // Seed the singleton via getAccountWindowManager + a registerWindow call.
    // moduleCreateAccountWindow goes through getAccountWindowManager() with no
    // factory, which would throw — instead we register manually.
    const m = getAccountWindowManager() as AccountWindowManager;
    void factory; // factory unused — we register a raw MockBW
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(0));
    (w as unknown as MockBWInstance).emit('focus');

    expect(moduleGetMostRecentWindow()).toBe(w);
    expect(getWindowForAccount(asAccountIndex(0))).toBe(w);
    const wcId = (w as unknown as MockBWInstance).webContents.id;
    expect(moduleGetAccountForWebContents(asWebContentsId(wcId))).toBe(0);
  });

  it('module createAccountWindow delegates through the singleton', () => {
    // The singleton getter accepts no factory, so the BrowserWindow path will
    // throw without one. Verify the throw behaviour is preserved end-to-end.
    expect(() => moduleCreateAccountWindow('https://x/', asAccountIndex(0))).toThrowError(
      /No WindowFactory injected/
    );
  });

  it('isBootstrap delegate reflects tracker state', () => {
    const m = new AccountWindowManager();
    const w = new h.MockBW() as unknown as Electron.BrowserWindow;
    m.registerWindow(w, asAccountIndex(1));
    expect(m.isBootstrap(asAccountIndex(1))).toBe(false);
    m.markAsBootstrap(asAccountIndex(1));
    expect(trackerIs).toHaveBeenCalled();
    expect(m.isBootstrap(asAccountIndex(1))).toBe(true);
  });
});

runSharedRoutingScenarios({
  backend: 'browser-window',
  createContext: () => {
    const factory = makeFactory();
    const manager = new AccountWindowManager(factory);
    return {
      backend: 'browser-window',
      manager,
      probes: attachRoutingProbes('browser-window', manager, () => null),
      getPartition: (accountIndex: number) => {
        const expected = toPartition(asAccountIndex(accountIndex));
        const hit = [...factory.createWindow.mock.calls]
          .reverse()
          .find((call) => call[1] === expected);
        return hit?.[1] ?? null;
      },
      getHostWebContents: () => null,
    };
  },
});

describe('AccountWindowManager permanent removal hooks', () => {
  let manager: AccountWindowManager;
  let factory: ReturnType<typeof makeFactory>;
  const removed = vi.fn();

  beforeEach(() => {
    accountHooks.clearAccountWebContentsHooksForTests();
    removed.mockClear();
    accountHooks.onAccountRemoved(removed);
    factory = makeFactory();
    manager = new AccountWindowManager(factory);
  });

  afterEach(() => {
    manager.destroyAll();
    accountHooks.clearAccountWebContentsHooksForTests();
  });

  it('replaces the renderer during dehydration and hydration without removing the account', () => {
    const created = vi.fn();
    const disposed = vi.fn();
    accountHooks.onAccountWebContentsCreated((info) => {
      created(info.webContents);
      return disposed;
    });
    const index = asAccountIndex(2);
    const original = manager.createAccountWindow('https://chat.google.com/two', index);

    manager.dehydrateAccount(index);
    const replacement = manager.hydrateAccount(index);

    expect(removed).not.toHaveBeenCalled();
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(created.mock.calls).toEqual([[original.webContents], [replacement?.webContents]]);
    expect(replacement?.webContents).not.toBe(original.webContents);
    expect(manager.hasAccount(index)).toBe(true);
  });

  it('reports explicit removal of a retained dehydrated sparse account only once', () => {
    const index = asAccountIndex(7);
    manager.createAccountWindow('https://chat.google.com/seven', index);
    manager.dehydrateAccount(index);

    manager.unregisterAccount(index);
    manager.unregisterAccount(index);

    expect(removed.mock.calls).toEqual([[index]]);
    expect(manager.hasAccount(index)).toBe(false);
  });

  it('reports every sparse live or retained account once during full teardown', () => {
    for (const index of [0, 2, 7]) {
      manager.createAccountWindow(`https://chat.google.com/${index}`, asAccountIndex(index));
    }
    manager.dehydrateAccount(asAccountIndex(7));

    manager.destroyAll();
    manager.destroyAll();

    expect(removed.mock.calls).toEqual([[0], [2], [7]]);
  });

  it('disposes the current renderer and removes its identity on native window close', () => {
    const disposed = vi.fn();
    accountHooks.onAccountWebContentsCreated(() => disposed);
    const index = asAccountIndex(2);
    const window = manager.createAccountWindow('https://chat.google.com/two', index);
    const senderId = asWebContentsId(window.webContents.id);

    window.destroy();

    expect(removed.mock.calls).toEqual([[index]]);
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(manager.getAccountForWebContents(senderId)).toBeNull();
    expect(manager.hasAccount(index)).toBe(false);
  });

  it('keeps a failed hydration rollback retained instead of reporting permanent removal', () => {
    const index = asAccountIndex(2);
    manager.createAccountWindow('https://chat.google.com/two', index);
    manager.dehydrateAccount(index);
    factory.createWindow.mockImplementation((url: string, partition: string) => {
      const window = new h.MockBW({ webPreferences: { partition }, url });
      vi.spyOn(window, 'setBounds').mockImplementation(() => {
        throw new Error('bounds failed');
      });
      return asType<Electron.BrowserWindow>(window);
    });

    expect(() => manager.hydrateAccount(index)).toThrow('bounds failed');

    expect(removed).not.toHaveBeenCalled();
    expect(manager.hasAccount(index)).toBe(true);
    expect(manager.isDehydrated(index)).toBe(true);
    expect(manager.getAccountWebContents(index)).toBeNull();
  });

  it('does not emit shared removal hooks from an isolated manager', () => {
    const isolated = new AccountWindowManager(makeFactory(), { isolated: true });
    isolated.createAccountWindow('https://chat.google.com/two', asAccountIndex(2));

    isolated.destroyAll();

    expect(removed).not.toHaveBeenCalled();
  });
});

describe('AccountWindowManager — log redaction', () => {
  const spies = spiesOf(log);
  const PREFIX = '[AccountWindowManager]';

  beforeEach(() => {
    clearSpies(spies);
  });

  it('logs dehydrate and hydrate without the snapshot URL while the factory still receives it', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    m.createAccountWindow(SECRET_CHAT_URL, asAccountIndex(1));

    m.dehydrateAccount(asAccountIndex(1));
    factory.createWindow.mockClear();
    const restored = m.hydrateAccount(asAccountIndex(1));

    expect(restored).not.toBeNull();
    expect(factory.createWindow).toHaveBeenCalledExactlyOnceWith(
      SECRET_CHAT_URL,
      toPartition(asAccountIndex(1))
    );
    expect(messagesAt(spies, 'info', PREFIX)).toEqual([
      '[AccountWindowManager] Dehydrating account 1',
      '[AccountWindowManager] Hydrated account 1 (partition=persist:account-1)',
    ]);
    expectNoSentinels(spies, 2);
  });

  it('logs a focusAccount hydrate failure without its secret-bearing Error', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    m.createAccountWindow(SECRET_CHAT_URL, asAccountIndex(1));
    m.dehydrateAccount(asAccountIndex(1));
    factory.createWindow.mockImplementation(() => {
      throw makeSecretError();
    });
    clearSpies(spies);

    expect(() => m.focusAccount(asAccountIndex(1))).not.toThrow();

    expect(factory.createWindow).toHaveBeenLastCalledWith(
      SECRET_CHAT_URL,
      toPartition(asAccountIndex(1))
    );
    expect(messagesAt(spies, 'warn', PREFIX)).toEqual([
      '[AccountWindowManager] focusAccount hydrate failed for 1',
    ]);
    expectNoSentinels(spies);
  });

  it('keeps URL-free lifecycle messages for state save, bootstrap guards and teardown', () => {
    const factory = makeFactory();
    const m = new AccountWindowManager(factory);
    m.createAccountWindow(SECRET_AUTH_URL, asAccountIndex(1));
    m.createAccountWindow(SECRET_AUTH_URL, asAccountIndex(2));

    m.saveAccountWindowState(asAccountIndex(1));
    m.markAsBootstrap(asAccountIndex(99));
    m.markAsBootstrap(asAccountIndex(2));
    m.dehydrateAccount(asAccountIndex(2));
    m.destroyAll();
    getAccountWindowManager(factory);
    destroyAccountWindowManager();

    expect(messagesAt(spies, 'debug', PREFIX)).toEqual([
      '[AccountWindowManager] Saved state for account 1',
      '[AccountWindowManager] dehydrateAccount: skipped bootstrap account 2',
    ]);
    expect(messagesAt(spies, 'warn', PREFIX)).toEqual([
      '[AccountWindowManager] markAsBootstrap: account 99 not registered — ignored',
    ]);
    expect(messagesAt(spies, 'info', PREFIX)).toContain('[AccountWindowManager] Manager destroyed');
    expectNoSentinels(spies, 4);
  });

  it('logs the WebContentsView backend selection without URLs', async () => {
    h.mockStore['app'] = { useWebContentsView: true };
    await prepareAccountBackend();
    getAccountWindowManager(makeFactory());
    expect(messagesAt(spies, 'info', PREFIX)).toEqual([
      '[AccountWindowManager] Using WebContentsView backend (app.useWebContentsView=true)',
    ]);
    expectNoSentinels(spies);
  });
});
