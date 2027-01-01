import { describe, expect, it, vi } from 'vitest';
import { DirtyRunIds } from '../DirtyRunIds';
import { RunLedger } from '../RunLedger';

const at = '2026-12-29T13:00:00.000Z';
function dispatch(ledger: RunLedger, handle: string) {
  return ledger.recordDelegationDispatched({
    coordinatorId: 'pm', agentId: 'dev', requestedAgent: 'dev', instruction: 'Synthetic task',
    handle, originCorrelationId: `thread-${handle}`, dispatchedAt: at,
  });
}

function changesOf(ledger: RunLedger, includePersistedMerges = false) {
  const changes: Array<[boolean, ReadonlySet<string>]> = [];
  ledger.onDidChange((progressOnly, changed) => changes.push([progressOnly, changed]), { includePersistedMerges });
  return changes;
}

describe('changed run IDs', () => {
  it('announces the saved request when adopting a legacy result without a reservation', () => {
    const seed = new RunLedger();
    const runId = dispatch(seed, 'legacy-result');
    const identity = seed.resultIdentity('pm', 'legacy-result')!;
    seed.recordResultSettlement(identity, 'ready');
    const persisted = seed.get(runId)!;
    delete persisted.delegations[0].resultReservation;
    const ledger = new RunLedger([persisted]);
    expect(ledger.resultIdentity('pm', 'legacy-result')).toBeUndefined();
    const changes = changesOf(ledger);

    expect(ledger.adoptLegacyResultIdentity('pm', 'legacy-result', 'dev')).toEqual(identity);
    expect(ledger.adoptLegacyResultIdentity('pm', 'legacy-result', 'dev')).toEqual(identity);
    expect(changes).toEqual([[false, new Set([runId])], [false, new Set()]]);
  });

  it('checks writes but does not serialize a run for each old result lookup', () => {
    const ledger = new RunLedger();
    for (let i = 0; i < 350; i++) {
      ledger.recordDelegationDispatched({
        coordinatorId: 'pm', agentId: 'dev', requestedAgent: 'dev', instruction: 'Synthetic task',
        handle: `old-${i}`, originCorrelationId: 'one-request', dispatchedAt: at,
      });
    }
    const runId = ledger.snapshot()[0].id;
    const identity = ledger.resultIdentity('pm', 'old-0')!;
    const changes = changesOf(ledger);
    const stringify = vi.spyOn(JSON, 'stringify');
    let serializedOnRead: boolean;
    let serializedOnWrite: boolean;
    const serializedRun = () => stringify.mock.calls.some(([value]) => value?.id === runId);
    try {
      for (let i = 0; i < 350; i++) ledger.resultDeliveryFacts(`old-${i}`, 1, 'pm');
      serializedOnRead = serializedRun();
      ledger.recordResultSettlement(identity, 'ready');
      serializedOnWrite = serializedRun();
    } finally {
      stringify.mockRestore();
    }
    expect(serializedOnRead).toBe(false);
    expect(serializedOnWrite).toBe(true);
    expect(changes).toEqual([[false, new Set([runId])]]);
  });

  it('reports both a replacement and the request it implicitly closes', () => {
    const ledger = new RunLedger();
    const original = dispatch(ledger, 'original');
    ledger.recordWorkerInterrupted('dev', 'worker-lost', at);
    ledger.observeMessage({ id: 'reply', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      timestamp: at, correlationId: 'another-thread', payload: {} });
    const changes = changesOf(ledger);
    const replacement = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', agentId: 'dev', requestedAgent: 'dev', instruction: 'Synthetic replacement',
      handle: 'replacement', originCorrelationId: 'another-thread', dispatchedAt: at,
      replacesHandle: 'original', replacementReason: 'Retry after interruption.',
    });
    expect(ledger.get(original)).toMatchObject({ status: 'closed', closeoutBasis: 'interrupted-work-resolved' });
    expect(changes).toEqual([[false, new Set([original, replacement])]]);
  });

  it('adds an implicit close on a previously resolved request to a later notification', () => {
    const ledger = new RunLedger();
    const original = dispatch(ledger, 'original');
    ledger.recordWorkerInterrupted('dev', 'worker-lost', at);
    ledger.recordDisposition({ handle: 'original', agentId: 'dev', disposition: 'abandoned',
      outcome: 'no-evidence', recordedAt: at });
    const other = dispatch(ledger, 'other');
    const changes = changesOf(ledger);
    ledger.observeMessage({ id: 'reply', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      timestamp: at, correlationId: 'thread-other', payload: {} });
    expect(ledger.get(original)?.status).toBe('closed');
    expect(changes).toEqual([[false, new Set([original, other])]]);
  });

  it('reports an implicit close of a request absent from the persisted merge', () => {
    const host = { hostInstanceId: 'window-1', epoch: 'activation-1' };
    const ledger = new RunLedger([], { host });
    const original = dispatch(ledger, 'original');
    ledger.recordWorkerInterrupted('dev', 'worker-lost', at);
    ledger.recordDisposition({ handle: 'original', agentId: 'dev', disposition: 'abandoned',
      outcome: 'no-evidence', recordedAt: at });
    expect(ledger.get(original)?.status).toBe('open');

    // The newer same-host request proves the coordinator left the earlier one.
    const saved = new RunLedger([], { host });
    const newer = saved.recordDelegationDispatched({
      coordinatorId: 'pm', agentId: 'dev', requestedAgent: 'dev', instruction: 'Synthetic follow-up',
      handle: 'newer', originCorrelationId: 'thread-newer', dispatchedAt: '2026-12-29T13:01:00.000Z',
    });
    const changes = changesOf(ledger, true);
    ledger.mergePersistedRuns(saved.snapshot());

    expect(ledger.get(original)).toMatchObject({ status: 'closed', closeoutBasis: 'interrupted-work-resolved' });
    expect(changes).toEqual([[false, new Set([original, newer])]]);
  });

  it('unions nested batches and includes pruned IDs without marking untouched requests', () => {
    const ledger = new RunLedger();
    const first = dispatch(ledger, 'old');
    const second = dispatch(ledger, 'next-oldest');
    for (let i = 0; i < 98; i++) dispatch(ledger, `kept-${i}`);
    const changes = changesOf(ledger);
    let last!: string;
    let earlier!: string;
    ledger.batchChanges(() => {
      earlier = dispatch(ledger, 'new-1');
      ledger.batchChanges(() => { last = dispatch(ledger, 'new-2'); });
    });
    expect(ledger.get(first)).toBeUndefined();
    expect(changes).toEqual([[false, new Set([first, second, earlier, last])]]);
  });

  it('reports changed merged records and says nothing on repeating the same merge', () => {
    const ledger = new RunLedger();
    const changed = dispatch(ledger, 'changed');
    const unchanged = dispatch(ledger, 'unchanged');
    const foreign = new RunLedger(ledger.snapshot());
    foreign.recordPermission({ kind: 'command-approval', decision: 'denied', agentId: 'dev',
      correlationId: 'changed', recordedAt: at });
    const changes = changesOf(ledger, true);
    const liveChanges = changesOf(ledger);
    ledger.batchChanges(() => ledger.mergePersistedRuns(foreign.snapshot()));
    ledger.mergePersistedRuns(foreign.snapshot());
    expect(ledger.get(changed)?.permissions).toHaveLength(1);
    expect(ledger.get(unchanged)?.permissions).toHaveLength(0);
    expect(changes).toEqual([[false, new Set([changed])]]);
    expect(liveChanges).toEqual([]);
  });

  it('retains and reports new activity when other records have identical stored activity', () => {
    const seed = new RunLedger();
    const changed = dispatch(seed, 'changed');
    const steady = dispatch(seed, 'steady');
    const live = new RunLedger(seed.snapshot());
    const incoming = live.snapshot();
    const next = incoming.find(run => run.id === changed)!;
    const activity = { ...next.activity[0], content: 'New evidence from the persisted copy.' };
    next.activity.push(activity);
    const steadyBefore = live.get(steady);
    const changes = changesOf(live, true);

    live.mergePersistedRuns(incoming);
    live.mergePersistedRuns(incoming);

    expect(live.get(changed)?.activity).toEqual(next.activity);
    expect(live.get(steady)).toEqual(steadyBefore);
    expect(changes).toEqual([[false, new Set([changed])]]);
  });

  it('carries normalization and cancellation recovery into the first save only', () => {
    const ledger = new RunLedger();
    const normalized = dispatch(ledger, 'legacy');
    const recovered = dispatch(ledger, 'recover');
    const unchanged = dispatch(ledger, 'steady');
    const target = ledger.pmTaskTarget('pm', 'recover')!;
    ledger.requestPmTaskClosure(target);
    const earlier = ledger.snapshot();
    const legacy = earlier.find(run => run.id === normalized)!;
    const recovery = earlier.find(run => run.id === recovered)!;
    const restored = new RunLedger([{ ...legacy, schemaVersion: 10 }, recovery, earlier.find(run => run.id === unchanged)!]);
    expect(restored.pmTaskClosure('pm', 'recover')?.state).toBe('unconfirmed');
    dispatch(restored, 'newer');
    const initial = restored.takeInitialChanges();
    expect(initial).toEqual(new Set([normalized, recovered]));
    expect(restored.takeInitialChanges()).toEqual(new Set());
    const dirty = new DirtyRunIds();
    dirty.add(initial);
    const first = dirty.take();
    const acknowledged = [...first.ids].map(id => restored.get(id)!);
    first.confirm();
    expect(new RunLedger(acknowledged).snapshot()).toEqual(acknowledged);
    expect(dirty.take().ids.size).toBe(0);
  });
});

describe('dirty run IDs at write start', () => {
  it('retries a failed write without losing edits made during it', () => {
    const dirty = new DirtyRunIds();
    dirty.add(new Set(['one', 'two']));
    const first = dirty.take();
    expect(first.ids).toEqual(new Set(['one', 'two']));
    dirty.add(new Set(['two', 'three']));
    first.retry();
    const next = dirty.take();
    expect(next.ids).toEqual(new Set(['one', 'two', 'three']));
    next.confirm();
    expect(dirty.take().ids.size).toBe(0);
  });

  it('settles overlapping writes by the captured version, in either order', () => {
    const dirty = new DirtyRunIds();
    dirty.add(new Set(['one', 'two']));
    const first = dirty.take();
    dirty.add(new Set(['one', 'two']));
    const second = dirty.take();
    second.confirm();
    first.retry();
    expect(dirty.take().ids.size).toBe(0);

    dirty.add(new Set(['one', 'two']));
    const third = dirty.take();
    dirty.add(new Set(['two']));
    const fourth = dirty.take();
    third.confirm();
    fourth.retry();
    expect(dirty.take().ids).toEqual(new Set(['two']));
  });
});
