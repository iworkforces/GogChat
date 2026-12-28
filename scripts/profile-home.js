import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Create the HOME of one throwaway Electron profile, inside that profile, and
 * return its path. electron-log writes below HOME, so the log of a launch goes
 * away with its profile instead of filling the log of the installed app.
 *
 * macOS also finds the login keychain below HOME. Without the link it opens a
 * blocking prompt and safeStorage never answers. Recursive `fs.rm` deletes the
 * link and leaves its target alone.
 *
 * @param {string} profileDir the `--user-data-dir` of the launch
 * @returns {string}
 */
export function createProfileHome(profileDir) {
  const home = path.join(profileDir, 'home');
  const library = path.join(home, 'Library');
  fs.mkdirSync(library, { recursive: true });
  const keychains = path.join(os.homedir(), 'Library', 'Keychains');
  const link = path.join(library, 'Keychains');
  if (process.platform === 'darwin' && fs.existsSync(keychains) && !fs.existsSync(link)) {
    fs.symlinkSync(keychains, link);
  }
  return home;
}
