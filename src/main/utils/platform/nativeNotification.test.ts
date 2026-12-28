/**
 * Unit tests for shared native OS notification helper and unread-delta policy.
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type FakeListener = (...args: unknown[]) => void;
type FakeNativeEvent = 'click' | 'close' | 'failed';

class FakeNotification {
  static all: FakeNotification[] = [];
  static history: FakeNotification[] = [];
  static isSupported = vi.fn().mockReturnValue(true);
  static lastOptions: Record<string, unknown> | null = null;
  static showFailure: Error | null = null;

  title: string;
  body?: string;
  icon?: string;
  subtitle?: string;
  groupId?: string;
  silent: boolean;
  closed = false;
  closeCalls = 0;
  showCalls = 0;
  closeMode: 'emit' | 'silent' | 'throw' = 'emit';
  private readonly handlers: Record<FakeNativeEvent, Set<FakeListener>> = {
    click: new Set(),
    close: new Set(),
    failed: new Set(),
  };

  constructor(options: {
    title: string;
    body?: string;
    icon?: string;
    subtitle?: string;
    groupId?: string;
    silent?: boolean;
  }) {
    FakeNotification.lastOptions = options as Record<string, unknown>;
    this.title = options.title;
    this.body = options.body;
    this.icon = options.icon;
    this.subtitle = options.subtitle;
    this.groupId = options.groupId;
    this.silent = options.silent ?? false;
    FakeNotification.all.push(this);
    FakeNotification.history.push(this);
  }

  on(event: FakeNativeEvent, handler: FakeListener) {
    this.handlers[event].add(handler);
    return this;
  }

  removeListener(event: FakeNativeEvent, handler: FakeListener) {
    this.handlers[event].delete(handler);
    return this;
  }

  get attachedListeners() {
    return Object.values(this.handlers).reduce((total, handlers) => total + handlers.size, 0);
  }

  /** Handlers as the OS would hold them: a late callback may still reach a stale snapshot. */
  snapshot(event: FakeNativeEvent) {
    return [...this.handlers[event]];
  }

  show() {
    if (FakeNotification.showFailure) throw FakeNotification.showFailure;
    this.showCalls += 1;
  }

  close() {
    this.closeCalls += 1;
    if (this.closeMode === 'throw') throw new Error('close fail');
    this.closed = true;
    FakeNotification.all = FakeNotification.all.filter((n) => n !== this);
    if (this.closeMode === 'emit') this.emitClose();
  }

  /** Simulated OS callback; says nothing about real macOS delivery. */
  emitClose() {
    for (const handler of this.snapshot('close')) handler();
  }

  simulateClick() {
    for (const handler of this.snapshot('click')) handler();
  }

  /** The system refused the banner after show() returned. */
  emitFailed() {
    for (const handler of this.snapshot('failed')) handler({}, 'UNErrorDomain error 1');
  }

  static resetAll() {
    FakeNotification.all = [];
    FakeNotification.history = [];
    FakeNotification.lastOptions = null;
    FakeNotification.showFailure = null;
    FakeNotification.isSupported.mockReturnValue(true);
  }
}

const focusNotificationSourceMock = vi.fn();
const muteDeadlines = vi.hoisted(() => ({ values: {} as Record<string, number> }));

vi.mock('../../config.js', () => ({ configGet: () => muteDeadlines.values }));

