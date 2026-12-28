/**
 * Unit tests for helpMenuBuilder.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron';

/** What the reset did, in order. `failing` names the one step that is refused. */
const world = vi.hoisted(() => ({
  steps: [] as string[],
  failing: '',
  retained: [0, 2, 7],
}));

vi.mock('electron', () => {
  const step = (name: string) => async (): Promise<void> => {
    if (world.failing === name) throw new Error(`${name} secret`);
    world.steps.push(name);
  };
  return {
    app: {
      relaunch: vi.fn(() => world.steps.push('relaunch')),
      exit: vi.fn(() => world.steps.push('exit')),
      setBadgeCount: vi.fn(),
      getVersion: vi.fn().mockReturnValue('1.0.0'),
      getPath: vi.fn().mockReturnValue('/mock/logs'),
    },
    shell: {
      showItemInFolder: vi.fn(),
    },
    dialog: {
      showMessageBox: vi.fn().mockResolvedValue({ response: 1 }),
    },
    session: {
      fromPartition: vi.fn((partition: string) => ({
        clearStorageData: step(`storage ${partition}`),
        clearCache: step(`cache ${partition}`),
      })),
    },
  };
});
vi.mock('electron-log', () => ({
  default: { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { mockAboutHandler, mockToggleGuardHandler, mockCheckUpdatesHandler } = vi.hoisted(() => ({
  mockAboutHandler: vi.fn(),
  mockToggleGuardHandler: vi.fn(),
  mockCheckUpdatesHandler: vi.fn(),
}));

vi.mock('../../features/menuActionRegistry.js', () => ({
  getMenuAction: vi.fn((id: string) => {
    if (id === 'aboutPanel') return { label: 'Show About Panel', handler: mockAboutHandler };
    if (id === 'checkForUpdates')
      return { label: 'Check For Updates', handler: mockCheckUpdatesHandler };
    if (id === 'toggleExternalLinksGuard')
      return { label: 'Toggle Guard', handler: mockToggleGuardHandler };
    return undefined;
  }),
}));

vi.mock('../../config.js', () => ({
  default: {
    get: vi.fn(),
    set: vi.fn(),
    clear: vi.fn(() => {
      world.steps.push('settings');
      world.retained = [0];
    }),
  },
  configGet: vi.fn(() => world.retained),
  configSet: vi.fn(),
  isSessionOnlyStore: vi.fn(() => false),
}));

vi.mock('../account/accountWindowManager.js', () => ({
  // Account 5 is parked: it has no window, but the manager still lists it.
  getAccountWindowManager: () => ({ listAccountIndices: () => [0, 2, 5] }),
}));

vi.mock('../account/accountWindowPersistenceBridge.js', () => ({
  detachAccountWindowListeners: vi.fn(() => world.steps.push('detach')),
  deleteAccountWindowPersistence: vi.fn(async () => undefined),
}));

vi.mock('../../../environment.js', () => ({
  default: {
    isDev: false,
  },
}));

vi.mock('./platformHelpers.js', () => ({
  openNewGitHubIssue: vi.fn(),
  debugInfo: vi.fn().mockReturnValue('platform: darwin'),
  getPackageInfo: vi.fn().mockReturnValue({
    productName: 'GogChat',
    version: '1.0.0',
    author: 'Test Author',
    repository: 'https://github.com/test/repo',
  }),
}));

vi.mock('./packageInfo.js', () => ({
  getPackageInfo: vi.fn().mockReturnValue({
    productName: 'GogChat',
    version: '1.0.0',
    author: 'Test Author',
    repository: 'https://github.com/test/repo',
  }),
}));

vi.mock('../account/exitAfterAccountWindows.js', () => ({
  persistAccountWindowsBeforeExit: vi.fn(async () => undefined),
  exitAppAfterSavingWindows: vi.fn(async () => undefined),
}));

import { buildHelpSubMenu, relaunchApp, resetAppAndRestart } from './helpMenuBuilder';
import { persistAccountWindowsBeforeExit } from '../account/exitAfterAccountWindows.js';
import { app, dialog, shell } from 'electron';
import log from 'electron-log';
import store, { isSessionOnlyStore } from '../../config';
import { openNewGitHubIssue } from './platformHelpers';
import { getMenuAction } from '../../features/menuActionRegistry.js';
import environment from '../../../environment.js';
import path from 'path';

interface FakeWindow {
  webContents: {
    session: {
      clearStorageData: ReturnType<typeof vi.fn>;
      clearCache: ReturnType<typeof vi.fn>;
    };
  };
}

function makeFakeWindow(): FakeWindow {
  return {
    webContents: {
      session: {
        clearStorageData: vi.fn().mockResolvedValue(undefined),
        clearCache: vi.fn().mockResolvedValue(undefined),
      },
    },
  };
}

describe('helpMenuBuilder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    world.steps.length = 0;
    world.failing = '';
    world.retained = [0, 2, 7];
  });

  describe('relaunchApp', () => {
    it('relaunches without --hidden flag and exits', async () => {
      const order: string[] = [];
      vi.mocked(persistAccountWindowsBeforeExit).mockImplementationOnce(async () => {
        order.push('persist');
      });
      vi.mocked(app.relaunch).mockImplementationOnce(() => {
        order.push('relaunch');
      });
      vi.mocked(app.exit).mockImplementationOnce(() => {
        order.push('exit');
      });
      const originalArgv = process.argv;
      process.argv = ['node', 'app.js', '--hidden', '--other-flag'];

      await relaunchApp();

      expect(order).toEqual(['persist', 'relaunch', 'exit']);
      expect(app.relaunch).toHaveBeenCalledWith({
        args: ['node', 'app.js', '--other-flag'],
      });
      expect(app.exit).toHaveBeenCalled();

      process.argv = originalArgv;
    });
  });

  describe('resetAppAndRestart', () => {
    const everyAccount = [0, 2, 5, 7].map((index) => `persist:account-${index}`);

    function reset(window = makeFakeWindow()): Promise<void> {
      return resetAppAndRestart(window as unknown as BrowserWindow);
    }

    function clearedBy(step: 'storage' | 'cache'): string[] {
      return world.steps
        .filter((entry) => entry.startsWith(step))
        .map((entry) => entry.slice(step.length + 1))
        .sort();
    }

    function expectNothingReset(): void {
      expect(store.clear).not.toHaveBeenCalled();
      expect(app.relaunch).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
    }

    it('clears remembered, live and parked accounts, then the settings, then relaunches', async () => {
      await reset();

      expect(clearedBy('storage')).toEqual(everyAccount);
      expect(clearedBy('cache')).toEqual(everyAccount);
      expect(world.steps.slice(8)).toEqual(['settings', 'detach', 'relaunch', 'exit']);
      expect(persistAccountWindowsBeforeExit).not.toHaveBeenCalled();
      expect(dialog.showMessageBox).not.toHaveBeenCalled();
    });

    it('clears the accounts and not the session of a WebContentsView host window', async () => {
      const host = makeFakeWindow();

      await reset(host);

      expect(clearedBy('storage')).toEqual(everyAccount);
      expect(host.webContents.session.clearStorageData).not.toHaveBeenCalled();
      expect(host.webContents.session.clearCache).not.toHaveBeenCalled();
    });

    it('comes back with a visible window', async () => {
      const originalArgv = process.argv;
      process.argv = ['node', 'app.js', '--hidden', '--other-flag'];

      await reset();

      expect(app.relaunch).toHaveBeenCalledWith({ args: ['node', 'app.js', '--other-flag'] });
      process.argv = originalArgv;
    });

    it.each(['storage', 'cache'] as const)(
      'keeps the settings and says so when the %s of one account cannot be cleared',
      async (step) => {
        world.failing = `${step} persist:account-2`;
        const window = makeFakeWindow();

        await reset(window);

        expect(clearedBy(step)).toEqual(everyAccount.filter((name) => !name.endsWith('-2')));
        expectNothingReset();
        expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
          window,
          expect.objectContaining({ type: 'error' })
        );
        expect(JSON.stringify(vi.mocked(log.error).mock.calls)).not.toContain('secret');

        world.failing = '';
        world.steps.length = 0;
        await reset(window);

        expect(clearedBy('storage')).toEqual(everyAccount);
        expect(world.steps.slice(8)).toEqual(['settings', 'detach', 'relaunch', 'exit']);
      }
    );

    it('stays open when the settings cannot be written', async () => {
      vi.mocked(store.clear).mockImplementationOnce(() => {
        throw new Error('ENOSPC secret');
      });
      const window = makeFakeWindow();

      await reset(window);

      expect(app.relaunch).not.toHaveBeenCalled();
      expect(app.exit).not.toHaveBeenCalled();
      expect(world.steps).not.toContain('detach');
      expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
        window,
        expect.objectContaining({ type: 'error' })
      );
      expect(JSON.stringify(vi.mocked(log.error).mock.calls)).not.toContain('secret');
    });

    it('changes nothing while the saved settings cannot be opened', async () => {
      vi.mocked(isSessionOnlyStore).mockReturnValueOnce(true);
      const window = makeFakeWindow();

      await reset(window);

      expect(world.steps).toEqual([]);
      expectNothingReset();
      expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
        window,
        expect.objectContaining({ type: 'error' })
      );
    });
  });
  describe('buildHelpSubMenu', () => {
    it('returns Help menu with expected structure', () => {
      const window = makeFakeWindow();
      const menu = buildHelpSubMenu(window as unknown as BrowserWindow);

      expect(menu.label).toBe('Help');
      expect(Array.isArray(menu.submenu)).toBe(true);
    });

    it('Check For Updates triggers registered checkForUpdates handler', () => {
      const window = makeFakeWindow();
      const menu = buildHelpSubMenu(window as unknown as BrowserWindow);
      const items = menu.submenu as MenuItemConstructorOptions[];
      const checkUpdates = items.find((i) => i.label === 'Check For Updates');

      checkUpdates?.click?.({} as never, undefined as never, {} as never);
      expect(mockCheckUpdatesHandler).toHaveBeenCalled();
    });

    it('Report issue triggers openNewGitHubIssue with repo URL', () => {
      const window = makeFakeWindow();
      const menu = buildHelpSubMenu(window as unknown as BrowserWindow);
      const items = menu.submenu as MenuItemConstructorOptions[];
      const troubleshooting = items.find((i) => i.label === 'Troubleshooting');
      const sub = troubleshooting?.submenu as MenuItemConstructorOptions[];
      const reportIssue = sub.find((i) => i.label === 'Report issue...');

      reportIssue?.click?.({} as never, undefined as never, {} as never);
      expect(openNewGitHubIssue).toHaveBeenCalledWith(
        expect.objectContaining({ repoUrl: 'https://github.com/test/repo' })
      );
    });

    it('Toggle External Links Guard invokes registered handler with window', () => {
      const window = makeFakeWindow();
      const menu = buildHelpSubMenu(window as unknown as BrowserWindow);
      const items = menu.submenu as MenuItemConstructorOptions[];
      const troubleshooting = items.find((i) => i.label === 'Troubleshooting');
      const sub = troubleshooting?.submenu as MenuItemConstructorOptions[];
      const toggle = sub.find((i) => i.label === 'Toggle External Links Guard');

      toggle?.click?.({} as never, undefined as never, {} as never);
      expect(mockToggleGuardHandler).toHaveBeenCalledWith(window);
    });

    it('Demo Badge Count sets a random badge count', () => {
      const window = makeFakeWindow();
      const menu = buildHelpSubMenu(window as unknown as BrowserWindow);
      const items = menu.submenu as MenuItemConstructorOptions[];
      const troubleshooting = items.find((i) => i.label === 'Troubleshooting');
      const sub = troubleshooting?.submenu as MenuItemConstructorOptions[];
      const demo = sub.find((i) => i.label === 'Demo Badge Count');

      demo?.click?.({} as never, undefined as never, {} as never);
      expect(app.setBadgeCount).toHaveBeenCalled();
    });

    it('Show Logs in File Manager opens logs path', () => {
      const window = makeFakeWindow();
      const menu = buildHelpSubMenu(window as unknown as BrowserWindow);
      const items = menu.submenu as MenuItemConstructorOptions[];
      const troubleshooting = items.find((i) => i.label === 'Troubleshooting');
      const sub = troubleshooting?.submenu as MenuItemConstructorOptions[];
      const showLogs = sub.find((i) => i.label === 'Show Logs in File Manager');

      showLogs?.click?.({} as never, undefined as never, {} as never);
      expect(shell.showItemInFolder).toHaveBeenCalled();
    });

    it('About invokes registered aboutPanel handler with window', () => {
      const window = makeFakeWindow();
      const menu = buildHelpSubMenu(window as unknown as BrowserWindow);
      const items = menu.submenu as MenuItemConstructorOptions[];
      const about = items.find((i) => i.label === 'About');

      about?.click?.({} as never, undefined as never, {} as never);
      expect(mockAboutHandler).toHaveBeenCalledWith(window);
    });

    it('Version item is disabled and shows version string', () => {
      const window = makeFakeWindow();
      const menu = buildHelpSubMenu(window as unknown as BrowserWindow);
      const items = menu.submenu as MenuItemConstructorOptions[];
      const version = items.find((i) => typeof i.label === 'string' && i.label.includes('Version'));

      expect(version).toBeDefined();
      expect(version?.enabled).toBe(false);
      expect(version?.label).toContain('1.0.0');
    });

    it('appends a dev suffix when running in development', () => {
      const env = environment as { isDev: boolean };
      const previous = env.isDev;
      env.isDev = true;
      const menu = buildHelpSubMenu(makeFakeWindow() as unknown as BrowserWindow);
      const items = menu.submenu as MenuItemConstructorOptions[];
      const version = items.find((i) => typeof i.label === 'string' && i.label.includes('Version'));
      expect(version?.label).toBe('Version 1.0.0-(dev)');
      env.isDev = previous;
    });

    it('skips unregistered Help actions without throwing', () => {
      vi.mocked(getMenuAction)
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(undefined);
      const window = makeFakeWindow();
      const menu = buildHelpSubMenu(window as unknown as BrowserWindow);
      const items = menu.submenu as MenuItemConstructorOptions[];
      const troubleshooting = items.find((i) => i.label === 'Troubleshooting');
      const sub = troubleshooting?.submenu as MenuItemConstructorOptions[];

      expect(() => {
        items
          .find((i) => i.label === 'Check For Updates')
          ?.click?.({} as never, undefined as never, {} as never);
        sub
          .find((i) => i.label === 'Toggle External Links Guard')
          ?.click?.({} as never, undefined as never, {} as never);
        items
          .find((i) => i.label === 'About')
          ?.click?.({} as never, undefined as never, {} as never);
      }).not.toThrow();
      expect(mockCheckUpdatesHandler).not.toHaveBeenCalled();
      expect(mockToggleGuardHandler).not.toHaveBeenCalled();
      expect(mockAboutHandler).not.toHaveBeenCalled();
    });

    it('Show Logs uses userData/logs off darwin', () => {
      const original = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const menu = buildHelpSubMenu(makeFakeWindow() as unknown as BrowserWindow);
      const items = menu.submenu as MenuItemConstructorOptions[];
      const troubleshooting = items.find((i) => i.label === 'Troubleshooting');
      const sub = troubleshooting?.submenu as MenuItemConstructorOptions[];
      sub
        .find((i) => i.label === 'Show Logs in File Manager')
        ?.click?.({} as never, undefined as never, {} as never);
      expect(shell.showItemInFolder).toHaveBeenCalledWith(path.join('/mock/logs', 'logs'));
      Object.defineProperty(process, 'platform', { value: original });
    });

    it('Reset and Relaunch only clears data when the user confirms', async () => {
      const window = makeFakeWindow();
      const menu = buildHelpSubMenu(window as unknown as BrowserWindow);
      const items = menu.submenu as MenuItemConstructorOptions[];
      const troubleshooting = items.find((i) => i.label === 'Troubleshooting');
      const sub = troubleshooting?.submenu as MenuItemConstructorOptions[];
      const reset = sub.find((i) => i.label === 'Reset and Relaunch App');

      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
        response: 1,
      } as Electron.MessageBoxReturnValue);
      reset?.click?.({} as never, undefined as never, {} as never);
      await Promise.resolve();
      expect(store.clear).not.toHaveBeenCalled();
      expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
        window,
        expect.objectContaining({ buttons: ['Yes', 'No'], defaultId: 1, cancelId: 1 })
      );

      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
        response: 0,
      } as Electron.MessageBoxReturnValue);
      reset?.click?.({} as never, undefined as never, {} as never);
      await vi.waitFor(() => {
        expect(store.clear).toHaveBeenCalled();
        expect(app.relaunch).toHaveBeenCalled();
      });
    });

    it('leaves no unhandled rejection when the window is gone before the error is shown', async () => {
      world.failing = 'storage persist:account-2';
      const logged = Promise.withResolvers<void>();
      vi.mocked(dialog.showMessageBox)
        .mockResolvedValueOnce({ response: 0, checkboxChecked: false })
        .mockRejectedValueOnce(new Error('Object has been destroyed'));
      vi.mocked(log.error).mockImplementation((message: unknown) => {
        if (String(message).includes('Reset and Relaunch')) logged.resolve();
      });
      const menu = buildHelpSubMenu(makeFakeWindow() as unknown as BrowserWindow);
      const troubleshooting = (menu.submenu as MenuItemConstructorOptions[]).find(
        (i) => i.label === 'Troubleshooting'
      );
      const reset = (troubleshooting?.submenu as MenuItemConstructorOptions[]).find(
        (i) => i.label === 'Reset and Relaunch App'
      );

      reset?.click?.({} as never, undefined as never, {} as never);
      await logged.promise;

      expect(dialog.showMessageBox).toHaveBeenCalledTimes(2);
      expect(app.relaunch).not.toHaveBeenCalled();
      vi.mocked(log.error).mockReset();
    });
  });
});
