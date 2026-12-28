/**
 * Unit tests for reportExceptions feature, together with the error handler that owns the
 * process events. Only Electron, the log and the package info are replaced.
 */
import { URL } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  SECRET_AUTH_URL,
  expectNoSentinels,
  makeSecretError,
  spiesOf,
} from '../../../tests/mocks/logCapture';

interface FakeWindow {
  isDestroyed: () => boolean;
  isVisible: () => boolean;
  isFocused: () => boolean;
}

const mocks = vi.hoisted(() => ({
  app: {
    isPackaged: true,
    quit: vi.fn(),
    getName: () => 'GogChat',
    getVersion: () => '1.0.0',
    getLocale: () => 'en-US',
  },
  windows: [] as FakeWindow[],
  showMessageBox: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock('electron', () => ({
  app: mocks.app,
  BrowserWindow: { getAllWindows: () => mocks.windows },
  dialog: { showMessageBox: mocks.showMessageBox },
  shell: { openExternal: mocks.openExternal },
}));

vi.mock('electron-log', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('../utils/platform/packageInfo', () => ({
  getPackageInfo: vi.fn().mockReturnValue({
    productName: 'GogChat',
    version: '1.0.0',
    author: 'test',
    repository: 'https://github.com/test/repo',
  }),
}));

const DIALOG_LIMIT_MS = 60_000;
const REPORT = 0;
const QUIT = 1;

function fakeWindow(state: { visible?: boolean; focused?: boolean; destroyed?: boolean } = {}) {
  return {
    isDestroyed: () => state.destroyed === true,
    isVisible: () => state.visible !== false,
    isFocused: () => state.focused === true,
  };
}

/** Run the feature against a fresh handler whose process listeners are called by the case. */
async function start() {
  const { initializeErrorHandler } = await import('../utils/lifecycle/errorHandler');
  const { default: reportExceptions } = await import('./reportExceptions');
  const spies = spiesOf((await import('electron-log')).default);
  initializeErrorHandler();
  const rejection = process.listeners('unhandledRejection').at(-1)!;
  const exception = process.listeners('uncaughtException').at(-1)!;
  process.off('unhandledRejection', rejection);
  process.off('uncaughtException', exception);
  reportExceptions();
  spies.error.mockClear();
  return {
    spies,
    reject: (reason: unknown) => rejection(reason, Promise.resolve()),
    raise: (error: unknown) => exception(error as Error, 'uncaughtException'),
  };
}

function openedIssue(): URL {
  expect(mocks.openExternal).toHaveBeenCalledTimes(1);
  return new URL(mocks.openExternal.mock.calls[0]?.[0] as string);
}

describe('reportExceptions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    vi.useFakeTimers();
    mocks.app.isPackaged = true;
    mocks.windows = [fakeWindow()];
    mocks.openExternal.mockResolvedValue(undefined);
    mocks.showMessageBox.mockResolvedValue({ response: QUIT, checkboxChecked: false });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('logs a rejection without a dialog or a quit', async () => {
    const { spies, reject } = await start();

    reject(makeSecretError());
    await vi.advanceTimersByTimeAsync(DIALOG_LIMIT_MS);

    expect(spies.error).toHaveBeenCalledTimes(1);
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
    expect(mocks.app.quit).not.toHaveBeenCalled();
    expectNoSentinels(spies);
  });

  it('attaches the dialog to the focused window, offers both buttons and quits without a report', async () => {
    const focused = fakeWindow({ focused: true });
    mocks.windows = [
      fakeWindow({ destroyed: true, focused: true }),
      fakeWindow({ visible: false }),
      fakeWindow(),
      focused,
    ];
    const { spies, raise } = await start();

    raise(makeSecretError());
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.showMessageBox).toHaveBeenCalledTimes(1);
    const [window, options] = mocks.showMessageBox.mock.calls[0] as [
      unknown,
      Electron.MessageBoxOptions,
    ];
    expect(window).toBe(focused);
    expect(options.buttons).toHaveLength(2);
    expect(options.cancelId).toBe(QUIT);
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(mocks.app.quit).toHaveBeenCalledTimes(1);
    expectNoSentinels(spies);
  });

  it('uses a visible window when none has the focus', async () => {
    const visible = fakeWindow();
    mocks.windows = [fakeWindow({ visible: false }), visible];
    const { raise } = await start();

    raise(new Error('test'));

    expect(mocks.showMessageBox).toHaveBeenCalledExactlyOnceWith(visible, expect.anything());
  });

  it('opens the prefilled issue from the report button and then quits, with nothing in the log', async () => {
    mocks.showMessageBox.mockResolvedValue({ response: REPORT, checkboxChecked: false });
    const { spies, raise } = await start();

    raise(makeSecretError());
    await vi.advanceTimersByTimeAsync(0);

    const issue = openedIssue();
    expect(`${issue.origin}${issue.pathname}`).toBe('https://github.com/test/repo/issues/new');
    expect(issue.searchParams.get('body')).toContain(`Error: loading '${SECRET_AUTH_URL}'`);
    expect(issue.searchParams.get('body')).toContain('App: GogChat 1.0.0');
    expect(mocks.app.quit).toHaveBeenCalledTimes(1);
    expectNoSentinels(spies);
  });

  it.each([
    ['a stack that is longer than a URL may be', '\u00fc/: '.repeat(5000)],
    ['a stack of characters outside the basic plane', '\u{1F4A5}'.repeat(5000)],
  ])('still opens the issue for %s', async (_label, stack) => {
    mocks.showMessageBox.mockResolvedValue({ response: REPORT, checkboxChecked: false });
    const { raise } = await start();

    raise(Object.assign(new Error('long'), { stack }));
    await vi.advanceTimersByTimeAsync(0);

    const body = openedIssue().searchParams.get('body');
    expect(body).toContain(stack.slice(0, 50));
    expect(body).toContain('App: GogChat 1.0.0');
  });

  it.each([
    ['a thrown string', 'plain text', 'plain text'],
    ['an Error without a stack', Object.assign(new Error('bare'), { stack: undefined }), 'bare'],
  ])('reports %s', async (_label, thrown, expected) => {
    mocks.showMessageBox.mockResolvedValue({ response: REPORT, checkboxChecked: false });
    const { raise } = await start();

    raise(thrown);
    await vi.advanceTimersByTimeAsync(0);

    expect(openedIssue().searchParams.get('body')).toContain(expected);
  });

  it('quits at the time limit when nobody answers', async () => {
    mocks.showMessageBox.mockReturnValue(new Promise(() => undefined));
    const { raise } = await start();

    raise(new Error('test'));
    await vi.advanceTimersByTimeAsync(DIALOG_LIMIT_MS - 1);
    expect(mocks.app.quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(mocks.app.quit).toHaveBeenCalledTimes(1);
  });

  it('opens no second dialog for a second error', async () => {
    const answer = Promise.withResolvers<Electron.MessageBoxReturnValue>();
    mocks.showMessageBox.mockReturnValue(answer.promise);
    const { spies, raise, reject } = await start();

    raise(new Error('first'));
    raise(makeSecretError());
    reject(makeSecretError());
    answer.resolve({ response: QUIT, checkboxChecked: false });
    await vi.advanceTimersByTimeAsync(DIALOG_LIMIT_MS);

    expect(mocks.showMessageBox).toHaveBeenCalledTimes(1);
    expect(mocks.app.quit).toHaveBeenCalledTimes(1);
    expectNoSentinels(spies, 4);
  });

  it.each([
    ['the app is hidden', () => (mocks.windows = [fakeWindow({ visible: false })])],
    ['no window exists', () => (mocks.windows = [])],
    ['the app is not packaged', () => (mocks.app.isPackaged = false)],
  ])('quits without a dialog when %s', async (_label, arrange) => {
    arrange();
    const { raise } = await start();

    raise(new Error('test'));
    await vi.advanceTimersByTimeAsync(1000);

    expect(mocks.showMessageBox).not.toHaveBeenCalled();
    expect(mocks.app.quit).toHaveBeenCalledTimes(1);
  });

  it('still quits when the dialog cannot be opened', async () => {
    mocks.showMessageBox.mockRejectedValue(makeSecretError());
    const { spies, raise } = await start();

    raise(new Error('test'));
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.app.quit).toHaveBeenCalledTimes(1);
    expectNoSentinels(spies);
  });
});
