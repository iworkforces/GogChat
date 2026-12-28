/**
 * Unit tests for accountSessionMaintenance — idle periods + 5-min scheduler.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { sessions, mockFromPartition, maintenanceConfig } = vi.hoisted(() => {
  const createSession = () => ({
    clearCodeCaches: vi.fn(async (_options: { urls: string[] }) => {}),
    clearCache: vi.fn(async () => {}),
    clearStorageData: vi.fn(async (_options: { storages: string[] }) => {}),
  });
  const sessions = new Map<string, ReturnType<typeof createSession>>();
  return {
    sessions,
    mockFromPartition: vi.fn((partition: string) => {
      const known = sessions.get(partition) ?? createSession();
      sessions.set(partition, known);
      return known;
    }),
    maintenanceConfig: { mode: undefined as unknown, throwOnRead: false },
  };
});

vi.mock('electron', () => ({
  session: {
    fromPartition: mockFromPartition,
  },
}));

vi.mock('../../config.js', () => ({
  configGet: vi.fn((key: string) => {
    if (maintenanceConfig.throwOnRead) {
      throw new Error('Cannot read /Users/someone/config.json');
    }
    return key === 'app.sessionMaintenanceMode' ? maintenanceConfig.mode : undefined;
  }),
}));

vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

import log from 'electron-log';
import {
  AccountActivityTracker,
  installSessionMaintenanceTestHooks,
  startSessionMaintenance,
  stopSessionMaintenance,
  getAccountActivityTracker,
  destroyAccountActivityTracker,
} from './accountSessionMaintenance';
import type { IAccountWindowManager } from '../../../shared/types/window.js';

/** What a failure leaves in the log: neither its text nor its stack. */
const REDACTED_ERROR = expect.objectContaining({ message: '[redacted]', stack: '[redacted]' });
const FIVE_MIN = 5 * 60 * 1000;
const THIRTY_MIN = 30 * 60 * 1000;
const TWO_HOURS = 2 * 60 * 60 * 1000;
const SIX_HOURS = 6 * 60 * 60 * 1000;

/** The accounts a fake manager knows. Every one starts parked: off screen and without a page. */
interface FakeAccounts {
  indices: number[];
  visible: Set<number>;
  bootstrap: Set<number>;
  pages: Map<number, { isDestroyed: () => boolean }>;
}

function fakeAccounts(...indices: number[]): FakeAccounts {
  return { indices, visible: new Set(), bootstrap: new Set(), pages: new Map() };
}

function makeManager(accounts: FakeAccounts): IAccountWindowManager {
  return {
    listAccountIndices: () => [...accounts.indices],
    isAccountVisible: (index: number) => accounts.visible.has(index),
    getBootstrapAccounts: () => [...accounts.bootstrap],
    getAccountWebContents: (index: number) => accounts.pages.get(index) ?? null,
  } as unknown as IAccountWindowManager;
}

function sessionOf(index: number) {
  return mockFromPartition(`persist:account-${index}`);
}

/** How often each step has run for an account. */
function clears(index: number): { code: number; http: number; workers: number } {
  const target = sessionOf(index);
  return {
    code: target.clearCodeCaches.mock.calls.length,
    http: target.clearCache.mock.calls.length,
    workers: target.clearStorageData.mock.calls.length,
  };
}

/** Start maintenance for a new tracker in which every account has just become inactive. */
function start(accounts: FakeAccounts): AccountActivityTracker {
  const tracker = new AccountActivityTracker();
  for (const index of accounts.indices) tracker.recordActivity(index);
  startSessionMaintenance(tracker, makeManager(accounts));
  return tracker;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  sessions.clear();
  maintenanceConfig.mode = undefined;
  maintenanceConfig.throwOnRead = false;
  vi.clearAllMocks();
  destroyAccountActivityTracker();
});

afterEach(() => {
  destroyAccountActivityTracker();
  vi.useRealTimers();
});

