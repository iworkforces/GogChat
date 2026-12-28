/**
 * App Launch Integration Tests
 * Tests basic application launch and initialization
 */

import {
  test,
  expect,
  getAppInfo,
  checkSecuritySettings,
  electronHarnessFileUrl,
  isMainWindowVisible,
  waitForAllFeatures,
} from '../helpers/electron-test';
import { activeUserDataDir, launchAgain } from '../helpers/profileRestart';
import packageJson from '../../package.json' with { type: 'json' };
import { IPC_CHANNELS } from '../../src/shared/constants';
import type {} from '../../src/shared/types/bridge.js';

test.describe('App Launch', () => {
  test('should launch the application successfully', async ({ electronApp }) => {
    const appInfo = await getAppInfo(electronApp);
    expect(appInfo.name).toBe('GogChat');
    expect(appInfo.version).toBe(packageJson.version);

    // startup-reveal.test.ts proves that the window appears without the show() of the fixture.
    await expect.poll(() => isMainWindowVisible(electronApp)).toBe(true);
  });

  test('should connect the page to main through the built preload script', async ({
    electronApp,
    mainWindow,
  }) => {
    // The listener is in place before the page sends; the preload observer may send other counts.
    await electronApp.evaluate(({ ipcMain }, channel) => {
      const received = new Promise<unknown>((resolve) => {
        const listener = (_event: unknown, count: unknown) => {
          if (count !== 7) return;
          ipcMain.removeListener(channel, listener);
          resolve(count);
        };
        ipcMain.on(channel, listener);
      });
      Reflect.set(globalThis, '__testUnreadReceived', received);
    }, IPC_CHANNELS.UNREAD_COUNT);

    await mainWindow.evaluate(() => {
      window.gogchat.sendUnreadCount(7);
    });
    expect(await electronApp.evaluate(() => Reflect.get(globalThis, '__testUnreadReceived'))).toBe(
      7
    );
  });

  test('should have correct security settings', async ({ electronApp }) => {
    expect(await checkSecuritySettings(electronApp)).toEqual({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    });
  });

  test('should load the configured page', async ({ mainWindow }) => {
    // Without options a test launch gets the local page instead of live Chat.
    await expect.poll(() => mainWindow.url()).toBe(electronHarnessFileUrl());
  });

  test('should have application menu', async ({ electronApp }) => {
    // Electron starts with a menu of its own, so the labels have to be those of GogChat.
    await expect
      .poll(
        () =>
          electronApp.evaluate(({ Menu }) =>
            Menu.getApplicationMenu()?.items.map((item) => item.label)
          ),
        { timeout: 15_000 }
      )
      .toEqual(['File', 'Edit', 'View', 'History', 'Preferences', 'Help']);
  });

  test('should enforce single instance', async ({ electronApp }) => {
    await waitForAllFeatures(electronApp);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
    await expect.poll(() => isMainWindowVisible(electronApp)).toBe(false);

    await launchAgain(await activeUserDataDir(electronApp));

    // The second process has ended by itself, and the first one shows its window again.
    await expect.poll(() => isMainWindowVisible(electronApp)).toBe(true);
  });

  test('should keep the window at its minimum size', async ({ electronApp }) => {
    const bounds = await electronApp.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setSize(100, 100);
      return window.getBounds();
    });
    expect(bounds.width).toBeGreaterThanOrEqual(480);
    expect(bounds.height).toBeGreaterThanOrEqual(570);
  });

  test('should keep the main window alive after close', async ({ electronApp }) => {
    await waitForAllFeatures(electronApp);
    // A window that really closes is still there for a moment, so the event itself has to tell.
    const refused = await electronApp.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      return new Promise<boolean>((resolve) => {
        window.once('close', (event) => resolve(event.defaultPrevented));
        window.close();
      });
    });
    expect(refused).toBe(true);

    await expect
      .poll(() =>
        electronApp.evaluate(({ app, BrowserWindow }) => ({
          hidden: app.isHidden(),
          windows: BrowserWindow.getAllWindows().length,
        }))
      )
      .toEqual({ hidden: true, windows: 1 });
  });
});
