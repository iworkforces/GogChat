import type { BrowserWindow } from 'electron';
import { getMostRecentWindow } from './utils/account/accountWindowManager.js';
import { isHiddenStartup, revealHeldWindows } from './utils/account/startupReveal.js';

let mainWindowGetter: () => BrowserWindow | null = () => null;

/** Installed by the main entry so Dock activate can read its window reference. */
export function setDockActivateMainWindowGetter(getter: () => BrowserWindow | null): void {
  mainWindowGetter = getter;
}

/**
 * Handler registered on `app` `activate` from the main entry.
 * Shows the existing window. Does not create a window.
 * After a hidden launch the first click also shows the other account windows.
 */
export function onDockActivate(): void {
  if (isHiddenStartup()) return;
  const windowToShow = getMostRecentWindow() ?? mainWindowGetter();
  if (!windowToShow || windowToShow.isDestroyed()) {
    return;
  }
  revealHeldWindows(windowToShow);
  if (windowToShow.isMinimized()) {
    windowToShow.restore();
  }
  windowToShow.show();
  windowToShow.focus();
}
