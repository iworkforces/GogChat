# Main Features Guide

**Parent:** `../AGENTS.md`

Features are self-contained startup/runtime units registered through initializer specs. This directory holds the feature implementations; startup order lives outside this directory.

## Contract

- Export focused `init`/setup functions consumed by specs in `src/main/initializers/`.
- Keep feature modules independent. Feature-to-feature imports are forbidden except `menuActionRegistry.ts`.
- Do not reintroduce runtime feature registration.
- Do not hand-edit `src/main/generated/featurePlan.ts`.
- Keep feature names aligned with spec IDs and generated plan output.
- `FeatureSpec.ipcChannels` is documentation for `check:doc-claims` only; runtime does not enforce those lists. `platforms` and `required` are runtime.
- Pre-ready `index.ts` imports of `singleInstance` / `deepLinkHandler` are allowed (not runtime registration).
- Named `cleanupX` exports are NOT auto-wired; only `FeatureSpec.cleanup` or `registerCleanupTask`.
- Most feature files are coverage-excluded; do not claim only `cdpTelemetry` is excluded.

## Registration workflow

1. Add or update the feature implementation here.
2. Register it in one of:
   - `src/main/initializers/security.spec.ts`
   - `src/main/initializers/ui.spec.ts`
   - `src/main/initializers/deferred.spec.ts`
3. Declare dependencies explicitly with `dependencies`.
4. Run a build to regenerate `src/main/generated/featurePlan.ts`.

Known dependencies (from current specs) include `windowState -> singleInstance/deepLinkHandler/bootstrapPromotion`, `appMenu -> openAtLogin/externalLinks/appUpdates/aboutPanel`, `externalLinks -> bootstrapPromotion`, and **`cdpTelemetry -> appMenu`** (CDP after shell UI batch). `badgeIcons` and `closeToTray` have no tray dependency and do not construct a menu-bar tray.

Security phase features (no deps): `reportExceptions` (hands `errorHandler.ts` the exception dialog, packaged builds only; registers no process listener and opens no blocking dialog), `mediaPermissions` (fire-and-forget TCC; does not block the phase). Critical `userAgent` and `bootstrapPromotion` are declared in `ui.spec.ts` with `phase: 'critical'` — the phase field, not the filename, decides when they run. `bootstrapPromotion` subscribes to the pages of all accounts, so it has to run before account 0 is created. UI: `singleInstance` (restore handler), `deepLinkHandler`. Deferred also includes `aboutPanel`, `badgeIcons`, `windowState`, `openAtLogin`, `appUpdates`, `firstLaunch`, `enforceMacOSAppLocation` (body is `platformHelpers.enforceMacOSAppLocation`, not a file here), `passkeySupport`, `handleNotification`, `rendererRecovery` (three automatic reloads per account in ten minutes, see below), `contextMenu`, `inOnline`, `closeToTray`, `cdpTelemetry` (opt-in: does nothing unless `GOGCHAT_CDP_TELEMETRY` is exactly `1`; optional, `required: false`, account-0 only, 30s `Performance.getMetrics`, detaches if DevTools takes the debugger, kill switch `disableCdpTelemetry` also applies). `listenerCleanup.test.ts` is an orphan helper test with no `listenerCleanup.ts`.

### About + Check for Updates (since v3.19.0; current product v3.21.4)

