# Config Utilities Guide

**Parent:** `../AGENTS.md`

This directory owns typed electron-store access and read-through caching for app config. Config schema is packaging-arch independent.

## Boundaries

- Shared config shape lives in `src/shared/types/config.ts`.
- Main-process schema and defaults live in `configSchema.ts` (imported by `src/main/config.ts`).
- The store singleton and the `configGet` / `configSet` accessors live in `src/main/config.ts`.
- `openSettings.ts` picks the key that opens the saved settings. When none does, it decides between a new pair and a temporary store for this session. Its module comment holds the decision table.
- `rekeyConfigStore.ts` holds the one-time migration to the SafeStorage key and settles an interrupted one. Recovery decides by opening files with keys; `rekey.step` is only a hint. A new step must leave a state that `rekeyConfigStore.test.ts` ("a migration interrupted at any step") can start from, and a new side file belongs in `LEFTOVER_PATTERN`.
- With a temporary store, `isSessionOnlyStore()` (`src/main/config.ts`) is true and every value is a default. Check it before a setting changes something outside the app, as `openAtLogin.ts` does for the login item.
- Cache helpers here (`configCache.ts`) are for normal app config only.
- SafeStorage-backed security flags live in `src/main/utils/security/secureFlags.ts`, not config.

## Notable keys (`app.*`)

| Key                                                                             | Default                 | Meaning                                                                                                 |
| ------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------- |
| `notificationPermissionRequested`                                               | `false`                 | First-run request completed (Enable / System Settings, and/or probe `show`); not live OS grant status   |
| `unreadDeltaNotifications`                                                      | `false`                 | Opt-in badge-increase OS banners (Preferences toggle is shipped; default remains false)                 |
| `accountLabels`                                                                 | `{}`                    | Optional per-account subtitle strings for multi-account banners                                         |
| `useWebContentsView`                                                            | `false`                 | Opt-in WebContentsView account backend (BrowserWindow remains default; no flip without matrix evidence) |
| `autoCheckForUpdates` / `autoLaunchAtLogin`                                     | `true`                  | Background update check; open-at-login                                                                  |
| `startHidden` / `hideMenuBar` / `disableSpellChecker` / `suppressPasskeyDialog` | `false`                 | UX flags                                                                                                |
| `memory.dehydrationThresholdMs`                                                 | schema number           | Clamp 60s–600s is in `accountWindowManager` at construct (restart to apply)                             |
| `memory.v8HeapCapMB`                                                            | schema only             | **Not** read at startup. Heap cap is `GOGCHAT_V8_HEAP_CAP_MB` / default 512 before `app.ready`          |
| `memory.diskCacheMaxMB`                                                         | schema only             | Documented, not yet enforced                                                                            |

## Cache behavior

- Config cache has no TTL.
- Invalidate on explicit set/delete/clear operations.
- Do not add runtime file watchers for config changes.
- Keep defaults aligned with schema and shared types.

## Change workflow

1. Add the field to shared `AppConfig` (`src/shared/types/config.ts`).
2. Add schema validation and defaults in `configSchema.ts`.
3. Ensure `src/main/config.ts` still exports typed accessors if needed (usually `configGet`/`configSet` suffice).
4. Update tests for schema, defaults, and cache invalidation.

## Performance note

Config store init markers (`store-init-start` / `store-init-end`) may feed warn-only budget extractors. Do not gate CI on store init until a stable baseline exists. Optional config profiling remains behind `ENABLE_CONFIG_PROFILING` and must not write startup metrics JSON.

## Anti-patterns

- No security kill switches in config.
- No untyped key access from feature code.
- No implicit config migration hidden in a getter.
- No `clearInvalidConfig` on a settings store: it writes defaults over settings whose key is only unavailable. Rename a damaged file instead of deleting it.
