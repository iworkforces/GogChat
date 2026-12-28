import { BrowserWindow } from 'electron';
import {
  getWindowDefaults,
  attachEventLogging,
  attachHealthMonitoring,
} from './utils/platform/windowUtils.js';
import { getIconCache } from './utils/platform/iconCache.js';
import { installPermissionHandlers } from './utils/security/permissionHandler.js';
import { installHeaderFix } from './utils/security/cspHeaderHandler.js';
import { installBenignWarningFilter } from './utils/ipc/benignLogFilter.js';
import { ensureNotificationPermission } from './utils/security/notificationAccess.js';
import {
  createAccountWebPreferences,
  parseAccountIndexFromPartition,
} from './utils/account/accountWebPreferences.js';

installBenignWarningFilter();

export default (url: string, partition?: string): BrowserWindow => {
  const defaults = getWindowDefaults();
  const webPrefs = createAccountWebPreferences(partition !== undefined ? { partition } : {});
  const window = new BrowserWindow({
    webPreferences: webPrefs,
    icon: getIconCache().getIcon('resources/icons/normal/256.png'),
    show: false,
    paintWhenInitiallyHidden: false, // Defer painting until window.show() to save CPU/GPU
    minHeight: 570,
    minWidth: 480,
    center: true,
    title: 'GogChat',
    backgroundColor: '#E8EAED',
    autoHideMenuBar: defaults.hideMenuBar,
  });

  // Chromium-level permission handlers (media TCC + non-media allowlist)
  installPermissionHandlers(window);

  window.webContents.session.setSpellCheckerEnabled(!defaults.disableSpellChecker);

  if (parseAccountIndexFromPartition(partition) === 0) {
    // The first-run question is a sheet on this window, so it waits until the window is on screen.
    window.once('show', () => {
      ensureNotificationPermission({ parentWindow: window });
    });
  }

  attachEventLogging(window);
  attachHealthMonitoring(window);

  installHeaderFix(window);
  void window.loadURL(url);
  return window;
};
