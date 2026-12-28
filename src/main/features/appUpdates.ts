/**
 * Update checks — silent background poll plus manual “Check for Updates…”
 * via the native aurora update window. Both modes share one session gate and
 * the validated GitHub release pipeline.
 */

import { app, net, powerMonitor } from 'electron';
import log from 'electron-log';
import { sanitizeLogError } from '../../shared/logSanitizer.js';
import { configGet, configSet } from '../config.js';
import {
  addTrackedListener,
  cancelTrackedInterval,
  cancelTrackedTimeout,
  createTrackedInterval,
  createTrackedTimeout,
  registerCleanupTask,
} from '../utils/lifecycle/resourceCleanup.js';
import { getPackageInfo } from '../utils/platform/packageInfo.js';
import {
  beginUpdateDialogSession,
  isUpdateSessionDismissed,
  presentUpdateDialog,
  raiseUpdateWindow,
} from '../utils/platform/updateWindow.js';
import { asType } from '../../shared/typeUtils.js';
import type { EventTarget } from '../utils/lifecycle/cleanupTypes.js';
import { validateExternalURL } from '../../shared/urlValidators.js';
import { openExternal } from '../utils/security/shellWrapper.js';
import { getMenuAction, registerMenuAction } from './menuActionRegistry.js';

let interval: ReturnType<typeof setInterval> | null = null;
let initialCheck: ReturnType<typeof setTimeout> | null = null;
/** Waits after the first, second and third failed attempt; the daily check starts over. */
const RETRY_DELAYS_MS = [5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];
/** The next attempt of a failed automatic check. It does not hold the session gate. */
let retryTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * One update session at a time. Taken before `beginUpdateDialogSession()` and
 * held through Download so another entry cannot clear that session's dismissal
 * flag or supersede its pending prompt. Released in `finally`.
 */
let updateSessionGate = false;
type UpdateSessionOwner = 'manual' | 'background';
let sessionOwner: UpdateSessionOwner | null = null;
/** A click on Check For Updates that waits for the running session. True lets it check now. */
let manualWaiter: ((mayCheck: boolean) => void) | null = null;
/** Latches on `before-quit` and the update cleanup task. */
let backgroundShutdown = false;

/** Length of one Preferences snooze: wall time at the click plus this. */
export const UPDATE_SNOOZE_MS = 86_400_000;
/** Largest delay `setTimeout` honors; longer waits are re-armed from the wall clock. */
export const MAX_SNOOZE_TIMER_DELAY_MS = 2_147_483_647;
/** The single tracked expiry timeout, present only while a snooze is pending. */
let snoozeTimer: ReturnType<typeof setTimeout> | null = null;
/** Deadline of the snooze whose expiry has not been consumed yet; 0 when none. */
let pendingSnoozeDeadline = 0;
/** Bumped by every persisted snooze so fetches started earlier cannot prompt. */
let snoozeEpoch = 0;
let snoozeResumeHandler: (() => void) | null = null;

function readSnoozeDeadline(): number {
  return configGet('app.updateSnoozedUntil') ?? 0;
}

function isUpdateSnoozed(): boolean {
  return readSnoozeDeadline() > Date.now();
}

/**
 * Re-read the persisted wall-clock deadline and align the one expiry timeout
 * with it. An active deadline (re)arms the timer, capped at the `setTimeout`
 * limit; one that passed since it was last seen is consumed here, and
 * `offerCheck` lets that consumption request a single nonqueued check.
 */
function reconcileSnooze(offerCheck: boolean): void {
  if (backgroundShutdown) {
    return;
  }
  if (snoozeTimer) {
    cancelTrackedTimeout(snoozeTimer);
    snoozeTimer = null;
  }
  const deadline = readSnoozeDeadline();
  const remaining = deadline - Date.now();
  if (remaining > 0) {
    pendingSnoozeDeadline = deadline;
    snoozeTimer = createTrackedTimeout(
      () => {
        snoozeTimer = null;
        reconcileSnooze(true);
      },
      Math.min(remaining, MAX_SNOOZE_TIMER_DELAY_MS),
      'appUpdates-snooze-expiry'
    );
    return;
  }
  const consumed = pendingSnoozeDeadline !== 0;
  pendingSnoozeDeadline = 0;
  if (!consumed) {
    return;
  }
  getMenuAction('refreshApplicationMenu')?.handler();
  if (offerCheck) {
    void runBackgroundUpdateCheck();
  }
}

