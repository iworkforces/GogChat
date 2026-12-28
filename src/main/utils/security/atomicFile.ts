import * as fs from 'node:fs';

/** Replace `file` so that a crash leaves the old or the new content, never a part of it. */
export function writeFileAtomic(file: string, data: string | Buffer): void {
  const partial = `${file}.tmp`;
  try {
    fs.writeFileSync(partial, data, { flush: true });
    fs.renameSync(partial, file);
  } catch (error: unknown) {
    fs.rmSync(partial, { force: true });
    throw error;
  }
}
