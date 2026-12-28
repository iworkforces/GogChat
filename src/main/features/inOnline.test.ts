/**
 * Unit tests for inOnline (connectivity monitoring) feature.
 *
 * Tests the public API: default export (IPC setup), cleanup,
 * and exported functions.
 */
/* global AbortSignal */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { pathToFileURL } from 'node:url';
import { validateOnlineStatusData } from '../../shared/dataValidators.js';
import { asType } from '../../shared/typeUtils.js';
import { asAccountIndex } from '../../shared/types/branded.js';
import type { IAccountWindowManager } from '../../shared/types/window.js';
import { electronMock } from '../../../tests/mocks/electron';

// ─── Fake BrowserWindow ───────────────────────────────────────────────────────

function makeSender(id: number) {
  const sender = new EventEmitter() as EventEmitter & {
    id: number;
    isDestroyed: () => boolean;
    _destroyed: boolean;
    destroy: () => void;
  };
  sender.id = id;
  sender._destroyed = false;
  sender.isDestroyed = () => sender._destroyed;
  sender.destroy = () => {
    if (sender._destroyed) {
      return;
    }
    sender._destroyed = true;
    sender.emit('destroyed');
  };
  return sender;
}

function makeReplyEvent(id: number) {
  return {
    sender: makeSender(id),
    reply: vi.fn(),
  };
}

type OnlineIpcConfig = {
  handler: (
    data: { attemptId: string; operation?: 'check' | 'cancel' },
    event: { reply?: ReturnType<typeof vi.fn>; sender?: ReturnType<typeof makeSender> }
  ) => void;
  validator: (data: unknown) => unknown;
  rateLimit?: number;
};

function getOnlineIpc(): OnlineIpcConfig {
  const cfg = mockDefineIPC.mock.calls[0]?.[0] as OnlineIpcConfig | undefined;
  if (!cfg) {
    throw new Error('defineIPC was not called');
  }
  return cfg;
}

function makeFakeWindow(url = '') {
  const wc = new EventEmitter() as EventEmitter & {
    getURL: () => string;
    send: ReturnType<typeof vi.fn>;
    loadURL: ReturnType<typeof vi.fn>;
    isDestroyed: () => boolean;
  };
  wc.getURL = vi.fn(() => url);
  wc.send = vi.fn();
  wc.loadURL = vi.fn().mockResolvedValue(undefined);
  wc.isDestroyed = () => false;

  const win = new EventEmitter() as unknown as Electron.BrowserWindow & {
    webContents: typeof wc;
    isDestroyed: () => boolean;
    show: () => void;
    _destroyed: boolean;
  };
  win.webContents = wc;
  win._destroyed = false;
  win.isDestroyed = () => win._destroyed;
  win.show = vi.fn();
  win.loadURL = vi.fn().mockResolvedValue(undefined);
  return win;
}

// ─── Mock electron ────────────────────────────────────────────────────────────

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: vi.fn().mockReturnValue('/Applications/GogChat.app'),
  },
  net: electronMock.net,
  BrowserWindow: vi.fn(),
  Notification: vi.fn().mockImplementation(function () {
    return Object.assign(new EventEmitter(), {
      show: vi.fn(),
      close: vi.fn(),
    });
  }),
  ipcMain: {
    on: vi.fn(),
    removeListener: vi.fn(),
    handle: vi.fn(),
    removeHandler: vi.fn(),
  },
}));

vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

// Mock rateLimiter
const mockRateLimiter = {
  isAllowed: vi.fn().mockReturnValue(true),
};
vi.mock('../utils/ipc/rateLimiter.js', () => ({
  getRateLimiter: () => mockRateLimiter,
}));

// Mock iconCache
const mockGetIcon = vi.fn().mockReturnValue('/fake/icon.png');
vi.mock('../utils/platform/iconCache.js', () => ({
  getIconCache: () => ({ getIcon: mockGetIcon }),
}));

// Mock defineIPC
const mockDefineIPC = vi.fn().mockReturnValue(vi.fn());
vi.mock('../utils/ipc/defineIPC.js', () => ({
  defineIPC: mockDefineIPC,
}));

// Mock path
vi.mock('path', () => ({
  default: { join: vi.fn((...args: string[]) => args.join('/')) },
}));

