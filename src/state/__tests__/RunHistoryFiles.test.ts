import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RUN_OWNER_LEASE_MS, RunLedger } from '../../observability/RunLedger';
import { RunFileStore } from '../RunFileStore';
import { RunHistoryFiles } from '../RunHistoryFiles';
import type { KeyedWorkspaceMemento } from '../RootScopedWorkspaceState';

vi.mock('node:fs/promises', async importOriginal => {
  const disk = await importOriginal<typeof fs>();
  return { ...disk, readFile: vi.fn(disk.readFile), link: vi.fn(disk.link), readdir: vi.fn(disk.readdir), stat: vi.fn(disk.stat) };
});

let folder: string;
let home: string;
let state: KeyedWorkspaceMemento;
let values: Map<string, unknown>;
beforeEach(async () => {
  home = await fs.mkdtemp(join(tmpdir(), 'unode-history-files-'));
  folder = join(home, 'runs');
  values = new Map();
  state = {
    keys: () => [...values.keys()], get: <T>(key: string, fallback?: T) => values.has(key) ? values.get(key) as T : fallback!,
    update: async (key, value) => { if (value === undefined) values.delete(key); else values.set(key, value); },
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  const disk = await vi.importActual<typeof fs>('node:fs/promises');
  vi.mocked(fs.link).mockReset().mockImplementation(disk.link);
  vi.mocked(fs.readFile).mockReset().mockImplementation(disk.readFile);
  vi.mocked(fs.stat).mockReset().mockImplementation(disk.stat);
  vi.useRealTimers();
  await fs.rm(home, { recursive: true, force: true });
});

async function window(name: string) {
  const host = { hostInstanceId: name, epoch: `${name}-epoch` };
  const notice = vi.fn();
  const files = new RunHistoryFiles({ folder, bound: { id: 'project', state }, storeOptions: { host } },
    () => true, vi.fn(), notice);
  const ledger = new RunLedger([], { host });
  const upgrade = await files.upgrade();
  expect(upgrade.mode).toBe('files');
  await files.start(ledger, upgrade.files, () => {});
  return { files, ledger, host, notice };
}

function dispatch(ledger: RunLedger, handle: string, at = '2026-01-01T00:00:00.000Z') {
  ledger.recordDelegationDispatched({ coordinatorId: 'pm', requestedAgent: 'dev', agentId: 'dev',
    handle, instruction: 'Work', originCorrelationId: handle, dispatchedAt: at });
}

it('updates the lease by mtime with zero run writes or reads after the peer has caught up', async () => {
  const a = await window('a');
  const b = await window('b');
  dispatch(a.ledger, 'live');
  await a.files.flush();
  await b.files.refresh();
  const writes = vi.spyOn(RunFileStore.prototype, 'save');
  vi.mocked(fs.readFile).mockClear();
  await a.files.touch('2026-01-01T00:00:25.000Z');
  vi.mocked(fs.readdir).mockClear();
  await b.files.refresh();
  expect(b.ledger.reconcileRestoredActiveDelegations('2026-01-01T00:00:30.000Z')).toEqual([]);
  expect(b.ledger.snapshot()[0].delegations[0].owner?.heartbeatAt).toBe('2026-01-01T00:00:00.000Z');
  expect(fs.readFile).not.toHaveBeenCalled();
  expect(fs.readdir).toHaveBeenCalledTimes(5);
  expect(writes).not.toHaveBeenCalled();
  expect((await fs.stat(join(folder, 'heartbeat.a-epoch'))).size).toBe(0);
  await a.files.close();
  await b.files.close();
});

it.each(['EIO', 'EPERM', 'EBUSY', 'replacement folder'])(
  'keeps the last heartbeat through %s and still expires it on time', async reason => {
    const a = await window('a');
    const b = await window('b');
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    const at = (elapsed: number) => new Date(start + elapsed).toISOString();
    const lastSeen = 25_000;
    dispatch(a.ledger, 'active', at(0));
    a.ledger.recordRefusedDispatch({ coordinatorId: 'pm', requestedAgent: 'dev', reason: 'Needs read access',
      originCorrelationId: 'waiting', taskState: 'needs-access', recordedAt: at(0),
      awaitingAccess: [{ label: 'File', path: 'input.txt', access: 'read', step: 'dispatch' }] });
    await a.files.flush();
    await a.files.touch(at(lastSeen));
    await b.files.refresh();
    if (reason === 'replacement folder') {
      await fs.rename(folder, join(home, 'before-replacement'));
    } else {
      const stat = fs.stat.getMockImplementation()!;
      vi.mocked(fs.stat).mockImplementation(async (path, options) => {
        if (path === join(folder, 'heartbeat.a-epoch')) {
          vi.mocked(fs.stat).mockImplementation(stat);
          throw Object.assign(new Error('Synthetic heartbeat check failure'), { code: reason });
        }
        return stat(path, options);
      });
    }
    await b.files.refresh();
    expect(b.ledger.reconcileRestoredActiveDelegations(at(RUN_OWNER_LEASE_MS))).toEqual([]);
    expect(b.ledger.reconcileRestoredAwaitingAccess(at(RUN_OWNER_LEASE_MS))).toBe(0);
    expect(b.ledger.hasOpenAccessWaits()).toBe(true);
    await b.files.refresh();
    const expiry = lastSeen + RUN_OWNER_LEASE_MS;
    expect(b.ledger.reconcileRestoredActiveDelegations(at(expiry - 1))).toEqual([]);
    expect(b.ledger.reconcileRestoredActiveDelegations(at(expiry))).toMatchObject([{ handle: 'active' }]);
    b.ledger.reconcileRestoredAwaitingAccess(at(expiry));
    expect(b.ledger.hasOpenAccessWaits()).toBe(false);
    await b.files.close();
    await a.files.close();
  });

it.each(['missing', 'unreadable then missing', 'always unreadable'])(
  'uses the existing lease after a first heartbeat that is %s', async outcome => {
    const a = await window('a');
    const b = await window('b');
    dispatch(a.ledger, 'active');
    await a.files.flush();
    const firstCheck = Date.parse('2026-01-02T00:00:00.000Z');
    const at = (elapsed: number) => new Date(firstCheck + elapsed).toISOString();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(firstCheck);
    let unreadable = outcome !== 'missing';
    const stat = fs.stat.getMockImplementation()!;
    vi.mocked(fs.stat).mockImplementation(async (path, options) => {
      if (unreadable && path === join(folder, 'heartbeat.a-epoch')) {
        throw Object.assign(new Error('Synthetic heartbeat check failure'), { code: 'EIO' });
      }
      return stat(path, options);
    });
    await b.files.refresh();
    if (unreadable) {
      expect(b.ledger.reconcileRestoredActiveDelegations(at(0))).toEqual([]);
      unreadable = outcome === 'always unreadable';
      vi.setSystemTime(firstCheck + RUN_OWNER_LEASE_MS - 1);
      await b.files.refresh();
      if (unreadable) {
        expect(b.ledger.reconcileRestoredActiveDelegations(at(RUN_OWNER_LEASE_MS - 1))).toEqual([]);
        vi.setSystemTime(firstCheck + RUN_OWNER_LEASE_MS);
        await b.files.refresh();
      }
    }
    expect(b.ledger.reconcileRestoredActiveDelegations(new Date().toISOString())).toMatchObject([{ handle: 'active' }]);
    await b.files.close();
    await a.files.close();
  });

it('fences an in-flight save across a peer Reset and admits only the new generation on refresh', async () => {
  const a = await window('a');
  const b = await window('b');
  const staged = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  const link = fs.link.getMockImplementation()!;
  vi.mocked(fs.link).mockImplementationOnce(async (source, target) => {
    staged.resolve();
    await publish.promise;
    return link(source, target);
  });
  dispatch(a.ledger, 'before-reset');
  await staged.promise;
  await b.files.reset();
  publish.resolve();
  await expect(a.files.flush()).rejects.toThrow(/reopen after Reset/);
  await a.files.refresh();
  expect(a.ledger.list()).toEqual([]);
  dispatch(a.ledger, 'after-reset');
  await a.files.flush();
  await b.files.refresh();
  expect(b.ledger.snapshot().flatMap(run => run.delegations.map(row => row.handle))).toEqual(['after-reset']);
  await a.files.close();
  await b.files.close();
});

it('retains live requests when an empty replacement folder has a lower generation', async () => {
  const a = await window('a');
  await a.files.reset();
  dispatch(a.ledger, 'before-replacement');
  await a.files.flush();
  await fs.rename(folder, join(home, 'previous'));
  await fs.mkdir(folder);
  await a.files.refresh();
  expect(a.ledger.snapshot().flatMap(run => run.delegations.map(row => row.handle))).toEqual(['before-replacement']);
  await a.files.close();
});

it('recreates a missing folder on refresh and saves unsaved requests', async () => {
  const a = await window('a');
  await a.files.reset();
  await fs.rename(folder, join(home, 'previous'));
  dispatch(a.ledger, 'waiting-for-disk');
  await expect(a.files.flush()).rejects.toMatchObject({ code: 'ENOENT' });
  await a.files.refresh();
  const reader = await RunFileStore.open(folder);
  expect((await reader.readChanged()).flatMap(run => run.delegations.map(row => row.handle))).toEqual(['waiting-for-disk']);
  await a.files.close();
});

it('retries only failed requests once per refresh and leaves a clean refresh idle', async () => {
  const a = await window('a');
  dispatch(a.ledger, 'already-saved');
  await a.files.flush();
  const save = vi.spyOn(RunFileStore.prototype, 'save').mockRejectedValue(new Error('Synthetic run write failure'));
  dispatch(a.ledger, 'retry-me');
  await expect(a.files.flush()).rejects.toThrow('Synthetic run write failure');
  save.mockClear();
  await a.files.refresh();
  expect(save).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ delegations: [expect.objectContaining({ handle: 'retry-me' })] })]);
  save.mockRestore();
  const recovered = vi.spyOn(RunFileStore.prototype, 'save');
  await a.files.refresh();
  expect(recovered).toHaveBeenCalledOnce();
  await a.files.refresh();
  expect(recovered).toHaveBeenCalledOnce();
  await a.files.close();
});

