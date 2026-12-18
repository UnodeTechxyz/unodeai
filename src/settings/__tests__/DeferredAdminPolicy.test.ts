import { expect, it, vi } from 'vitest';
import { AdminPolicyLoader } from '../AdminPolicyLoader';
import type { PolicyRead } from '../AdminPolicyAdapter';
import { activeAdminPolicy, adminCommandMode, adminPolicyIdentity, adminPolicyStatus, effectiveAdminAutonomy,
  effectiveAdminPermission, effectiveAdminWebAccess, ensureAdminPolicyRead, installAdminPolicy, refreshAdminPolicy, watchNativeAdminRestrictions } from '../AuthoritySettings';

it('refuses to decide while the installed policy is unread', async () => {
  const stop = await installAdminPolicy(new AdminPolicyLoader({ read: async () => ({ kind: 'absent', verified: true }) }), vi.fn());
  try {
    expect(adminPolicyStatus()?.kind).toBe('not-read');
    for (const decide of [activeAdminPolicy, adminCommandMode, adminPolicyIdentity,
      () => effectiveAdminPermission('writes', 'allow'), () => effectiveAdminWebAccess('allow'),
      () => effectiveAdminAutonomy('full-access', 'full-access'), () => watchNativeAdminRestrictions('codex', vi.fn())]) {
      expect(decide).toThrow('Organization policy has not been read.');
    }
  } finally { stop(); }
});

it('shares the first decision read with a concurrent surface interaction and enforces its restrictive policy', async () => {
  const result = Promise.withResolvers<PolicyRead>();
  const read = vi.fn(() => result.promise);
  const install = installAdminPolicy(new AdminPolicyLoader({ read }), vi.fn());
  const policy: PolicyRead = { kind: 'bytes', bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 'first', commands: { mode: 'none' }, publicWebAccess: 'off' })) };
  // Also release an implementation that starts its read during installation, so it fails by assertion.
  await Promise.resolve();
  const readsDuringInstall = read.mock.calls.length;
  if (readsDuringInstall > 0) result.resolve(policy);
  const stop = await install;
  try {
    expect(readsDuringInstall).toBe(0);
    const first = refreshAdminPolicy();
    const concurrent = ensureAdminPolicyRead();
    result.resolve(policy);
    await Promise.all([first, concurrent]);
    expect(read).toHaveBeenCalledOnce();
    expect(effectiveAdminPermission('commands', 'allow')).toBe('deny');
    expect(effectiveAdminWebAccess('allow')).toBe('off');
  } finally { stop(); }
});

it('starts polling after the first explicit read completes', async () => {
  vi.useFakeTimers();
  const read = vi.fn(async (): Promise<PolicyRead> => ({ kind: 'absent', verified: true }));
  const loader = new AdminPolicyLoader({ read });
  const change = vi.fn();
  const stop = loader.watch(change);
  try {
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read).not.toHaveBeenCalled();
    await loader.refresh();
    expect(change).toHaveBeenCalledOnce();
    expect(read.mock.calls).toEqual([[false, false]]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read.mock.calls).toEqual([[false, false], [false, true]]);
  } finally { stop(); vi.useRealTimers(); }
});
