import { mkdtemp, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestInfo } from '@playwright/test';
import {
  expect,
  test,
  evaluateWithRequire,
  launchElectronAppWithWindow,
  closeElectronApp,
  ELECTRON_CLOSE_TIMEOUT_MS,
  ELECTRON_FIRST_WINDOW_TIMEOUT_MS,
  ELECTRON_KILL_WAIT_MS,
  ELECTRON_LAUNCH_ATTEMPTS,
} from '../helpers/electron-test';
import { launchEnv, seedStoredApp } from '../helpers/profileRestart';
import type { IAccountWindowManager } from '../../src/shared/types/window';

/** Two full attempts of the launcher, which gives electron.launch 45 s each time. */
const LAUNCH_LIMIT_MS =
  ELECTRON_LAUNCH_ATTEMPTS *
  (45_000 + ELECTRON_FIRST_WINDOW_TIMEOUT_MS + ELECTRON_CLOSE_TIMEOUT_MS + ELECTRON_KILL_WAIT_MS);
const HOOK_LIMIT_MS = 10_000;
/** Reached only when the app stops answering, so that the limits inside it cannot fire either. */
const IN_APP_LIMIT_MS = 90_000;
/** The app limits its own shutdown to 8 s. */
const CLOSE_LIMIT_MS = 12_000;

type FinishedStep = { backend: string; step: string; ms: number };

/** Names and limits a wait outside the app. The callback has its own `step` for the rest. */
async function outerStep<T>(
  finished: FinishedStep[],
  name: string,
  limitMs: number,
  wait: Promise<T>
): Promise<T> {
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  let limit: NodeJS.Timeout | undefined;
  try {
    const value = await Promise.race([
      wait,
      new Promise<never>((_resolve, reject) => {
        limit = setTimeout(() => {
          reject(new Error(`[launched app] "${name}" had not finished after ${elapsed()} ms`));
        }, limitMs);
      }),
    ]);
    finished.push({ backend: 'launched app', step: name, ms: elapsed() });
    return value;
  } finally {
    clearTimeout(limit);
  }
}

/**
 * Answers the launch, which needs a first page. After a request for /stop it drops everyone, and
 * /broken only after a part of the page.
 */