vi.mock('electron', () => ({
  Notification: FakeNotification,
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock('../../../shared/constants.js', () => ({
  IPC_CHANNELS: { NOTIFICATION_EVENT: 'notificationEvent' },
  TIMING: { NOTIFICATION_BRIDGE_COOLDOWN_MS: 8000 },
  BADGE: { DISPLAY_MAX: 99, MAX_COUNT: 9999, CACHE_LIMIT: 99 },
}));

vi.mock('../lifecycle/logger.js', () => ({
  logger: {
    feature: () => ({ debug: vi.fn(), info: vi.fn(), error: vi.fn() }),
    main: { debug: vi.fn() },
  },
}));

vi.mock('./notificationFocus.js', () => ({
  focusNotificationSource: (...args: unknown[]) => focusNotificationSourceMock(...args),
}));

vi.mock('./accountLabelStore.js', () => ({
  getStoredAccountLabel: vi.fn().mockReturnValue(undefined),
}));

vi.mock('./accountNotificationIdentity.js', () => ({
  resolveAccountIndexFromIpcEvent: vi.fn().mockReturnValue(null),
  formatAccountNotificationLabel: (idx: number | null) =>
    idx === null ? 'GogChat' : `Account ${idx + 1}`,
  accountNotificationGroupId: (idx: number | null) =>
    idx === null ? 'gogchat-account-unknown' : `gogchat-account-${idx}`,
  namespaceNotificationTag: (idx: number | null, tag?: string) => {
    const prefix = idx === null ? 'a?' : `a${idx}`;
    return `${prefix}:${tag ?? 'notif'}`;
  },
  UNREAD_DELTA_TAG_BASE: 'gogchat-unread-delta',
}));

function makeWindow() {
  return {
    isDestroyed: vi.fn().mockReturnValue(false),
    isMinimized: vi.fn().mockReturnValue(false),
    isVisible: vi.fn().mockReturnValue(false),
    isFocused: vi.fn().mockReturnValue(false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  };
}

function makeSender(id: number) {
  const emitter = new EventEmitter();
  let destroyed = false;
  return Object.assign(emitter, {
    id,
    send: vi.fn(),
    isDestroyed: () => destroyed,
    destroy() {
      destroyed = true;
      emitter.emit('destroyed');
    },
  });
}

type FakeSender = ReturnType<typeof makeSender>;

function lifecycleEvent(type: 'click' | 'close', instanceId: string, documentId = 'doc-1') {
  return ['notificationEvent', { documentId, instanceId, type }];
}

/** Native object created for `instanceId` (the fake titles each notification with its id). */
function nativeFor(instanceId: string) {
  const found = FakeNotification.history.find((n) => n.title === instanceId);
  if (!found) throw new Error(`no native notification for ${instanceId}`);
  return found;
}

/** Handlers as the OS may still hold them after the helper detached them. */
function captureStaleCallbacks(native: FakeNotification) {
  const callbacks = (['click', 'close', 'failed'] as const).flatMap((event) =>
    native.snapshot(event)
  );
  return () => {
    for (const callback of callbacks) callback();
  };
}

async function loadPageHelpers() {
  const mod = await import('./nativeNotification.js');
  const win = makeWindow();
  const show = (sender: FakeSender, instanceId: string, tag: string, documentId = 'doc-1') =>
    mod.showNativeNotification(
      { title: instanceId, tag },
      {
        focusWindow: win as never,
        ipcEvent: { sender } as never,
        source: 'bridge',
        accountIndex: 0 as never,
        lifecycle: { documentId, instanceId },
      }
    );
  const closeFromPage = (sender: FakeSender, instanceId: string, documentId = 'doc-1') =>
    mod.closeNativeNotificationFromPage({ sender } as never, { documentId, instanceId });
  /** Shows from now on belong to `accountIndex`. */
  const actAs = async (accountIndex: number | null) => {
    const identity = await import('./accountNotificationIdentity.js');
    vi.mocked(identity.resolveAccountIndexFromIpcEvent).mockReturnValue(accountIndex as never);
  };
  return { mod, win, show, closeFromPage, actAs };
}

describe('nativeNotification', () => {
  beforeEach(async () => {
    vi.resetModules();
    muteDeadlines.values = {};
    FakeNotification.resetAll();
    const identity = await import('./accountNotificationIdentity.js');
    vi.mocked(identity.resolveAccountIndexFromIpcEvent).mockReturnValue(null);
    focusNotificationSourceMock.mockClear();
    const mod = await import('./nativeNotification.js');
    mod.resetBridgeNotificationCooldownForTests();
  });

  afterEach(async () => {
    const notifications = await import('./nativeNotification.js');
    notifications.cleanupActiveNativeNotifications();
    const cleanup = await import('../lifecycle/resourceCleanup.js');
    cleanup.destroyCleanupManager();
    vi.useRealTimers();
  });

  describe('buildAccountAwareNotificationPayload', () => {
    it('always sets subtitle and namespaces tag', async () => {
      const { buildAccountAwareNotificationPayload } = await import('./nativeNotification.js');
      const p = buildAccountAwareNotificationPayload({
        title: 'Alice',
        body: 'Hi',
        chatTag: 'room-1',
        accountIndex: 0 as never,
      });
      expect(p.subtitle).toBe('Account 1');
      expect(p.groupId).toBe('gogchat-account-0');
      expect(p.tag).toBe('a0:room-1');
      expect(p.title).toBe('Alice');
    });
  });

  describe('shouldShowUnreadDeltaNotification / body / clamp', () => {
    it('clamps display and builds 99+ body', async () => {
      const {
        clampBadgeDisplayCount,
        buildUnreadDeltaNotificationBody,
        shouldShowUnreadDeltaNotification,
      } = await import('./nativeNotification.js');
      expect(clampBadgeDisplayCount(150)).toBe(99);
      expect(clampBadgeDisplayCount(0)).toBe(0);
      expect(clampBadgeDisplayCount(-1)).toBe(0);
      expect(clampBadgeDisplayCount(3.7)).toBe(3);
      expect(buildUnreadDeltaNotificationBody(150)).toBe('You have 99+ unread messages');
      expect(buildUnreadDeltaNotificationBody(1)).toBe('You have a new unread message');
      expect(buildUnreadDeltaNotificationBody(0)).toBe('You have new unread messages');
      expect(buildUnreadDeltaNotificationBody(5)).toBe('You have 5 unread messages');
      expect(
        shouldShowUnreadDeltaNotification({
          enabled: true,
          previousCount: 1,
          nextCount: 2,
          isWindowFocused: false,
          bridgeCooldownActive: false,
        })
      ).toBe(true);
      expect(
        shouldShowUnreadDeltaNotification({
          enabled: false,
          previousCount: 1,
          nextCount: 2,
          isWindowFocused: false,
        })
      ).toBe(false);
      expect(
        shouldShowUnreadDeltaNotification({
          enabled: true,
          previousCount: 1,
          nextCount: 2,
          isWindowFocused: true,
        })
      ).toBe(false);
      expect(
        shouldShowUnreadDeltaNotification({
          enabled: true,
          previousCount: undefined,
          nextCount: 2,
          isWindowFocused: false,
        })
      ).toBe(false);
      expect(
        shouldShowUnreadDeltaNotification({
          enabled: true,
          previousCount: 3,
          nextCount: 2,
          isWindowFocused: false,
        })
      ).toBe(false);
    });
  });

  describe('showNativeNotification', () => {
    it('suppresses both sources for the resolved account without allocating or consuming cooldown', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1000);
      muteDeadlines.values = { '2': 2000 };
      const identity = await import('./accountNotificationIdentity.js');
      vi.mocked(identity.resolveAccountIndexFromIpcEvent).mockReturnValue(2 as never);
      const { showNativeNotification, wasBridgeNotificationRecentlyShown } =
        await import('./nativeNotification.js');
      const sender = makeSender(8);
      const options = { focusWindow: makeWindow() as never, ipcEvent: { sender } as never };

      expect(
        showNativeNotification(
          { title: 'bridge' },
          {
            ...options,
            source: 'bridge',
            accountIndex: 0 as never,
            lifecycle: { documentId: 'doc-1', instanceId: 'n1' },
          }
        )
      ).toBe(false);
      expect(
        showNativeNotification({ title: 'delta' }, { ...options, source: 'unread-delta' })
      ).toBe(false);
      expect(FakeNotification.history).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(sender.send.mock.calls).toEqual([lifecycleEvent('close', 'n1')]);
      expect(wasBridgeNotificationRecentlyShown(2 as never)).toBe(false);
      vi.mocked(identity.resolveAccountIndexFromIpcEvent).mockReturnValue(null);
      expect(
        showNativeNotification({ title: 'unknown' }, { ...options, accountIndex: 2 as never })
      ).toBe(true);
    });
    it('releases every native listener during notification cleanup', async () => {
      const { showNativeNotification, cleanupActiveNativeNotifications } =
        await import('./nativeNotification.js');
      const focusWindow = makeWindow() as never;
      showNativeNotification({ title: 'One', tag: 'one' }, { focusWindow });
      showNativeNotification({ title: 'Two', tag: 'two' }, { focusWindow });

      cleanupActiveNativeNotifications();

      expect(FakeNotification.history.map((n) => n.attachedListeners)).toEqual([0, 0]);
      expect(FakeNotification.all).toHaveLength(0);
    });

    it('passes subtitle and groupId to Electron Notification', async () => {
      const { showNativeNotification, buildAccountAwareNotificationPayload } =
        await import('./nativeNotification.js');
      const win = makeWindow();
      const payload = buildAccountAwareNotificationPayload({
        title: 'T',
        chatTag: 't',
        accountIndex: 1 as never,
      });
      showNativeNotification(payload, {
        focusWindow: win as never,
        source: 'bridge',
        accountIndex: 1 as never,
      });
      expect(FakeNotification.lastOptions).toMatchObject({
        title: 'T',
        subtitle: 'Account 2',
        groupId: 'gogchat-account-1',
      });
    });

    it('cooldown is per-account', async () => {
      const { showNativeNotification } = await import('./nativeNotification.js');
      const win = makeWindow();
      showNativeNotification(
        { title: 'A', tag: 'a0:x', subtitle: 'Account 1', groupId: 'gogchat-account-0' },
        { focusWindow: win as never, source: 'bridge', accountIndex: 0 as never }
      );
      // Same account unread-delta suppressed
      expect(
        showNativeNotification(
          { title: 'D0', tag: 'a0:delta', subtitle: 'Account 1' },
          { focusWindow: win as never, source: 'unread-delta', accountIndex: 0 as never }
        )
      ).toBe(false);
      // Other account unread-delta allowed
      expect(
        showNativeNotification(
          { title: 'D1', tag: 'a1:delta', subtitle: 'Account 2' },
          { focusWindow: win as never, source: 'unread-delta', accountIndex: 1 as never }
        )
      ).toBe(true);
    });

    it('tracks untagged notifications for cleanup', async () => {
      const { showNativeNotification, cleanupActiveNativeNotifications } =
        await import('./nativeNotification.js');
      const win = makeWindow();
      showNativeNotification({ title: 'No tag' }, { focusWindow: win as never });
      cleanupActiveNativeNotifications();
      expect(FakeNotification.all.every((n) => n.closed)).toBe(true);
    });

    it('replaces same-tag notification and returns false when unsupported throws path', async () => {
      const { showNativeNotification, cleanupActiveNativeNotifications } =
        await import('./nativeNotification.js');
      const win = makeWindow();
      showNativeNotification(
        { title: 'First', tag: 'same', subtitle: 'A', groupId: 'g' },
        { focusWindow: win as never, source: 'bridge', accountIndex: 0 as never }
      );
      const first = FakeNotification.all[0];
      showNativeNotification(
        { title: 'Second', tag: 'same', subtitle: 'A', groupId: 'g' },
        { focusWindow: win as never, source: 'bridge', accountIndex: 0 as never }
      );
      expect(first?.closed).toBe(true);

      FakeNotification.isSupported.mockImplementation(() => {
        throw new Error('boom');
      });
      expect(showNativeNotification({ title: 'X' }, { focusWindow: win as never })).toBe(false);
      FakeNotification.isSupported.mockReturnValue(true);
      cleanupActiveNativeNotifications();
    });

    it('never closes a notification because of its age', async () => {
      vi.useFakeTimers();
      const { showNativeNotification } = await import('./nativeNotification.js');
      const focusWindow = makeWindow() as never;
      showNativeNotification({ title: 'Banner', tag: 'a' }, { focusWindow, source: 'bridge' });
      showNativeNotification(
        { title: 'Unread', tag: 'b' },
        { focusWindow, source: 'unread-delta' }
      );

      expect(vi.getTimerCount()).toBe(0);
      expect(FakeNotification.all.map((n) => n.title)).toContain('Banner');
      expect(FakeNotification.all.every((n) => !n.closed)).toBe(true);
    });

    it('focuses the source on a click and removes the clicked notification', async () => {
      const { showNativeNotification } = await import('./nativeNotification.js');
      const win = makeWindow();
      const event = { sender: { id: 9 } };
      showNativeNotification(
        { title: 'ClickMe', tag: 'c1' },
        { focusWindow: win as never, ipcEvent: event as never, source: 'bridge' }
      );
      FakeNotification.all[0]?.simulateClick();
      expect(focusNotificationSourceMock).toHaveBeenCalledWith(event, win, null);
      expect(FakeNotification.history[0]?.closed).toBe(true);
    });

    it('buildAccountAwareNotificationPayload includes optional body and icon', async () => {
      const { buildAccountAwareNotificationPayload } = await import('./nativeNotification.js');
      const p = buildAccountAwareNotificationPayload({
        title: 'T',
        body: 'B',
        icon: 'https://example.com/i.png',
        accountIndex: null,
      });
      expect(p.body).toBe('B');
      expect(p.icon).toBe('https://example.com/i.png');
      expect(p.subtitle).toBe('GogChat');
    });

    it('survives close() throwing when replacing tag and on cleanup', async () => {
      const { showNativeNotification, cleanupActiveNativeNotifications } =
        await import('./nativeNotification.js');
      const win = makeWindow();
      showNativeNotification(
        { title: 'A', tag: 'x' },
        { focusWindow: win as never, source: 'bridge' }
      );
      const first = FakeNotification.all[0];
      if (first) {
        first.close = () => {
          throw new Error('close fail');
        };
      }
      expect(() =>
        showNativeNotification(
          { title: 'B', tag: 'x' },
          { focusWindow: win as never, source: 'bridge' }
        )
      ).not.toThrow();

      const second = FakeNotification.all.find((n) => n.title === 'B');
      if (second) {
        second.close = () => {
          throw new Error('cleanup close fail');
        };
      }
      expect(() => cleanupActiveNativeNotifications()).not.toThrow();
    });

    it('keeps 64 notifications across accounts and closes the oldest for the next one', async () => {
      const { mod, show, win, actAs } = await loadPageHelpers();
      const senders = [makeSender(1), makeSender(2)];
      for (let index = 0; index < 63; index += 1) {
        await actAs(index % 2);
        show(senders[index % 2] as FakeSender, `n${index}`, `tag-${index}`);
      }
      const unread = {
        focusWindow: win as never,
        source: 'unread-delta',
        accountIndex: 5 as never,
      };
      await actAs(5);
      mod.showNativeNotification({ title: 'unread', tag: 'unread' }, unread as never);
      expect(FakeNotification.all).toHaveLength(64);
      expect(senders[0]?.send).not.toHaveBeenCalled();

      // A replacement does not push another one out, and counts as the newest from then on.
      await actAs(0);
      show(senders[0] as FakeSender, 'replacement', 'tag-0');
      expect(FakeNotification.all).toHaveLength(64);
      show(senders[0] as FakeSender, 'n64', 'tag-64');

      expect(FakeNotification.all).toHaveLength(64);
      expect(nativeFor('n1').closed).toBe(true);
      expect(nativeFor('replacement').closed).toBe(false);
      expect(senders[1]?.send.mock.calls).toEqual([lifecycleEvent('close', 'n1')]);
    });

    it('closes the notifications of a removed account and leaves the others', async () => {
      const { mod, show, win, actAs } = await loadPageHelpers();
      const [removed, kept] = [makeSender(1), makeSender(2)];
      await actAs(2);
      show(removed, 'n1', 'tag-1');
      mod.showNativeNotification(
        { title: 'unread', tag: 'tag-2' },
        { focusWindow: win as never, source: 'unread-delta', accountIndex: 2 as never }
      );
      await actAs(0);
      show(kept, 'n2', 'tag-3');

      mod.closeAccountNotifications(2 as never);

      expect(FakeNotification.all.map((n) => n.title)).toEqual(['n2']);
      expect(removed.send.mock.calls).toEqual([lifecycleEvent('close', 'n1')]);
      expect(kept.send).not.toHaveBeenCalled();
      expect(focusNotificationSourceMock).not.toHaveBeenCalled();
    });
  });

  describe('a banner the system refuses', () => {
    it('releases the entry, tells the page once, and logs neither title nor error', async () => {
      const { show, closeFromPage } = await loadPageHelpers();
      const { default: log } = await import('electron-log');
      const sender = makeSender(1);
      show(sender, 'Secret title', 'tag-1');
      const native = nativeFor('Secret title');
      const replayStale = captureStaleCallbacks(native);
      vi.mocked(log.warn).mockClear();
      vi.mocked(log.debug).mockClear();

      native.emitFailed();
      replayStale();

      expect(sender.send.mock.calls).toEqual([lifecycleEvent('close', 'Secret title')]);
      expect(closeFromPage(sender, 'Secret title')).toBe(false);
      expect(native.attachedListeners).toBe(0);
      expect(log.warn).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify([
        vi.mocked(log.warn).mock.calls,
        vi.mocked(log.debug).mock.calls,
      ]);
      expect(logged).not.toContain('Secret title');
      expect(logged).not.toContain('UNErrorDomain');
    });

    it('returns the pause for unread banners to its earlier state', async () => {
      vi.useFakeTimers();
      const { mod, show } = await loadPageHelpers();
      const sender = makeSender(1);
      const paused = () => mod.wasBridgeNotificationRecentlyShown(null);

      show(sender, 'n1', 'tag-1');
      expect(paused()).toBe(true);
      nativeFor('n1').emitFailed();
      expect(paused()).toBe(false);

      // The pause of an earlier banner continues, and ends at its own time.
      show(sender, 'n2', 'tag-2');
      vi.advanceTimersByTime(5000);
      show(sender, 'n3', 'tag-3');
      nativeFor('n3').emitFailed();
      expect(paused()).toBe(true);
      vi.advanceTimersByTime(3000);
      expect(paused()).toBe(false);
    });

    it('leaves the pause of a newer banner alone', async () => {
      vi.useFakeTimers();
      const { mod, show } = await loadPageHelpers();
      const sender = makeSender(1);
      show(sender, 'n1', 'tag-1');
      vi.advanceTimersByTime(1000);
      show(sender, 'n2', 'tag-2');

      nativeFor('n1').emitFailed();
      vi.advanceTimersByTime(7500);

      expect(mod.wasBridgeNotificationRecentlyShown(null)).toBe(true);
      nativeFor('n2').emitFailed();
      expect(mod.wasBridgeNotificationRecentlyShown(null)).toBe(false);
    });
  });

  describe('page-correlated instances', () => {
    it('blocks shows, focus, and page events while shutdown waits for earlier cleanup', async () => {
      const { mod, show, win, closeFromPage } = await loadPageHelpers();
      const { closeStartupAdmission } = await import('../lifecycle/startupAdmission.js');
      const sender = makeSender(1);
      show(sender, 'clicked', 'tag-clicked');
      show(sender, 'closed', 'tag-closed');
      const clicked = nativeFor('clicked');
      const closed = nativeFor('closed');
      clicked.closeMode = 'silent';
      const replayStale = captureStaleCallbacks(clicked);
      const earlierCleanup = Promise.withResolvers<void>();
      const cleanup = earlierCleanup.promise.then(() => mod.cleanupActiveNativeNotifications());

      // before-quit closes this shared admission synchronously, before awaiting feature cleanup.
      closeStartupAdmission();
      clicked.simulateClick();
      closed.emitClose();
      expect(show(sender, 'late', 'tag-late')).toBe(false);
      expect(
        mod.showNativeNotification(
          { title: 'late-delta' },
          { focusWindow: win as never, source: 'unread-delta' }
        )
      ).toBe(false);
      expect(FakeNotification.history).toHaveLength(2);
      expect(clicked.closeCalls).toBe(0);
      expect(sender.send).not.toHaveBeenCalled();
      expect(focusNotificationSourceMock).not.toHaveBeenCalled();

      earlierCleanup.resolve();
      await cleanup;
      mod.cleanupActiveNativeNotifications();
      replayStale();
      expect(clicked.closeCalls).toBe(1);
      expect(closed.closeCalls).toBe(0);
      expect(closeFromPage(sender, 'clicked')).toBe(false);
      expect(sender.listenerCount('did-navigate')).toBe(0);
      expect(sender.send).not.toHaveBeenCalled();
      expect(focusNotificationSourceMock).not.toHaveBeenCalled();
    });

    it('focuses, delivers a single click, then ends the notification with one close', async () => {
      const { show, win, actAs, closeFromPage } = await loadPageHelpers();
      await actAs(3);
      const sender = makeSender(1);
      expect(show(sender, 'n1', 'tag-1')).toBe(true);
      const native = nativeFor('n1');
      const replayStale = captureStaleCallbacks(native);

      native.simulateClick();
      native.simulateClick();
      replayStale();

      expect(focusNotificationSourceMock).toHaveBeenCalledTimes(1);
      expect(focusNotificationSourceMock).toHaveBeenCalledWith({ sender }, win, 3);
      expect(native.closeCalls).toBe(1);
      expect(closeFromPage(sender, 'n1')).toBe(false);
      expect(sender.send.mock.calls).toEqual([
        lifecycleEvent('click', 'n1'),
        lifecycleEvent('close', 'n1'),
      ]);
      expect(focusNotificationSourceMock.mock.invocationCallOrder[0]).toBeLessThan(
        sender.send.mock.invocationCallOrder[0] ?? 0
      );
    });

    it('focuses once and ends for a click on an uncorrelated show', async () => {
      const { mod, win } = await loadPageHelpers();
      mod.showNativeNotification({ title: 'delta', tag: 'delta' }, { focusWindow: win as never });
      const native = nativeFor('delta');

      native.simulateClick();
      native.simulateClick();

      expect(focusNotificationSourceMock).toHaveBeenCalledTimes(1);
      expect(native.closeCalls).toBe(1);
    });

    it('ends the notification even when focusing its account fails', async () => {
      const { show } = await loadPageHelpers();
      const sender = makeSender(1);
      show(sender, 'n1', 'tag-1');
      focusNotificationSourceMock.mockImplementationOnce(() => {
        throw new Error('focus failed');
      });

      nativeFor('n1').simulateClick();

      expect(nativeFor('n1').closeCalls).toBe(1);
      expect(sender.send.mock.calls).toEqual([lifecycleEvent('close', 'n1')]);
    });

    it.each(['emit', 'silent', 'throw'] as const)(
      'settles a page close once without echo when native close %s',
      async (closeMode) => {
        const { show, closeFromPage } = await loadPageHelpers();
        const sender = makeSender(1);
        show(sender, 'n1', 'tag-1');
        const native = nativeFor('n1');
        native.closeMode = closeMode;
        const replayStale = captureStaleCallbacks(native);

        expect(closeFromPage(sender, 'n1')).toBe(true);
        expect(closeFromPage(sender, 'n1')).toBe(false);
        replayStale();

        expect(native.closeCalls).toBe(1);
        expect(sender.send).not.toHaveBeenCalled();
        expect(focusNotificationSourceMock).not.toHaveBeenCalled();
        expect(native.attachedListeners).toBe(0);
        expect(sender.listenerCount('did-navigate')).toBe(0);
        expect(show(sender, 'n1', 'tag-2')).toBe(true);
      }
    );

    it('lets a replacement outlive callbacks and close requests of the instance it replaced', async () => {
      const { show, closeFromPage } = await loadPageHelpers();
      const sender = makeSender(1);
      show(sender, 'old', 'same-tag');
      const old = nativeFor('old');
      const replayStale = captureStaleCallbacks(old);

      show(sender, 'new', 'same-tag');
      const replacement = nativeFor('new');
      replayStale();
      expect(closeFromPage(sender, 'old')).toBe(false);
      replacement.simulateClick();

      expect(old.closeCalls).toBe(1);
      expect(sender.send.mock.calls).toEqual([
        lifecycleEvent('close', 'old'),
        lifecycleEvent('click', 'new'),
        lifecycleEvent('close', 'new'),
      ]);
    });

    it('settles an observed native close once without closing the native object again', async () => {
      const { show } = await loadPageHelpers();
      const sender = makeSender(1);
      show(sender, 'n1', 'tag-1');
      const native = nativeFor('n1');
      const replayStale = captureStaleCallbacks(native);

      native.emitClose();
      replayStale();

      expect(native.closeCalls).toBe(0);
      expect(sender.send.mock.calls).toEqual([lifecycleEvent('close', 'n1')]);
      expect(sender.listenerCount('destroyed')).toBe(0);
    });

    it('rejects a duplicate live instance without touching the original', async () => {
      const { show } = await loadPageHelpers();
      const sender = makeSender(1);
      show(sender, 'n1', 'tag-1');
      const original = nativeFor('n1');

      expect(show(sender, 'n1', 'tag-2')).toBe(false);

      const shownCopies = FakeNotification.history.filter((n) => n.showCalls > 0);
      expect(shownCopies).toHaveLength(1);
      expect(shownCopies[0]).toBe(original);
      expect(original.closeCalls).toBe(0);
      original.simulateClick();
      expect(sender.send.mock.calls[0]).toEqual(lifecycleEvent('click', 'n1'));
    });

    it('refuses a correlated show whose sender is already destroyed', async () => {
      const { show } = await loadPageHelpers();
      const sender = makeSender(1);
      sender.destroy();

      expect(show(sender, 'n1', 'tag-1')).toBe(false);
      expect(FakeNotification.history).toHaveLength(0);
    });

    it('releases a failed show, tells the page once, and does not start the cooldown', async () => {
      const { mod, show } = await loadPageHelpers();
      const sender = makeSender(1);
      FakeNotification.showFailure = new Error('show failed');

      expect(show(sender, 'n1', 'tag-1')).toBe(false);

      const native = nativeFor('n1');
      expect(sender.send.mock.calls).toEqual([lifecycleEvent('close', 'n1')]);
      expect(native.closeCalls).toBe(1);
      expect(native.attachedListeners).toBe(0);
      expect(sender.listenerCount('did-navigate')).toBe(0);
      expect(mod.wasBridgeNotificationRecentlyShown(0 as never)).toBe(false);
      FakeNotification.showFailure = null;
      expect(show(sender, 'n1', 'tag-1')).toBe(true);
    });

    it('tells the page once when notifications are unsupported', async () => {
      const { show } = await loadPageHelpers();
      const sender = makeSender(1);
      FakeNotification.isSupported.mockReturnValue(false);

      expect(show(sender, 'n1', 'tag-1')).toBe(false);

      expect(FakeNotification.history).toHaveLength(0);
      expect(sender.send.mock.calls).toEqual([lifecycleEvent('close', 'n1')]);
    });

    it('does not let a close request from another sender or document touch an instance', async () => {
      const { show, closeFromPage } = await loadPageHelpers();
      const first = makeSender(1);
      const second = makeSender(2);
      show(first, 'n1', 'tag-1');
      show(second, 'n1', 'tag-2');

      expect(closeFromPage(first, 'n1', 'doc-other')).toBe(false);
      expect(closeFromPage(first, 'n1')).toBe(true);

      expect(FakeNotification.all).toHaveLength(1);
      FakeNotification.all[0]?.simulateClick();
      expect(second.send.mock.calls[0]).toEqual(lifecycleEvent('click', 'n1'));
      expect(first.send).not.toHaveBeenCalled();
    });

    it.each([
      ['a reload', (sender: FakeSender) => sender.emit('did-navigate')],
      ['the end of the page', (sender: FakeSender) => sender.destroy()],
    ])(
      'keeps the banner across %s, and a click opens the recorded account',
      async (_n, endDocument) => {
        const { show, closeFromPage, win, actAs } = await loadPageHelpers();
        await actAs(2);
        const sender = makeSender(1);
        show(sender, 'n1', 'tag-1');
        const native = nativeFor('n1');

        endDocument(sender);

        expect(native.closeCalls).toBe(0);
        expect(closeFromPage(sender, 'n1')).toBe(false);
        expect(sender.listenerCount('did-navigate') + sender.listenerCount('destroyed')).toBe(0);

        native.simulateClick();
        native.simulateClick();

        expect(focusNotificationSourceMock.mock.calls).toEqual([[{ sender }, win, 2]]);
        expect(native.closeCalls).toBe(1);
        expect(sender.send).not.toHaveBeenCalled();
      }
    );

    it('lets the next document use the same ids and replace the banner by tag', async () => {
      const { show } = await loadPageHelpers();
      const sender = makeSender(1);
      show(sender, 'n1', 'tag-1');
      const before = nativeFor('n1');
      sender.emit('did-navigate');

      expect(show(sender, 'n1', 'tag-1', 'doc-2')).toBe(true);

      expect(before.closeCalls).toBe(1);
      expect(sender.send).not.toHaveBeenCalled();
      expect(FakeNotification.all).toHaveLength(1);
    });

    it.each(['did-start-navigation', 'did-navigate-in-page'])(
      'keeps the page informed after %s, which leaves the document in place',
      async (event) => {
        const { show, closeFromPage } = await loadPageHelpers();
        const sender = makeSender(1);
        show(sender, 'n1', 'tag-1');
        show(sender, 'n2', 'tag-2');

        sender.emit(event, { isMainFrame: true, isSameDocument: false });

        expect(closeFromPage(sender, 'n1')).toBe(true);
        nativeFor('n2').simulateClick();
        expect(sender.send.mock.calls).toEqual([
          lifecycleEvent('click', 'n2'),
          lifecycleEvent('close', 'n2'),
        ]);
      }
    );

    it('cleanup settles every instance silently and leaves late callbacks inert', async () => {
      const { mod, show, closeFromPage } = await loadPageHelpers();
      const sender = makeSender(1);
      show(sender, 'n1', 'tag-1');
      show(sender, 'n2', 'tag-2');
      const natives = [nativeFor('n1'), nativeFor('n2')];
      const replays = natives.map(captureStaleCallbacks);

      mod.cleanupActiveNativeNotifications();
      for (const replay of replays) replay();

      expect(natives.map((n) => n.closeCalls)).toEqual([1, 1]);
      expect(sender.send).not.toHaveBeenCalled();
      expect(focusNotificationSourceMock).not.toHaveBeenCalled();
      expect(sender.listenerCount('did-navigate')).toBe(0);
      expect(closeFromPage(sender, 'n1')).toBe(false);
    });
  });
});
