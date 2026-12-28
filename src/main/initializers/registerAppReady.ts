/**
 * App Ready Initializer
 *
 * Encapsulates the app.whenReady() body that was previously inline in index.ts.
 * Handles error handler init, global cleanup registration, phased feature initialization,
 * store init, account window manager setup, icon cache warming, and deferred feature loading.
 *
 * The initialization order is security-critical — do not reorder phases.
 */

import { app, session, type BrowserWindow, type WebContents } from 'electron';
import log from 'electron-log';
import { sanitizeLogError } from '../../shared/logSanitizer.js';
import { perfMonitor } from '../utils/lifecycle/performanceMonitor.js';
import { initializeErrorHandler } from '../utils/lifecycle/errorHandler.js';

import {
  prepareAccountBackend,
  getAccountWindowManager,
  createAccountWindow,
  getWindowForAccount,
} from '../utils/account/accountWindowManager.js';
import { registerGlobalCleanups } from './registerGlobalCleanups.js';
import { endFailedStartup } from './startupFailure.js';
import { initializeStore } from '../config.js';
import { prepareAccountWindows } from '../utils/account/accountWindowPersistenceBridge.js';
import {
  areWindowsHeld,
  finishHiddenStartup,
  holdWindows,
  showWindowsBehind,
} from '../utils/account/startupReveal.js';
import { onFailedAccountLoad } from '../utils/account/failedLoads.js';
import { getWindowDefaults } from '../utils/platform/windowUtils.js';
import { createTrackedInterval } from '../utils/lifecycle/resourceCleanup.js';
import environment from '../../environment.js';
import { runPhase } from '../utils/lifecycle/featureRunner.js';
import {
  isStartupAdmissionOpen,
  setFirstWindowPending,
} from '../utils/lifecycle/startupAdmission.js';
import type { FeatureContext, FeatureCallbacks } from '../utils/lifecycle/featureConfigTypes.js';
import { setSharedFeatureContext } from '../utils/lifecycle/featureContextStore.js';
import type { WindowFactory } from '../../shared/types/window.js';
import { asAccountIndex } from '../../shared/types/branded.js';
import {
  armPerformanceFinalizer,
  noteDocumentLoad,
  notifyDocumentLoadComplete,
} from '../utils/lifecycle/performanceFinalizer.js';

/**
 * Options for registerAppReady
 */
interface AppReadyOptions {
  /** Window factory for account window manager */
  windowFactory: WindowFactory;
  /** Callback to set the mainWindow reference in index.ts module scope */
  setMainWindow: (win: BrowserWindow | null) => void;
  /** Callback to get the mainWindow reference from index.ts module scope */
  getMainWindow: () => BrowserWindow | null;
  /** Cleanup-task registrar (delegates to resourceCleanup) */
  registerCleanupTask: (name: string, cleanup: () => void | Promise<void>) => void;
}

/**
 * Register the app.whenReady() handler with all initialization logic.
 *
 * This is the core app lifecycle handler extracted from index.ts.
 * Phases execute in order: security → critical → store → account windows → reveal → ui → deferred.
 */
