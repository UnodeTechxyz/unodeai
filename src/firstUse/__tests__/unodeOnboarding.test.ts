import { describe, expect, it, vi } from 'vitest';
import { runUnodeOnboarding, UNODE_ONBOARDING_ITEMS, UNODE_ONBOARDING_URLS, type UnodeOnboardingStep } from '../unodeOnboarding';
import { createReadinessService, type ReadinessServiceHost } from '../readinessService';

/*
 * v0.9.115 (A1a): "Get a Unode key". The four guided steps open only fixed pages on the person's choice and end in the
 * existing masked key prompt. Nothing here reads a clipboard or sees a real key.
 */
function deps(choices: Array<UnodeOnboardingStep | undefined>, stored: boolean[] = []) {
  const opened: string[] = [];
  const pick = vi.fn(async () => choices.shift());
  const openExternal = vi.fn(async (url: string) => { opened.push(url); });
  const storeKey = vi.fn(async () => stored.shift() ?? false);
  return { opened, pick, openExternal, storeKey };
}

describe('Unode onboarding: the guided steps', () => {
  it('lists the four steps in order, with sign-in beside account creation', () => {
    expect(UNODE_ONBOARDING_ITEMS.map((item) => item.step)).toEqual(['register', 'login', 'createKey', 'topUp', 'paste']);
    const topUp = UNODE_ONBOARDING_ITEMS.find((item) => item.step === 'topUp')!;
    expect(topUp.detail).toContain('API use needs account funds');
    expect(topUp.detail).toContain('Playground');
    expect(UNODE_ONBOARDING_ITEMS.find((item) => item.step === 'paste')!.detail).toContain('does not read your clipboard');
  });

  it('each browser step opens its fixed production page and shows the steps again', async () => {
    const d = deps(['register', 'login', 'createKey', 'topUp', undefined]);
    expect(await runUnodeOnboarding(d, 'UNODE_API_KEY')).toBe('cancelled');
    expect(d.opened).toEqual([
      'https://www.unodetech.xyz/register',
      'https://www.unodetech.xyz/login',
      'https://www.unodetech.xyz/console/token',
      'https://www.unodetech.xyz/console/topup',
    ]);
    expect(d.pick).toHaveBeenCalledTimes(5);
    expect(d.storeKey).not.toHaveBeenCalled();
    expect(Object.values(UNODE_ONBOARDING_URLS).every((url) => url.startsWith('https://www.unodetech.xyz/'))).toBe(true);
  });

  it('paste stores through the given secret, and a stored key ends the steps', async () => {
    const d = deps(['paste'], [true]);
    expect(await runUnodeOnboarding(d, 'UNODE_API_KEY')).toBe('stored');
    expect(d.storeKey).toHaveBeenCalledWith('UNODE_API_KEY');
    expect(d.opened).toEqual([]);
  });

  it('a cancelled paste stores nothing and returns to the steps; closing the list ends with cancelled', async () => {
    const d = deps(['paste', 'paste', undefined], [false, false]);
    expect(await runUnodeOnboarding(d, 'UNODE_API_KEY')).toBe('cancelled');
    expect(d.storeKey).toHaveBeenCalledTimes(2);
    expect(d.pick).toHaveBeenCalledTimes(3);
  });

  it('closing the list at once opens nothing and stores nothing', async () => {
    const d = deps([undefined]);
    expect(await runUnodeOnboarding(d, 'UNODE_API_KEY')).toBe('cancelled');
    expect(d.openExternal).not.toHaveBeenCalled();
    expect(d.storeKey).not.toHaveBeenCalled();
  });
});

describe('Unode onboarding through the readiness service', () => {
  function host(outcome: 'stored' | 'cancelled') {
    const h = {
      probes: vi.fn(),
      storeKey: vi.fn(async () => true),
      storeFirstUseKey: vi.fn(async () => outcome === 'stored'),
      unodeOnboarding: vi.fn(async () => outcome),
      chooseCli: vi.fn(async () => 'unchanged' as const),
      openLoginTerminal: vi.fn(),
      openProviders: vi.fn(async () => {}),
    };
    return h as typeof h & ReadinessServiceHost;
  }

  it('first-use paste uses the local prompt and leaves the guide on its own path', async () => {
    for (const outcome of ['stored', 'cancelled'] as const) {
      const h = host(outcome);
      const service = createReadinessService(h);
      expect(await service.runFirstUseRepair({ kind: 'unode-onboarding', label: 'Paste your Unode key', secretName: 'UNODE_API_KEY' }))
        .toBe(outcome === 'stored' ? 'done' : 'cancelled');
      expect(h.storeFirstUseKey).toHaveBeenCalledWith('UNODE_API_KEY');
      expect(h.unodeOnboarding).not.toHaveBeenCalled();
      expect(h.storeKey).not.toHaveBeenCalled();
      expect(h.openProviders).not.toHaveBeenCalled();
      expect(await service.getUnodeKey('UNODE_API_KEY')).toBe(outcome);
    }
  });
});

it('does not imply that the check verifies account funds', async () => {
  const { UNODE_KEY_STORED_NOTE } = await import('../unodeOnboarding');
  expect(UNODE_KEY_STORED_NOTE).toContain('account funds; this check does not verify them');
});
