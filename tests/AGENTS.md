# Tests Guide

**Parent:** `../AGENTS.md`

Tests cover unit, integration, e2e, performance, and packaging-contract behavior for an Electron app. Use `bun` commands only.

## Commands

```bash
bun run test
bun run test:run
bun run test:coverage
bun run typecheck
bun run build:prod
bun run check:doc-claims
```

## Test tiers

- Unit: Vitest, colocated `*.test.ts` and `scripts/**/*.test.js` (included by `vitest.config.ts`).
- Integration/e2e/performance: Playwright/Electron helpers under `tests/`. `*.spec.ts` under `initializers/` are **feature-plan input**, not tests.
- Playwright config: `testDir: './tests'`, `workers: 1`, timeout 60000 (e2e project 120000 for cold macos CI document load), retries 0, four isolated projects — `e2e`, `integration`, `performance`, `preload-artifact`. Contract: `scripts/playwright-config.test.js`. `preload-artifact` executes `tests/artifact/preload/preload-entry.test.ts` against built `lib/preload/index.js`.
- Coverage (`vitest.config.ts`): 94/92/94/94 on `src/**/*.ts` only. Includes remediates seams (`src/preload/**` except `overrideNotifications.ts`, `registerAppReady.ts`, `inOnline.ts`, `appUpdates.ts`, `defineIPC.ts`). CDP product files and `src/main/generated/**` stay excluded.
- Evidence classes (source-unit, built-CJS execution, packaged-presence, packaged-runtime, headless, workflow) are defined in root `AGENTS.md`. Do not substitute one for another.
- `tests/helpers/accountRoutingConformance.ts` is Vitest-only (imported by colocated account manager tests); Playwright integration has its own `account-routing-conformance.test.ts`.

## Electron test helpers

