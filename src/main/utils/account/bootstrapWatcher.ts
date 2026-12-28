/**
 * Bootstrap Watcher Utility
 *
 * Watches the page of an account until a sign-in has finished.
 * bootstrapPromotion.ts starts it for every new account page and again when a page
 * leaves Chat. deepLinkHandler.ts asks whether a sign-in is still going on.
 */

import type { BrowserWindow, WebContents } from 'electron';
import log from 'electron-log';
import { sanitizeLogError } from '../../../shared/logSanitizer.js';
import { isFinishedSignIn } from '../../../shared/urlValidators.js';
import { getAccountWindowManager } from './accountWindowManager.js';
import { loadAccountURL } from './accountNavigation.js';
import type { AccountIndex } from '../../../shared/types/branded.js';

// ─── module-level cleanup refs ────────────────────────────────────────────────

/** One cleanup function per account that is being watched. */
const cleanupByAccount = new Map<AccountIndex, () => void>();

// ─── helpers ──────────────────────────────────────────────────────────────────

/**
 * Call `onSignedIn` for each main-frame navigation of `wc` that ends the login.
 * Returns a function that removes the listener.
 */
function watchForSignIn(wc: WebContents, onSignedIn: (url: string) => void): () => void {
  const handler = (_event: Electron.Event, url: string, httpStatus: number): void => {
    if (isFinishedSignIn(url, httpStatus)) onSignedIn(url);
  };
  wc.on('did-navigate', handler);
  return () => {
    removeSafely(wc, () => wc.removeListener('did-navigate', handler));
  };
}

function removeSafely(target: { isDestroyed: () => boolean }, remove: () => void): void {
  try {
    if (!target.isDestroyed()) remove();
  } catch {
    // Already garbage-collected in some edge cases: its listeners are gone too.
  }
}

// ─── per-account watcher ──────────────────────────────────────────────────────

/** True while the page of this account has yet to show Chat, so a login may be going on in it. */
export function isSignInPending(accountIndex: AccountIndex): boolean {
  return cleanupByAccount.has(accountIndex);
}

/**
 * Watch an account until a sign-in has finished, in its own page or in any popup the login opens.
 * For an account that is signed in already, that is its next Chat page. Every listener is
 * removed then, or when the window closes. A bootstrap account is promoted as well.
 *
 * No-op if the account has no live page. Returns a function that removes all listeners early
 * (idempotent); `cleanupBootstrapPromotion` reaches it too.
 */
export function watchSignIn(accountIndex: AccountIndex): () => void {
  const mgr = getAccountWindowManager();

  const noop = () => {
    /* intentional no-op */
  };

  const accountWc = mgr.getAccountWebContents(accountIndex);
  if (!accountWc || accountWc.isDestroyed()) {
    log.warn(`[BootstrapPromotion] Account-${accountIndex} WebContents not found — skipping`);
    return noop;
  }

  // Host/window for close cleanup (BW account window or WCV host).
  const win = mgr.getAccountWindow(accountIndex);

  log.info(`[BootstrapPromotion] Watching account-${accountIndex} for authentication`);

  const detachers = new Set<() => void>();
  const detachAll = (): void => {
    for (const detach of detachers) detach();
    detachers.clear();
    if (cleanupByAccount.get(accountIndex) === fullCleanup) cleanupByAccount.delete(accountIndex);
  };
  const finish = (): void => {
    detachAll();
    if (mgr.isBootstrap(accountIndex)) {
      mgr.promoteBootstrap(accountIndex);
    }
  };

  // ── Path A: the login ends in the account's own page ───────────────────────
  detachers.add(
    watchForSignIn(accountWc, () => {
      log.info(`[BootstrapPromotion] Account-${accountIndex} authenticated in main window`);
      finish();
    })
  );

  // ── Path B: the login ends in a popup ──────────────────────────────────────
  const onPopup = (popup: BrowserWindow): void => {
    log.debug(
      `[BootstrapPromotion] Account-${accountIndex} child window created — watching for auth redirect`
    );
    const detachPage = watchForSignIn(popup.webContents, (url) => {
      log.info(`[BootstrapPromotion] Account-${accountIndex} authenticated via child window`);
      finish();
      // False while the account's own page is still on a Google login page. The user needs the
      // popup then.
      if (loadAccountURL(mgr, accountIndex, url) && !popup.isDestroyed()) {
        log.debug(
          `[BootstrapPromotion] Closing account-${accountIndex} child auth window after promotion`
        );
        popup.destroy();
      }
    });
    const onClosed = (): void => {
      detachPage();
      detachers.delete(detachPopup);
    };
    const detachPopup = (): void => {
      detachPage();
      removeSafely(popup, () => popup.removeListener('closed', onClosed));
    };
    popup.once('closed', onClosed);
    detachers.add(detachPopup);
  };
  accountWc.on('did-create-window', onPopup);
  detachers.add(() => {
    removeSafely(accountWc, () => accountWc.removeListener('did-create-window', onPopup));
  });

  // Also self-clean if the account window/host is closed before auth completes.
  if (win && !win.isDestroyed()) {
    const onClosed = (): void => {
      detachAll();
      log.debug(`[BootstrapPromotion] Account-${accountIndex} window closed — listeners removed`);
    };
    win.once('closed', onClosed);
    detachers.add(() => {
      removeSafely(win, () => win.removeListener('closed', onClosed));
    });
  }

  function fullCleanup(): void {
    detachAll();
    log.debug(
      `[BootstrapPromotion] Cleaned up bootstrap promotion listeners for account-${accountIndex}`
    );
  }

  cleanupByAccount.get(accountIndex)?.();
  cleanupByAccount.set(accountIndex, fullCleanup);
  return fullCleanup;
}

// ─── cleanup export ───────────────────────────────────────────────────────────

/**
 * Explicitly remove all listeners attached by this module. For tests: in the app, the teardown of
 * each account page ends its watcher.
 */
export function cleanupBootstrapPromotion(): void {
  try {
    for (const cleanup of [...cleanupByAccount.values()]) cleanup();
    log.debug('[BootstrapPromotion] Cleanup complete');
  } catch (error: unknown) {
    log.error('[BootstrapPromotion] Failed to cleanup:', sanitizeLogError(error));
  }
}
