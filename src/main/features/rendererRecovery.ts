/**
 * Renderer recovery — brings crashed and frozen account pages back.
 *
 * A page whose process died is reloaded on its own, three times within ten minutes at most. After
 * that, and for a page that hangs, the user is asked on the window of that account. The question
 * waits while the account is out of sight. A frozen page is never ended without an answer, because
 * it may hold an unsent message or a call.
 */
import { dialog } from 'electron';
import type { BrowserWindow, MessageBoxOptions, RenderProcessGoneDetails } from 'electron';
import log from 'electron-log';
import { sanitizeLogError } from '../../shared/logSanitizer.js';
import type { AccountIndex } from '../../shared/types/branded.js';
import type { IAccountWindowManager } from '../../shared/types/window.js';
import {
  onAccountResourceStateChanged,
  onAccountWebContentsCreated,
} from '../utils/account/accountWebContentsHooks.js';
import type {
  AccountResourceState,
  AccountWcListener,
} from '../utils/account/accountWebContentsHooks.js';
import { cancelTrackedTimeout, createTrackedTimeout } from '../utils/lifecycle/resourceCleanup.js';
import { formatAccountNotificationLabel } from '../utils/platform/accountNotificationIdentity.js';

/** Wait before the first, second and third automatic reload. There is no fourth. */
const RELOAD_DELAYS_MS = [0, 5_000, 30_000] as const;
const RELOAD_WINDOW_MS = 10 * 60 * 1_000;

type Question = 'crashed' | 'frozen';

const QUESTIONS: Record<
  Question,
  { problem: string; reloadButton: number; options: Omit<MessageBoxOptions, 'message'> }
> = {
  crashed: {
    problem: 'keeps crashing',
    reloadButton: 0,
    options: {
      detail: 'GogChat has reloaded the page three times and has stopped trying.',
      buttons: ['Reload', 'Not Now'],
      defaultId: 0,
      cancelId: 1,
    },
  },
  frozen: {
    problem: 'is not responding',
    reloadButton: 1,
    options: {
      detail: 'Reloading ends the page. An unsent message or a call in progress is lost.',
      buttons: ['Wait', 'Reload'],
      defaultId: 0,
      cancelId: 0,
    },
  },
};

/**
 * Times of the automatic reloads. Kept by account and not by page, because an account that was
 * parked comes back with a new page.
 */
const automaticReloads = new Map<AccountIndex, number[]>();

let detach: (() => void) | null = null;

