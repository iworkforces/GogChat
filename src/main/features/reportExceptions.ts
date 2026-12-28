/**
 * Report exceptions — hands `errorHandler.ts` the dialog for an exception the app cannot survive.
 *
 * This module listens to no process event itself. The handler decides when the dialog opens, and
 * ends the app once the returned promise settles or its time limit runs out.
 */
import { app, BrowserWindow, dialog } from 'electron';
import { setExceptionDialog } from '../utils/lifecycle/errorHandler.js';
import { openNewGitHubIssue, debugInfo } from '../utils/platform/platformHelpers.js';
import { getPackageInfo } from '../utils/platform/packageInfo.js';

const REPORT_BUTTON = 0;
const QUIT_BUTTON = 1;

/** Room for the URL-encoded stack: an address over 2,048 characters is refused and nothing opens. */
const MAX_ENCODED_STACK_LENGTH = 1_200;

function fitStack(stack: string): string {
  let fitted = stack.slice(0, MAX_ENCODED_STACK_LENGTH);
  while (new URLSearchParams({ '': fitted }).toString().length > MAX_ENCODED_STACK_LENGTH) {
    fitted = fitted.slice(0, -50);
  }
  return fitted;
}

function reportException(error: unknown): void {
  const stack = (error instanceof Error && error.stack) || String(error);
  openNewGitHubIssue({
    repoUrl: getPackageInfo().repository,
    body: `\`\`\`\n${fitStack(stack)}\n\`\`\`\n\n---\n\n${debugInfo()}`,
  });
}

function findVisibleWindow(): BrowserWindow | undefined {
  const visible = BrowserWindow.getAllWindows().filter(
    (window) => !window.isDestroyed() && window.isVisible()
  );
  return visible.find((window) => window.isFocused()) ?? visible[0];
}

function showExceptionDialog(error: unknown): Promise<void> | null {
  // Development runs and tests end without waiting for an answer.
  const window = app.isPackaged ? findVisibleWindow() : undefined;
  if (!window) return null;

  return dialog
    .showMessageBox(window, {
      type: 'error',
      message: 'GogChat has to close',
      detail:
        'An unexpected error occurred. A report opens a GitHub issue in your browser, where you can check the text before you send it.',
      buttons: ['Report Problem…', 'Quit'],
      defaultId: QUIT_BUTTON,
      cancelId: QUIT_BUTTON,
      noLink: true,
    })
    .then(({ response }) => {
      if (response === REPORT_BUTTON) reportException(error);
    });
}

export default (): void => {
  setExceptionDialog(showExceptionDialog);
};
