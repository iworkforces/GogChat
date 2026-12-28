/**
 * Bootstrap Promotion Feature
 *
 * Detects when a bootstrap account window completes first-time authentication
 * and promotes it to a real authenticated session.
 *
 * On cold start without a saved session, Google serves a login or landing page
 * in the bootstrap window. `watchBootstrapAccount` waits for the page that ends
 * the login: Chat with a successful status (`isFinishedSignIn`), in the window
 * of the account or in a popup that the login has opened. It then promotes the
 * account and removes its listeners. After a login in a popup, the window of the
 * account loads Chat and the popup is closed.
 *
 * `init()` is called once and attaches watchers for every account currently
 * registered as bootstrap (account-0, account-1, …).
 *
 * Callers that need one account attach `watchBootstrapAccount` from
 * `../utils/account/bootstrapWatcher.js` directly.
 */

import log from 'electron-log';
import { sanitizeLogError } from '../../shared/logSanitizer.js';
import { getAccountWindowManager } from '../utils/account/accountWindowManager.js';
import { watchBootstrapAccount } from '../utils/account/bootstrapWatcher.js';

// ─── feature init ─────────────────────────────────────────────────────────────

export default function init(): void {
  try {
    const mgr = getAccountWindowManager();
    const bootstrapIndices = mgr.getBootstrapAccounts();

    if (bootstrapIndices.length === 0) {
      log.debug('[BootstrapPromotion] No bootstrap accounts — skipping');
      return;
    }

    for (const idx of bootstrapIndices) {
      watchBootstrapAccount(idx);
    }

    log.info(
      `[BootstrapPromotion] Feature initialized; watching accounts: ${bootstrapIndices.join(', ')}`
    );
  } catch (error: unknown) {
    log.error('[BootstrapPromotion] Failed to initialize:', sanitizeLogError(error));
  }
}
