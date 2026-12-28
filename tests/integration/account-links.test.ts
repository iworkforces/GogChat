/**
 * Links opened in a secondary account, on both account backends.
 *
 * The account sessions answer chat.google.com themselves and shell.openExternal is replaced
 * before the first link, so no request leaves the machine and no browser opens.
 */

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import type { AccountIndex } from '../../src/shared/types/branded.js';
import type { IAccountWindowManager } from '../../src/shared/types/window.js';
import {
  closeElectronApp,
  launchElectronAppWithWindow,
  wrapEvaluateWithGcRetry,
  type LaunchedElectronApp,
} from '../helpers/electron-test';
import { launchEnv, seedStoredApp } from '../helpers/profileRestart';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const HOME = 'https://chat.google.com/u/0/';
const LINKS = [
  'https://chat.google.com/room/without-number',
  'https://chat.google.com/u/0/room/number-0',
  'https://chat.google.com/u/2/room/number-2',
];
const ATTACHMENT = 'https://chat.google.com/u/0/api/get_attachment_url?attachment=1';

type LinkRecord = {
  external: string[];
  popups: { url: string; ownSession: boolean }[];
};

/** Follows `url` in an account's page: `page` replaces the document, `window` asks for a new one. */
function openLink(
  app: LaunchedElectronApp,
  link: { account: number; url: string; into: 'page' | 'window' }
): Promise<void> {
  return app.evaluate((_electron, { account, url, into }) => {
    const manager = (
      Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => IAccountWindowManager
    )();
    const target = JSON.stringify(url);
    // Not awaited: the page may be gone before it can answer.
    void manager
      .getAccountWebContents(account as AccountIndex)
      ?.executeJavaScript(
        into === 'page' ? `void (location.href = ${target})` : `void window.open(${target})`,
        true
      );
  }, link);
}

/** Address of every account page, what reached the browser, and which windows were opened. */
function snapshot(app: LaunchedElectronApp): Promise<{ pages: string[] } & LinkRecord> {
  return app.evaluate(() => {
    const manager = (
      Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => IAccountWindowManager
    )();
    const record = Reflect.get(globalThis, '__linkRecord') as LinkRecord;
    return {
      pages: manager
        .listAccountIndices()
        .map((account) => manager.getAccountWebContents(account)?.getURL() ?? 'no page'),
      ...record,
    };
  });
}

function bringForward(app: LaunchedElectronApp, account: number): Promise<boolean> {
  return app.evaluate((_electron, index) => {
    const manager = (
      Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => IAccountWindowManager
    )();
    manager.focusAccount(index as AccountIndex);
    return manager.isAccountVisible(1 as AccountIndex);
  }, account);
}

for (const backend of ['browser-window', 'web-contents-view'] as const) {
  test(`links opened in account 1 stay in account 1 under ${backend}`, async () => {
    test.setTimeout(180_000);
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'gogchat-links-')));
    const userDataDir = path.join(directory, 'profile');
    let launched: { app: LaunchedElectronApp } | undefined;
    try {
      seedStoredApp(userDataDir, {
        useWebContentsView: backend === 'web-contents-view',
        autoCheckForUpdates: false,
        autoLaunchAtLogin: false,
        notificationPermissionRequested: true,
      });
      launched = await launchElectronAppWithWindow({
        appPath: PROJECT_ROOT,
        cwd: PROJECT_ROOT,
        userDataDir,
        env: { ...launchEnv(), CI: 'true' },
      });
      const app = wrapEvaluateWithGcRetry(launched.app);
      // The guards arrive with the deferred externalLinks feature.
      await expect
        .poll(
          () =>
            app.evaluate(() => {
              const manager = (
                Reflect.get(
                  globalThis,
                  '__gogchatGetAccountWindowManager'
                ) as () => IAccountWindowManager
              )();
              const [account] = manager.enumerateAccountWebContents();
              return account && account.webContents.listenerCount('will-navigate') > 0
                ? account.backend
                : null;
            }),
          { timeout: 15_000 }
        )
        .toBe(backend);

      await app.evaluate(async ({ session, shell }, home) => {
        const record: LinkRecord = { external: [], popups: [] };
        Reflect.set(globalThis, '__linkRecord', record);
        shell.openExternal = async (url) => {
          record.external.push(url);
        };
        for (const account of [0, 1]) {
          session
            .fromPartition(`persist:account-${account}`)
            .protocol.handle(
              'https',
              () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } })
            );
        }
        const manager = (
          Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => IAccountWindowManager
        )();
        manager.createAccountWindow(home, 1 as AccountIndex);
        manager
          .getAccountWebContents(1 as AccountIndex)
          ?.on('did-create-window', (window, { url }) => {
            record.popups.push({
              url,
              ownSession: window.webContents.session === session.fromPartition('persist:account-1'),
            });
            window.destroy();
          });
        await manager.getAccountWebContents(0 as AccountIndex)?.loadURL(home);
      }, HOME);
      await expect
        .poll(() => snapshot(app))
        .toEqual({ pages: [HOME, HOME], external: [], popups: [] });

      const popups: LinkRecord['popups'] = [];
      let page = HOME;
      for (const front of [1, 0]) {
        const visible = await bringForward(app, front);
        if (backend === 'web-contents-view') expect(visible).toBe(front === 1);
        for (const url of LINKS) {
          await openLink(app, { account: 1, url, into: 'window' });
          popups.push({ url, ownSession: true });
          await expect
            .poll(() => snapshot(app))
            .toEqual({ pages: [HOME, page], external: [], popups });
          page = `${url}/${front}`;
          await openLink(app, { account: 1, url: page, into: 'page' });
          await expect
            .poll(() => snapshot(app))
            .toEqual({ pages: [HOME, page], external: [], popups });
        }
      }

      // Account 0 is still in front, so with views account 1 is off screen here.
      for (const [index, into] of (['window', 'page'] as const).entries()) {
        await openLink(app, { account: 1, url: ATTACHMENT, into });
        await expect
          .poll(() => snapshot(app))
          .toEqual({ pages: [HOME, page], external: Array(index + 1).fill(ATTACHMENT), popups });
      }
      if (backend === 'web-contents-view') {
        expect(
          await app.evaluate(() =>
            (
              Reflect.get(
                globalThis,
                '__gogchatGetAccountWindowManager'
              ) as () => IAccountWindowManager
            )().isAccountVisible(0 as AccountIndex)
          )
        ).toBe(true);
      }

      // The one exception: account 0 still sends a numbered link to the account of that number.
      const numbered = 'https://chat.google.com/u/1/room/from-account-0';
      await openLink(app, { account: 0, url: numbered, into: 'page' });
      await expect
        .poll(() => snapshot(app))
        .toEqual({ pages: [HOME, numbered], external: [ATTACHMENT, ATTACHMENT], popups });
    } finally {
      if (launched) await closeElectronApp(launched.app);
      await rm(directory, { recursive: true, force: true });
    }
  });
}
