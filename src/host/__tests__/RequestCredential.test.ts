import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_CONNECTION_REGISTRY, routeForConnectionId } from '../../routes/ConnectionRegistry';
import { configuredCredentialDisplay, credentialDisplayRow, maskCredential, requestCredential, resolveRequestEnvironment } from '../RequestCredential';

const registry = BUILTIN_CONNECTION_REGISTRY;
const roam = routeForConnectionId('roam', 'fixture', registry);
const openai = routeForConnectionId('openai', 'fixture', registry);
const fake = (first: string, last: string) => first + 'invented-only'.repeat(4) + last;
const activeKey = fake('fake', 'OLD!');
const nextKey = fake('next', 'NEW!');

describe('S5 request credential', () => {
  it('counts characters and limits disclosure at every length', () => {
    for (const char of ['a', '界', '😀']) {
      for (let n = 0; n <= 120; n++) {
        const key = char.repeat(n);
        const display = maskCredential(key);
        if (n === 0) { expect(display).toEqual({ kind: 'not-configured' }); continue; }
        expect(display.kind).toBe('masked');
        if (display.kind !== 'masked') throw new Error('expected mask');
        const revealed = n < 20 ? 0 : Array.from(display.label.replace('••••', '')).length;
        expect(revealed).toBeLessThanOrEqual(Math.min(8, Math.floor(n / 5)));
        expect(display.label).toBe(n < 20 ? 'Configured; too short to show safely' :
          (n >= 40 ? char.repeat(4) : '') + '••••' + char.repeat(4));
        expect(Object.keys(display).sort()).toEqual(['kind', 'label']);
      }
    }
    expect(maskCredential('sk-fixture-' + 'x'.repeat(25) + 'tail')).toEqual({ kind: 'masked', label: 'sk-f••••tail' });
    expect(maskCredential(42)).toEqual({ kind: 'identity-unavailable' });
  });

  it('shares route-selected request precedence and preserves fallbacks', async () => {
    const inherited = { roam_api_key: activeKey, OPENAI_API_KEY: fake('othr', '1111') };
    const configured = { ROAM_API_KEY: nextKey };
    const stored = fake('stor', '2222');
    const read = vi.fn(async () => stored);
    const env = await resolveRequestEnvironment(roam, registry, 'win32', inherited, configured, read);
    expect(read).toHaveBeenCalledWith('ROAM_API_KEY');
    expect(requestCredential(roam, registry, env, 'win32')).toBe(stored);
    expect(await configuredCredentialDisplay(roam, registry, 'win32', inherited, configured, read)).toEqual(maskCredential(stored));
    expect(await configuredCredentialDisplay(roam, registry, 'win32', inherited, configured, async () => '')).toEqual(maskCredential(nextKey));
    expect(await configuredCredentialDisplay(roam, registry, 'win32', inherited, configured, async () => undefined)).toEqual(maskCredential(nextKey));
    expect(await configuredCredentialDisplay(roam, registry, 'win32', inherited, undefined, async () => undefined)).toEqual(maskCredential(activeKey));
    expect(await configuredCredentialDisplay(openai, registry, 'win32', inherited, configured, async () => undefined)).toEqual(maskCredential(inherited.OPENAI_API_KEY));
    expect(await configuredCredentialDisplay(roam, registry, 'win32', {}, {}, async () => undefined)).toEqual({ kind: 'not-configured' });
    const failure = vi.fn(async () => { throw new Error(activeKey); });
    expect(await configuredCredentialDisplay(roam, registry, 'win32', {}, {}, failure)).toEqual({ kind: 'identity-unavailable' });
    for (const id of ['claude-cli', 'codex-cli']) {
      const readCli = vi.fn();
      expect(await configuredCredentialDisplay(routeForConnectionId(id, 'fixture', registry), registry, 'win32', {}, {}, readCli)).toEqual({ kind: 'cli-managed-sign-in' });
      expect(readCli).not.toHaveBeenCalled();
    }
  });

  it('keeps active generation independent from unused next-start keys and route switches', () => {
    const active = { connectionId: 'roam', profileRevision: 1, generation: 3, credential: maskCredential(activeKey) };
    expect(credentialDisplayRow('roam', maskCredential(nextKey), active)).toEqual({ agentName: undefined, active, nextStart: maskCredential(nextKey) });
    expect(credentialDisplayRow('openai', maskCredential(nextKey), active).active).toBeUndefined();
    expect(credentialDisplayRow('roam', maskCredential(undefined), active).active).toEqual(active);
    const equalMask = fake('fake', 'OLD!').replace('invented', 'different');
    expect(equalMask).not.toBe(activeKey);
    expect(maskCredential(equalMask)).toEqual(active.credential);
    expect(credentialDisplayRow('roam', maskCredential(equalMask), { ...active, generation: 4 }).active?.generation).toBe(4);
  });
});