async function startLocalServer(): Promise<{ url: string; close: () => void }> {
  let stopped = false;
  const server = http.createServer((request, response) => {
    if (request.url === '/broken') {
      response.writeHead(200, { 'content-type': 'text/html', 'content-length': '9000' });
      response.write('<title>broken</title>', () => request.socket.destroy());
      return;
    }
    if (stopped) {
      request.socket.destroy();
      return;
    }
    stopped = request.url === '/stop';
    response.writeHead(200, { 'content-type': 'text/html', connection: 'close' });
    response.end('<title>local</title>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

for (const backend of ['browser-window', 'web-contents-view'] as const) {
  test(`a page that fails to load is replaced in its own account, which returns by itself (${backend})`, async ({
    appPath,
  }, testInfo: TestInfo) => {
    test.setTimeout(120_000 + LAUNCH_LIMIT_MS);
    const root = path.resolve(import.meta.dirname, '../..');
    const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'gogchat-owned-offline-')));
    const userDataDir = path.join(profile, 'user-data');
    const server = await startLocalServer();
    const outerSteps: FinishedStep[] = [];
    let launched: Awaited<ReturnType<typeof launchElectronAppWithWindow>> | undefined;
    let report: object = {};
    try {
      seedStoredApp(userDataDir, {
        useWebContentsView: backend === 'web-contents-view',
        autoCheckForUpdates: false,
        autoLaunchAtLogin: false,
        notificationPermissionRequested: true,
      });
      launched = await outerStep(
        outerSteps,
        'launch the app',
        LAUNCH_LIMIT_MS,
        launchElectronAppWithWindow({
          appPath,
          cwd: root,
          // The launcher appends the attempt to this path, so both profiles stay inside `profile`.
          userDataDir,
          env: { ...launchEnv(), CI: 'true', GOGCHAT_TEST_APP_URL: server.url },
        })
      );
      const app = launched.app;
      await outerStep(
        outerSteps,
        'wait for the connectivity handler',
        HOOK_LIMIT_MS,
        expect
          .poll(() => app.evaluate(({ ipcMain }) => ipcMain.listenerCount('checkIfOnline')), {
            // Longer than the step, so that the error with the name comes first.
            timeout: 2 * HOOK_LIMIT_MS,
          })
          .toBe(1)
      );
      const inApp = evaluateWithRequire(app, async (api) => {
        const electron: typeof import('electron') = api.require('electron');
        const { net, session, Notification } = electron;
        const url = api.require('node:url') as typeof import('node:url');
        const pathMod = api.require('node:path') as typeof import('node:path');
        const manager = (
          Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => IAccountWindowManager
        )();
        type Index = Parameters<IAccountWindowManager['getAccountWebContents']>[0];
        const zero = 0 as Index;
        const one = 1 as Index;
        const chat = 'https://chat.google.com/';
        const localUrl = process.env['GOGCHAT_TEST_APP_URL'] ?? '';
        const offlinePage = url.pathToFileURL(
          pathMod.join(process.cwd(), 'lib/offline/index.html')
        ).href;

        // evaluateWithRequire sends only the source of this callback to the app, so the helper
        // that names and limits each wait has to be defined in here.
        const backendName = manager.enumerateAccountWebContents()[0]?.backend ?? 'no account';
        const steps: { backend: string; step: string; ms: number }[] = [];
        const step = async <T>(name: string, wait: Promise<T>): Promise<T> => {
          const startedAt = performance.now();
          const elapsed = () => Math.round(performance.now() - startedAt);
          let limit: NodeJS.Timeout | undefined;
          try {
            const value = await Promise.race([
              wait,
              new Promise<never>((_resolve, reject) => {
                limit = setTimeout(() => {
                  reject(
                    new Error(`[${backendName}] "${name}" had not finished after ${elapsed()} ms`)
                  );
                }, 15_000);
              }),
            ]);
            steps.push({ backend: backendName, step: name, ms: elapsed() });
            return value;
          } finally {
            clearTimeout(limit);
          }
        };

        const pageOf = (index: Index): Electron.WebContents => {
          const contents = manager.getAccountWebContents(index);
          if (!contents) throw new Error(`account ${index} has no page`);
          return contents;
        };
        /** Resolves once `contents` has completely loaded this address. */
        const loaded = (contents: Electron.WebContents, address: string): Promise<void> =>
          new Promise((resolve) => {
            const check = () => {
              if (contents.getURL() !== address || contents.isLoadingMainFrame()) return;
              contents.removeListener('did-stop-loading', check);
              resolve();
            };
            contents.on('did-stop-loading', check);
            check();
          });
        /** The offline page after this many failures, with its own timer stopped. */
        const offline = async (contents: Electron.WebContents, failures: number): Promise<void> => {
          await loaded(contents, `${offlinePage}#${failures}`);
          await contents.executeJavaScript(
            'for (let id = setTimeout(() => {}); id > 0; id--) clearTimeout(id); void 0;'
          );
        };
        const retry = (contents: Electron.WebContents): Promise<void> =>
          contents.executeJavaScript(`document.getElementById('retry-btn').click()`);
        /** Chat answers in this account, or its network is down. Nothing leaves the machine. */
        const setNetwork = async (index: Index, up: boolean): Promise<void> => {
          const accountSession = session.fromPartition(`persist:account-${index}`);
          if (accountSession.protocol.isProtocolHandled('https')) {
            accountSession.protocol.unhandle('https');
          }
          if (!up) {
            // No program listens there. enableNetworkEmulation has no effect in Electron 44.
            await accountSession.setProxy({ proxyRules: '127.0.0.1:9' });
            return;
          }
          accountSession.protocol.handle(
            'https',
            () => new Response('<title>Chat</title>', { headers: { 'content-type': 'text/html' } })
          );
        };
        const navigationsOf = (contents: Electron.WebContents): string[] => {
          const seen: string[] = [];
          contents.on('did-start-navigation', (details) => {
            if (details.isMainFrame && !details.isSameDocument) seen.push(details.url);
          });
          return seen;
        };

        const pages: { backend: string; account: number; url: string; loading: boolean }[] = [];
        const originalFetch = net.fetch;
        const originalShow = Notification.prototype.show;
        const banners: Electron.Notification[] = [];
        const seen: Record<string, unknown> = {};
        let checks = 0;
        let checkStatus = 204;
        let failure: string | null = null;
        try {
          Notification.prototype.show = function () {
            banners.push(this);
          };
          net.fetch = async () => {
            checks += 1;
            return new Response(null, { status: checkStatus });
          };
          const host = manager.getAccountWindow(zero)?.webContents;
          seen['backend'] = backendName;
          seen['hostBefore'] = host === pageOf(zero) ? null : host?.getURL();

          // Account 0 fails on a reload, account 1 on its first page.
          await originalFetch(`${localUrl}stop`);
          const first = pageOf(zero);
          await step('first page of account 0', loaded(first, localUrl));
          first.reload();
          manager.createAccountWindow(localUrl, one);
          const second = pageOf(one);
          await step(
            'offline page of both accounts',
            Promise.all([offline(first, 1), offline(second, 1)])
          );
          seen['checksBeforeOfflinePage'] = checks;
          seen['bannersForBoth'] = banners.length;
          seen['ownSessions'] =
            first.session === session.fromPartition('persist:account-0') &&
            second.session === session.fromPartition('persist:account-1');

          await setNetwork(zero, false);
          await retry(first);
          await step('account 0 again, whose check succeeds and Chat fails', offline(first, 2));

          await setNetwork(one, true);
          const navigations = navigationsOf(second);
          await retry(second);
          await step('Chat in account 1', loaded(second, chat));
          seen['returnedWith'] = [...navigations];
          seen['otherAccount'] = first.getURL().slice(offlinePage.length);
          seen['bannerStillOpen'] = banners.length;

          // Only account 0 is still affected, so a click has to lead there.
          manager.focusAccount(one);
          banners[0]?.emit('click');
          seen['focusedByBanner'] =
            manager.isAccountVisible(zero) &&
            manager.getMostRecentWindow() === manager.getAccountWindow(zero);

          // The check that used to run 3 seconds after the launch replaced working pages.
          checks = 0;
          checkStatus = 503;
          await step(
            'a blocked connectivity check',
            new Promise((resolve) => setTimeout(resolve, 3100))
          );
          seen['checksOnWorkingPage'] = checks;
          seen['workingPage'] = second.getURL();

          const committed = new Promise((resolve) => first.once('did-navigate', resolve));
          first.loadURL(`${localUrl}broken`).catch(() => {});
          await step('the first part of a page in account 0', committed);
          await step('account 0 after that page broke off', offline(first, 3));

          await setNetwork(one, false);
          second.reload();
          await step('account 1 after a reload without network', offline(second, 1));

          manager.dehydrateAccount(one);
          manager.hydrateAccount(one);
          const returned = pageOf(one);
          await step('account 1 parked and back on the offline page', offline(returned, 1));
          checkStatus = 204;
          await retry(returned);
          await step('account 1, whose check succeeds and Chat fails', offline(returned, 2));

          await setNetwork(one, true);
          await step('Chat in account 1 before parking', returned.loadURL(chat));
          await setNetwork(one, false);
          manager.dehydrateAccount(one);
          seen['parked'] = manager.isDehydrated(one);
          const parkedPage = manager.getAccountWebContents(one);
          seen['parkedPage'] = parkedPage !== null;
          parkedPage?.reload();
          await step('a parked account', new Promise((resolve) => setTimeout(resolve, 3100)));
          manager.hydrateAccount(one);
          await step('account 1 back without network', offline(pageOf(one), 1));

          seen['hostAfter'] = host === pageOf(zero) ? null : host?.getURL();
          seen['bannersInTotal'] = banners.length;
        } catch (error) {
          failure = String(error);
        } finally {
          for (const { accountIndex, webContents } of manager.enumerateAccountWebContents()) {
            pages.push({
              backend: backendName,
              account: accountIndex,
              url: webContents.getURL(),
              loading: webContents.isLoading(),
            });
          }
          net.fetch = originalFetch;
          Notification.prototype.show = originalShow;
        }
        return { failure, steps, pages, seen };
      });
      const results = await outerStep(outerSteps, 'run the backend', IN_APP_LIMIT_MS, inApp);
      report = results;
      if (results.failure) {
        // The CI log shows the error but not the attachment, so the error carries the list too.
        const { steps, pages } = results;
        throw new Error(`${results.failure}\n${JSON.stringify({ steps, pages }, null, 2)}`);
      }
      const { hostBefore, hostAfter, ...seen } = results.seen;
      expect(hostAfter).toBe(hostBefore);
      expect(seen).toEqual({
        backend,
        checksBeforeOfflinePage: 0,
        bannersForBoth: 1,
        ownSessions: true,
        focusedByBanner: true,
        returnedWith: ['https://chat.google.com/'],
        otherAccount: '#2',
        bannerStillOpen: 1,
        checksOnWorkingPage: 0,
        workingPage: 'https://chat.google.com/',
        parked: true,
        parkedPage: backend === 'web-contents-view',
        bannersInTotal: 1,
      });
      await outerStep(outerSteps, 'close the app', CLOSE_LIMIT_MS, app.close());
    } finally {
      // Ends the process when the case failed or the app did not close in time.
      if (launched) await closeElectronApp(launched.app);
      server.close();
      await testInfo.attach('account-owned-offline-routing-lifetime.json', {
        body: Buffer.from(JSON.stringify({ outerSteps, ...report }, null, 2)),
        contentType: 'application/json',
      });
      await rm(profile, { recursive: true, force: true });
    }
  });
}
