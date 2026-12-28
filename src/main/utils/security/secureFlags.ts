/**
 * Security-critical boolean flags persisted with authenticated encryption
 * via Electron `safeStorage` (OS credential-store-backed).
 *
 * Why a dedicated helper?
 * -----------------------
 * The regular `electron-store` path is not authenticated encryption. Kill
 * switches that must not be silently flipped by on-disk tampering live here.
 *
 * Active product flag: `disableCdpTelemetry` (local CDP RUM).
 * Residual storage key: `disableCertPinning` remains in the encrypted blob
 * API for compatibility/tests only — custom certificate pinning was removed
 * and no startup path consults this flag for TLS trust (Chromium is sole
 * trust authority).
 *
 * The payload is bound to the OS credential-store entry, so tampering causes
 * decryption to fail and we fall back to the safest default (`false`).
 *
 * Storage location: `<userData>/secure-flags.enc` — a single encrypted JSON
 * blob. We intentionally do NOT mirror the value into electron-store after
 * reading, otherwise an attacker could simply edit the plaintext-MAC-less
 * mirror.
 *
 * Lifecycle: use only after `app.whenReady()`. Reads and writes run one after
 * the other, because every write replaces the whole blob. A read defaults to
 * `false` on any failure; a write rejects.
 */

import { safeStorage, app } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import log from 'electron-log';
import { writeFileAtomic } from './atomicFile.js';

const SECURE_FLAGS_FILE = 'secure-flags.enc';

interface SecureFlags {
  disableCertPinning?: boolean;
  disableCdpTelemetry?: boolean;
}

/** The last read or write that was started. Never rejects. */
let lastOperation: Promise<unknown> = Promise.resolve();

function runInOrder<T>(operation: () => Promise<T>): Promise<T> {
  const result = lastOperation.then(operation);
  lastOperation = result.catch(() => undefined);
  return result;
}

function getSecureFlagsPath(): string {
  return path.join(app.getPath('userData'), SECURE_FLAGS_FILE);
}

/**
 * Read and decrypt the secure flags blob.
 * Returns an empty object on any failure (missing file, decrypt failure,
 * malformed JSON, safeStorage unavailable).
 */
async function readSecureFlags(): Promise<SecureFlags> {
  try {
    const filePath = getSecureFlagsPath();
    if (!fs.existsSync(filePath)) {
      return {};
    }

    const decrypted = await safeStorage.decryptStringAsync(fs.readFileSync(filePath));
    const parsed: unknown = JSON.parse(decrypted.result);
    if (parsed === null || typeof parsed !== 'object') {
      return {};
    }
    if (decrypted.shouldReEncrypt) {
      await renewSecureFlags(parsed);
    }
    return parsed;
  } catch (error: unknown) {
    log.warn('[SecureFlags] Failed to read secure flags, defaulting to safe values:', error);
    return {};
  }
}

/** Encrypt and replace the secure flags blob. */
async function writeSecureFlags(flags: SecureFlags): Promise<void> {
  let encrypted: Buffer;
  try {
    encrypted = await safeStorage.encryptStringAsync(JSON.stringify(flags));
  } catch (cause: unknown) {
    throw new Error('[SecureFlags] safeStorage unavailable — cannot persist secure flag', {
      cause,
    });
  }
  writeFileAtomic(getSecureFlagsPath(), encrypted);
}

/** Encrypt the same flags again, as the OS asked. The old file stays when that fails. */
async function renewSecureFlags(flags: SecureFlags): Promise<void> {
  try {
    await writeSecureFlags(flags);
  } catch (error: unknown) {
    log.warn('[SecureFlags] Cannot encrypt the flags again, keeping the old file:', error);
  }
}

async function readFlag(name: keyof SecureFlags): Promise<boolean> {
  const flags = await runInOrder(readSecureFlags);
  return flags[name] === true;
}

function writeFlag(name: keyof SecureFlags, value: boolean): Promise<void> {
  return runInOrder(async () => writeSecureFlags({ ...(await readSecureFlags()), [name]: value }));
}

/**
 * Returns the persisted residual `disableCertPinning` flag.
 *
 * Certificate pinning was removed from the product; this key is storage/compat
 * only and is not consulted for TLS trust. Defaults to `false` (flag unset /
 * no-op) on any error, including missing file, decryption failure, or
 * unavailable safeStorage.
 */
export function getDisableCertPinning(): Promise<boolean> {
  return readFlag('disableCertPinning');
}

/**
 * Persist the `disableCertPinning` flag using authenticated encryption.
 * Rejects if the flag cannot be encrypted or written.
 */
export function setDisableCertPinning(value: boolean): Promise<void> {
  return writeFlag('disableCertPinning', value);
}

/**
 * Returns the persisted `disableCdpTelemetry` flag.
 *
 * Defaults to `false` (telemetry enabled). When set to `true`, the CDP
 * telemetry feature becomes a no-op — useful as a privacy/perf kill switch
 * without rebuilding the app. Stored alongside other secure flags so it
 * cannot be silently flipped via tampering with the plaintext-MAC-less
 * electron-store mirror.
 */
export function getDisableCdpTelemetry(): Promise<boolean> {
  return readFlag('disableCdpTelemetry');
}

/**
 * Persist the `disableCdpTelemetry` flag using authenticated encryption.
 * Rejects if the flag cannot be encrypted or written.
 */
export function setDisableCdpTelemetry(value: boolean): Promise<void> {
  return writeFlag('disableCdpTelemetry', value);
}
