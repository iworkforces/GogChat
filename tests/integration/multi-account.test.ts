/**
 * Multi-Account Integration Tests
 * Asks the account manager of the running app about its accounts
 */

import type {} from 'electron';
import { test, expect, electronHarnessFileUrl, waitForAllFeatures } from '../helpers/electron-test';
import type { AccountIndex } from '../../src/shared/types/branded';
import type { IAccountWindowManager } from '../../src/shared/types/window';

const PRIMARY = 0 as AccountIndex;
const SECONDARY = 1 as AccountIndex;
const PAGE = electronHarnessFileUrl();
const CHAT = 'https://chat.google.com/';
const LOGIN = 'https://accounts.google.com/v3/signin';

type ElectronMain = typeof import('electron');

/** Run `work` in the main process on the account manager the app itself uses. */
function askManager<Result, Input = undefined>(
  app: { evaluate: (work: unknown, arg: unknown) => Promise<Result> },
  work: (
    manager: IAccountWindowManager,
    input: Input,
    electron: ElectronMain
  ) => Result | Promise<Result>,
  input?: Input
): Promise<Result> {
  return app.evaluate(
    (electron: ElectronMain, request: { work: string; input: Input }) => {
      const getManager: () => IAccountWindowManager = Reflect.get(
        globalThis,
        '__gogchatGetAccountWindowManager'
      );
      const run = new Function(`return (${request.work})`)() as typeof work;
      return run(getManager(), request.input, electron);
    },
    { work: work.toString(), input }
  );
}