- **`aboutPanel`**: deferred `FeatureSpec` whose init side-effect-imports the module (registers `aboutPanel` menu action). Platform-native BrowserWindow: sandboxed `data:` HTML, CSP `script-src 'none'`, solid canvas `#0d1117`, macOS `hiddenInset`, brand aurora (About-tier) behind `resources/icons/normal/scalable.svg`, hide-cached (Esc / traffic lights). Help opens via registry — not `app.showAboutPanel()`.
- **`appUpdates`**: background and manual checks share one session gate and the validated GitHub release pipeline (`net.fetch` with `cache: 'no-store'` and `credentials: 'omit'`, `AbortSignal.timeout(10_000)` over headers and body, `selectFirstStableGithubRelease`, `isVersionNewer`). The list is parsed from `unknown` (`parseStableGithubRelease`): first entry with a non-empty tag, `draft === false`, `prerelease === false`, and `html_url` exactly `https://github.com/<fetched-owner>/<repo>/releases/tag/<tag>` (one tag segment, the tag text or its `encodeURIComponent` form; no userinfo, query, hash, encoded slash, or encoded dot-segment; `www.github.com` is stored as `github.com`). Download checks that shape again before `validateExternalURL`. The gate is taken before `beginUpdateDialogSession()` and held through Download, then released in `finally`. A scheduled tick that finds the gate held skips. Every click on Check For Updates ends with an update window in front. `checkForUpdatesManual` first calls `raiseUpdateWindow()`, so an open window comes to the front as it is, without a request. A click during a manual check that still shows its own window does nothing more. A click during a background session, or during a manual check whose window the user has closed, waits without `beginUpdateDialogSession` or `presentUpdateDialog`, and further clicks join it. If the background session shows its prompt, that prompt is the answer; if the session ends without one, a single manual check runs. Background checks run from a tracked `createTrackedTimeout` at 5s (`appUpdates-initial-check`) and `createTrackedInterval` every 24h (`appUpdates-daily-check`). When an automatic check gets no readable answer (no network, the ten second limit, an error status, or a body that is not a JSON list), it is repeated after 5 minutes, 30 minutes and 2 hours (`appUpdates-retry`), and then the next daily check starts over. Each attempt logs one line and reads the preference, the snooze and the shutdown latch again; any of them, or another running check, ends the series. A waiting retry does not hold the gate. An answer to any check, automatic or manual, drops it. A later `appUpdates()` start cancels the pending initial timeout, the previous daily interval and a waiting retry. Each tick re-reads `app.autoCheckForUpdates`. The background path is packaged-only unless `TESTING=true`. It latches on `before-quit` and on the `appUpdates-suppress-prompts` cleanup task, and presents nothing after that latch. The `before-quit` listener is untracked so resource cleanup does not remove it before an in-flight check observes the latch. It discards an in-flight result if the preference was turned off or shutdown latched during the fetch. It opens no checking, up-to-date, or error window, and does not reject. It prompts only when that first stable entry is newer than `app.getVersion()`, then Download opens only that entry's `html_url` via `validateExternalURL` + `shellWrapper`. Failures are logged through `sanitizeLogError` or a static message, never the raw error. Manual **Help → Check For Updates** still runs `checkForUpdatesManual()` → `utils/platform/updateWindow.ts` (checking → result). Timeout, HTTP failure, missing repo metadata, and **no stable release** are manual error dialogs — never “up to date”. Only a fetched stable tag that is not newer than the installed version is “up to date”. Unpackaged manual checks get an explain-only dialog unless `TESTING=true`. That seam also installs `__gogchatCheckForUpdatesManual`, `__gogchatRunBackgroundUpdateCheck`, and `__gogchatSetAutoCheckForUpdates`. `__gogchatBackgroundCheckScheduledAt` is `Date.now()` when the 5s timeout is armed. `electron-update-notifier` is not imported. Checking-phase `loadURL` is deadline-bounded (`UPDATE_CHECKING_LOAD_TIMEOUT_MS`).
- Force-destroy both dialogs from `initializers/singletonDestroyers.ts` on shutdown (`destroyAboutWindow` / `destroyUpdateWindow`).

## Multi-account feature attach

- `externalLinks` subscribes to `accountWebContentsHooks` and installs open/will-navigate guards on **each** account WebContents (backfill on subscribe). `installExternalLinkGuards(webContents, accountIndex, hostWindow)` takes the sending account from that hook, never from the host window, which under WebContentsView only knows the account shown last. Cleanup must unsubscribe hooks.
- A Chat link stays in the account whose page opened it, for new windows and for navigation inside the page, whatever number its path carries: every account signs in within its own partition. One exception: account 0 sends a `/u/N/` link with N of 1 or higher to app account N and creates a missing one as bootstrap, because that is how accounts are added.
- That exception and deep links (`deepLinkHandler`, which goes by the URL alone) use URL `/u/N/`, `focusAccount` (hydrate) **then** `loadAccountURL` / `getAccountURL` — never host-window `loadURL` under WebContentsView. Dehydrated BrowserWindow accounts are `hasAccount=true` with no live WebContents until focus.
- `closeToTray` / sparse dehydrate use `listAccountIndices()` and skip account-0.
- `rendererRecovery` attaches to every account page through `accountWebContentsHooks`, not through `attachHealthMonitoring`, which the WebContentsView backend never calls. A page whose process is gone (any reason except `clean-exit`) gets `reload()` after 0, 5 and 30 seconds, at most three times per account in a rolling ten-minute window. The count is kept by account index, so a successful load, parking or a new page does not reset it. After that, and for an `unresponsive` page, it asks with an asynchronous prompt on the account's window. The prompt waits until the account is on screen, under WebContentsView also until its view is in front. A frozen page is ended only on request, and that end is not counted.

## Menu actions

- `menuActionRegistry.ts` is the allowed decoupling point between features and menus.
- Features such as `aboutPanel`, `checkForUpdates` (`appUpdates`), `openAtLogin`, `externalLinks`, and `deepLinkHandler` self-register menu actions at module load time.
- Consumers retrieve actions with `getMenuAction()` rather than importing feature modules directly.
- A Preferences click writes its setting through `trySave` / `saveSwitch` in `appMenu.ts`, before it changes anything live. An exception in a menu click ends the app, so a failed write is logged by the setting's name and the menu is rebuilt from what is stored. `openAtLogin` logs a login item that cannot be read or changed at startup and carries on.

