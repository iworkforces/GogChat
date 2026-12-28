/**
 * Parking of secondary accounts in the built app (BrowserWindow backend).
 *
 * Closing the main window hides the app and parks the other accounts, which
 * destroys their windows. A page outside Chat is a login in progress and stays.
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
        .protocol.handle(
          'https',
          () => new Response('<title>local</title>', { headers: { 'content-type': 'text/html' } })
        );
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

test('closing the main window parks an account on Chat and keeps one that is signing in', async ({
  electronApp,
}) => {
  await expect
    .poll(() =>
      electronApp.evaluate(() => {
        const get = Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as
          (() => Manager) | undefined;
        // closeToTray is a deferred feature.
        return (get?.().getAccountWindow(0)?.listenerCount('close') ?? 0) > 0;
      })
    )
    .toBe(true);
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
