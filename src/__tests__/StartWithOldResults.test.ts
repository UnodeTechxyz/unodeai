import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

import { ResultDeliveryHost, type ResultDeliveryHostPort } from '../host/orchestration/ResultDeliveryHost';
import { RunLedger, type RunRecord } from '../observability/RunLedger';
import { PersistenceManager } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { workspaceRootIdentity } from '../state/WorkspaceRootIdentity';
import type { SessionManager } from '../session/SessionManager';
import { isolateActivatedCli } from './support/activatedCliIsolation';
import { base, context, fakeFetch, flush, installActivatedExtension, latestUser, memento, scripts, workspace } from './support/activatedHarness';

const oldHost = { hostInstanceId: 'ended-host', epoch: 'old' };
const newHost = { hostInstanceId: 'recovery-host', epoch: 'new' };
const dispatchedAt = '2020-01-01T00:00:00.000Z';
const handle = (index: number) => `old-result-${index}`;
const delegations = (runs: RunRecord[]) => runs.flatMap(run => run.delegations);

function oldResults(count: number, delivered: boolean): RunLedger {
  const ledger = new RunLedger([], { host: oldHost });
  for (let index = 0; index < count; index++) {
    const id = handle(index);
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: id, requestedAgent: 'dev', agentId: 'dev',
      dispatchedAt, instruction: 'Synthetic old work', originCorrelationId: 'same-run' });
    ledger.recordResultSettlement(ledger.resultIdentity('pm', id)!, 'ready');
    if (delivered) ledger.recordDeliveryDelivered(id, 'collect-ready', dispatchedAt);
  }
  return ledger;
}

function persistenceFixture() {
  const state = memento();
  const persistence = new PersistenceManager({ workspaceState: state } as never, undefined, () => workspace);
  const degraded = vi.fn();
  persistence.setPersistenceReporter(degraded);
  return { state, persistence, degraded };
}

function deliveryFixture(ledger: RunLedger, persistence: PersistenceManager, folder: string, workspaceId = 'a'.repeat(64)) {
  const recoveryReady = vi.fn();
  const recordDelivery = vi.fn(async () => {});
  const delivery = new ResultDeliveryHost({
    ledger, persistence, storageUri: { scheme: 'file', fsPath: join(base, folder) }, workspaceId,
    assertCurrent: () => {},
    owns: () => true,
    archive: () => ({ conversationId: 'pm', messageId: 'synthetic-message' }),
    deliveryReceipt: () => undefined,
    recordDelivery,
    saveLedger: () => persistence.saveRuns(ledger.snapshot()),
    saveArchive: async () => {},
    notice: () => {},
    recoveryReady,
  });
  return { delivery, recoveryReady, recordDelivery };
}

function countLedgerSaves(ledger: RunLedger, persistence: PersistenceManager) {
  const counts = { notifications: 0, snapshots: 0 };
  const capture = ledger.snapshot.bind(ledger);
  vi.spyOn(ledger, 'snapshot').mockImplementation(() => {
    counts.snapshots++;
    return capture();
  });
  ledger.onDidChange(progressOnly => {
    counts.notifications++;
    void persistence.recordRunChange(progressOnly, () => ledger.snapshot())?.catch(() => {});
  });
  return counts;
}

afterEach(() => vi.restoreAllMocks());

it.each([true, false])('adopts 400 results with bounded saves (already delivered: %s)', async delivered => {
  const { state, persistence } = persistenceFixture();
  const ledger = new RunLedger(oldResults(400, delivered).snapshot(), { host: newHost });
  const counts = countLedgerSaves(ledger, persistence);
  const { delivery } = deliveryFixture(ledger, persistence, `batch-${delivered}`);
  const release = Promise.withResolvers<void>();
  let writes = 0;
  const update = state.update;
  vi.spyOn(state, 'update').mockImplementation(async (key, value) => {
    if (key === 'roam.runs' && ++writes === 1) await release.promise;
    await update(key, value);
  });

  const opening = delivery.open();
  const held = { ...counts, writes };
  release.resolve();
  try {
    await opening;
    await delivery.drain();
    const stored = delegations(state.get('roam.runs') as RunRecord[]);
    expect(stored).toHaveLength(400);
    expect(stored.every(row => row.owner?.hostInstanceId === newHost.hostInstanceId)).toBe(true);
    if (!delivered) expect(stored.every(row => row.resultRecovery === 'body-unavailable')).toBe(true);
    expect({ held, drained: { ...counts, writes } }).toEqual({
      held: { notifications: 1, snapshots: 2, writes: 1 },
      drained: { notifications: delivered ? 1 : 2, snapshots: delivered ? 2 : 4, writes: delivered ? 2 : 4 },
    });
  } finally {
    delivery.close();
  }
});

