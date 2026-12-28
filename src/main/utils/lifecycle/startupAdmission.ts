let admissionOpen = true;

export function isStartupAdmissionOpen(): boolean {
  return admissionOpen;
}

export function closeStartupAdmission(): void {
  admissionOpen = false;
}

let firstWindowPending = false;

/**
 * True while startup creates its first window, and after that failed. A failed window is
 * destroyed, which macOS reports like a user who closed the last window.
 */
export function isFirstWindowPending(): boolean {
  return firstWindowPending;
}

export function setFirstWindowPending(pending: boolean): void {
  firstWindowPending = pending;
}
