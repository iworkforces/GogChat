import type { BrowserWindow, IpcMainEvent, WebContents } from 'electron';
import { Notification, app, net } from 'electron';
import path from 'path';
import { pathToFileURL } from 'node:url';
import log from 'electron-log';
import { IPC_CHANNELS, TIMING } from '../../shared/constants.js';
import { validateOnlineCheckRequest } from '../../shared/dataValidators.js';
import { sanitizeLogError } from '../../shared/logSanitizer.js';
import type { OnlineProbeResult, OnlineStatusData } from '../../shared/types/domain.js';
import { defineIPC } from '../utils/ipc/defineIPC.js';
import { createTrackedTimeout, cancelTrackedTimeout } from '../utils/lifecycle/resourceCleanup.js';
import { getIconCache } from '../utils/platform/iconCache.js';
import type { IAccountWindowManager } from '../../shared/types/window.js';
import type { AccountIndex } from '../../shared/types/branded.js';
import { loadAccountURLAndWait } from '../utils/account/accountNavigation.js';
import { onAccountWebContentsCreated } from '../utils/account/accountWebContentsHooks.js';
import type { FailedLoad } from '../utils/account/failedLoads.js';

let checkIfOnlineCleanup: (() => void) | null = null;

/** Min gap between generate_204 fetches per sender. Applied after supersession. */
export const ONLINE_FETCH_MIN_INTERVAL_MS = 1_000;

interface ActiveOnlineProbe {
  attemptId: string;
  generation: number;
  controller: AbortController;
  sender: WebContents;
  onDestroyed: () => void;
  coalesceTimer: NodeJS.Timeout | null;
}

/** At most one in-flight probe per sender. Different senders stay independent. */
const activeProbes = new Map<number, ActiveOnlineProbe>();
const lastFetchStartedAt = new Map<number, number>();
let nextProbeGeneration = 1;

function clearCoalesceTimer(probe: ActiveOnlineProbe): void {
  if (probe.coalesceTimer === null) {
    return;
  }
  cancelTrackedTimeout(probe.coalesceTimer);
  probe.coalesceTimer = null;
}

function abortActiveProbe(senderId: number, clearFetchGate = false): void {
  const existing = activeProbes.get(senderId);
  if (existing) {
    clearCoalesceTimer(existing);
    existing.controller.abort();
    try {
      existing.sender.removeListener('destroyed', existing.onDestroyed);
    } catch {
      // Sender may already be gone.
    }
    activeProbes.delete(senderId);
  }
  if (clearFetchGate) {
    lastFetchStartedAt.delete(senderId);
  }
}

function abortAllProbes(): void {
  for (const senderId of activeProbes.keys()) {
    abortActiveProbe(senderId, true);
  }
  lastFetchStartedAt.clear();
}

function senderIsGone(sender: WebContents): boolean {
  try {
    return sender.isDestroyed();
  } catch {
    return true;
  }
}

/** External cancellation is not a probe outcome: callers drop it silently. */
type ProbeSettlement = OnlineProbeResult | { readonly outcome: 'cancelled' };

const CANCELLED: ProbeSettlement = { outcome: 'cancelled' };

/** Only a real 3xx-5xx status is reportable; anything else (e.g. 0) is a failed request. */
function isHttpErrorStatus(status: unknown): status is number {
  return typeof status === 'number' && Number.isInteger(status) && status >= 300 && status <= 599;
}

/**
 * Probe internet connectivity through Chromium's network stack, so the check takes the
 * same route (system proxy included) as the pages it stands for.
 * Uses Google's generate_204 endpoint which is designed for connectivity checks.
 * Success stays `response.ok`; the probe's own deadline is `timeout`; an abort of
 * `externalSignal` settles as `cancelled`.
 */
const probeOnline = async (
  timeout: number,
  externalSignal: AbortSignal
): Promise<ProbeSettlement> => {
  const controller = new AbortController();
  let deadlineElapsed = false;
  const timeoutId = setTimeout(() => {
    deadlineElapsed = true;
    controller.abort();
  }, timeout);
  const onExternalAbort = (): void => {
    controller.abort();
  };

  if (externalSignal.aborted) {
    clearTimeout(timeoutId);
    return CANCELLED;
  }
  externalSignal.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const response = await net.fetch('https://www.google.com/generate_204', {
      method: 'HEAD',
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
    });
    if (externalSignal.aborted) {
      return CANCELLED;
    }
    if (deadlineElapsed) {
      return { outcome: 'timeout' };
    }
    if (response.ok) {
      return { outcome: 'online' };
    }
    return isHttpErrorStatus(response.status)
      ? { outcome: 'http-error', httpStatus: response.status }
      : { outcome: 'network-error' };
  } catch {
    if (externalSignal.aborted) {
      return CANCELLED;
    }
    const settlement: ProbeSettlement = deadlineElapsed
      ? { outcome: 'timeout' }
      : { outcome: 'network-error' };
    log.warn(`[Connectivity] Probe failed: ${settlement.outcome}`);
    return settlement;
  } finally {
    clearTimeout(timeoutId);
    externalSignal.removeEventListener('abort', onExternalAbort);
  }
};

