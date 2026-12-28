/**
 * Unexpected errors in the built app: a rejection leaves it running, and an uncaught exception ends
 * it through the staged shutdown, in a packaged app after one dialog.
 *
 * The dialog, the browser and the packaged flag are replaced in the main process, so nothing opens.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { evaluateWithRequire, expect, test } from '../helpers/electron-test.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const EXIT_LIMIT_MS = 15_000;
const SECRET = 'https://accounts.google.com/signin?token=SECRET_TOKEN';

interface Evidence {
  readonly event: 'dialog' | 'opened' | 'log' | 'before-quit';
  readonly detail: string;
}

interface Probe {
  answer?: (response: number) => void;
}

/** Record every relevant event in a file that outlives the app. */
async function installProbe(app: ElectronApplication, file: string): Promise<void> {
  await app.evaluate((_electron, target: string) => {
    Reflect.set(globalThis, '__unexpectedErrorsFile', target);
  }, file);
  await evaluateWithRequire(app, (api) => {
    const electron: typeof import('electron') = api.require('electron');
    const fs: typeof import('node:fs') = api.require('node:fs');
    const util: typeof import('node:util') = api.require('node:util');
    const log: typeof import('electron-log').default = api.require('electron-log');
    const target = Reflect.get(globalThis, '__unexpectedErrorsFile') as string;
    const probe: Probe = {};
    Reflect.set(globalThis, '__unexpectedErrors', probe);
    const record = (event: string, detail: string): void => {
      fs.appendFileSync(target, `${JSON.stringify({ event, detail })}\n`);
    };
    log.hooks.push((message, _transport, transportName) => {
      if (transportName === 'file' && message.level === 'error') {
        record('log', message.data.map((part: unknown) => util.inspect(part)).join(' '));
      }
      return message;
    });
    electron.dialog.showMessageBox = ((
      window: Electron.BrowserWindow,
      options: Electron.MessageBoxOptions
    ) => {
      record('dialog', JSON.stringify({ visible: window.isVisible(), buttons: options.buttons }));
      return new Promise((resolve) => {
        probe.answer = (response) => resolve({ response, checkboxChecked: false });
      });
    }) as typeof electron.dialog.showMessageBox;
    electron.shell.openExternal = (url) => {
      record('opened', url);
      return Promise.resolve();
    };
    electron.app.on('before-quit', () => {
      // The shutdown closes the windows, and `window-all-closed` then asks to quit once more.
      if (electron.BrowserWindow.getAllWindows().length > 0) record('before-quit', '');
    });
  });
}

async function readEvidence(file: string): Promise<Evidence[]> {
  const lines = (await readFile(file, 'utf8')).split('\n').filter((line) => line !== '');
  return lines.map((line) => JSON.parse(line) as Evidence);
}

function detailsOf(evidence: Evidence[], event: Evidence['event']): string[] {
  return evidence.filter((entry) => entry.event === event).map((entry) => entry.detail);
}

function raise(app: ElectronApplication, kind: 'exception' | 'rejection'): Promise<void> {
  return app.evaluate(
    (_electron, input: { kind: string; secret: string }) => {
      const error = new Error(`failed to load ${input.secret}`);
      if (input.kind === 'rejection') {
        void Promise.reject(error);
      } else {
        setImmediate(() => {
          throw error;
        });
      }
    },
    { kind, secret: SECRET }
  );
}

function exitCodeOf(app: ElectronApplication): Promise<number | null> {
  const child = app.process();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('the app did not end after an uncaught exception')),
      EXIT_LIMIT_MS
    );
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test.describe('unexpected errors', () => {
  // CI keeps the first-run notification prompt away, which would count as a dialog.
  test.use({ appPath: PROJECT_ROOT, extraElectronEnv: { CI: 'true' } });

  let directory: string;
  let file: string;

  test.beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'gogchat-unexpected-errors-'));
    file = path.join(directory, 'evidence.jsonl');
    await writeFile(file, '');
  });

  test.afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  test('a packaged app survives a rejection and closes after one dialog for an exception', async ({
    electronApp,
  }: {
    electronApp: ElectronApplication;
  }) => {
    await installProbe(electronApp, file);
    expect(
      await electronApp.evaluate(({ app }) => {
        // Electron's own switch, read on every access.
        process.env['ELECTRON_FORCE_IS_PACKAGED'] = 'true';
        return app.isPackaged;
      })
    ).toBe(true);

    await raise(electronApp, 'rejection');
    await expect.poll(async () => detailsOf(await readEvidence(file), 'log')).toHaveLength(1);
    const page = await electronApp.firstWindow();
    expect(await page.evaluate(() => 1 + 1)).toBe(2);

    await raise(electronApp, 'exception');
    await expect.poll(async () => detailsOf(await readEvidence(file), 'dialog')).toHaveLength(1);
    await raise(electronApp, 'exception');
    await raise(electronApp, 'rejection');
    await expect
      .poll(async () => detailsOf(await readEvidence(file), 'log').length)
      .toBeGreaterThanOrEqual(5);
    // The page still answers while the dialog is open.
    expect(await page.evaluate(() => 1 + 1)).toBe(2);
    expect(detailsOf(await readEvidence(file), 'before-quit')).toEqual([]);

    const exited = exitCodeOf(electronApp);
    await electronApp.evaluate(() => {
      const probe = Reflect.get(globalThis, '__unexpectedErrors') as Probe;
      setImmediate(() => probe.answer?.(0));
    });
    expect(await exited).toBe(0);

    const evidence = await readEvidence(file);
    expect(detailsOf(evidence, 'dialog').map((detail) => JSON.parse(detail) as unknown)).toEqual([
      { visible: true, buttons: ['Report Problem…', 'Quit'] },
    ]);
    const [issue, ...others] = detailsOf(evidence, 'opened').map((url) => new URL(url));
    expect(others).toEqual([]);
    expect(issue?.pathname).toMatch(/\/issues\/new$/);
    expect(issue?.searchParams.get('body')).toContain(SECRET);
    expect(detailsOf(evidence, 'before-quit')).toHaveLength(1);
    expect(detailsOf(evidence, 'log').join('\n')).not.toContain('SECRET_TOKEN');
  });

  test('an unpackaged app closes after an exception without a dialog', async ({
    electronApp,
  }: {
    electronApp: ElectronApplication;
  }) => {
    await installProbe(electronApp, file);
    const exited = exitCodeOf(electronApp);

    await raise(electronApp, 'exception');

    expect(await exited).toBe(0);
    const evidence = await readEvidence(file);
    expect(detailsOf(evidence, 'dialog')).toEqual([]);
    expect(detailsOf(evidence, 'before-quit')).toHaveLength(1);
    expect(detailsOf(evidence, 'log').join('\n')).not.toContain('SECRET_TOKEN');
  });
});