describe('AccountActivityTracker', () => {
  it('knows no idle period before any activity', () => {
    expect(new AccountActivityTracker().getIdlePeriod(1)).toBeUndefined();
  });

  it('starts a new idle period with each activity, separately for each account', () => {
    const tracker = new AccountActivityTracker();
    const start = Date.now();
    tracker.recordActivity(1);
    tracker.recordActivity(2);
    tracker.getIdlePeriod(1)?.cleared.add('code cache');
    vi.advanceTimersByTime(60_000);
    tracker.recordActivity(2);

    expect(tracker.getIdlePeriod(1)).toEqual({ since: start, cleared: new Set(['code cache']) });
    expect(tracker.getIdlePeriod(2)).toEqual({ since: start + 60_000, cleared: new Set() });
    tracker.recordActivity(1);
    expect(tracker.getIdlePeriod(1)).toEqual({ since: start + 60_000, cleared: new Set() });
  });

  it('forgets everything on clear', () => {
    const tracker = new AccountActivityTracker();
    tracker.recordActivity(1);
    tracker.clear();
    expect(tracker.getIdlePeriod(1)).toBeUndefined();
  });
});

describe('maintenance steps', () => {
  it('follow each other at 30 minutes, two hours and six hours', async () => {
    start(fakeAccounts(0, 1));

    await vi.advanceTimersByTimeAsync(THIRTY_MIN - FIVE_MIN);
    expect(clears(1)).toEqual({ code: 0, http: 0, workers: 0 });
    await vi.advanceTimersByTimeAsync(FIVE_MIN);
    expect(clears(1)).toEqual({ code: 1, http: 0, workers: 0 });

    await vi.advanceTimersByTimeAsync(TWO_HOURS - THIRTY_MIN - FIVE_MIN);
    expect(clears(1)).toEqual({ code: 1, http: 0, workers: 0 });
    await vi.advanceTimersByTimeAsync(FIVE_MIN);
    expect(clears(1)).toEqual({ code: 1, http: 1, workers: 0 });

    await vi.advanceTimersByTimeAsync(SIX_HOURS - TWO_HOURS - FIVE_MIN);
    expect(clears(1)).toEqual({ code: 1, http: 1, workers: 0 });
    await vi.advanceTimersByTimeAsync(FIVE_MIN);
    expect(clears(1)).toEqual({ code: 1, http: 1, workers: 1 });
    expect(sessionOf(1).clearCodeCaches).toHaveBeenCalledWith({ urls: [] });
    expect(sessionOf(1).clearStorageData).toHaveBeenCalledWith({ storages: ['serviceworkers'] });
  });

  it('run once per idle period and again after new activity', async () => {
    const tracker = start(fakeAccounts(0, 1));
    await vi.advanceTimersByTimeAsync(SIX_HOURS * 2);
    expect(clears(1)).toEqual({ code: 1, http: 1, workers: 1 });

    tracker.recordActivity(1);
    await vi.advanceTimersByTimeAsync(THIRTY_MIN);
    expect(clears(1)).toEqual({ code: 2, http: 1, workers: 1 });
    await vi.advanceTimersByTimeAsync(SIX_HOURS);
    expect(clears(1)).toEqual({ code: 2, http: 2, workers: 2 });
  });

  it('leave an account on screen alone and count from the moment it leaves', async () => {
    const accounts = fakeAccounts(0, 1);
    accounts.visible.add(1);
    start(accounts);
    await vi.advanceTimersByTimeAsync(SIX_HOURS * 2);
    expect(clears(1)).toEqual({ code: 0, http: 0, workers: 0 });

    accounts.visible.delete(1);
    await vi.advanceTimersByTimeAsync(THIRTY_MIN - FIVE_MIN);
    expect(clears(1)).toEqual({ code: 0, http: 0, workers: 0 });
    await vi.advanceTimersByTimeAsync(FIVE_MIN);
    expect(clears(1)).toEqual({ code: 1, http: 0, workers: 0 });
  });

  it('never touch account 0, whether or not it is still signing in', async () => {
    const accounts = fakeAccounts(0, 1);
    accounts.bootstrap.add(0);
    start(accounts);
    await vi.advanceTimersByTimeAsync(SIX_HOURS);
    accounts.bootstrap.delete(0);
    await vi.advanceTimersByTimeAsync(SIX_HOURS);

    expect(clears(1)).toEqual({ code: 1, http: 1, workers: 1 });
    expect(mockFromPartition.mock.calls.flat()).not.toContain('persist:account-0');
  });

  it('never touch an account in its first sign-in', async () => {
    const accounts = fakeAccounts(0, 1, 2);
    accounts.bootstrap.add(2);
    start(accounts);
    await vi.advanceTimersByTimeAsync(SIX_HOURS);

    expect(mockFromPartition.mock.calls.flat()).not.toContain('persist:account-2');
    expect(clears(1).code).toBe(1);
  });

  it('keep the service workers of an account while its page is open', async () => {
    const accounts = fakeAccounts(0, 1, 2);
    let isDestroyed = false;
    accounts.pages.set(1, { isDestroyed: () => isDestroyed });
    start(accounts);
    await vi.advanceTimersByTimeAsync(SIX_HOURS);
    expect(clears(1)).toEqual({ code: 1, http: 1, workers: 0 });
    expect(clears(2)).toEqual({ code: 1, http: 1, workers: 1 });

    isDestroyed = true;
    await vi.advanceTimersByTimeAsync(FIVE_MIN);
    expect(clears(1)).toEqual({ code: 1, http: 1, workers: 1 });
  });

  it('do not open the storage of a forgotten account again', async () => {
    const accounts = fakeAccounts(0, 1, 2);
    start(accounts);
    await vi.advanceTimersByTimeAsync(FIVE_MIN);
    accounts.indices = [0, 1];
    await vi.advanceTimersByTimeAsync(SIX_HOURS);

    expect(mockFromPartition.mock.calls.flat()).not.toContain('persist:account-2');
    expect(clears(1).code).toBe(1);
  });

  it('start an idle period for an account that has never reported activity', async () => {
    const accounts = fakeAccounts(0, 1);
    startSessionMaintenance(new AccountActivityTracker(), makeManager(accounts));
    await vi.advanceTimersByTimeAsync(THIRTY_MIN);
    expect(clears(1).code).toBe(0);
    await vi.advanceTimersByTimeAsync(FIVE_MIN);
    expect(clears(1).code).toBe(1);
  });

  it.each([
    ['clearCodeCaches', 'code cache', THIRTY_MIN],
    ['clearCache', 'HTTP cache', TWO_HOURS],
    ['clearStorageData', 'service workers', SIX_HOURS],
  ] as const)('repeat a rejected %s on the next tick only', async (method, name, dueAfter) => {
    start(fakeAccounts(0, 1));
    const step = sessionOf(1)[method];
    step.mockRejectedValueOnce(new Error('https://chat.google.com/room/secret'));

    await vi.advanceTimersByTimeAsync(dueAfter);
    expect(step).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      `[AccountSessionMaintenance] Clearing ${name} failed for account 1:`,
      REDACTED_ERROR
    );
    await vi.advanceTimersByTimeAsync(FIVE_MIN * 3);
    expect(step).toHaveBeenCalledTimes(2);
  });

  it('go on with other accounts when one session cannot be opened', async () => {
    mockFromPartition.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    start(fakeAccounts(0, 1, 2));
    await vi.advanceTimersByTimeAsync(THIRTY_MIN);
    expect(clears(1).code).toBe(0);
    expect(clears(2).code).toBe(1);
  });

  it('are due again when activity arrives before Electron has confirmed them', async () => {
    const tracker = start(fakeAccounts(0, 1));
    const confirmed = Promise.withResolvers<void>();
    sessionOf(1).clearCodeCaches.mockReturnValueOnce(confirmed.promise);
    await vi.advanceTimersByTimeAsync(THIRTY_MIN);
    tracker.recordActivity(1);
    confirmed.resolve();
    await vi.advanceTimersByTimeAsync(THIRTY_MIN);
    expect(clears(1).code).toBe(2);
  });
});

