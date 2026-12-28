/**
 * One live native notification and its single settlement.
 *
 * An entry ends exactly once: on a click, when the user or the page closes it, when the OS refuses
 * it, when a newer one takes its tag or its place in the limit, when its account is removed, or at
 * feature cleanup. Its age never ends it, and neither does the end of the page's document, which only
 * detaches the page. Settlement never waits for an OS close callback: state is released first, then
 * the native close is attempted and its failure ignored.
 */

import type { Notification, WebContents } from 'electron';
import log from 'electron-log';
import type { AccountIndex } from '../../../shared/types/branded.js';
import type { NotificationInstanceRef } from '../../../shared/types/domain.js';
import { isStartupAdmissionOpen } from '../lifecycle/startupAdmission.js';
import {
  sendNotificationLifecycleEvent,
  unbindNotificationInstance,
} from './notificationLifecycle.js';

/** Notifications kept across all accounts; the next one closes the oldest. */
const MAX_ACTIVE_NOTIFICATIONS = 64;

export type PageInstance = {
  readonly sender: WebContents;
  readonly senderId: number;
  readonly ref: NotificationInstanceRef;
};

export type Settlement =
  | 'clicked'
  | 'native-close'
  | 'page-close'
  | 'show-failed'
  | 'replaced'
  | 'limit'
  | 'account-removed'
  | 'cleanup';

/**
 * The page hears one terminal close for outcomes it did not cause and that happen while its
 * document is live. A page-initiated close and feature cleanup stay silent.
 */
const NOTIFIES_PAGE = {
  clicked: true,
  'native-close': true,
  'show-failed': true,
  replaced: true,
  limit: true,
  'account-removed': true,
  'page-close': false,
  cleanup: false,
} as const satisfies Record<Settlement, boolean>;

type EntryOptions = {
  readonly notification: Notification;
  readonly trackingKey: string;
  readonly accountIndex: AccountIndex | null;
  readonly page: PageInstance | undefined;
  readonly focus: () => void;
  /** Runs once when the OS did not show the notification. */
  readonly onShowFailed: () => void;
};

export type ActiveEntry = Omit<EntryOptions, 'focus' | 'page'> & {
  /** Cleared when the page's document ends; the notification itself stays. */
  page: PageInstance | undefined;
  detachNative: () => void;
  settled: boolean;
};

const activeNotifications = new Map<string, ActiveEntry>();

function closeNative(notification: Notification, reason: Settlement): void {
  try {
    notification.close();
  } catch (error: unknown) {
    log.warn('[NativeNotification] Native close failed during', reason, error);
  }
}

/** End an entry exactly once; a close() that throws, stays silent, or emits synchronously is safe. */
export function settleEntry(entry: ActiveEntry, reason: Settlement): void {
  if (entry.settled) {
    return;
  }
  entry.settled = true;
  entry.detachNative();
  if (activeNotifications.get(entry.trackingKey) === entry) {
    activeNotifications.delete(entry.trackingKey);
  }
  const { page } = entry;
  if (page) {
    unbindNotificationInstance(page.senderId, page.ref);
  }
  if (reason === 'show-failed') {
    entry.onShowFailed();
  }
  if (reason !== 'native-close') {
    closeNative(entry.notification, reason);
  }
  if (page && NOTIFIES_PAGE[reason]) {
    sendNotificationLifecycleEvent(page.sender, page.ref, 'close');
  }
}

/** Tell the page a show that never reached the OS has ended (not that anything was displayed). */
export function announceUnshown(page: PageInstance | undefined): void {
  if (page) {
    sendNotificationLifecycleEvent(page.sender, page.ref, 'close');
  }
}

/** Wire the native click, close and failure events to a new entry. A click ends the entry. */
export function createEntry({ focus, ...options }: EntryOptions): ActiveEntry {
  const { notification } = options;
  const entry: ActiveEntry = { ...options, detachNative: () => {}, settled: false };
  const onClick = (): void => {
    if (!isStartupAdmissionOpen() || entry.settled) {
      return;
    }
    try {
      focus();
      if (entry.page) {
        sendNotificationLifecycleEvent(entry.page.sender, entry.page.ref, 'click');
      }
    } catch (error: unknown) {
      log.error('[NativeNotification] Failed to handle notification click:', error);
    }
    settleEntry(entry, 'clicked');
  };
  const onClose = (): void => {
    settleEntry(entry, 'native-close');
    log.debug('[NativeNotification] Notification closed');
  };
  // The error text can quote the notification, so only the fact is logged.
  const onFailed = (): void => {
    if (entry.settled) {
      return;
    }
    log.warn(
      '[NativeNotification] The system refused a notification, account=',
      entry.accountIndex ?? 'unknown'
    );
    settleEntry(entry, 'show-failed');
  };
  notification.on('click', onClick);
  notification.on('close', onClose);
  notification.on('failed', onFailed);
  entry.detachNative = () => {
    notification.removeListener('click', onClick);
    notification.removeListener('close', onClose);
    notification.removeListener('failed', onFailed);
  };
  return entry;
}

/**
 * Make `entry` the live notification for its tag, replacing any earlier one with the same tag, and
 * close the oldest notification when there is no room left.
 */
export function trackEntry(entry: ActiveEntry): void {
  const existing = activeNotifications.get(entry.trackingKey);
  if (existing) {
    settleEntry(existing, 'replaced');
  }
  const [oldest] = activeNotifications.values();
  if (oldest && activeNotifications.size >= MAX_ACTIVE_NOTIFICATIONS) {
    settleEntry(oldest, 'limit');
  }
  activeNotifications.set(entry.trackingKey, entry);
}

/** End every notification of an account that no longer exists. */
export function settleAccountEntries(accountIndex: AccountIndex): void {
  for (const entry of activeNotifications.values()) {
    if (entry.accountIndex === accountIndex) {
      settleEntry(entry, 'account-removed');
    }
  }
}

/** Feature cleanup: settle everything silently. */
export function settleAllEntries(): void {
  for (const entry of activeNotifications.values()) {
    settleEntry(entry, 'cleanup');
  }
  activeNotifications.clear();
}