test.describe('Multi-Account Management', () => {
  test('should create primary account window on launch', async ({ electronApp }) => {
    const launched = await askManager(electronApp, (manager, _input, { BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows();
      return {
        accounts: manager.listAccountIndices(),
        windows: windows.length,
        isAccountWindow: windows[0] === manager.getAccountWindow(0 as AccountIndex),
      };
    });

    expect(launched).toEqual({ accounts: [PRIMARY], windows: 1, isAccountWindow: true });
  });

  test('should have correct session partition for primary account', async ({ electronApp }) => {
    const usesPartition = await askManager(
      electronApp,
      (manager, account, { session }) =>
        manager.getAccountWebContents(account)?.session ===
        session.fromPartition('persist:account-0'),
      PRIMARY
    );

    expect(usesPartition).toBe(true);
  });

  test('should register account window with accountWindowManager', async ({ electronApp }) => {
    const state = await askManager(
      electronApp,
      (manager, { url, account }) => {
        const before = manager.hasAccount(account);
        const window = manager.createAccountWindow(url, account);
        return {
          before,
          after: manager.hasAccount(account),
          count: manager.getAccountCount(),
          indices: manager.listAccountIndices(),
          indexOfWindow: manager.getAccountIndex(window),
        };
      },
      { url: PAGE, account: SECONDARY }
    );

    expect(state).toEqual({
      before: false,
      after: true,
      count: 2,
      indices: [PRIMARY, SECONDARY],
      indexOfWindow: SECONDARY,
    });
  });

  test('should track window bounds per account', async ({ electronApp }) => {
    await askManager(
      electronApp,
      (manager, { url, accounts }) => {
        manager.createAccountWindow(url, accounts[1]!).showInactive();
        manager.getAccountWindow(accounts[0]!)?.setSize(700, 600);
        manager.getAccountWindow(accounts[1]!)?.setSize(620, 580);
      },
      { url: PAGE, accounts: [PRIMARY, SECONDARY] }
    );

    // The state is saved a moment after the last change. macOS may adjust the requested size, so
    // the windows themselves say what is right.
    await expect
      .poll(() =>
        askManager(
          electronApp,
          (manager, accounts) => {
            const saved = accounts.map((account) => manager.getAccountWindowState(account)?.bounds);
            const actual = accounts.map((account) =>
              manager.getAccountWindow(account)?.getBounds()
            );
            return {
              tracked: accounts.map(
                (_account, index) =>
                  actual[index] !== undefined &&
                  saved[index]?.width === actual[index].width &&
                  saved[index]?.height === actual[index].height
              ),
              ownBounds: saved[0]?.width !== saved[1]?.width,
            };
          },
          [PRIMARY, SECONDARY]
        )
      )
      .toEqual({ tracked: [true, true], ownBounds: true });
  });

  test('should get correct account index for webContents', async ({ electronApp }) => {
    const indices = await askManager(
      electronApp,
      (manager, { url, accounts }) => {
        manager.createAccountWindow(url, accounts[1]!);
        const pageIds = accounts.map((account) => manager.getAccountWebContents(account)?.id);
        return [...pageIds, -1].map((id) => manager.getAccountForWebContents(id as never));
      },
      { url: PAGE, accounts: [PRIMARY, SECONDARY] }
    );

    expect(indices).toEqual([PRIMARY, SECONDARY, null]);
  });

  test('should keep the sign-in state until Chat has loaded', async ({ electronApp }) => {
    await waitForAllFeatures(electronApp);
    await electronApp.evaluate(({ session }) => {
      session
        .fromPartition('persist:account-0')
        .protocol.handle(
          'https',
          () => new Response('<title>local</title>', { headers: { 'content-type': 'text/html' } })
        );
    });
    const openPage = (url: string) =>
      askManager(
        electronApp,
        async (manager, target) => {
          const page = manager.getAccountWebContents(0 as AccountIndex)!;
          // The end of a page that still loads would count as the end of the next one.
          if (page.isLoading()) {
            await new Promise<void>((resolve) => page.once('did-stop-loading', () => resolve()));
          }
          await page.loadURL(target);
          return {
            signingIn: manager.isBootstrap(0 as AccountIndex),
            accounts: manager.getBootstrapAccounts(),
          };
        },
        url
      );

    expect(await openPage(LOGIN)).toEqual({ signingIn: true, accounts: [PRIMARY] });
    expect(await openPage(CHAT)).toEqual({ signingIn: false, accounts: [] });
  });

  test('should maintain separate window references', async ({ electronApp }) => {
    const separate = await askManager(
      electronApp,
      (manager, { url, account }, { session }) => {
        manager.createAccountWindow(url, account);
        const [first, second] = manager.getAllWindows();
        return {
          windows: manager.getAllWindows().length,
          sameWindow: first === second,
          sameSession: first?.webContents.session === second?.webContents.session,
          ownPartition:
            second?.webContents.session === session.fromPartition(`persist:account-${account}`),
        };
      },
      { url: PAGE, account: SECONDARY }
    );

    expect(separate).toEqual({
      windows: 2,
      sameWindow: false,
      sameSession: false,
      ownPartition: true,
    });
  });

  test('should unregister a secondary account when its window closes', async ({ electronApp }) => {
    const states = await askManager(
      electronApp,
      async (manager, { url, account }) => {
        const window = manager.createAccountWindow(url, account);
        const pageId = window.webContents.id as never;
        const state = () => ({
          known: manager.hasAccount(account),
          accounts: manager.listAccountIndices(),
          hasWindow: manager.getAccountWindow(account) !== null,
          pageBelongsTo: manager.getAccountForWebContents(pageId),
        });
        const open = state();
        const closed = new Promise<void>((resolve) => window.once('closed', () => resolve()));
        window.close();
        await closed;
        return { open, closed: state() };
      },
      { url: PAGE, account: SECONDARY }
    );

    expect(states).toEqual({
      open: {
        known: true,
        accounts: [PRIMARY, SECONDARY],
        hasWindow: true,
        pageBelongsTo: SECONDARY,
      },
      closed: { known: false, accounts: [PRIMARY], hasWindow: false, pageBelongsTo: null },
    });
  });

  test('should handle getMostRecentWindow correctly', async ({ electronApp }) => {
    const visits = [SECONDARY, PRIMARY, SECONDARY];
    const mostRecent = await askManager(
      electronApp,
      (manager, { url, account, order }) => {
        manager.createAccountWindow(url, account);
        return order.map((index) => {
          manager.focusAccount(index);
          const window = manager.getMostRecentWindow();
          return window && manager.getAccountIndex(window);
        });
      },
      { url: PAGE, account: SECONDARY, order: visits }
    );

    expect(mostRecent).toEqual(visits);
  });

  test('should get account webContents correctly', async ({ electronApp, mainWindow }) => {
    const unknownPage = await askManager(
      electronApp,
      async (manager, accounts) => {
        await manager
          .getAccountWebContents(accounts[0]!)
          ?.executeJavaScript(`void (document.body.dataset.askedBy = 'manager')`);
        return manager.getAccountWebContents(accounts[1]!);
      },
      [PRIMARY, SECONDARY]
    );

    // The page the user sees is the one the manager hands out.
    expect(await mainWindow.evaluate(() => document.body.dataset['askedBy'])).toBe('manager');
    expect(unknownPage).toBeNull();
  });

  test('should name a new account window before its page has a title', async ({ electronApp }) => {
    const title = await askManager(
      electronApp,
      (manager, { url, account }) => manager.createAccountWindow(url, account).getTitle(),
      { url: PAGE, account: SECONDARY }
    );

    expect(title).toBe('GogChat');
  });
});