describe('scheduler', () => {
  it('does not schedule twice', async () => {
    const accounts = fakeAccounts(0, 1);
    const tracker = start(accounts);
    startSessionMaintenance(tracker, makeManager(accounts));
    expect(vi.getTimerCount()).toBe(1);
  });

  it('stops ticking, and stopping again is safe', async () => {
    start(fakeAccounts(0, 1));
    stopSessionMaintenance();
    stopSessionMaintenance();
    await vi.advanceTimersByTimeAsync(SIX_HOURS);
    expect(mockFromPartition).not.toHaveBeenCalled();
  });

  it('is stopped only by the manager that started it', async () => {
    const accounts = fakeAccounts(0, 1);
    const owner = makeManager(accounts);
    const tracker = new AccountActivityTracker();
    tracker.recordActivity(1);
    startSessionMaintenance(tracker, owner);
    startSessionMaintenance(tracker, makeManager(accounts));

    stopSessionMaintenance(makeManager(accounts));
    await vi.advanceTimersByTimeAsync(THIRTY_MIN);
    expect(clears(1).code).toBe(1);

    stopSessionMaintenance(owner);
    await vi.advanceTimersByTimeAsync(SIX_HOURS);
    expect(clears(1)).toEqual({ code: 1, http: 0, workers: 0 });
  });
});

