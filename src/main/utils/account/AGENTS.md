# Account Utilities Guide

**Parent:** `../AGENTS.md`

This directory owns multi-account window/view backends and per-account session partition behavior. Account partitions and hydration rules are arch-independent (same on arm64 and x64 packages).

## Backends

- `accountWindowManager.ts` is the default BrowserWindow-per-account backend. `getAccountWindowManager(factory)` routes to `getAccountViewManager` when `app.useWebContentsView === true`.
- `accountViewManager.ts` is the opt-in WebContentsView host backend. It is its own async chunk (`lib/chunks/accountViewManager.js`): production code imports it only as a type, plus the one `import()` in `accountWindowManager.ts`. A static import puts about 10 KB back into `lib/main/index.js`.
- `prepareAccountBackend()` (`accountWindowManager.ts`) reads the setting and loads that module only when it is `true`. `registerAppReady` awaits it after the store is ready and before the first `getAccountWindowManager` call; a failed import ends the startup with a message (`initializers/startupFailure.ts`). With the default setting the module is never loaded, not at shutdown either. `getAccountWindowManager` stays synchronous and throws if the setting is on and the module is not loaded; it never falls back to the BrowserWindow backend.
- Both implement `IAccountWindowManager` from `src/shared/types/window.ts`.
- `focusAccount(accountIndex)` brings that account’s UI forward (BW: show/focus window; WCV: switch visible view + focus host). Used by notification click routing.
- The next Dock click or second launch brings the account forward that was focused last. A `show` event alone does not count: macOS sends it late for `showInactive()`, and again whenever a covered window comes back into view.
- `selectAccount(accountIndex)` makes that account the target of the next Dock click or second launch without showing or focusing a window (WCV: also switches the visible view).
- Account windows are created hidden and never show themselves. `registerAppReady` shows them once the retained accounts exist; windows created later appear through `focusAccount`. Do not decide visibility from a page event, a paint option or a timer: a hidden Chat page never paints.
- `startupReveal.ts` holds the windows of a hidden launch until the first Dock click or second launch. While they are held, `applyAccountWindowState` sets the bounds at once and leaves maximize or full screen to the first `show`; the store reports that pending state, so a quit before it keeps it. On a normal launch, full screen of an account other than 0 waits for its first `focus` in the same way, because macOS moves the focus along.
- After a failed copy of the legacy `window` value, `accountWindowsStore.ts` does not save account 0 for the rest of the session. A saved entry would make the next launch skip the copy.
- The first `show` of the WCV host must call `ensureNotificationPermission({ parentWindow })` (same first-run dialog + probe as `windowWrapper` for account 0).
- Shared routing/registry/bootstrap helpers live in `accountRouter.ts`, `accountWindowRegistry.ts`, `bootstrapTracker.ts`, `bootstrapWatcher.ts`, `accountSessionMaintenance.ts`, `cacheWarmer.ts`, `deepLinkUtils.ts`, **`accountNavigation.ts`** (WebContents-first load/getURL/send; only `loadAccountURLAndWait`, which puts the offline page in place, also reaches a parked WCV account), **`failedLoads.ts`** (reports main pages that failed for a network reason), **`accountWebPreferences.ts`** (`createAccountWebPreferences` shared by `windowWrapper` and WCV views — do not duplicate security prefs), **`accountWebContentsHooks.ts`** (managers notify create/destroy; features such as `externalLinks` subscribe and install per-account WC guards — never attach only to account-0 host; `onAccountResourceStateChanged` reports `visible` / `hidden-live` / `dehydrated-parked` on WCV only, where parking runs no disposer and a switch emits no window event), **`accountLifecycleHelpers.ts`** (`bootstrapDelegates` composition; `markAsBootstrap` is intentionally _not_ shared — BW adds a registry guard), and **`accountWindowsStore.ts`** (serialized `accountWindows` read-modify-write queue; both managers must mutate via `updateAccountWindows`).
- Factory-created BrowserWindows register through a required `onNewWindow` callback (manager: `registerWindow` + one `notifyAccountWebContentsCreated`). The router must not register itself and must not invoke the callback for existing or hydrated windows. Callback failure detaches listeners, unregisters, destroys the new window, and rethrows.
- `hydrateAccount` wraps register / bounds / notify in try/catch: on failure restore the dehydrated snapshot, destroy the orphan window, and rethrow. `peekAccountWindowManager()` returns the live singleton or `null` and must not construct one (shutdown diagnostics).
- `routeAccountWindow` applies the _requested_ URL after a successful hydrate when it differs from the restored snapshot and the window is not mid Google auth. `hydrateAccount` itself still must not `loadURL`.
- `externalLinks.routeAccountUrl` must `focusAccount` (hydrate) before `loadAccountURL` — dehydrated BW accounts are `hasAccount=true` with no live WebContents.
- Import each module by path. Do not add a barrel `index.ts`.
- Session maintenance (`accountSessionMaintenance.ts`) clears the code cache, the HTTP cache and service workers of idle accounts, each once per idle period. It never parks an account.
  - An account is active while `isAccountVisible()` is true, with or without focus. Its idle time starts when it leaves the screen, so both managers record activity at that moment.
  - Account 0 is exempt by its index, because it has to keep receiving messages. Accounts in their first sign-in are exempt too.
  - Service workers are cleared only for an account without a live page. A parked BrowserWindow account has none. WebContentsView accounts always keep their page, so this step never runs there.
