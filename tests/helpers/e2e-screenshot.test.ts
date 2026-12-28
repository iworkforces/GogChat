import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { _electron } from '@playwright/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  E2E_SCREENSHOT_TIMEOUT_MS,
  ELECTRON_CLOSE_TIMEOUT_MS,
  ELECTRON_FIRST_WINDOW_TIMEOUT_MS,
  ELECTRON_LAUNCH_ATTEMPTS,
  closeElectronApp,
  electronHarnessFileUrl,
  isHarnessUrl,
  isCiScreenshotDisabled,
  isEvaluateGarbageCollectedError,
  isMainWindowVisible,
  launchElectronAppWithWindow,
  peekElectronChildProcess,
  removeLaunchProfiles,
  showMainWindowBestEffort,
  takeScreenshot,
  wrapEvaluateWithGcRetry,
} from './electron-test';

const E2E_WORKFLOW = path.resolve(import.meta.dirname, '../e2e/user-workflows.test.ts');

describe('e2e screenshot and auth skip helpers', () => {
  const previousCi = process.env.CI;
  const previousGha = process.env.GITHUB_ACTIONS;

  afterEach(() => {
    restoreEnv('CI', previousCi);
    restoreEnv('GITHUB_ACTIONS', previousGha);
    vi.restoreAllMocks();
  });

  it('disables capture on CI or GitHub Actions and keeps it on locally', () => {
    expect(isCiScreenshotDisabled({ CI: 'true' })).toBe(true);
    expect(isCiScreenshotDisabled({ GITHUB_ACTIONS: 'true' })).toBe(true);
    expect(isCiScreenshotDisabled({ CI: '', GITHUB_ACTIONS: '' })).toBe(false);
    expect(isCiScreenshotDisabled({})).toBe(false);
    expect(E2E_SCREENSHOT_TIMEOUT_MS).toBeLessThanOrEqual(5000);
  });

  it('no-ops page.screenshot on CI and still creates the local screenshot dir', async () => {
    process.env.CI = 'true';
    delete process.env.GITHUB_ACTIONS;
    const screenshot = vi.fn();
    const buffer = await takeScreenshot({ screenshot } as never, 'ci-noop');
    expect(screenshot).not.toHaveBeenCalled();
    expect(buffer.equals(Buffer.alloc(0))).toBe(true);
    expect(fs.existsSync(path.resolve(import.meta.dirname, '../screenshots'))).toBe(true);
  });

  it('takes a viewport screenshot with a 5s timeout when not in CI', async () => {
    delete process.env.CI;
    delete process.env.GITHUB_ACTIONS;
    const png = Buffer.from('png');
    const screenshot = vi.fn().mockResolvedValue(png);
    const buffer = await takeScreenshot({ screenshot } as never, 'local-viewport');
    expect(buffer).toBe(png);
    expect(screenshot).toHaveBeenCalledTimes(1);
    const options = screenshot.mock.calls[0]?.[0] as {
      fullPage?: boolean;
      timeout?: number;
      path?: string;
    };
    expect(options.fullPage).toBe(false);
    expect(options.timeout).toBeLessThanOrEqual(5000);
    expect(options.path).toMatch(/local-viewport\.png$/);
  });

  it('skips signed-in e2e flows on CI and unless a conversation list exists', () => {
    const source = fs.readFileSync(E2E_WORKFLOW, 'utf8');
    expect(source).not.toMatch(/locator\('\[[^\]]*role="main"[^\]]*\]'\)\.count\(\)/);
    expect(source).not.toMatch(/locator\('\[[^\]]*role="navigation"[^\]]*\]'\)\.count\(\)/);
    expect(source).toContain('locator(\'[role="listitem"]\').count()');
    expect(source).toContain("process.env['CI'] || process.env['GITHUB_ACTIONS']");
    expect(source).toContain(
      "test.skip(conversationCount === 0, 'unauthenticated CI has no Google session')"
    );
    expect(source).toContain('window.setSize(1024, 768)');
    expect(source).not.toContain('toBeLessThanOrEqual(80)');
    expect(source).toContain('isHarnessUrl(start)');
  });

  it('does not pin exact window sizes or unbounded networkidle on CI Electron suites', () => {
    const integrationLaunch = fs.readFileSync(
      path.resolve(import.meta.dirname, '../integration/app-launch.test.ts'),
      'utf8'
    );
    const multiAccount = fs.readFileSync(
      path.resolve(import.meta.dirname, '../integration/multi-account.test.ts'),
      'utf8'
    );
    const performance = fs.readFileSync(
      path.resolve(import.meta.dirname, '../performance/performance-regression.test.ts'),
      'utf8'
    );
    expect(integrationLaunch).not.toMatch(/waitForLoadState\(\s*'networkidle'\s*\)/);
    expect(integrationLaunch).toContain('isTestDocumentUrl');
    expect(integrationLaunch).not.toContain('isGoogleSurfaceUrl');
    expect(multiAccount).not.toContain('toBe(800)');
    expect(multiAccount).not.toContain('toBe(600)');
    expect(performance).not.toMatch(/waitForLoadState\(\s*'networkidle'\s*\)/);
    expect(performance).toContain('waitForLoadStateBounded');
    expect(performance).not.toContain('toBeLessThan(10)');
    expect(performance).not.toContain('toBeLessThan(5000)');
    expect(performance).toContain('PERFORMANCE_THRESHOLDS.IPC_AVERAGE');
    expect(performance).toContain('PERFORMANCE_THRESHOLDS.DOM_NODES');
  });
});

