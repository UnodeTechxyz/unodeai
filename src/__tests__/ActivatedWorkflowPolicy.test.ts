import { beforeAll, expect, it, vi } from 'vitest';
import { adminPolicyStatus } from '../settings/AuthoritySettings';
import { MessageBus } from '../bus/MessageBus';
import { PersistenceManager } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { isolateActivatedCli } from './support/activatedCliIsolation';
import { agent, base, context, installActivatedExtension, requests, workspace } from './support/activatedHarness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
const adapter = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../settings/AdminPolicyLoader', async importOriginal => ({
  ...await importOriginal<typeof import('../settings/AdminPolicyLoader')>(),
  createAdminPolicyAdapter: () => adapter,
}));

const reads: Array<{ chatRegistered: boolean; requests: number }> = [];
const dispatches: unknown[] = [];
beforeAll(async () => {
  const send = MessageBus.prototype.send;
  vi.spyOn(MessageBus.prototype, 'send').mockImplementation(function (this: MessageBus, ...args) {
    if (args[2] === 'task.assign' && args[5] === 'returning') dispatches.push(adminPolicyStatus());
    return send.apply(this, args);
  });
  adapter.read.mockImplementation(async () => {
    reads.push({ chatRegistered: host.views.has('unode.chat'), requests: requests.length });
    return { kind: 'bytes', bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 'before-redispatch', commands: { mode: 'none' } })) };
  });
  const persistence = new PersistenceManager(context as never, undefined, () => workspace, undefined, undefined,
    new RootScopedWorkspaceState(context.workspaceState as never, workspace));
  await persistence.saveWorkflows([{
    id: 'returning', origin: 'builtin', config: { id: 'code-review', name: 'Retained workflow', steps: [
      { id: 'review', from: 'workflow', to: 'pm', action: 'Resume the retained synthetic review.', autoTransition: false },
    ] }, status: 'running', currentStep: 'review', startedAt: '', context: {},
  }]);
  // Load the extension under this suite's hook budget before the shared fixture's 30 s activation hook.
  isolateActivatedCli(base);
  await import('../extension');
});
let screen: Parameters<Parameters<typeof installActivatedExtension>[1]>[0]['screen'];
const pm = agent('pm', 'pm', 'PM', 'pm-model');
pm.autonomyMode = 'full-access';
installActivatedExtension(host, (ready) => { screen = ready.screen; }, { agents: [pm] });

it('shows a neutral disabled Autonomy control for saved Full access while policy is unread', () => {
  const page = screen.page();
  expect(page.elements.get('autonomyButton')).toMatchObject({ textContent: 'Autonomy', disabled: true });
  expect(page.elements.get('autonomyMenu')).toMatchObject({ hidden: true, children: [] });
});

it('reads policy on trusted input before a retained workflow redispatches', async () => {
  expect(reads).toEqual([]);
  expect(dispatches).toEqual([]);
  const page = screen.page();
  for (const listener of page.listeners.click ?? []) listener({ isTrusted: true, target: page.body, preventDefault() {}, stopPropagation() {} });
  await screen.pump();
  expect(reads[0]).toEqual({ chatRegistered: true, requests: 0 });
  await vi.waitFor(async () => {
    await screen.pump();
    expect(page.elements.get('autonomyButton')).toMatchObject({ textContent: 'Full access', disabled: false });
  });
  await vi.waitFor(() => expect(dispatches).toEqual([expect.objectContaining({ kind: 'verified',
    policy: expect.objectContaining({ revision: 'before-redispatch', commands: { mode: 'none', allowedCommands: [] } }) })]));
});