/**
 * Persist `deadline`, then invalidate in-flight fetches and restart the expiry
 * timer. A failed write leaves the previous policy, timer, and epoch untouched.
 */
function persistSnooze(deadline: number): boolean {
  try {
    configSet('app.updateSnoozedUntil', deadline);
  } catch (err: unknown) {
    log.error('[Updates] Failed to persist update snooze:', sanitizeLogError(err));
    return false;
  }
  snoozeEpoch += 1;
  reconcileSnooze(true);
  return true;
}

/** Snooze automatic update prompts for 24 hours from now. */
export function snoozeUpdatePrompts(): boolean {
  return persistSnooze(Date.now() + UPDATE_SNOOZE_MS);
}

/** End the snooze early; an active snooze requests one nonqueued background check. */
export function resumeUpdatePrompts(): boolean {
  return persistSnooze(0);
}

function listenForSystemResume(): void {
  if (snoozeResumeHandler) {
    powerMonitor.removeListener('resume', snoozeResumeHandler);
  }
  const handler = (): void => {
    reconcileSnooze(true);
  };
  snoozeResumeHandler = handler;
  addTrackedListener(
    asType<EventTarget>(powerMonitor),
    'resume',
    handler,
    'appUpdates-snooze-resume'
  );
}

/** Test-only: release the shared session gate after a hung or aborted case. */
export function resetManualUpdateGateForTests(): void {
  releaseUpdateSession(true);
}

/** Test-only: clear the shutdown latch without touching the session gate. */
export function resetBackgroundShutdownForTests(): void {
  backgroundShutdown = false;
}

function shutdownBlocksUpdateUi(): boolean {
  return backgroundShutdown;
}

/** `answered`: this session has shown its result, so a waiting click needs no check of its own. */
function releaseUpdateSession(answered: boolean): void {
  updateSessionGate = false;
  sessionOwner = null;
  const wake = manualWaiter;
  manualWaiter = null;
  wake?.(!answered);
}

/** Deadline for the GitHub releases request, including its response body. */
export const MANUAL_UPDATE_FETCH_TIMEOUT_MS = 10_000;

export interface StableGithubRelease {
  tag_name: string;
  html_url: string;
  body?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `https://github.com/<repo>/releases/tag/<tag>` only.
 * One tag segment, equal to `tagName` or its encodeURIComponent form.
 * Rejects userinfo, query, hash, other repos, `/releases/download`, `/latest`,
 * and any tag that decodes into `/`, `\`, `.`, or `..`.
 * `www.github.com` is stored as `github.com`.
 */
function canonicalGithubReleaseTagUrl(
  value: unknown,
  repo: string,
  tagName: string
): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    return null;
  }
  if (
    tagName.length === 0 ||
    tagName === '.' ||
    tagName === '..' ||
    tagName.includes('/') ||
    tagName.includes('\\')
  ) {
    return null;
  }
  const slash = repo.indexOf('/');
  if (slash <= 0 || slash !== repo.lastIndexOf('/') || slash === repo.length - 1) {
    return null;
  }
  const owner = repo.slice(0, slash);
  const name = repo.slice(slash + 1);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') {
    return null;
  }
  const parts = parsed.pathname.split('/').filter((part) => part.length > 0);
  if (parts.length !== 5 || parts[0] !== owner || parts[1] !== name) {
    return null;
  }
  if (parts[2] !== 'releases' || parts[3] !== 'tag') {
    return null;
  }
  const rawTag = parts[4];
  if (!rawTag || rawTag === '.' || rawTag === '..') {
    return null;
  }
  let decodedTag: string;
  try {
    decodedTag = decodeURIComponent(rawTag);
  } catch {
    return null;
  }
  if (
    decodedTag !== tagName ||
    decodedTag.includes('/') ||
    decodedTag.includes('\\') ||
    decodedTag === '.' ||
    decodedTag === '..'
  ) {
    return null;
  }
  if (rawTag !== tagName && rawTag !== encodeURIComponent(tagName)) {
    return null;
  }
  return `https://github.com/${owner}/${name}/releases/tag/${encodeURIComponent(tagName)}`;
}

/**
 * Parse one GitHub Releases API object from untrusted JSON.
 * Requires a non-empty tag, a canonical tag URL for `repo`, and explicit stable flags.
 */