describe('inOnline feature', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    mockRateLimiter.isAllowed.mockReturnValue(true);
    mockDefineIPC.mockReturnValue(vi.fn());
    mockGetIcon.mockReturnValue('/fake/icon.png');
  });

  // ── IPC handler ───────────────────────────────────────────────────────────

  describe('default export (IPC setup)', () => {
    it('registers CHECK_IF_ONLINE handler', async () => {
      mockDefineIPC.mockReturnValue(vi.fn());
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;

      const feature = await import('./inOnline.js');
      feature.default(win);

      expect(mockDefineIPC).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'checkIfOnline' })
      );
    });

    it('returns undefined (no cleanup from default export)', async () => {
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;

      const feature = await import('./inOnline.js');
      const result = feature.default(win);

      expect(result).toBeUndefined();
    });
  });

  // ── cleanupConnectivityHandler ────────────────────────────────────────────

  describe('cleanupConnectivityHandler', () => {
    it('does not throw when called with no handlers', async () => {
      const feature = await import('./inOnline.js');
      expect(() => feature.cleanupConnectivityHandler()).not.toThrow();
    });

    it('calls cleanup function if registered', async () => {
      const cleanupFn = vi.fn();
      mockDefineIPC.mockReturnValue(cleanupFn);

      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;

      const feature = await import('./inOnline.js');
      feature.default(win);
      feature.cleanupConnectivityHandler();

      expect(cleanupFn).toHaveBeenCalled();
    });

    it('is idempotent (can be called twice)', async () => {
      const cleanupFn = vi.fn();
      mockDefineIPC.mockReturnValue(cleanupFn);

      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;

      const feature = await import('./inOnline.js');
      feature.default(win);
      feature.cleanupConnectivityHandler();

      expect(() => feature.cleanupConnectivityHandler()).not.toThrow();
    });
  });

  // ── Offline page for a failed load ────────────────────────────────────────

  describe('offline page for a failed load', () => {
    const OFFLINE_PAGE = pathToFileURL('/Applications/GogChat.app/lib/offline/index.html').href;
    const CHAT = 'https://chat.google.com/';
    const REFUSED = -102;

    /** An account page that sends the events of Electron in the order of Electron. */
    class FakePage extends EventEmitter {
      url = CHAT;
      destroyed = false;
      /** How the page answers `loadURL`. */
      loads = true;
      readonly loadURL = vi.fn(async (url: string): Promise<void> => {
        this.start(url);
        if (!this.loads) {
          this.stop();
          throw new Error(`ERR_ABORTED (-3) loading '${url}'`);
        }
        this.commit(url);
        this.stop();
      });
      getURL = (): string => this.url;
      isDestroyed = (): boolean => this.destroyed;

      start(url = CHAT, details = {}): void {
        this.emit('did-start-navigation', {
          url,
          isMainFrame: true,
          isSameDocument: false,
          ...details,
        });
      }
      fail(code: number, url = CHAT, isMainFrame = true): void {
        if (isMainFrame) this.url = url;
        this.emit('did-fail-load', {}, code, 'ERR_SECRET', url, isMainFrame);
      }
      commit(url = CHAT, status = 200): void {
        this.url = url;
        this.emit('did-navigate', {}, url, status, '');
      }
      moveInPage(url: string): void {
        this.url = url;
        this.start(url, { isSameDocument: true });
        this.emit('did-navigate-in-page', {}, url, true);
      }
      stop(): void {
        this.emit('did-stop-loading');
      }
      destroy(): void {
        this.destroyed = true;
        this.emit('destroyed');
      }
      /** A complete load that ends in an error. */
      failToLoad(code = REFUSED, url = CHAT): void {
        this.start(url);
        this.fail(code, url);
        this.stop();
      }
      get events(): number {
        return this.eventNames().reduce((sum, name) => sum + this.listenerCount(name), 0);
      }
    }

    async function setUp(indices: readonly number[] = [0]) {
      const hooks = await import('../utils/account/accountWebContentsHooks.js');
      const { onFailedAccountLoad } = await import('../utils/account/failedLoads.js');
      const feature = await import('./inOnline.js');
      const electron = await import('electron');
      const pages = new Map(indices.map((index) => [index, new FakePage()]));
      const page = (index: number): FakePage => pages.get(index)!;
      const manager = {
        getAccountWebContents: (index: number) => pages.get(index) ?? null,
        isDehydrated: vi.fn(() => false),
        focusAccount: vi.fn(),
      };
      const shown: Promise<void>[] = [];
      /** Runs between the failed load and the page that takes its place. */
      let beforeShow = async (): Promise<void> => {};
      const stopListening = onFailedAccountLoad((load) => {
        shown.push(
          beforeShow().then(() =>
            feature.showOfflinePage(asType<IAccountWindowManager>(manager), load)
          )
        );
      });
      const open = (index: number): void => {
        hooks.notifyAccountWebContentsCreated({
          accountIndex: asAccountIndex(index),
          webContents: asType<Electron.WebContents>(page(index)),
          backend: 'browser-window',
        });
      };
      for (const index of indices) open(index);
      return {
        page,
        feature,
        /** A parked account returns with the address it had. */
        returnOn: (index: number, url: string) => {
          pages.set(index, new FakePage());
          open(index);
          page(index).start(url);
          page(index).commit(url);
          page(index).stop();
        },
        manager,
        shown,
        settle: async () => {
          await Promise.all(shown);
        },
        beforeShow: (work: () => void) => {
          beforeShow = async () => work();
        },
        /** Parked, removed and closed accounts all end this way. */
        end: (index: number) => hooks.notifyAccountWebContentsDestroyed(asAccountIndex(index)),
        shutDown: () => {
          stopListening();
          feature.cleanupConnectivityHandler();
        },
        notifications: () =>
          vi
            .mocked(electron.Notification)
            .mock.results.map(
              ({ value }) =>
                value as EventEmitter & Record<'show' | 'close', ReturnType<typeof vi.fn>>
            ),
      };
    }

    it('replaces the failed page when loading ends, in that account only', async () => {
      const { page, settle } = await setUp([0, 3]);
      page(3).start();
      page(3).fail(REFUSED);
      await settle();
      expect(page(3).loadURL).not.toHaveBeenCalled();

      page(3).stop();
      await settle();
      expect(page(3).loadURL).toHaveBeenCalledExactlyOnceWith(`${OFFLINE_PAGE}#1`);
      expect(page(0).loadURL).not.toHaveBeenCalled();
      expect(electronMock.net.fetch).not.toHaveBeenCalled();
    });

    it.each([
      -7, -21, -100, -101, -105, -106, -107, -109, -111, -118, -130, -131, -137, -324, -354, -803,
    ])('takes %i for a network failure', async (code) => {
      const { page, settle } = await setUp();
      page(0).failToLoad(code);
      await settle();
      expect(page(0).loadURL).toHaveBeenCalledTimes(1);
    });

    it.each<[string, (page: FakePage) => void]>([
      ['a failed subframe', (page) => page.fail(REFUSED, `${CHAT}frame`, false)],
      ['a cancelled load', (page) => page.fail(-3)],
      ['an HTTP error page', (page) => page.commit(CHAT, 503)],
      ['an expired certificate', (page) => page.fail(-201)],
      ['an unknown certificate authority', (page) => page.fail(-202)],
      ['a key that is not pinned', (page) => page.fail(-150)],
      ['a blocked request', (page) => page.fail(-20)],
      ['a redirect loop', (page) => page.fail(-310)],
      ['the offline page itself', (page) => page.fail(-6, `${OFFLINE_PAGE}#1`)],
      ['any other local page', (page) => page.fail(REFUSED, 'file:///harness.html')],
    ])('ignores %s', async (_label, happen) => {
      const { page, shown, notifications } = await setUp();
      page(0).start();
      happen(page(0));
      page(0).stop();
      expect(shown).toEqual([]);
      expect(page(0).loadURL).not.toHaveBeenCalled();
      expect(notifications()).toEqual([]);
    });

    it.each<[string, (page: FakePage) => void]>([
      ['starts', (page) => page.start(`${CHAT}other`)],
      ['commits', (page) => page.commit(`${CHAT}other`)],
    ])('forgets the failure when another navigation %s first', async (_label, happen) => {
      const { page, shown, beforeShow, settle } = await setUp([0, 1]);
      page(0).start();
      page(0).fail(REFUSED);
      happen(page(0));
      page(0).stop();
      expect(shown).toEqual([]);

      // The same while the code for the offline page is still being loaded.
      beforeShow(() => happen(page(1)));
      page(1).failToLoad();
      await settle();
      expect(shown).toHaveLength(1);
      expect(page(1).loadURL).not.toHaveBeenCalled();
    });

    it('remembers the failure through navigations that do not replace the page', async () => {
      const { page, settle } = await setUp();
      page(0).start();
      page(0).fail(REFUSED);
      page(0).start(`${CHAT}frame`, { isMainFrame: false });
      page(0).start(`${CHAT}#section`, { isSameDocument: true });
      page(0).stop();
      page(0).stop();
      await settle();
      expect(page(0).loadURL).toHaveBeenCalledTimes(1);
    });

    it('leaves a failed Google sign-in page as it is', async () => {
      const { page, settle, shown, notifications } = await setUp();
      page(0).failToLoad(REFUSED, 'https://accounts.google.com/v3/signin');
      await settle();
      expect(shown).toHaveLength(1);
      expect(page(0).loadURL).not.toHaveBeenCalled();
      expect(notifications()).toEqual([]);
    });

    it('reaches a parked account that has kept its page', async () => {
      const { page, manager, settle } = await setUp([1]);
      manager.isDehydrated.mockReturnValue(true);
      page(1).failToLoad();
      await settle();
      expect(page(1).loadURL).toHaveBeenCalledExactlyOnceWith(`${OFFLINE_PAGE}#1`);
    });

    it('counts the failures in a row in the address, until another page has loaded', async () => {
      const { page, settle } = await setUp();
      const opened = () =>
        page(0).loadURL.mock.calls.map(([url]) => url.slice(OFFLINE_PAGE.length));
      page(0).failToLoad();
      await settle();
      page(0).failToLoad();
      await settle();
      expect(opened()).toEqual(['#1', '#2']);

      // The page counts its failed checks itself.
      page(0).moveInPage(`${OFFLINE_PAGE}#5`);
      page(0).failToLoad();
      await settle();
      expect(opened()).toEqual(['#1', '#2', '#6']);

      page(0).start();
      page(0).commit();
      page(0).stop();
      page(0).failToLoad();
      await settle();
      expect(opened()).toEqual(['#1', '#2', '#6', '#1']);
    });

    it('goes on counting when Chat starts to load and the connection then breaks', async () => {
      const { page, settle, notifications } = await setUp();
      page(0).failToLoad();
      await settle();
      page(0).moveInPage(`${OFFLINE_PAGE}#4`);

      page(0).start();
      page(0).commit();
      page(0).fail(-101);
      page(0).stop();
      await settle();
      expect(page(0).loadURL).toHaveBeenLastCalledWith(`${OFFLINE_PAGE}#5`);
      expect(notifications()).toHaveLength(1);
      expect(notifications()[0]?.close).not.toHaveBeenCalled();
    });

    it('goes on counting when a parked account returns on the offline page', async () => {
      const { feature, page, end, returnOn, settle, shutDown, notifications } = await setUp();
      feature.default();
      page(0).failToLoad();
      await settle();
      page(0).moveInPage(`${OFFLINE_PAGE}#5`);
      end(0);
      page(0).destroy();

      returnOn(0, `${OFFLINE_PAGE}#5`);
      page(0).failToLoad();
      await settle();
      expect(page(0).loadURL).toHaveBeenCalledExactlyOnceWith(`${OFFLINE_PAGE}#6`);
      expect(notifications()).toHaveLength(1);

      shutDown();
      expect(page(0).events).toBe(0);
    });

    it.each<[string, (page: FakePage) => void]>([
      ['a failed subframe', (page) => page.fail(REFUSED, `${CHAT}frame`, false)],
      ['a cancelled download', (page) => page.fail(-3)],
    ])('starts again at one after Chat has loaded with %s', async (_label, happen) => {
      const { page, settle, notifications } = await setUp();
      page(0).failToLoad();
      await settle();
      page(0).start();
      page(0).commit();
      happen(page(0));
      page(0).stop();
      expect(notifications()[0]?.close).toHaveBeenCalledTimes(1);

      page(0).failToLoad();
      await settle();
      expect(page(0).loadURL).toHaveBeenLastCalledWith(`${OFFLINE_PAGE}#1`);
    });

    it('shows one notification for all accounts, which leads to an affected one', async () => {
      const { page, manager, settle, notifications } = await setUp([0, 1, 2]);
      page(1).failToLoad();
      page(2).failToLoad();
      await settle();
      page(1).failToLoad();
      await settle();
      expect(notifications()).toHaveLength(1);
      const [notification] = notifications();
      expect(notification?.show).toHaveBeenCalledTimes(1);

      notification?.emit('click');
      expect(manager.focusAccount).toHaveBeenLastCalledWith(1);
      page(1).commit();
      page(1).stop();
      expect(notification?.close).not.toHaveBeenCalled();
      notification?.emit('click');
      expect(manager.focusAccount).toHaveBeenLastCalledWith(2);

      page(2).commit();
      expect(notification?.close).not.toHaveBeenCalled();
      page(2).stop();
      expect(notification?.close).toHaveBeenCalledTimes(1);
      notification?.emit('click');
      expect(manager.focusAccount).toHaveBeenCalledTimes(2);

      // The next outage is a new one.
      page(0).failToLoad();
      await settle();
      expect(notifications()).toHaveLength(2);
    });

    it('stays silent when the offline page could not be shown', async () => {
      const { page, settle, notifications } = await setUp();
      page(0).loads = false;
      page(0).failToLoad();
      await settle();
      expect(page(0).loadURL).toHaveBeenCalledTimes(1);
      expect(notifications()).toEqual([]);
    });

    it('loads nothing after the account was parked, removed or closed', async () => {
      const { page, shown, end, beforeShow, settle, notifications } = await setUp([1, 2, 3]);
      page(1).start();
      page(1).fail(REFUSED);
      end(1);
      page(1).stop();
      expect(shown).toEqual([]);
      expect(page(1).events).toBe(0);

      beforeShow(() => end(2));
      page(2).failToLoad();
      await settle();
      beforeShow(() => page(3).destroy());
      page(3).failToLoad();
      await settle();
      expect(shown).toHaveLength(2);
      expect(page(2).loadURL).not.toHaveBeenCalled();
      expect(page(3).loadURL).not.toHaveBeenCalled();
      expect(notifications()).toEqual([]);
    });

    it('keeps quiet when the page is destroyed while the offline page loads', async () => {
      const { page, settle, notifications } = await setUp();
      page(0).loadURL.mockImplementationOnce(async () => page(0).destroy());
      page(0).failToLoad();
      await settle();
      expect(notifications()).toEqual([]);
    });

    it.each<[string, (setup: Awaited<ReturnType<typeof setUp>>) => void]>([
      [
        'the page is destroyed',
        ({ page, end }) => {
          end(0);
          page(0).destroy();
        },
      ],
      ['the app shuts down', ({ shutDown }) => shutDown()],
    ])('removes its listeners and the notification when %s', async (_label, happen) => {
      const setup = await setUp();
      setup.page(0).failToLoad();
      await setup.settle();
      expect(setup.page(0).events).toBeGreaterThan(0);

      happen(setup);
      expect(setup.page(0).events).toBe(0);
      expect(setup.notifications()[0]?.close).toHaveBeenCalledTimes(1);
      setup.page(0).failToLoad();
      await setup.settle();
      expect(setup.page(0).loadURL).toHaveBeenCalledTimes(1);
    });
  });
  describe('IPC handler replies', () => {
    it('replies true when fetch succeeds and skips events without reply', async () => {
      electronMock.net.fetch = vi.fn().mockResolvedValue({ ok: true });
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const cfg = getOnlineIpc();
      expect(cfg.validator({ attemptId: 'ok-1' })).toEqual({ attemptId: 'ok-1' });
      expect(() => cfg.validator(undefined)).toThrow();
      cfg.handler({ attemptId: 'skip' }, {});
      const event = makeReplyEvent(1);
      cfg.handler({ attemptId: 'ok-1' }, event);
      await vi.waitFor(() =>
        expect(event.reply).toHaveBeenCalledWith('onlineStatus', {
          attemptId: 'ok-1',
          outcome: 'online',
        })
      );
      electronMock.net.reset();
    });

    it('replies network-error without error text when the probe rejects', async () => {
      electronMock.net.fetch = vi
        .fn()
        .mockRejectedValue(new Error('getaddrinfo ENOTFOUND www.google.com?token=secret'));
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const event = makeReplyEvent(2);
      getOnlineIpc().handler({ attemptId: 'down-1' }, event);
      await vi.waitFor(() => expect(event.reply).toHaveBeenCalledTimes(1));
      expect(event.reply).toHaveBeenCalledWith('onlineStatus', {
        attemptId: 'down-1',
        outcome: 'network-error',
      });
      const { default: log } = await import('electron-log');
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(
        '[Connectivity] Probe failed: network-error'
      );
      electronMock.net.reset();
    });

    it.each([
      [503, { outcome: 'http-error', httpStatus: 503 }],
      [404, { outcome: 'http-error', httpStatus: 404 }],
      [302, { outcome: 'http-error', httpStatus: 302 }],
      [0, { outcome: 'network-error' }],
      [undefined, { outcome: 'network-error' }],
    ])('classifies a non-OK response with status %s', async (status, expected) => {
      electronMock.net.fetch = vi.fn().mockResolvedValue({ ok: false, status });
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const event = makeReplyEvent(3);
      getOnlineIpc().handler({ attemptId: 'http-1' }, event);
      await vi.waitFor(() => expect(event.reply).toHaveBeenCalledTimes(1));
      expect(event.reply).toHaveBeenCalledWith('onlineStatus', {
        attemptId: 'http-1',
        ...expected,
      });
      electronMock.net.reset();
    });

    it('sends the probe without credentials and past the HTTP cache', async () => {
      electronMock.net.fetch = vi.fn().mockResolvedValue({ ok: true });
      const feature = await import('./inOnline.js');
      feature.default(makeFakeWindow() as unknown as Electron.BrowserWindow);
      getOnlineIpc().handler({ attemptId: 'options' }, makeReplyEvent(5));
      expect(electronMock.net.fetch).toHaveBeenCalledWith(
        'https://www.google.com/generate_204',
        expect.objectContaining({ method: 'HEAD', cache: 'no-store', credentials: 'omit' })
      );
    });

    it('keeps response.ok as the only success policy', async () => {
      electronMock.net.fetch = vi.fn().mockResolvedValue({ ok: true, status: 503 });
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const event = makeReplyEvent(4);
      getOnlineIpc().handler({ attemptId: 'ok-policy' }, event);
      await vi.waitFor(() => expect(event.reply).toHaveBeenCalledTimes(1));
      expect(event.reply).toHaveBeenCalledWith('onlineStatus', {
        attemptId: 'ok-policy',
        outcome: 'online',
      });
      electronMock.net.reset();
    });
  });

  // ── IPC handler configuration ─────────────────────────────────────────────

  describe('IPC handler configuration', () => {
    it('handler includes validator', async () => {
      mockDefineIPC.mockReturnValue(vi.fn());
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;

      const feature = await import('./inOnline.js');
      feature.default(win);

      expect(mockDefineIPC).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'checkIfOnline',
          validator: expect.any(Function),
        })
      );
    });

    it('does not rate-limit a replacement before supersession', async () => {
      mockDefineIPC.mockReturnValue(vi.fn());
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;

      const feature = await import('./inOnline.js');
      feature.default(win);

      expect(mockDefineIPC.mock.calls[0]?.[0]).not.toHaveProperty('rateLimit');
      expect(mockDefineIPC.mock.calls[0]?.[0]).not.toHaveProperty('deduplicate', true);
    });
  });

  describe('attempt-aware probes', () => {
    function stubPendingFetch() {
      const pending: Array<{
        resolve: (value: { ok: boolean; status?: number }) => void;
        reject: (reason?: unknown) => void;
        signal?: AbortSignal;
        aborted: boolean;
      }> = [];
      const fetchMock = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        return new Promise<{ ok: boolean; status?: number }>((resolve, reject) => {
          const signal = init?.signal;
          const entry = {
            resolve,
            reject,
            signal,
            aborted: Boolean(signal?.aborted),
          };
          const onAbort = (): void => {
            entry.aborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          };
          if (signal?.aborted) {
            onAbort();
            pending.push(entry);
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
          pending.push(entry);
        });
      });
      electronMock.net.fetch = fetchMock;
      return { fetchMock, pending };
    }

    afterEach(() => {
      vi.useRealTimers();
      electronMock.net.reset();
    });

    it('cancels only the matching sender and attempt, including a coalesced start', async () => {
      vi.useFakeTimers();
      const { pending, fetchMock } = stubPendingFetch();
      const feature = await import('./inOnline.js');
      feature.default();
      const first = makeReplyEvent(101);
      const second = makeReplyEvent(102);
      const cfg = getOnlineIpc();
      cfg.handler({ attemptId: 'first' }, first);
      cfg.handler({ attemptId: 'other' }, second);
      cfg.handler({ operation: 'cancel', attemptId: 'other' }, first);
      expect(pending[0]?.aborted).toBe(false);
      expect(pending[1]?.aborted).toBe(false);
      cfg.handler({ operation: 'cancel', attemptId: 'first' }, first);
      expect(pending[0]?.aborted).toBe(true);
      cfg.handler({ attemptId: 'queued' }, first);
      cfg.handler({ operation: 'cancel', attemptId: 'first' }, first);
      cfg.handler({ operation: 'cancel', attemptId: 'queued' }, first);
      await vi.advanceTimersByTimeAsync(feature.ONLINE_FETCH_MIN_INTERVAL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(first.reply).not.toHaveBeenCalled();
      pending[1]?.resolve({ ok: true });
      await vi.waitFor(() =>
        expect(second.reply).toHaveBeenCalledWith('onlineStatus', {
          attemptId: 'other',
          outcome: 'online',
        })
      );
      cfg.handler({ operation: 'cancel', attemptId: 'other' }, second);
      expect(second.reply).toHaveBeenCalledTimes(1);
      feature.cleanupConnectivityHandler();
    });

    it('lets a fast second probe reply and drops the slow first result', async () => {
      vi.useFakeTimers();
      const { pending, fetchMock } = stubPendingFetch();
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const event = makeReplyEvent(10);
      const cfg = getOnlineIpc();

      cfg.handler({ attemptId: 'slow' }, event);
      cfg.handler({ attemptId: 'fast' }, event);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(pending[0]?.aborted).toBe(true);

      await vi.advanceTimersByTimeAsync(feature.ONLINE_FETCH_MIN_INTERVAL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      pending[1]?.resolve({ ok: true });
      await vi.waitFor(() =>
        expect(event.reply).toHaveBeenCalledWith('onlineStatus', {
          attemptId: 'fast',
          outcome: 'online',
        })
      );
      expect(event.reply).toHaveBeenCalledTimes(1);
      feature.cleanupConnectivityHandler();
    });

    it('replaces a same-sender probe immediately and coalesces the fetch', async () => {
      vi.useFakeTimers();
      const { pending, fetchMock } = stubPendingFetch();
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const event = makeReplyEvent(11);
      const cfg = getOnlineIpc();

      cfg.handler({ attemptId: 'first' }, event);
      cfg.handler({ attemptId: 'second' }, event);
      cfg.handler({ attemptId: 'third' }, event);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(pending[0]?.aborted).toBe(true);

      await vi.advanceTimersByTimeAsync(feature.ONLINE_FETCH_MIN_INTERVAL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      pending[1]?.resolve({ ok: true });
      await vi.waitFor(() =>
        expect(event.reply).toHaveBeenCalledWith('onlineStatus', {
          attemptId: 'third',
          outcome: 'online',
        })
      );
      expect(event.reply).toHaveBeenCalledTimes(1);
      feature.cleanupConnectivityHandler();
    });

    it('does not let a reused attemptId abort the replacement', async () => {
      vi.useFakeTimers();
      const { pending, fetchMock } = stubPendingFetch();
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const event = makeReplyEvent(12);
      const cfg = getOnlineIpc();

      cfg.handler({ attemptId: 'reused' }, event);
      cfg.handler({ attemptId: 'reused' }, event);
      expect(pending[0]?.aborted).toBe(true);

      await vi.advanceTimersByTimeAsync(feature.ONLINE_FETCH_MIN_INTERVAL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      pending[1]?.resolve({ ok: true });
      await vi.waitFor(() =>
        expect(event.reply).toHaveBeenCalledWith('onlineStatus', {
          attemptId: 'reused',
          outcome: 'online',
        })
      );
      expect(event.reply).toHaveBeenCalledTimes(1);
      feature.cleanupConnectivityHandler();
    });

    it('keeps different senders independent', async () => {
      const { pending } = stubPendingFetch();
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const first = makeReplyEvent(21);
      const second = makeReplyEvent(22);
      const cfg = getOnlineIpc();

      cfg.handler({ attemptId: 'sender-a' }, first);
      cfg.handler({ attemptId: 'sender-b' }, second);
      await vi.waitFor(() => expect(pending.length).toBe(2));

      pending[0]?.resolve({ ok: true });
      pending[1]?.resolve({ ok: false, status: 503 });
      await vi.waitFor(() =>
        expect(first.reply).toHaveBeenCalledWith('onlineStatus', {
          attemptId: 'sender-a',
          outcome: 'online',
        })
      );
      await vi.waitFor(() =>
        expect(second.reply).toHaveBeenCalledWith('onlineStatus', {
          attemptId: 'sender-b',
          outcome: 'http-error',
          httpStatus: 503,
        })
      );
    });

    it('aborts and does not reply when the sender is destroyed', async () => {
      const { pending } = stubPendingFetch();
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const event = makeReplyEvent(31);
      getOnlineIpc().handler({ attemptId: 'dying' }, event);
      await vi.waitFor(() => expect(pending.length).toBe(1));

      event.sender.destroy();
      expect(pending[0]?.aborted).toBe(true);
      pending[0]?.resolve({ ok: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(event.reply).not.toHaveBeenCalled();
    });

    it('does not start a probe for an already-destroyed sender', async () => {
      const { fetchMock } = stubPendingFetch();
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const event = makeReplyEvent(32);
      event.sender._destroyed = true;
      getOnlineIpc().handler({ attemptId: 'gone' }, event);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(event.reply).not.toHaveBeenCalled();
    });

    it('uses a final liveness check when destroy races the reply', async () => {
      const { pending } = stubPendingFetch();
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const event = makeReplyEvent(33);
      getOnlineIpc().handler({ attemptId: 'race' }, event);
      await vi.waitFor(() => expect(pending.length).toBe(1));

      event.sender._destroyed = true;
      pending[0]?.resolve({ ok: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(event.reply).not.toHaveBeenCalled();
    });

    it('swallows a reply throw after the liveness check', async () => {
      const { pending } = stubPendingFetch();
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const event = makeReplyEvent(34);
      event.reply.mockImplementation(() => {
        throw new Error('sender gone during send');
      });
      getOnlineIpc().handler({ attemptId: 'send-race' }, event);
      await vi.waitFor(() => expect(pending.length).toBe(1));
      pending[0]?.resolve({ ok: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(event.reply).toHaveBeenCalledTimes(1);
    });

    it('aborts in-flight work on feature cleanup and emits no reply', async () => {
      const { pending } = stubPendingFetch();
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const event = makeReplyEvent(41);
      getOnlineIpc().handler({ attemptId: 'cleanup' }, event);
      await vi.waitFor(() => expect(pending.length).toBe(1));

      feature.cleanupConnectivityHandler();
      expect(pending[0]?.aborted).toBe(true);
      pending[0]?.resolve({ ok: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(event.reply).not.toHaveBeenCalled();
    });

    it('settles an aborted probe during cleanup without throwing', async () => {
      const settled = vi.fn();
      electronMock.net.fetch = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        return new Promise((_resolve, reject) => {
          const signal = init?.signal;
          const finish = (): void => {
            settled();
            reject(new DOMException('Aborted', 'AbortError'));
          };
          if (signal?.aborted) {
            finish();
            return;
          }
          signal?.addEventListener('abort', finish, { once: true });
        });
      });
      const win = makeFakeWindow() as unknown as Electron.BrowserWindow;
      const feature = await import('./inOnline.js');
      feature.default(win);
      const event = makeReplyEvent(42);
      getOnlineIpc().handler({ attemptId: 'shutdown' }, event);

      expect(() => feature.cleanupConnectivityHandler()).not.toThrow();
      await vi.waitFor(() => expect(settled).toHaveBeenCalled());
      expect(event.reply).not.toHaveBeenCalled();
    });
  });

  describe('probe deadlines and races', () => {
    const PROBE_DEADLINE_MS = 5_000;

    function stubDeadlineFetch(options: { honorAbort: boolean }) {
      const pending: Array<{
        signal: AbortSignal | undefined;
        resolve: (value: { ok: boolean; status?: number }) => void;
      }> = [];
      const fetchMock = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        return new Promise<{ ok: boolean; status?: number }>((resolve, reject) => {
          const signal = init?.signal;
          pending.push({ signal, resolve });
          if (options.honorAbort) {
            signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true }
            );
          }
        });
      });
      electronMock.net.fetch = fetchMock;
      return { fetchMock, pending };
    }

    async function startFeature() {
      const feature = await import('./inOnline.js');
      feature.default(makeFakeWindow() as unknown as Electron.BrowserWindow);
      return feature;
    }

    afterEach(() => {
      vi.useRealTimers();
      electronMock.net.reset();
    });

    it('replies timeout exactly once when the probe deadline elapses', async () => {
      vi.useFakeTimers();
      stubDeadlineFetch({ honorAbort: true });
      const feature = await startFeature();
      const event = makeReplyEvent(51);
      getOnlineIpc().handler({ attemptId: 'slow' }, event);

      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS - 1);
      expect(event.reply).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(event.reply).toHaveBeenCalledTimes(1);
      expect(event.reply).toHaveBeenCalledWith('onlineStatus', {
        attemptId: 'slow',
        outcome: 'timeout',
      });
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS * 2);
      expect(event.reply).toHaveBeenCalledTimes(1);
      const { default: log } = await import('electron-log');
      expect(log.warn).toHaveBeenCalledExactlyOnceWith('[Connectivity] Probe failed: timeout');
      feature.cleanupConnectivityHandler();
    });

    it('tells a timeout, a cancellation and a failure apart whatever error the stack reports', async () => {
      vi.useFakeTimers();
      const pending: Array<{ reject: (reason: Error) => void }> = [];
      electronMock.net.fetch = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        return new Promise<never>((_resolve, reject) => {
          pending.push({ reject });
          init?.signal?.addEventListener('abort', () => reject(new Error('net::ERR_ABORTED')));
        });
      });
      const feature = await startFeature();
      const handler = getOnlineIpc().handler;

      const slow = makeReplyEvent(58);
      handler({ attemptId: 'slow' }, slow);
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS);
      expect(slow.reply).toHaveBeenCalledWith('onlineStatus', {
        attemptId: 'slow',
        outcome: 'timeout',
      });

      const cancelled = makeReplyEvent(59);
      handler({ attemptId: 'gone' }, cancelled);
      handler({ attemptId: 'gone', operation: 'cancel' }, cancelled);
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS);
      expect(cancelled.reply).not.toHaveBeenCalled();

      const failed = makeReplyEvent(60);
      handler({ attemptId: 'refused' }, failed);
      pending.at(-1)?.reject(new DOMException('Aborted by the stack', 'AbortError'));
      await vi.advanceTimersByTimeAsync(0);
      expect(failed.reply).toHaveBeenCalledWith('onlineStatus', {
        attemptId: 'refused',
        outcome: 'network-error',
      });
      feature.cleanupConnectivityHandler();
    });

    it('lets a response one tick before the deadline win with no timeout after it', async () => {
      vi.useFakeTimers();
      const { pending } = stubDeadlineFetch({ honorAbort: true });
      const feature = await startFeature();
      const event = makeReplyEvent(52);
      getOnlineIpc().handler({ attemptId: 'edge' }, event);

      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS - 1);
      pending[0]?.resolve({ ok: false, status: 503 });
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS * 2);
      expect(event.reply).toHaveBeenCalledTimes(1);
      expect(event.reply).toHaveBeenCalledWith('onlineStatus', {
        attemptId: 'edge',
        outcome: 'http-error',
        httpStatus: 503,
      });
      feature.cleanupConnectivityHandler();
    });

    it('reports timeout for a late success once the deadline already elapsed', async () => {
      vi.useFakeTimers();
      const { pending } = stubDeadlineFetch({ honorAbort: false });
      const feature = await startFeature();
      const event = makeReplyEvent(53);
      getOnlineIpc().handler({ attemptId: 'late' }, event);

      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS);
      expect(pending[0]?.signal?.aborted).toBe(true);
      expect(event.reply).not.toHaveBeenCalled();
      pending[0]?.resolve({ ok: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(event.reply).toHaveBeenCalledTimes(1);
      expect(event.reply).toHaveBeenCalledWith('onlineStatus', {
        attemptId: 'late',
        outcome: 'timeout',
      });
      feature.cleanupConnectivityHandler();
    });

    it('stays silent for a superseded probe whose own deadline passes', async () => {
      vi.useFakeTimers();
      const { fetchMock } = stubDeadlineFetch({ honorAbort: true });
      const feature = await startFeature();
      const event = makeReplyEvent(54);
      const cfg = getOnlineIpc();
      cfg.handler({ attemptId: 'a' }, event);
      cfg.handler({ attemptId: 'b' }, event);

      await vi.advanceTimersByTimeAsync(feature.ONLINE_FETCH_MIN_INTERVAL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS - 1);
      expect(event.reply).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(event.reply).toHaveBeenCalledTimes(1);
      expect(event.reply).toHaveBeenCalledWith('onlineStatus', {
        attemptId: 'b',
        outcome: 'timeout',
      });
      feature.cleanupConnectivityHandler();
    });

    it('stays silent when cleanup lands just before the deadline', async () => {
      vi.useFakeTimers();
      stubDeadlineFetch({ honorAbort: true });
      const feature = await startFeature();
      const event = makeReplyEvent(55);
      getOnlineIpc().handler({ attemptId: 'cleanup-edge' }, event);

      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS - 1);
      feature.cleanupConnectivityHandler();
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS * 2);
      expect(event.reply).not.toHaveBeenCalled();
    });

    it('stays silent when the sender is destroyed just before the deadline', async () => {
      vi.useFakeTimers();
      stubDeadlineFetch({ honorAbort: true });
      const feature = await startFeature();
      const event = makeReplyEvent(56);
      getOnlineIpc().handler({ attemptId: 'destroy-edge' }, event);

      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS - 1);
      event.sender.destroy();
      await vi.advanceTimersByTimeAsync(PROBE_DEADLINE_MS * 2);
      expect(event.reply).not.toHaveBeenCalled();
      feature.cleanupConnectivityHandler();
    });

    it.each([
      [{ ok: true }, 'online'],
      [{ ok: false, status: 500 }, 'http-error'],
    ])('emits a payload the shared validator round-trips for %o', async (response, outcome) => {
      electronMock.net.fetch = vi.fn().mockResolvedValue(response);
      const feature = await startFeature();
      const event = makeReplyEvent(57);
      getOnlineIpc().handler({ attemptId: 'contract' }, event);
      await vi.waitFor(() => expect(event.reply).toHaveBeenCalledTimes(1));
      const payload = event.reply.mock.calls[0]?.[1];
      expect(validateOnlineStatusData(payload)).toEqual(payload);
      expect(payload).toMatchObject({ outcome });
      feature.cleanupConnectivityHandler();
    });
  });
});
