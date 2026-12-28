/**
 * Bootstrap Promotion Feature
 *
 * Detects when an account completes its first sign-in and promotes a bootstrap
 * account to a real authenticated session.
 *
 * Without a saved session, Google serves a login or landing page. `watchFirstSignIn`
 * waits for the page that ends the login: Chat with a successful status
 * (`isFinishedSignIn`), in the window of the account or in a popup that the login
 * has opened. After a login in a popup, the window of the account loads Chat and
 * the popup is closed.
 *
 * It covers every account page, also one that is restored at launch or created
 * for a link, because any of them can have lost its session. For that it has to
 * run before account 0 is created.
 */

import { onAccountWebContentsCreated } from '../utils/account/accountWebContentsHooks.js';
import { watchFirstSignIn } from '../utils/account/bootstrapWatcher.js';

/** Returns a function that ends the subscription and every watcher. */
export default function init(): () => void {
  return onAccountWebContentsCreated(({ accountIndex }) => watchFirstSignIn(accountIndex));
}