export function registerAppReady(options: AppReadyOptions): void {
  const { windowFactory, setMainWindow, getMainWindow, registerCleanupTask } = options;

  // The runtime feature context is shared between phases (each phase mutates
  // it via callbacks.updateContext).
  const context: FeatureContext = {};
  const callbacks: FeatureCallbacks = {
    registerCleanupTask,
    updateContext: (patch) => Object.assign(context, patch),
  };
  context.callbacks = callbacks;
  setSharedFeatureContext(context);

  // The step in progress, in words that complete "GogChat could not …".
  let step = 'load its security features';
  // Parallel steps name themselves. Promise.all reports the first one that fails.
  let failedParallelStep: string | undefined;
  const inParallel = async (name: string, work: Promise<void>): Promise<void> => {
    try {
      await work;
    } catch (error: unknown) {
      failedParallelStep ??= name;
      throw error;
    }
  };

  app
    .whenReady()
    .then(async () => {
      if (!isStartupAdmissionOpen()) return;
      perfMonitor.mark('app-ready');

      // ===== INITIALIZE ERROR HANDLER =====
      try {
        initializeErrorHandler({
          gracefulShutdown: true,
        });
      } catch {
        log.error('[Main] Failed to initialize error handler');
      }

      // Register global cleanups + security phase in parallel:
      if (!isStartupAdmissionOpen()) return;
      // - registerGlobalCleanups: pure registration (no app.on, no network, no SafeStorage)
      // - security phase (cert pinning + permissions): independent of the cleanup registry
      await Promise.all([
        inParallel('prepare its shutdown', registerGlobalCleanups()),
        inParallel('load its security features', runPhase('security', context)),
      ]);
      if (!isStartupAdmissionOpen()) return;

      // ===== CRITICAL PHASE + STORE INIT (parallel) =====
      // initializeStore requires app.ready + SafeStorage but NOT cert pinning or userAgent.
      // The critical phase (userAgent override) is sync and independent of store init.
      const openStore = async (): Promise<void> => {
        if (!isStartupAdmissionOpen()) return;
        perfMonitor.mark('store-init-start');
        try {
          await initializeStore();
        } finally {
          if (isStartupAdmissionOpen()) {
            perfMonitor.mark('store-init-end');
          }
        }
      };
      await Promise.all([
        inParallel('load its basic features', runPhase('critical', context)),
        inParallel('open its settings', openStore()),
      ]);
      if (!isStartupAdmissionOpen()) return;

      // Copy legacy `window` into account 0 before any account window exists.
      // Repeat calls are idempotent and do not run from a getter.
      try {
        await prepareAccountWindows();
      } catch (error: unknown) {
        // Not fatal: account 0 opens at its default size and the next launch copies again.
        log.error('[Main] Failed to copy the saved window position:', sanitizeLogError(error));
      }
      if (!isStartupAdmissionOpen()) return;

      // Loads the WebContentsView module only when app.useWebContentsView is on.
      step = 'load its account windows';
      await prepareAccountBackend();
      if (!isStartupAdmissionOpen()) return;

      // ===== ACCOUNT WINDOW MANAGER INITIALIZATION =====
      const accountWindowManager = getAccountWindowManager(windowFactory);
      if (!isStartupAdmissionOpen()) return;
      perfMonitor.mark('account-manager-init');
      if (getWindowDefaults().startHidden || app.commandLine.hasSwitch('hidden')) {
        holdWindows(accountWindowManager);
      }

      // Before the first page exists, so that a connection refused at once is not missed.
      const stopOfflinePages = onFailedAccountLoad((load) => {
        import('../features/inOnline.js')
          .then(({ showOfflinePage }) => showOfflinePage(accountWindowManager, load))
          .catch((error: unknown) => {
            log.error('[Main] Failed to show the offline page:', sanitizeLogError(error));
          });
      });
      registerCleanupTask('failedLoads', stopOfflinePages);

      step = 'open the first account window';
      // Preconnect on the network thread before BrowserWindow construction so
      // DNS + TCP + TLS handshake starts in parallel with renderer startup (~50-200 ms on cold).
      // Expanded set covers: chat app shell (mail.google.com), auth flow (accounts.google.com),
      // and static asset/font CDNs (ssl.gstatic.com for icons/scripts, fonts.gstatic.com for font binaries).
      // All preconnects are session-scoped and must use the same partition as the account-0 window.
      //
      // Kill switch: GOGCHAT_DISABLE_PRECONNECT=1 disables all preconnects so the CI perf harness
      // (and local benchmarking) can A/B-measure the cold-start contribution of preconnect warmup.
      // Defaults to enabled — leave the env var unset to preserve current behavior.
      const preconnectDisabled = process.env['GOGCHAT_DISABLE_PRECONNECT'] === '1';
      const account0Session = session.fromPartition('persist:account-0');
      if (!preconnectDisabled) {
        account0Session.preconnect({ url: 'https://mail.google.com', numSockets: 2 });
        account0Session.preconnect({ url: 'https://accounts.google.com', numSockets: 2 });
        account0Session.preconnect({ url: 'https://ssl.gstatic.com', numSockets: 1 });
        account0Session.preconnect({ url: 'https://fonts.gstatic.com', numSockets: 1 });
        // Preconnect Google Chat domains for parallel TLS handshake on cold start
        account0Session.preconnect({ url: 'https://chat.google.com', numSockets: 2 });
        account0Session.preconnect({ url: 'https://hangouts.google.com', numSockets: 1 });
        perfMonitor.mark('chat-preconnect');
      } else {
        perfMonitor.mark('chat-preconnect-skipped');
      }

      // Create account-0 window (primary window)
      if (!isStartupAdmissionOpen()) return;
      setFirstWindowPending(true);
      createAccountWindow(environment.appUrl, asAccountIndex(0));
      setFirstWindowPending(false);
      if (!isStartupAdmissionOpen()) return;
      accountWindowManager.markAsBootstrap(asAccountIndex(0));
      perfMonitor.mark('window-created');

      // Get the created window and use it as mainWindow for features
      // This preserves single-window behavior for account-0 while preparing for multi-account
      const mainWindow = getWindowForAccount(asAccountIndex(0));
      setMainWindow(mainWindow);

      // Update feature context with mainWindow and account manager
      context.mainWindow = mainWindow;
      context.accountWindowManager = accountWindowManager;
      perfMonitor.mark('account-0-ready');

      // Arm one-shot metrics finalization: export runs only after deferred
      // phase + document-load marker + immediate renderer sample. Document
      // load / account-0-ready are NOT first paint or first interaction.
      armPerformanceFinalizer({
        getAccountManager: () => accountWindowManager,
      });

      // Account-0 content-loaded marker — must listen on the **account**
      // WebContents (not host-only under WebContentsView). account-0-ready only
      // reflects window construction.
      const account0Wc = accountWindowManager.getAccountWebContents(asAccountIndex(0));
      if (account0Wc && !account0Wc.isDestroyed()) {
        markFirstGoodDocument(account0Wc);
      } else {
        log.warn('[Main] No account-0 WebContents');
      }

      step = 'restore the other accounts';
      const { listRetainedAccountIndices } = await import('../utils/account/retainedAccounts.js');
      for (const index of listRetainedAccountIndices()) {
        if (!isStartupAdmissionOpen()) return;
        if (index === 0) continue;
        try {
          accountWindowManager.createAccountWindow(environment.appUrl, index);
        } catch (error: unknown) {
          log.error('[Main] Failed to restore retained account:', index, sanitizeLogError(error));
        }
      }

      // ===== REVEAL =====
      // Before the UI phase, so that a link that launched the app can take focus afterwards.
      // No page event decides this: the live Chat page never paints while it is hidden.
      if (!isStartupAdmissionOpen()) return;
      step = 'show its windows';
      if (areWindowsHeld()) {
        accountWindowManager.selectAccount(asAccountIndex(0));
      } else {
        showWindowsBehind(accountWindowManager, mainWindow);
        accountWindowManager.focusAccount(asAccountIndex(0));
      }

      // ===== UI PHASE =====
      step = 'load its interface features';
      await runPhase('ui', context);
      if (!isStartupAdmissionOpen()) return;
      finishHiddenStartup();

      perfMonitor.mark('features-loaded');

      // ===== DEFERRED PHASE =====
      // Defer non-critical features using setImmediate.
      // warmInitialIcons is moved here (off the critical path) — the window icon (256.png)
      // is already loaded on-demand in windowWrapper via getIconCache().getIcon().
      // All other warmed icons are consumed by deferred-only features (badges, inOnline).
      // Dynamic import keeps cacheWarmer + configProfiler out of lib/main/index.js
      // (mainBundleSize budget).
      setImmediate(() => {
        if (!isStartupAdmissionOpen()) return;
        void (async () => {
          const { warmInitialIcons, warmSoonDeferredIcons, runDeferredPhase } =
            await import('../utils/account/cacheWarmer.js');
          if (!isStartupAdmissionOpen()) return;
          warmInitialIcons();
          warmSoonDeferredIcons();

          // visibility: sample per-renderer memory every 60s so later
          // optimization phases (B/C) can be measured. Tracked via resourceCleanup
          // so it is torn down on app shutdown.
          if (!app.isPackaged) {
            createTrackedInterval(
              () => {
                if (!isStartupAdmissionOpen()) return;
                perfMonitor.sampleAllRenderers(accountWindowManager);
              },
              60 * 1000,
              'renderer-memory-sampling'
            );
          }

          await runDeferredPhase({
            context,
            getMainWindow,
            isDev: environment.isDev,
          });
        })().catch((error: unknown) => {
          log.error('[Main] Failed to initialize deferred features:', sanitizeLogError(error));
        });
      });
    })
    .catch((error: unknown) => endFailedStartup(failedParallelStep ?? step, error));
}

