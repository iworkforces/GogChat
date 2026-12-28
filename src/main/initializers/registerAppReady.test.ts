import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { asType } from '../../shared/typeUtils.js';
import { asAccountIndex } from '../../shared/types/branded.js';
import type { registerAppReady as RegisterAppReady } from './registerAppReady.js';
import type {
  closeStartupAdmission as CloseStartupAdmission,
  isFirstWindowPending as IsFirstWindowPending,
} from '../utils/lifecycle/startupAdmission.js';
import type * as StartupReveal from '../utils/account/startupReveal.js';

type ReadyHandler = () => Promise<void> | void;
type WcListener = (...args: unknown[]) => void;

const mocks = vi.hoisted(() => {
  const order: string[] = [];
  const wcListeners = new Map<string, Set<WcListener>>();

  const account0Wc = {
    isDestroyed: vi.fn(() => false),
    on: vi.fn((event: string, listener: WcListener) => {
      wcListeners.set(event, (wcListeners.get(event) ?? new Set()).add(listener));
    }),
    removeListener: vi.fn((event: string, listener: WcListener) => {
      wcListeners.get(event)?.delete(listener);
    }),
  };

  const hostOnlyWc = {
    isDestroyed: vi.fn(() => false),
    once: vi.fn(),
    on: vi.fn(),
  };

  const preconnect = vi.fn((opts: { url: string; numSockets: number }) => {
    order.push(`preconnect:${opts.url}`);
  });

  const mainWindow = { id: 1, isDestroyed: () => false, showInactive: vi.fn() };
  const secondWindow = {
    id: 2,
    isDestroyed: () => false,
    showInactive: vi.fn(() => order.push('show-inactive:2')),
  };

  const accountWindowManager = {
    markAsBootstrap: vi.fn(),
    createAccountWindow: vi.fn<(url: string, index: number) => void>(),
    getAccountWebContents: vi.fn(() => account0Wc),
    hostWebContents: hostOnlyWc,
    getAllWindows: vi.fn((): unknown[] => [mainWindow, secondWindow]),
    selectAccount: vi.fn((index: number) => order.push(`select-account:${index}`)),
    focusAccount: vi.fn((index: number) => order.push(`focus-account:${index}`)),
  };

  return {
    order,
    wcListeners,
    account0Wc,
    hostOnlyWc,
    preconnect,
    accountWindowManager,
    mainWindow,
    secondWindow,
    getWindowDefaults: vi.fn(() => ({ startHidden: false })),
    whenReadyThen: vi.fn((handler: ReadyHandler) => {
      return Promise.resolve()
        .then(handler)
        .then(() => ({ catch: vi.fn() }));
    }),
    app: {
      whenReady: vi.fn(),
      quit: vi.fn(),
      isPackaged: true,
      commandLine: { hasSwitch: vi.fn((_name: string) => false) },
      getPath: vi.fn((_name: string) => ''),
    },
    showMessageBox: vi.fn(async (_options: { type: string; message: string; detail: string }) => ({
      response: 0,
    })),
    sessionFromPartition: vi.fn(() => ({ preconnect })),
    initializeErrorHandler: vi.fn(),
    registerGlobalCleanups: vi.fn(async () => {
      order.push('global-cleanups');
    }),
    runPhase: vi.fn(async (phase: string, _context?: unknown) => {
      order.push(`phase:${phase}`);
    }),
    initializeStore: vi.fn(async () => {
      order.push('store-init');
    }),
    listRetainedAccountIndices: vi.fn((): number[] => [0]),
    prepareAccountWindows: vi.fn(async () => {
      order.push('prepare-account-windows');
    }),
    prepareAccountBackend: vi.fn(async () => {
      order.push('prepare-account-backend');
    }),
    getAccountWindowManager: vi.fn(() => accountWindowManager),
    createAccountWindow: vi.fn(() => {
      order.push('create-account-0');
      return mainWindow;
    }),
    getWindowForAccount: vi.fn(() => mainWindow),
    setSharedFeatureContext: vi.fn(),
    armPerformanceFinalizer: vi.fn(),
    notifyDocumentLoadComplete: vi.fn(() => {
      order.push('notify-document-load-complete');
    }),
    noteDocumentLoad: vi.fn(),
    warmInitialIcons: vi.fn(() => {
      order.push('warm-initial-icons');
    }),
    warmSoonDeferredIcons: vi.fn(() => {
      order.push('warm-soon-icons');
    }),
    runDeferredPhase: vi.fn(async () => {
      order.push('deferred-phase');
    }),
    createTrackedInterval: vi.fn(),
    perfMark: vi.fn((name: string) => {
      order.push(`mark:${name}`);
    }),
    sampleAllRenderers: vi.fn(),
    showOfflinePage: vi.fn(async () => {}),
  };
});

