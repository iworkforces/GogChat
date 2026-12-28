/**
 * A launch shows its windows without a click. A hidden launch shows none until the first
 * Dock click or second launch, and keeps the saved maximized state until then.
 *
 * No case calls show(): the forced show of the shared fixture would hide a window that
 * never appears by itself.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import Conf from 'conf';
import { createProfileHome } from '../../scripts/profile-home.js';
import { schema } from '../../src/main/utils/config/configSchema.js';
import { APP_IDENTITY } from '../../src/shared/appIdentity.js';
import type { StoreType } from '../../src/shared/types/config.js';
import type {
  AccountBackendKind,
  AccountWindowState,
  IAccountWindowManager,
} from '../../src/shared/types/window.js';
import {
  closeElectronApp,
  ELECTRON_FIRST_WINDOW_TIMEOUT_MS,
  expect,
  launchArgs,
  launchElectronAppWithWindow,
  test,
  wrapEvaluateWithGcRetry,
} from '../helpers/electron-test.js';
import type { LaunchedElectronApp } from '../helpers/electron-test.js';
import { launchEnv, quitApp } from '../helpers/profileRestart.js';

const projectRoot = join(import.meta.dirname, '../..');
/** Chromium refuses this port, so the page of every account fails to load. */
const UNREACHABLE_URL = 'http://127.0.0.1:9/';
const backends: readonly AccountBackendKind[] = ['browser-window', 'web-contents-view'];
const savedMaximized: AccountWindowState = {
  bounds: { x: 120, y: 90, width: 880, height: 620 },
  isMaximized: true,
};

interface StartupWindows {
  started: boolean;
  visible: boolean[];
  maximized: boolean[];
  frontAccount: number | null;
  savedPrimary: AccountWindowState | null;
}

test.describe.configure({ timeout: 120_000 });

function seedProfile(
  profileDir: string,
  backend: AccountBackendKind,
  options: { startHidden?: boolean; primary?: AccountWindowState } = {}
): void {
  const encryptionKey = createHash('sha256')
    .update(`${APP_IDENTITY.productName}-${profileDir}`)
    .digest('hex');
  const config = new Conf<StoreType>({ cwd: profileDir, schema, encryptionKey });
  config.set('app.useWebContentsView', backend === 'web-contents-view');
  config.set('app.retainedAccountIndices', [0, 2]);
  config.set('app.autoCheckForUpdates', false);
  config.set('app.autoLaunchAtLogin', false);
  config.set('app.notificationPermissionRequested', true);
  config.set('app.startHidden', options.startHidden === true);
  if (options.primary) config.set('accountWindows', { 0: options.primary });
}

/** `started` turns true when the last startup phase has installed the application menu. */
async function readStartup(app: LaunchedElectronApp): Promise<StartupWindows> {
  return (await app.evaluate(({ BrowserWindow, Menu }) => {
    const getManager = Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as
      (() => IAccountWindowManager) | undefined;
    const manager = getManager?.();
    const front = manager?.getMostRecentWindow();
    const windows = BrowserWindow.getAllWindows();
    return {
      started:
        Menu.getApplicationMenu()?.items.some((item) =>
          item.submenu?.items.some((entry) => entry.label === 'Start Hidden')
        ) === true,
      visible: windows.map((win) => win.isVisible()),
      maximized: windows.map((win) => win.isMaximized()),
      frontAccount: front ? (manager?.getAccountIndex(front) ?? null) : null,
      savedPrimary: manager?.getAccountWindowState(0 as never) ?? null,
    };
  })) as StartupWindows;
}

async function waitForStartup(app: LaunchedElectronApp): Promise<StartupWindows> {
  await expect.poll(async () => (await readStartup(app)).started, { timeout: 30_000 }).toBe(true);
  return readStartup(app);
}

async function launchHidden(
  profileDir: string,
  backend: AccountBackendKind
): Promise<LaunchedElectronApp> {
  const app = (await electron.launch({
    cwd: projectRoot,
    // The WebContentsView case is a login launch. The other one uses the preference.
    args: [
      ...launchArgs(projectRoot, profileDir),
      ...(backend === 'web-contents-view' ? ['--hidden'] : []),
    ],
    env: { ...launchEnv(), HOME: createProfileHome(profileDir) },
    timeout: 45_000,
  })) as LaunchedElectronApp;
  await app.firstWindow({ timeout: ELECTRON_FIRST_WINDOW_TIMEOUT_MS });
  return wrapEvaluateWithGcRetry(app as never) as LaunchedElectronApp;
}

/** Start the app a second time with the same profile. It hands over to the first and exits. */
async function launchAgain(profileDir: string): Promise<void> {
  const binary = createRequire(import.meta.url)('electron') as string;
  const second = spawn(binary, launchArgs(projectRoot, profileDir), {
    cwd: projectRoot,
    env: { ...launchEnv(), HOME: createProfileHome(profileDir) },
    stdio: 'ignore',
  });
  await once(second, 'exit');
}

for (const backend of backends) {
  test(`shows every account window after a launch whose pages fail to load (${backend})`, async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'gogchat-reveal-')));
    let app: LaunchedElectronApp | undefined;
    try {
      for (const attempt of [1, 2]) seedProfile(`${directory}-a${attempt}`, backend);
      ({ app } = await launchElectronAppWithWindow({
        appPath: projectRoot,
        cwd: projectRoot,
        userDataDir: directory,
        env: { ...launchEnv(), GOGCHAT_TEST_APP_URL: UNREACHABLE_URL },
      }));
      wrapEvaluateWithGcRetry(app as never);
      const windows = await waitForStartup(app);

      expect(windows.visible).toEqual(backend === 'browser-window' ? [true, true] : [true]);
      expect(windows.frontAccount).toBe(0);
    } finally {
      if (app) await closeElectronApp(app);
      for (const path of [directory, `${directory}-a1`, `${directory}-a2`]) {
        await rm(path, { recursive: true, force: true });
      }
    }
  });

  test(`shows nothing on a hidden launch until it is asked to (${backend})`, async () => {
    const profile = await realpath(await mkdtemp(join(tmpdir(), 'gogchat-hidden-')));
    const hidden = backend === 'browser-window' ? [false, false] : [false];
    let app: LaunchedElectronApp | undefined;
    try {
      seedProfile(profile, backend, {
        startHidden: backend === 'browser-window',
        primary: savedMaximized,
      });
      app = await launchHidden(profile, backend);
      expect((await waitForStartup(app)).visible).toEqual(hidden);
      await quitApp(app);
      app = undefined;

      // Quitting before the first show kept the saved state.
      app = await launchHidden(profile, backend);
      const relaunched = await waitForStartup(app);
      expect(relaunched.visible).toEqual(hidden);
      expect(relaunched.frontAccount).toBe(0);
      expect(relaunched.savedPrimary).toEqual(savedMaximized);

      if (backend === 'browser-window') {
        await app.evaluate(({ app: electronApp }) => {
          electronApp.emit('activate');
        });
      } else {
        await launchAgain(profile);
      }
      await expect
        .poll(async () => (await readStartup(app!)).visible, { timeout: 10_000 })
        .toEqual(hidden.map(() => true));
      await expect
        .poll(async () => (await readStartup(app!)).maximized.filter(Boolean).length, {
          timeout: 10_000,
        })
        .toBe(1);
    } finally {
      if (app) await closeElectronApp(app);
      await rm(profile, { recursive: true, force: true });
    }
  });
}
