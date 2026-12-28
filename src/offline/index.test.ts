// @vitest-environment jsdom

/**
 * Offline page script: restore retry UI after failed checks without reload.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';

describe('offline page recovery UI', () => {
  let btn: HTMLButtonElement & { disabled: boolean; innerText: string; click: () => void };
  let status: HTMLElement;

  const fail = (detail?: unknown) => {
    window.dispatchEvent(new window.CustomEvent('app:onlineCheckFailed', { detail }));
  };

  const goOnline = () => {
    window.dispatchEvent(new Event('online'));
  };

  /** Records every check the page asks for from now on. */
  const countChecks = () => {
    const onCheck = vi.fn();
    window.addEventListener('app:checkIfOnline', onCheck);
    return onCheck;
  };

  let addListener: MockInstance<typeof window.addEventListener>;

  beforeEach(async () => {
    vi.useFakeTimers();
    addListener = vi.spyOn(window, 'addEventListener');
    window.history.replaceState(null, '', '#1');
    document.body.innerHTML = '<div id="retry-status"></div><button id="retry-btn">Retry</button>';
    btn = document.getElementById('retry-btn') as typeof btn;
    status = document.getElementById('retry-status') as HTMLElement;
    vi.resetModules();
    await import('./index.js');
  });

  afterEach(() => {
    // All cases share one window; the page of an earlier case must not keep checking.
    for (const [type, listener] of addListener.mock.calls) {
      window.removeEventListener(type, listener);
    }
    vi.restoreAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('checks after 5, 10, 20 and 40 seconds, then every minute, counted from the end of a check', () => {
    const onCheck = countChecks();
    for (const [index, seconds] of [5, 10, 20, 40, 60, 60].entries()) {
      vi.advanceTimersByTime(seconds * 1000 - 1);
      expect(onCheck).toHaveBeenCalledTimes(index);
      vi.advanceTimersByTime(1);
      expect(onCheck).toHaveBeenCalledTimes(index + 1);
      // However long the check takes, the next one waits for its end.
      vi.advanceTimersByTime(5 * 60_000);
      expect(onCheck).toHaveBeenCalledTimes(index + 1);
      fail({ outcome: 'timeout' });
    }
  });

  /** Load the page again at an address the app has chosen. */
  const openAt = async (hash: string) => {
    vi.clearAllTimers();
    for (const [type, listener] of addListener.mock.calls) {
      window.removeEventListener(type, listener);
    }
    window.history.replaceState(null, '', hash || window.location.pathname);
    vi.resetModules();
    await import('./index.js');
  };

  it.each([
    ['#1', 5],
    ['#2', 10],
    ['#4', 40],
    ['#5', 60],
    ['#250', 60],
    ['', 5],
    ['#0', 5],
    ['#-7', 5],
    ['#x', 5],
  ])('takes its first wait from the number of failures in %j', async (hash, seconds) => {
    await openAt(hash);
    const onCheck = countChecks();
    vi.advanceTimersByTime(seconds * 1000 - 1);
    expect(onCheck).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onCheck).toHaveBeenCalledTimes(1);
  });

  it('keeps the number of failures in its address, without clicks and online events', async () => {
    await openAt('#3');
    const entries = window.history.length;
    btn.click();
    fail();
    goOnline();
    fail();
    expect(window.location.hash).toBe('#3');

    vi.advanceTimersByTime(20_000);
    expect(window.location.hash).toBe('#3');
    fail();
    expect(window.location.hash).toBe('#4');
    vi.advanceTimersByTime(40_000);
    fail();
    expect(window.location.hash).toBe('#5');
    expect(window.history.length).toBe(entries);
  });

  it('has its full budget of automatic checks whatever the address says', async () => {
    await openAt('#99');
    const onCheck = countChecks();
    for (let i = 0; i < 101; i++) {
      vi.advanceTimersByTime(60_000);
      fail();
    }
    expect(onCheck).toHaveBeenCalledTimes(100);
  });

  it('starts the same wait again after a manual check', () => {
    const onCheck = countChecks();
    vi.advanceTimersByTime(4_000);
    btn.click();
    vi.advanceTimersByTime(3_000);
    fail({ outcome: 'network-error' });
    vi.advanceTimersByTime(4_999);
    expect(onCheck).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(onCheck).toHaveBeenCalledTimes(2);
  });

  it('keeps the schedule after a cancelled check', () => {
    const onCheck = countChecks();
    btn.click();
    goOnline();
    btn.click();
    expect(btn.innerText).toBe('Retry');
    vi.advanceTimersByTime(4_999);
    expect(onCheck).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(onCheck).toHaveBeenCalledTimes(2);
  });

  it('checks at once when the browser goes online', () => {
    const onCheck = countChecks();
    goOnline();
    expect(onCheck).toHaveBeenCalledTimes(1);
    expect(btn.innerText).toBe('Cancel');
  });

  it('keeps online events out of the automatic budget and answers them after the cap', () => {
    const onCheck = countChecks();
    for (let i = 0; i < 100; i++) {
      goOnline();
      fail();
      vi.advanceTimersByTime(60_000);
      fail();
    }
    expect(onCheck).toHaveBeenCalledTimes(200);
    vi.advanceTimersByTime(10 * 60_000);
    expect(onCheck).toHaveBeenCalledTimes(200);
    goOnline();
    expect(onCheck).toHaveBeenCalledTimes(201);
  });

  it('repeats a failed check once, however many online events arrived during it', () => {
    const onCheck = countChecks();
    btn.click();
    goOnline();
    goOnline();
    goOnline();
    expect(onCheck).toHaveBeenCalledTimes(1);
    fail({ outcome: 'network-error' });
    expect(onCheck).toHaveBeenCalledTimes(2);
    expect(btn.innerText).toBe('Cancel');
    fail({ outcome: 'network-error' });
    expect(onCheck).toHaveBeenCalledTimes(2);
    expect(btn.innerText).toBe('Retry');
  });

  it('stops automatic checks at exactly 100 dispatches', () => {
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    for (let i = 0; i < 100; i++) {
      vi.advanceTimersByTime(60_000);
      fail();
    }
    expect(
      dispatch.mock.calls.filter(([event]) => event.type === 'app:checkIfOnline')
    ).toHaveLength(100);
    vi.advanceTimersByTime(10 * 60_000);
    expect(
      dispatch.mock.calls.filter(([event]) => event.type === 'app:checkIfOnline')
    ).toHaveLength(100);
    dispatch.mockRestore();
  });

  it('keeps the automatic budget independent of manual clicks', () => {
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    for (let i = 0; i < 100; i++) {
      window.dispatchEvent(new Event('app:onlineCheckFailed'));
      btn.click();
      fail();
      vi.advanceTimersByTime(60_000);
    }
    expect(
      dispatch.mock.calls.filter(([event]) => event.type === 'app:checkIfOnline')
    ).toHaveLength(200);
    dispatch.mockRestore();
  });

  it('allows a manual check after the automatic budget is exhausted', () => {
    for (let i = 0; i < 100; i++) {
      vi.advanceTimersByTime(60_000);
      fail();
    }
    window.dispatchEvent(new Event('app:onlineCheckFailed'));
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    btn.click();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(btn.disabled).toBe(false);
    expect(btn.innerText).toBe('Cancel');
    window.dispatchEvent(new Event('app:onlineCheckFailed'));
    expect(btn.disabled).toBe(false);
    expect(btn.innerText).toBe('Retry');
    dispatch.mockRestore();
  });

  it('offers cancellation while checking and restores retry on failure', () => {
    btn.click();
    expect(btn.disabled).toBe(false);
    expect(btn.innerText).toBe('Cancel');

    window.dispatchEvent(new Event('app:onlineCheckFailed'));
    expect(btn.disabled).toBe(false);
    expect(btn.innerText).toBe('Retry');
  });

  it('dispatches app:checkIfOnline on click', () => {
    const seen: string[] = [];
    window.addEventListener('app:checkIfOnline', () => {
      seen.push('check');
    });
    btn.click();
    expect(seen).toEqual(['check']);
  });

  it('restores retry after multiple failed checks', () => {
    for (let i = 0; i < 3; i++) {
      btn.click();
      expect(btn.innerText).toBe('Cancel');
      window.dispatchEvent(new Event('app:onlineCheckFailed'));
      expect(btn.disabled).toBe(false);
      expect(btn.innerText).toBe('Retry');
    }
  });

  it('shows distinct retryable feedback for each failure category', () => {
    const messages = new Set<string>();
    for (const detail of [
      { outcome: 'http-error', httpStatus: 503 },
      { outcome: 'network-error' },
      { outcome: 'timeout' },
    ]) {
      btn.click();
      fail(detail);
      expect(btn.disabled).toBe(false);
      expect(btn.innerText).toBe('Retry');
      expect(status.textContent).not.toBe('');
      messages.add(status.textContent ?? '');
    }
    expect(messages.size).toBe(3);
  });

  it('names the HTTP status only for an http-error', () => {
    fail({ outcome: 'http-error', httpStatus: 503 });
    expect(status.textContent).toContain('HTTP 503');
    fail({ outcome: 'network-error' });
    expect(status.textContent).not.toMatch(/\d{3}/);
    fail({ outcome: 'timeout', httpStatus: 503 });
    expect(status.textContent).not.toContain('503');
  });

  it.each([undefined, null, 'timeout', 7, {}, { outcome: 'offline' }, { outcome: 7 }])(
    'falls back to generic feedback for unusable detail %o',
    (detail) => {
      btn.click();
      fail(detail);
      expect(btn.disabled).toBe(false);
      expect(btn.innerText).toBe('Retry');
      expect(status.textContent).toBe(
        'Could not reach GogChat. Retry when your connection improves.'
      );
    }
  );

  it.each([undefined, '503', 503.5, 200, 600, '<b>1</b>'])(
    'omits an unusable http-error status %o and never renders markup',
    (httpStatus) => {
      fail({ outcome: 'http-error', httpStatus });
      expect(status.textContent).toBe('The server responded with an error. Try again shortly.');
      expect(status.children).toHaveLength(0);
    }
  );

  it('clears stale feedback when a manual or automatic check starts', () => {
    fail({ outcome: 'timeout' });
    expect(status.textContent).not.toBe('');
    btn.click();
    expect(status.textContent).toBe('');
    expect(btn.innerText).toBe('Cancel');

    fail({ outcome: 'network-error' });
    expect(status.textContent).not.toBe('');
    vi.advanceTimersByTime(60_000);
    expect(status.textContent).toBe('');
    expect(btn.innerText).toBe('Cancel');
  });

  it('keeps the same document and controls through a failure', () => {
    const marker = document.body.appendChild(document.createElement('i'));
    btn.click();
    fail({ outcome: 'http-error', httpStatus: 500 });
    expect(document.getElementById('retry-btn')).toBe(btn);
    expect(document.getElementById('retry-status')).toBe(status);
    expect(marker.isConnected).toBe(true);
  });

  it('still restores retry when the page has no status element', async () => {
    document.body.innerHTML = '<button id="retry-btn">Retry</button>';
    btn = document.getElementById('retry-btn') as typeof btn;
    vi.resetModules();
    await import('./index.js');
    btn.click();
    expect(btn.innerText).toBe('Cancel');
    fail({ outcome: 'timeout' });
    expect(btn.disabled).toBe(false);
    expect(btn.innerText).toBe('Retry');
  });

  it('cancels only on a click, not on an automatic tick during a pending check', () => {
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    const marker = document.body.appendChild(document.createElement('i'));
    btn.click();
    vi.advanceTimersByTime(60_000);
    expect(
      dispatch.mock.calls.filter(([event]) => event.type === 'app:checkIfOnline')
    ).toHaveLength(1);
    expect(
      dispatch.mock.calls.filter(([event]) => event.type === 'app:cancelOnlineCheck')
    ).toHaveLength(0);
    btn.click();
    expect(
      dispatch.mock.calls.filter(([event]) => event.type === 'app:cancelOnlineCheck')
    ).toHaveLength(1);
    expect(btn.innerText).toBe('Retry');
    expect(btn.disabled).toBe(false);
    expect(status.textContent).not.toBe('');
    expect(marker.isConnected).toBe(true);
  });
});
