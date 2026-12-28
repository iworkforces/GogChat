/**
 * Parking of secondary accounts in the built app (BrowserWindow backend).
 *
 * Closing the main window hides the app and parks the other accounts, which
 * destroys their windows. A page outside Chat is a login in progress and stays.
 * Returning to the app brings the parked accounts back.
 */

import path from 'node:path';

import { electronHarnessFileUrl, expect, test } from '../helpers/electron-test.js';
import type { LaunchedElectronApp } from '../helpers/electron-test.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const LOGIN_URL = 'https://login.example.com/saml';
const ON_CHAT = 1;
const SIGNING_IN = 2;

interface Manager {
  createAccountWindow: (url: string, index: number) => Electron.BrowserWindow;
  clearBootstrap: (index: number) => void;
  getAccountWindow: (index: number) => Electron.BrowserWindow | null;
  focusAccount: (index: number) => void;
  isDehydrated: (index: number) => boolean;
}

test.use({ appPath: PROJECT_ROOT });

/** Open an account whose pages are served locally, and wait until its page has loaded. */
function openAccount(app: LaunchedElectronApp, index: number, url: string): Promise<string> {
  return app.evaluate(
    async ({ session }, request) => {
      const manager = (
        Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
      )();
      session
        .fromPartition(`persist:account-${request.index}`)
        .protocol.handle('https', ({ url: loaded }) => {
          const loads = (Reflect.get(globalThis, '__pageLoads') as string[] | undefined) ?? [];
          Reflect.set(globalThis, '__pageLoads', [...loads, loaded]);
          return new Response('<title>local</title>', {
            headers: { 'content-type': 'text/html' },
          });
        });
      const { webContents } = manager.createAccountWindow(request.url, request.index);
      if (webContents.isLoading()) {
        await new Promise<void>((resolve) => webContents.once('did-stop-loading', () => resolve()));
      }
      manager.clearBootstrap(request.index);
      return webContents.getURL();
    },
    { index, url }
  );
}

/** closeToTray, which parks the accounts, is a deferred feature. */
function waitForCloseToTray(app: LaunchedElectronApp): Promise<void> {
  return expect
    .poll(() =>
      app.evaluate(() => {
        const get = Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as
          (() => Manager) | undefined;
        return (get?.().getAccountWindow(0)?.listenerCount('close') ?? 0) > 0;
      })
    )
    .toBe(true);
}

test('closing the main window parks an account on Chat and keeps one that is signing in', async ({
  electronApp,
}) => {
  await waitForCloseToTray(electronApp);
  expect(await openAccount(electronApp, ON_CHAT, 'https://chat.google.com/room/abc')).toBe(
    'https://chat.google.com/room/abc'
  );
  expect(await openAccount(electronApp, SIGNING_IN, LOGIN_URL)).toBe(LOGIN_URL);

  const after = await electronApp.evaluate(
    (_electron, indices) => {
      const manager = (
        Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
      )();
      manager.getAccountWindow(0)?.close();
      return indices.map((index) => ({
        parked: manager.isDehydrated(index),
        alive: manager.getAccountWindow(index)?.isDestroyed() === false,
      }));
    },
    [0, ON_CHAT, SIGNING_IN]
  );

  expect(after).toEqual([
    { parked: false, alive: true },
    { parked: true, alive: false },
    { parked: false, alive: true },
  ]);
});

test('returning to the app brings every parked account back without taking focus', async ({
  electronApp,
}) => {
  const room = (index: number): string => `https://chat.google.com/u/${index}/room/abc`;
  /** Account 2 does not exist. */
  const secondary = [1, 3];
  /** Inside the work area: macOS moves a window that reaches past its edge when it is shown. */
  const NORMAL = await electronApp.evaluate(({ screen }) => {
    const { x, y } = screen.getPrimaryDisplay().workArea;
    return { x: x + 40, y: y + 20, width: 760, height: 600 };
  });

  const park = (): Promise<{ hidden: boolean; parked: boolean[] }> =>
    electronApp.evaluate(({ app }, indices) => {
      const manager = (
        Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
      )();
      Reflect.set(globalThis, '__pageLoads', []);
      const hidden = new Promise<boolean>((resolve) => {
        app.once('did-resign-active', () => resolve(app.isHidden()));
      });
      manager.getAccountWindow(0)?.close();
      const parked = indices.map((index) => manager.isDehydrated(index));
      return hidden.then((isHidden) => ({ hidden: isHidden, parked }));
    }, secondary);

  const state = () =>
    electronApp.evaluate(({ BrowserWindow }) => {
      const manager = (
        Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
      )();
      const windows = [0, 1, 2, 3].map((index) => manager.getAccountWindow(index));
      return {
        visible: windows.map((window) => window?.isVisible()),
        focused: windows.indexOf(BrowserWindow.getFocusedWindow()),
        pages: windows.slice(1).map((window) => window?.webContents.getURL()),
        loads: (Reflect.get(globalThis, '__pageLoads') as string[]).toSorted(),
        maximized: windows.map((window) => window?.isMaximized()),
        bounds: windows[1]?.getBounds(),
      };
    });

  const everythingBack = {
    visible: [true, true, undefined, true],
    pages: [room(1), undefined, room(3)],
    loads: [room(1), room(3)],
    maximized: [false, false, undefined, true],
    bounds: NORMAL,
  };

  await waitForCloseToTray(electronApp);
  for (const index of secondary) {
    expect(await openAccount(electronApp, index, room(index))).toBe(room(index));
  }
  await electronApp.evaluate((_electron, bounds) => {
    const manager = (
      Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
    )();
    manager.getAccountWindow(1)?.setBounds(bounds);
    manager.getAccountWindow(1)?.showInactive();
    manager.getAccountWindow(3)?.maximize();
    manager.focusAccount(0);
  }, NORMAL);
  await expect.poll(async () => (await state()).visible).toEqual([true, true, undefined, true]);
  await expect.poll(async () => (await state()).focused).toBe(0);

  // As with Cmd+Tab: the app becomes active, and no Dock click is reported.
  expect(await park()).toEqual({ hidden: true, parked: [true, true] });
  await electronApp.evaluate(({ app }) => app.focus({ steal: true }));
  await expect.poll(state).toEqual({ ...everythingBack, focused: 0 });

  // A notification of account 1 activates the app too, and its click then goes to account 1.
  expect(await park()).toEqual({ hidden: true, parked: [true, true] });
  await electronApp.evaluate(({ app }) => {
    const manager = (
      Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
    )();
    app.focus({ steal: true });
    manager.focusAccount(1);
  });
  await expect.poll(state).toEqual({ ...everythingBack, focused: 1 });
});