describe('Electron fixture evaluate safety', () => {
  it('classifies Playwright evaluate GC errors', () => {
    expect(
      isEvaluateGarbageCollectedError(
        new Error('electronApplication.evaluate: Resulting promise was garbage collected.')
      )
    ).toBe(true);
    expect(isEvaluateGarbageCollectedError(new Error('timeout'))).toBe(false);
  });

  it('treats visibility and force-show evaluate failures as hidden', async () => {
    const evaluate = vi
      .fn()
      .mockRejectedValue(
        new Error('electronApplication.evaluate: Resulting promise was garbage collected.')
      );
    await expect(isMainWindowVisible({ evaluate })).resolves.toBe(false);
    await expect(showMainWindowBestEffort({ evaluate })).resolves.toBe(false);
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it('shows a hidden window and returns a boolean primitive', async () => {
    let visible = false;
    const window = {
      isDestroyed: () => false,
      isVisible: () => visible,
      show: vi.fn(() => {
        visible = true;
      }),
    };
    const evaluate = vi.fn(async (fn: (api: unknown) => boolean) =>
      fn({ BrowserWindow: { getAllWindows: () => [window] } })
    );
    await expect(showMainWindowBestEffort({ evaluate })).resolves.toBe(true);
    expect(window.show).toHaveBeenCalledTimes(1);
  });

  it('keeps fixture force-show best-effort and closes without throwing', () => {
    const source = fs.readFileSync(path.resolve(import.meta.dirname, './electron-test.ts'), 'utf8');
    expect(source).toContain('showMainWindowBestEffort');
    expect(source).toContain('closeElectronApp');
    expect(source).toContain('wrapEvaluateWithGcRetry');
    expect(source).toContain('peekElectronChildProcess');
    expect(source).toContain('launchElectronAppWithWindow');
    expect(source).toContain('electronHarnessFileUrl');
    expect(source).toContain("env['GOGCHAT_TEST_APP_URL']");
    expect(source).not.toMatch(/return child\.exitCode !== null \|\| child\.killed/);
    expect(ELECTRON_LAUNCH_ATTEMPTS).toBeGreaterThanOrEqual(2);
    expect(ELECTRON_FIRST_WINDOW_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
    expect(source).not.toMatch(/BrowserWindow\.getAllWindows\(\)\[0\]\?\.show\(\)/);
  });

  it('skips wall-clock Chat perf gates on CI', () => {
    const source = fs.readFileSync(
      path.resolve(import.meta.dirname, '../performance/performance-regression.test.ts'),
      'utf8'
    );
    expect(source).toContain('first-paint timing is not a CI gate');
    expect(source).toContain('heapUsed vs 150MB/50MB-growth is not stable');
    expect(source).toContain('PERFORMANCE_THRESHOLDS.IPC_AVERAGE');
    expect(source).toContain('PERFORMANCE_THRESHOLDS.DOM_NODES');
  });

  it('bounds sendIPCFromMain and manual-update teardown', () => {
    const helper = fs.readFileSync(path.resolve(import.meta.dirname, './electron-test.ts'), 'utf8');
    const ipc = fs.readFileSync(
      path.resolve(import.meta.dirname, '../integration/ipc-communication.test.ts'),
      'utf8'
    );
    const update = fs.readFileSync(
      path.resolve(import.meta.dirname, '../integration/manual-update.test.ts'),
      'utf8'
    );
    expect(helper).toContain('sendIPCFromMain timed out');
    expect(ipc).toContain('main evaluate unavailable');
    expect(update).toContain('closeElectronApp');
    expect(update).not.toMatch(/await app\.close\(\)/);
  });

  it('does not await evaluate(app.quit()) in the bounded-shutdown case', () => {
    const shutdown = fs.readFileSync(
      path.resolve(import.meta.dirname, '../integration/bounded-shutdown.test.ts'),
      'utf8'
    );
    expect(shutdown).not.toMatch(
      /await electronApp\.evaluate\(\(\{ app \}\) => \{\s*app\.quit\(\)/
    );
    expect(shutdown).toContain('void electronApp');
  });

  it('ignores Playwright process() _object errors after the child already quit', async () => {
    const app = {
      process: vi.fn(() => {
        throw new TypeError("Cannot read properties of undefined (reading '_object')");
      }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    expect(peekElectronChildProcess(app)).toBeUndefined();
    await expect(closeElectronApp(app)).resolves.toBeUndefined();
    expect(app.close).toHaveBeenCalledTimes(1);
  });

  it('does not hang teardown when app.close() never settles', async () => {
    expect(ELECTRON_CLOSE_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    let exitListener: (() => void) | undefined;
    const child = {
      exitCode: null as number | null,
      killed: false,
      once: vi.fn((event: string, listener: () => void) => {
        if (event === 'exit') {
          exitListener = listener;
        }
      }),
      kill: vi.fn(() => {
        child.killed = true;
        exitListener?.();
        return true;
      }),
    };
    const app = {
      process: () => child,
      close: () => new Promise<void>(() => undefined),
    };
    const started = Date.now();
    await expect(closeElectronApp(app, 40)).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('waits for child exit after SIGKILL even when killed is already true', async () => {
    const child = {
      exitCode: null as number | null,
      killed: false,
      once: vi.fn(),
      kill: vi.fn(() => {
        child.killed = true;
        return true;
      }),
    };
    const app = {
      process: () => child,
      close: async () => undefined,
    };
    const started = Date.now();
    await expect(closeElectronApp(app, 10)).resolves.toBeUndefined();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(child.once).toHaveBeenCalledWith('exit', expect.any(Function));
    expect(Date.now() - started).toBeGreaterThanOrEqual(800);
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it('retries evaluate once after Playwright GC', async () => {
    const evaluate = vi
      .fn()
      .mockRejectedValueOnce(
        new Error('electronApplication.evaluate: Resulting promise was garbage collected.')
      )
      .mockResolvedValueOnce({ ok: true });
    const app = { evaluate };
    wrapEvaluateWithGcRetry(app);
    await expect(app.evaluate()).resolves.toEqual({ ok: true });
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it('points default Playwright launches at the local Electron harness', () => {
    const url = electronHarnessFileUrl();
    expect(url.startsWith('file:')).toBe(true);
    expect(isHarnessUrl(url)).toBe(true);
    expect(fs.existsSync(new URL(url))).toBe(true);
  });

  it('bounds manual-update firstWindow and uses the shared close helper', () => {
    const source = fs.readFileSync(
      path.resolve(import.meta.dirname, '../integration/manual-update.test.ts'),
      'utf8'
    );
    expect(source).toContain('launchElectronAppWithWindow');
    expect(source).toContain('closeElectronApp');
    expect(source).not.toMatch(/await app\.firstWindow\(\s*\)/);
    expect(source).not.toMatch(/await app\.close\(\)/);
  });
});

describe('launchElectronAppWithWindow', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-launch-unit-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await removeLaunchProfiles(directory);
  });

  /** One fake app per attempt. An error means that its first window never appears. */
  function fakeLaunches(...firstWindows: Array<Error | undefined>) {
    const apps = firstWindows.map((error) => ({
      firstWindow: vi.fn(() => (error ? Promise.reject(error) : Promise.resolve())),
      close: vi.fn().mockResolvedValue(undefined),
    }));
    const launch = vi.spyOn(_electron, 'launch');
    for (const app of apps) launch.mockResolvedValueOnce(app as never);
    return { apps, launch };
  }

  function launchApp() {
    return launchElectronAppWithWindow({
      appPath: '/app',
      userDataDir: directory,
      env: { ...process.env, HOME: os.homedir() },
    });
  }

  it('keeps the macOS prompt about reopening windows out of the launch', async () => {
    const { launch } = fakeLaunches(undefined);

    await launchApp();

    expect(launch.mock.calls[0]?.[0]?.args).toEqual([
      '/app',
      `--user-data-dir=${directory}-a1`,
      '-ApplePersistenceIgnoreState',
      'YES',
    ]);
  });

  it('retries once in a new profile and prints why the first attempt failed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { apps, launch } = fakeLaunches(new Error('window one is missing'), undefined);

    const { app } = await launchApp();

    expect(app).toBe(apps[1]);
    expect(apps[0]?.firstWindow).toHaveBeenCalledWith({
      timeout: ELECTRON_FIRST_WINDOW_TIMEOUT_MS,
    });
    expect(apps[0]?.close).toHaveBeenCalledTimes(1);
    expect(apps[1]?.close).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('window one is missing');
  });

  it('prints nothing when the first attempt succeeds', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { launch } = fakeLaunches(undefined);

    await launchApp();

    expect(launch).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reports the errors of both attempts when both fail', async () => {
    const { apps, launch } = fakeLaunches(
      new Error('window one is missing'),
      new Error('window two is missing')
    );

    const failure = launchApp();

    await expect(failure).rejects.toThrow('window one is missing');
    await expect(failure).rejects.toThrow('window two is missing');
    expect(launch).toHaveBeenCalledTimes(2);
    for (const app of apps) expect(app.close).toHaveBeenCalledTimes(1);
  });

  it('gives every attempt its own HOME inside its profile and removes them together', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { launch } = fakeLaunches(new Error('no window'), undefined);

    await launchApp();

    const homes = launch.mock.calls.map(([options]) => options?.env?.['HOME']);
    expect(homes).toEqual([`${directory}-a1/home`, `${directory}-a2/home`]);
    expect(homes).not.toContain(os.homedir());
    expect(launch.mock.calls.map(([options]) => options?.args?.[1])).toEqual([
      `--user-data-dir=${directory}-a1`,
      `--user-data-dir=${directory}-a2`,
    ]);
    expect(homes.every((home) => fs.existsSync(String(home)))).toBe(true);

    await removeLaunchProfiles(directory);
    expect([directory, `${directory}-a1`, `${directory}-a2`].filter(fs.existsSync)).toEqual([]);
  });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}
