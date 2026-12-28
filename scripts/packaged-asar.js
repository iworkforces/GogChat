/**
 * Reads the app.asar of a packaged app together with app.asar.unpacked.
 * Shared by verify-packaged-dependency-closure.js and verify-packaged-preload.js.
 */

import fs from 'node:fs';
import path from 'node:path';

import { extractFile, getRawHeader } from '@electron/asar';

function listFiles(archive) {
  const { header, headerSize } = getRawHeader(archive);
  const archiveSize = fs.statSync(archive).size;
  const files = [];
  const walk = (entries, parent) => {
    for (const [name, entry] of Object.entries(entries)) {
      const file = path.posix.join(parent, name);
      if (entry.files) {
        walk(entry.files, file);
      } else if (entry.unpacked) {
        // The archive still lists an unpacked file after the package lost it.
        if (fs.existsSync(path.join(`${archive}.unpacked`, file))) files.push(file);
      } else {
        // @electron/asar returns zeros for content beyond the end of the archive.
        if (8 + headerSize + Number(entry.offset) + entry.size > archiveSize) {
          throw new Error(`${file} is cut off`);
        }
        files.push(file);
      }
    }
  };
  walk(header.files, '');
  return files;
}

/**
 * Returns the files that the package really holds, as POSIX paths, and a reader for them.
 * Throws an error that names the archive when it is missing or unreadable.
 */
export function openPackagedAsar(archive) {
  try {
    return {
      files: listFiles(archive),
      read: (file) => extractFile(archive, path.normalize(file)).toString('utf8'),
    };
  } catch (error) {
    throw new Error(`cannot read ${archive}: ${error.message}`, { cause: error });
  }
}
