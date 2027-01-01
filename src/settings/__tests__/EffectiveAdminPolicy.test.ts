import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminPolicyLoader } from '../AdminPolicyLoader';
import type { PolicyRead } from '../AdminPolicyAdapter';
import { adminPolicyInstalled, adminPolicyStatus, installAdminPolicy, refreshAdminPolicy, effectiveAdminAutonomy, effectiveAdminPermission, watchNativeAdminRestrictions, readUnodeSetting } from '../AuthoritySettings';
import { gateShellCommand } from '../../backend/ShellCommandGate';
import { AgentRosterEdits } from '../../host/AgentRosterEdits';
import { CommandPolicy } from '../../backend/CommandPolicy';
import { declaredDirectShellIdentity } from '../../backend/CommandShell';
import { resolveWebAccessPolicy } from '../../backend/WebAccessPolicy';
import { resolveAutonomyPolicy } from '../AutonomyPolicy';
import type { AgentConfig } from '../../types';
import { WorkspaceTools } from '../../backend/WorkspaceTools';
import { AgentConfigBuilder } from '../../roles/RoleConfig';
import { applySavedPermissions, seedPortableTeamMembers } from '../../state/TeamRosterRestore';

const shell = { shell: declaredDirectShellIdentity() };
const bytes = (policy: object): PolicyRead => ({
  kind: 'bytes', bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 'fixture', ...policy })),
});
let read: PolicyRead;
let dispose: (() => void) | undefined;
const notice = vi.fn();
async function setup(initial: PolicyRead) {
  read = initial;
  dispose = await installAdminPolicy(new AdminPolicyLoader({ read: async () => read }), notice);
  await refreshAdminPolicy();
}
afterEach(() => { dispose?.(); dispose = undefined; notice.mockClear(); });

it('reserves the policy slot before the first read and keeps the snapshot if a notice subscriber fails', async () => {
  const initialRead = Promise.withResolvers<PolicyRead>();
  const startupError = new Error('synthetic notice failure');
  dispose = await installAdminPolicy(new AdminPolicyLoader({ read: () => initialRead.promise }), () => {
    throw startupError;
  });
  const first = refreshAdminPolicy();
  const readyWhilePending = adminPolicyInstalled();
  const competingRead = vi.fn(async (): Promise<PolicyRead> => ({ kind: 'absent', verified: true }));
  const second = await installAdminPolicy(new AdminPolicyLoader({ read: competingRead }), notice)
    .catch((error: unknown) => error);
  initialRead.resolve({ kind: 'unverifiable', reason: 'synthetic verification failure' });
  await first;
  if (typeof second === 'function') second();

  expect(second).toEqual(new Error('An administrator policy loader is already active in this process.'));
  expect(competingRead).not.toHaveBeenCalled();
  expect(readyWhilePending).toBe(true);
  expect(adminPolicyStatus()?.kind).toBe('unverifiable');
  dispose();
  expect(adminPolicyInstalled()).toBe(false);
  await setup(bytes({ commands: { mode: 'none' } }));
  expect(adminPolicyInstalled()).toBe(true);
  expect(new CommandPolicy('all').check('echo fixture', shell).allowed).toBe(false);
});

it('publishes the installed loader after watcher registration and releases the slot on setup failure', async () => {
  const read = vi.fn(async (): Promise<PolicyRead> => ({ kind: 'absent', verified: true }));
  const loader = new AdminPolicyLoader({ read });
  const failure = new Error('synthetic watcher setup failure');
  vi.spyOn(loader, 'watch').mockImplementationOnce(() => {
    expect(adminPolicyInstalled()).toBe(false);
    throw failure;
  });
  await expect(installAdminPolicy(loader, notice)).rejects.toBe(failure);
  expect(adminPolicyInstalled()).toBe(false);
  dispose = await installAdminPolicy(loader, notice);
  expect(adminPolicyInstalled()).toBe(true);
  expect(read).not.toHaveBeenCalled();
});

it('keeps the current retained policy when another install or an old disposer reaches the slot', async () => {
  const loader = new AdminPolicyLoader({ read: async () => read });
  read = bytes({ commands: { mode: 'none' } });
  const oldDispose = await installAdminPolicy(loader, notice);
  await refreshAdminPolicy();
  oldDispose();
  dispose = await installAdminPolicy(loader, notice);
  read = { kind: 'absent', verified: false };
  await refreshAdminPolicy();
  const retained = adminPolicyStatus();
  expect(retained?.kind).toBe('retained');
  await expect(installAdminPolicy(loader, notice)).rejects.toThrow('administrator policy loader is already active');
  oldDispose();
  expect(adminPolicyInstalled()).toBe(true);
  expect(adminPolicyStatus()).toBe(retained);
  expect(new CommandPolicy('all').check('echo fixture', shell).allowed).toBe(false);
});

