import { afterEach, expect, it } from 'vitest';
import { AdminPolicyLoader } from '../AdminPolicyLoader';
import type { PolicyRead } from '../AdminPolicyAdapter';
import { installAdminPolicy, refreshAdminPolicy } from '../AuthoritySettings';
import { managedPolicyPresentation, managedPolicyLines, managedPolicyNotice, autonomyChoiceManagedRefusal } from '../ManagedPolicyPresentation';

const choices = { command: 'ask', allowedCommands: ['echo user'], write: 'none', web: 'allow', autonomy: 'full-access' } as const;
const policy = (fields: object): PolicyRead => ({ kind: 'bytes', bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 'synthetic', ...fields })) });
let read: PolicyRead;
let stop: (() => void) | undefined;
async function start(value: PolicyRead) {
  read = value;
  stop = await installAdminPolicy(new AdminPolicyLoader({ read: async () => read }), () => {});
  await refreshAdminPolicy();
}
afterEach(() => { stop?.(); stop = undefined; });

it('reports the independent command predicates and the effective dimensions, not overwritten saved choices', async () => {
  await start(policy({ commands: { mode: 'allowlist', allowedCommands: ['echo admin'] }, writes: 'ask', publicWebAccess: 'ask', autonomy: 'workspace' }));
  const view = managedPolicyPresentation(choices);
  expect(view.commandDetails).toContain('ask (saved/project templates: echo user) intersected with organization allowlist (organization templates: echo admin)');
  expect(view.commands).toBe('Your organization limits which commands can run. See Commands in Settings.');
  expect(view.writes).toBe('UnodeAi asks before file edits it manages. Your organization requires this approval.');
  expect(view.web).toContain('requires approval for public web access');
  expect(view.autonomy).toContain('Autonomy to Approve for me. Your choice is saved.');
  expect(view.web).toContain('Providers and other connections can still receive data.');
  expect(autonomyChoiceManagedRefusal('full-access')).toContain('Your organization limits this choice');
  expect(autonomyChoiceManagedRefusal('review')).toBeUndefined();
  expect(managedPolicyPresentation({ ...choices, command: 'none', web: 'off', memberAutonomy: 'review' }).commands).toContain('Commands are off.');
  expect(managedPolicyPresentation({ ...choices, web: 'off', memberAutonomy: 'review' }).web).toContain('Public web searches and page fetches are off.');
  expect(managedPolicyPresentation({ ...choices, memberAutonomy: 'review' }).autonomy).toBe('Autonomy uses Ask for approval.');
  read = { kind: 'absent', verified: true }; await refreshAdminPolicy();
  expect(managedPolicyLines(managedPolicyPresentation(choices))).toEqual([]);
  expect(choices.autonomy).toBe('full-access');
  expect(autonomyChoiceManagedRefusal('full-access')).toBeUndefined();
});

it('names the organization only when its policy sets the effective choice', async () => {
  await start(policy({ writes: 'none', publicWebAccess: 'allow', autonomy: 'workspace' }));
  const own = managedPolicyPresentation({ ...choices, write: 'ask', web: 'ask', memberAutonomy: 'review' });
  expect(own.writes).toBe('UnodeAi asks before file edits it manages.');
  expect(own.web).toBe('Public web access requires approval. Providers and other connections can still receive data.');
  expect(own.autonomy).toBe('Autonomy uses Ask for approval.');

  read = policy({ writes: 'ask', publicWebAccess: 'ask', autonomy: 'workspace' });
  await refreshAdminPolicy();
  const managed = managedPolicyPresentation(choices);
  expect(managed.writes).toBe('UnodeAi asks before file edits it manages. Your organization requires this approval.');
  expect(managed.web).toContain('Your organization requires approval');
  expect(managed.autonomy).toContain('Your organization sets Autonomy to Approve for me.');
  const off = managedPolicyPresentation({ ...choices, web: 'off', effectiveWrite: 'off' });
  expect(off.web).toBe('Public web searches and page fetches are off. Providers and other connections can still receive data.');
  expect(off.writes).toBe('File editing is off.');
});

it('publishes the persistent warning-only status and clears it on verification, retaining the last verified policy on failure', async () => {
  await start({ kind: 'unverifiable', reason: 'synthetic' });
  const warning = managedPolicyPresentation(choices);
  expect(warning).toEqual({ notice: expect.stringContaining('They weren’t applied.') });
  expect(managedPolicyLines(warning)).toEqual([warning.notice]);
  expect(autonomyChoiceManagedRefusal('workspace')).toBeUndefined();
  expect(autonomyChoiceManagedRefusal('review')).toBeUndefined();
  read = policy({ publicWebAccess: 'off' }); await refreshAdminPolicy();
  expect(managedPolicyNotice()).toBeUndefined();
  expect(managedPolicyLines(managedPolicyPresentation(choices))).toHaveLength(1);
  read = { kind: 'unverifiable', reason: 'synthetic replacement' }; await refreshAdminPolicy();
  expect(managedPolicyNotice()).toContain('previous organization settings still apply');
  read = { kind: 'absent', verified: true }; await refreshAdminPolicy();
  expect(managedPolicyNotice()).toBeUndefined();
  expect(managedPolicyLines(managedPolicyPresentation(choices))).toEqual([]);
});

it('does not add anything to an initially unmanaged machine', async () => {
  await start({ kind: 'absent', verified: true });
  expect(managedPolicyPresentation(choices)).toEqual({});
  expect(managedPolicyNotice()).toBeUndefined();
});

it('does not imply that the organization changed a matching Full access choice', async () => {
  await start(policy({ autonomy: 'full-access' }));
  expect(managedPolicyPresentation(choices).autonomy).toBe('Your organization sets Autonomy to Full access.');
});
