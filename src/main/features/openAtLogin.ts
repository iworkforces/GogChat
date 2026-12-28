import AutoLaunch from 'auto-launch';
import { app } from 'electron';
import log from 'electron-log';
import store, { isSessionOnlyStore } from '../config.js';
import environment from '../../environment.js';
import { sanitizeLogError } from '../../shared/logSanitizer.js';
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

async function syncLoginItem(loginItem: AutoLaunch): Promise<void> {
  if (!store.get('app.autoLaunchAtLogin')) {
    await loginItem.disable();
  } else if (!(await loginItem.isEnabled())) {
    await loginItem.enable();
  }
}

export default (): void => {
  if (environment.isDev) return;
  if (!supports.autoLaunch()) return;

  autoLaunchInstance = autoLaunch();

  // A temporary store holds defaults, not what the user chose for the login item.
  if (isSessionOnlyStore()) return;

  syncLoginItem(autoLaunchInstance).catch((error: unknown) => {
    log.error('[OpenAtLogin] Failed to apply app.autoLaunchAtLogin:', sanitizeLogError(error));
  });
};

// Register autoLaunch action in menu registry for appMenu consumption
// This replaces the direct feature→feature import boundary violation
registerMenuAction('autoLaunch', {
  label: 'Get AutoLaunch instance',
  handler: () => autoLaunchInstance,
});

export { autoLaunch };