- Import fixtures from `tests/helpers/electron-test.ts`, not directly from `@playwright/test`.
- The fixture's default `appPath` is the project root, so a test without options gets the app that a user starts: the name `GogChat`, the version from `package.json` and `window.gogchat` on the local test page. Do not pass `lib/main/index.js`: Electron then takes `lib/main` for the app folder, calls itself Electron and finds no preload script. Pass another path only when the suite brings its own start script (`tests/integration/bounded-shutdown.test.ts` imports the built main file from its script, `tests/artifact/preload/preload-entry.test.ts` runs a small main script of its own).
- Use `tests/mocks/electron.ts` for Electron mocks, and `tests/mocks/safeStorage.ts` for a `safeStorage` with a switchable Keychain.
- Reset with `electronMock.reset()` and `vi.clearAllMocks()` between cases.
- Keep `tests/polyfill-crypto.cjs` loaded for crypto-dependent unit tests.
- Electron 44 evaluate is ESM: do not call `require()` or `import()` inside `electronApp.evaluate`. Use `BrowserWindow` APIs, `evaluateWithRequire` (binds CJS `require` via `process.getBuiltinModule`), or `TESTING` hooks such as `__gogchatGetAccountWindowManager`. Await `__gogchatLoadAccountViewBackend()` before `__gogchatCreateAccountViewManager` on a default-backend launch: the view module is not loaded there. `Page.isVisible()` needs a selector — `isMainWindowVisible()`. Skip authenticated Chat UI when no session exists. Do not wait for `networkidle`: Chat keeps sockets open. Do not assert exact `setSize` pixels on macOS CI; product mins are 480×570. Shared-fixture force-show is best-effort (`showMainWindowBestEffort`). Playwright `evaluate` can throw `Resulting promise was garbage collected` after many sequential launches — wrap with `wrapEvaluateWithGcRetry` and do not fail the fixture for a single GC. Do not `await evaluate(app.quit())` — race the child `exit` event. A test that quits the app to start the same profile again uses `quitApp` (`tests/helpers/profileRestart.ts`): it fails when the app needs more than 15 seconds, exits with a code other than 0 or dies from a signal, and it cleans up in every case. Bound `sendIPCFromMain` and never `await app.close()` without `closeElectronApp`. After `app.quit()`, `app.process()` throws `reading '_object'`; `peekElectronChildProcess` / `closeElectronApp` must swallow that. Never await unbounded `app.close()` in fixture teardown — race it (`ELECTRON_CLOSE_TIMEOUT_MS`) and `SIGKILL` a leftover child. After SIGKILL wait for `exitCode` (do not treat `killed` as gone). Launch via `launchElectronAppWithWindow` (bounded `firstWindow`, one retry, unique userData). It prints the error of a first attempt when the second one succeeds, so look for `launch needed a retry` in the output when launches get less reliable. A suite that starts Electron itself takes its arguments from `launchArgs`: they switch off the macOS prompt about reopening windows, which otherwise blocks some launches before `app-ready`. Do not call bare `app.firstWindow()`. Default launches set `GOGCHAT_TEST_APP_URL` to `tests/fixtures/electron-harness.html`; `environment.resolveAppUrl` honors that only when `TESTING=true` and only for `file:` / loopback `http:`. Opt into Chat with `GOGCHAT_TEST_APP_URL=''`.
- Every app launch needs its own `HOME`. The app runs as GogChat, so with the developer's `HOME` it writes about 200 lines per launch into `~/Library/Logs/GogChat/main.log` (1 MB plus one old file) and pushes out the log of the installed app. `launchElectronAppWithWindow` and `relaunchProfile` set `HOME` to `<profile>/home` through `createProfileHome` (`scripts/profile-home.js`); a suite that starts Electron itself does the same with its `--user-data-dir`, so a restart on one profile finds the same home. On macOS that home holds a link `Library/Keychains` to the real folder: macOS finds the login keychain below `HOME`, and without the link it opens a blocking prompt while `safeStorage` never answers. Delete the profiles at the end (`removeLaunchProfiles`, or a recursive `rm`): that removes the log and the link, not the keychain.
- Message handlers, menu, link guards and close handling belong to the deferred phase. Await `waitForAllFeatures(app)` before a case uses them. `dockBadge(app)` reads the text on the Dock icon, and `launchAgain(profileDir)` (`tests/helpers/profileRestart.ts`) starts a second process that has to hand over to the running app and end by itself.
- `GOGCHAT_TEST_HANG_SHUTDOWN` is opt-in via `test.use({ extraElectronEnv: { GOGCHAT_TEST_HANG_SHUTDOWN: 'feature' } })`. The default Electron fixture strips that env so other integration files cannot inherit a hung shutdown.
- Check the result that the title names: the Dock badge, the answer of `__gogchatGetAccountWindowManager`, the handler calls that `__gogchatIPCPerformance` has recorded, a second process. “The window still exists” proves nothing. Switch the product code off once and watch the case fail before you commit it.
- A missing bridge, a missing hook or a rejected `evaluate` fails the test. Write no `if (window.gogchat)` and no `catch` that calls `test.skip`. Only a case that needs a signed-in Google account is skipped without one.
- Serve pages of Google and other sites from inside the app (`session.fromPartition('persist:account-0').protocol.handle('https', …)`), and replace `shell.openExternal` before a case follows an external link.

## What to test

