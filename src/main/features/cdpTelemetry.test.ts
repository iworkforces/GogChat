/**
 * When the local performance telemetry may attach its debugger.
 */

import type { Mock } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAccountWindowManager } from '../../shared/types/window.js';
import { cleanupOldRecords, recordMetrics } from '../utils/lifecycle/cdpMetrics.js';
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
  debug: { attach: Mock; detach: Mock; sendCommand: Mock };
  webContents: { isDestroyed: Mock };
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
    vi.stubEnv('GOGCHAT_CDP_TELEMETRY', '1');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([undefined, '', '0', 'true', '11'])(
    'touches nothing when GOGCHAT_CDP_TELEMETRY is %j',
    async (value) => {
      vi.stubEnv('GOGCHAT_CDP_TELEMETRY', value);
      const { manager, debug } = fakeAccount();

      expect(await initCdpTelemetry(manager)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(getDisableCdpTelemetry).not.toHaveBeenCalled();
      expect(manager.getAccountWebContents).not.toHaveBeenCalled();
      expect(debug.attach).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(cleanupOldRecords).not.toHaveBeenCalled();
      expect(recordMetrics).not.toHaveBeenCalled();
    }
  );

  it('records a sample every 30 seconds with GOGCHAT_CDP_TELEMETRY=1', async () => {
    vi.mocked(getDisableCdpTelemetry).mockResolvedValue(false);
    const { manager, debug } = fakeAccount();
    debug.sendCommand.mockResolvedValue({ metrics: [{ name: 'Nodes', value: 7 }] });

    const cleanup = await initCdpTelemetry(manager);
    expect(cleanupOldRecords).toHaveBeenCalledExactlyOnceWith(0, 7);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(recordMetrics).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(recordMetrics).toHaveBeenCalledExactlyOnceWith(0, { Nodes: 7 });

    cleanup?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(recordMetrics).toHaveBeenCalledOnce();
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
