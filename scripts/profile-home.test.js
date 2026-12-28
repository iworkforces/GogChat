import fs from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createProfileHome } from './profile-home.js';

describe('createProfileHome', () => {
  const platform = process.platform;
  let root;
  let profile;
  let keychains;

  function setPlatform(value) {
    Object.defineProperty(process, 'platform', { value, configurable: true });
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gogchat-profile-home-'));
    profile = path.join(root, 'profile');
    const userHome = path.join(root, 'user');
    keychains = path.join(userHome, 'Library', 'Keychains');
    fs.mkdirSync(userHome);
    vi.spyOn(os, 'homedir').mockReturnValue(userHome);
    setPlatform('darwin');
  });

  afterEach(() => {
    setPlatform(platform);
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['fs.rmSync', (target) => fs.rmSync(target, { recursive: true, force: true })],
    ['fs.promises.rm', (target) => rm(target, { recursive: true, force: true })],
  ])('links the login keychain and %s deletes the link only', async (_name, remove) => {
    fs.mkdirSync(keychains, { recursive: true });
    fs.writeFileSync(path.join(keychains, 'login.keychain-db'), 'secret');

    const home = createProfileHome(profile);
    expect(home).toBe(path.join(profile, 'home'));
    expect(fs.readlinkSync(path.join(home, 'Library', 'Keychains'))).toBe(keychains);
    // A restart on the same profile asks again and must find the same home.
    expect(createProfileHome(profile)).toBe(home);

    await remove(profile);
    expect(fs.existsSync(profile)).toBe(false);
    expect(fs.readFileSync(path.join(keychains, 'login.keychain-db'), 'utf8')).toBe('secret');
  });

  it('creates no link without a keychain folder or outside macOS', () => {
    const link = path.join(createProfileHome(profile), 'Library', 'Keychains');
    expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();

    fs.mkdirSync(keychains, { recursive: true });
    setPlatform('linux');
    createProfileHome(profile);
    expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
  });
});
