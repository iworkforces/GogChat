/**
 * End-to-End User Workflow Tests
 * Tests complete user journeys through the application
 */

import path from 'node:path';

import {
  test,
  expect,
  closeElectronApp,
  dockBadge,
  getAppInfo,
  isMainWindowVisible,
  isHarnessUrl,
  takeScreenshot,
  waitForAllFeatures,
} from '../helpers/electron-test';
import type { LaunchedElectronApp } from '../helpers/electron-test';
import { activeUserDataDir, quitApp, relaunchProfile } from '../helpers/profileRestart';
import packageJson from '../../package.json' with { type: 'json' };
import type {} from '../../src/shared/types/bridge.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');

/** Choose an item of the application menu, as the user does. */
function chooseMenuItem(app: LaunchedElectronApp, label: string): Promise<unknown> {
  return app.evaluate(({ Menu }, wanted: string) => {
    const item = Menu.getApplicationMenu()
      ?.items.flatMap((menu) => menu.submenu?.items ?? [])
      .find((entry) => entry.label === wanted);
    if (!item) throw new Error(`The menu has no item "${wanted}"`);
    item.click();
  }, label);
}

/** What "Disable Spell Checker" says, and whether the session of account 0 checks spelling. */
function spellChecker(app: LaunchedElectronApp): Promise<unknown> {
  return app.evaluate(({ Menu, session }) => ({
    disabledInMenu: Menu.getApplicationMenu()
      ?.items.flatMap((menu) => menu.submenu?.items ?? [])
      .find((entry) => entry.label === 'Disable Spell Checker')?.checked,
    active: session.fromPartition('persist:account-0').isSpellCheckerEnabled(),
  }));
}

/** Catch what the app wants to open in the browser of the user. */
async function interceptBrowser(app: LaunchedElectronApp): Promise<() => Promise<unknown>> {
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    Reflect.set(globalThis, '__openedInBrowser', opened);
    shell.openExternal = async (url) => {
      opened.push(url);
    };
  });
  return () => app.evaluate(() => Reflect.get(globalThis, '__openedInBrowser'));
}

