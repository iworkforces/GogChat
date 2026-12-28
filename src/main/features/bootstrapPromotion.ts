/**
 * Bootstrap Promotion Feature
 *
 * Detects when an account completes a sign-in and promotes a bootstrap account
 * to a real authenticated session.
 *
 * Without a saved session, Google serves a login or landing page. `watchSignIn`
 * waits for the page that ends the login: Chat with a successful status
 * (`isFinishedSignIn`), in the window of the account or in a popup that the login
 * has opened. After a login in a popup, the window of the account loads Chat and
 * the popup is closed.
 *
 * It covers every account page, also one that is restored at launch or created
 * for a link, because any of them can have lost its session. For that it has to
 * run before account 0 is created. When a page leaves Chat for another web page
 * later on, the session has ended, and the watch starts over.
 */

import { isChatUrl } from '../../shared/urlValidators.js';
import { onAccountWebContentsCreated } from '../utils/account/accountWebContentsHooks.js';
import { isSignInPending, watchSignIn } from '../utils/account/bootstrapWatcher.js';

/** Returns a function that ends the subscription and every watcher. */
export default function init(): () => void {
  return onAccountWebContentsCreated(({ accountIndex, webContents }) => {
    let stopWatching = watchSignIn(accountIndex);
    const onNavigate = (_event: unknown, url: string): void => {
      if (url.startsWith('https://') && !isChatUrl(url) && !isSignInPending(accountIndex)) {
        stopWatching = watchSignIn(accountIndex);
      }
    };
    webContents.on('did-navigate', onNavigate);
    return () => {
      stopWatching();
      if (!webContents.isDestroyed()) webContents.removeListener('did-navigate', onNavigate);
    };
  });
}
