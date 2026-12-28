/**
 * Unit tests for rendererRecovery, together with the real account hooks and tracked timers.
 */
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  SECRET_CHAT_URL,
  clearSpies,
  expectNoSentinels,
  makeSecretError,
  recordedCalls,
  spiesOf,
} from '../../../tests/mocks/logCapture';
import { asAccountIndex } from '../../shared/types/branded';
import type { AccountBackendKind, IAccountWindowManager } from '../../shared/types/window';

const { showMessageBox } = vi.hoisted(() => ({ showMessageBox: vi.fn() }));

vi.mock('electron', () => ({ dialog: { showMessageBox } }));

vi.mock('electron-log', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('../utils/platform/accountLabelStore.js', () => ({
  getStoredAccountLabel: () => undefined,
}));

const TEN_MINUTES = 10 * 60 * 1000;
const BACKENDS = ['browser-window', 'web-contents-view'] as const;

type Reason = Electron.RenderProcessGoneDetails['reason'];

class FakePage extends EventEmitter {
  crashed = false;
  destroyed = false;
  readonly isCrashed = (): boolean => this.crashed;
  readonly isDestroyed = (): boolean => this.destroyed;
  readonly getURL = (): string => SECRET_CHAT_URL;
  /** Every reload succeeds, so a repeated crash is always one after a successful load. */
  readonly reload = vi.fn(() => {
    this.crashed = false;
    this.emit('did-navigate');
    this.emit('did-finish-load');
  });
  readonly forcefullyCrashRenderer = vi.fn(() => {
    setImmediate(() => this.die('killed'));
  });

  die(reason: Reason = 'crashed'): void {
    this.crashed = reason !== 'clean-exit';
    this.emit('render-process-gone', {}, { reason, exitCode: 9 });
  }
}

class FakeWindow extends EventEmitter {
  visible = true;
  readonly isVisible = (): boolean => this.visible;
  readonly isDestroyed = (): boolean => false;
}

interface OpenPrompt {
  window: unknown;
  options: Electron.MessageBoxOptions;
  answer: (button: string) => Promise<void>;
}

/** Fresh modules with one account per entry; the reload counts live in the module. */
async function setup(backend: AccountBackendKind, pages: Record<number, FakePage>) {
  const hooks = await import('../utils/account/accountWebContentsHooks');
  const { default: start, cleanupRendererRecovery } = await import('./rendererRecovery');
  const spies = spiesOf((await import('electron-log')).default);
  const isShared = backend === 'web-contents-view';
  const host = new FakeWindow();
  const windows = new Map(
    Object.keys(pages).map((index) => [Number(index), isShared ? host : new FakeWindow()])
  );
  let shown = 0;
  const manager = {
    getAccountWindow: (index: number) => windows.get(index) ?? null,
    isAccountVisible: (index: number) =>
      isShared ? index === shown : windows.get(index)?.isVisible() === true,
    enumerateAccountWebContents: () =>
      Object.entries(pages).map(([index, webContents]) => ({
        accountIndex: asAccountIndex(Number(index)),
        webContents,
        backend,
      })),
  } as unknown as IAccountWindowManager;
  hooks.setAccountWebContentsHooksManager(manager);
  start(manager);

  return {
    spies,
    windowOf: (index: number) => windows.get(index)!,
    attach: (index: number, page: FakePage) =>
      hooks.notifyAccountWebContentsCreated({
        accountIndex: asAccountIndex(index),
        webContents: page as unknown as Electron.WebContents,
        backend,
      }),
    detach: (index: number) => hooks.notifyAccountWebContentsDestroyed(asAccountIndex(index)),
    /** What the WebContentsView backend does when another account comes to the front. */
    switchTo: (index: number) => {
      const previous = shown;
      shown = index;
      hooks.notifyAccountResourceStateChanged(asAccountIndex(previous), 'hidden-live');
      hooks.notifyAccountResourceStateChanged(asAccountIndex(index), 'visible');
    },
    park: (index: number) =>
      hooks.notifyAccountResourceStateChanged(asAccountIndex(index), 'dehydrated-parked'),
    restart: () => start(manager),
    cleanup: cleanupRendererRecovery,
  };
}

/** Prompts in the order they were opened. */
const prompts: OpenPrompt[] = [];

function isOpen(prompt: OpenPrompt | undefined): boolean {
  return prompt?.options.signal?.aborted === false;
}

const settle = () => vi.advanceTimersByTimeAsync(0);

/** Crash three times and let every automatic reload happen. */
async function useUpReloads(page: FakePage): Promise<void> {
  const before = page.reload.mock.calls.length;
  for (const delay of [0, 5_000, 30_000]) {
    page.die();
    await vi.advanceTimersByTimeAsync(delay);
  }
  expect(page.reload).toHaveBeenCalledTimes(before + 3);
}

describe('rendererRecovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    vi.useFakeTimers();
    prompts.length = 0;
    showMessageBox.mockImplementation((window: unknown, options: Electron.MessageBoxOptions) => {
      const result = Promise.withResolvers<Electron.MessageBoxReturnValue>();
      const resolve = (response: number): void =>
        result.resolve({ response, checkboxChecked: false });
      options.signal?.addEventListener('abort', () => resolve(options.cancelId ?? 0));
      prompts.push({
        window,
        options,
        answer: async (button) => {
          expect(options.buttons).toContain(button);
          resolve(options.buttons!.indexOf(button));
          await settle();
        },
      });
      return result.promise;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe.each(BACKENDS)('%s', (backend) => {
    it.each<Reason>([
      'abnormal-exit',
      'killed',
      'crashed',
      'oom',
      'launch-failed',
      'integrity-failure',
      'memory-eviction',
    ])('reloads a page whose process ended with %s', async (reason) => {
      const page = new FakePage();
      const { spies } = await setup(backend, { 0: page });
      clearSpies(spies);

      page.die(reason);
      await settle();

      expect(page.reload).toHaveBeenCalledTimes(1);
      expect(showMessageBox).not.toHaveBeenCalled();
      const entry = recordedCalls(spies).find(({ level }) => level === 'warn')?.args[0];
      expect(entry).toContain(`Account 0 (${backend})`);
      expect(entry).toContain(reason);
      expectNoSentinels(spies);
    });

    it('leaves a page alone whose process ended with clean-exit', async () => {
      const page = new FakePage();
      await setup(backend, { 0: page });

      page.die('clean-exit');
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);

      expect(page.reload).not.toHaveBeenCalled();
      expect(showMessageBox).not.toHaveBeenCalled();
    });

    it('waits 0, 5 and 30 seconds and then asks, although every reload succeeds', async () => {
      const page = new FakePage();
      const { spies, windowOf } = await setup(backend, { 0: page });
      clearSpies(spies);

      for (const [index, delay] of [0, 5_000, 30_000].entries()) {
        page.die();
        if (delay > 0) {
          await vi.advanceTimersByTimeAsync(delay - 1);
          expect(page.reload).toHaveBeenCalledTimes(index);
        }
        await vi.advanceTimersByTimeAsync(delay > 0 ? 1 : 0);
        expect(page.reload).toHaveBeenCalledTimes(index + 1);
      }
      expect(showMessageBox).not.toHaveBeenCalled();

      page.die('oom');
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      expect(page.reload).toHaveBeenCalledTimes(3);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.window).toBe(windowOf(0));
      expect(prompts[0]?.options.message).toContain('Account 1');

      await prompts[0]?.answer('Reload');
      expect(page.reload).toHaveBeenCalledTimes(4);
      expect(
        recordedCalls(spies).filter(({ args }) => String(args[0]).includes('oom'))
      ).toHaveLength(1);
      expectNoSentinels(spies, 5);
    });

    it('stays stopped after Not Now', async () => {
      const page = new FakePage();
      const { windowOf } = await setup(backend, { 0: page });
      await useUpReloads(page);
      page.die();

      await prompts[0]?.answer('Not Now');
      windowOf(0).emit('show');
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);

      expect(page.reload).toHaveBeenCalledTimes(3);
      expect(prompts).toHaveLength(1);
    });

    it('reloads on its own again once the ten minutes have passed', async () => {
      const page = new FakePage();
      await setup(backend, { 0: page });
      await useUpReloads(page);

      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      page.die();
      await settle();

      expect(page.reload).toHaveBeenCalledTimes(4);
      expect(showMessageBox).not.toHaveBeenCalled();
    });

    it('counts the reloads of each account on its own', async () => {
      const [first, second] = [new FakePage(), new FakePage()];
      await setup(backend, { 0: first, 1: second });
      await useUpReloads(first);

      second.die();
      await settle();

      expect(second.reload).toHaveBeenCalledTimes(1);
      expect(showMessageBox).not.toHaveBeenCalled();
    });

    it('keeps the count when the account comes back with a new page', async () => {
      const page = new FakePage();
      const { attach, detach } = await setup(backend, { 0: page });
      await useUpReloads(page);
      detach(0);
      const next = new FakePage();
      attach(0, next);

      next.die();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(next.reload).not.toHaveBeenCalled();
      expect(prompts).toHaveLength(1);
    });

    it('reloads the page of a hidden window, and asks only once the window is shown', async () => {
      const page = new FakePage();
      const { windowOf } = await setup(backend, { 0: page });
      const window = windowOf(0);
      window.visible = false;
      await useUpReloads(page);

      page.die();
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      window.emit('show');
      expect(showMessageBox).not.toHaveBeenCalled();

      window.visible = true;
      window.emit('show');
      window.emit('restore');
      expect(showMessageBox).toHaveBeenCalledTimes(1);
    });

    it('asks again on show when hiding the window closed the prompt', async () => {
      const page = new FakePage();
      const { windowOf } = await setup(backend, { 0: page });
      const window = windowOf(0);
      await useUpReloads(page);
      page.die();

      // macOS ends the sheet of a window that gets hidden, and Electron reports that as a cancel.
      window.visible = false;
      await prompts[0]?.answer('Not Now');
      expect(prompts).toHaveLength(1);

      window.visible = true;
      window.emit('show');
      expect(prompts).toHaveLength(2);
      await prompts[1]?.answer('Reload');
      expect(page.reload).toHaveBeenCalledTimes(4);
    });

    it('asks once about a frozen page and closes the prompt when it responds', async () => {
      const page = new FakePage();
      const { spies, windowOf } = await setup(backend, { 0: page });
      clearSpies(spies);

      page.emit('unresponsive');
      page.emit('unresponsive');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.window).toBe(windowOf(0));
      expect(prompts[0]?.options.buttons).toEqual(['Wait', 'Reload']);
      expect(isOpen(prompts[0])).toBe(true);

      page.emit('responsive');
      await settle();
      expect(isOpen(prompts[0])).toBe(false);
      expect(page.forcefullyCrashRenderer).not.toHaveBeenCalled();
      expect(page.reload).not.toHaveBeenCalled();
      const entries = recordedCalls(spies).map(({ args }) => String(args[0]));
      expect(entries.filter((entry) => entry.includes('unresponsive'))).toEqual([
        expect.stringContaining(`Account 0 (${backend})`),
      ]);
      expectNoSentinels(spies);

      page.emit('unresponsive');
      expect(prompts).toHaveLength(2);
    });

    it('keeps a frozen page after Wait and asks again at the next report', async () => {
      const page = new FakePage();
      await setup(backend, { 0: page });
      page.emit('unresponsive');

      await prompts[0]?.answer('Wait');
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      expect(page.forcefullyCrashRenderer).not.toHaveBeenCalled();
      expect(page.reload).not.toHaveBeenCalled();
      expect(prompts).toHaveLength(1);

      page.emit('unresponsive');
      expect(prompts).toHaveLength(2);
    });

    it('ends a frozen page on Reload, loads it once and does not count that', async () => {
      const page = new FakePage();
      await setup(backend, { 0: page });
      page.emit('unresponsive');
      page.forcefullyCrashRenderer.mockImplementationOnce(() => {
        page.emit('unresponsive');
        setImmediate(() => page.die('killed'));
      });

      await prompts[0]?.answer('Reload');
      await vi.advanceTimersByTimeAsync(TEN_MINUTES / 2);
      expect(page.forcefullyCrashRenderer).toHaveBeenCalledTimes(1);
      expect(page.reload).toHaveBeenCalledTimes(1);
      expect(prompts).toHaveLength(1);

      await useUpReloads(page);
    });

    it('closes the prompt of a frozen page that crashes, and reloads it', async () => {
      const page = new FakePage();
      await setup(backend, { 0: page });
      page.emit('unresponsive');

      page.die();
      await settle();

      expect(isOpen(prompts[0])).toBe(false);
      expect(page.forcefullyCrashRenderer).not.toHaveBeenCalled();
      expect(page.reload).toHaveBeenCalledTimes(1);
    });

    it.each(['a removed account', 'the shutdown', 'a second start'])(
      'drops a pending reload and an open prompt for %s',
      async (cause) => {
        const [crashed, frozen] = [new FakePage(), new FakePage()];
        const { attach, detach, cleanup, restart } = await setup(backend, { 0: frozen });
        attach(1, crashed);
        crashed.die();
        await settle();
        crashed.die();
        crashed.crashed = false;
        frozen.emit('unresponsive');

        if (cause === 'the shutdown') cleanup();
        else if (cause === 'a second start') restart();
        else [0, 1].forEach(detach);
        await vi.advanceTimersByTimeAsync(TEN_MINUTES);

        expect(crashed.reload).toHaveBeenCalledTimes(1);
        expect(isOpen(prompts[0])).toBe(false);
        expect(prompts).toHaveLength(1);
      }
    );

    it('stops listening to a page and its window after the shutdown', async () => {
      const page = new FakePage();
      const { cleanup, windowOf } = await setup(backend, { 0: page });

      cleanup();

      expect(page.eventNames()).toEqual([]);
      expect(windowOf(0).eventNames()).toEqual([]);
    });

    it('does not touch a destroyed page', async () => {
      const page = new FakePage();
      const { cleanup } = await setup(backend, { 0: page });

      page.die();
      page.destroyed = true;
      await settle();
      cleanup();

      expect(page.reload).not.toHaveBeenCalled();
    });

    it('recovers a page that crashed before the feature started', async () => {
      const page = new FakePage();
      page.crashed = true;
      await setup(backend, { 0: page });

      await settle();

      expect(page.reload).toHaveBeenCalledTimes(1);
    });

    it('drops the pending reload when the user reloads the page first', async () => {
      const page = new FakePage();
      await setup(backend, { 0: page });
      page.die();
      await settle();
      page.die();

      page.emit('did-navigate');
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);

      expect(page.reload).toHaveBeenCalledTimes(1);
    });

    it('logs a prompt that cannot be opened and asks again at the next report', async () => {
      const page = new FakePage();
      const { spies } = await setup(backend, { 0: page });
      clearSpies(spies);
      showMessageBox.mockRejectedValueOnce(makeSecretError());

      page.emit('unresponsive');
      await settle();

      expect(spies.error).toHaveBeenCalledTimes(1);
      expectNoSentinels(spies);
      page.emit('unresponsive');
      expect(prompts).toHaveLength(1);
    });
  });

  describe('an account that shares its window', () => {
    it('is asked about only while it is on screen', async () => {
      const [first, second] = [new FakePage(), new FakePage()];
      const { switchTo } = await setup('web-contents-view', { 0: first, 1: second });

      second.emit('unresponsive');
      expect(prompts).toHaveLength(0);

      switchTo(1);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.options.message).toContain('Account 2');

      switchTo(0);
      await settle();
      expect(isOpen(prompts[0])).toBe(false);

      switchTo(1);
      expect(prompts).toHaveLength(2);
      await prompts[1]?.answer('Reload');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(second.reload).toHaveBeenCalledTimes(1);
      expect(first.reload).not.toHaveBeenCalled();
    });

    it('waits for the window as well', async () => {
      const page = new FakePage();
      const { switchTo, windowOf } = await setup('web-contents-view', {
        0: new FakePage(),
        1: page,
      });
      windowOf(1).visible = false;
      page.emit('unresponsive');

      switchTo(1);
      expect(prompts).toHaveLength(0);

      windowOf(1).visible = true;
      windowOf(1).emit('show');
      expect(prompts).toHaveLength(1);
    });

    it('drops what is pending when it is parked and recovers when it returns', async () => {
      const page = new FakePage();
      const { park, switchTo } = await setup('web-contents-view', { 0: new FakePage(), 1: page });
      page.die();
      await settle();
      page.die();

      park(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(page.reload).toHaveBeenCalledTimes(1);

      switchTo(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(page.reload).toHaveBeenCalledTimes(2);

      switchTo(0);
      switchTo(1);
      await vi.advanceTimersByTimeAsync(TEN_MINUTES);
      expect(page.reload).toHaveBeenCalledTimes(2);
    });

    it('asks once on return about a page that kept crashing while it was parked', async () => {
      const page = new FakePage();
      const { park, spies, switchTo } = await setup('web-contents-view', {
        0: new FakePage(),
        1: page,
      });
      park(1);
      await useUpReloads(page);
      page.die();
      clearSpies(spies);

      switchTo(1);

      expect(prompts).toHaveLength(1);
      expect(recordedCalls(spies)).toEqual([]);
    });

    it('forgets a question when it is parked', async () => {
      const page = new FakePage();
      const { park, switchTo } = await setup('web-contents-view', { 0: new FakePage(), 1: page });
      page.emit('unresponsive');

      park(1);
      switchTo(1);

      expect(prompts).toHaveLength(0);
    });
  });
});
