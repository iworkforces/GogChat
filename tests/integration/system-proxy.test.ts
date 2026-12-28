/**
 * Connectivity and update checks with a proxy as the only route.
 *
 * The CONNECT proxy runs in the test process and answers as www.google.com and
 * api.github.com itself, so no request leaves the machine. Node's own fetch ignores the
 * proxy of the session and would never arrive here.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import type { IAccountWindowManager } from '../../src/shared/types/window.js';
import {
  closeElectronApp,
  launchElectronAppWithWindow,
  wrapEvaluateWithGcRetry,
  type LaunchedElectronApp,
} from '../helpers/electron-test';
import { githubUpdateFixture } from '../helpers/githubReleaseFixtures';
import { launchEnv, seedStoredApp } from '../helpers/profileRestart';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const CONNECTIVITY = 'HEAD https://www.google.com/generate_204';
const RELEASES = 'GET https://api.github.com/repos/iworkforces/GogChat/releases';

type ProxiedRequest = {
  target: string;
  cookie: string | undefined;
  accept: string | undefined;
  userAgent: string | undefined;
};

type LocalProxy = {
  port: number;
  requests: ProxiedRequest[];
  /** Answers the next release lists with headers and half a body, then nothing. */
  stallBodies: () => void;
  close: () => void;
};

async function startProxy(directory: string): Promise<LocalProxy> {
  const key = path.join(directory, 'key.pem');
  const cert = path.join(directory, 'cert.pem');
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2']
      .concat(['-subj', '/CN=gogchat-proxy-test'])
      .concat(['-keyout', key, '-out', cert]),
    { stdio: 'ignore' }
  );
  const requests: ProxiedRequest[] = [];
  let stalling = false;
  const origin = https.createServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (request, response) => {
      const target = `${request.method} https://${request.headers.host}${request.url}`;
      requests.push({
        target,
        cookie: request.headers.cookie,
        accept: request.headers.accept,
        userAgent: request.headers['user-agent'],
      });
      // Both answers may be cached and try to leave a cookie; neither may happen.
      response.setHeader('Cache-Control', 'public, max-age=3600');
      response.setHeader('Set-Cookie', 'planted=1; Path=/; Max-Age=3600; Secure');
      if (target === CONNECTIVITY) {
        response.writeHead(204).end();
      } else if (target === RELEASES) {
        const body = JSON.stringify(githubUpdateFixture('stable').body);
        response.writeHead(200, { 'Content-Type': 'application/json' });
        if (stalling) response.write(body.slice(0, body.length / 2));
        else response.end(body);
      } else {
        response.writeHead(404).end();
      }
    }
  );
  const proxy = http.createServer((_request, response) => response.writeHead(502).end());
  proxy.on('connect', (_request, socket, head) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) socket.unshift(head);
    origin.emit('connection', socket);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  return {
    port: (proxy.address() as AddressInfo).port,
    requests,
    stallBodies: () => {
      stalling = true;
    },
    close: () => {
      origin.closeAllConnections();
      proxy.closeAllConnections();
      proxy.close();
    },
  };
}

/** Message of the visible update window, or null while there is none. */
function updateMessage(app: LaunchedElectronApp): Promise<unknown> {
  return app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(
      (candidate) => !candidate.isDestroyed() && candidate.getTitle() === 'GogChat Updates'
    );
    if (!window?.isVisible()) return null;
    return window.webContents.executeJavaScript(
      `document.getElementById('update-message')?.textContent ?? null`
    );
  });
}

/** Starts a manual check, waits for its result window, and closes that window. */
async function manualCheckResult(app: LaunchedElectronApp, result: string): Promise<void> {
  await app.evaluate(() => {
    const check = Reflect.get(globalThis, '__gogchatCheckForUpdatesManual') as () => Promise<void>;
    Reflect.set(globalThis, '__proxyUpdateCheck', check());
  });
  await expect.poll(() => updateMessage(app), { timeout: 20_000 }).toBe(result);
  await app.evaluate(async ({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((candidate) => candidate.getTitle() === 'GogChat Updates')
      ?.close();
    await Reflect.get(globalThis, '__proxyUpdateCheck');
  });
}

test('connectivity and update checks follow the proxy without cookies or cached answers', async () => {
  test.setTimeout(180_000);
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'gogchat-proxy-')));
  const userDataDir = path.join(directory, 'profile');
  let proxy: LocalProxy | undefined;
  let launched: { app: LaunchedElectronApp } | undefined;
  try {
    proxy = await startProxy(directory);
    seedStoredApp(userDataDir, {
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
    await app.evaluate(async ({ session, shell }, port) => {
      shell.openExternal = async () => undefined;
      const { defaultSession } = session;
      await defaultSession.setProxy({ proxyRules: `http://127.0.0.1:${port}` });
      // The proxy presents its own certificate for both hosts.
      defaultSession.setCertificateVerifyProc((_request, verdict) => verdict(0));
      for (const url of ['https://www.google.com', 'https://api.github.com']) {
        await defaultSession.cookies.set({
          url,
          name: 'private',
          value: '1',
          secure: true,
          expirationDate: Date.now() / 1000 + 3600,
        });
      }
    }, proxy.port);
    await expect
      .poll(
        () =>
          app.evaluate(
            () =>
              '__gogchatInitialConnectivity' in globalThis &&
              '__gogchatCheckForUpdatesManual' in globalThis
          ),
        { timeout: 15_000 }
      )
      .toBe(true);

    // A navigation ends the check that every launch schedules, so only the calls below count.
    await app.evaluate(async () => {
      const manager = (
        Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => IAccountWindowManager
      )();
      const contents = manager.enumerateAccountWebContents()[0]?.webContents;
      await contents?.loadURL(contents.getURL());
    });
    proxy.requests.length = 0;

    const pages = await app.evaluate(async () => {
      const manager = (
        Reflect.get(globalThis, '__gogchatGetAccountWindowManager') as () => IAccountWindowManager
      )();
      const { checkForInternet } = Reflect.get(globalThis, '__gogchatInitialConnectivity') as {
        checkForInternet: (manager: IAccountWindowManager) => Promise<void>;
      };
      const page = () => manager.enumerateAccountWebContents()[0]?.webContents.getURL();
      const before = page();
      await checkForInternet(manager);
      await checkForInternet(manager);
      return { before, after: page() };
    });
    expect(pages.after).toBe(pages.before);
    // An offline verdict would have asked a second time per check.
    expect(proxy.requests.map(({ target }) => target)).toEqual([CONNECTIVITY, CONNECTIVITY]);

    await manualCheckResult(app, 'New release available');
    proxy.stallBodies();
    const stalledAt = Date.now();
    await manualCheckResult(app, 'Couldn’t check for updates');
    expect(Date.now() - stalledAt).toBeGreaterThanOrEqual(10_000);

    expect(proxy.requests.map(({ target }) => target)).toEqual([
      CONNECTIVITY,
      CONNECTIVITY,
      RELEASES,
      RELEASES,
    ]);
    expect(proxy.requests.map(({ cookie }) => cookie)).toEqual(Array(4).fill(undefined));
    const version = await app.evaluate(({ app: electronApp }) => electronApp.getVersion());
    for (const request of proxy.requests.slice(2)) {
      expect(request).toMatchObject({
        accept: 'application/vnd.github+json',
        userAgent: `GogChat/${version}`,
      });
    }
    const cookies = await app.evaluate(async ({ session }) =>
      (await session.defaultSession.cookies.get({})).map(({ name }) => name)
    );
    expect(cookies).toEqual(['private', 'private']);
  } finally {
    if (launched) await closeElectronApp(launched.app);
    proxy?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