it('stops polling when the policy owner disposes', async () => {
  vi.useFakeTimers();
  try {
    const probe = vi.fn(async (): Promise<PolicyRead> => ({ kind: 'absent', verified: true }));
    const loader = new AdminPolicyLoader({ read: probe });
    dispose = await installAdminPolicy(loader, notice);
    await loader.refresh();
    const readsBeforeDispose = probe.mock.calls.length;
    dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probe).toHaveBeenCalledTimes(readsBeforeDispose);
  } finally {
    vi.useRealTimers();
  }
});

describe('effective administrator decisions', () => {
  it('preserves the independent unmanaged choices', async () => {
    await setup({ kind: 'absent', verified: true });
    expect(new CommandPolicy('all').check('echo fixture', shell).allowed).toBe(true);
    expect(effectiveAdminPermission('writes', 'allow')).toBe('allow');
    expect(resolveWebAccessPolicy('allow', true)).toEqual({ allow: true });
    expect(effectiveAdminAutonomy('workspace', 'full-access')).toBe('full-access');
  });
  it('independently intersects command predicates without adding templates', async () => {
    await setup(bytes({ commands: { mode: 'allowlist', allowedCommands: ['echo fixture'] } }));
    expect(new CommandPolicy('all').check('echo fixture', shell).allowed).toBe(true);
    expect(new CommandPolicy('all').check('echo other', shell).allowed).toBe(false);
    expect(new CommandPolicy('ask').check('echo fixture', shell).ask).toBe(true);
    expect(new CommandPolicy('allowlist', ['echo other']).check('echo fixture', shell).allowed).toBe(false);
    expect(new CommandPolicy('none').check('echo fixture', shell).allowed).toBe(false);
  });
  it('applies managed write, web and autonomy restrictions at the existing resolvers', async () => {
    await setup(bytes({ writes: 'ask', publicWebAccess: 'off', autonomy: 'review' }));
    const policy = resolveAutonomyPolicy({ config: { autonomyMode: 'full-access' } as AgentConfig,
      backend: 'openai-compat', defaultMode: 'full-access', trusted: true, commandMode: 'all', writeApproval: 'none' });
    expect(policy.fullFileAccess).toBe(false);
    expect(policy.writeReview).toBe(true);
    expect(policy.commandReview).toBe(true);
    expect(resolveWebAccessPolicy('allow', true)?.allow).toBe(false);
  });
  it('stops commands and asks before writes also for a member with the saved permissions of its team file', async () => {
    const scope = { workspaceRoot: process.cwd(), trusted: true };
    const [member] = applySavedPermissions(seedPortableTeamMembers([new AgentConfigBuilder().fromTemplate('senior-dev').build()], scope), scope);
    expect(member.allowedTools).toEqual(expect.arrayContaining(['write', 'execute']));
    await setup(bytes({ commands: { mode: 'none' }, writes: 'ask' }));
    const tools = new WorkspaceTools(scope.workspaceRoot, new Set(member.allowedTools), 'test', undefined, new CommandPolicy('all'));
    expect((await tools.run('run_command', { command: 'echo fixture' })).status).toBe('refused');
    expect(resolveAutonomyPolicy({ config: member, backend: 'openai-compat', defaultMode: 'full-access', trusted: true,
      commandMode: 'all', writeApproval: 'none' }).writeReview).toBe(true);
    read = { kind: 'absent', verified: true };
    await refreshAdminPolicy();
    expect(await tools.run('run_command', { command: 'echo fixture' })).toMatchObject({ status: 'success' });
  });
  it('never loosens a stricter user or member choice', async () => {
    await setup(bytes({ commands: { mode: 'all' }, writes: 'none', publicWebAccess: 'allow', autonomy: 'full-access' }));
    expect(new CommandPolicy('none').check('echo fixture', shell).allowed).toBe(false);
    expect(effectiveAdminPermission('writes', 'ask')).toBe('ask');
    expect(resolveWebAccessPolicy('off', true)?.allow).toBe(false);
    expect(effectiveAdminAutonomy('review', 'full-access')).toBe('review');
    expect(effectiveAdminAutonomy('full-access', 'workspace')).toBe('workspace');
  });
  it('uses unmanaged choices on an unverifiable initial policy, then enforces verified and retained revisions', async () => {
    await setup({ kind: 'unverifiable', reason: 'synthetic verification failure' });
    expect(notice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('so it is not applied'));
    expect(new CommandPolicy('all').check('echo fixture', shell).allowed).toBe(true);
    expect(effectiveAdminPermission('writes', 'allow')).toBe('allow');
    expect(resolveWebAccessPolicy('allow', true)?.allow).toBe(true);
    expect(effectiveAdminAutonomy('full-access', 'full-access')).toBe('full-access');
    expect(readUnodeSetting({ get: <T>(_key: string, fallback: T) => fallback, inspect: <T>() => ({ globalValue: 'all' as T }) }, 'commandApproval', 'none')).toBe('all');
    read = bytes({ commands: { mode: 'none' }, writes: 'ask', publicWebAccess: 'off', autonomy: 'review' });
    const expectEnforced = () => {
      expect(new CommandPolicy('all').check('echo fixture', shell).allowed).toBe(false);
      expect(effectiveAdminPermission('writes', 'allow')).toBe('ask');
      expect(resolveWebAccessPolicy('allow', true)?.allow).toBe(false);
      expect(effectiveAdminAutonomy('full-access', 'full-access')).toBe('review');
    };
    await refreshAdminPolicy();
    expectEnforced();
    read = { kind: 'unverifiable', reason: 'synthetic invalid replacement' };
    await refreshAdminPolicy();
    expectEnforced();
    expect(notice).toHaveBeenLastCalledWith(expect.stringContaining('retaining last trusted revision'));
    read = { kind: 'absent', verified: true };
    await refreshAdminPolicy();
    expect(new CommandPolicy('all').check('echo fixture', shell).allowed).toBe(true);
    expect(effectiveAdminPermission('writes', 'allow')).toBe('allow');
    expect(resolveWebAccessPolicy('allow', true)?.allow).toBe(true);
    expect(effectiveAdminAutonomy('full-access', 'full-access')).toBe('full-access');
  });
  // Vendor x dimension: Claude mediates commands/writes/web, but cannot sandbox shell reach.
  // Codex represents sandbox reach and web natively; Review also implies write/command review.
  it.each([
    ['claude', 'commands', { commands: { mode: 'none' } }, 'mediated'],
    ['claude', 'writes', { writes: 'ask' }, 'mediated'],
    ['claude', 'publicWebAccess', { publicWebAccess: 'off' }, 'mediated'],
    ['claude', 'autonomy', { autonomy: 'workspace' }, 'warned'],
    ['codex', 'commands', { commands: { mode: 'none' } }, 'warned'],
    ['codex', 'writes', { writes: 'ask' }, 'warned'],
    ['codex', 'publicWebAccess', { publicWebAccess: 'off' }, 'native'],
    ['codex', 'autonomy', { autonomy: 'workspace' }, 'native'],
    ['codex', 'autonomy', { autonomy: 'review' }, 'warned'],
  ] as const)('%s %s is %s: %s', async (vendor, dimension, restriction, enforcement) => {
    await setup(bytes(restriction));
    const runtime = vi.fn();
    const stop = watchNativeAdminRestrictions(vendor, runtime);
    try {
      if (enforcement === 'warned') {
        expect(runtime).toHaveBeenCalledTimes(1);
        expect(runtime.mock.calls[0][0]).toContain(dimension);
        expect(runtime.mock.calls[0][0]).toContain('launch');
        expect(runtime.mock.calls[0][0]).toContain('Extension-mediated controls still apply');
        if (vendor === 'codex' && dimension === 'autonomy') {
          expect(runtime.mock.calls[0][0]).toContain('write and command review');
          expect(runtime.mock.calls[0][0]).toContain('native writes and sandboxed commands');
        }
      } else expect(runtime).not.toHaveBeenCalled();
      await refreshAdminPolicy();
      expect(runtime).toHaveBeenCalledTimes(enforcement === 'warned' ? 1 : 0);
    } finally { stop(); }
  });
  it('does not repeat notices for mediated changes, but warns on a new unrepresentable restriction', async () => {
    await setup(bytes({ commands: { mode: 'ask' } }));
    const runtime = vi.fn();
    const stop = watchNativeAdminRestrictions('codex', runtime);
    try {
      expect(runtime).toHaveBeenCalledTimes(1);
      read = bytes({ commands: { mode: 'ask' }, publicWebAccess: 'off' });
      await refreshAdminPolicy();
      expect(runtime).toHaveBeenCalledTimes(1);
      read = bytes({ commands: { mode: 'none' }, publicWebAccess: 'off' });
      await refreshAdminPolicy();
      expect(runtime).toHaveBeenCalledTimes(2);
      expect(runtime.mock.calls[1][0]).toContain('running-session');
      expect(runtime.mock.calls[1][0]).not.toContain('publicWebAccess');
    } finally { stop(); }
  });
  it('warns once for tightened dimensions held by a running Codex request, not idle or adopted projections', async () => {
    await setup({ kind: 'absent', verified: true });
    const runtime = vi.fn();
    const claude = vi.fn();
    let held = { autonomy: false, publicWebAccess: false };
    const stop = watchNativeAdminRestrictions('codex', runtime, () => held);
    const stopClaude = watchNativeAdminRestrictions('claude', claude, () => held);
    try {
      read = bytes({ publicWebAccess: 'ask' });
      await refreshAdminPolicy();
      expect(runtime).not.toHaveBeenCalled(); // idle
      read = bytes({});
      await refreshAdminPolicy();
      held = { autonomy: true, publicWebAccess: true };
      read = bytes({ autonomy: 'workspace', publicWebAccess: 'off' });
      await refreshAdminPolicy();
      expect(runtime).toHaveBeenCalledTimes(1);
      expect(runtime.mock.calls[0][0]).toContain('autonomy and publicWebAccess');
      expect(runtime.mock.calls[0][0]).toContain('next request');
      expect(runtime.mock.calls[0][0]).toContain('extension-mediated controls apply now');
      expect(claude.mock.calls.flat().join(' ')).not.toContain('next request');
      await refreshAdminPolicy();
      read = bytes({ autonomy: 'workspace', publicWebAccess: 'off', revision: 'same restrictions' });
      await refreshAdminPolicy();
      expect(runtime).toHaveBeenCalledTimes(1);
      held = { autonomy: false, publicWebAccess: false }; // next request adopted restrictions
      read = bytes({ autonomy: 'full-access', publicWebAccess: 'allow' });
      await refreshAdminPolicy();
      read = bytes({ autonomy: 'workspace', publicWebAccess: 'ask' });
      await refreshAdminPolicy();
      expect(runtime).toHaveBeenCalledTimes(1);
    } finally { stop(); stopClaude(); }
  });
  it.each([
    ['workspace', 'approve-for-me'], ['review', 'ask-for-approval'], ['full-access', 'full-access'],
  ] as const)('uses %s admin autonomy for explicit and legacy native profiles', async (autonomy, expected) => {
    await setup(bytes({ autonomy }));
    const configs = [{ autonomyMode: 'full-access' }, { codexPermissionProfile: 'full-access' }] as AgentConfig[];
    const resolve = (config: AgentConfig) => resolveAutonomyPolicy({ config, backend: 'codex', defaultMode: 'full-access',
      trusted: true, commandMode: 'all', writeApproval: 'none' });
    const originals = JSON.stringify(configs);
    for (const config of configs) {
      expect(resolve(config)).toMatchObject({ codexProfile: expected, organizationLimitsCodex: autonomy !== 'full-access' });
    }
    read = { kind: 'absent', verified: true };
    await refreshAdminPolicy();
    for (const config of configs) expect(resolve(config)).toMatchObject({ codexProfile: 'full-access', organizationLimitsCodex: false });
    expect(JSON.stringify(configs)).toBe(originals);
  });
});