function replyIfCurrent(
  event: IpcMainEvent,
  sender: WebContents,
  senderId: number,
  generation: number,
  status: OnlineStatusData,
  controller: AbortController
): void {
  if (controller.signal.aborted) {
    return;
  }
  const current = activeProbes.get(senderId);
  if (!current || current.generation !== generation) {
    return;
  }
  try {
    if (senderIsGone(sender)) {
      return;
    }
    event.reply(IPC_CHANNELS.ONLINE_STATUS, status);
  } catch {
    // Send raced a destroy between the liveness check and reply.
  }
}

function beginProbeFetch(
  event: IpcMainEvent,
  sender: WebContents,
  senderId: number,
  probe: ActiveOnlineProbe
): void {
  const { attemptId, generation, controller } = probe;
  lastFetchStartedAt.set(senderId, Date.now());

  void (async () => {
    try {
      log.debug('[Connectivity] Checking online status...');
      const settlement = await probeOnline(TIMING.CONNECTIVITY_CHECK, controller.signal);
      if (settlement.outcome === 'cancelled') {
        return;
      }
      replyIfCurrent(event, sender, senderId, generation, { attemptId, ...settlement }, controller);
      log.debug(`[Connectivity] Online status: ${settlement.outcome}`);
    } catch (error: unknown) {
      log.error('[Connectivity] Failed to handle checkIfOnline:', sanitizeLogError(error));
      replyIfCurrent(
        event,
        sender,
        senderId,
        generation,
        { attemptId, outcome: 'network-error' },
        controller
      );
    } finally {
      const current = activeProbes.get(senderId);
      if (current?.generation === generation) {
        abortActiveProbe(senderId);
      }
    }
  })();
}

function startSenderProbe(attemptId: string, event: IpcMainEvent): void {
  const sender = event.sender;
  if (!sender) {
    return;
  }
  const senderId = sender.id;
  if (typeof senderId !== 'number') {
    return;
  }

  abortActiveProbe(senderId);

  if (senderIsGone(sender)) {
    return;
  }

  const controller = new AbortController();
  const generation = nextProbeGeneration;
  nextProbeGeneration += 1;
  const onDestroyed = (): void => {
    abortActiveProbe(senderId, true);
  };

  try {
    sender.once('destroyed', onDestroyed);
  } catch {
    return;
  }

  const probe: ActiveOnlineProbe = {
    attemptId,
    generation,
    controller,
    sender,
    onDestroyed,
    coalesceTimer: null,
  };
  activeProbes.set(senderId, probe);

  const lastStarted = lastFetchStartedAt.get(senderId);
  const now = Date.now();
  if (lastStarted === undefined || now - lastStarted >= ONLINE_FETCH_MIN_INTERVAL_MS) {
    beginProbeFetch(event, sender, senderId, probe);
    return;
  }

  const waitMs = ONLINE_FETCH_MIN_INTERVAL_MS - (now - lastStarted);
  probe.coalesceTimer = createTrackedTimeout(
    () => {
      probe.coalesceTimer = null;
      const current = activeProbes.get(senderId);
      if (!current || current.generation !== generation) {
        return;
      }
      if (current.controller.signal.aborted || senderIsGone(sender)) {
        return;
      }
      beginProbeFetch(event, sender, senderId, current);
    },
    waitMs,
    `online-probe-coalesce-${senderId}`
  );
}

interface OfflineAccount {
  accountIndex: AccountIndex;
  /** Failures in a row, as the page's address says. */
  failures: number;
  stop: () => void;
}

/** Accounts without a connection, from their first failed load until another page has loaded. */
const offlineAccounts = new Map<WebContents, OfflineAccount>();
/** One for all accounts. It closes when the last of them is back. */
let offlineNotification: Notification | null = null;
let stopWatchingPages: (() => void) | null = null;
/** Chromium's code for a load that something else has replaced. */
const ERR_ABORTED = -3;

const offlinePage = (): string =>
  pathToFileURL(path.join(app.getAppPath(), 'lib/offline/index.html')).href;

/** The number behind the `#` of the offline page, or null for any other page. */
function failuresIn(url: string): number | null {
  const prefix = `${offlinePage()}#`;
  return url.startsWith(prefix) ? Number(url.slice(prefix.length)) : null;
}

