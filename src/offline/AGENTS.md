# Offline Page Guide

**Parent:** `../AGENTS.md`

`src/offline` is a static fallback page for network loss. It is not a normal renderer app. Account backend choice does not affect this page.

The trigger is a main page that failed to load for a network reason, in any account and at any time (`onFailedAccountLoad` in `src/main/utils/account/failedLoads.ts`, `showOfflinePage` in `src/main/features/inOnline.ts`). There is no connectivity check at startup.

## Constraints

- No preload and no IPC (and no Electron APIs).
- Communicate retry intent with DOM events such as `window.dispatchEvent(new Event('app:checkIfOnline'))`.
- Preload answers every failed check with a `CustomEvent` `app:onlineCheckFailed` whose `detail` is `{ outcome: 'http-error', httpStatus } | { outcome: 'network-error' } | { outcome: 'timeout' }`. This page shows distinct feedback in `#retry-status` and re-enables the retry control without reloading the document. Unusable detail falls back to a generic message; the status is rendered only when it is an integer 300-599, always via `textContent`.
- Keep the script self-contained/IIFE-friendly.
- `setTimeout` is intentionally untracked here because this is not main-process code.
- The address ends in `#<failures in a row>`, starting at `#1`. The page takes its first wait from it and raises it after each failed or cancelled automatic check (`history.replaceState`), never for clicks and `online` events. Main reads it when Chat fails again after a successful check, so the waits keep growing.
- Automatic checks follow waits of 5, 10, 20 and 40 seconds, then 60 seconds each (`waitAfter(failures)`). A wait starts when the previous check has ended, by a failure or by Cancel, so checks never overlap. `MAX_AUTO_ATTEMPT_COUNT` (100) ends this schedule; each opened page has the full budget.
- The browser's `online` event starts a check at once. During a running check it is remembered, and a failure of that check then leads to exactly one more. Events and manual clicks never consume the automatic budget and still work after exhaustion. The script must not import `src/shared`.

## Recovery UX contract

- Click / automatic check / `online` event → turn Retry into Cancel, clear stale feedback, dispatch `app:checkIfOnline`.
- Failed check (`http-error`, `network-error`, or `timeout` from main/preload) → listen for `app:onlineCheckFailed`, show the matching feedback, restore enabled Retry state. **Zero** `location.reload()` and **zero** app-URL navigation. No raw error text ever reaches this page.
- Successful check is handled in preload (`location.replace(appUrl)`); this page does not navigate itself on success.
- Do not reload the offline document after a failed reply; retain the fallback document through failed recovery checks.

## Build contract

- A separate web-target Rsbuild pass compiles `src/offline/index.ts` to a self-contained classic `lib/offline/index.js`, after the main pass cleans `lib/`. It has no imports, chunk loader, Node/Electron globals, or dependency on typecheck emit.
- `copyOfflineAssets` ships `index.html`, `index.css`, and `resources/icons/normal/scalable.svg` together in `lib/offline`. HTML references these siblings and `index.js`; nothing reaches outside `lib/` into `extraResources`.
- Non-watch builds run `scripts/verify-packaged-offline.js` after copying assets and fail on dangling or outside-lib local `src`/`href` references. The verifier is also a standalone CLI accepting the app root.
- Keep the existing CSP unchanged. Built-app Playwright coverage loads the real `file:` page with both account backends and exercises retry through built preload and main connectivity.
- Do not change output paths without updating `scripts/build-rsbuild.js` and packaging checks. Copied assets ship the same way in both macOS packaging arches.

## Anti-patterns

- No Electron API assumptions.
- No direct Google Chat logic beyond explaining/offering retry.
- No shared mutable state with main/preload.
- No `window.location.reload()` on failed connectivity checks.