test.describe('User Workflows', () => {
  test('should run the app that a user starts', async ({ electronApp, mainWindow }) => {
    expect(await getAppInfo(electronApp)).toMatchObject({
      name: 'GogChat',
      version: packageJson.version,
    });
    expect(isHarnessUrl(mainWindow.url())).toBe(true);
    expect(await mainWindow.evaluate(() => typeof window.gogchat?.sendUnreadCount)).toBe(
      'function'
    );
  });

  test.describe('Sign In and Navigation', () => {
    test('should complete sign-in flow', async ({ mainWindow }) => {
      await mainWindow.waitForLoadState('domcontentloaded').catch(() => undefined);
      // Login/account-picker shells have role=main and listitems. CI has no session.
      test.skip(
        Boolean(process.env['CI'] || process.env['GITHUB_ACTIONS']),
        'unauthenticated CI has no Google session'
      );
      const conversationCount = await mainWindow.locator('[role="listitem"]').count();
      test.skip(conversationCount === 0, 'unauthenticated CI has no Google session');
      await takeScreenshot(mainWindow, 'main-chat-interface');
    });

    test('should navigate between chats', async ({ mainWindow }) => {
      // Login/account-picker shells have listitems; do not treat them as chats.
      test.skip(
        Boolean(process.env['CI'] || process.env['GITHUB_ACTIONS']),
        'unauthenticated CI has no Google session'
      );
      const conversationCount = await mainWindow.locator('[role="listitem"]').count();
      test.skip(conversationCount === 0, 'unauthenticated CI has no Google session');
      await mainWindow.waitForSelector('[role="navigation"]', { timeout: 10000 });

      await mainWindow.locator('[role="listitem"]').first().click();

      // Should see messages area
      await mainWindow.waitForSelector('[role="main"]');
    });

    test('should use search functionality', async ({ electronApp, mainWindow }) => {
      await waitForAllFeatures(electronApp);
      // The search field as Chat names it.
      await mainWindow.evaluate(() => {
        document.body.insertAdjacentHTML('beforeend', '<input name="q" />');
      });
      const searchInput = mainWindow.locator('input[name="q"]');

      await chooseMenuItem(electronApp, 'Search');
      await expect(searchInput).toBeFocused();
      await mainWindow.keyboard.type('test search');
      await expect(searchInput).toHaveValue('test search');
    });
  });

  test.describe('Message Handling', () => {
    test('should send and receive messages', async ({ mainWindow }) => {
      test.skip(
        Boolean(process.env['CI'] || process.env['GITHUB_ACTIONS']),
        'unauthenticated CI has no Google session'
      );
      const conversationCount = await mainWindow.locator('[role="listitem"]').count();
      test.skip(conversationCount === 0, 'unauthenticated CI has no Google session');

      const text = `Test message ${Date.now()}`;
      const messageInput = mainWindow.locator('[contenteditable="true"]').first();
      await messageInput.fill(text);
      await messageInput.press('Enter');

      await expect(messageInput).not.toContainText(text);
      await expect(mainWindow.getByText(text).first()).toBeVisible();
      await takeScreenshot(mainWindow, 'message-sent');
    });

    test('should show unread count badge', async ({ electronApp, mainWindow }) => {
      await waitForAllFeatures(electronApp);
      // The conversation list as Chat draws it. The preload script counts it.
      await mainWindow.evaluate(() => {
        document.body.insertAdjacentHTML(
          'beforeend',
          `<div class="RuSDjb"><span class="OK1FOb" aria-label="3 unread messages">3</span></div>
           <div class="RuSDjb"><span class="OK1FOb" aria-label="1 unread message">1</span></div>`
        );
      });
      await expect.poll(() => dockBadge(electronApp), { timeout: 10_000 }).toBe('4');

      // The user reads the first conversation.
      await mainWindow
        .locator('.OK1FOb')
        .first()
        .evaluate((badge) => badge.remove());
      await expect.poll(() => dockBadge(electronApp)).toBe('1');
    });
  });

  test.describe('Window Management', () => {
    test('should show a hidden window again', async ({ electronApp }) => {
      await waitForAllFeatures(electronApp);
      await chooseMenuItem(electronApp, 'Hide Window');
      await expect.poll(() => isMainWindowVisible(electronApp)).toBe(false);

      // What macOS reports for a click on the Dock icon.
      await electronApp.evaluate(({ app }) => {
        app.emit('activate');
      });
      await expect.poll(() => isMainWindowVisible(electronApp)).toBe(true);
    });
  });

  test.describe('Preferences', () => {
    test('should toggle spell checker', async ({ electronApp }) => {
      await waitForAllFeatures(electronApp);
      expect(await spellChecker(electronApp)).toEqual({ disabledInMenu: false, active: true });

      await chooseMenuItem(electronApp, 'Disable Spell Checker');
      expect(await spellChecker(electronApp)).toEqual({ disabledInMenu: true, active: false });

      await chooseMenuItem(electronApp, 'Disable Spell Checker');
      expect(await spellChecker(electronApp)).toEqual({ disabledInMenu: false, active: true });
    });

    test('should keep a changed preference after a restart', async ({ electronApp }) => {
      await waitForAllFeatures(electronApp);
      await chooseMenuItem(electronApp, 'Disable Spell Checker');
      const profileDir = await activeUserDataDir(electronApp);
      await quitApp(electronApp);

      const restarted = await relaunchProfile({
        appPath: PROJECT_ROOT,
        cwd: PROJECT_ROOT,
        profileDir,
      });
      try {
        await waitForAllFeatures(restarted);
        expect(await spellChecker(restarted)).toEqual({ disabledInMenu: true, active: false });
      } finally {
        await closeElectronApp(restarted);
      }
    });
  });

  test.describe('External Links', () => {
    test('should handle external links', async ({ electronApp, mainWindow }) => {
      await waitForAllFeatures(electronApp);
      const openedInBrowser = await interceptBrowser(electronApp);
      const start = mainWindow.url();
      await mainWindow.evaluate(() => {
        document.body.insertAdjacentHTML(
          'beforeend',
          '<a id="test-external-link" href="https://github.com/" target="_blank">External Link</a>'
        );
      });

      await mainWindow.locator('#test-external-link').click();

      await expect.poll(openedInBrowser).toEqual(['https://github.com/']);
      expect(mainWindow.url()).toBe(start);
      expect(
        await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
      ).toBe(1);
    });

    test('should allow Google domain navigation', async ({ electronApp, mainWindow }) => {
      await waitForAllFeatures(electronApp);
      const openedInBrowser = await interceptBrowser(electronApp);
      // Every address answers from inside the app, so the case needs no account and no network.
      await electronApp.evaluate(({ session }) => {
        session
          .fromPartition('persist:account-0')
          .protocol.handle(
            'https',
            () => new Response('<title>local</title>', { headers: { 'content-type': 'text/html' } })
          );
      });
      await mainWindow.goto('https://chat.google.com/');

      await mainWindow.evaluate(() => {
        window.location.href = 'https://accounts.google.com/';
      });
      await expect.poll(() => mainWindow.url()).toBe('https://accounts.google.com/');
      expect(await openedInBrowser()).toEqual([]);

      await mainWindow.evaluate(() => {
        window.location.href = 'https://example.com/';
      });
      await expect.poll(openedInBrowser).toEqual(['https://example.com/']);
      expect(mainWindow.url()).toBe('https://accounts.google.com/');
    });
  });
});
