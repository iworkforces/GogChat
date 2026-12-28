/**
 * First sign-in of a secondary account in the built app, against pages served inside the app.
 *
 * The local "Google" answers like the real one: Chat redirects a signed-out user to another host,
 * and a login ends with a redirect to Chat at its plain address.
 */

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  closeElectronApp,
  expect,
  launchElectronAppWithWindow,
  test,
  wrapEvaluateWithGcRetry,
} from '../helpers/electron-test.js';
import type { LaunchedElectronApp } from '../helpers/electron-test.js';
import { launchEnv, seedStoredApp } from '../helpers/profileRestart.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const CHAT = 'https://chat.google.com/';
const LOGIN = 'https://accounts.google.com/v3/signin';
const LANDING = 'https://workspace.google.com/products/chat/';
/** A Chat page that fails. Opened directly: after a redirect, Electron reports the status of the
 * redirect for a page from `protocol.handle`, but the status of the page for a real server. */
const FAILED_CHAT = `${CHAT}u/1/?fail`;
/** The redirect that ends the login. */
const FINISHED_LOGIN = 'https://accounts.google.com/end';
const SIGN_OUT = 'https://accounts.google.com/logout';

interface Manager {
  hasAccount: (index: number) => boolean;
  isBootstrap: (index: number) => boolean;
  getAccountWebContents: (index: number) => Electron.WebContents | null;
}

/** Serve every HTTPS address of an account locally, and return the main-frame requests later. */
async function serveGoogle(
  app: LaunchedElectronApp,
  index: number,
  signedOutPage: string
): Promise<void> {
  await app.evaluate(
    ({ session, shell }, input) => {
      shell.openExternal = async () => {};
      const requests: string[] = [];
      Reflect.set(globalThis, `__googleRequests${input.index}`, requests);
      let signedIn = false;
      session
        .fromPartition(`persist:account-${input.index}`)
        .protocol.handle('https', ({ url }) => {
          requests.push(url);
          const { hostname, pathname, search } = new URL(url);
          const redirect = (location: string) =>
            new Response(null, { status: 302, headers: { location } });
          if (pathname === '/end') {
            signedIn = true;
            return redirect(input.chat);
          }
          if (pathname === '/logout') {
            signedIn = false;
            return redirect(input.signedOutPage);
          }
          const isChat = hostname === 'chat.google.com';
          const fails = search === '?fail';
          if (isChat && !signedIn && !fails) return redirect(input.signedOutPage);
          return new Response('<title>local</title>', {
            status: fails ? 503 : 200,
            headers: { 'content-type': 'text/html' },
          });
        });
    },
    { index, signedOutPage, chat: CHAT }
  );
}

/** Follow a link to a new account from account 0, as a user does. */
function openAccount(app: LaunchedElectronApp, index: number): Promise<unknown> {
  return app.evaluate((_electron, url) => {
    const manager = (
      Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
    )();
    return manager
      .getAccountWebContents(0)
      ?.executeJavaScript(`void window.open(${JSON.stringify(url)})`, true);
  }, `${CHAT}u/${index}/`);
}

/** Open a `gogchat://` or Chat link from another app. */
function openLink(app: LaunchedElectronApp, url: string): Promise<void> {
  return app.evaluate(({ app: electronApp }, link) => {
    electronApp.emit('open-url', { preventDefault: () => {} }, link);
  }, url);
}

/** Run a script in the page of an account. */
function runInAccount(app: LaunchedElectronApp, index: number, script: string): Promise<unknown> {
  return app.evaluate(
    (_electron, input) => {
      const manager = (
        Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
      )();
      return manager
        .getAccountWebContents(input.index)
        ?.executeJavaScript(`void (${input.script})`, true);
    },
    { index, script }
  );
}

