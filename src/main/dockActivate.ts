import { BrowserWindow } from 'electron';
import log from 'electron-log';
import { sanitizeLogError } from '../shared/logSanitizer.js';
import {
  getMostRecentWindow,
  peekAccountWindowManager,
} from './utils/account/accountWindowManager.js';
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

/**
 * Handler registered on `app` `did-become-active` from the main entry. It also runs for a second
 * launch, because that event exists only on macOS.
 * Recreates the window of every parked account behind the window the user returns to. An account
 * that cannot be restored stays parked until the next time.
 */
export function restoreParkedAccounts(): void {
  const manager = peekAccountWindowManager();
  // A parked WebContentsView account keeps its page in the shared window and has nothing to restore.
  const parked = manager
    ?.listAccountIndices()
    .filter((index) => manager.isDehydrated(index) && !manager.getAccountWindow(index));
  if (!manager || !parked?.length) return;

  // Read before the first window appears.
  const front = BrowserWindow.getFocusedWindow() ?? manager.getMostRecentWindow();
  for (const index of parked) {
    try {
      manager.hydrateAccount(index)?.showInactive();
    } catch (error: unknown) {
      log.warn(`[Main] Could not restore parked account ${index}:`, sanitizeLogError(error));
    }
  }
  // showInactive() leaves the focus alone but puts a window above all others.
  if (front && !front.isDestroyed() && front.isVisible() && !front.isMinimized()) front.moveTop();
}
