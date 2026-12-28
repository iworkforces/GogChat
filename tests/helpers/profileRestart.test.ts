import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { _electron } from '@playwright/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { relaunchProfile } from './profileRestart';

describe('relaunchProfile', () => {
  let profileDir: string;

  beforeEach(() => {
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-restart-unit-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  it('starts every attempt with the HOME that belongs to the profile', async () => {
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
  });
});