- `listAccountIndices()` is sparse-safe (sorted, includes live + dehydrated-parked). `hasAccount()` is true for live **and** dehydrated-parked. `isAccountVisible()` is frontmost UI only. Do not loop `0..getAccountCount()-1` for live accounts (`closeToTray` and shutdown snapshot via `peekAccountWindowManager()?.listAccountIndices()`).
- BrowserWindow `dehydrateAccount` / `hydrateAccount` must notify hooks (destroy then create) so multi-account feature guards reinstall after restore. WCV create/switch/park/hydrate/unregister go through one private helper that sets `resourceState` and reapplies throttle on child views only (never the host WebContents): account 0 unthrottled; visible secondary unthrottled; hidden-live and dehydrated-parked secondary throttled. Parking the frontmost promotes a fallback (prefer account-0) and is refused when no fallback exists.
- `destroyAccountWindowManager()` runs `destroyAll` once, then `resetAccountViewManagerSingleton()` if the view module was loaded, so WCV is not double-destroyed and the next `getAccountViewManager()` is fresh.
- Background throttling: account-0 stays unthrottled for badge/notification reliability; accounts 1+ enable Chromium background throttling (window factory + focus/blur toggles). Preserve that split when changing activity listeners.
- Do **not** change the default backend or WebContentsView hide/throttle/destroy semantics without controlled multi-account evidence and an explicit policy decision.

## Session contract

- Use branded helpers: `asAccountIndex()`, `toPartition()`, and `asWebContentsId()`.
- Account partitions are `persist:account-N`; do not switch to in-memory partitions.
- `clearAccountSession()` (`forgetAccountData.ts`) is the only way to sign an account out: storage, then cache, by partition, so it also works for a parked account. Forget and "Reset and Relaunch App" share it.
- Never interrupt Google auth pages with `loadURL`; check `isGoogleAuthUrl()` first.
- Preserve account 0 and bootstrap accounts during dehydration.
- `isFinishedSignIn` (`src/shared/urlValidators.ts`) decides when a sign-in is over: a main-frame `did-navigate` to any Chat address with a status from 200 to 399. `bootstrapWatcher.ts` and `deepLinkHandler.ts` share it. Use the address and status from the event, because `getURL()` already shows the target of a failed load.
- `watchSignIn` (`bootstrapWatcher.ts`) covers every account page until it shows Chat: account 0, accounts restored at launch or from parking, and accounts created for a link. `bootstrapPromotion.ts` starts it for each new page, and again when a page leaves Chat for another web page, because the session has ended then. `isSignInPending` tells whether that is still to come. `deepLinkHandler.ts` then holds a link back on any web page outside Chat, because a company login page or the landing page beside a login popup belongs to the login too.
- After a login in a popup, `bootstrapWatcher.ts` loads Chat in the account's own page, whichever account it is, and destroys the popup only if `loadAccountURL` returned true.

## Hydration / navigation ownership

- Live `windowWrapper` factory calls `loadURL(url)` on create. That factory is the **sole** restored-navigation owner for BrowserWindow hydration _of the snapshot URL_.
- `hydrateAccount` must pass the snapshot URL into the factory and restore bounds/maximized state only — it must **not** call a second `loadURL`. Full screen waits for the first `focus` of the new window (`enlargeOn` in `accountWindowsStore.ts`), because macOS moves the focus along; the store reports it as the state of the window until then.
- After hydrate, `routeAccountWindow` may apply a different _requested_ URL (deep link / cross-account open) unless the restored window is a bootstrap Google auth page.
- Snapshot data is factory input and presentation state, not a second navigation path inside the manager.
- Do not add fallback navigation paths or change WebContentsView hydration in the same change as BrowserWindow double-nav fixes unless the plan requires it.

