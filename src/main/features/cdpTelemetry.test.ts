/**
 * When the local performance telemetry may attach its debugger.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAccountWindowManager } from '../../shared/types/window.js';
import { getDisableCdpTelemetry } from '../utils/security/secureFlags.js';
import initCdpTelemetry from './cdpTelemetry.js';

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../utils/security/secureFlags.js', () => ({ getDisableCdpTelemetry: vi.fn() }));

vi.mock('../utils/lifecycle/cdpMetrics.js', () => ({
  cleanupOldRecords: vi.fn(),
  recordMetrics: vi.fn(),
}));

function fakeAccount(): {
  manager: IAccountWindowManager;
  debug: { attach: ReturnType<typeof vi.fn> };
  webContents: { isDestroyed: ReturnType<typeof vi.fn> };
} {
  let isAttached = false;
  const debug = {
    isAttached: vi.fn(() => isAttached),
    attach: vi.fn(() => void (isAttached = true)),
    detach: vi.fn(() => void (isAttached = false)),
    sendCommand: vi.fn(() => Promise.resolve({ metrics: [] })),
    once: vi.fn(),
    removeListener: vi.fn(),
  };
  const webContents = { isDestroyed: vi.fn(() => false), debugger: debug };
  const manager = {
    getAccountWebContents: vi.fn(() => webContents),
  } as unknown as IAccountWindowManager;
  return { manager, debug, webContents };
}

describe('initCdpTelemetry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for the kill switch before it attaches', async () => {
    let answer = (_isDisabled: boolean): void => undefined;
    vi.mocked(getDisableCdpTelemetry).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { manager, debug } = fakeAccount();

    const init = initCdpTelemetry(manager);
    await vi.advanceTimersByTimeAsync(1000);
    expect(debug.attach).not.toHaveBeenCalled();

    answer(false);
    const cleanup = await init;
    expect(debug.attach).toHaveBeenCalledOnce();
    cleanup?.();
    expect(debug.detach).toHaveBeenCalledOnce();
  });

  it('does not attach when the kill switch is set', async () => {
    vi.mocked(getDisableCdpTelemetry).mockResolvedValue(true);
    const { manager, debug } = fakeAccount();

    expect(await initCdpTelemetry(manager)).toBeUndefined();
    expect(debug.attach).not.toHaveBeenCalled();
  });

  it('does not attach to a page that closed while it waited', async () => {
    const { manager, debug, webContents } = fakeAccount();
    vi.mocked(getDisableCdpTelemetry).mockImplementation(() => {
      webContents.isDestroyed.mockReturnValue(true);
      return Promise.resolve(false);
    });

    expect(await initCdpTelemetry(manager)).toBeUndefined();
    expect(debug.attach).not.toHaveBeenCalled();
  });
});