it.each([false, true])('coalesces 300 immediate changes and waits for the right write (reject: %s)', async reject => {
  const { state, persistence, degraded } = persistenceFixture();
  const firstWrite = Promise.withResolvers<void>();
  const nextWrite = Promise.withResolvers<void>();
  const error = new Error('synthetic storage write failed');
  const ledger = new RunLedger([], { host: oldHost });
  ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: handle(0), requestedAgent: 'dev', agentId: 'dev',
    dispatchedAt, instruction: 'Synthetic active work', originCorrelationId: 'same-run' });
  const writes: string[] = [];
  const update = state.update;
  vi.spyOn(state, 'update').mockImplementation(async (key, value) => {
    writes.push(delegations(value as RunRecord[])[0].owner!.heartbeatAt);
    if (writes.length === 1) await firstWrite.promise;
    if (writes.length === 2) await nextWrite.promise;
    await update(key, value);
  });
  const capture = vi.fn(() => ledger.snapshot());
  const observed = (index: number) => new Date(Date.parse(dispatchedAt) + index).toISOString();
  const acknowledged: number[] = [];
  const requests = Array.from({ length: 300 }, (_, index) => {
    ledger.recordHostHeartbeat(observed(index));
    return persistence.recordRunChange(false, capture)!.then(() => acknowledged.push(index));
  });
  const settled = Promise.allSettled(requests);
  const held = { captures: capture.mock.calls.length, writes: [...writes], acknowledged: [...acknowledged] };
  firstWrite.resolve();
  await requests[0];
  const between = { writes: [...writes], acknowledged: [...acknowledged] };
  if (reject) nextWrite.reject(error);
  else nextWrite.resolve();
  const outcomes = await settled;
  expect(between).toEqual({ writes: [observed(0), observed(299)], acknowledged: [0] });
  expect(outcomes.slice(1)).toEqual(Array.from({ length: 299 }, (_, index) => reject
    ? { status: 'rejected', reason: error } : { status: 'fulfilled', value: index + 2 }));
  expect(degraded.mock.calls).toEqual(reject ? [[error]] : []);
  expect(delegations(state.get('roam.runs') as RunRecord[])[0].owner?.heartbeatAt).toBe(observed(reject ? 0 : 299));
  expect(held).toEqual({ captures: 1, writes: [observed(0)], acknowledged: [] });
  expect(capture).toHaveBeenCalledTimes(2);
});

it('keeps a saved body out of delivery if its adopted owner cannot be stored', async () => {
  const counts = [];
  for (const size of [1, 3]) {
    const { state, persistence } = persistenceFixture();
    const ledger = oldResults(size, false);
    const folder = `failed-adoption-${size}`;
    const old = deliveryFixture(ledger, persistence, folder);
    await old.delivery.open();
    await old.delivery.drain();
    old.delivery.retain('pm', { handle: handle(0), ref: 'dev', text: 'saved synthetic result' });
    await old.delivery.drain();
    old.delivery.close();
    expect(persistence.loadResultMailboxIndex()).toHaveLength(1);

    const restored = new RunLedger(state.get('roam.runs') as RunRecord[], { host: newHost });
    const observed = countLedgerSaves(restored, persistence);
    const next = deliveryFixture(restored, persistence, folder);
    const update = state.update;
    vi.spyOn(state, 'update').mockImplementation((key, value) =>
      key === 'roam.runs' ? Promise.reject(new Error('adoption write failed')) : update(key, value));
    try {
      await next.delivery.open();
      await next.delivery.drain();
      expect(next.recoveryReady).not.toHaveBeenCalled();
      expect(next.delivery.recover('pm')).toEqual([]);
      expect(await next.delivery.prepareWake('pm', { handle: handle(0), ref: 'dev', text: 'saved synthetic result' })).toBe(false);
      expect(next.recordDelivery).not.toHaveBeenCalled();
      expect(delegations(state.get('roam.runs') as RunRecord[]).every(row => row.owner?.hostInstanceId === oldHost.hostInstanceId))
        .toBe(true);
      expect(persistence.loadResultMailboxIndex()).toHaveLength(1);
      counts.push(observed.notifications);
    } finally {
      next.delivery.close();
    }
  }
  expect(counts).toEqual([1, 1]);
});