it('does not retry any request twice during a tick that reopens the folder', async () => {
  const a = await window('a');
  const save = vi.spyOn(RunFileStore.prototype, 'save').mockRejectedValue(new Error('Synthetic run write failure'));
  dispatch(a.ledger, 'first-failed');
  dispatch(a.ledger, 'second-failed');
  await expect(a.files.flush()).rejects.toThrow('Synthetic run write failure');
  await fs.rename(folder, join(home, 'previous'));
  save.mockClear();
  await a.files.refresh();
  expect(save.mock.calls.map(([rows]) => rows.map(row => row.delegations[0].handle)).sort())
    .toEqual([['first-failed'], ['second-failed']]);
  save.mockRestore();
  await a.files.refresh();
  await a.files.close();
});

it.each([false, true])('saves live work after reopening the startup folder (pending Reset: %s)', async pending => {
  const prior = await window('prior');
  await prior.files.close();
  const store = await RunFileStore.open(folder);
  const interruptedReset = pending ? await store.beginReset() : undefined;
  const denied = Object.assign(new Error('Run folder unavailable'), { code: 'EACCES' });
  if (pending) vi.spyOn(RunFileStore.prototype, 'completeReset').mockRejectedValueOnce(denied);
  else vi.spyOn(RunFileStore, 'open').mockRejectedValueOnce(denied);
  const notice = vi.fn();
  const host = { hostInstanceId: 'new', epoch: 'new-epoch' };
  const files = new RunHistoryFiles({ folder, bound: { id: 'project', state }, storeOptions: { host } },
    () => true, vi.fn(), notice);
  const ledger = new RunLedger([], { host });
  const { mode, files: rows } = await files.upgrade();
  expect(mode).toBe('files');
  await files.start(ledger, rows, () => {});
  dispatch(ledger, 'new-work');
  await expect(files.flush()).rejects.toThrow('Run history folder unavailable');
  if (interruptedReset) {
    await files.refresh();
    expect(files.resetIsPending).toBe(true);
    expect(notice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Reset is pending'));
    await store.completeReset(interruptedReset);
  }
  await files.refresh();
  const reader = await RunFileStore.open(folder);
  expect((await reader.readChanged()).flatMap(run => run.delegations.map(row => row.handle))).toEqual(['new-work']);
  await files.close();
});

it('logs a failed Reset receipt write and recreates the receipt on the next successful start', async () => {
  const log = vi.fn();
  const options = { folder, bound: { id: 'project', state } };
  const files = new RunHistoryFiles(options, () => true, log, vi.fn());
  await files.upgrade();
  await files.reset();
  values.clear(); // The workspace command clears its keys before asking for the replacement receipt.
  const failure = new Error('Could not write the receipt');
  const update = vi.spyOn(state, 'update').mockRejectedValueOnce(failure);
  await expect(files.rememberResetCutover()).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledWith(failure);
  expect(values.size).toBe(0);
  const restarted = new RunHistoryFiles(options, () => true, log, vi.fn());
  const { mode, store } = await restarted.upgrade();
  expect(mode).toBe('files');
  expect(update).toHaveBeenLastCalledWith(expect.any(String), store!.generation);
  expect([...values.values()]).toEqual([store!.generation]);
  await files.close();
  await restarted.close();
});

it('keeps crash copies protected and lets the next window fold cleanly drained writers', async () => {
  const a = await window('a');
  dispatch(a.ledger, 'request');
  await a.files.flush();
  const b = await window('b');
  const [original] = b.ledger.snapshot();
  const crash = await RunFileStore.open(folder);
  await crash.save([original]);
  await a.files.close();
  const clean = await RunFileStore.open(folder);
  await clean.save([original]);
  await clean.retire();
  await expect(clean.save([original])).rejects.toThrow(/shutdown/);
  const fileNames = await fs.readdir(folder);
  const next = await window('next');
  expect(next.ledger.list()).toHaveLength(1);
  const after = (await fs.readdir(folder)).filter(name => name.endsWith('.json'));
  expect(fileNames.filter(name => name.endsWith('.json'))).toHaveLength(3);
  expect(after).toHaveLength(2);
  expect(after.some(name => name.includes(crash.writerId))).toBe(true);
  await b.files.close();
  await next.files.close();
});

it('keeps 100 retained requests after 50 clean restarts and protects 10 unproved crash copies', async () => {
  const all = new RunLedger();
  dispatch(all, 'seed');
  const [seed] = all.snapshot();
  const records = Array.from({ length: 200 }, (_, index) => {
    const at = new Date(Date.UTC(2026, 0, 1) + 1_000 * index).toISOString();
    return { ...seed, id: `request-${index}`, startedAt: at, status: 'closed' as const, endedAt: at };
  });
  const initial = await RunFileStore.open(folder);
  await initial.save(records);
  await initial.retire();
  for (let restart = 0; restart < 60; restart++) {
    const store = await RunFileStore.open(folder);
    const rows = await store.readChanged();
    const request = rows.find(row => row.id === 'request-199')!;
    await store.save([request]);
    if (restart % 6 !== 0) await store.retire();
  }
  const latest = await RunFileStore.open(folder);
  const files = (await fs.readdir(folder)).filter(name => name.endsWith('.json'));
  expect(new Set((await latest.readChanged()).map(row => row.id)).size).toBe(100);
  expect(files).toHaveLength(110);
}, 120_000);