/** Finish the login in the popup that shows a Google login page outside any account page. */
function finishInPopup(app: LaunchedElectronApp, index: number): Promise<boolean> {
  return app.evaluate(
    ({ BrowserWindow }, input) => {
      const manager = (
        Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
      )();
      const account = manager.getAccountWebContents(input.index);
      const popup = BrowserWindow.getAllWindows().find(
        ({ webContents }) =>
          webContents !== account &&
          webContents.session === account?.session &&
          webContents.getURL() === input.login
      );
      if (!popup) return false;
      Reflect.set(globalThis, '__loginPopup', popup);
      void popup.webContents.executeJavaScript(
        `void location.assign(${JSON.stringify(input.next)})`,
        true
      );
      return true;
    },
    { index, login: LOGIN, next: FINISHED_LOGIN }
  );
}

function popupIsOpen(app: LaunchedElectronApp): Promise<boolean> {
  return app.evaluate(
    () =>
      (Reflect.get(globalThis, '__loginPopup') as Electron.BrowserWindow).isDestroyed() === false
  );
}

function stateOf(app: LaunchedElectronApp, index: number) {
  return app.evaluate(({ Menu }, account) => {
    const manager = (
      Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
    )();
    const page = manager.getAccountWebContents(account);
    const forget = Menu.getApplicationMenu()
      ?.items.flatMap((item) => item.submenu?.items ?? [])
      .find((item) => item.label === 'Forget Account');
    return {
      signingIn: manager.isBootstrap(account),
      canForget: forget?.submenu?.items.map((item) => item.enabled),
      page: page?.isLoadingMainFrame() ? 'loading' : page?.getURL(),
    };
  }, index);
}

function requestsOf(app: LaunchedElectronApp, index: number): Promise<string[]> {
  return app.evaluate(
    (_electron, key) => Reflect.get(globalThis, key) as string[],
    `__googleRequests${index}`
  );
}