describe('extension activation with 350 old results', () => {
  const activated: string[] = [];
  const changed = vi.fn();
  let liveDelivery: ResultDeliveryHost;
  beforeAll(async () => {
    // Keep the cold Vite transform outside the harness's activation budget.
    isolateActivatedCli(base);
    vi.stubGlobal('fetch', fakeFetch);
    await import('../extension');
    host.overrides['vscode.window.createOutputChannel'] = () => ({
      info: (line: string) => { if (line.startsWith('UnodeAi activated')) activated.push(line); },
      warn() {}, error() {}, debug() {}, appendLine() {}, show() {}, dispose() {},
    });
    const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
    const ledger = oldResults(350, true);
    const persistence = new PersistenceManager(context as never, undefined, () => workspace, undefined, undefined, state);
    const { delivery } = deliveryFixture(ledger, persistence, join('ws', '.storage'), workspaceRootIdentity(workspace));
    await delivery.open();
    for (const id of ['pm', 'writer']) {
      const handle = 'suspended-' + id;
      ledger.recordDelegationDispatched({ coordinatorId: id, handle, requestedAgent: 'dev', agentId: 'dev',
        dispatchedAt, instruction: 'Synthetic pending work', originCorrelationId: handle });
      delivery.retain(id, { handle, ref: 'dev', text: 'Saved body for ' + id });
      await delivery.drain();
      delivery.scope(id, 'coordinator-stopped');
    }
    await delivery.drain();
    delivery.close();
    const open = ResultDeliveryHost.prototype.open;
    vi.spyOn(ResultDeliveryHost.prototype, 'open').mockImplementation(function (this: ResultDeliveryHost) {
      liveDelivery = this;
      return open.call(this);
    });
    const record = PersistenceManager.prototype.recordRunChange;
    vi.spyOn(PersistenceManager.prototype, 'recordRunChange').mockImplementation(function (
      this: PersistenceManager, ...args: Parameters<typeof record>
    ) {
      changed();
      return record.apply(this, args);
    });
  }, 120_000);
  installActivatedExtension(host, () => {});

  it('reaches activated and records one ownership change', () => {
    expect(activated).toHaveLength(1);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('Start and Start All reopen suspended bodies from the previous host once', async () => {
    const seen: string[] = [];
    for (const id of ['pm', 'writer']) scripts.set(id + '-model', request => {
      if (latestUser(request).includes('Saved body for ' + id)) seen.push(id);
      return { text: 'Read the saved result.' };
    });
    await host.commands.get('unode.agentStart')!('pm');
    await vi.waitFor(() => expect(seen).toEqual(['pm']));
    const { sessionManager } = host.views.get('unode.teamPanel') as { sessionManager: SessionManager };
    await sessionManager.start('writer', { pin: 'take' });
    expect(seen).toEqual(['pm']);
    await host.commands.get('unode.startAllAgents')!();
    await vi.waitFor(() => expect(seen).toEqual(['pm', 'writer']));
    await flush();
    expect(seen).toEqual(['pm', 'writer']);
  });

  it('keeps a same-host Stop through Start and Start All, then Restart delivers the saved body once', async () => {
    const seen: string[] = [];
    scripts.set('pm-model', request => {
      const text = latestUser(request);
      if (text.includes('Saved before same-host Stop')) seen.push(text);
      return { text: 'Read the result after Restart.' };
    });
    await host.commands.get('unode.agentStart')!('pm');
    const { ledger } = (liveDelivery as unknown as { port: ResultDeliveryHostPort }).port;
    const handle = 'same-host-result';
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Synthetic pending work', originCorrelationId: handle });
    liveDelivery.retain('pm', { handle, ref: 'dev', text: 'Saved before same-host Stop' });
    await liveDelivery.drain();
    await host.commands.get('unode.agentStop')!('pm');
    expect(liveDelivery.isHeld('pm')).toBe(true);
    for (const command of ['unode.agentStart', 'unode.startAllAgents']) {
      await host.commands.get(command)!('pm');
      await liveDelivery.drain();
      expect(ledger.inspectTaskStatus('pm', [handle])[0].result?.scope?.state).toBe('suspended');
      expect(seen).toEqual([]);
      await host.commands.get('unode.agentStop')!('pm');
    }
    await host.commands.get('unode.agentRestart')!('pm');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await liveDelivery.drain();
    await flush();
    expect(seen).toHaveLength(1);
    expect(ledger.resultDeliveryFacts(handle, 1, 'pm')?.delivered).toBe(true);
  });
});
