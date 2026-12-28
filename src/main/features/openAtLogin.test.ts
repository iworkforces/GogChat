/**
 * Unit tests for openAtLogin feature.
 *
 * Note: openAtLogin uses a module-level singleton (autoLaunchInstance).
 * Tests that depend on the constructor being called must run before the singleton
 * is created. Later tests verify behavior via config mocking and side effects.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockIsDev = false;
const mockSupportsAutoLaunch = vi.hoisted(() => vi.fn(() => true));

vi.mock('electron', () => ({
  app: {
    getName: vi.fn().mockReturnValue('GogChat'),
    commandLine: { hasSwitch: vi.fn().mockReturnValue(false) },
  },
  BrowserWindow: vi.fn(),
}));

vi.mock('electron-log', () => ({
  default: { error: vi.fn() },
}));

vi.mock('auto-launch', () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      enable: vi.fn().mockResolvedValue(undefined),
      disable: vi.fn().mockResolvedValue(undefined),
      isEnabled: vi.fn().mockResolvedValue(false),
    };
  }),
}));

vi.mock('../config', () => ({
  default: {
    get: vi.fn().mockReturnValue(false),
  },
  isSessionOnlyStore: vi.fn(() => false),
}));

vi.mock('../../environment', () => ({
  get default() {
    return { isDev: mockIsDev };
  },
}));

vi.mock('../utils/platform/platformDetection.js', () => ({
  supports: {
    autoLaunch: mockSupportsAutoLaunch,
  },
}));

import openAtLogin, { autoLaunch } from './openAtLogin';
import store, { isSessionOnlyStore } from '../config';
import { app } from 'electron';
import log from 'electron-log';
import AutoLaunch from 'auto-launch';

describe('openAtLogin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsDev = false;
    mockSupportsAutoLaunch.mockReturnValue(true);
    vi.mocked(app.commandLine.hasSwitch).mockReturnValue(false);
  });

  it('returns early in development mode', () => {
    mockIsDev = true;
    openAtLogin();
    expect(AutoLaunch).not.toHaveBeenCalled();
  });

  it('creates AutoLaunch instance when auto-launch is enabled', () => {
    vi.mocked(store.get).mockReturnValue(true);
    openAtLogin();
    expect(AutoLaunch).toHaveBeenCalled();
  });

  it('does not create AutoLaunch when the active platform does not support it', () => {
    mockSupportsAutoLaunch.mockReturnValue(false);
    vi.mocked(store.get).mockReturnValue(true);

    openAtLogin();

    expect(AutoLaunch).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'enables auto-launch and leaves the window to startup (--hidden=%s)',
    async (hidden) => {
      vi.mocked(app.commandLine.hasSwitch).mockReturnValue(hidden);
      vi.mocked(store.get).mockReturnValue(true);
      const enable = vi.spyOn(autoLaunch(), 'enable');
      const mainWindow = { hide: vi.fn(), show: vi.fn() };

      Reflect.apply(openAtLogin, undefined, [{ mainWindow }]);

      await vi.waitFor(() => expect(enable).toHaveBeenCalledTimes(1));
      expect(mainWindow.hide).not.toHaveBeenCalled();
      expect(mainWindow.show).not.toHaveBeenCalled();
    }
  );

  it.each([true, false])(
    'leaves the login item alone while the saved settings cannot be read (default %s)',
    (autoLaunchAtLogin) => {
      const loginItem = {
        enable: vi.fn(() => Promise.resolve()),
        disable: vi.fn(() => Promise.resolve()),
        isEnabled: vi.fn(() => Promise.resolve(false)),
      };
      Object.assign(autoLaunch(), loginItem);
      vi.mocked(isSessionOnlyStore).mockReturnValueOnce(true);
      vi.mocked(store.get).mockReturnValue(autoLaunchAtLogin);

      openAtLogin();

      expect(loginItem.isEnabled).not.toHaveBeenCalled();
      expect(loginItem.enable).not.toHaveBeenCalled();
      expect(loginItem.disable).not.toHaveBeenCalled();
    }
  );

  describe('login item at startup', () => {
    function useLoginItem(calls: Partial<Record<'enable' | 'disable' | 'isEnabled', unknown>>) {
      const loginItem = {
        enable: vi.fn().mockResolvedValue(undefined),
        disable: vi.fn().mockResolvedValue(undefined),
        isEnabled: vi.fn().mockResolvedValue(false),
        ...calls,
      };
      Object.assign(autoLaunch(), loginItem);
      return loginItem;
    }

    it('removes the login item when the setting is off', () => {
      const loginItem = useLoginItem({});
      vi.mocked(store.get).mockReturnValue(false);

      openAtLogin();

      expect(loginItem.disable).toHaveBeenCalledOnce();
      expect(loginItem.isEnabled).not.toHaveBeenCalled();
      expect(loginItem.enable).not.toHaveBeenCalled();
      expect(log.error).not.toHaveBeenCalled();
    });

    it('leaves an existing login item alone when the setting is on', async () => {
      const isEnabled = vi.fn().mockResolvedValue(true);
      const loginItem = useLoginItem({ isEnabled });
      vi.mocked(store.get).mockReturnValue(true);

      openAtLogin();
      await isEnabled.mock.results[0]?.value;

      expect(loginItem.enable).not.toHaveBeenCalled();
      expect(loginItem.disable).not.toHaveBeenCalled();
      expect(log.error).not.toHaveBeenCalled();
    });

    it.each([
      ['isEnabled', true],
      ['enable', true],
      ['disable', false],
    ] as const)('logs a rejected %s() and carries on', async (call, stored) => {
      const rejected = vi.fn().mockRejectedValue(new Error('EACCES /Users/someone'));
      useLoginItem({ [call]: rejected });
      vi.mocked(store.get).mockReturnValue(stored);
      const logged = Promise.withResolvers<unknown[]>();
      vi.mocked(log.error).mockImplementationOnce((...entry: unknown[]) => {
        logged.resolve(entry);
      });

      expect(() => openAtLogin()).not.toThrow();

      expect(await logged.promise).toEqual([
        expect.stringContaining('app.autoLaunchAtLogin'),
        expect.objectContaining({ message: '[redacted]' }),
      ]);
      expect(rejected).toHaveBeenCalledOnce();
    });
  });
});
