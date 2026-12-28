/**
 * IPC Communication Integration Tests
 * Tests inter-process communication between main and renderer
 */

import {
  test,
  expect,
  dockBadge,
  isMainWindowVisible,
  sendIPCFromMain,
  waitForAllFeatures,
} from '../helpers/electron-test';
import type { getPerformanceMonitor } from '../../src/main/utils/lifecycle/performanceMonitor.js';
import { IPC_CHANNELS, RATE_LIMITS } from '../../src/shared/constants';
import {
  isSafeObject,
  sanitizeHTML,
  validateBoolean,
  validateString,
} from '../../src/shared/dataValidators';
import type {} from '../../src/shared/types/bridge.js';
import type { OnlineStatusData } from '../../src/shared/types/domain';
import type { IAccountWindowManager } from '../../src/shared/types/window';
import { validateExternalURL } from '../../src/shared/urlValidators';

const FAVICON = 'https://example.com/favicon.ico';

/** How many messages of a channel have reached the handler of the app, past limit and validation. */
function handledMessages(app, channel: string): Promise<number> {
  return app.evaluate((_electron, name: string) => {
    const getMonitor: typeof getPerformanceMonitor = Reflect.get(
      globalThis,
      '__gogchatIPCPerformance'
    );
    return getMonitor()
      .getIpcLatencySamples()
      .filter((sample) => sample.channel === name).length;
  }, channel);
}

/** Record what arrives in main on a channel, before the app limits or checks it. */
async function recordMessages(app, channel: string): Promise<() => Promise<unknown[]>> {
  await app.evaluate(({ ipcMain }, name: string) => {
    const payloads: unknown[] = [];
    Reflect.set(globalThis, '__receivedMessages', payloads);
    ipcMain.on(name, (_event, payload) => payloads.push(payload));
  }, channel);
  return () => app.evaluate(() => Reflect.get(globalThis, '__receivedMessages'));
}

test.describe('IPC Communication', () => {
  test.beforeEach(({ electronApp }) => waitForAllFeatures(electronApp));

  test('should handle unread count updates', async ({ electronApp, mainWindow }) => {
    await mainWindow.evaluate(() => window.gogchat.sendUnreadCount(5));
    await expect.poll(() => dockBadge(electronApp)).toBe('5');

    await mainWindow.evaluate(() => window.gogchat.sendUnreadCount(0));
    await expect.poll(() => dockBadge(electronApp)).toBe('');
  });

  test('should handle favicon changes', async ({ electronApp, mainWindow }) => {
    await mainWindow.evaluate(() => window.gogchat.sendUnreadCount(3));
    await expect.poll(() => dockBadge(electronApp)).toBe('3');

    // The badge got lost. A changed favicon makes the app draw the count again.
    await electronApp.evaluate(({ app }) => app.dock.setBadge(''));
    await mainWindow.evaluate((href) => window.gogchat.sendFaviconChanged(href), FAVICON);
    await expect.poll(() => dockBadge(electronApp)).toBe('3');
  });

  test('should handle notification clicks', async ({ electronApp, mainWindow }) => {
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
    await expect.poll(() => isMainWindowVisible(electronApp)).toBe(false);

    await mainWindow.evaluate(() => window.gogchat.sendNotificationClicked());
    await expect.poll(() => isMainWindowVisible(electronApp)).toBe(true);
  });

  test('should handle online status checks', async ({ electronApp, mainWindow }) => {
    await electronApp.evaluate(({ net }) => {
      net.fetch = async () => new Response(null, { status: 204 });
    });

    const status = await mainWindow.evaluate(
      () =>
        new Promise<OnlineStatusData>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('No answer to checkIfOnline')), 10_000);
          const off = window.gogchat.onOnlineStatus((answer) => {
            clearTimeout(timer);
            off();
            resolve(answer);
          });
          window.gogchat.checkIfOnline('attempt-1');
        })
    );
    expect(status).toEqual({ attemptId: 'attempt-1', outcome: 'online' });
  });

  test('should handle search shortcut', async ({ electronApp, mainWindow }) => {
    const heard = () => mainWindow.evaluate(() => Reflect.get(window, '__heard'));
    await mainWindow.evaluate(() => {
      const calls: string[] = [];
      Reflect.set(window, '__heard', calls);
      Reflect.set(
        window,
        '__stopFirst',
        window.gogchat.onSearchShortcut(() => calls.push('first'))
      );
      window.gogchat.onSearchShortcut(() => calls.push('second'));
    });

    await sendIPCFromMain(electronApp, IPC_CHANNELS.SEARCH_SHORTCUT);
    await expect.poll(heard).toEqual(['first', 'second']);

    // Nothing arrives any more after a page has unsubscribed.
    await mainWindow.evaluate(() => Reflect.get(window, '__stopFirst')());
    await sendIPCFromMain(electronApp, IPC_CHANNELS.SEARCH_SHORTCUT);
    await expect.poll(heard).toEqual(['first', 'second', 'second']);
  });

  test('should validate IPC message data', async ({ electronApp, mainWindow }) => {
    const received = await recordMessages(electronApp, IPC_CHANNELS.UNREAD_COUNT);
    await mainWindow.evaluate(() => window.gogchat.sendUnreadCount(3));
    await expect.poll(() => dockBadge(electronApp)).toBe('3');

    await mainWindow.evaluate(
      ({ counts, href }) => {
        for (const count of counts) window.gogchat.sendUnreadCount(count as number);
        // Messages arrive in order: once this one is handled, main has seen everything before it.
        window.gogchat.sendFaviconChanged(href);
      },
      { counts: [-1, 10_000, 'invalid', null, undefined, NaN], href: FAVICON }
    );
    await expect.poll(() => handledMessages(electronApp, IPC_CHANNELS.FAVICON_CHANGED)).toBe(1);

    expect(await received()).toEqual([3]);
    expect(await dockBadge(electronApp)).toBe('3');
  });

  test('should handle rate limiting', async ({ electronApp, mainWindow }) => {
    const received = await recordMessages(electronApp, IPC_CHANNELS.UNREAD_COUNT);
    await mainWindow.evaluate(() => {
      for (let count = 1; count <= 20; count++) window.gogchat.sendUnreadCount(count);
    });
    await expect.poll(async () => (await received()).length).toBe(20);

    expect(await handledMessages(electronApp, IPC_CHANNELS.UNREAD_COUNT)).toBe(
      RATE_LIMITS.IPC_UNREAD_COUNT
    );
    expect(await dockBadge(electronApp)).toBe(String(RATE_LIMITS.IPC_UNREAD_COUNT));

    // The limit counts per second, so the badge follows again after a busy moment.
    await expect
      .poll(async () => {
        await mainWindow.evaluate(() => window.gogchat.sendUnreadCount(42));
        return dockBadge(electronApp);
      })
      .toBe('42');
  });
});

