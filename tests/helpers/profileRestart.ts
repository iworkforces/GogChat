/**
 * Quit and relaunch one Electron profile, and seed the encrypted store of a
 * profile that predates a setting. Shared by the built-app update-snooze and
 * session-maintenance cases.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { _electron as electron } from '@playwright/test';
import Conf from 'conf';
import { createProfileHome } from '../../scripts/profile-home.js';
import { APP_IDENTITY } from '../../src/shared/appIdentity.js';
import {
  closeElectronApp,
  ELECTRON_FIRST_WINDOW_TIMEOUT_MS,
  electronHarnessFileUrl,
  isChildGone,
  launchArgs,
  peekElectronChildProcess,
  wrapEvaluateWithGcRetry,
} from './electron-test.js';
import type { ElectronChildProcess, LaunchedElectronApp } from './electron-test.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const QUIT_CEILING_MS = 15_000;
const SECOND_LAUNCH_CEILING_MS = 15_000;

/**
 * Write `app` verbatim into both launch-attempt profiles. The store is opened
 * without the product schema, so keys the caller omits stay absent and the
 * app meets them exactly like an install that predates them.
 */
export function seedStoredApp(userDataDir: string, app: Record<string, unknown>): void {
  for (const attempt of [1, 2]) {
    const cwd = `${userDataDir}-a${attempt}`;
    const encryptionKey = createHash('sha256')
      .update(`${APP_IDENTITY.productName}-${cwd}`)
      .digest('hex');
    new Conf<Record<string, unknown>>({ cwd, encryptionKey }).set('app', app);
  }
}

export function launchEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    TESTING: 'true',
    GOGCHAT_DISABLE_PRECONNECT: '1',
    GOGCHAT_TEST_APP_URL: electronHarnessFileUrl(),
  };
  delete env['GOGCHAT_TEST_HANG_SHUTDOWN'];
  return env;
}

/** The profile directory the running app actually opened (attempt suffix included). */
export async function activeUserDataDir(app: LaunchedElectronApp): Promise<string> {
  return (await app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))) as string;
}

/**
 * Quit through `app.quit()` and require a clean exit: the app ends by itself,
 * within the limit and with code 0. The outcome is read before
 * `closeElectronApp`, which ends the process and would hide a hang or a crash.
 */
export async function quitApp(app: LaunchedElectronApp): Promise<void> {
  const child = peekElectronChildProcess(app);
  const failure = child ? await requestQuit(app, child) : 'Electron child process is unavailable';
  await closeElectronApp(app);
  if (failure) {
    throw new Error(failure);
  }
}

/** Ask the app to quit. Returns what was wrong with its exit, if anything. */
async function requestQuit(
  app: LaunchedElectronApp,
  child: ElectronChildProcess
): Promise<string | undefined> {
  if (!isChildGone(child)) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      timer = setTimeout(resolve, QUIT_CEILING_MS);
    });
    // Not awaited: a hung main process never answers, and the limit must still hold.
    void app
      .evaluate(({ app: electronApp }) => {
        electronApp.quit();
      })
      .catch(() => undefined);
    await ended;
    clearTimeout(timer);
  }
  if (child.signalCode) {
    return `the app was ended by ${child.signalCode} while it quit`;
  }
  if (child.exitCode === null) {
    return `the app did not exit by itself within ${QUIT_CEILING_MS / 1000} seconds and had to be killed`;
  }
  return child.exitCode === 0 ? undefined : `the app quit with exit code ${child.exitCode}`;
}

/** Launch the exact directory an earlier run used; the shared helper would pick a fresh suffix. */
export async function relaunchProfile(options: {
  appPath: string;
  cwd: string;
  profileDir: string;
}): Promise<LaunchedElectronApp> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    let app: LaunchedElectronApp | undefined;
    try {
      app = await electron.launch({
        cwd: options.cwd,
        args: launchArgs(options.appPath, options.profileDir),
        env: { ...launchEnv(), HOME: createProfileHome(options.profileDir) },
        timeout: 45_000,
      });
      await app.firstWindow({ timeout: ELECTRON_FIRST_WINDOW_TIMEOUT_MS });
      wrapEvaluateWithGcRetry(app);
      return app;
    } catch (error) {
      lastError = error;
      if (app) {
        await closeElectronApp(app);
      }
    }
  }
  throw new Error(`relaunch failed for ${options.profileDir}: ${String(lastError)}`);
}

/**
 * Start the app a second time with the profile of the running one. It has to hand over to the
 * running app and end by itself. A process that stays is killed, and that fails the test.
 */
export async function launchAgain(profileDir: string): Promise<void> {
  const binary = createRequire(import.meta.url)('electron') as string;
  const second = spawn(binary, launchArgs(PROJECT_ROOT, profileDir), {
    cwd: PROJECT_ROOT,
    env: { ...launchEnv(), HOME: createProfileHome(profileDir) },
    stdio: 'ignore',
    timeout: SECOND_LAUNCH_CEILING_MS,
    killSignal: 'SIGKILL',
  });
  const [code, signal] = await once(second, 'exit');
  if (signal) {
    throw new Error(
      `the second launch did not end by itself within ${SECOND_LAUNCH_CEILING_MS / 1000} seconds (${signal})`
    );
  }
  if (code !== 0) {
    throw new Error(`the second launch ended with exit code ${code}`);
  }
}
