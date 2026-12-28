/**
 * Performance Regression Tests
 * Fail when the running app leaks or gets slower. Startup time has its own check:
 * scripts/headless-startup.js and scripts/check-perf-budget.js.
 */

import {
  test,
  expect,
  evaluateWithRequire,
  getAppInfo,
  waitForAllFeatures,
} from '../helpers/electron-test';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'perf_hooks';
import packageJson from '../../package.json' with { type: 'json' };
import type { getPerformanceMonitor } from '../../src/main/utils/lifecycle/performanceMonitor.js';
import { IPC_CHANNELS, RATE_LIMITS } from '../../src/shared/constants';
import type {} from '../../src/shared/types/bridge.js';
import type { IAccountWindowManager } from '../../src/shared/types/window';

const PERFORMANCE_THRESHOLDS = {
  // Milliseconds for a Playwright page.evaluate round trip, not in-process IPC.
  IPC_AVERAGE: 50,
  IPC_MAX: 250,
  MEMORY_BASELINE: 150 * 1024 * 1024, // 150MB
  MEMORY_GROWTH: 50 * 1024 * 1024, // 50MB
  CPU_IDLE: 5, // 5% CPU usage when idle
};

/** Load the page of account 0 again. Each load sends its events to the main process. */
async function reloadPage(mainWindow, times: number): Promise<void> {
  for (let i = 0; i < times; i++) {
    await mainWindow.reload();
  }
}

/** What the main process holds: listeners per event, and timers that keep it awake. */
function heldByMain(electronApp) {
  return electronApp.evaluate(({ ipcMain }) => {
    const getManager: () => IAccountWindowManager = Reflect.get(
      globalThis,
      '__gogchatGetAccountWindowManager'
    );
    const countListeners = (emitter: NodeJS.EventEmitter) =>
      Object.fromEntries(
        emitter.eventNames().map((name) => [String(name), emitter.listenerCount(name)])
      );
    return {
      listeners: {
        page: countListeners(getManager().getAccountWebContents(0 as never)!),
        ipcMain: countListeners(ipcMain),
      },
      timeouts: process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout')
        .length,
    };
  });
}

/** Heap of the main process after a garbage collection, so that only kept memory counts. */
function heapOfMain(electronApp): Promise<number> {
  return evaluateWithRequire(electronApp, (api) => {
    const v8: typeof import('node:v8') = api.require('node:v8');
    const vm: typeof import('node:vm') = api.require('node:vm');
    v8.setFlagsFromString('--expose-gc');
    (vm.runInNewContext('gc') as () => void)();
    return process.memoryUsage().heapUsed;
  });
}

/** CPU time of the main process in percent of one core. */
function cpuOfMain(electronApp, milliseconds: number): Promise<number> {
  return electronApp.evaluate((_electron, duration: number) => {
    const start = process.cpuUsage();
    return new Promise<number>((resolve) => {
      setTimeout(() => {
        const { user, system } = process.cpuUsage(start);
        resolve(((user + system) / 1000 / duration) * 100);
      }, duration);
    });
  }, milliseconds);
}

