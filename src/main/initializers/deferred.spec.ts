/**
 * Deferred phase feature specs.
 *
 * Consolidates the previous deferredSystem / deferredWindow / deferredNetwork
 * registration modules into one declarative array. Loaded via setImmediate
 * after the main window is ready. Side effects (registerCleanupTask,
 * updateContext) are routed through the `callbacks` slot on FeatureContext.
 */

import { IPC_CHANNELS } from '../../shared/constants.js';
import type { FeatureSpec } from '../utils/lifecycle/featureConfigTypes.js';
import { SUPPORTED_PLATFORM_NAMES } from '../utils/platform/platformDetection.js';

export const DEFERRED_FEATURES = [
  // Registers About menu action (native aurora window); the app menu depends on it
  {
    name: 'aboutPanel',
    phase: 'deferred',
    description: 'Native About window menu action',
    init: async () => {
      await import('../features/aboutPanel.js');
    },
  },
  {
    name: 'badgeIcons',
    phase: 'deferred',
    description: 'Dock/app badge for unread count',
    ipcChannels: {
      listen: [IPC_CHANNELS.FAVICON_CHANGED, IPC_CHANNELS.UNREAD_COUNT],
    },
    init: async ({ mainWindow }) => {
      if (!mainWindow) return;
      const module = await import('../features/badgeIcon.js');
      module.default(mainWindow);
    },
  },
  {
    name: 'bootstrapPromotion',
    phase: 'deferred',
    description: 'Bootstrap window promotion after first login',
    init: async () => {
      const module = await import('../features/bootstrapPromotion.js');
      module.default();
    },
  },
  {
    name: 'windowState',
    phase: 'deferred',
    dependencies: ['singleInstance', 'deepLinkHandler', 'bootstrapPromotion'],
    description: 'Window state persistence',
    init: async ({ accountWindowManager }) => {
      const module = await import('../features/windowState.js');
      await module.default(accountWindowManager ? { accountWindowManager } : {});
    },
    cleanup: async () => {
      const module = await import('../features/windowState.js');
      module.cleanupWindowState();
    },
  },
  {
    name: 'openAtLogin',
    phase: 'deferred',
    platforms: [SUPPORTED_PLATFORM_NAMES.macOS],
    description: 'Auto-launch on system startup',
    init: async () => {
      const module = await import('../features/openAtLogin.js');
      module.default();
    },
  },
  {
    name: 'appUpdates',
    phase: 'deferred',
    description: 'Update notification system',
    init: async () => {
      const module = await import('../features/appUpdates.js');
      module.default();
    },
  },
  {
    name: 'firstLaunch',
    phase: 'deferred',
    description: 'First launch logging',
    init: async () => {
      const module = await import('../features/firstLaunch.js');
      module.default();
    },
  },
  {
    name: 'enforceMacOSAppLocation',
    phase: 'deferred',
    platforms: [SUPPORTED_PLATFORM_NAMES.macOS],
    description: 'macOS app location enforcement',
    init: async () => {
      const module = await import('../utils/platform/platformHelpers.js');
      module.enforceMacOSAppLocation();
    },
  },
  // Window: features that need a main window
  {
    name: 'appMenu',
    phase: 'deferred',
    dependencies: ['openAtLogin', 'externalLinks', 'appUpdates', 'aboutPanel'],
    description: 'Application menu',
    ipcChannels: {
      emit: [IPC_CHANNELS.SEARCH_SHORTCUT],
    },
    init: async ({ mainWindow }) => {
      if (!mainWindow) return;
      const module = await import('../features/appMenu.js');
      module.default(mainWindow);
    },
  },
  {
    name: 'passkeySupport',
    phase: 'deferred',
    description: 'Passkey/WebAuthn support',
    ipcChannels: {
      listen: [IPC_CHANNELS.PASSKEY_AUTH_FAILED],
    },
    init: async ({ mainWindow }) => {
      if (!mainWindow) return;
      const module = await import('../features/passkeySupport.js');
      module.default(mainWindow);
    },
  },
  {
    name: 'handleNotification',
    phase: 'deferred',
    description: 'Native notification handler',
    ipcChannels: {
      listen: [
        IPC_CHANNELS.NOTIFICATION_SHOW,
        IPC_CHANNELS.NOTIFICATION_CLICKED,
        IPC_CHANNELS.NOTIFICATION_CLOSE,
      ],
      emit: [IPC_CHANNELS.NOTIFICATION_EVENT],
    },
    init: async ({ mainWindow }) => {
      if (!mainWindow) return;
      const module = await import('../features/handleNotification.js');
      module.default(mainWindow);
    },
    cleanup: async () => {
      const module = await import('../features/handleNotification.js');
      module.cleanupNotificationHandler();
    },
  },
  {
    name: 'externalLinks',
    phase: 'deferred',
    dependencies: ['bootstrapPromotion'],
    description: 'External links handler',
    init: async ({ mainWindow }) => {
      if (!mainWindow) return;
      const module = await import('../features/externalLinks.js');
      module.default(mainWindow);
    },
  },
  {
    name: 'closeToTray',
    phase: 'deferred',
    description: 'Hide on close and keep the window for Dock activate',
    init: async ({ mainWindow }) => {
      if (!mainWindow) return;
      const module = await import('../features/closeToTray.js');
      module.default(mainWindow);
    },
  },
  {
    name: 'rendererRecovery',
    phase: 'deferred',
    description: 'Reload crashed account pages and offer a way out of frozen ones',
    init: async ({ accountWindowManager }) => {
      if (!accountWindowManager) return;
      const module = await import('../features/rendererRecovery.js');
      module.default(accountWindowManager);
    },
    cleanup: async () => {
      const module = await import('../features/rendererRecovery.js');
      module.cleanupRendererRecovery();
    },
  },
  {
    name: 'contextMenu',
    phase: 'deferred',
    description: 'Right-click context menu',
    init: async ({ callbacks }) => {
      const module = await import('../features/contextMenu.js');
      const cleanup = module.default();
      if (typeof cleanup === 'function') {
        callbacks?.registerCleanupTask('contextMenu', cleanup);
      }
    },
  },
  // Network: answers for the offline page. What opens that page is `onFailedAccountLoad`.
  {
    name: 'inOnline',
    phase: 'deferred',
    description: 'Connectivity checks of the offline page',
    ipcChannels: {
      listen: [IPC_CHANNELS.CHECK_IF_ONLINE],
      emit: [IPC_CHANNELS.ONLINE_STATUS],
    },
    init: async ({ callbacks }) => {
      const module = await import('../features/inOnline.js');
      module.default();
      callbacks?.registerCleanupTask('inOnline', module.cleanupConnectivityHandler);
    },
  },
  // Telemetry: after shell UI batch (appMenu) so CDP does not race first paint path
  {
    name: 'cdpTelemetry',
    phase: 'deferred',
    required: false,
    dependencies: ['appMenu'],
    description: 'Local-only Chrome DevTools Protocol RUM telemetry',
    init: async ({ accountWindowManager, callbacks }) => {
      const module = await import('../features/cdpTelemetry.js');
      const cleanup = await module.default(accountWindowManager);
      if (typeof cleanup === 'function') {
        callbacks?.registerCleanupTask('cdpTelemetry', cleanup);
      }
    },
  },
] as const satisfies readonly FeatureSpec[];
