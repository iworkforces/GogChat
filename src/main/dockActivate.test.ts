/**
 * Dock activate restore. The main entry registers onDockActivate.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { asType } from '../shared/typeUtils.js';
import type { IAccountWindowManager } from '../shared/types/window.js';

const mocks = vi.hoisted(() => ({
  getMostRecentWindow: vi.fn((): BrowserWindow | null => null),
  getFocusedWindow: vi.fn((): BrowserWindow | null => null),
  manager: null as IAccountWindowManager | null,
  warn: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { getFocusedWindow: () => mocks.getFocusedWindow() },
}));

vi.mock('electron-log', () => ({ default: { warn: mocks.warn } }));

vi.mock('./utils/account/accountWindowManager.js', () => ({
  getMostRecentWindow: () => mocks.getMostRecentWindow(),
  peekAccountWindowManager: () => mocks.manager,
}));

import {
  onDockActivate,
  restoreParkedAccounts,
  setDockActivateMainWindowGetter,
} from './dockActivate.js';
import { finishHiddenStartup, holdWindows } from './utils/account/startupReveal.js';

function fakeWindow(
  state: { minimized?: boolean; destroyed?: boolean; visible?: boolean } = {}
): BrowserWindow {
  return asType<BrowserWindow>({
    isVisible: vi.fn(() => state.visible !== false),
    isMinimized: vi.fn(() => state.minimized === true),
    isDestroyed: vi.fn(() => state.destroyed === true),
    restore: vi.fn(),
    show: vi.fn(),
    showInactive: vi.fn(),
    focus: vi.fn(),
    moveTop: vi.fn(),
  });
}

describe('onDockActivate', () => {
  beforeEach(() => {
    mocks.getMostRecentWindow.mockReset();
    mocks.getMostRecentWindow.mockReturnValue(null);
    setDockActivateMainWindowGetter(() => null);
  });

  it('is the activate listener registered by the main entry', () => {
    const source = readFileSync(path.join(process.cwd(), 'src/main/index.ts'), 'utf8');
    expect(source).toMatch(/app\.on\(\s*'activate'\s*,\s*onDockActivate\s*\)/);
    expect(source).not.toMatch(/setActivationPolicy|dock\.hide|dock\?\.hide/);
  });

  it('shows and focuses a hidden window', () => {
    const window = fakeWindow();
    mocks.getMostRecentWindow.mockReturnValue(window);
    onDockActivate();

    expect(window.restore).not.toHaveBeenCalled();
    expect(window.show).toHaveBeenCalledOnce();
    expect(window.focus).toHaveBeenCalledOnce();
    const showOrder = vi.mocked(window.show).mock.invocationCallOrder[0];
    const focusOrder = vi.mocked(window.focus).mock.invocationCallOrder[0];
    expect(showOrder).toBeLessThan(focusOrder ?? 0);
  });

  it('restores a minimized window before show and focus', () => {
    const window = fakeWindow({ minimized: true });
    mocks.getMostRecentWindow.mockReturnValue(window);
    onDockActivate();

    expect(window.restore).toHaveBeenCalledOnce();
    expect(window.show).toHaveBeenCalledOnce();
    expect(window.focus).toHaveBeenCalledOnce();
    const restoreOrder = vi.mocked(window.restore).mock.invocationCallOrder[0];
    const showOrder = vi.mocked(window.show).mock.invocationCallOrder[0];
    const focusOrder = vi.mocked(window.focus).mock.invocationCallOrder[0];
    expect(restoreOrder).toBeLessThan(showOrder ?? 0);
    expect(showOrder).toBeLessThan(focusOrder ?? 0);
  });

  it('does not create a window when none exists or the window is destroyed', () => {
    const destroyed = fakeWindow({ destroyed: true });
    mocks.getMostRecentWindow.mockReturnValue(destroyed);
    onDockActivate();
    expect(destroyed.restore).not.toHaveBeenCalled();
    expect(destroyed.show).not.toHaveBeenCalled();
    expect(destroyed.focus).not.toHaveBeenCalled();

    mocks.getMostRecentWindow.mockReturnValue(null);
    expect(() => onDockActivate()).not.toThrow();
    expect(destroyed.show).not.toHaveBeenCalled();
  });

  it('falls back to the main-entry window when no account window is current', () => {
    const window = fakeWindow();
    setDockActivateMainWindowGetter(() => window);
    onDockActivate();
    expect(window.show).toHaveBeenCalledOnce();
    expect(window.focus).toHaveBeenCalledOnce();
    expect(window.restore).not.toHaveBeenCalled();
  });

  describe('hidden launch', () => {
    const order: string[] = [];
    const named = (name: string): BrowserWindow => {
      const window = fakeWindow();
      vi.mocked(window.show).mockImplementation(() => void order.push(`show:${name}`));
      vi.mocked(window.showInactive).mockImplementation(() => {
        order.push(`showInactive:${name}`);
        // The registry counts every shown window as the most recent one.
        mocks.getMostRecentWindow.mockReturnValue(window);
      });
      vi.mocked(window.focus).mockImplementation(() => void order.push(`focus:${name}`));
      return window;
    };

    it('reveals every held window on the first click and brings the front one forward', () => {
      order.length = 0;
      const front = named('0');
      const second = named('2');
      mocks.getMostRecentWindow.mockReturnValue(front);
      holdWindows(asType<IAccountWindowManager>({ getAllWindows: () => [front, second] }));
      finishHiddenStartup();

      onDockActivate();
      expect(order).toEqual(['showInactive:2', 'show:0', 'focus:0']);

      mocks.getMostRecentWindow.mockReturnValue(front);
      onDockActivate();
      expect(order).toEqual(['showInactive:2', 'show:0', 'focus:0', 'show:0', 'focus:0']);
    });

    it('ignores the activate event macOS sends for the launch itself', () => {
      order.length = 0;
      const front = named('0');
      mocks.getMostRecentWindow.mockReturnValue(front);
      holdWindows(asType<IAccountWindowManager>({ getAllWindows: () => [front, named('2')] }));

      onDockActivate();
      expect(order).toEqual([]);

      finishHiddenStartup();
      onDockActivate();
      expect(order).toEqual(['showInactive:2', 'show:0', 'focus:0']);
    });
  });
});

describe('restoreParkedAccounts', () => {
  interface Setup {
    /** Accounts without a window. */
    parked: number[];
    live?: Record<number, BrowserWindow>;
    /** Accounts whose window cannot be created. */
    failing?: Set<number>;
    /** WebContentsView backend: every account shares this window, parked or not. */
    host?: BrowserWindow;
  }

  const order: string[] = [];

  function setUp({ parked, live = {}, failing = new Set(), host }: Setup) {
    const waiting = new Set(parked);
    const hydrateAccount = vi.fn((index: number): BrowserWindow | null => {
      if (failing.has(index)) {
        throw new Error('failed to load https://chat.google.com/u/2/room/secret-room');
      }
      waiting.delete(index);
      const window = fakeWindow();
      vi.mocked(window.showInactive).mockImplementation(() => {
        order.push(`showInactive:${index}`);
        // A test double of the worst case: every shown window becomes the most recent one.
        mocks.getMostRecentWindow.mockReturnValue(window);
      });
      vi.mocked(window.show).mockImplementation(() => void order.push(`show:${index}`));
      vi.mocked(window.focus).mockImplementation(() => void order.push(`focus:${index}`));
      return window;
    });
    mocks.manager = asType<IAccountWindowManager>({
      listAccountIndices: () => [...parked, ...Object.keys(live).map(Number)].sort((a, b) => a - b),
      isDehydrated: (index: number) => waiting.has(index),
      getAccountWindow: (index: number) => host ?? live[index] ?? null,
      getMostRecentWindow: () => mocks.getMostRecentWindow(),
      hydrateAccount,
    });
    return hydrateAccount;
  }

  function frontWindow(state: { minimized?: boolean; visible?: boolean } = {}): BrowserWindow {
    const window = fakeWindow(state);
    vi.mocked(window.moveTop).mockImplementation(() => void order.push('moveTop:front'));
    return window;
  }

  beforeEach(() => {
    order.length = 0;
    mocks.warn.mockClear();
    mocks.manager = null;
    mocks.getFocusedWindow.mockReset();
    mocks.getFocusedWindow.mockReturnValue(null);
    mocks.getMostRecentWindow.mockReset();
    mocks.getMostRecentWindow.mockReturnValue(null);
  });

  it('is the did-become-active listener registered by the main entry', () => {
    const source = readFileSync(path.join(process.cwd(), 'src/main/index.ts'), 'utf8');
    expect(source).toMatch(/app\.on\(\s*'did-become-active'\s*,\s*restoreParkedAccounts\s*\)/);
  });

  it('brings every parked account back behind the window in use, also with a gap in the numbers', () => {
    const front = frontWindow();
    mocks.getFocusedWindow.mockReturnValue(front);
    const hydrateAccount = setUp({ parked: [1, 4], live: { 0: front } });

    restoreParkedAccounts();
    expect(order).toEqual(['showInactive:1', 'showInactive:4', 'moveTop:front']);
    expect(front.show).not.toHaveBeenCalled();
    expect(front.focus).not.toHaveBeenCalled();

    // Nothing is parked any more, so the next activation does nothing.
    restoreParkedAccounts();
    expect(hydrateAccount).toHaveBeenCalledTimes(2);
    expect(order).toHaveLength(3);
  });

  it('keeps the last used window on top while macOS has not focused one yet', () => {
    const front = frontWindow();
    mocks.getMostRecentWindow.mockReturnValue(front);
    setUp({ parked: [1, 2], live: { 0: front } });
    restoreParkedAccounts();
    expect(order).toEqual(['showInactive:1', 'showInactive:2', 'moveTop:front']);
  });

  it.each([{ minimized: true }, { visible: false }])(
    'does not bring up a window in use that is out of sight: %o',
    (state) => {
      const front = frontWindow(state);
      mocks.getMostRecentWindow.mockReturnValue(front);
      setUp({ parked: [1], live: { 0: front } });
      restoreParkedAccounts();
      expect(order).toEqual(['showInactive:1']);
      expect(front.restore).not.toHaveBeenCalled();
    }
  );

  it('leaves accounts alone that are not parked', () => {
    const front = frontWindow();
    const minimized = fakeWindow({ minimized: true });
    mocks.getFocusedWindow.mockReturnValue(front);
    const hydrateAccount = setUp({ parked: [], live: { 0: front, 1: minimized } });
    restoreParkedAccounts();
    expect(hydrateAccount).not.toHaveBeenCalled();
    expect(order).toEqual([]);
    expect(minimized.restore).not.toHaveBeenCalled();
    expect(minimized.showInactive).not.toHaveBeenCalled();
  });

  it('keeps an account parked that cannot be restored, and tries it again next time', () => {
    const front = frontWindow();
    mocks.getFocusedWindow.mockReturnValue(front);
    const failing = new Set([2]);
    setUp({ parked: [1, 2, 3], live: { 0: front }, failing });

    restoreParkedAccounts();
    expect(order).toEqual(['showInactive:1', 'showInactive:3', 'moveTop:front']);
    expect(mocks.warn).toHaveBeenCalledTimes(1);
    const entry = JSON.stringify(mocks.warn.mock.calls);
    expect(entry).toContain('account 2');
    expect(entry).not.toMatch(/chat\.google\.com|secret-room/);

    failing.clear();
    restoreParkedAccounts();
    expect(order.slice(3)).toEqual(['showInactive:2', 'moveTop:front']);
  });

  it('changes nothing for WebContentsView accounts, which keep their page in the shared window', () => {
    const host = frontWindow();
    mocks.getFocusedWindow.mockReturnValue(host);
    const hydrateAccount = setUp({ parked: [1, 2], live: { 0: host }, host });
    restoreParkedAccounts();
    expect(hydrateAccount).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  it('does nothing before the account manager exists', () => {
    expect(() => restoreParkedAccounts()).not.toThrow();
    expect(mocks.warn).not.toHaveBeenCalled();
  });
});
