/**
 * A navigation that never leaves the page must not stop the preload features. Each way fires
 * `beforeunload` in the built app, and the same document has to keep reporting afterwards.
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { IPC_CHANNELS } from '../../src/shared/constants.js';
import { expect, test } from '../helpers/electron-test.js';

const RECORD_KEY = '__cancelledNavigationIpc';

// The package root, so that the app finds its built preload script.
test.use({ appPath: join(import.meta.dirname, '../..') });

async function startServer() {
  const server = createServer((request, response) => {
    if (request.url === '/download') {
      response.writeHead(200, { 'content-disposition': 'attachment; filename="report.txt"' });
      response.end('report');
      return;
    }
    response.writeHead(204).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: (path: string) => `http://127.0.0.1:${port}${path}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Record page reports, and keep links and downloads of this test away from the desktop. */
async function prepareMain(app: ElectronApplication): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow, ipcMain, shell }, { key, channels }) => {
      const records: { channel: string; data: unknown }[] = [];
      Reflect.set(globalThis, key, records);
      for (const channel of channels) {
        ipcMain.on(channel, (_event, data) => records.push({ channel, data }));
      }
      shell.openExternal = async () => {};
      const contents = BrowserWindow.getAllWindows()[0]?.webContents;
      contents?.session.setPermissionRequestHandler((_contents, _permission, callback) =>
        callback(false)
      );
      contents?.session.on('will-download', (event) => event.preventDefault());
    },
    { key: RECORD_KEY, channels: [IPC_CHANNELS.UNREAD_COUNT, IPC_CHANNELS.FAVICON_CHANGED] }
  );
}

function lastReport(app: ElectronApplication, channel: string): Promise<unknown> {
  return app.evaluate(
    (_electron, input) => {
      const records: { channel: string; data: unknown }[] = Reflect.get(globalThis, input.key);
      return records.findLast((record) => record.channel === input.channel)?.data;
    },
    { key: RECORD_KEY, channel }
  );
}

const clickLink = (page: Page, href: string) =>
  page.evaluate((target) => {
    const link = document.createElement('a');
    link.href = target;
    document.body.append(link);
    link.click();
    link.remove();
  }, href);

/** Main-side load; Chromium reports a load that commits nothing as aborted. */
const loadFromMain = (app: ElectronApplication, url: string) =>
  app.evaluate(
    ({ BrowserWindow }, target) =>
      BrowserWindow.getAllWindows()[0]
        ?.webContents.loadURL(target)
        .then(
          () => 'committed',
          (error: Error) => error.message
        ),
    url
  );

test('keeps unread count, favicon and search working after navigations that do not happen', async ({
  electronApp,
  mainWindow: page,
}) => {
  const server = await startServer();
  try {
    await prepareMain(electronApp);
    await page.evaluate(() => {
      document.body.insertAdjacentHTML(
        'beforeend',
        `<div class="RuSDjb"><span class="OK1FOb" aria-label="1 unread message">1</span></div>
         <input name="q" value="" />`
      );
      document.head.insertAdjacentHTML('beforeend', '<link rel="icon" href="data:,start" />');
      Object.assign(window, { __sameDocument: true, __beforeUnloads: 0 });
      window.addEventListener('beforeunload', () => {
        Reflect.set(window, '__beforeUnloads', Reflect.get(window, '__beforeUnloads') + 1);
      });
    });
    await expect.poll(() => lastReport(electronApp, IPC_CHANNELS.UNREAD_COUNT)).toBe(1);

    const attempts: [string, () => Promise<unknown>][] = [
      ['an e-mail link', () => clickLink(page, 'mailto:someone@example.com')],
      ['a link the app opens elsewhere', () => clickLink(page, 'https://example.com/')],
      ['a download', () => loadFromMain(electronApp, server.url('/download'))],
      ['an empty answer', () => loadFromMain(electronApp, server.url('/empty'))],
    ];
    for (const [index, [name, navigate]] of attempts.entries()) {
      await test.step(name, async () => {
        const unloads = index + 1;
        await navigate();
        await expect
          .poll(() => page.evaluate(() => Reflect.get(window, '__beforeUnloads')))
          .toBe(unloads);
        expect(await page.evaluate(() => Reflect.get(window, '__sameDocument'))).toBe(true);

        const count = unloads * 10;
        const icon = `data:image/png;base64,${unloads}000`;
        await page.evaluate(
          ([nextCount, nextIcon]) => {
            const badge = document.querySelector('.OK1FOb');
            if (badge) badge.textContent = String(nextCount);
            document.querySelector('link[rel="icon"]')?.setAttribute('href', String(nextIcon));
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          },
          [count, icon] as const
        );
        await expect.poll(() => lastReport(electronApp, IPC_CHANNELS.UNREAD_COUNT)).toBe(count);
        await expect.poll(() => lastReport(electronApp, IPC_CHANNELS.FAVICON_CHANGED)).toBe(icon);

        await electronApp.evaluate(({ BrowserWindow }, channel) => {
          BrowserWindow.getAllWindows()[0]?.webContents.send(channel);
        }, IPC_CHANNELS.SEARCH_SHORTCUT);
        await page.waitForFunction(() => document.activeElement?.getAttribute('name') === 'q');
      });
    }
  } finally {
    await server.close();
  }
});
