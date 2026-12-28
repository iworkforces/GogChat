import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asType } from '../../shared/typeUtils.js';
import type { FeatureContext } from '../utils/lifecycle/featureConfigTypes.js';

const inOnline = vi.hoisted(() => ({ default: vi.fn(), cleanupConnectivityHandler: vi.fn() }));
vi.mock('../features/inOnline.js', () => inOnline);

describe('deferred connectivity handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('answers the checks of the offline page and registers its cleanup', async () => {
    const { DEFERRED_FEATURES } = await import('./deferred.spec.js');
    const registerCleanupTask = vi.fn();
    await DEFERRED_FEATURES.find((entry) => entry.name === 'inOnline')?.init(
      asType<FeatureContext>({ callbacks: { registerCleanupTask } })
    );
    expect(inOnline.default).toHaveBeenCalledTimes(1);
    expect(registerCleanupTask).toHaveBeenCalledExactlyOnceWith(
      'inOnline',
      inOnline.cleanupConnectivityHandler
    );
  });
});
