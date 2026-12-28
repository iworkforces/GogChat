import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { _electron } from '@playwright/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { quitApp, relaunchProfile } from './profileRestart';

/** A child process that ends only when a test, or `kill()`, says so. */
class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed = false;
  kill = vi.fn((signal: string) => {
    this.killed = true;
    this.end(null, signal);
    return true;
  });

  end(code: number | null, signal: string | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }
}

describe('quitApp', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** `onQuit` is what the app does when the test asks it to quit. */
  function fakeApp(child: FakeChild, onQuit: () => void = () => undefined) {
    return {
      process: () => child as never,
      firstWindow: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      // A hung main process never answers, so the request itself must not be awaited.
      evaluate: vi.fn(() => {
        onQuit();
        return new Promise<never>(() => undefined);
      }),
    };
  }

  it('accepts an app that exits by itself with code 0', async () => {
    const child = new FakeChild();
    const app = fakeApp(child, () => child.end(0));

    await expect(quitApp(app)).resolves.toBeUndefined();
    expect(app.close).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('kills an app that hangs and rejects after the limit', async () => {
    const child = new FakeChild();
    const app = fakeApp(child);
    let settled = false;
    const quit = quitApp(app).finally(() => {
      settled = true;
    });
    const rejection = expect(quit).rejects.toThrow(/within 15 seconds.*had to be killed/);

    await vi.advanceTimersByTimeAsync(14_999);
    expect(app.close).not.toHaveBeenCalled();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(app.close).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it.each([
    ['a non-zero exit code', 7, null, /code 7/],
    ['a signal', null, 'SIGSEGV', /SIGSEGV/],
  ])('rejects %s during the quit', async (_name, code, signal, message) => {
    const child = new FakeChild();
    const app = fakeApp(child, () => child.end(code, signal));

    await expect(quitApp(app)).rejects.toThrow(message);
    expect(app.close).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('judges an app that is already gone by its exit, without waiting', async () => {
    const clean = new FakeChild();
    clean.end(0);
    await expect(quitApp(fakeApp(clean))).resolves.toBeUndefined();

    const crashed = new FakeChild();
    crashed.end(null, 'SIGABRT');
    await expect(quitApp(fakeApp(crashed))).rejects.toThrow(/SIGABRT/);
  });

  it('rejects when the process handle is gone and still cleans up', async () => {
    const app = {
      ...fakeApp(new FakeChild()),
      process: () => {
        throw new TypeError("Cannot read properties of undefined (reading '_object')");
      },
    };

    await expect(quitApp(app)).rejects.toThrow('Electron child process is unavailable');
    expect(app.close).toHaveBeenCalledTimes(1);
  });
});

describe('relaunchProfile', () => {
  let profileDir: string;

  beforeEach(() => {
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-restart-unit-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  it('starts every attempt with the profile, its HOME and no reopen prompt', async () => {
    const app = {
      firstWindow: vi
        .fn()
        .mockRejectedValueOnce(new Error('no window'))
        .mockResolvedValueOnce(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn(),
    };
    const launch = vi.spyOn(_electron, 'launch').mockResolvedValue(app as never);

    await relaunchProfile({ appPath: '/app', cwd: '/app', profileDir });

    const home = path.join(profileDir, 'home');
    expect(launch.mock.calls.map(([options]) => options?.env?.['HOME'])).toEqual([home, home]);
    expect(fs.statSync(home).isDirectory()).toBe(true);
    for (const [options] of launch.mock.calls) {
      expect(options?.args).toEqual([
        '/app',
        `--user-data-dir=${profileDir}`,
        '-ApplePersistenceIgnoreState',
        'YES',
      ]);
    }
  });
});
