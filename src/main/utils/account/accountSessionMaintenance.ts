/**
 * Account Session Maintenance — cleans the caches of accounts that have been put away
 *
 * An account is active while it is on screen. After that it is cleaned in steps: compiled code,
 * the HTTP cache, service workers. Each step runs once per idle period and never touches cookies,
 * localStorage or IndexedDB.
 *
 * @module accountSessionMaintenance
 */

import { session, type Session } from 'electron';
import log from 'electron-log';
import { configGet } from '../../config.js';
import { cancelTrackedInterval, createTrackedInterval } from '../lifecycle/resourceCleanup.js';
import { sanitizeLogError } from '../../../shared/logSanitizer.js';
import { asType } from '../../../shared/typeUtils.js';
import type { IAccountWindowManager } from '../../../shared/types/window.js';
import type { AccountIndex } from '../../../shared/types/branded.js';
import { toPartition } from '../../../shared/types/branded.js';

/** Tick interval for the maintenance scheduler (5 minutes). */
const MAINTENANCE_INTERVAL_MS = 5 * 60 * 1000;

type StepName = 'code cache' | 'HTTP cache' | 'service workers';

interface MaintenanceStep {
  readonly name: StepName;
  readonly idleAfterMs: number;
  /** Conservative mode keeps the HTTP cache and service workers. */
  readonly skippedWhenConservative: boolean;
  /** Removing the service worker of an open page would break that page. */
  readonly needsClosedPage: boolean;
  readonly clear: (target: Session) => Promise<void>;
}

const MAINTENANCE_STEPS: readonly MaintenanceStep[] = [
  {
    name: 'code cache',
    idleAfterMs: 30 * 60 * 1000,
    skippedWhenConservative: false,
    needsClosedPage: false,
    clear: (target) => target.clearCodeCaches({ urls: [] }),
  },
  {
    name: 'HTTP cache',
    idleAfterMs: 2 * 60 * 60 * 1000,
    skippedWhenConservative: true,
    needsClosedPage: false,
    clear: (target) => target.clearCache(),
  },
  {
    name: 'service workers',
    idleAfterMs: 6 * 60 * 60 * 1000,
    skippedWhenConservative: true,
    needsClosedPage: true,
    clear: (target) => target.clearStorageData({ storages: ['serviceworkers'] }),
  },
];

/** The time since an account was last active, with the steps that have cleaned it since then. */
interface IdlePeriod {
  readonly since: number;
  readonly cleared: Set<StepName>;
}

/**
 * Per-account idle period registry.
 *
 * Activity is signaled externally (focus, blur, show and hide of a window, an account leaving the
 * screen) and by each maintenance tick for the accounts on screen. Every signal starts a new idle
 * period, so a step that has run in an earlier period is due again.
 */
export class AccountActivityTracker {
  private readonly idlePeriods = new Map<AccountIndex, IdlePeriod>();

  /** Start a new idle period for an account, now. */
  recordActivity(accountIndex: AccountIndex): void {
    this.idlePeriods.set(accountIndex, { since: Date.now(), cleared: new Set() });
  }

  /** The current idle period, or undefined when no activity has been recorded. */
  getIdlePeriod(accountIndex: AccountIndex): IdlePeriod | undefined {
    return this.idlePeriods.get(accountIndex);
  }

  /**
   * Drop all recorded activity. Used by the singleton destroyer.
   */
  clear(): void {
    this.idlePeriods.clear();
  }
}

// ─── Maintenance scheduler ───────────────────────────────────────────────────

let maintenanceInterval: NodeJS.Timeout | null = null;
let maintenanceOwner: IAccountWindowManager | null = null;

/** Read on every tick so a Preferences change applies without restarting the scheduler. */
function isConservativeMode(): boolean {
  try {
    return configGet('app.sessionMaintenanceMode') === 'conservative';
  } catch (error: unknown) {
    log.warn(
      '[AccountSessionMaintenance] Maintenance mode unreadable, using default:',
      sanitizeLogError(error)
    );
    return false;
  }
}

async function runStep(
  step: MaintenanceStep,
  accountIndex: AccountIndex,
  period: IdlePeriod
): Promise<void> {
  try {
    await step.clear(session.fromPartition(toPartition(accountIndex)));
    // Marks the period this step was started for. Activity in the meantime has begun a new one.
    period.cleared.add(step.name);
    log.debug(`[AccountSessionMaintenance] Cleared ${step.name} for idle account ${accountIndex}`);
  } catch (error: unknown) {
    log.warn(
      `[AccountSessionMaintenance] Clearing ${step.name} failed for account ${accountIndex}:`,
      sanitizeLogError(error)
    );
  }
}

