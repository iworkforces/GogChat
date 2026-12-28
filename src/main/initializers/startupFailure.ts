/**
 * Startup Failure
 *
 * Says on screen and in the log which startup step failed, then quits.
 *
 * Imported statically: a startup that fails because a chunk cannot be read could not load
 * this module from another chunk either.
 */

import { app, dialog } from 'electron';
import log from 'electron-log';
import { isStartupAdmissionOpen } from '../utils/lifecycle/startupAdmission.js';

/**
 * Error class and code, and nothing else of the error. Both have to look like a name, because
 * an error can carry an address or a path in any field.
 */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const name = /^[A-Za-z]{1,64}$/.test(error.name) ? error.name : 'unknown error';
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? `${name}, ${code}` : name;
}

/**
 * End a startup that cannot go on.
 *
 * @param step - What failed, in words that complete "GogChat could not …"
 */
export async function endFailedStartup(step: string, error: unknown): Promise<void> {
  const message = `GogChat could not start because it could not ${step} (${describeError(error)}).`;
  log.error(`[Main] ${message}`);

  // Automated runs have nobody to close a message.
  if (isStartupAdmissionOpen() && !process.env['CI'] && !process.env['TESTING']) {
    try {
      await dialog.showMessageBox({
        type: 'error',
        message,
        detail: `The log is in ${app.getPath('logs')}.`,
        buttons: ['Quit'],
      });
    } catch {
      log.error('[Main] Failed to show the startup message');
    }
  }

  // Closed admission means that the user has already quit, before or during the message.
  if (isStartupAdmissionOpen()) app.quit();
}
