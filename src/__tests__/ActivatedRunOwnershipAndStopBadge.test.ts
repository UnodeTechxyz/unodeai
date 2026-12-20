import { beforeAll, expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
// The stop-all flow waits for multiple agents to start and for the badge to refresh.
vi.setConfig({ testTimeout: 60_000 });

import { RunLedger } from '../observability/RunLedger';
import { maintainRunOwnershipTick } from '../observability/RunOwnershipMaintenance';
import { PersistenceManager } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { chatScreen, context, installActivatedExtension, pumpWhile, requests, scripts, workspace } from './support/activatedHarness';

const log: string[] = [];
const badge = {
  text: '', tooltip: '', command: '', visible: false,
  show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {},
};
beforeAll(() => {
  host.overrides['vscode.env.sessionId'] = 'someValue.sessionId';
  host.overrides['vscode.window.createOutputChannel'] = () => ({
    info: (line: string) => log.push(line), warn() {}, error() {}, debug() {}, appendLine() {}, show() {}, dispose() {},
  });
  host.overrides['vscode.window.createStatusBarItem'] = (_alignment: unknown, priority: number) =>
    priority === 102 ? badge : { show() {}, hide() {}, dispose() {} };
});
let screen: ReturnType<typeof chatScreen>;
installActivatedExtension(host, (ready) => { screen = ready.screen; });

it('describes the Stop badge for idle agents and for a running turn', async () => {
  await host.commands.get('unode.agentStart')!('dev');
  expect(badge).toMatchObject({ visible: true, text: '$(debug-stop) Stop 1', tooltip: 'Stop the 1 idle agent.' });

  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  scripts.set('dev-model', async () => { await pending; return { text: 'Done.' }; });
  try {
    await screen.select('dev');
    await screen.send('Start a turn.');
    await pumpWhile(() => !requests.some((request) => request.model === 'dev-model'), screen.pump);
    expect(badge).toMatchObject({ visible: true, text: '$(debug-stop) Stop 1',
      tooltip: 'Stop all 1 agent and end its current turn.' });
    await host.commands.get('unode.agentStart')!('writer');
    expect(badge).toMatchObject({ visible: true, text: '$(debug-stop) Stop 2',
      tooltip: 'Stop all 2 agents and end their current turns.' });
    finish();
    await pumpWhile(() => badge.tooltip !== 'Stop all 2 agents.', screen.pump);
    expect(badge).toMatchObject({ visible: true, text: '$(debug-stop) Stop 2', tooltip: 'Stop all 2 agents.' });
    expect(badge.command).toBe('unode.stopAllAgents');
  } finally {
    finish();
    await host.commands.get('unode.stopAllAgents')!();
  }
  expect(badge.visible).toBe(false);
});

function resolvedIdentities() {
  return log.flatMap((line) => {
    const match = /^\[run-ownership\] resolved source=(\S+) hostInstanceId="([^"]+)" epoch="([^"]+)"\.$/.exec(line);
    return match ? [{ source: match[1], hostInstanceId: match[2], epoch: match[3] }] : [];
  });
}

it('isolates two activations under the telemetry-off placeholder and honors the foreign lease', async () => {
  const [first] = resolvedIdentities();
  expect(first).toBeDefined();
  const firstHost = { hostInstanceId: first.hostInstanceId, epoch: first.epoch };
  const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  const writer = new PersistenceManager(context as never, undefined, () => workspace, firstHost, undefined, state);
  const owner = new RunLedger([], { host: firstHost });
  const heartbeat = Date.now();
  const at = (age: number) => new Date(heartbeat + age).toISOString();
  owner.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'foreign-live', requestedAgent: 'dev', agentId: 'dev',
    instruction: 'Keep working.', originCorrelationId: 'foreign-request', dispatchedAt: at(0) });
  await writer.saveRuns(owner.snapshot());

  // The first host stays open. The peer gets a fresh module and its own subscriptions, with shared workspace state.
  const firstExtension = await import('../extension');
  vi.resetModules();
  const peerLedgerType = (await import('../observability/RunLedger')).RunLedger;
  const reconcile = vi.spyOn(peerLedgerType.prototype, 'reconcileRestoredActiveDelegations');
  const peer = await import('../extension');
  const peerContext = { ...context, subscriptions: [] as typeof context.subscriptions };
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(heartbeat);
  try {
    await peer.activate(peerContext as never);
    const identities = resolvedIdentities();
    expect(identities).toHaveLength(2);
    const second = identities[1];
    expect(second.hostInstanceId).not.toBe(first.hostInstanceId);
    expect(second.epoch).not.toBe(first.epoch);
    for (const identity of identities) {
      expect(identity.source).toBe('randomUUID');
      expect(identity.hostInstanceId).toMatch(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
    }
    expect(log).toContainEqual(expect.stringContaining('activation handle="foreign-live" branch=foreign-owner-lease-active action=keep-active'));

    const observer = reconcile.mock.contexts[0] as RunLedger;
    const reader = new PersistenceManager(peerContext as never, undefined, () => workspace, second, undefined, state);
    const maintenance = { previousTickAtMs: heartbeat };
    const load = (observedAt: string) => reader.loadRuns(observedAt);
    const row = () => observer.snapshot().flatMap((run) => run.delegations).find((item) => item.handle === 'foreign-live');
    expect(row()).toMatchObject({ state: 'active', owner: { ...firstHost, heartbeatAt: at(0) } });
    await maintainRunOwnershipTick(observer, load, maintenance, at(29_999));
    expect(row()?.state).toBe('active');
    const oldShard = `roam.runs.host.${first.hostInstanceId}`;
    expect(state.keys()).toContain(oldShard);
    await maintainRunOwnershipTick(observer, load, maintenance, at(30_000));
    expect(row()).toMatchObject({ state: 'interrupted', interruption: { reason: 'host-restarted', detectedAt: at(30_000) } });
    expect(state.keys()).not.toContain(oldShard);
  } finally {
    vi.useRealTimers();
    reconcile.mockRestore();
    await peer.deactivate();
    for (const sub of peerContext.subscriptions.splice(0)) sub.dispose();
    await firstExtension.deactivate();
  }
});