test.describe('IPC Security', () => {
  test('should enforce rate limiting on IPC channels', async ({ electronApp, mainWindow }) => {
    await waitForAllFeatures(electronApp);
    await mainWindow.evaluate((href) => {
      for (let count = 0; count < 50; count++) window.gogchat.sendUnreadCount(count);
      window.gogchat.sendFaviconChanged(href);
    }, FAVICON);

    // Each channel has a limit of its own: a flood on one does not hold back the other.
    await expect.poll(() => handledMessages(electronApp, IPC_CHANNELS.FAVICON_CHANGED)).toBe(1);
    expect(await handledMessages(electronApp, IPC_CHANNELS.UNREAD_COUNT)).toBe(
      RATE_LIMITS.IPC_UNREAD_COUNT
    );
  });

  test('should reject invalid payloads without crashing', async ({ electronApp, mainWindow }) => {
    await waitForAllFeatures(electronApp);
    await mainWindow.evaluate(() => window.gogchat.sendUnreadCount(3));
    await expect.poll(() => dockBadge(electronApp)).toBe('3');

    const invalidPayloads = [
      null,
      undefined,
      NaN,
      -1,
      10_000,
      'string',
      { count: -1 },
      { count: 100000 },
      { count: 'invalid' },
      [],
      [1, 2, 3],
    ];
    // The preload script would refuse these, so they go to the handlers of main directly, as
    // messages of a page that got around it. The clock moves on for the rate limit.
    const badges = await electronApp.evaluate(
      ({ app, ipcMain }, input: { channel: string; payloads: unknown[] }) => {
        const getManager: () => IAccountWindowManager = Reflect.get(
          globalThis,
          '__gogchatGetAccountWindowManager'
        );
        const event = { sender: getManager().getAccountWebContents(0 as never) };
        const realNow = Date.now;
        let now = realNow();
        Date.now = () => now;
        try {
          return input.payloads.map((payload) => {
            now += 1000;
            ipcMain.emit(input.channel, event, payload);
            return app.dock.getBadge();
          });
        } finally {
          Date.now = realNow;
        }
      },
      { channel: IPC_CHANNELS.UNREAD_COUNT, payloads: invalidPayloads }
    );

    expect(badges).toEqual(invalidPayloads.map(() => '3'));
    expect(await handledMessages(electronApp, IPC_CHANNELS.UNREAD_COUNT)).toBe(1);
  });

  test('should sanitize HTML in string payloads', () => {
    const xssPayloads = [
      '<script>alert(1)</script>',
      'javascript:alert(1)',
      '<img src=x onerror=alert(1)>',
      'onclick=alert(1)',
      '<a href="javascript:void(0)">',
    ];

    for (const payload of xssPayloads) {
      const sanitized = sanitizeHTML(payload);
      expect(sanitized.includes('<')).toBe(false);
      expect(sanitized.includes('>')).toBe(false);
    }
  });

  test('should give the page no channel besides the known messages', async ({ mainWindow }) => {
    const offered = await mainWindow.evaluate(() => ({
      messages: Object.keys(window.gogchat).sort(),
      nodeGlobals: ['require', 'process', 'ipcRenderer', 'electron'].filter(
        (name) => name in window
      ),
    }));

    expect(offered).toEqual({
      messages: [
        'checkIfOnline',
        'onOnlineStatus',
        'onSearchShortcut',
        'reportPasskeyFailure',
        'sendFaviconChanged',
        'sendNotificationClicked',
        'sendUnreadCount',
      ],
      nodeGlobals: [],
    });
  });

  test('should validate boolean conversion correctly', () => {
    expect(validateBoolean(true)).toBe(true);
    expect(validateBoolean(false)).toBe(false);
    expect(validateBoolean('true')).toBe(true);
    expect(validateBoolean('false')).toBe(false);
    expect(validateBoolean(1)).toBe(true);
    expect(validateBoolean(0)).toBe(false);
  });

  test('should validate string length limits', () => {
    expect(validateString('x'.repeat(100), 100)).toBe('x'.repeat(100));
    expect(() => validateString('x'.repeat(101), 100)).toThrow('exceeds maximum length');
  });

  test('should reject unsafe URLs in external URL validator', () => {
    const unsafeUrls = [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox("hello")',
    ];
    for (const url of unsafeUrls) {
      expect(() => validateExternalURL(url)).toThrow();
    }
  });

  test('should use safe object validation', () => {
    expect(isSafeObject({ a: 1 })).toBe(true);
    expect(isSafeObject(null)).toBe(false);
    expect(isSafeObject([1, 2, 3])).toBe(false);
    expect(isSafeObject(new Date())).toBe(false);
  });
});