describe('live decision boundaries', () => {
  it('refreshes the policy before a mediated benign command without dispatching any process', async () => {
    await setup({ kind: 'absent', verified: true });
    read = bytes({ commands: { mode: 'none' } });
    const result = await gateShellCommand({ command: 'echo fixture', shell: shell.shell,
      cwd: process.cwd(), roots: [process.cwd()], source: 'host', commandPolicy: new CommandPolicy('all') });
    expect(result).toMatchObject({ ok: false, kind: 'policy' });
  });
  it('refreshes at the replacement and member commit boundary while preserving stored choices', async () => {
    await setup({ kind: 'absent', verified: true });
    const member = { id: 'fixture', autonomyMode: 'full-access' } as AgentConfig;
    const persist = vi.fn(async (_members: AgentConfig[]) => undefined);
    const roster = new AgentRosterEdits({ beforeDecision: refreshAdminPolicy, members: () => [member],
      revision: () => 0, currentWorkspace: () => true, persist });
    read = bytes({ autonomy: 'review' });
    await roster.replace(() => true, async () => {
      expect(effectiveAdminAutonomy('full-access', member.autonomyMode!)).toBe('review');
      return true;
    });
    read = bytes({ autonomy: 'workspace' });
    const candidate = { ...member };
    expect(await roster.commit(candidate, member, () => true, () => {
      expect(effectiveAdminAutonomy('full-access', candidate.autonomyMode!)).toBe('workspace');
    })).toBe(true);
    expect(persist.mock.calls[0][0][0].autonomyMode).toBe('full-access');
  });
});