vi.mock('electron', () => ({
  app: mocks.app,
  dialog: { showMessageBox: mocks.showMessageBox },
  session: { fromPartition: mocks.sessionFromPartition },
}));
vi.mock('electron-log', () => ({
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('../utils/lifecycle/performanceMonitor.js', () => ({
  perfMonitor: {
    mark: mocks.perfMark,
    sampleAllRenderers: mocks.sampleAllRenderers,
  },
}));
vi.mock('../utils/lifecycle/errorHandler.js', () => ({
  initializeErrorHandler: mocks.initializeErrorHandler,
}));
vi.mock('../utils/account/accountWindowManager.js', () => ({
  prepareAccountBackend: mocks.prepareAccountBackend,
  getAccountWindowManager: mocks.getAccountWindowManager,
  createAccountWindow: mocks.createAccountWindow,
  getWindowForAccount: mocks.getWindowForAccount,
}));
vi.mock('./registerGlobalCleanups.js', () => ({
  registerGlobalCleanups: mocks.registerGlobalCleanups,
}));
vi.mock('../config.js', () => ({
  initializeStore: mocks.initializeStore,
}));
vi.mock('../utils/account/accountWindowPersistenceBridge.js', () => ({
  prepareAccountWindows: mocks.prepareAccountWindows,
}));
vi.mock('../utils/platform/windowUtils.js', () => ({
  getWindowDefaults: mocks.getWindowDefaults,
}));
vi.mock('../utils/account/retainedAccounts.js', () => ({
  listRetainedAccountIndices: mocks.listRetainedAccountIndices,
}));
vi.mock('../features/inOnline.js', () => ({ showOfflinePage: mocks.showOfflinePage }));
vi.mock('../utils/account/cacheWarmer.js', () => ({
  warmInitialIcons: mocks.warmInitialIcons,
  warmSoonDeferredIcons: mocks.warmSoonDeferredIcons,
  runDeferredPhase: mocks.runDeferredPhase,
}));
vi.mock('../utils/lifecycle/resourceCleanup.js', () => ({
  createTrackedInterval: mocks.createTrackedInterval,
}));
vi.mock('../../environment.js', () => ({
  default: { appUrl: 'https://mail.google.com/chat/u/0', isDev: false },
}));
vi.mock('../utils/lifecycle/featureRunner.js', () => ({
  runPhase: mocks.runPhase,
}));
vi.mock('../utils/lifecycle/featureContextStore.js', () => ({
  setSharedFeatureContext: mocks.setSharedFeatureContext,
}));
vi.mock('../utils/lifecycle/performanceFinalizer.js', () => ({
  armPerformanceFinalizer: mocks.armPerformanceFinalizer,
  notifyDocumentLoadComplete: mocks.notifyDocumentLoadComplete,
  noteDocumentLoad: mocks.noteDocumentLoad,
}));

import log from 'electron-log';
import {
  SECRET_AUTH_URL,
  SENTINELS,
  collectStrings,
  expectNoSentinels,
  makeSecretError,
  messagesAt,
  spiesOf,
} from '../../../tests/mocks/logCapture';
let registerAppReady: typeof RegisterAppReady;
let closeStartupAdmission: typeof CloseStartupAdmission;
let isFirstWindowPending: typeof IsFirstWindowPending;
let startupReveal: typeof StartupReveal;

const scheduledImmediates: Array<(...args: unknown[]) => void> = [];

function flushImmediate(): void {
  const pending = scheduledImmediates.splice(0);
  for (const fn of pending) {
    fn();
  }
}

async function runReady(
  registerCleanupTask: (name: string, cleanup: () => void) => void = vi.fn()
): Promise<void> {
  let readyHandler: ReadyHandler | undefined;
  mocks.app.whenReady.mockImplementation(() => ({
    then(handler: ReadyHandler) {
      readyHandler = handler;
      return {
        catch(onRejected: (error: unknown) => void) {
          void Promise.resolve()
            .then(() => readyHandler?.())
            .catch(onRejected);
          return undefined;
        },
      };
    },
  }));

  registerAppReady({
    windowFactory: { createWindow: vi.fn() },
    setMainWindow: vi.fn(),
    getMainWindow: vi.fn(() => mocks.mainWindow as never),
    registerCleanupTask,
  });

  await vi.waitFor(() => {
    expect(readyHandler).toBeTypeOf('function');
  });
}

function emitAccount0(event: string, ...args: unknown[]): void {
  for (const listener of [...(mocks.wcListeners.get(event) ?? [])]) listener(...args);
}

function account0ListenerCount(): number {
  return [...mocks.wcListeners.values()].reduce((sum, listeners) => sum + listeners.size, 0);
}
describe('registerAppReady characterization', () => {
  const originalPreconnect = process.env['GOGCHAT_DISABLE_PRECONNECT'];

  beforeEach(async () => {
    vi.resetModules();
    ({ registerAppReady } = await import('./registerAppReady.js'));
    ({ closeStartupAdmission, isFirstWindowPending } =
      await import('../utils/lifecycle/startupAdmission.js'));
    startupReveal = await import('../utils/account/startupReveal.js');
    mocks.order.length = 0;
    mocks.wcListeners.clear();
    scheduledImmediates.length = 0;
    vi.spyOn(global, 'setImmediate').mockImplementation(((fn: (...args: unknown[]) => void) => {
      scheduledImmediates.push(fn);
      return {
        hasRef: () => false,
        ref: () => undefined,
        unref: () => undefined,
      } as NodeJS.Immediate;
    }) as typeof setImmediate);
    vi.clearAllMocks();
    mocks.runPhase.mockImplementation(async (phase: string) => {
      mocks.order.push(`phase:${phase}`);
    });
    mocks.initializeStore.mockImplementation(async () => {
      mocks.order.push('store-init');
    });
    mocks.prepareAccountWindows.mockImplementation(async () => {
      mocks.order.push('prepare-account-windows');
    });
    mocks.prepareAccountBackend.mockImplementation(async () => {
      mocks.order.push('prepare-account-backend');
    });
    mocks.runDeferredPhase.mockImplementation(async () => {
      mocks.order.push('deferred-phase');
    });
    mocks.account0Wc.isDestroyed.mockReturnValue(false);
    mocks.listRetainedAccountIndices.mockReturnValue([0]);
    mocks.accountWindowManager.getAccountWebContents.mockReturnValue(mocks.account0Wc);
    mocks.app.isPackaged = true;
    mocks.app.commandLine.hasSwitch.mockImplementation(() => false);
    mocks.getWindowDefaults.mockReturnValue({ startHidden: false });
    mocks.accountWindowManager.createAccountWindow.mockReset();
    mocks.createAccountWindow.mockImplementation(() => {
      mocks.order.push('create-account-0');
      return mocks.mainWindow;
    });
    delete process.env['GOGCHAT_DISABLE_PRECONNECT'];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalPreconnect === undefined) {
      delete process.env['GOGCHAT_DISABLE_PRECONNECT'];
    } else {
      process.env['GOGCHAT_DISABLE_PRECONNECT'] = originalPreconnect;
    }
  });

  it('runs security with global cleanup, then critical with store init, then preconnect before account-0', async () => {
    await runReady();
    await vi.waitFor(() => expect(mocks.createAccountWindow).toHaveBeenCalled());

    const security = mocks.order.indexOf('phase:security');
    const cleanups = mocks.order.indexOf('global-cleanups');
    const critical = mocks.order.indexOf('phase:critical');
    const store = mocks.order.indexOf('store-init');
    const prepare = mocks.order.indexOf('prepare-account-windows');
    const firstPreconnect = mocks.order.findIndex((item) => item.startsWith('preconnect:'));
    const account0 = mocks.order.indexOf('create-account-0');
    const ui = mocks.order.indexOf('phase:ui');

    expect(security).toBeGreaterThanOrEqual(0);
    expect(cleanups).toBeGreaterThanOrEqual(0);
    expect(Math.max(security, cleanups)).toBeLessThan(critical);
    expect(Math.max(security, cleanups)).toBeLessThan(store);
    expect(Math.max(critical, store)).toBeLessThan(prepare);
    expect(prepare).toBeLessThan(firstPreconnect);
    expect(firstPreconnect).toBeLessThan(account0);
    expect(account0).toBeLessThan(ui);

    expect(mocks.sessionFromPartition).toHaveBeenCalledWith('persist:account-0');
    expect(mocks.createAccountWindow).toHaveBeenCalledWith(
      'https://mail.google.com/chat/u/0',
      asAccountIndex(0)
    );
    expect(mocks.accountWindowManager.markAsBootstrap).toHaveBeenCalledWith(asAccountIndex(0));
    expect(mocks.armPerformanceFinalizer).toHaveBeenCalledTimes(1);
  });

  it('restores sparse retained accounts after primary bootstrap without replacing its context', async () => {
    mocks.listRetainedAccountIndices.mockReturnValue([0, 2, 7]);
    mocks.accountWindowManager.createAccountWindow.mockImplementation(() => {
      expect(mocks.accountWindowManager.markAsBootstrap).toHaveBeenCalledWith(asAccountIndex(0));
      expect(account0ListenerCount()).toBe(3);
    });
    await runReady();
    await vi.waitFor(() => expect(mocks.runPhase).toHaveBeenCalledWith('ui', expect.anything()));

    expect(mocks.createAccountWindow).toHaveBeenCalledTimes(1);
    expect(mocks.accountWindowManager.createAccountWindow.mock.calls).toEqual([
      ['https://mail.google.com/chat/u/0', 2],
      ['https://mail.google.com/chat/u/0', 7],
    ]);
    const context = mocks.runPhase.mock.calls.find(([phase]) => phase === 'ui')?.[1];
    expect(context).toMatchObject({
      mainWindow: mocks.mainWindow,
      accountWindowManager: mocks.accountWindowManager,
    });
    expect(mocks.armPerformanceFinalizer).toHaveBeenCalledTimes(1);
  });

  describe('failed account loads', () => {
    /** Account 0 whose first page is refused before `createAccountWindow` has returned. */
    const refuseFirstPage = async (): Promise<EventEmitter> => {
      const { notifyAccountWebContentsCreated } =
        await import('../utils/account/accountWebContentsHooks.js');
      const page = Object.assign(new EventEmitter(), { isDestroyed: () => false });
      mocks.createAccountWindow.mockImplementation(() => {
        notifyAccountWebContentsCreated({
          accountIndex: asAccountIndex(0),
          webContents: asType<Electron.WebContents>(page),
          backend: 'browser-window',
        });
        page.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'https://a.test/', true);
        page.emit('did-stop-loading');
        return mocks.mainWindow;
      });
      return page;
    };

    it('shows the offline page even when the connection is refused at once', async () => {
      const page = await refuseFirstPage();
      const registerCleanupTask = vi.fn<(name: string, cleanup: () => void) => void>();
      await runReady(registerCleanupTask);
      await vi.waitFor(() => expect(mocks.showOfflinePage).toHaveBeenCalledTimes(1));
      expect(mocks.showOfflinePage).toHaveBeenCalledWith(
        mocks.accountWindowManager,
        expect.objectContaining({ accountIndex: 0, webContents: page })
      );

      registerCleanupTask.mock.calls.find(([name]) => name === 'failedLoads')?.[1]();
      expect(page.eventNames()).toEqual([]);
    });

    it('logs without details when the offline page cannot be shown', async () => {
      mocks.showOfflinePage.mockRejectedValueOnce(makeSecretError());
      await refuseFirstPage();
      await runReady();
      await vi.waitFor(() =>
        expect(messagesAt(spiesOf(log), 'error')).toEqual([
          '[Main] Failed to show the offline page:',
        ])
      );
      expectNoSentinels(spiesOf(log), 1);
    });
  });
  it('keeps primary startup and other retained accounts usable when one restore fails', async () => {
    mocks.listRetainedAccountIndices.mockReturnValue([0, 2, 7]);
    mocks.accountWindowManager.createAccountWindow.mockImplementationOnce(() => {
      throw makeSecretError();
    });
    await runReady();
    await vi.waitFor(() => expect(mocks.runPhase).toHaveBeenCalledWith('ui', expect.anything()));

    expect(mocks.accountWindowManager.createAccountWindow).toHaveBeenLastCalledWith(
      'https://mail.google.com/chat/u/0',
      asAccountIndex(7)
    );
    expect(mocks.app.quit).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      '[Main] Failed to restore retained account:',
      2,
      expect.objectContaining({ message: '[redacted]' })
    );
    expectNoSentinels(spiesOf(log));
  });

  it('does not restore retained accounts when shutdown closes admission after bootstrap', async () => {
    mocks.listRetainedAccountIndices.mockImplementationOnce(() => {
      closeStartupAdmission();
      return [0, 2, 7];
    });
    await runReady();
    await vi.waitFor(() => expect(mocks.listRetainedAccountIndices).toHaveBeenCalled());
    expect(mocks.accountWindowManager.createAccountWindow).not.toHaveBeenCalled();
    expect(mocks.runPhase).not.toHaveBeenCalledWith('ui', expect.anything());
  });

  describe('reveal', () => {
    function retainTwoAccounts(): void {
      mocks.listRetainedAccountIndices.mockReturnValue([0, 2]);
      mocks.accountWindowManager.createAccountWindow.mockImplementation((_url, index) => {
        mocks.order.push(`create-account-${index}`);
      });
    }

    async function finishStartup(): Promise<void> {
      await runReady();
      await vi.waitFor(() => expect(scheduledImmediates).toHaveLength(1));
      flushImmediate();
      await vi.waitFor(() => expect(mocks.runDeferredPhase).toHaveBeenCalled());
    }

    it('shows retained windows without focus, then account 0, before the UI phase and before any page loads', async () => {
      retainTwoAccounts();
      await finishStartup();

      const from = mocks.order.indexOf('create-account-2');
      expect(mocks.order.slice(from, mocks.order.indexOf('phase:ui') + 1)).toEqual([
        'create-account-2',
        'show-inactive:2',
        'focus-account:0',
        'phase:ui',
      ]);
      expect(mocks.mainWindow.showInactive).not.toHaveBeenCalled();
      expect(mocks.notifyDocumentLoadComplete).not.toHaveBeenCalled();
      expect(startupReveal.areWindowsHeld()).toBe(false);
    });

    it.each(['app.startHidden', '--hidden'])('shows no window with %s', async (cause) => {
      if (cause === '--hidden') {
        mocks.app.commandLine.hasSwitch.mockImplementation((name) => name === 'hidden');
      } else {
        mocks.getWindowDefaults.mockReturnValue({ startHidden: true });
      }
      retainTwoAccounts();
      mocks.createAccountWindow.mockImplementation(() => {
        // A saved maximized state is applied on creation, so the hold has to be in place by then.
        mocks.order.push(`create-account-0:held=${startupReveal.areWindowsHeld()}`);
        return mocks.mainWindow;
      });
      await finishStartup();

      expect(mocks.order).toContain('create-account-0:held=true');
      expect(mocks.accountWindowManager.focusAccount).not.toHaveBeenCalled();
      expect(mocks.secondWindow.showInactive).not.toHaveBeenCalled();
      expect(mocks.mainWindow.showInactive).not.toHaveBeenCalled();
      const selected = mocks.order.indexOf('select-account:0');
      expect(selected).toBeGreaterThan(mocks.order.indexOf('create-account-2'));
      expect(selected).toBeLessThan(mocks.order.indexOf('phase:ui'));
    });

    it('counts a hidden launch as starting until the UI phase has finished', async () => {
      mocks.getWindowDefaults.mockReturnValue({ startHidden: true });
      const held = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      mocks.runPhase.mockImplementation(async (phase: string) => {
        if (phase !== 'ui') return;
        entered.resolve();
        await held.promise;
      });
      await runReady();
      await entered.promise;
      expect(startupReveal.isHiddenStartup()).toBe(true);

      held.resolve();
      await vi.waitFor(() => expect(scheduledImmediates).toHaveLength(1));
      expect(startupReveal.isHiddenStartup()).toBe(false);
      expect(startupReveal.areWindowsHeld()).toBe(true);
    });

    it('shows nothing when the app quits while the retained accounts are restored', async () => {
      retainTwoAccounts();
      mocks.accountWindowManager.createAccountWindow.mockImplementation(() => {
        closeStartupAdmission();
      });
      await runReady();
      await vi.waitFor(() =>
        expect(mocks.accountWindowManager.createAccountWindow).toHaveBeenCalled()
      );
      for (let microtask = 0; microtask < 12; microtask += 1) await Promise.resolve();

      expect(mocks.accountWindowManager.focusAccount).not.toHaveBeenCalled();
      expect(mocks.secondWindow.showInactive).not.toHaveBeenCalled();
      expect(mocks.runPhase).not.toHaveBeenCalledWith('ui', expect.anything());
    });
  });
  describe('startup failures', () => {
    const logFolder = '/Users/example/Library/Logs/GogChat';

    /** What a full disk or a broken file throws: secrets in every field, a code that is safe to show. */
    function diskError(): Error {
      return Object.assign(makeSecretError(), { code: 'EACCES' });
    }

    function failPhase(failing: string): void {
      mocks.runPhase.mockImplementation(async (phase: string) => {
        if (phase === failing) throw diskError();
      });
    }

    function shownMessages(): Array<{ type: string; message: string; detail: string }> {
      return mocks.showMessageBox.mock.calls.map(([options]) => options);
    }

    /** One log entry, equal to the message on screen, with nothing of the original error. */
    function expectExplained(...parts: string[]): void {
      const [shown] = shownMessages();
      expect(shownMessages()).toHaveLength(1);
      expect(shown?.type).toBe('error');
      for (const part of parts) expect(shown?.message).toContain(part);
      expect(shown?.detail).toContain(logFolder);
      expect(messagesAt(spiesOf(log), 'error')).toEqual([`[Main] ${shown?.message}`]);
      expectNoSentinels(spiesOf(log));
      const texts = collectStrings(shownMessages()).join('\n');
      expect(SENTINELS.filter((sentinel) => texts.includes(sentinel))).toEqual([]);
    }

    beforeEach(() => {
      vi.stubEnv('CI', undefined);
      vi.stubEnv('TESTING', undefined);
      mocks.app.getPath.mockReturnValue(logFolder);
      mocks.showMessageBox.mockImplementation(async () => ({ response: 0 }));
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each<[string, () => void, string]>([
      [
        'the cleanup setup',
        () => mocks.registerGlobalCleanups.mockRejectedValueOnce(diskError()),
        'prepare its shutdown',
      ],
      ['a required security feature', () => failPhase('security'), 'load its security features'],
      ['a required critical feature', () => failPhase('critical'), 'load its basic features'],
      [
        'the settings store',
        () => mocks.initializeStore.mockRejectedValueOnce(diskError()),
        'open its settings',
      ],
      [
        'the account backend',
        () => mocks.prepareAccountBackend.mockRejectedValueOnce(diskError()),
        'load its account windows',
      ],
      [
        'the account manager',
        () =>
          mocks.getAccountWindowManager.mockImplementationOnce(() => {
            throw diskError();
          }),
        'load its account windows',
      ],
      [
        'the first account window',
        () =>
          mocks.createAccountWindow.mockImplementationOnce(() => {
            throw diskError();
          }),
        'open the first account window',
      ],
      [
        'the retained accounts',
        () =>
          mocks.listRetainedAccountIndices.mockImplementationOnce(() => {
            throw diskError();
          }),
        'restore the other accounts',
      ],
      [
        'the reveal',
        () =>
          mocks.accountWindowManager.focusAccount.mockImplementationOnce(() => {
            throw diskError();
          }),
        'show its windows',
      ],
      ['a required interface feature', () => failPhase('ui'), 'load its interface features'],
    ])('explains a failure of %s, then quits once', async (_name, fail, step) => {
      const answer = Promise.withResolvers<{ response: number }>();
      mocks.showMessageBox.mockImplementation(() => answer.promise);
      fail();
      await runReady();
      await vi.waitFor(() => expect(mocks.showMessageBox).toHaveBeenCalled());

      expectExplained(step, 'Error', 'EACCES');
      expect(mocks.app.quit).not.toHaveBeenCalled();
      answer.resolve({ response: 0 });
      await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledTimes(1));
      expect(mocks.runDeferredPhase).not.toHaveBeenCalled();
    });

    it('names the step that failed first when two parallel steps fail', async () => {
      const store = Promise.withResolvers<void>();
      mocks.initializeStore.mockImplementation(() => store.promise);
      mocks.runPhase.mockImplementation(async (phase: string) => {
        if (phase !== 'critical') return;
        void Promise.resolve().then(() => store.reject(new RangeError('second')));
        throw new TypeError('first');
      });
      await runReady();
      await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledTimes(1));

      expectExplained('load its basic features', 'TypeError');
    });

    it.each<[string, unknown]>([
      [
        'a code and a class name that hold free text',
        Object.assign(makeSecretError(), { name: SECRET_AUTH_URL }),
      ],
      ['a thrown string', SECRET_AUTH_URL],
    ])('leaves out %s', async (_name, thrown) => {
      mocks.initializeStore.mockRejectedValueOnce(thrown);
      await runReady();
      await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledTimes(1));

      expectExplained('open its settings', 'unknown error');
    });

    it.each(['CI', 'TESTING'])('only logs the failure and quits with %s set', async (name) => {
      vi.stubEnv(name, '1');
      mocks.initializeStore.mockRejectedValueOnce(diskError());
      await runReady();
      await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledTimes(1));

      expect(mocks.showMessageBox).not.toHaveBeenCalled();
      const [entry, ...others] = messagesAt(spiesOf(log), 'error');
      expect(entry).toContain('open its settings');
      expect(entry).toContain('EACCES');
      expect(others).toEqual([]);
      expectNoSentinels(spiesOf(log));
    });

    it('logs the failure without a message or a second quit when the user has already quit', async () => {
      mocks.initializeStore.mockImplementation(async () => {
        closeStartupAdmission();
        throw diskError();
      });
      await runReady();
      await vi.waitFor(() => expect(log.error).toHaveBeenCalled());
      for (let microtask = 0; microtask < 12; microtask += 1) await Promise.resolve();

      expect(messagesAt(spiesOf(log), 'error')).toEqual([
        expect.stringContaining('open its settings'),
      ]);
      expectNoSentinels(spiesOf(log));
      expect(mocks.showMessageBox).not.toHaveBeenCalled();
      expect(mocks.app.quit).not.toHaveBeenCalled();
    });

    it('does not quit again when the user quits while the message is open', async () => {
      const answer = Promise.withResolvers<{ response: number }>();
      mocks.showMessageBox.mockImplementation(() => answer.promise);
      mocks.initializeStore.mockRejectedValueOnce(diskError());
      await runReady();
      await vi.waitFor(() => expect(mocks.showMessageBox).toHaveBeenCalledTimes(1));
      closeStartupAdmission();
      answer.resolve({ response: 0 });
      for (let microtask = 0; microtask < 12; microtask += 1) await Promise.resolve();

      expectExplained('open its settings');
      expect(mocks.app.quit).not.toHaveBeenCalled();
    });

    it('still quits when the message cannot be shown', async () => {
      mocks.showMessageBox.mockRejectedValueOnce(makeSecretError());
      mocks.initializeStore.mockRejectedValueOnce(diskError());
      await runReady();
      await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledTimes(1));

      expect(messagesAt(spiesOf(log), 'error')).toHaveLength(2);
      expectNoSentinels(spiesOf(log), 2);
    });

    it('starts with default positions when the saved window position cannot be copied', async () => {
      mocks.prepareAccountWindows.mockRejectedValueOnce(diskError());
      await runReady();
      await vi.waitFor(() => expect(scheduledImmediates).toHaveLength(1));

      expect(mocks.createAccountWindow).toHaveBeenCalledTimes(1);
      expect(mocks.runPhase).toHaveBeenCalledWith('ui', expect.anything());
      expect(messagesAt(spiesOf(log), 'error')).toHaveLength(1);
      expectNoSentinels(spiesOf(log));
      expect(mocks.showMessageBox).not.toHaveBeenCalled();
      expect(mocks.app.quit).not.toHaveBeenCalled();
    });

    it('shows no message when the deferred phase fails', async () => {
      mocks.runDeferredPhase.mockRejectedValueOnce(diskError());
      await runReady();
      await vi.waitFor(() => expect(scheduledImmediates).toHaveLength(1));
      flushImmediate();
      await vi.waitFor(() => expect(log.error).toHaveBeenCalled());
      for (let microtask = 0; microtask < 12; microtask += 1) await Promise.resolve();

      expect(mocks.showMessageBox).not.toHaveBeenCalled();
      expect(mocks.app.quit).not.toHaveBeenCalled();
    });

    it('treats the first window as pending until it has been created', async () => {
      const pending: boolean[] = [];
      mocks.createAccountWindow.mockImplementation(() => {
        pending.push(isFirstWindowPending());
        return mocks.mainWindow;
      });
      await runReady();
      await vi.waitFor(() => expect(scheduledImmediates).toHaveLength(1));

      expect(pending).toEqual([true]);
      expect(isFirstWindowPending()).toBe(false);
    });
  });

  describe('account-0-content-loaded', () => {
    const CHAT = 'https://mail.google.com/chat/u/0';
    const SIGN_IN = 'https://accounts.google.com/v3/signin/identifier';

    const answers = (url: string, status: number): void =>
      emitAccount0('did-navigate', {}, url, status, '');
    const finishes = (): void => emitAccount0('did-finish-load');
    const fails = (code: number, isMainFrame = true): void =>
      emitAccount0(
        'did-fail-load',
        {},
        code,
        `failed '${SECRET_AUTH_URL}'`,
        SECRET_AUTH_URL,
        isMainFrame
      );
    const contentLoadedMarks = (): number =>
      mocks.order.filter((entry) => entry === 'mark:account-0-content-loaded').length;
    const outcomes = (): unknown[] => mocks.noteDocumentLoad.mock.calls.map(([outcome]) => outcome);

    beforeEach(async () => {
      await runReady();
      await vi.waitFor(() => expect(account0ListenerCount()).toBe(3));
    });

    it('listens on the account page, not on a WebContentsView host', () => {
      expect(mocks.accountWindowManager.getAccountWebContents).toHaveBeenCalledWith(
        asAccountIndex(0)
      );
      expect(mocks.hostOnlyWc.on).not.toHaveBeenCalled();
      expect(mocks.hostOnlyWc.once).not.toHaveBeenCalled();
    });

    it.each([200, 204, 304, 399])(
      'is set once a document with status %i has finished',
      (status) => {
        answers(CHAT, status);
        expect(contentLoadedMarks()).toBe(0);
        finishes();
        expect(contentLoadedMarks()).toBe(1);
        expect(mocks.notifyDocumentLoadComplete).toHaveBeenCalledTimes(1);
      }
    );

    it('is set once and leaves no listener on the page', () => {
      answers(CHAT, 200);
      finishes();
      expect(account0ListenerCount()).toBe(0);
      answers(CHAT, 200);
      finishes();
      expect(contentLoadedMarks()).toBe(1);
    });

    it('is not set for a refused connection', () => {
      fails(-102);
      finishes();
      expect(contentLoadedMarks()).toBe(0);
      expect(mocks.notifyDocumentLoadComplete).not.toHaveBeenCalled();
      expect(outcomes()).toEqual(['network error -102']);
      expect(mocks.app.quit).not.toHaveBeenCalled();
    });

    it.each([199, 400, 404, 503])('is not set for an answer with status %i', (status) => {
      answers(CHAT, status);
      finishes();
      expect(contentLoadedMarks()).toBe(0);
      expect(outcomes()).toEqual([`status ${status}`]);
    });

    it.each(['file:///Applications/GogChat.app/offline.html', 'data:text/html,hi', 'about:blank'])(
      'is not set for the local page %s, which keeps the earlier outcome',
      (url) => {
        fails(-106);
        answers(url, 200);
        finishes();
        expect(contentLoadedMarks()).toBe(0);
        expect(outcomes()).toEqual(['network error -106']);
      }
    );

    it('is not set for the error page that follows a good answer', () => {
      answers(CHAT, 200);
      fails(-105);
      finishes();
      expect(contentLoadedMarks()).toBe(0);
      expect(outcomes()).toEqual(['status 200', 'network error -105']);
    });

    it('is set by the sign-in page after a cancelled and a failed load', () => {
      fails(-3);
      fails(-102);
      finishes();
      answers(SIGN_IN, 200);
      finishes();
      expect(contentLoadedMarks()).toBe(1);
    });

    it('keeps the document in place when a later navigation is cancelled', () => {
      answers(CHAT, 200);
      fails(-3);
      finishes();
      expect(contentLoadedMarks()).toBe(1);
      expect(outcomes()).toEqual(['status 200']);
    });

    it('reports a cancelled load when nothing else is known', () => {
      fails(-3);
      expect(outcomes()).toEqual(['network error -3']);
    });

    it('ignores failures inside a frame of the page', () => {
      answers(CHAT, 200);
      fails(-102, false);
      finishes();
      expect(contentLoadedMarks()).toBe(1);
      expect(outcomes()).toEqual(['status 200']);
    });

    it('does nothing once a quit has started', () => {
      closeStartupAdmission();
      answers(CHAT, 200);
      fails(-102);
      answers(CHAT, 200);
      finishes();
      expect(contentLoadedMarks()).toBe(0);
      expect(outcomes()).toEqual([]);
      expect(log.warn).not.toHaveBeenCalled();
    });

    it('logs a failed load without its description or URL', () => {
      fails(-102);
      expect(messagesAt(spiesOf(log), 'warn')).toEqual([
        '[Main] Account-0 did-fail-load (non-terminal for metrics): code=-102',
      ]);
      expectNoSentinels(spiesOf(log));
    });
  });
  it('logs an error-handler initialization failure without its Error and keeps starting', async () => {
    mocks.initializeErrorHandler.mockImplementationOnce(() => {
      throw makeSecretError();
    });
    await runReady();
    await vi.waitFor(() => expect(mocks.initializeStore).toHaveBeenCalled());

    expect(messagesAt(spiesOf(log), 'error')).toEqual([
      '[Main] Failed to initialize error handler',
    ]);
    expect(mocks.app.quit).not.toHaveBeenCalled();
    expectNoSentinels(spiesOf(log));
  });

  it('logs a deferred-phase failure carrying secrets as the fixed placeholder Error', async () => {
    mocks.runDeferredPhase.mockRejectedValueOnce(makeSecretError());
    await runReady();
    await vi.waitFor(() => expect(scheduledImmediates).toHaveLength(1));
    flushImmediate();
    await vi.waitFor(() => expect(log.error).toHaveBeenCalled());

    expect(log.error).toHaveBeenCalledWith(
      '[Main] Failed to initialize deferred features:',
      expect.objectContaining({ message: '[redacted]', stack: '[redacted]' })
    );
    expectNoSentinels(spiesOf(log));
  });

  it('schedules deferred work on setImmediate after the UI phase', async () => {
    await runReady();
    await vi.waitFor(() => expect(mocks.runPhase).toHaveBeenCalledWith('ui', expect.anything()));

    expect(mocks.order).toContain('phase:ui');
    expect(mocks.order).not.toContain('deferred-phase');
    expect(mocks.order).not.toContain('warm-initial-icons');
    expect(scheduledImmediates.length).toBe(1);

    flushImmediate();
    await vi.waitFor(() => expect(mocks.runDeferredPhase).toHaveBeenCalled());

    const ui = mocks.order.indexOf('phase:ui');
    const warm = mocks.order.indexOf('warm-initial-icons');
    const deferred = mocks.order.indexOf('deferred-phase');
    expect(ui).toBeGreaterThanOrEqual(0);
    expect(warm).toBeGreaterThan(ui);
    expect(deferred).toBeGreaterThan(warm);
    expect(mocks.warmSoonDeferredIcons).toHaveBeenCalledTimes(1);
  });

  it('does not relabel readiness when deferred phase rejects', async () => {
    const error = new Error('deferred exploded');
    mocks.runDeferredPhase.mockImplementation(() => {
      mocks.order.push('deferred-phase');
      return Promise.reject(error);
    });

    await runReady();
    await vi.waitFor(() => expect(mocks.runPhase).toHaveBeenCalledWith('ui', expect.anything()));
    flushImmediate();
    await vi.waitFor(() => expect(mocks.runDeferredPhase).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(log.error).toHaveBeenCalledWith(
        '[Main] Failed to initialize deferred features:',
        expect.objectContaining({ message: '[redacted]', stack: '[redacted]' })
      )
    );

    expect(mocks.order).toContain('mark:account-0-ready');
    expect(mocks.order).toContain('phase:ui');
    expect(mocks.app.quit).not.toHaveBeenCalled();
    expect(mocks.notifyDocumentLoadComplete).not.toHaveBeenCalled();
  });

  it('does not create account-0, run UI, or schedule deferred when required security fails', async () => {
    mocks.runPhase.mockImplementation(async (phase: string) => {
      mocks.order.push(`phase:${phase}`);
      if (phase === 'security') {
        throw new Error('required security failed');
      }
    });

    await runReady();
    await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledTimes(1));
    flushImmediate();

    expect(mocks.createAccountWindow).not.toHaveBeenCalled();
    expect(mocks.runPhase).not.toHaveBeenCalledWith('critical', expect.anything());
    expect(mocks.runPhase).not.toHaveBeenCalledWith('ui', expect.anything());
    expect(mocks.runDeferredPhase).not.toHaveBeenCalled();
    expect(mocks.preconnect).not.toHaveBeenCalled();
    expect(mocks.armPerformanceFinalizer).not.toHaveBeenCalled();
  });

  it('does no ready work when admission closes before whenReady resumes', async () => {
    closeStartupAdmission();
    await runReady();
    await Promise.resolve();
    expect(mocks.initializeErrorHandler).not.toHaveBeenCalled();
    expect(mocks.runPhase).not.toHaveBeenCalled();
    expect(mocks.getAccountWindowManager).not.toHaveBeenCalled();
  });

  it.each(['security', 'critical', 'ui'])(
    'stops startup when held %s resumes after quit',
    async (phase) => {
      const held = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      mocks.runPhase.mockImplementation(async (current: string) => {
        mocks.order.push(`phase:${current}`);
        if (current === phase) {
          entered.resolve();
          await held.promise;
        }
      });
      await runReady();
      await entered.promise;

      closeStartupAdmission();
      held.resolve();
      for (let microtask = 0; microtask < 12; microtask += 1) await Promise.resolve();

      expect(scheduledImmediates).toHaveLength(0);
      if (phase !== 'ui') {
        expect(mocks.getAccountWindowManager).not.toHaveBeenCalled();
        expect(mocks.createAccountWindow).not.toHaveBeenCalled();
        expect(mocks.runPhase).not.toHaveBeenCalledWith('ui', expect.anything());
      } else {
        expect(mocks.order).not.toContain('mark:features-loaded');
      }
    }
  );

  it('does not construct the manager when held store initialization resumes after quit', async () => {
    const held = Promise.withResolvers<void>();
    mocks.initializeStore.mockImplementation(() => held.promise);
    await runReady();
    await vi.waitFor(() => expect(mocks.initializeStore).toHaveBeenCalled());
    closeStartupAdmission();
    held.resolve();
    for (let microtask = 0; microtask < 12; microtask += 1) await Promise.resolve();
    expect(mocks.getAccountWindowManager).not.toHaveBeenCalled();
    expect(mocks.order).not.toContain('mark:store-init-end');
  });

  it('loads the account backend after the store and before the manager and account-0 exist', async () => {
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    mocks.prepareAccountBackend.mockImplementation(() => {
      mocks.order.push('prepare-account-backend');
      entered.resolve();
      return held.promise;
    });
    await runReady();
    await entered.promise;
    for (let microtask = 0; microtask < 12; microtask += 1) await Promise.resolve();
    expect(mocks.order).toContain('store-init');
    expect(mocks.getAccountWindowManager).not.toHaveBeenCalled();

    held.resolve();
    await vi.waitFor(() => expect(mocks.createAccountWindow).toHaveBeenCalled());
    const backend = mocks.order.indexOf('prepare-account-backend');
    expect(mocks.order.indexOf('store-init')).toBeLessThan(backend);
    expect(backend).toBeLessThan(mocks.order.indexOf('create-account-0'));
    expect(mocks.prepareAccountBackend).toHaveBeenCalledTimes(1);
  });

  it('creates no window when the app quits while the account backend loads', async () => {
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    mocks.prepareAccountBackend.mockImplementation(() => {
      entered.resolve();
      return held.promise;
    });
    await runReady();
    await entered.promise;
    closeStartupAdmission();
    held.resolve();
    for (let microtask = 0; microtask < 12; microtask += 1) await Promise.resolve();

    expect(mocks.getAccountWindowManager).not.toHaveBeenCalled();
    expect(mocks.createAccountWindow).not.toHaveBeenCalled();
    expect(mocks.preconnect).not.toHaveBeenCalled();
    expect(mocks.runPhase).not.toHaveBeenCalledWith('ui', expect.anything());
    expect(scheduledImmediates).toHaveLength(0);
  });

  it.each([false, true])(
    'guards detached warming across callback/import boundary (started=%s)',
    async (started) => {
      await runReady();
      await vi.waitFor(() => expect(scheduledImmediates).toHaveLength(1));
      if (started) flushImmediate();
      closeStartupAdmission();
      if (!started) flushImmediate();
      for (let microtask = 0; microtask < 12; microtask += 1) await Promise.resolve();
      expect(mocks.warmInitialIcons).not.toHaveBeenCalled();
      expect(mocks.runDeferredPhase).not.toHaveBeenCalled();
      expect(mocks.createTrackedInterval).not.toHaveBeenCalled();
    }
  );

  it('guards the renderer sampling callback after quit', async () => {
    mocks.app.isPackaged = false;
    await runReady();
    await vi.waitFor(() => expect(scheduledImmediates).toHaveLength(1));
    flushImmediate();
    await vi.waitFor(() => expect(mocks.createTrackedInterval).toHaveBeenCalled());
    const sample = mocks.createTrackedInterval.mock.calls[0]?.[0];
    closeStartupAdmission();
    sample();
    expect(mocks.sampleAllRenderers).not.toHaveBeenCalled();
  });

  it('observes deferred rejection even after admission closes', async () => {
    const held = Promise.withResolvers<void>();
    mocks.runDeferredPhase.mockImplementation(() => held.promise);
    await runReady();
    await vi.waitFor(() => expect(scheduledImmediates).toHaveLength(1));
    flushImmediate();
    await vi.waitFor(() => expect(mocks.runDeferredPhase).toHaveBeenCalled());
    closeStartupAdmission();
    const error = new Error('late deferred failure');
    held.reject(error);
    await vi.waitFor(() =>
      expect(log.error).toHaveBeenCalledWith(
        '[Main] Failed to initialize deferred features:',
        expect.objectContaining({ message: '[redacted]', stack: '[redacted]' })
      )
    );
    expect(mocks.app.quit).not.toHaveBeenCalled();
  });
});