export function parseStableGithubRelease(value: unknown, repo: string): StableGithubRelease | null {
  if (!isRecord(value)) {
    return null;
  }
  if (value['draft'] !== false || value['prerelease'] !== false) {
    return null;
  }
  const tagName = value['tag_name'];
  if (typeof tagName !== 'string' || tagName.trim().length === 0) {
    return null;
  }
  const htmlUrl = canonicalGithubReleaseTagUrl(value['html_url'], repo, tagName);
  if (!htmlUrl) {
    return null;
  }

  const release: StableGithubRelease = {
    tag_name: tagName,
    html_url: htmlUrl,
  };
  const body = value['body'];
  if (typeof body === 'string') {
    release.body = body;
  }
  return release;
}

/** First valid stable entry in a GitHub Releases API array for `repo`. */
export function selectFirstStableGithubRelease(
  payload: unknown,
  repo: string
): StableGithubRelease | null {
  if (!Array.isArray(payload)) {
    return null;
  }
  for (const entry of payload) {
    const parsed = parseStableGithubRelease(entry, repo);
    if (parsed) {
      return parsed;
    }
  }
  return null;
}

/** Extract `owner/repo` from a GitHub repository URL or `owner/repo` string. */
export function githubRepoSlug(repository: string): string | null {
  const trimmed = repository.trim();
  if (!trimmed) return null;

  // Bare owner/repo
  if (/^[\w.-]+\/[\w.-]+$/.test(trimmed)) {
    return trimmed;
  }

  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') {
      return null;
    }
    const parts = url.pathname
      .replace(/^\//, '')
      .replace(/\.git$/, '')
      .split('/')
      .filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0]}/${parts[1]}`;
    }
  } catch {
    return null;
  }
  return null;
}

/** Strip leading `v` and compare dotted numeric segments (semver-ish). */
export function isVersionNewer(latest: string, current: string): boolean {
  const parse = (v: string): number[] =>
    v
      .replace(/^v/i, '')
      .split(/[.+-]/)
      .map((p) => {
        const n = Number.parseInt(p, 10);
        return Number.isFinite(n) ? n : 0;
      });

  const a = parse(latest);
  const b = parse(current);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av > bv) return true;
    if (av < bv) return false;
  }
  return false;
}

/** Ask GitHub for its releases. An answer to any check ends a waiting retry; a failure throws. */
async function fetchLatestRelease(repo: string): Promise<StableGithubRelease | null> {
  const response = await net.fetch(`https://api.github.com/repos/${repo}/releases`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': `GogChat/${app.getVersion()}`,
    },
    signal: AbortSignal.timeout(MANUAL_UPDATE_FETCH_TIMEOUT_MS),
    cache: 'no-store',
    credentials: 'omit',
  });
  if (!response.ok) {
    throw new Error(`GitHub releases HTTP ${response.status}`);
  }
  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) {
    throw new Error('GitHub releases answer is not a list');
  }
  cancelRetry();
  return selectFirstStableGithubRelease(payload, repo);
}

