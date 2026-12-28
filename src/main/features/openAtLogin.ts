import AutoLaunch from 'auto-launch';
import type { BrowserWindow } from 'electron';
import { app } from 'electron';
import store, { isSessionOnlyStore } from '../config.js';
import environment from '../../environment.js';
import { registerMenuAction } from './menuActionRegistry.js';
import { supports } from '../utils/platform/platformDetection.js';
let autoLaunchInstance: AutoLaunch;

const autoLaunch = (): AutoLaunch => {
  if (autoLaunchInstance) {
    return autoLaunchInstance;
  }

  autoLaunchInstance = new AutoLaunch({
    name: app.getName(),
    isHidden: true,
    mac: {
      useLaunchAgent: true,
    },
  });

  return autoLaunchInstance;
};

export default ({ mainWindow }: { mainWindow?: BrowserWindow | null }): void => {
  if (environment.isDev) return;
  if (!supports.autoLaunch()) return;

  autoLaunchInstance = autoLaunch();

  // A temporary store holds defaults, not what the user chose for the login item.
  if (isSessionOnlyStore()) return;

  if (!store.get('app.autoLaunchAtLogin')) {
    void autoLaunchInstance.disable();
    return;
  }

  if (app.commandLine.hasSwitch('hidden') && mainWindow) {
    mainWindow.hide();
  }

  void autoLaunchInstance.isEnabled().then((isEnabled) => {
    if (!isEnabled) {
      void autoLaunchInstance.enable();
    }
  });
};

// Register autoLaunch action in menu registry for appMenu consumption
// This replaces the direct feature→feature import boundary violation
registerMenuAction('autoLaunch', {
  label: 'Get AutoLaunch instance',
  handler: () => autoLaunchInstance,
});

export { autoLaunch };
