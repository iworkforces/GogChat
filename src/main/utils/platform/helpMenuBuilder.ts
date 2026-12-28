import type { BrowserWindow, MenuItemConstructorOptions } from 'electron';
import { app, shell, dialog } from 'electron';
import path from 'path';
import log from 'electron-log';
import store, { isSessionOnlyStore } from '../../config.js';
import environment from '../../../environment.js';
import { sanitizeLogError } from '../../../shared/logSanitizer.js';
import { openNewGitHubIssue, debugInfo } from './platformHelpers.js';
import { getPackageInfo } from './packageInfo.js';
import { getMenuAction } from '../../features/menuActionRegistry.js';
import { detachAccountWindowListeners } from '../account/accountWindowPersistenceBridge.js';
import { getAccountWindowManager } from '../account/accountWindowManager.js';
import { persistAccountWindowsBeforeExit } from '../account/exitAfterAccountWindows.js';
import { listRetainedAccountIndices } from '../account/retainedAccounts.js';

/**
 * Relaunch the application without the --hidden flag (filters out auto-launch hidden start).
 */
function startAgain(): void {
  app.relaunch({
    // auto-launch adds the --hidden flag to the command during OS start
    // This will launch the app without hidden flag
    args: process.argv.filter((flag) => flag !== '--hidden'),
  });
  app.exit();
}

export const relaunchApp = async (): Promise<void> => {
  await persistAccountWindowsBeforeExit();
  startAgain();
};

/**
 * Clear every account that is remembered or known to the window manager, then the settings. The
 * remembered accounts are one of the settings, so the settings go last and only when no account
 * failed. Returns what to tell the user when the reset did not work.
 */
async function clearAppData(): Promise<string | null> {
  if (isSessionOnlyStore()) {
    log.error('[HelpMenu] Reset refused: the saved settings are not open');
    return 'GogChat could not open its saved settings. Nothing was changed. Restart GogChat and try again.';
  }
  try {
    const { clearAccountSession } = await import('../account/forgetAccountData.js');
    const indices = new Set([
      ...listRetainedAccountIndices(),
      ...getAccountWindowManager().listAccountIndices(),
    ]);
    const results = await Promise.allSettled([...indices].map(clearAccountSession));
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    store.clear();
    return null;
  } catch (error: unknown) {
    log.error('[HelpMenu] Reset failed:', sanitizeLogError(error));
    return 'Some accounts may already be signed out. Your settings were not changed. You can try again.';
  }
}

/**
 * Clear all app data (every account, then the settings) and relaunch the app, or say on the window
 * that it did not work and stay open.
 */
export const resetAppAndRestart = async (window: BrowserWindow): Promise<void> => {
  log.log('clearing app data');
  const problem = await clearAppData();
  if (problem !== null) {
    await dialog.showMessageBox(window, {
      type: 'error',
      message: 'Could not reset GogChat',
      detail: problem,
    });
    return;
  }
  log.log('cleared app data');
  // A window that moves until the exit must not put its position into the new settings.
  detachAccountWindowListeners();
  startAgain();
};

/**
 * Build the Help submenu definition.
 */
export const buildHelpSubMenu = (window: BrowserWindow): MenuItemConstructorOptions => {
  const pkg = getPackageInfo();

  return {
    label: 'Help',
    submenu: [
      {
        label: 'Check For Updates',
        enabled: true,
        click: () => {
          const checkUpdates = getMenuAction('checkForUpdates');
          if (checkUpdates) {
            checkUpdates.handler();
          }
        },
      },
      {
        label: 'Troubleshooting',
        submenu: [
          {
            label: 'Report issue...',
            click: () => {
              openNewGitHubIssue({
                repoUrl: pkg.repository,
                body: `### Platform\n\n${debugInfo()}`,
              });
            },
          },
          {
            label: 'Toggle External Links Guard',
            click: () => {
              const toggleGuard = getMenuAction('toggleExternalLinksGuard');
              if (toggleGuard) {
                toggleGuard.handler(window);
              }
            },
          },
          {
            label: 'Demo Badge Count',
            click: () => {
              app.setBadgeCount(Math.floor(Math.random() * 99));
            },
          },
          {
            type: 'separator',
          },
          {
            label: 'Show Logs in File Manager',
            click: () => {
              if (process.platform === 'darwin') {
                shell.showItemInFolder(app.getPath('logs'));
              } else {
                shell.showItemInFolder(path.join(app.getPath('userData'), 'logs'));
              }
            },
          },
          {
            label: 'Reset and Relaunch App',
            click: () => {
              void dialog
                .showMessageBox(window, {
                  type: 'warning',
                  title: 'Confirm',
                  message: 'Reset app data?',
                  detail: `You will be logged out from application.\nAll settings will reset to default.\nPress 'Yes' to proceed.`,
                  buttons: ['Yes', 'No'],
                  cancelId: 1,
                  defaultId: 1,
                })
                .then(({ response }) => (response === 0 ? resetAppAndRestart(window) : undefined))
                .catch((error: unknown) => {
                  log.error('[HelpMenu] Reset and Relaunch App failed:', sanitizeLogError(error));
                });
            },
          },
        ],
      },
      {
        label: 'About',
        click: () => {
          const showAbout = getMenuAction('aboutPanel');
          if (showAbout) {
            showAbout.handler(window);
          }
        },
      },
      {
        type: 'separator',
      },
      {
        label: `Version ${app.getVersion()}${environment.isDev ? '-(dev)' : ''}`,
        enabled: false,
      },
    ],
  };
};
