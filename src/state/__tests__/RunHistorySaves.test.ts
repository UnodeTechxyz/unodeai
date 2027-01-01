import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { RunLedger, type RunRecord } from '../../observability/RunLedger';
import { RunFileStore } from '../RunFileStore';
import { RunHistorySaves } from '../RunHistorySaves';

const started = '2020-01-01T00:00:00.000Z';
const later = '2020-01-01T00:00:01.000Z';
const newest = '2020-01-01T00:00:02.000Z';
const host = { hostInstanceId: 'first-window', epoch: 'current' };
const failure = new Error('Synthetic disk failure');

function dispatch(ledger: RunLedger, id = 'request') {
  ledger.recordDelegationDispatched({ handle: id, coordinatorId: 'pm', agentId: 'dev', requestedAgent: 'dev',
    instruction: 'Work', originCorrelationId: id, dispatchedAt: started });
}

it('waits for the one startup save, after the first read and restart, before starting rework', async () => {
  const previous = new RunLedger([], { host });
  dispatch(previous);
  const ledger = new RunLedger([], { host: { hostInstanceId: 'new-window', epoch: 'after-restart' } });
  const saved = Promise.withResolvers<void>();
  const writes: RunRecord[][] = [];
  const saves = new RunHistorySaves(ledger, async rows => {
    writes.push([...rows]);
    await saved.promise;
  }, vi.fn());
  const rework = vi.fn();
  const ready = saves.restore(previous.snapshot(), () => {
    expect(ledger.hasActiveDelegations()).toBe(true);
    ledger.reconcileRestoredActiveDelegations('2020-01-01T00:01:00.000Z');
  }).then(rework);
  expect(writes).toHaveLength(1);
  expect(writes[0][0].delegations[0].state).toBe('interrupted');
  expect(rework).not.toHaveBeenCalled();
  saved.resolve();
  await ready;
  expect(rework).toHaveBeenCalledOnce();
});

it('saves when a later ledger listener throws and retries failed writes', async () => {
  const ledger = new RunLedger([], { host });
  const report = vi.fn();
  const save = vi.fn<(rows: readonly RunRecord[]) => Promise<void>>()
    .mockRejectedValueOnce(failure).mockResolvedValue(undefined);
  const saves = new RunHistorySaves(ledger, save, report);
  await saves.restore([], () => {});
  ledger.onDidChange(() => { throw new Error('Broken display listener'); });
  expect(() => dispatch(ledger)).toThrow('Broken display listener');
  expect(save).toHaveBeenCalledOnce();
  await saves.flush();
  expect(report).toHaveBeenCalledExactlyOnceWith(failure);
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[0][0]).toEqual(save.mock.calls[1][0]);
});

it('isolates the failed request after a partial batch, keeping just that request dirty', async () => {
  const ledger = new RunLedger([], { host });
  const save = vi.fn(async (rows: readonly RunRecord[]) => {
    if (rows.some(row => row.delegations[0].handle === 'bad')) throw failure;
  });
  const report = vi.fn();
  const saves = new RunHistorySaves(ledger, save, report);
  await saves.restore([], () => {
    dispatch(ledger, 'bad');
    dispatch(ledger, 'good');
  });
  expect(report).toHaveBeenCalledExactlyOnceWith(failure);
  expect(save.mock.calls.map(([rows]) => rows.map(row => row.delegations[0].handle)))
    .toEqual([['bad', 'good'], ['bad'], ['good']]);
  await expect(saves.flush()).rejects.toBe(failure);
  save.mockResolvedValue(undefined);
  await saves.flush();
  expect(save.mock.calls.at(-1)![0].map(row => row.delegations[0].handle)).toEqual(['bad']);
});

it('captures newer changes after an active save, so the older record cannot land last', async () => {
  const ledger = new RunLedger([], { host });
  const first = Promise.withResolvers<void>();
  const writes: string[] = [];
  const saves = new RunHistorySaves(ledger, async ([row]) => {
    if (!writes.length) await first.promise;
    writes.push(row.delegations[0].owner!.heartbeatAt);
  }, vi.fn());
  await saves.restore([], () => {});
  dispatch(ledger);
  ledger.recordHostHeartbeat(later);
  ledger.recordHostHeartbeat(newest);
  const complete = saves.flush();
  expect(writes).toEqual([]);
  first.resolve();
  await complete;
  expect(writes).toEqual([started, newest]);
});

it('delivers a change to the second window once and neither window rewrites it', async () => {
  const folder = await fs.mkdtemp(join(tmpdir(), 'unode-run-history-saves-'));
  try {
    const writer = await RunFileStore.open(folder);
    const reader = await RunFileStore.open(folder);
    const [first, second] = [new RunLedger([], { host }), new RunLedger()];
    const write = vi.fn(writer.save.bind(writer));
    const echo = vi.fn(reader.save.bind(reader));
    const sender = new RunHistorySaves(first, write, vi.fn());
    const receiver = new RunHistorySaves(second, echo, vi.fn());
    await sender.restore(await writer.readChanged(), () => {});
    await receiver.restore(await reader.readChanged(), () => {});
    dispatch(first);
    await sender.flush();
    const changed = await reader.readChanged();
    expect(changed).toHaveLength(1);
    receiver.merge(changed);
    await receiver.flush();
    expect(await reader.readChanged()).toEqual([]);
    expect(await writer.readChanged()).toEqual([]);
    expect(second.get(changed[0].id)?.delegations[0].handle).toBe('request');
    expect(write).toHaveBeenCalledOnce();
    expect(echo).not.toHaveBeenCalled();
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});