describe('Singleton getAccountActivityTracker / destroyAccountActivityTracker', () => {
  it('returns the same instance until it is destroyed', () => {
    const tracker = getAccountActivityTracker();
    tracker.recordActivity(1);
    expect(getAccountActivityTracker()).toBe(tracker);
    destroyAccountActivityTracker();
    expect(getAccountActivityTracker()).not.toBe(tracker);
    expect(getAccountActivityTracker().getIdlePeriod(1)).toBeUndefined();
  });

  it('destroy stops the maintenance interval', async () => {
    const tracker = getAccountActivityTracker();
    tracker.recordActivity(1);
    startSessionMaintenance(tracker, makeManager(fakeAccounts(0, 1)));
    destroyAccountActivityTracker();
    await vi.advanceTimersByTimeAsync(SIX_HOURS);
    expect(mockFromPartition).not.toHaveBeenCalled();
  });
});

describe('session maintenance mode policy', () => {
  it.each([
    ['a fresh or older store without the key', undefined],
    ['an unrecognised value', 'aggressive'],
    ['the default value', 'default'],
  ])('runs all three steps for %s', async (_label, mode) => {
    maintenanceConfig.mode = mode;
    start(fakeAccounts(0, 1));
    await vi.advanceTimersByTimeAsync(SIX_HOURS);
    expect(clears(1)).toEqual({ code: 1, http: 1, workers: 1 });
  });

  it('runs all three steps when the preference cannot be read', async () => {
    maintenanceConfig.throwOnRead = true;
    start(fakeAccounts(0, 1));
    await vi.advanceTimersByTimeAsync(SIX_HOURS);
    expect(clears(1)).toEqual({ code: 1, http: 1, workers: 1 });
    expect(log.warn).toHaveBeenCalledWith(
      '[AccountSessionMaintenance] Maintenance mode unreadable, using default:',
      REDACTED_ERROR
    );
  });

  it('clears only the code cache in conservative mode and catches up on the next tick after it', async () => {
    maintenanceConfig.mode = 'conservative';
    start(fakeAccounts(0, 1));
    await vi.advanceTimersByTimeAsync(SIX_HOURS);
    expect(clears(1)).toEqual({ code: 1, http: 0, workers: 0 });

    maintenanceConfig.mode = 'default';
    await vi.advanceTimersByTimeAsync(FIVE_MIN - 1);
    expect(clears(1)).toEqual({ code: 1, http: 0, workers: 0 });
    await vi.advanceTimersByTimeAsync(1);
    expect(clears(1)).toEqual({ code: 1, http: 1, workers: 1 });
  });

  it('applies a switch to conservative on the next tick', async () => {
    start(fakeAccounts(0, 1));
    await vi.advanceTimersByTimeAsync(TWO_HOURS - FIVE_MIN);
    maintenanceConfig.mode = 'conservative';
    await vi.advanceTimersByTimeAsync(FIVE_MIN);
    expect(clears(1)).toEqual({ code: 1, http: 0, workers: 0 });
  });

  describe('Playwright tick hook', () => {
    const globals = globalThis as typeof globalThis & {
      __gogchatRunSessionMaintenanceTick?: () => void;
    };

    beforeEach(() => {
      delete globals.__gogchatRunSessionMaintenanceTick;
    });

    afterEach(() => {
      delete globals.__gogchatRunSessionMaintenanceTick;
      vi.unstubAllEnvs();
    });

    it('is absent outside TESTING', () => {
      vi.stubEnv('TESTING', '');
      installSessionMaintenanceTestHooks();
      expect(globals.__gogchatRunSessionMaintenanceTick).toBeUndefined();
    });

    it('runs one policy-aware tick against the started owner and singleton tracker', () => {
      vi.stubEnv('TESTING', 'true');
      installSessionMaintenanceTestHooks();
      const run = globals.__gogchatRunSessionMaintenanceTick;
      expect(run).toEqual(expect.any(Function));

      expect(() => run?.()).not.toThrow();
      expect(mockFromPartition).not.toHaveBeenCalled();

      const tracker = getAccountActivityTracker();
      tracker.recordActivity(1);
      startSessionMaintenance(tracker, makeManager(fakeAccounts(0, 1)));
      vi.setSystemTime(Date.now() + SIX_HOURS);

      run?.();
      expect(clears(1)).toEqual({ code: 1, http: 1, workers: 1 });
    });
  });
});
