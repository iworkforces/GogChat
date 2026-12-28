import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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

test('built connectivity routes and cancels locally for both real account backends', async ({
  appPath,
}, testInfo: TestInfo) => {
  test.setTimeout(120_000 + LAUNCH_LIMIT_MS);
  const root = path.resolve(import.meta.dirname, '../..');
  const profile = await mkdtemp(path.join(tmpdir(), 'gogchat-owned-offline-'));
  const outerSteps: FinishedStep[] = [];
  let launched: Awaited<ReturnType<typeof launchElectronAppWithWindow>> | undefined;
  let report: object = {};
  try {
    launched = await outerStep(
      outerSteps,
      'launch the app',
      LAUNCH_LIMIT_MS,
      launchElectronAppWithWindow({
        appPath,
        cwd: root,
        // The launcher appends the attempt to this path, so both profiles stay inside `profile`.
        userDataDir: path.join(profile, 'user-data'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          TESTING: 'true',
          CI: 'true',
          GOGCHAT_DISABLE_PRECONNECT: '1',
        },
      })
    );
    const app = launched.app;
    await outerStep(
      outerSteps,
      'wait for the test hook',
      HOOK_LIMIT_MS,
      expect
        .poll(() => evaluateWithRequire(app, () => '__gogchatInitialConnectivity' in globalThis), {
          // Longer than the step, so that the error with the name comes first.
          timeout: 2 * HOOK_LIMIT_MS,
        })
        .toBe(true)
    );
    const inApp = evaluateWithRequire(launched.app, async (api) => {
      const g = globalThis as typeof globalThis & {
        __gogchatPeekAccountWindowManager: () => IAccountWindowManager | null;
        __gogchatCreateAccountWindowManager: (factory: {
          createWindow: (url: string, partition: string) => Electron.BrowserWindow;
        }) => IAccountWindowManager;
        __gogchatLoadAccountViewBackend: () => Promise<void>;
        __gogchatCreateAccountViewManager: (factory: {
          createWindow: (url: string, partition: string) => Electron.BrowserWindow;
        }) => IAccountWindowManager;
        __gogchatInitialConnectivity: {
          checkForInternet: (manager: IAccountWindowManager) => Promise<void>;
          scheduleInitialConnectivity: (manager: IAccountWindowManager) => () => void;
        };
      };
      const url = api.require('node:url') as typeof import('node:url');
      const pathMod = api.require('node:path') as typeof import('node:path');
      const harness = url.pathToFileURL(
        pathMod.join(process.cwd(), 'tests/fixtures/electron-harness.html')
      ).href;
      const waitForInitialDocument = (contents: Electron.WebContents): Promise<void> => {
        if (!contents.isLoadingMainFrame() && contents.getURL() !== '') {
          return Promise.resolve();
        }
        return new Promise((resolve, reject) => {
          const dispose = () => {
            contents.removeListener('did-finish-load', onLoaded);
            contents.removeListener('did-fail-load', onFailed);
          };
          const onLoaded = () => {
            dispose();
            resolve();
          };
          const onFailed = (
            _event: Electron.Event,
            errorCode: number,
            errorDescription: string,
            validatedURL: string,
            isMainFrame: boolean
          ) => {
            if (!isMainFrame) return;
            dispose();
            reject(
              new Error(`Initial document failed: ${errorCode} ${errorDescription} ${validatedURL}`)
            );
          };
          contents.once('did-finish-load', onLoaded);
          contents.on('did-fail-load', onFailed);
        });
      };
      // evaluateWithRequire sends only the source of this callback to the app, so the helper
      // that names and limits each wait has to be defined in here.
      const steps: { backend: string; step: string; ms: number }[] = [];
      const step = async <T>(backend: string, name: string, wait: Promise<T>): Promise<T> => {
        const startedAt = performance.now();
        const elapsed = () => Math.round(performance.now() - startedAt);
        let limit: NodeJS.Timeout | undefined;
        try {
          const value = await Promise.race([
            wait,
            new Promise<never>((_resolve, reject) => {
              limit = setTimeout(() => {
                reject(new Error(`[${backend}] "${name}" had not finished after ${elapsed()} ms`));
              }, 15_000);
            }),
          ]);
          steps.push({ backend, step: name, ms: elapsed() });
          return value;
        } finally {
          clearTimeout(limit);
        }
      };
      const pages: { backend: string; account: number; url: string; loading: boolean }[] = [];
      const recordPages = (backend: string, manager: IAccountWindowManager | null) => {
        for (const { accountIndex, webContents } of manager?.enumerateAccountWebContents() ?? []) {
          pages.push({
            backend,
            account: accountIndex,
            url: webContents.getURL(),
            loading: webContents.isLoading(),
          });
        }
      };
      const launchedManager = g.__gogchatPeekAccountWindowManager();
      let failure: string | null = null;
      let offlineCandidateExists = false;
      const originalAppPath = api.app.getAppPath();
      const fsMod: typeof import('node:fs') = api.require('node:fs');
      // Inside the profile, so that the test removes it even if the app has to be killed.
      const fixtureAppPath = fsMod.mkdtempSync(
        pathMod.join(api.app.getPath('userData'), 'gogchat owned #?%-')
      );
      const net: typeof import('electron').net = api.require('electron').net;
      const originalFetch = net.fetch;
      const Notification: typeof import('electron').Notification =
        api.require('electron').Notification;
      const originalShow = Notification.prototype.show;
      const banners: Electron.Notification[] = [];
      Notification.prototype.show = function () {
        banners.push(this);
      };
      const offlineCandidate = pathMod.join(fixtureAppPath, 'lib/offline/index.html');
      const rows = [];
      try {
        // The default launch never loads the WebContentsView module.
        await step(
          'launched app',
          'load the WebContentsView backend',
          g.__gogchatLoadAccountViewBackend()
        );
        const originalContents = launchedManager?.getAccountWebContents(
          0 as Parameters<IAccountWindowManager['getAccountWebContents']>[0]
        );
        if (!originalContents) throw new Error('original account-0 content missing');
        await step(
          'launched app',
          'initial load of account 0',
          waitForInitialDocument(originalContents)
        );
        await step(
          'launched app',
          'second load of account 0',
          originalContents.loadURL(originalContents.getURL())
        );
        fsMod.mkdirSync(pathMod.join(fixtureAppPath, 'lib'));
        fsMod.cpSync(
          pathMod.join(process.cwd(), 'lib/offline'),
          pathMod.join(fixtureAppPath, 'lib/offline'),
          { recursive: true }
        );
        api.app.setAppPath(fixtureAppPath);
        offlineCandidateExists = fsMod.existsSync(offlineCandidate);
        for (const backend of ['browser-window', 'web-contents-view'] as const) {
          const initialLoads = new Map<Electron.WebContents, Promise<void>>();
          const factory = {
            createWindow: (target: string, partition: string) => {
              const window = new api.BrowserWindow({
                show: false,
                webPreferences: {
                  partition,
                  sandbox: true,
                  contextIsolation: true,
                  nodeIntegration: false,
                  webSecurity: true,
                },
              });
              initialLoads.set(window.webContents, window.loadURL(target));
              return window;
            },
          };
          const manager =
            backend === 'browser-window'
              ? g.__gogchatCreateAccountWindowManager(factory)
              : g.__gogchatCreateAccountViewManager(factory);
          const zero = 0 as Parameters<IAccountWindowManager['getAccountWebContents']>[0];
          let dispose = () => {};
          try {
            manager.createAccountWindow(harness, zero);
            const contents = manager.getAccountWebContents(zero);
            if (!contents) throw new Error('account content missing');
            await step(
              backend,
              'initial load of account 0',
              initialLoads.get(contents) ?? waitForInitialDocument(contents)
            );
            const host = manager.getAccountWindow(zero);
            const hostBefore = host?.webContents.getURL();
            let probes = 0;
            net.fetch = async (input, init) => {
              const requestUrl = input instanceof Request ? input.url : String(input);
              if (requestUrl !== 'https://www.google.com/generate_204') {
                return originalFetch(input, init);
              }
              probes += 1;
              return new Response(null, { status: 503 });
            };
            const bannersBefore = banners.length;
            await step(
              backend,
              'connectivity check that opens the offline page',
              g.__gogchatInitialConnectivity.checkForInternet(manager)
            );
            const initialBannerCount = banners.length - bannersBefore;
            const initialProbes = probes;
            const routedUrl = contents.getURL();
            const hostAfter = host?.webContents.getURL();
            const partition =
              contents.session ===
              api.require('electron').session.fromPartition('persist:account-0');
            const secondary = 2 as Parameters<IAccountWindowManager['getAccountWebContents']>[0];
            manager.createAccountWindow(harness, secondary);
            const secondaryContents = manager.getAccountWebContents(secondary);
            if (!secondaryContents) throw new Error('secondary account content missing');
            await step(
              backend,
              'initial load of account 2',
              initialLoads.get(secondaryContents) ?? waitForInitialDocument(secondaryContents)
            );
            const distinctPartition =
              secondaryContents.session !== contents.session &&
              secondaryContents.session ===
                api.require('electron').session.fromPartition('persist:account-2');
            manager.focusAccount(secondary);
            const banner = banners.at(-1);
            if (!banner) throw new Error('offline banner was not shown');
            banner.emit('click');
            const account0VisibleAfterClick = manager.isAccountVisible(zero);
            await step(backend, 'load account 0 after the banner', contents.loadURL(harness));
            probes = 0;
            dispose = g.__gogchatInitialConnectivity.scheduleInitialConnectivity(manager);
            await step(
              backend,
              'load account 0 while a check is scheduled',
              contents.loadURL(harness)
            );
            await step(
              backend,
              'let the check of the replaced page pass',
              new Promise((resolve) => setTimeout(resolve, 3100))
            );
            const navigationRaceProbes = probes;
            dispose();
            probes = 0;
            dispose = g.__gogchatInitialConnectivity.scheduleInitialConnectivity(manager);
            manager.dehydrateAccount(zero);
            await step(
              backend,
              'let the check of the parked account pass',
              new Promise((resolve) => setTimeout(resolve, 3100))
            );
            const dehydrateRaceProbes = probes;
            const dehydrated = manager.isDehydrated(zero);
            rows.push({
              backend,
              routedUrl,
              hostBefore,
              hostAfter,
              partition,
              distinctPartition,
              account0VisibleAfterClick,
              initialProbes,
              initialBannerCount,
              navigationRaceProbes,
              dehydrateRaceProbes,
              dehydrated,
            });
          } finally {
            recordPages(backend, manager);
            dispose();
            manager.destroyAll();
          }
        }
      } catch (error) {
        failure = String(error);
      } finally {
        recordPages('launched app', launchedManager);
        net.fetch = originalFetch;
        Notification.prototype.show = originalShow;
        api.app.setAppPath(originalAppPath);
        fsMod.rmSync(fixtureAppPath, { recursive: true, force: true });
      }
      return {
        failure,
        steps,
        pages,
        originalAppPath,
        fixtureAppPath,
        offlineCandidate,
        offlineCandidateExists,
        rows,
      };
    });
    const results = await outerStep(outerSteps, 'run both backends', IN_APP_LIMIT_MS, inApp);
    report = results;
    if (results.failure) {
      // The CI log shows the error but not the attachment, so the error carries the list too.
      const { steps, pages } = results;
      throw new Error(`${results.failure}\n${JSON.stringify({ steps, pages }, null, 2)}`);
    }
    expect(results.rows).toHaveLength(2);
    for (const row of results.rows) {
      expect(row.routedUrl).toBe(pathToFileURL(results.offlineCandidate).href);
      expect(row.partition).toBe(true);
      expect(row.distinctPartition).toBe(true);
      expect(row.initialProbes).toBe(2);
      expect(row.initialBannerCount).toBe(1);
      expect(row.navigationRaceProbes).toBe(0);
      if (row.backend === 'web-contents-view') {
        expect(row.account0VisibleAfterClick).toBe(true);
        expect(row.hostAfter).toBe(row.hostBefore);
        expect(row.dehydrated).toBe(false);
        expect(row.dehydrateRaceProbes).toBe(2);
      } else {
        expect(row.dehydrated).toBe(true);
        expect(row.dehydrateRaceProbes).toBe(0);
      }
    }
    await outerStep(outerSteps, 'close the app', CLOSE_LIMIT_MS, app.close());
  } finally {
    // Ends the process when the case failed or the app did not close in time.
    if (launched) await closeElectronApp(launched.app);
    await testInfo.attach('account-owned-offline-routing-lifetime.json', {
      body: Buffer.from(JSON.stringify({ outerSteps, ...report }, null, 2)),
      contentType: 'application/json',
    });
    await rm(profile, { recursive: true, force: true });
  }
});
