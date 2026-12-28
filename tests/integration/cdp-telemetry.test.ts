/**
 * The local performance telemetry is opt-in. Only a launch that asks for it may
 * have a debugger attached to the page of account 0.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { expect, test } from '../helpers/electron-test.js';

for (const { name, value, isAttached } of [
  { name: 'leaves the debugger detached by default', value: undefined, isAttached: false },
  { name: 'attaches the debugger with GOGCHAT_CDP_TELEMETRY=1', value: '1', isAttached: true },
]) {
  test.describe('CDP telemetry', () => {
    // The metrics export is the last thing a launch does after its deferred features.
    test.use({ extraElectronEnv: { GOGCHAT_CDP_TELEMETRY: value, GOGCHAT_EXPORT_METRICS: '1' } });

    test(name, async ({ electronApp }) => {
      const userData = await electronApp.evaluate(({ app }) => app.getPath('userData'));
      const metrics = path.join(userData, 'performance-metrics.json');
      await expect
        .poll(() => readFile(metrics, 'utf8').catch(() => ''), { timeout: 60_000 })
        .toContain('all-features-loaded');

      const attached = await electronApp.evaluate(() => {
        const accounts = (
          globalThis as {
            __gogchatGetAccountWindowManager?: () => {
              getAccountWebContents: (index: number) => Electron.WebContents | null;
            };
          }
        ).__gogchatGetAccountWindowManager?.();
        return accounts?.getAccountWebContents(0)?.debugger.isAttached();
      });

      expect(attached).toBe(isAttached);
    });
  });
}
