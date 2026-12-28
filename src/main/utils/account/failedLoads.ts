/**
 * Reports account pages that could not be loaded for a network reason.
 *
 * This is part of the startup bundle, because it has to listen before account 0 is created. The
 * caller decides what takes the place of the page and loads that code on demand.
 */

import type { WebContents } from 'electron';
import type { AccountIndex } from '../../../shared/types/branded.js';
import { onAccountWebContentsCreated } from './accountWebContentsHooks.js';

/**
 * Chromium's codes for a server that could not be reached or a connection that broke. Cancelled
 * and blocked requests, redirect loops and everything about certificates are missing on purpose.
 */
const NETWORK_ERRORS = new Set([
  -7, // TIMED_OUT
  -15, // SOCKET_NOT_CONNECTED
  -21, // NETWORK_CHANGED
  -100, // CONNECTION_CLOSED
  -101, // CONNECTION_RESET
  -102, // CONNECTION_REFUSED
  -103, // CONNECTION_ABORTED
  -104, // CONNECTION_FAILED
  -105, // NAME_NOT_RESOLVED
  -106, // INTERNET_DISCONNECTED
  -107, // SSL_PROTOCOL_ERROR: the answer was no TLS at all, as from a hotel login page
  -108, // ADDRESS_INVALID
  -109, // ADDRESS_UNREACHABLE
  -111, // TUNNEL_CONNECTION_FAILED
  -118, // CONNECTION_TIMED_OUT
  -120, // SOCKS_CONNECTION_FAILED
  -121, // SOCKS_CONNECTION_HOST_UNREACHABLE
  -130, // PROXY_CONNECTION_FAILED
  -131, // MANDATORY_PROXY_CONFIGURATION_FAILED
  -137, // NAME_RESOLUTION_FAILED
  -138, // NETWORK_ACCESS_DENIED
  -186, // PROXY_UNABLE_TO_CONNECT_TO_DESTINATION
  -324, // EMPTY_RESPONSE
  -331, // NETWORK_IO_SUSPENDED
  -337, // HTTP2_PROTOCOL_ERROR
  -352, // HTTP2_PING_FAILED
  -354, // CONTENT_LENGTH_MISMATCH
  -355, // INCOMPLETE_CHUNKED_ENCODING
  -356, // QUIC_PROTOCOL_ERROR
  -358, // QUIC_HANDSHAKE_FAILED
]);

/** The block from 800 to 899 is about name resolution only. */
const isNetworkError = (code: number): boolean =>
  NETWORK_ERRORS.has(code) || (code <= -800 && code > -900);

export interface FailedLoad {
  accountIndex: AccountIndex;
  webContents: WebContents;
  /** False once the page has moved on, or its account was parked, removed or closed. */
  isCurrent: () => boolean;
}

/**
 * Call `listener` when loading has ended with a failed page, on both backends and for every
 * account. Returns a function that removes all listeners.
 */
export function onFailedAccountLoad(listener: (load: FailedLoad) => void): () => void {
  return onAccountWebContentsCreated(({ accountIndex, webContents }) => {
    let failure: { reported: boolean } | null = null;

    const forget = (): void => {
      failure = null;
    };
    const onStart = (details: { isMainFrame: boolean; isSameDocument: boolean }): void => {
      if (details.isMainFrame && !details.isSameDocument) forget();
    };
    const onFail = (
      _event: unknown,
      code: number,
      _description: string,
      url: string,
      isMainFrame: boolean
    ): void => {
      if (isMainFrame && isNetworkError(code) && /^https?:/i.test(url)) {
        failure = { reported: false };
      }
    };
    const onStop = (): void => {
      const current = failure;
      if (!current || current.reported) return;
      current.reported = true;
      listener({
        accountIndex,
        webContents,
        isCurrent: () => failure === current && !webContents.isDestroyed(),
      });
    };

    webContents.on('did-start-navigation', onStart);
    webContents.on('did-navigate', forget);
    webContents.on('did-fail-load', onFail);
    webContents.on('did-stop-loading', onStop);
    return () => {
      forget();
      webContents.removeListener('did-start-navigation', onStart);
      webContents.removeListener('did-navigate', forget);
      webContents.removeListener('did-fail-load', onFail);
      webContents.removeListener('did-stop-loading', onStop);
    };
  });
}
