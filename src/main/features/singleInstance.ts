import { app } from 'electron';
import log from 'electron-log';
import { getMenuAction } from './menuActionRegistry.js';
import { restoreParkedAccounts } from '../dockActivate.js';
import { extractDeepLinkFromArgv } from '../utils/account/deepLinkUtils.js';
import type { IAccountWindowManager } from '../../shared/types/window.js';
import { getMostRecentWindow } from '../utils/account/accountWindowManager.js';
import { revealHeldWindows } from '../utils/account/startupReveal.js';

const enforceSingleInstance = (): boolean => {
  const gotTheLock = app.requestSingleInstanceLock();

  if (!gotTheLock) {
    console.info('Force exit from second instance');
    app.exit();
  }

  return gotTheLock;
};

const restoreFirstInstance = (_context: { accountWindowManager?: IAccountWindowManager }): void => {
  app.on('second-instance', (_event, argv: string[]) => {
    // Someone tried to run a second instance, we should focus our window.
    // Use getMostRecentWindow() to get the current window dynamically
    const window = getMostRecentWindow();
    restoreParkedAccounts();
    if (window) {
      revealHeldWindows(window);
      if (window.isMinimized()) {
        window.restore();
      }
      window.show();
      window.focus();
    }

    // Check if second instance was launched with a deep link
    const deepLinkUrl = extractDeepLinkFromArgv(argv);
    if (deepLinkUrl) {
      log.info('[SingleInstance] Received deep link from second instance');
      const action = getMenuAction('processDeepLink');
      if (action) {
        action.handler(deepLinkUrl);
      } else {
        log.warn('[SingleInstance] processDeepLink action not registered — deep link dropped');
      }
    }
  });
};

export { restoreFirstInstance, enforceSingleInstance };