const ERR_ABORTED = -3;

/**
 * Mark `account-0-content-loaded` for the first document that has finished and came over HTTP with
 * a status from 200 to 399. `did-finish-load` alone proves nothing: it fires for error pages too.
 *
 * A failed load does not end the measurement, because the way to the sign-in page can cancel one
 * load and finish another. Without a good document the finalizer's time limit invalidates the run,
 * and its reason names the last outcome noted here.
 */
function markFirstGoodDocument(webContents: WebContents): void {
  let isGoodDocument = false;
  let hasOutcome = false;
  const note = (outcome: string): void => {
    hasOutcome = true;
    noteDocumentLoad(outcome);
  };

  const onNavigate = (_event: unknown, url: string, status: number): void => {
    if (!isStartupAdmissionOpen()) return;
    // Local pages report a status of 200 as well.
    const isRemote = /^https?:/i.test(url);
    isGoodDocument = isRemote && status >= 200 && status < 400;
    if (isRemote) note(`status ${status}`);
  };
  const onFailLoad = (
    _event: unknown,
    errorCode: number,
    _errorDescription: string,
    _validatedURL: string,
    isMainFrame: boolean
  ): void => {
    if (!isStartupAdmissionOpen() || !isMainFrame) return;
    if (errorCode === ERR_ABORTED) {
      // The page keeps its document, so an outcome that is already known says more.
      if (!hasOutcome) note(`network error ${errorCode}`);
      return;
    }
    isGoodDocument = false;
    note(`network error ${errorCode}`);
    log.warn(`[Main] Account-0 did-fail-load (non-terminal for metrics): code=${errorCode}`);
  };
  const onFinishLoad = (): void => {
    if (!isStartupAdmissionOpen() || !isGoodDocument) return;
    webContents.removeListener('did-navigate', onNavigate);
    webContents.removeListener('did-fail-load', onFailLoad);
    webContents.removeListener('did-finish-load', onFinishLoad);
    perfMonitor.mark('account-0-content-loaded');
    notifyDocumentLoadComplete();
  };

  webContents.on('did-navigate', onNavigate);
  webContents.on('did-fail-load', onFailLoad);
  webContents.on('did-finish-load', onFinishLoad);
}