function runMaintenanceTick(tracker: AccountActivityTracker, manager: IAccountWindowManager): void {
  const conservative = isConservativeMode();
  const signingIn = new Set(manager.getBootstrapAccounts());

  for (const accountIndex of manager.listAccountIndices()) {
    // Account 0 has to keep receiving messages, and a first sign-in must not lose its page.
    if (accountIndex === 0 || signingIn.has(accountIndex)) continue;

    const period = tracker.getIdlePeriod(accountIndex);
    if (period === undefined || manager.isAccountVisible(accountIndex)) {
      tracker.recordActivity(accountIndex);
      continue;
    }

    const idleFor = Date.now() - period.since;
    for (const step of MAINTENANCE_STEPS) {
      if (idleFor < step.idleAfterMs || period.cleared.has(step.name)) continue;
      if (conservative && step.skippedWhenConservative) continue;
      if (step.needsClosedPage && hasLivePage(manager, accountIndex)) continue;
      void runStep(step, accountIndex, period);
    }
  }
}

function hasLivePage(manager: IAccountWindowManager, accountIndex: AccountIndex): boolean {
  const page = manager.getAccountWebContents(accountIndex);
  return page !== null && !page.isDestroyed();
}

/**
 * Start the periodic maintenance scheduler.
 *
 * Every 5 minutes, each account other than account 0 and the ones in their first sign-in is
 * checked against {@link MAINTENANCE_STEPS}.
 *
 * Calling this while a scheduler is already running is a no-op.
 */
export function startSessionMaintenance(
  tracker: AccountActivityTracker,
  manager: IAccountWindowManager
): void {
  if (maintenanceInterval) {
    return;
  }
  maintenanceOwner = manager;
  maintenanceInterval = createTrackedInterval(
    () => {
      runMaintenanceTick(tracker, manager);
    },
    MAINTENANCE_INTERVAL_MS,
    'accountSessionMaintenance'
  );

  log.info(
    '[AccountSessionMaintenance] Scheduler started (5-min tick; thresholds: 30-min code cache, 2-hr HTTP cache, 6-hr service workers)'
  );
}

/**
 * Stop the maintenance scheduler. Safe to call when not running.
 *
 * When `owner` is provided, no-op unless that instance started the scheduler.
 * Callers that must tear the process scheduler down (shutdown, tracker
 * destroy) omit `owner`.
 */
export function stopSessionMaintenance(owner?: IAccountWindowManager): void {
  if (owner !== undefined && maintenanceOwner !== null && owner !== maintenanceOwner) {
    return;
  }
  if (maintenanceInterval) {
    cancelTrackedInterval(maintenanceInterval);
    maintenanceInterval = null;
    log.info('[AccountSessionMaintenance] Scheduler stopped');
  }
  maintenanceOwner = null;
}

// ─── Singleton ───────────────────────────────────────────────────────────────

let tracker: AccountActivityTracker | null = null;

/**
 * Get or create the global activity tracker singleton.
 */
export function getAccountActivityTracker(): AccountActivityTracker {
  if (!tracker) {
    tracker = new AccountActivityTracker();
  }
  return tracker;
}

/**
 * Destroy the global activity tracker singleton and stop maintenance.
 */
export function destroyAccountActivityTracker(): void {
  stopSessionMaintenance();
  if (tracker) {
    tracker.clear();
    tracker = null;
  }
}

type MaintenanceTestGlobal = typeof globalThis & {
  __gogchatRunSessionMaintenanceTick?: () => void;
};

/** Playwright seam: run one tick now instead of waiting five minutes. Installed only when `TESTING=true`. */
export function installSessionMaintenanceTestHooks(): void {
  if (process.env['TESTING'] !== 'true') {
    return;
  }
  asType<MaintenanceTestGlobal>(globalThis).__gogchatRunSessionMaintenanceTick = (): void => {
    if (maintenanceOwner) {
      runMaintenanceTick(getAccountActivityTracker(), maintenanceOwner);
    }
  };
}

installSessionMaintenanceTestHooks();