test.describe('Performance Regression Tests', () => {
  test('should measure the app that a user starts', async ({ electronApp, mainWindow }) => {
    expect(await getAppInfo(electronApp)).toMatchObject({
      name: 'GogChat',
      version: packageJson.version,
    });
    expect(await mainWindow.evaluate(() => typeof window.gogchat?.sendUnreadCount)).toBe(
      'function'
    );
  });

  test.describe('Runtime Performance', () => {
    test('should not leak memory on navigation', async ({ electronApp, mainWindow }) => {
      await waitForAllFeatures(electronApp);
      const before = await heapOfMain(electronApp);
      expect(before).toBeLessThan(PERFORMANCE_THRESHOLDS.MEMORY_BASELINE);

      await reloadPage(mainWindow, 5);

      const growth = (await heapOfMain(electronApp)) - before;
      expect(growth).toBeLessThan(PERFORMANCE_THRESHOLDS.MEMORY_GROWTH);
    });

    test('should have low CPU usage when idle', async ({ electronApp }) => {
      test.skip(
        Boolean(process.env['CI'] || process.env['GITHUB_ACTIONS']),
        'shared CI machines are too noisy for an idle CPU measurement'
      );
      await waitForAllFeatures(electronApp);
      // Work that belongs to the start ends with the first quiet second. The app has to stay quiet.
      await expect
        .poll(() => cpuOfMain(electronApp, 1000), { timeout: 20_000 })
        .toBeLessThan(PERFORMANCE_THRESHOLDS.CPU_IDLE);

      expect(await cpuOfMain(electronApp, 3000)).toBeLessThan(PERFORMANCE_THRESHOLDS.CPU_IDLE);
    });

    test('should handle rapid IPC messages without degradation', async ({
      electronApp,
      mainWindow,
    }) => {
      await waitForAllFeatures(electronApp);
      const durations: number[] = [];
      for (let i = 0; i < 100; i++) {
        const start = performance.now();
        await mainWindow.evaluate((count) => {
          window.gogchat.sendUnreadCount(count);
        }, i);
        durations.push(performance.now() - start);
      }

      const average = durations.reduce((sum, duration) => sum + duration, 0) / durations.length;
      expect(average).toBeLessThan(PERFORMANCE_THRESHOLDS.IPC_AVERAGE);
      expect(Math.max(...durations)).toBeLessThan(PERFORMANCE_THRESHOLDS.IPC_MAX);

      // The rate limit lets the first messages of every second through to the handler.
      const handled = await electronApp.evaluate((_electron, channel: string) => {
        const getMonitor: typeof getPerformanceMonitor = Reflect.get(
          globalThis,
          '__gogchatIPCPerformance'
        );
        return getMonitor()
          .getIpcLatencySamples()
          .filter((sample) => sample.channel === channel).length;
      }, IPC_CHANNELS.UNREAD_COUNT);
      expect(handled).toBeGreaterThanOrEqual(RATE_LIMITS.IPC_UNREAD_COUNT);
    });
  });

  test.describe('Resource Usage', () => {
    test('should release listeners and timers after every reload', async ({
      electronApp,
      mainWindow,
    }) => {
      await waitForAllFeatures(electronApp);
      // Some listeners of the start only wait for the first navigation.
      await reloadPage(mainWindow, 1);
      const before = await heldByMain(electronApp);

      await reloadPage(mainWindow, 5);

      expect((await heldByMain(electronApp)).listeners).toEqual(before.listeners);
      // A few timers of the start may begin or end meanwhile. A leak shows all the same: one timer
      // per reload outnumbers them.
      await expect
        .poll(async () => (await heldByMain(electronApp)).timeouts)
        .toBeLessThanOrEqual(before.timeouts);
    });
  });

  test.describe('Bundle Size', () => {
    test('should have reasonable JavaScript bundle size', async () => {
      const mainSize = statSync(join(process.cwd(), 'lib/main/index.js')).size;
      const preloadSize = statSync(join(process.cwd(), 'lib/preload/index.js')).size;
      expect(mainSize + preloadSize).toBeLessThan(1024 * 1024);
    });
  });

  test.describe('Performance Monitoring', () => {
    test('should track performance marks', async ({ electronApp }) => {
      await waitForAllFeatures(electronApp);
      const markers: Record<string, number> = await electronApp.evaluate(() => {
        const getMonitor: typeof getPerformanceMonitor = Reflect.get(
          globalThis,
          '__gogchatIPCPerformance'
        );
        return getMonitor().getMetrics();
      });

      const startup = ['app-start', 'app-ready', 'account-0-ready', 'all-features-loaded'];
      // The monitor keeps its markers in the order in which the app set them.
      expect(Object.keys(markers).filter((name) => startup.includes(name))).toEqual(startup);
      const times = startup.map((name) => Number(markers[name]));
      expect(times).toEqual(times.toSorted((a, b) => a - b));
    });
  });
});
