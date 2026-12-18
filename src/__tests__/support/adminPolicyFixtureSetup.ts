import { vi } from 'vitest';
import type { PolicyRead } from '../../settings/AdminPolicyAdapter';

// Global setup: every implicit-platform factory call receives the synthetic adapter.
// Tests exercising the actual factory must supply an explicit platform (and must not read real policy paths).
// The loader and decision paths are real.
export const fixturePolicy = { read: { kind: 'absent', verified: true } as PolicyRead };
vi.mock('../../settings/AdminPolicyLoader', async importOriginal => {
  const actual = await importOriginal<typeof import('../../settings/AdminPolicyLoader')>();
  return {
    ...actual,
    createAdminPolicyAdapter: (applicationRoot: string, platform?: NodeJS.Platform) => platform === undefined
      ? { read: async () => fixturePolicy.read }
      : actual.createAdminPolicyAdapter(applicationRoot, platform),
  };
});