for (const backend of ['browser-window', 'web-contents-view'] as const) {
  test.describe(`first sign-in (${backend})`, () => {
    let app: LaunchedElectronApp;
    let directory: string;

    test.beforeEach(async () => {
      directory = await realpath(await mkdtemp(path.join(tmpdir(), 'gogchat-sign-in-')));
      seedStoredApp(directory, {
        useWebContentsView: backend === 'web-contents-view',
        autoCheckForUpdates: false,
        autoLaunchAtLogin: false,
        notificationPermissionRequested: true,
      });
      ({ app } = await launchElectronAppWithWindow({
        appPath: PROJECT_ROOT,
        cwd: PROJECT_ROOT,
        userDataDir: directory,
        env: launchEnv(),
      }));
      wrapEvaluateWithGcRetry(app);
      // Links between accounts and the watcher belong to UI features.
      await expect
        .poll(() =>
          app.evaluate(() => {
            const manager = (
              Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as
                (() => Manager) | undefined
            )?.();
            return manager?.getAccountWebContents(0)?.listenerCount('will-navigate') ?? 0;
          })
        )
        .toBeGreaterThan(0);
    });

    test.afterEach(async () => {
      if (app) await closeElectronApp(app);
      for (const suffix of ['', '-a1', '-a2']) {
        await rm(`${directory}${suffix}`, { recursive: true, force: true });
      }
    });

    test('ends in the window, once Chat answers without an error', async () => {
      await serveGoogle(app, 1, LOGIN);
      await openAccount(app, 1);
      await expect
        .poll(() => stateOf(app, 1))
        .toEqual({ signingIn: true, canForget: [false], page: LOGIN });

      await runInAccount(app, 1, `location.assign('${FAILED_CHAT}')`);
      await expect
        .poll(() => stateOf(app, 1))
        .toEqual({ signingIn: true, canForget: [false], page: FAILED_CHAT });

      await runInAccount(app, 1, `location.assign('${LOGIN}')`);
      await expect.poll(async () => (await stateOf(app, 1)).page).toBe(LOGIN);
      // A link that arrives now has to wait for the login, and opens in this account.
      const room = `${CHAT}u/1/room/abc`;
      await openLink(app, room);
      expect((await stateOf(app, 1)).page).toBe(LOGIN);

      await runInAccount(app, 1, `location.assign('${FINISHED_LOGIN}')`);
      await expect
        .poll(() => stateOf(app, 1))
        .toEqual({ signingIn: false, canForget: [true], page: room });
      expect((await requestsOf(app, 1)).filter((url) => url === room)).toHaveLength(1);
    });

    test('ends in a popup, and the window of the account loads Chat', async () => {
      await serveGoogle(app, 2, LANDING);
      await openAccount(app, 2);
      await expect.poll(async () => (await stateOf(app, 2)).page).toBe(LANDING);
      await runInAccount(app, 2, `window.open('${LOGIN}', '', 'width=400,height=500')`);
      await expect.poll(() => finishInPopup(app, 2)).toBe(true);

      await expect
        .poll(() => stateOf(app, 2))
        .toEqual({ signingIn: false, canForget: [true], page: CHAT });
      expect(await popupIsOpen(app)).toBe(false);
    });

    test('ends in a popup for an account that a link has opened, and then opens a second link', async () => {
      await serveGoogle(app, 3, LANDING);
      await openLink(app, `${CHAT}u/3/`);
      await expect.poll(async () => (await stateOf(app, 3)).page).toBe(LANDING);
      await runInAccount(app, 3, `window.open('${LOGIN}', '', 'width=400,height=500')`);

      const room = `${CHAT}u/3/room/abc`;
      await openLink(app, room);
      expect((await stateOf(app, 3)).page).toBe(LANDING);
      expect(await requestsOf(app, 3)).not.toContain(room);
      await expect.poll(() => finishInPopup(app, 3)).toBe(true);

      await expect.poll(async () => (await stateOf(app, 3)).page).toBe(room);
      expect((await requestsOf(app, 3)).filter((url) => url === room)).toHaveLength(1);
      expect(await popupIsOpen(app)).toBe(false);
    });

    test('is recognized again after the user has signed out', async () => {
      await serveGoogle(app, 1, LANDING);
      await openAccount(app, 1);
      await expect.poll(async () => (await stateOf(app, 1)).page).toBe(LANDING);
      await runInAccount(app, 1, `location.assign('${FINISHED_LOGIN}')`);
      await expect
        .poll(() => stateOf(app, 1))
        .toEqual({ signingIn: false, canForget: [true], page: CHAT });
      await runInAccount(app, 1, `location.assign('${SIGN_OUT}')`);
      await expect.poll(async () => (await stateOf(app, 1)).page).toBe(LANDING);
      await runInAccount(app, 1, `window.open('${LOGIN}', '', 'width=400,height=500')`);

      const room = `${CHAT}u/1/room/abc`;
      await openLink(app, room);
      expect((await stateOf(app, 1)).page).toBe(LANDING);
      expect(await requestsOf(app, 1)).not.toContain(room);
      await expect.poll(() => finishInPopup(app, 1)).toBe(true);

      await expect.poll(async () => (await stateOf(app, 1)).page).toBe(room);
      expect((await requestsOf(app, 1)).filter((url) => url === room)).toHaveLength(1);
      expect(await popupIsOpen(app)).toBe(false);
    });

    test('ends in a popup, but keeps it while the window still shows a login page', async () => {
      await serveGoogle(app, 1, LOGIN);
      await openAccount(app, 1);
      await expect.poll(async () => (await stateOf(app, 1)).page).toBe(LOGIN);
      await runInAccount(app, 1, `window.open('${LOGIN}', '', 'width=400,height=500')`);
      await expect.poll(() => finishInPopup(app, 1)).toBe(true);

      await expect
        .poll(() => stateOf(app, 1))
        .toEqual({ signingIn: false, canForget: [true], page: LOGIN });
      expect(await popupIsOpen(app)).toBe(true);
    });
  });
}