- Startup/spec changes: generated feature plan and phase ordering. App-ready orchestration: `src/main/initializers/registerAppReady.test.ts` (preconnect before account-0, account WC load markers, UI before deferred).
- IPC changes: validation, rate limiting, dedup behavior, success and failure paths.
- Account changes: partition persistence, auth-page protection, switching, dehydration, single hydration navigation, `enumerateAccountWebContents` (both backends), sparse `listAccountIndices` / `hasAccount` (includes dehydrated), WCV three-state, hooks re-fire on BW dehydrate→hydrate, WC-first `loadAccountURL` (never WCV host loadURL).
- Preload/offline changes: failed online replies (`http-error`, `network-error`, `timeout`) produce zero reloads and a distinct DOM `detail`/page message; an `online` reply for the current `attemptId` produces one app-URL replace; older/unknown ids, malformed payloads, and post-timeout replies are ignored; bridge cleanup on unload. `tests/integration/offline-retry.test.ts` records its stubbed-fetch cases separately from the informational real-network attachment.
- Security changes: URL validation (including `validateNotificationIconURL`), shell wrapper usage, CSP exceptions, media TCC, empty/unknown-only `mediaTypes` deny, requesting-origin trust (no embeddingOrigin allow), notification permission (`notificationAccess` first-run dialog + probe, CI skip, flag only on `show`), and no custom `certificate-error` listeners after security phase init.
- Notification presentation: `nativeNotification`, `notificationFocus`, `accountNotificationIdentity`, `accountLabelStore`, bridge vs unread-delta sources, multi-account subtitle/tag namespacing, unread-delta suppress only when host focused **and** `isAccountVisible`.
- Window reveal: `tests/integration/startup-reveal.test.ts` launches the built app without a forced `show()`, on both backends. `shows every account window` uses a page that fails to load; `shows nothing on a hidden launch` covers `app.startHidden` and `--hidden`, a kept maximized state, a Dock click, and a second launch.
- Update checks: `src/main/features/appUpdates.test.ts` covers the pure stable-release parser, manual 10s hung-fetch abort, the shared session gate, and background silence (prerelease-first, draft-only, out-of-order lists, bad `html_url`, timeout, HTTP failure, preference, shutdown, concurrent manual). Surface: `tests/integration/manual-update.test.ts` and `tests/integration/background-update.test.ts` launch Electron (temp `user-data-dir`) so `electronApp.evaluate` can replace main-process `net.fetch` with `tests/helpers/githubReleaseFixtures.ts`. The background test lets the real 5s timer fire once, then uses the `TESTING` hook for failure fixtures. `tests/integration/system-proxy.test.ts` leaves `net.fetch` alone and sends the connectivity and update requests to a local `CONNECT` proxy that is the default session's only route. Close the app with `closeElectronApp` (never unbounded `app.close()`) and remove that temp userData in `finally`.
- Performance suite (`tests/performance/performance-regression.test.ts`): it measures the running app on the local page. Five reloads of account 0 must leave no listener on its page or on `ipcMain`, no timer and no more than 50 MB of heap in the main process. 100 unread counts must reach main at 50 ms on average and 250 ms at most per Playwright round trip, which is not a product IPC budget. The startup markers must exist in order, and `lib/main/index.js` plus `lib/preload/index.js` must stay below 1 MB. Only the idle CPU case is skipped on CI. Startup time belongs to `scripts/headless-startup.js` and `scripts/check-perf-budget.js`: add no time limit for launch, paint or page load here, and compare no constants of the test with each other.
- Timing tests in `configProfiler.test.ts` and `performanceMonitor.test.ts` must stay on mocked clocks; do not reintroduce `Date.now()` busy-waits or `<N ms` wall-clock assertions.
- Performance / packaging contracts (TDD): finalizer complete+valid only; headless invalid runs retained (no medians from incomplete sets); missing gated metric → FAIL; warn-only → SKIP/WARN; MB once; package closure + candidate `NO CHANGE`; claim validators reject overclaim. Packaging contracts live with the scripts (`package-scaffold`, `release-workflow`, mac/Windows artifact+signing tests).

## Live harnesses (not Vitest)

```bash
bun run build:prod
GOGCHAT_PERF_RUNS=5 HEADLESS_TIMEOUT_MS=90000 node scripts/headless-startup.js
node scripts/check-perf-budget.js performance-metrics.json
bun scripts/verify-packaged-dependency-closure.js
bun scripts/account-backend-benchmark.js --verify-contract
bun scripts/release-auth-readiness-benchmark.js --record-blocked
# Local dual-arch package smoke (unsigned when credentials absent):
bun run package:mac:x64
bun run package:mac:arm64
bun run package:mac:artifacts
```

CI remains unauthenticated. Authenticated first-interaction is credential-isolated; without credentials expect `[blocked: credentials unavailable]`.

PR Check sequence lives in `scripts/AGENTS.md`. Default `bun run test` is Vitest only. Electron Playwright cases need a production build first and import from `tests/helpers/electron-test.ts`.

## Anti-patterns

- Do not delete failing tests to pass.
- Do not bypass app helpers with raw Playwright fixtures in Electron tests.
- Do not hardcode generated feature-plan output when a spec-level assertion works.
- Do not make e2e tests order-dependent; workers are one today but tests should remain isolated.
- Do not invent measured medians or claim backend winners without valid benchmark cells.
- Do not treat package-byte reductions as startup improvements in assertions or fixtures.
- Do not accept a single macOS DMG as a complete release set. Publish gate is both mac DMGs + both Windows NSIS + four matching unsigned sidecars (`verify-release-artifacts.test.js`). Sidecars are not packaged-runtime proof.
