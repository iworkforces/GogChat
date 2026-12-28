/**
 * Crashed and frozen account pages in the built app, with both account backends.
 *
 * The page processes really die and really hang. Only the `unresponsive` event is sent by hand,
 * because Chromium reports a hang after a long wait for unanswered input, and the prompt is
 * replaced in the main process, so that nothing opens.
 */

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  closeElectronApp,
  electronHarnessFileUrl,
  expect,
  launchElectronAppWithWindow,
  test,
  wrapEvaluateWithGcRetry,
} from '../helpers/electron-test.js';
import type { LaunchedElectronApp } from '../helpers/electron-test.js';
import { launchEnv, seedStoredApp } from '../helpers/profileRestart.js';

const root = path.resolve(import.meta.dirname, '../..');
const RELOAD = 1;

interface Manager {
  createAccountWindow: (url: string, index: number) => Electron.BrowserWindow;
  getAccountWebContents: (index: number) => Electron.WebContents | null;
  getAccountWindow: (index: number) => Electron.BrowserWindow | null;
  isAccountVisible: (index: number) => boolean;
  focusAccount: (index: number) => void;
}

interface Watched {
  loads: number;
  gone: string[];
  prompts: Array<{ buttons: string[] | undefined; message: string }>;
}

/** Open account 1, wait for its page, and record what happens to that page from then on. */
async function openSecondAccount(app: LaunchedElectronApp): Promise<void> {
  // This menu is built after the batch of deferred features that rendererRecovery belongs to.
  await expect
    .poll(() =>
      app.evaluate(({ Menu }) =>
        Menu.getApplicationMenu()
          ?.items.find((item) => item.label === 'File')
          ?.submenu?.items.some((item) => item.label === 'Forget Account')
      )
    )
    .toBe(true);
  await app.evaluate(
    async ({ dialog }, input: { url: string; answer: number }) => {
      const manager = (
        Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
      )();
      // As a link does: a new window stays hidden until its account is brought forward.
      manager.createAccountWindow(input.url, 1);
      manager.focusAccount(1);
      const page = manager.getAccountWebContents(1);
      if (!page) throw new Error('account 1 has no page');
      const watched: Watched = { loads: 0, gone: [], prompts: [] };
      Reflect.set(globalThis, '__rendererRecovery', watched);
      dialog.showMessageBox = ((
        _window: Electron.BrowserWindow,
        options: Electron.MessageBoxOptions
      ) => {
        watched.prompts.push({ buttons: options.buttons, message: options.message });
        return Promise.resolve({ response: input.answer, checkboxChecked: false });
      }) as typeof dialog.showMessageBox;
      await new Promise<void>((resolve) => page.once('did-finish-load', () => resolve()));
      page.on('did-finish-load', () => {
        watched.loads += 1;
      });
      page.on('render-process-gone', (_event, details) => {
        watched.gone.push(details.reason);
      });
    },
    { url: `${electronHarnessFileUrl()}#second`, answer: RELOAD }
  );
  await expect.poll(() => isOnScreen(app, 1)).toBe(true);
  // The mark is lost when the page loads again.
  await mark(app, 0);
  await mark(app, 1);
}

function isOnScreen(app: LaunchedElectronApp, index: number): Promise<boolean> {
  return app.evaluate((_electron, account: number) => {
    const manager = (
      Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
    )();
    return manager.isAccountVisible(account);
  }, index);
}

function inPage(app: LaunchedElectronApp, index: number, script: string): Promise<unknown> {
  return app.evaluate(
    (_electron, input: { index: number; script: string }) => {
      const manager = (
        Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
      )();
      return manager.getAccountWebContents(input.index)?.executeJavaScript(input.script);
    },
    { index, script }
  );
}

function mark(app: LaunchedElectronApp, index: number): Promise<unknown> {
  return inPage(app, index, 'window.__mark = true');
}

function isMarked(app: LaunchedElectronApp, index: number): Promise<unknown> {
  return inPage(app, index, 'window.__mark === true');
}

function watchedOf(app: LaunchedElectronApp): Promise<Watched> {
  return app.evaluate(() => Reflect.get(globalThis, '__rendererRecovery') as Watched);
}

async function withTwoAccounts(
  useWebContentsView: boolean,
  run: (app: LaunchedElectronApp) => Promise<void>
): Promise<void> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'gogchat-recovery-')));
  let app: LaunchedElectronApp | undefined;
  try {
    seedStoredApp(directory, {
      useWebContentsView,
      autoCheckForUpdates: false,
      autoLaunchAtLogin: false,
      notificationPermissionRequested: true,
    });
    app = (
      await launchElectronAppWithWindow({
        appPath: root,
        cwd: root,
        userDataDir: directory,
        env: { ...launchEnv(), CI: 'true' },
      })
    ).app;
    wrapEvaluateWithGcRetry(app);
    await openSecondAccount(app);
    await run(app);
  } finally {
    if (app) await closeElectronApp(app);
    for (const suffix of ['', '-a1', '-a2']) {
      await rm(`${directory}${suffix}`, { recursive: true, force: true });
    }
  }
}

for (const useWebContentsView of [false, true]) {
  const backend = useWebContentsView ? 'web-contents-view' : 'browser-window';

  test.describe(`renderer recovery (${backend})`, () => {
    test('loads a crashed page again while its account is out of sight', async () => {
      await withTwoAccounts(useWebContentsView, async (app) => {
        await app.evaluate((_electron, isShared: boolean) => {
          const manager = (
            Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
          )();
          if (isShared) manager.focusAccount(0);
          else manager.getAccountWindow(1)?.hide();
        }, useWebContentsView);
        await expect.poll(() => isOnScreen(app, 1)).toBe(false);

        await app.evaluate(() => {
          (Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager)()
            .getAccountWebContents(1)
            ?.forcefullyCrashRenderer();
        });

        await expect.poll(async () => (await watchedOf(app)).loads).toBe(1);
        const watched = await watchedOf(app);
        expect(watched.gone).toHaveLength(1);
        expect(watched.gone).not.toContain('clean-exit');
        expect(watched.prompts).toEqual([]);
        expect(await inPage(app, 1, 'location.hash')).toBe('#second');
        expect(await isMarked(app, 1)).toBe(false);
        expect(await isMarked(app, 0)).toBe(true);
        expect(await isOnScreen(app, 1)).toBe(false);
      });
    });

    test('ends a frozen page on request and loads it once', async () => {
      await withTwoAccounts(useWebContentsView, async (app) => {
        await app.evaluate(async () => {
          const page = (
            Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => Manager
          )().getAccountWebContents(1);
          if (!page) throw new Error('account 1 has no page');
          await page.executeJavaScript('setTimeout(() => { for (;;); }, 0); true');
          page.emit('unresponsive');
          page.emit('unresponsive');
        });

        await expect.poll(async () => (await watchedOf(app)).loads).toBe(1);
        expect(await inPage(app, 1, 'location.hash')).toBe('#second');
        expect(await isMarked(app, 1)).toBe(false);
        expect(await isMarked(app, 0)).toBe(true);
        expect(await watchedOf(app)).toEqual({
          loads: 1,
          gone: [expect.any(String)],
          prompts: [
            {
              buttons: ['Wait', 'Reload'],
              message: expect.stringContaining('Account 2') as string,
            },
          ],
        });
      });
    });
  });
}