## Notifications

- `handleNotification.ts` shows Electron (OS) notifications for validated `NOTIFICATION_SHOW` IPC payloads via `nativeNotification.showNativeNotification` (source `bridge`).
- Click focus uses `notificationFocus.focusNotificationSource` → `IAccountWindowManager.focusAccount` when the IPC sender maps to an account (BW + WCV); otherwise `BrowserWindow.fromWebContents` / feature main window.
- Unread-delta opt-in banners live in `badgeHelpers` (source `unread-delta`) and are suppressed for `TIMING.NOTIFICATION_BRIDGE_COOLDOWN_MS` after a bridge show; also suppress only when host focused **and** `isAccountVisible` for that account.
- Permission request UX lives in `utils/security/notificationAccess.ts`. Call sites: `windowWrapper` (account 0 only) and the WCV host, on the window's **first `show`**, with `{ parentWindow }` (first-run Enable / System Settings / Not Now dialog, then silent OS probe).
- Preferences menu (`appMenu.ts`): **Notification Settings…**, **Notify on Unread Badge Increase**, and **Account Labels** (custom notification subtitles).

## Feature boundaries

- Security features must be ready before network use.
- UI features may assume account bootstrap/context store exists.
- Deferred features must tolerate late execution and app shutdown races.
- `inOnline` `CHECK_IF_ONLINE` / `ONLINE_STATUS` is attempt-aware: each payload carries `attemptId`. Keep one abortable probe per sender, identified by a monotonic `generation` (not the renderer-supplied id). A newer same-sender request aborts and replaces the older probe. Different senders stay independent. Abort on sender `destroyed` and in `cleanupConnectivityHandler`. Superseded or cleanup-aborted probes must not reply; a final liveness check covers the remaining send race. After supersession, coalesce `generate_204` starts to `ONLINE_FETCH_MIN_INTERVAL_MS` per sender. Do not add a `defineIPC` `rateLimit` or a shutdown stage for this. The probe settles as `online` (`response.ok` only), `http-error` (status 300-599), `network-error`, `timeout` (its own 5,000 ms deadline, which wins a race with a late response), or an internal `cancelled` that is never sent. Only the offline page asks for a check; no check runs at startup, and none replaces a page. The probe uses `net.fetch`, never the global `fetch`, which ignores the system proxy; `credentials: 'omit'` keeps the default session's cookies out and `cache: 'no-store'` keeps cached answers out. `net.fetch` rejects with other error names than Node, so map outcomes by the signal that fired. Errors are logged as category only, never message text.
- A failed load opens the offline page, in every account, on both backends and at any time. `onFailedAccountLoad` (`src/main/utils/account/failedLoads.ts`) is part of the startup bundle and listens before account 0 exists. It remembers a main-frame `did-fail-load` with a network error code, forgets it when another main-frame navigation starts or commits, and reports it on `did-stop-loading`. Subframes, `ERR_ABORTED`, HTTP error pages, certificate errors and local pages never count. `registerAppReady.ts` then imports `showOfflinePage` from `inOnline.ts` on demand. `accountNavigation.ts` refuses to replace a Google sign-in page, so a failed one stays. The address ends in `#<failures in a row>`: main adds one for each failed load, the page one for each failed automatic check, and another page that loads to the end resets it. A page that breaks off after its first part does not, and a parked account that returns on the offline page goes on from its number. All accounts share one notification; a click focuses an affected account, and it closes when the last account is back.
- Use utility modules for shared mechanics; do not create hidden feature coupling.
- Do not write startup performance JSON from feature code. Metrics finalization lives in `utils/lifecycle/performanceFinalizer.ts`.
- Speculative optimizations (unread, CDP sampling, timers, split chunks, preconnect) stay measure-first: see `scripts/performance-candidate-benchmark.js` and `docs/plans/performance-remediation.md`.

## Gotchas

- Badge IPC/dock logic lives in `src/main/utils/platform/badgeHelpers.ts` (`setupBadgeHandlers`); `badgeIcon.ts` is only the thin feature lifecycle wrapper.
- Feature config/types live under `src/main/utils/lifecycle/` (`featureConfigTypes.ts`, not an `initializerTypes` module).
- Custom certificate pinning feature modules are gone; do not re-add a security-phase cert pin feature without an explicit security plan. Chromium remains the trust authority.
- Google Chat webview/CSP history is documented in `docs/windowWrapper-history.md`; current `windowWrapper` uses `webSecurity: true` — do not change CSP/webSecurity behavior casually.
