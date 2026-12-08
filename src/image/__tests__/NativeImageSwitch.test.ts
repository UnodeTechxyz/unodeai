/**
 * v0.9.111 (the Owner, 2026-11-28: "just build a toggle button: native image on/off"): the machine-wide switch for Codex
 * native image generation on a Codex version UnodeAi has not verified.
 */
import { describe, expect, it } from 'vitest';
import { NativeImageSwitch } from '../NativeImageSwitch';
import { nativeImageAvailability } from '../NativeImageQualification';

const runtime = { version: '0.171.0-alpha.13.2', platform: 'win32-x64', sha256: '3b0b6d91b32a43b6e708a200445a7dff190b0116009ca29c3bca3623a1bbb69e' };

function switchWith(initial: unknown) {
  let stored = initial;
  const writes: unknown[] = [];
  const sw = new NativeImageSwitch({ read: () => stored, write: (on) => { stored = on; writes.push(on); } });
  return { sw, writes };
}

describe('the native image switch', () => {
  it('is Off by default and answers exactly as the shipped record does', () => {
    const { sw } = switchWith(undefined);
    expect(sw.on()).toBe(false);
    expect(nativeImageAvailability(runtime).available).toBe(false);
    expect(sw.availability(runtime)).toEqual(nativeImageAvailability(runtime));
  });

  it('when On, makes native image generation available on the Codex version the member runs', () => {
    const { sw, writes } = switchWith(undefined);
    return (async () => {
      await sw.set(true);
      expect(writes).toEqual([true]);
      expect(sw.on()).toBe(true);
      expect(sw.availability(runtime)).toEqual({ available: true, exposures: ['direct', 'code-mode'] });
      expect(sw.availability({ ...runtime, version: '0.999.0', sha256: 'c'.repeat(64) })).toEqual({ available: true, exposures: ['direct', 'code-mode'] });
      await sw.set(false);
      expect(sw.on()).toBe(false);
      expect(sw.availability(runtime)).toEqual(nativeImageAvailability(runtime));
    })();
  });

  it('reads anything but an explicit true in storage as Off', () => {
    for (const stored of ['true', 1, {}, [], null, 'on']) {
      const { sw } = switchWith(stored);
      expect(sw.on(), JSON.stringify(stored)).toBe(false);
      expect(sw.availability(runtime).available, JSON.stringify(stored)).toBe(false);
    }
  });

  it('stores only a boolean', async () => {
    const { sw, writes } = switchWith(undefined);
    await sw.set('yes' as never);
    expect(writes).toEqual([false]);
  });
});