function releaseAvailableDetail(latest: StableGithubRelease): string {
  const bodySnippet = (latest.body ?? '').trim().slice(0, 400);
  return [
    `Installed: v${app.getVersion()}`,
    `Latest: ${latest.tag_name}`,
    bodySnippet.length > 0 ? `\n${bodySnippet}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

async function openReleasePage(url: string, repo: string, tagName: string): Promise<void> {
  const canonical = canonicalGithubReleaseTagUrl(url, repo, tagName);
  if (!canonical) {
    log.error('[Updates] Refusing to open a non-release URL');
    return;
  }
  try {
    const validated = validateExternalURL(canonical);
    await openExternal(validated);
  } catch (err: unknown) {
    log.error('[Updates] Failed to open release URL:', sanitizeLogError(err));
  }
}

function canRunUpdateFetch(): boolean {
  return app.isPackaged || process.env['TESTING'] === 'true';
}

/**
 * User-initiated “Check for Updates…” from Help. Every click ends with an update window in front:
 * the one that is open, the prompt of a running background check, or the result of its own check.
 */
export async function checkForUpdatesManual(): Promise<void> {
  if (raiseUpdateWindow()) {
    return;
  }
  if (updateSessionGate) {
    // A manual check shows its own window, unless the user has closed that window meanwhile.
    const willShow = sessionOwner === 'manual' && !isUpdateSessionDismissed();
    if (manualWaiter || willShow) {
      return;
    }
    const mayCheck = await new Promise<boolean>((resolve) => {
      manualWaiter = resolve;
    });
    if (!mayCheck) {
      return;
    }
  }
  if (backgroundShutdown || updateSessionGate) {
    return;
  }
  updateSessionGate = true;
  sessionOwner = 'manual';

  try {
    beginUpdateDialogSession();

    if (!app.isPackaged && process.env['TESTING'] !== 'true') {
      await presentUpdateDialog({
        type: 'info',
        title: 'GogChat Updates',
        message: 'Updates are only available in packaged installs',
        detail: 'Run a packaged build (DMG) to check for and install updates.',
        buttons: [],
        phase: 'result',
      });
      return;
    }

    await presentUpdateDialog({
      type: 'info',
      title: 'GogChat Updates',
      message: 'Checking for updates…',
      phase: 'checking',
    });

    if (isUpdateSessionDismissed()) {
      return;
    }

    const pkg = getPackageInfo();
    const repo = githubRepoSlug(pkg.repository);
    if (!repo) {
      await presentUpdateDialog({
        type: 'error',
        title: 'GogChat Updates',
        message: 'Couldn’t check for updates',
        detail: 'Repository URL is missing or invalid in package metadata.',
        buttons: [],
        phase: 'result',
      });
      return;
    }

    let latest: StableGithubRelease | null;
    try {
      latest = await fetchLatestRelease(repo);
    } catch (err: unknown) {
      log.error('[Updates] Manual check failed:', sanitizeLogError(err));
      if (isUpdateSessionDismissed()) return;
      await presentUpdateDialog({
        type: 'error',
        title: 'GogChat Updates',
        message: 'Couldn’t check for updates',
        detail: 'Check your network connection and try again. Details are in the log.',
        buttons: [],
        phase: 'result',
      });
      return;
    }

    if (isUpdateSessionDismissed()) {
      return;
    }

    if (!latest) {
      await presentUpdateDialog({
        type: 'error',
        title: 'GogChat Updates',
        message: 'No stable release found',
        detail:
          'GitHub returned no published stable releases. This does not mean the installed build is up to date.',
        buttons: [],
        phase: 'result',
      });
      return;
    }

    if (!isVersionNewer(latest.tag_name, app.getVersion())) {
      await presentUpdateDialog({
        type: 'info',
        title: 'GogChat Updates',
        message: `GogChat is up to date (v${app.getVersion()})`,
        detail: `Latest release on GitHub is ${latest.tag_name}.`,
        buttons: [],
        phase: 'result',
      });
      return;
    }

    const { response } = await presentUpdateDialog({
      type: 'info',
      title: 'GogChat Updates',
      message: 'New release available',
      detail: releaseAvailableDetail(latest),
      buttons: ['Download', 'Later'],
      defaultId: 0,
      cancelId: 1,
      phase: 'result',
    });

    if (response === 0) {
      await openReleasePage(latest.html_url, repo, latest.tag_name);
    }
  } finally {
    releaseUpdateSession(false);
  }
}

function mayCheckInBackground(): boolean {
  return (
    Boolean(configGet('app.autoCheckForUpdates')) && !shutdownBlocksUpdateUi() && !isUpdateSnoozed()
  );
}

function cancelRetry(): void {
  if (retryTimer) cancelTrackedTimeout(retryTimer);
  retryTimer = null;
}

/** Plan the attempt that follows `attempt`, which has just failed. */
function planRetry(attempt: number): void {
  cancelRetry();
  const delay = RETRY_DELAYS_MS[attempt];
  if (delay === undefined || !mayCheckInBackground()) {
    return;
  }
  retryTimer = createTrackedTimeout(
    () => {
      retryTimer = null;
      void runBackgroundUpdateCheck(attempt + 1);
    },
    delay,
    'appUpdates-retry'
  );
}

/**
 * Scheduled update check. Silent unless a newer stable release exists:
 * no checking, up-to-date, or error window, and no rejected promise.
 * A request without a readable answer is repeated after {@link RETRY_DELAYS_MS}.
 */
export async function runBackgroundUpdateCheck(attempt = 0): Promise<void> {
  let acquired = false;
  let prompted = false;
  try {
    if (!mayCheckInBackground() || !canRunUpdateFetch() || updateSessionGate) {
      return;
    }
    updateSessionGate = true;
    sessionOwner = 'background';
    acquired = true;
    const fetchEpoch = snoozeEpoch;

    const pkg = getPackageInfo();
    const repo = githubRepoSlug(pkg.repository);
    if (!repo) {
      log.error('[Updates] Background check failed: repository metadata is missing');
      return;
    }

    let latest: StableGithubRelease | null;
    try {
      latest = await fetchLatestRelease(repo);
    } catch (err: unknown) {
      log.error('[Updates] Background check failed:', sanitizeLogError(err));
      planRetry(attempt);
      return;
    }

    if (!mayCheckInBackground() || fetchEpoch !== snoozeEpoch) {
      return;
    }
    if (!latest) {
      log.error('[Updates] Background check failed: no stable release');
      return;
    }
    if (!isVersionNewer(latest.tag_name, app.getVersion())) {
      return;
    }

    beginUpdateDialogSession();
    const { response } = await presentUpdateDialog({
      type: 'info',
      title: 'GogChat Updates',
      message: 'New release available',
      detail: releaseAvailableDetail(latest),
      buttons: ['Download', 'Later'],
      defaultId: 0,
      cancelId: 1,
      phase: 'result',
    });
    prompted = true;

    if (shutdownBlocksUpdateUi()) {
      return;
    }
    if (response === 0) {
      await openReleasePage(latest.html_url, repo, latest.tag_name);
    }
  } catch (err: unknown) {
    log.error('[Updates] Background check failed:', sanitizeLogError(err));
  } finally {
    if (acquired) {
      releaseUpdateSession(prompted);
    }
  }
}

export default () => {
  if (initialCheck) cancelTrackedTimeout(initialCheck);
  if (interval) cancelTrackedInterval(interval);
  cancelRetry();

  const runScheduledBackgroundCheck = (): void => {
    reconcileSnooze(false);
    void runBackgroundUpdateCheck();
  };

  pendingSnoozeDeadline = 0;
  reconcileSnooze(false);
  listenForSystemResume();

  initialCheck = createTrackedTimeout(
    runScheduledBackgroundCheck,
    5000,
    'appUpdates-initial-check'
  );
  noteBackgroundCheckScheduled();

  interval = createTrackedInterval(
    runScheduledBackgroundCheck,
    1000 * 60 * 60 * 24,
    'appUpdates-daily-check'
  );
};

// Untracked on purpose: tracked removal runs before an in-flight check can see the latch.
if (typeof app.on === 'function') {
  app.on('before-quit', () => {
    backgroundShutdown = true;
  });
}

registerCleanupTask('appUpdates-suppress-prompts', () => {
  backgroundShutdown = true;
});

registerMenuAction('checkForUpdates', {
  label: 'Check For Updates',
  handler: () => {
    void checkForUpdatesManual();
  },
});

registerMenuAction('snoozeUpdatePrompts', {
  label: 'Snooze Update Prompts',
  handler: snoozeUpdatePrompts,
});

registerMenuAction('resumeUpdatePrompts', {
  label: 'Resume Update Prompts',
  handler: resumeUpdatePrompts,
});

type UpdateSnoozeState = { deadline: number; active: boolean; timerArmed: boolean };

type UpdateTestGlobal = typeof globalThis & {
  __gogchatCheckForUpdatesManual?: typeof checkForUpdatesManual;
  __gogchatRunBackgroundUpdateCheck?: typeof runBackgroundUpdateCheck;
  __gogchatSetAutoCheckForUpdates?: (enabled: boolean) => void;
  __gogchatBackgroundCheckScheduledAt?: number;
  __gogchatSetUpdateSnoozedUntil?: (deadline: number) => boolean;
  __gogchatGetUpdateSnoozeState?: () => UpdateSnoozeState;
};

function noteBackgroundCheckScheduled(): void {
  if (process.env['TESTING'] !== 'true') {
    return;
  }
  const testGlobal = asType<UpdateTestGlobal>(globalThis);
  testGlobal.__gogchatBackgroundCheckScheduledAt = Date.now();
}

/** Playwright seam. Installed only when `TESTING=true`. */
export function installUpdateTestHooks(): void {
  if (process.env['TESTING'] !== 'true') {
    return;
  }
  const testGlobal = asType<UpdateTestGlobal>(globalThis);
  testGlobal.__gogchatCheckForUpdatesManual = checkForUpdatesManual;
  testGlobal.__gogchatRunBackgroundUpdateCheck = runBackgroundUpdateCheck;
  testGlobal.__gogchatSetAutoCheckForUpdates = (enabled: boolean): void => {
    configSet('app.autoCheckForUpdates', enabled);
  };
  testGlobal.__gogchatSetUpdateSnoozedUntil = persistSnooze;
  testGlobal.__gogchatGetUpdateSnoozeState = (): UpdateSnoozeState => {
    const deadline = readSnoozeDeadline();
    return { deadline, active: deadline > Date.now(), timerArmed: snoozeTimer !== null };
  };
}

installUpdateTestHooks();
