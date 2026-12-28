import type { StoreType, StoreKeyPaths } from '../shared/types/config.js';
import Store from 'electron-store';
import log from 'electron-log';
import { getPackageInfo } from './utils/platform/packageInfo.js';
import { ConfigError } from './utils/lifecycle/errors.js';
import { describeError } from '../shared/logSanitizer.js';
import { asType, asUnsafe } from '../shared/typeUtils.js';

/**
 * Initialize encrypted store
 * All configuration data is encrypted at rest using AES-256-CBC
 */
let storeInstance: Store<StoreType> | null = null;
let sessionOnly = false;

/**
 * Initialize the electron-store instance.
 *
 * openSettings picks the key, repairs or starts the migration to SafeStorage,
 * and falls back to a temporary store. The store is opened without
 * `clearInvalidConfig`: that option writes defaults over settings whose key
 * is only unavailable. `cache` keeps the parsed file in memory until the next
 * write; the values it returns are frozen.
 */
export async function initializeStore(): Promise<Store<StoreType>> {
  if (storeInstance) {
    return storeInstance;
  }

  const { schema, CACHE_VERSION } = await import('./utils/config/configSchema.js');
  const { openSettings } = await import('./utils/config/openSettings.js');
  const opened = await openSettings(
    (cwd, encryptionKey) => new Store<StoreType>({ cwd, schema, encryptionKey, cache: true })
  );

  validateAndUpdateCacheVersion(opened.store, CACHE_VERSION);

  sessionOnly = opened.sessionOnly;
  storeInstance = opened.store;
  return storeInstance;
}

/**
 * Record the cache version and app version that last used the settings.
 */
function validateAndUpdateCacheVersion(store: Store<StoreType>, cacheVersion: string): void {
  try {
    const meta = store.get('_meta');
    const currentAppVersion = getPackageInfo().version;
    const storedCacheVersion = meta?.cacheVersion;
    const storedAppVersion = meta?.lastAppVersion;

    // Check if cache version or app version changed
    const cacheVersionChanged = storedCacheVersion !== cacheVersion;
    const appVersionChanged = storedAppVersion !== currentAppVersion;

    if (cacheVersionChanged || appVersionChanged) {
      log.info(
        `[Config] Cache invalidation triggered - Cache version: ${storedCacheVersion} → ${cacheVersion}, App version: ${storedAppVersion} → ${currentAppVersion}`
      );

      // Update metadata
      store.set('_meta', {
        cacheVersion,
        lastAppVersion: currentAppVersion,
        lastUpdated: Date.now(),
      });

      log.info('[Config] Cache version and metadata updated');
    } else {
      log.debug(
        `[Config] Cache version valid (${cacheVersion}), app version: ${currentAppVersion}`
      );
    }
  } catch (error: unknown) {
    log.error('[Config] Failed to validate cache version:', describeError(error));
  }
}

/**
 * Get the store instance (synchronous)
 * WARNING: Only use this after initializeStore() has been called
 * Throws an error if store hasn't been initialized
 */
export function getStore(): Store<StoreType> {
  if (!storeInstance) {
    throw new ConfigError(
      'Store not initialized. Call initializeStore() before using the store.',
      'CONFIG_READ_FAILED'
    );
  }
  return storeInstance;
}

/** True when the saved settings could not be read. Changes to the store then end with this session. */
export function isSessionOnlyStore(): boolean {
  return sessionOnly;
}

// Create a proxy object that lazy-loads the store
// This maintains backward compatibility with existing code
const storeProxy = new Proxy(asType<Store<StoreType>>({}), {
  get(_target, prop) {
    const store = getStore();
    // Store methods are rebound immediately below; access is intentional.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- rebound via .bind(store)
    const value = store[asType<keyof typeof store>(prop)];
    // Bind methods to the actual store instance to preserve 'this' context
    if (typeof value === 'function') {
      return value.bind(store);
    }
    return value;
  },
  set(_target, prop, value) {
    return Reflect.set(getStore(), prop, value);
  },
  has(_target, prop) {
    return prop in getStore();
  },
  ownKeys(_target) {
    return Reflect.ownKeys(getStore());
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(getStore(), prop);
  },
});

/**
 * Path-typed value extractor for nested StoreType keys.
 * Resolves dot-notation paths (e.g. 'app.autoCheckForUpdates') to their value type.
 */
type PathValue<T, P extends string> = P extends `${infer K}.${infer Rest}`
  ? K extends keyof T
    ? PathValue<NonNullable<T[K]>, Rest>
    : never
  : P extends keyof T
    ? T[P]
    : never;

/**
 * Type-safe config getter. Returns the value at the given dot-notation path,
 * or undefined if not set.
 *
 * @example
 *   const val = configGet('app.autoCheckForUpdates'); // boolean | undefined
 */
export function configGet<K extends StoreKeyPaths<StoreType>>(
  key: K
): PathValue<StoreType, K> | undefined {
  // electron-store's `.get()` overload set is not generic over dot-notation paths;
  // `K extends StoreKeyPaths<StoreType>` is wider than the runtime-accepted union, so
  // the typed key collapses to `never` at the call boundary. Validation is structural
  // (StoreKeyPaths) — the cast bridges the proxy variance only.
  return asType<PathValue<StoreType, K> | undefined>(
    getStore().get(
      asUnsafe<never>(key, 'electron-store .get() overload variance vs StoreKeyPaths dot-notation')
    )
  );
}

/**
 * Type-safe config setter. Sets the value at the given dot-notation path.
 *
 * @example
 *   configSet('app.startHidden', true);
 */
export function configSet<K extends StoreKeyPaths<StoreType>>(
  key: K,
  value: PathValue<StoreType, K>
): void {
  // Same overload-variance reason as configGet: both `key` and `value` parameters of
  // electron-store's `.set()` collapse to `never` under our path-typed generic. The
  // pair of casts is intentional and bounded to this single helper.
  getStore().set(
    asUnsafe<never>(
      key,
      'electron-store .set() key overload variance vs StoreKeyPaths dot-notation'
    ),
    asUnsafe<never>(
      value,
      'electron-store .set() value overload variance vs PathValue<StoreType, K>'
    )
  );
}

export default storeProxy;
