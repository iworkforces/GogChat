import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { IAccountWindowManager } from '../../../shared/types/window.js';
import { asType } from '../../../shared/typeUtils.js';
import type * as StartupReveal from './startupReveal.js';

let reveal: typeof StartupReveal;
let order: string[];

function fakeWindow(name: string, destroyed = false): BrowserWindow {
  return asType<BrowserWindow>({
    isDestroyed: () => destroyed,
    show: vi.fn(() => order.push(`show:${name}`)),
    showInactive: vi.fn(() => order.push(`showInactive:${name}`)),
    focus: vi.fn(() => order.push(`focus:${name}`)),
  });
}

function managerOf(...windows: BrowserWindow[]): IAccountWindowManager {
  return asType<IAccountWindowManager>({ getAllWindows: () => windows });
}

beforeEach(async () => {
  vi.resetModules();
  order = [];
  reveal = await import('./startupReveal.js');
});

describe('startupReveal', () => {
  it('shows the windows behind the front one without focus and leaves the front one alone', () => {
    const front = fakeWindow('0');
    reveal.showWindowsBehind(
      managerOf(front, fakeWindow('2'), fakeWindow('5', true), fakeWindow('7')),
      front
    );

    expect(order).toEqual(['showInactive:2', 'showInactive:7']);
  });

  it('holds nothing on a normal launch', () => {
    const front = fakeWindow('0');
    expect(reveal.areWindowsHeld()).toBe(false);
    expect(reveal.isHiddenStartup()).toBe(false);

    reveal.finishHiddenStartup();
    reveal.revealHeldWindows(front);

    expect(reveal.areWindowsHeld()).toBe(false);
    expect(order).toEqual([]);
  });

  it('holds the windows of a hidden launch until the first reveal', () => {
    const front = fakeWindow('0');
    reveal.holdWindows(managerOf(front, fakeWindow('2')));
    expect(reveal.areWindowsHeld()).toBe(true);
    expect(reveal.isHiddenStartup()).toBe(true);

    reveal.finishHiddenStartup();
    expect(reveal.isHiddenStartup()).toBe(false);
    expect(reveal.areWindowsHeld()).toBe(true);
    expect(order).toEqual([]);

    reveal.revealHeldWindows(front);
    expect(order).toEqual(['showInactive:2']);
    expect(reveal.areWindowsHeld()).toBe(false);

    reveal.revealHeldWindows(front);
    expect(order).toEqual(['showInactive:2']);
  });
});
