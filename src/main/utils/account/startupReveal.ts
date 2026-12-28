/**
 * Startup reveal
 *
 * A normal launch shows its account windows as soon as startup has created them. A hidden
 * launch (`app.startHidden` or `--hidden`) holds them back until the first Dock click or
 * second launch.
 *
 * @module startupReveal
 */

import type { BrowserWindow } from 'electron';
import type { IAccountWindowManager } from '../../../shared/types/window.js';

let held: { manager: IAccountWindowManager; starting: boolean } | null = null;

/** Hidden launch: call before the first account window is created. */
export function holdWindows(manager: IAccountWindowManager): void {
  held = { manager, starting: true };
}

/** True until a Dock click or second launch reveals the windows of a hidden launch. */
export function areWindowsHeld(): boolean {
  return held !== null;
}

/** From here on a Dock click reveals the held windows. */
export function finishHiddenStartup(): void {
  if (held) held.starting = false;
}

/** macOS can send `activate` for the launch itself, so it is not a Dock click while this is true. */
export function isHiddenStartup(): boolean {
  return held?.starting === true;
}

/** Show every account window except `front` without taking focus. The caller shows `front` last. */
export function showWindowsBehind(
  manager: IAccountWindowManager,
  front: BrowserWindow | null
): void {
  for (const window of manager.getAllWindows()) {
    if (window !== front && !window.isDestroyed()) window.showInactive();
  }
}

/** First Dock click or second launch after a hidden launch. Later calls do nothing. */
export function revealHeldWindows(front: BrowserWindow): void {
  if (!held) return;
  const { manager } = held;
  held = null;
  showWindowsBehind(manager, front);
}