/** Follow an account that is on the offline page, until another page has loaded to the end. */
function followOfflineAccount(
  accountIndex: AccountIndex,
  webContents: WebContents,
  failures: number
): void {
  if (offlineAccounts.has(webContents) || webContents.isDestroyed()) return;
  let isAnotherPage = false;
  const onNavigate = (_event: unknown, url: string): void => {
    const failuresNow = failuresIn(url);
    isAnotherPage = failuresNow === null;
    account.failures = failuresNow ?? account.failures;
  };
  const onNavigateInPage = (_event: unknown, url: string): void => {
    account.failures = failuresIn(url) ?? account.failures;
  };
  // The connection can also break after the first part of Chat has arrived.
  const onFail = (...[, code, , , isMainFrame]: [unknown, number, string, string, boolean]) => {
    if (isMainFrame && code !== ERR_ABORTED) isAnotherPage = false;
  };
  const onStop = (): void => {
    if (isAnotherPage) account.stop();
  };
  const account: OfflineAccount = {
    accountIndex,
    failures,
    stop: () => {
      webContents.removeListener('did-navigate', onNavigate);
      webContents.removeListener('did-navigate-in-page', onNavigateInPage);
      webContents.removeListener('did-fail-load', onFail);
      webContents.removeListener('did-stop-loading', onStop);
      webContents.removeListener('destroyed', account.stop);
      offlineAccounts.delete(webContents);
      if (offlineAccounts.size > 0) return;
      offlineNotification?.close();
      offlineNotification = null;
    },
  };
  offlineAccounts.set(webContents, account);
  webContents.on('did-navigate', onNavigate);
  webContents.on('did-navigate-in-page', onNavigateInPage);
  webContents.on('did-fail-load', onFail);
  webContents.on('did-stop-loading', onStop);
  webContents.once('destroyed', account.stop);
}

/** A parked account returns in a new page, on the address that it had. */
function followReturningAccounts(): () => void {
  return onAccountWebContentsCreated(({ accountIndex, webContents }) => {
    const onNavigate = (_event: unknown, url: string): void => {
      const failures = failuresIn(url);
      if (failures !== null) followOfflineAccount(accountIndex, webContents, failures);
    };
    webContents.on('did-navigate', onNavigate);
    return () => webContents.removeListener('did-navigate', onNavigate);
  });
}

/**
 * Put the offline page in the place of an account page that could not be loaded. The number of
 * failures in a row stands behind the `#` of its address. The page adds its own failed checks
 * there, so that its waits keep growing when a check succeeds and Chat fails again.
 */
export async function showOfflinePage(
  manager: IAccountWindowManager,
  { accountIndex, webContents, isCurrent }: FailedLoad
): Promise<void> {
  if (!isCurrent()) return;
  const known = offlineAccounts.get(webContents);
  const failures = (known?.failures ?? 0) + 1;
  const loaded = await loadAccountURLAndWait(manager, accountIndex, `${offlinePage()}#${failures}`);
  // Refused on a Google sign-in page, or replaced by another navigation.
  if (!loaded || known || webContents.isDestroyed()) return;
  followOfflineAccount(accountIndex, webContents, failures);

  if (offlineNotification) return;
  offlineNotification = new Notification({
    title: 'GogChat',
    body: `You are offline.\nCheck your internet connection.`,
    silent: true,
    timeoutType: 'default',
    icon: getIconCache().getIcon('resources/icons/normal/256.png'),
  });
  offlineNotification.on('click', () => {
    const [first] = offlineAccounts.values();
    if (first) manager.focusAccount(first.accountIndex);
  });
  offlineNotification.show();
}

/**
 * Setup IPC handlers for connectivity checks
 */
export default (_window?: BrowserWindow) => {
  stopWatchingPages?.();
  stopWatchingPages = followReturningAccounts();
  // No defineIPC rateLimit: a 1/s cap would drop a replacement before
  // same-sender supersession. Fetch cadence is gated after the handler runs.
  checkIfOnlineCleanup = defineIPC({
    kind: 'on',
    channel: IPC_CHANNELS.CHECK_IF_ONLINE,
    validator: validateOnlineCheckRequest,
    description: 'Connectivity check',
    handler: (data, event) => {
      if (!('reply' in event)) {
        return;
      }
      if (data.operation === 'cancel') {
        const current = activeProbes.get(event.sender.id);
        if (current?.sender === event.sender && current.attemptId === data.attemptId) {
          abortActiveProbe(event.sender.id);
        }
        return;
      }
      startSenderProbe(data.attemptId, event);
    },
  });
};

/**
 * Cleanup function for connectivity handler
 */
export function cleanupConnectivityHandler(): void {
  try {
    log.debug('[Connectivity] Cleaning up connectivity handler');
    abortAllProbes();
    stopWatchingPages?.();
    stopWatchingPages = null;
    for (const account of offlineAccounts.values()) account.stop();
    if (checkIfOnlineCleanup) {
      checkIfOnlineCleanup();
      checkIfOnlineCleanup = null;
    }
    log.info('[Connectivity] Connectivity handler cleaned up');
  } catch (error: unknown) {
    log.error('[Connectivity] Failed to cleanup connectivity handler:', error);
  }
}