## Renderer enumeration

- `enumerateAccountWebContents()` is required on both backends for performance sampling and diagnostics.
- BrowserWindow: each live account window's `webContents` (skip destroyed/dehydrated).
- WebContentsView: every live **child view** `webContents`, never host-only sampling that would hide per-account renderers.
- Entries include `accountIndex`, `webContentsId`, `osProcessId`, `backend`, and the live `webContents` reference.

## Dehydration differences

- BrowserWindow dehydration may destroy a window, but must preserve the partition/session.
- WebContentsView uses a **three-state** model: `visible` | `hidden-live` | `dehydrated-parked`.
  - Switch-away → `hidden-live` (`isDehydrated === false`).
  - `dehydrateAccount` → `dehydrated-parked` (hide + throttle; session preserved).
  - One helper reapplies: account 0 always unthrottled; visible secondary unthrottled; hidden-live and dehydrated-parked secondary throttled.
  - `isDehydrated` is **only** true for `dehydrated-parked`, never for mere switch-away.
  - Account 0 and bootstrap accounts are never parked on WCV.
  - Parking a frontmost non-0 account promotes a visible fallback (prefer account-0). Refuse to park the last visible account when no fallback exists.
- The BW idle timer and closing the main window (`closeToTray`) **never** park account-0 or an account in its first sign-in.
- Only `hide` starts the BW idle timer, never `blur`: a window can lose focus and stay in view. Each `hide` starts the full delay again, and `show` or `focus` cancels it.
- When the timer fires, it parks a window only if `isVisible()` and `isMinimized()` are both false. macOS sends `hide` for a window that another one covers, and a minimized window is only reachable through its Dock tile. This check belongs to the timer: closing the main window parks visible accounts on purpose.
- BW `dehydrateAccount` itself refuses an HTTPS page outside Chat (`isChatUrl`), which is a login, and a page with sound, which may be a call. Every refusal starts the timer again, because hiding the app sends no second `hide` for a covered window.
- The WebContentsView backend has no idle timer. Its accounts are parked only through `dehydrateAccount`, which keeps their pages.
- When the user returns to the app, `restoreParkedAccounts` (`src/main/dockActivate.ts`) hydrates every parked BW account, shows it with `showInactive()` and puts the window in use back on top. It runs on `did-become-active` (Dock, Cmd+Tab, notification click) and for a second launch. An account that fails stays parked for the next activation. A parked WCV account still has the shared window, so nothing is restored there: it returns when the user switches to it.
- Keep backend-specific behavior behind the shared manager contract whenever possible.
- BW `routeAccountWindow` hydrates only when `isDehydrated===true`. WCV does not use the router; `switchToAccount` also fronts hidden-live.

## Deferred phase / metrics hook

- `registerAppReady` **dynamic-imports** this module on `setImmediate` after the UI phase (mainBundleSize); then `warmInitialIcons` + `warmSoonDeferredIcons` + `runDeferredPhase` (icons off the critical path; account-0 window icon loads on demand in `windowWrapper`).
- `cacheWarmer.runDeferredPhase` runs deferred features, logs the perf summary, optional dev config profiling (`runDevPostDeferred`), then `notifyDeferredPhaseComplete()`.
- Metrics JSON export is **not** owned here; see `performanceFinalizer.ts`.

## Callers outside this directory

- Features (`externalLinks`, `deepLinkHandler`, `appMenu`, bootstrap promotion) must use `accountNavigation` + `focusAccount`, not host `BrowserWindow.loadURL`, under WCV.
- Content-loaded metrics in `registerAppReady` use `getAccountWebContents(0)`.
- Close-to-tray uses sparse `listAccountIndices` and never parks account-0.

## Change checklist

- If behavior is user-visible, update both backends or document why one is intentionally different.
- Keep bootstrap promotion compatible with `src/main/initializers/registerAppReady.ts` and lifecycle context storage.
- Add/update tests around auth pages, partition persistence, active account switching, dehydration, single hydration navigation, hooks reinstall after BW hydrate, WCV unthrottle/fallback, and `enumerateAccountWebContents`.
- Do not add Google Chat URL assumptions here; use validators from `src/shared/urlValidators.ts`.
