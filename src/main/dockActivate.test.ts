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
}));

vi.mock('./utils/account/accountWindowManager.js', () => ({
  getMostRecentWindow: () => mocks.getMostRecentWindow(),
}));

import { onDockActivate, setDockActivateMainWindowGetter } from './dockActivate.js';
import { finishHiddenStartup, holdWindows } from './utils/account/startupReveal.js';

function fakeWindow(state: { minimized?: boolean; destroyed?: boolean } = {}): BrowserWindow {
  return asType<BrowserWindow>({
    isMinimized: vi.fn(() => state.minimized === true),
    isDestroyed: vi.fn(() => state.destroyed === true),
    restore: vi.fn(),
    show: vi.fn(),
    showInactive: vi.fn(),
    focus: vi.fn(),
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