function watchPage(
  manager: IAccountWindowManager,
  { accountIndex, webContents, backend }: Parameters<AccountWcListener>[0]
): () => void {
  const prefix = `[RendererRecovery] Account ${accountIndex} (${backend})`;
  const host = manager.getAccountWindow(accountIndex);
  let reloadTimer: NodeJS.Timeout | null = null;
  /** What to ask. Stays set while the prompt is open or waits for the account to be shown. */
  let question: Question | null = null;
  let prompt: AbortController | null = null;
  let isEndedOnRequest = false;
  let isParked = false;

  const closePrompt = (): void => {
    prompt?.abort();
    prompt = null;
  };

  const dropPending = (): void => {
    if (reloadTimer) cancelTrackedTimeout(reloadTimer);
    reloadTimer = null;
    question = null;
    closePrompt();
  };

  const reloadAfter = (delay: number, onReload?: () => void): void => {
    reloadTimer = createTrackedTimeout(
      () => {
        reloadTimer = null;
        if (webContents.isDestroyed()) return;
        onReload?.();
        webContents.reload();
      },
      delay,
      `rendererRecovery-account-${accountIndex}`
    );
  };

  const answer = (asked: Question): void => {
    log.info(`${prefix}: reload requested (${asked})`);
    if (asked === 'crashed') {
      reloadAfter(0);
      return;
    }
    // The page loads again once its process is gone, see onGone.
    isEndedOnRequest = true;
    webContents.forcefullyCrashRenderer();
  };

  /** The window to ask on, or null while the account is out of sight. */
  const findWindow = (): BrowserWindow | null => {
    const window = manager.getAccountWindow(accountIndex);
    if (!window || window.isDestroyed() || !window.isVisible()) return null;
    return manager.isAccountVisible(accountIndex) ? window : null;
  };

  const ask = (): void => {
    if (!question || prompt) return;
    const window = findWindow();
    if (!window) return;

    const asked = question;
    const { problem, reloadButton, options } = QUESTIONS[asked];
    const controller = new AbortController();
    prompt = controller;
    dialog
      .showMessageBox(window, {
        ...options,
        type: 'warning',
        message: `${formatAccountNotificationLabel(accountIndex)} ${problem}`,
        noLink: true,
        signal: controller.signal,
      })
      .then(
        ({ response }) => {
          // Closed by this module. Electron reports that like a cancelled prompt.
          if (controller.signal.aborted) return;
          prompt = null;
          // Hiding a window cancels its prompt. The question then waits for the next show.
          if (response !== reloadButton && !findWindow()) return;
          question = null;
          if (response === reloadButton) answer(asked);
        },
        (error: unknown) => {
          log.error(`${prefix}: prompt failed (${asked})`, sanitizeLogError(error));
          if (prompt !== controller) return;
          prompt = null;
          question = null;
        }
      );
  };

  const recover = (reason: string): void => {
    const now = Date.now();
    const recent = (automaticReloads.get(accountIndex) ?? []).filter(
      (time) => now - time < RELOAD_WINDOW_MS
    );
    const delay = RELOAD_DELAYS_MS[recent.length];
    if (delay === undefined) {
      log.error(`${prefix}: page process gone (${reason}), no automatic reload left`);
      question = 'crashed';
      ask();
      return;
    }
    log.warn(
      `${prefix}: page process gone (${reason}), reload ${recent.length + 1} of ${RELOAD_DELAYS_MS.length} in ${delay} ms`
    );
    reloadAfter(delay, () => {
      automaticReloads.set(accountIndex, [...recent, Date.now()]);
    });
  };

  const onGone = (_event: unknown, { reason }: RenderProcessGoneDetails): void => {
    const wasEndedOnRequest = isEndedOnRequest;
    isEndedOnRequest = false;
    dropPending();
    if (wasEndedOnRequest) reloadAfter(0);
    else if (reason !== 'clean-exit') recover(reason);
  };

  const onUnresponsive = (): void => {
    if (question || isEndedOnRequest) return;
    log.warn(`${prefix}: page is unresponsive`);
    question = 'frozen';
    ask();
  };

  const onResponsive = (): void => {
    if (question !== 'frozen') return;
    log.info(`${prefix}: page responds again`);
    dropPending();
  };

  const onStateChanged = (changed: AccountIndex, state: AccountResourceState): void => {
    if (changed !== accountIndex) return;
    if (state === 'dehydrated-parked') {
      isParked = true;
      dropPending();
    } else if (state === 'hidden-live') {
      closePrompt();
    } else {
      // Parking dropped what was pending, so a page that is still crashed needs a new start.
      if (isParked && !reloadTimer && !question && webContents.isCrashed()) recover('while parked');
      isParked = false;
      ask();
    }
  };

  webContents.on('render-process-gone', onGone);
  webContents.on('unresponsive', onUnresponsive);
  webContents.on('responsive', onResponsive);
  // A page that the user reloaded has nothing left to recover.
  webContents.on('did-navigate', dropPending);
  host?.on('show', ask);
  host?.on('restore', ask);
  const offStateChanged = onAccountResourceStateChanged(onStateChanged);

  if (webContents.isCrashed()) recover('before recovery was ready');

  return () => {
    offStateChanged();
    dropPending();
    if (!webContents.isDestroyed()) {
      webContents.removeListener('render-process-gone', onGone);
      webContents.removeListener('unresponsive', onUnresponsive);
      webContents.removeListener('responsive', onResponsive);
      webContents.removeListener('did-navigate', dropPending);
    }
    if (host && !host.isDestroyed()) {
      host.removeListener('show', ask);
      host.removeListener('restore', ask);
    }
  };
}

export default (manager: IAccountWindowManager): void => {
  detach?.();
  detach = onAccountWebContentsCreated((page) => watchPage(manager, page));
};

/** Drop every pending reload and prompt. Runs at the start of the shutdown. */
export function cleanupRendererRecovery(): void {
  detach?.();
  detach = null;
}
