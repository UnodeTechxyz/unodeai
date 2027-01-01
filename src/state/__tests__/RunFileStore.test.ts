import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_OWNER_LEASE_MS, RunLedger, type RunRecord } from '../../observability/RunLedger';
import { RunFileStore } from '../RunFileStore';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, link: vi.fn(actual.link), readFile: vi.fn(actual.readFile), readdir: vi.fn(actual.readdir), unlink: vi.fn(actual.unlink) };
});

let disk: typeof fs;
let scratch: string;
let folder: string;
const ioError = (code: string) => Object.assign(new Error(code), { code });

function run(number: number, objective = 'Request ' + number): RunRecord {
  const id = 'request-' + number;
  const ledger = new RunLedger([{
    schemaVersion: 11, id, coordinatorId: 'pm', correlationIds: [id],
    status: 'open', startedAt: new Date(Date.UTC(2026, 0, 1) + number * 1000).toISOString(),
    objective, activity: [], delegations: [], permissions: [], contextReceipts: [], refusedDispatches: [],
  }]);
  return ledger.get(id)!;
}

function closed(record: RunRecord): RunRecord {
  return { ...record, status: 'closed', endedAt: record.startedAt };
}

function withFacts(...facts: string[]): RunRecord {
  const record = run(1);
  return { ...record, activity: facts.map(content => ({ timestamp: record.startedAt, type: 'task.status', from: 'pm', to: 'pm', content })) };
}

async function durableFacts(): Promise<string[]> {
  const reader = await RunFileStore.open(folder);
  const records = await reader.readChanged();
  return [...new Set(records.flatMap(record => record.activity.map(item => item.content)))].sort();
}

async function files(): Promise<string[]> {
  return (await fs.readdir(folder)).filter(name => name.endsWith('.json')).sort();
}

beforeEach(async () => {
  disk = await vi.importActual<typeof fs>('node:fs/promises');
  vi.mocked(fs.link).mockReset().mockImplementation(disk.link);
  vi.mocked(fs.readFile).mockReset().mockImplementation(disk.readFile);
  vi.mocked(fs.readdir).mockClear();
  vi.mocked(fs.unlink).mockReset().mockImplementation(disk.unlink);
  scratch = await fs.mkdtemp(join(tmpdir(), 'unode-run-files-'));
  folder = join(scratch, 'runs');
});

afterEach(async () => {
  await fs.rm(scratch, { recursive: true, force: true });
});

describe('RunFileStore', () => {
  it('overlaps cold revision reads and validates each file once', async () => {
    const writer = await RunFileStore.open(folder);
    const records = Array.from({ length: 12 }, (_, index) => run(index + 1));
    await writer.save(records);
    const reader = await RunFileStore.open(folder);
    let pending = 0;
    let peak = 0;
    vi.mocked(fs.readFile).mockClear().mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      peak = Math.max(peak, ++pending);
      try {
        return await disk.readFile(...args);
      } finally {
        pending--;
      }
    });

    expect(await reader.readChanged()).toEqual(records.toReversed());
    expect(fs.readFile).toHaveBeenCalledTimes(records.length);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThan(records.length);
  });

  it('uses distinct writer IDs, a first-line header and only reads a changed revision', async () => {
    const writer = await RunFileStore.open(folder);
    const reader = await RunFileStore.open(folder);
    expect(writer.writerId).not.toBe(reader.writerId);
    const record = run(1);
    await writer.save([record]);
    const [firstFile] = await files();
    expect(firstFile).toBe('request-1.' + writer.writerId + '.1.json');
    const [header, body] = (await disk.readFile(join(folder, firstFile), 'utf8')).split('\n');
    expect(JSON.parse(header)).toEqual({
      version: 1, runId: record.id, writerId: writer.writerId, revision: 1,
      generation: '0', startedAt: record.startedAt, status: 'open',
    });
    expect(JSON.parse(body)).toEqual(record);
    expect(await writer.readChanged()).toEqual([]);
    expect(await reader.readChanged()).toEqual([record]);
    vi.mocked(fs.readFile).mockClear();
    expect(await reader.readChanged()).toEqual([]);
    expect(fs.readFile).not.toHaveBeenCalled();
    const latest = run(1, 'Changed');
    await writer.save([latest]);
    expect(await writer.readChanged()).toEqual([]);
    expect(await reader.readChanged()).toEqual([latest]);
    expect(await files()).toEqual(['request-1.' + writer.writerId + '.2.json']);
  });

  it('publishes a complete file by rename when hard links are unavailable', async () => {
    const writer = await RunFileStore.open(folder);
    vi.mocked(fs.link).mockRejectedValueOnce(ioError('ENOTSUP'));
    await writer.save([run(1)]);
    await writer.save([run(1, 'Revised')]);
    expect(fs.link).toHaveBeenCalledTimes(1);
    const reader = await RunFileStore.open(folder);
    expect(await reader.readChanged()).toEqual([run(1, 'Revised')]);
    expect(await fs.readdir(folder)).toEqual(['request-1.' + writer.writerId + '.2.json']);
  });

  it('keeps metadata in writer and reader caches and rereads only a revision it delivers', async () => {
    const writer = await RunFileStore.open(folder);
    const record = run(1);
    await writer.save([record]);
    const [name] = await files();
    vi.mocked(fs.readFile).mockClear();
    const reader = await RunFileStore.open(folder);
    expect(await reader.readChanged()).toEqual([record]);
    for (const store of [writer, reader]) {
      const cached = store['inspected'].get(name);
      expect(cached).toMatchObject({ name });
      expect(cached).not.toHaveProperty('record');
    }
    expect(await reader.readChanged()).toEqual([]);
    expect(fs.readFile).toHaveBeenCalledExactlyOnceWith(join(folder, name), 'utf8');
  });

  it('reads exactly 100 bodies across open and the first delivery of 100 single-copy requests', async () => {
    const writer = await RunFileStore.open(folder);
    const records = Array.from({ length: 100 }, (_, index) => run(100 - index));
    await writer.save(records);
    await writer.touchHeartbeat('previous');
    vi.mocked(fs.readFile).mockClear();
    const reader = await RunFileStore.open(folder, {
      writerDeparted: id => id === writer.writerId,
      epochDeparted: key => key === 'previous',
    });
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(await reader.readChanged()).toEqual(records);
    expect(fs.readFile).toHaveBeenCalledTimes(100);
    expect(new Set(vi.mocked(fs.readFile).mock.calls.map(([name]) => name)).size).toBe(100);
    expect(await reader['tail']).toBeUndefined();
    expect(await reader.readChanged()).toEqual([]);
    expect(fs.readFile).toHaveBeenCalledTimes(100);
  });

  it('publishes the newest request first and rejects a crash between publications', async () => {
    const writer = await RunFileStore.open(folder);
    await writer.save([run(1), run(2)]);
    vi.mocked(fs.link).mockImplementationOnce(disk.link).mockRejectedValueOnce(ioError('EIO'));
    await expect(writer.save([run(1, 'Old change'), run(2, 'New change')])).rejects.toThrow('EIO');
    const reader = await RunFileStore.open(folder);
    expect(await reader.readChanged()).toEqual([run(2, 'New change'), run(1)]);
  });

  it('re-lists when another writer replaces a file after listing and before reading', async () => {
    const writer = await RunFileStore.open(folder);
    await writer.save([run(1)]);
    const reader = await RunFileStore.open(folder);
    vi.mocked(fs.readFile).mockImplementationOnce(async (...args: Parameters<typeof fs.readFile>) => {
      await writer.save([run(1, 'Replacement')]);
      return disk.readFile(...args);
    });
    expect(await reader.readChanged()).toEqual([run(1, 'Replacement')]);
  });

  it('reports and leaves malformed and unknown versions and accepts extra header fields', async () => {
    const writer = await RunFileStore.open(folder);
    await writer.save([run(1)]);
    const [name] = await files();
    const [header, body] = (await disk.readFile(join(folder, name), 'utf8')).split('\n');
    const info = JSON.parse(header);
    const invalid = 'request-1.' + writer.writerId + '.2.json';
    const future = 'request-1.' + writer.writerId + '.3.json';
    await fs.writeFile(join(folder, name), JSON.stringify({ ...info, extra: true }) + '\n' + body);
    await fs.writeFile(join(folder, invalid), JSON.stringify({ ...info, revision: 2 }) + '\n{}');
    await fs.writeFile(join(folder, future), JSON.stringify({ ...info, revision: 3, version: 20 }) + '\n' + body);
    const malformedBody = await disk.readFile(join(folder, invalid), 'utf8');
    const futureBody = await disk.readFile(join(folder, future), 'utf8');
    vi.mocked(fs.readFile).mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      const file = basename(String(args[0]));
      if (file === future) return futureBody;
      if (file === invalid) {
        // The later file finishes first when both reads start in the same batch.
        await new Promise<void>(resolve => setImmediate(resolve));
        return malformedBody;
      }
      return disk.readFile(...args);
    });
    const report = vi.fn();
    const reader = await RunFileStore.open(folder, { writerDeparted: () => true, report });
    expect(await reader.readChanged()).toEqual([run(1)]);
    const reset = await reader.beginReset();
    await reader.completeReset(reset);
    expect(await files()).toEqual([invalid, future]);
    expect(report.mock.calls.map(([error]) => (error as Error).message)).toEqual([
      'Malformed run history: ' + invalid, 'Unknown run history format: ' + future,
    ]);
  });

  it('keeps both living writers and leaves a sole departed copy in its original file', async () => {
    const one = await RunFileStore.open(folder);
    const two = await RunFileStore.open(folder, { writerDeparted: () => false });
    await Promise.all([one.save([run(1), run(2)]), two.save([run(1, 'Second writer')])]);
    expect(await files()).toHaveLength(3);
    const onlyCopy = 'request-2.' + one.writerId + '.1.json';
    const stored = await files();
    const departed = new Set([one.writerId, two.writerId]);
    const next = await RunFileStore.open(folder, { writerDeparted: id => departed.has(id) });
    expect(await files()).toEqual(['request-1.' + next.writerId + '.1.json', onlyCopy]);
    expect(stored).toContain(onlyCopy);
    expect((await next.readChanged()).map(row => row.id)).toEqual(['request-2', 'request-1']);
  });

  it('folds complementary records before removing departed files and retries refused removal', async () => {
    const one = await RunFileStore.open(folder);
    const two = await RunFileStore.open(folder);
    const record = run(1);
    const first = { timestamp: record.startedAt, type: 'task.status' as const, from: 'one', to: 'pm', content: 'First fact' };
    const second = { ...first, from: 'two', content: 'Second fact' };
    await one.save([{ ...record, activity: [first] }]);
    await two.save([{ ...record, activity: [second] }]);
    const report = vi.fn();
    const original = await files();
    vi.mocked(fs.unlink).mockImplementation(async name => {
      if (String(name).endsWith(original[0])) throw ioError('EPERM');
      await disk.unlink(name);
    });
    const next = await RunFileStore.open(folder, { writerDeparted: id => id === one.writerId || id === two.writerId, report });
    const folded = 'request-1.' + next.writerId + '.1.json';
    expect(await files()).toEqual([original[0], folded].sort());
    const merged = JSON.parse((await disk.readFile(join(folder, folded), 'utf8')).split('\n')[1]) as RunRecord;
    expect(merged.activity.map(item => item.content).sort()).toEqual(['First fact', 'Second fact']);
    expect(await next.readChanged()).toEqual([merged]);
    expect(await next.readChanged()).toEqual([]);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ code: 'EPERM' }));
    vi.mocked(fs.unlink).mockImplementation(disk.unlink);
    await next.save([run(2)]);
    expect(await files()).toEqual([folded, 'request-2.' + next.writerId + '.2.json']);
  });

  it('keeps matching live copies because their next revisions can diverge', async () => {
    const one = await RunFileStore.open(folder);
    const two = await RunFileStore.open(folder);
    const base = run(1);
    const fact = { timestamp: base.startedAt, type: 'task.status' as const, from: 'pm', to: 'pm', content: 'Shared fact' };
    const shared = { ...base, activity: [fact] };
    await one.save([shared]);
    await two.save([shared]);
    await RunFileStore.open(folder);
    expect(await files()).toHaveLength(2);
    await one.save([base]);
    const restored = await (await RunFileStore.open(folder)).readChanged();
    expect(restored).toHaveLength(2);
    expect(restored).toContainEqual(shared);
    expect(restored).toContainEqual(base);
  });

  it('delivers a departed fold as one record so saving the first delivered row preserves both facts', async () => {
    const one = await RunFileStore.open(folder);
    const two = await RunFileStore.open(folder);
    const base = run(1);
    const fact = { timestamp: base.startedAt, type: 'task.status' as const, from: 'one', to: 'pm', content: 'First' };
    await one.save([{ ...base, activity: [fact] }]);
    await two.save([{ ...base, activity: [{ ...fact, from: 'two', content: 'Second' }] }]);
    const writer = await RunFileStore.open(folder, { writerDeparted: id => id === one.writerId || id === two.writerId });
    const [first] = await writer.readChanged();
    await writer.save([first]);
    const [durable] = await (await RunFileStore.open(folder)).readChanged();
    expect(durable.activity.map(item => item.content).sort()).toEqual(['First', 'Second']);
  });

  it('preserves undelivered foreign facts in a save before the first read, including after a crash', async () => {
    const one = await RunFileStore.open(folder);
    const two = await RunFileStore.open(folder);
    const base = run(1);
    const external = { timestamp: base.startedAt, type: 'task.status' as const, from: 'two', to: 'pm', content: 'External fact' };
    await one.save([base]);
    await two.save([{ ...base, activity: [external] }]);
    const next = await RunFileStore.open(folder, { writerDeparted: id => id === one.writerId || id === two.writerId });
    const local = { ...external, from: 'next', content: 'Local fact' };
    await next.save([{ ...base, activity: [local] }]);
    const [durable] = await (await RunFileStore.open(folder)).readChanged();
    expect(durable.activity.map(item => item.content).sort()).toEqual(['External fact', 'Local fact']);
    const [restored] = await next.readChanged();
    expect(restored.activity.map(item => item.content).sort()).toEqual(['External fact', 'Local fact']);
    expect(await next.readChanged()).toEqual([]);
    expect(await files()).toEqual(['request-1.' + next.writerId + '.2.json']);
  });

  it('remembers an opening fold before its busy verification read and protects its facts through a stale save', async () => {
    const one = await RunFileStore.open(folder);
    const two = await RunFileStore.open(folder);
    await one.save([withFacts('one')]);
    await two.save([withFacts('two')]);
    const report = vi.fn();
    let busy = true;
    vi.mocked(fs.readFile).mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      const name = basename(String(args[0]));
      if (busy && !name.includes(one.writerId) && !name.includes(two.writerId)) {
        busy = false;
        throw ioError('EBUSY');
      }
      return disk.readFile(...args);
    });
    const next = await RunFileStore.open(folder, { writerDeparted: id => id === one.writerId || id === two.writerId, report });
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ code: 'EBUSY' }));
    expect(await files()).toHaveLength(3);
    expect(next['pendingFolds'].get('request-1')).toBe(Infinity);
    await next.save([run(2)]);
    expect((await next.readChanged()).flatMap(record => record.activity.map(item => item.content)).sort()).toEqual(['one', 'two']);
    await next.save([withFacts('mine')]);
    expect(await durableFacts()).toEqual(['mine', 'one', 'two']);
  });

  it('remembers a live writer’s fold after a busy verification read and delivers it on the next refresh', async () => {
    const departed = new Set<string>();
    const report = vi.fn();
    const writer = await RunFileStore.open(folder, { writerDeparted: id => departed.has(id), report });
    const ledger = new RunLedger([withFacts('mine')]);
    await writer.save(ledger.snapshot());
    expect(await writer.readChanged()).toEqual([]);
    const other = await RunFileStore.open(folder);
    await other.save([withFacts('foreign confirmed')]);
    departed.add(other.writerId);
    writer['cleanupNeeded'] = true; // Enter the same retry path as a refused unlink.
    let busy = true;
    vi.mocked(fs.readFile).mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      if (busy && basename(String(args[0])) === `request-1.${writer.writerId}.3.json`) {
        busy = false;
        throw ioError('EBUSY');
      }
      return disk.readFile(...args);
    });
    await writer.save([run(2)]);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ code: 'EBUSY' }));
    await writer.save([run(3)]);
    ledger.mergePersistedRuns(await writer.readChanged());
    await writer.save([ledger.get('request-1')!]);
    expect(await durableFacts()).toEqual(['foreign confirmed', 'mine']);
  });

  it('keeps fold protection for all saves queued before the read fulfills', async () => {
    const one = await RunFileStore.open(folder);
    const two = await RunFileStore.open(folder);
    await one.save([withFacts('one')]);
    await two.save([withFacts('two')]);
    const next = await RunFileStore.open(folder, { writerDeparted: id => id === one.writerId || id === two.writerId });
    const reading = next.readChanged();
    const alreadyMerged = next.save([withFacts('one', 'two', 'mine')]);
    const stale = next.save([withFacts('mine', 'more')]);
    expect((await reading).flatMap(record => record.activity.map(item => item.content)).sort()).toEqual(['one', 'two']);
    await Promise.all([alreadyMerged, stale]);
    expect(await durableFacts()).toEqual(['mine', 'more', 'one', 'two']);
    expect(await next.readChanged()).toEqual([]);
  });

  it('saves unreadable start times alongside valid records and ranks them oldest', async () => {
    const writer = await RunFileStore.open(folder);
    const oldest = closed({ ...run(200), startedAt: 'not a date' });
    await writer.save([oldest, run(1)]);
    expect(await (await RunFileStore.open(folder)).readChanged()).toEqual([run(1), oldest]);
    await writer.save(Array.from({ length: 99 }, (_, i) => run(i + 2)));
    expect(await files()).toHaveLength(100);
    expect((await files()).some(name => name.startsWith('request-200.'))).toBe(false);
  });

  it('keeps a known date when the same request also has an unreadable start time', async () => {
    const writers = [await RunFileStore.open(folder), await RunFileStore.open(folder)];
    const [one, two] = writers.sort((a, b) => a.writerId.localeCompare(b.writerId));
    const startedAt = run(200).startedAt;
    await one.save([closed({ ...withFacts('undated copy'), startedAt: 'not a date' })]);
    await two.save([closed({ ...withFacts('dated copy'), startedAt })]);
    const third = await RunFileStore.open(folder);
    await third.save(Array.from({ length: 100 }, (_, i) => closed(run(i + 2))));
    expect((await files()).filter(name => name.startsWith('request-1.'))).toHaveLength(2);
    expect((await files()).some(name => name.startsWith('request-2.'))).toBe(false);
    const reader = await RunFileStore.open(folder, { writerDeparted: id => id === one.writerId || id === two.writerId });
    const [first] = await reader.readChanged();
    expect(first).toMatchObject({ id: 'request-1', startedAt });
    expect(first.activity.map(item => item.content).sort()).toEqual(['dated copy', 'undated copy']);
  });

  it('delivers other records while one file is unreadable and retries it on the next read', async () => {
    const writer = await RunFileStore.open(folder);
    await writer.save([run(1), run(2)]);
    const report = vi.fn();
    const reader = await RunFileStore.open(folder, { report });
    vi.mocked(fs.readFile).mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      if (basename(String(args[0])).startsWith('request-1.')) throw ioError('EBUSY');
      return disk.readFile(...args);
    });
    expect(await reader.readChanged()).toEqual([run(2)]);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ code: 'EBUSY' }));
    vi.mocked(fs.readFile).mockImplementation(disk.readFile);
    expect(await reader.readChanged()).toEqual([run(1)]);
    expect(await reader.readChanged()).toEqual([]);
  });

  it('defers folding, pruning and Reset completion while a listed body is unreadable', async () => {
    const one = await RunFileStore.open(folder);
    const two = await RunFileStore.open(folder);
    await one.save([closed(run(1)), run(2), run(200)]);
    await two.save([run(2, 'Second writer')]);
    vi.mocked(fs.readFile).mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      if (basename(String(args[0])).startsWith('request-200.')) throw ioError('EACCES');
      return disk.readFile(...args);
    });
    const next = await RunFileStore.open(folder, { writerDeparted: id => id === one.writerId || id === two.writerId });
    expect(await files()).toHaveLength(4);
    await next.save(Array.from({ length: 100 }, (_, i) => run(i + 3)));
    const beforeReset = await files();
    expect(beforeReset).toHaveLength(104);
    const generation = await next.beginReset();
    await expect(next.completeReset(generation)).rejects.toThrow('Could not read all run history for Reset');
    expect(await files()).toEqual(beforeReset);
    expect(await next.resetStatus()).toEqual({ generation, pending: true });
    vi.mocked(fs.readFile).mockImplementation(disk.readFile);
    await next.completeReset(generation);
    expect(await files()).toEqual([]);
  });

  it('succeeds when another window completes the same Reset during a cleanup error', async () => {
    const one = await RunFileStore.open(folder);
    await one.save([run(1)]);
    const generation = await one.beginReset();
    const two = await RunFileStore.open(folder);
    let racing = true;
    vi.mocked(fs.unlink).mockImplementation(async path => {
      if (racing && basename(String(path)).startsWith('request-1.')) {
        racing = false;
        await two.completeReset(generation);
        throw ioError('EIO');
      }
      await disk.unlink(path);
    });
    await expect(one.completeReset(generation)).resolves.toBeUndefined();
    expect(await two.resetStatus()).toEqual({ generation, pending: false });
  });

  it.each([false, true])('retries a refused Reset unlink and keeps pending on a persistent refusal (%s)', async persistent => {
    const writer = await RunFileStore.open(folder);
    await writer.save([run(1)]);
    const generation = await writer.beginReset();
    let attempts = 0;
    vi.mocked(fs.unlink).mockImplementation(async path => {
      if (basename(String(path)).startsWith('request-1.') && (++attempts === 1 || persistent)) throw ioError('EPERM');
      await disk.unlink(path);
    });
    if (persistent) await expect(writer.completeReset(generation)).rejects.toMatchObject({ code: 'EPERM' });
    else await expect(writer.completeReset(generation)).resolves.toBeUndefined();
    expect(attempts).toBe(2);
    expect(await writer.resetStatus()).toEqual({ generation, pending: persistent });
  });

  it('checks cached bodies for readability before completing Reset', async () => {
    const writer = await RunFileStore.open(folder);
    await writer.save([run(1), run(2)]);
    const original = await files();
    const generation = await writer.beginReset();
    vi.mocked(fs.readFile).mockRejectedValueOnce(ioError('EACCES'));
    await expect(writer.completeReset(generation)).rejects.toThrow('Could not read all run history for Reset');
    expect(await files()).toEqual(original);
    expect(await writer.resetStatus()).toEqual({ generation, pending: true });
  });

  it('replaces an own revision without a cleanup scan or loading another body', async () => {
    const writer = await RunFileStore.open(folder);
    await writer.save(Array.from({ length: 100 }, (_, i) => run(i + 1)));
    vi.mocked(fs.readdir).mockClear();
    vi.mocked(fs.readFile).mockClear();
    vi.mocked(fs.unlink).mockClear();
    await writer.save([run(100, 'Revised')]);
    expect(fs.readdir).toHaveBeenCalledTimes(2); // Only the generation fences.
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(vi.mocked(fs.unlink).mock.calls.map(([name]) => basename(String(name)))).toEqual([
      expect.stringMatching(/^stage\./), 'request-100.' + writer.writerId + '.1.json',
    ]);
    expect(await files()).toHaveLength(100);
  });

  it('retries a refused own unlink on the next save without losing the newer revision', async () => {
    const report = vi.fn();
    const writer = await RunFileStore.open(folder, { report });
    await writer.save([run(1)]);
    const [previous] = await files();
    vi.mocked(fs.unlink).mockImplementation(async name => {
      if (basename(String(name)) === previous) throw ioError('EPERM');
      await disk.unlink(name);
    });
    await writer.save([run(1, 'Second')]);
    expect(report).toHaveBeenCalledTimes(1);
    expect(await files()).toHaveLength(2);
    const reader = await RunFileStore.open(folder);
    expect(await reader.readChanged()).toEqual([run(1, 'Second')]);
    vi.mocked(fs.unlink).mockImplementation(disk.unlink);
    await writer.save([run(1, 'Third')]);
    expect(await files()).toEqual(['request-1.' + writer.writerId + '.3.json']);
    expect(await reader.readChanged()).toEqual([run(1, 'Third')]);
  });

  it('keeps the previous 100 when request 101 cannot be published and prunes after it is durable', async () => {
    const writer = await RunFileStore.open(folder);
    await writer.save([closed(run(1)), ...Array.from({ length: 99 }, (_, i) => run(i + 2))]);
    vi.mocked(fs.link).mockRejectedValueOnce(ioError('EIO'));
    await expect(writer.save([run(101)])).rejects.toThrow('EIO');
    expect((await files()).some(name => name.startsWith('request-1.'))).toBe(true);
    await writer.save([run(101)]);
    expect(await files()).toHaveLength(100);
    expect((await files()).some(name => name.startsWith('request-1.'))).toBe(false);
    const reader = await RunFileStore.open(folder);
    expect((await reader.readChanged()).map(row => row.id)).toEqual(Array.from({ length: 100 }, (_, i) => 'request-' + (101 - i)));
  });

  it('prunes an unknown writer only after its out-of-view record is closed', async () => {
    const unknown = await RunFileStore.open(folder);
    const live = await RunFileStore.open(folder);
    await unknown.save([closed(run(1)), run(2)]);
    const [oldClosed, oldOpen] = await files();
    await live.save(Array.from({ length: 100 }, (_, i) => run(i + 3)));
    expect(await files()).not.toContain(oldClosed);
    expect(await files()).toContain(oldOpen);
    await unknown.save([closed(run(1, 'Republished'))]);
    expect((await files()).some(name => name.startsWith('request-1.'))).toBe(false);
    vi.mocked(fs.unlink).mockImplementation(async name => {
      if (basename(String(name)) === oldOpen) throw ioError('EPERM');
      await disk.unlink(name);
    });
    await unknown.save([closed(run(2))]);
    expect(await files()).toContain(oldOpen);
    expect(await files()).toContain('request-2.' + unknown.writerId + '.4.json');
    vi.mocked(fs.unlink).mockImplementation(disk.unlink);
    await RunFileStore.open(folder);
    expect(await files()).toHaveLength(100);
    expect((await files()).some(name => name.startsWith('request-2.'))).toBe(false);
  });

  it('retries a missing unread fold only after 100 newer requests prove it was eligible for pruning', async () => {
    const one = await RunFileStore.open(folder);
    const two = await RunFileStore.open(folder);
    const original = closed(run(1));
    await one.save([original]);
    await two.save([original]);
    const folding = await RunFileStore.open(folder, { writerDeparted: id => id === one.writerId || id === two.writerId });
    const [folded] = await files();
    expect(folded).toBe('request-1.' + folding.writerId + '.1.json');
    const changed = closed(run(1, 'Republished'));
    vi.mocked(fs.readFile).mockRejectedValueOnce(ioError('ENOENT'));
    await expect(folding.save([changed])).rejects.toThrow('Could not read folded run history');
    expect(await files()).toEqual([folded]);
    const live = await RunFileStore.open(folder);
    await live.save(Array.from({ length: 100 }, (_, i) => run(i + 2)));
    expect(await files()).not.toContain(folded);
    await folding.save([changed]);
    expect(await files()).toHaveLength(100);
    expect((await files()).some(name => name.startsWith('request-1.'))).toBe(false);
  });

  it('reports a missing or refused store without confirming and retries after it is usable', async () => {
    const report = vi.fn();
    const writer = await RunFileStore.open(folder, { report });
    const offline = join(scratch, 'offline');
    await fs.rename(folder, offline);
    await expect(writer.save([run(1)])).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.writeFile(folder, '');
    await expect(writer.save([run(1)])).rejects.toMatchObject({ code: 'ENOTDIR' });
    await fs.unlink(folder);
    await fs.rename(offline, folder);
    await writer.save([run(1)]);
    expect(await (await RunFileStore.open(folder)).readChanged()).toEqual([run(1)]);
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('uses the later heartbeat and leaves an unproven stage and heartbeat alone', async () => {
    const writer = await RunFileStore.open(folder);
    const time = new Date('2026-01-02T00:00:00Z');
    const at = time.valueOf();
    expect(await writer.effectiveHeartbeat('epoch', at)).toBe(at);
    await writer.touchHeartbeat('epoch', time);
    expect(await writer.effectiveHeartbeat('epoch', at - 10)).toBe(at);
    expect(await writer.effectiveHeartbeat('epoch', at + 10)).toBe(at + 10);
    expect(await disk.readFile(join(folder, 'heartbeat.epoch'), 'utf8')).toBe('');
    const stage = 'stage.' + writer.writerId + '.' + writer.writerId + '.tmp';
    await fs.writeFile(join(folder, stage), 'abandoned bytes');
    await RunFileStore.open(folder);
    expect(await fs.readdir(folder)).toEqual(['heartbeat.epoch', stage]);
    await RunFileStore.open(folder, {
      writerDeparted: id => id === writer.writerId, epochDeparted: key => key === 'epoch',
    });
    expect(await fs.readdir(folder)).toEqual([]);
  });

  it('sweeps an expired stage while its writer is alive and leaves a failed save retryable', async () => {
    const writer = await RunFileStore.open(folder);
    const confirmed = run(1);
    const changed = run(1, 'New evidence');
    await writer.save([confirmed]);
    vi.mocked(fs.link).mockImplementationOnce(async (staged, final) => {
      const expired = new Date(Date.now() - RUN_OWNER_LEASE_MS - 1_000);
      await disk.utimes(staged, expired, expired);
      const reader = await RunFileStore.open(folder);
      expect(await reader.readChanged()).toEqual([confirmed]);
      return disk.link(staged, final);
    });
    await expect(writer.save([changed])).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(folder)).toEqual(['request-1.' + writer.writerId + '.1.json']);
    await writer.save([changed]);
    expect(await files()).toEqual(['request-1.' + writer.writerId + '.3.json']);
    expect(await (await RunFileStore.open(folder)).readChanged()).toEqual([changed]);
  });

  it('recovers a pending Reset and ignores a late publication from the old generation', async () => {
    const before = await RunFileStore.open(folder);
    await before.save([run(1)]);
    const [oldName] = await files();
    const late = await disk.readFile(join(folder, oldName));
    const generation = await before.beginReset();
    await expect(before.save([run(2)])).rejects.toThrow('reopen after Reset');
    const resumed = await RunFileStore.open(folder);
    expect(await resumed.resetStatus()).toEqual({ generation, pending: true });
    expect(await resumed.readChanged()).toEqual([]);
    await resumed.completeReset(generation);
    await fs.writeFile(join(folder, oldName), late);
    const next = await RunFileStore.open(folder);
    expect(await next.resetStatus()).toEqual({ generation, pending: false });
    expect(await next.readChanged()).toEqual([]);
    expect(await files()).toEqual([]);
    await next.save([run(2)]);
    expect(await (await RunFileStore.open(folder)).readChanged()).toEqual([run(2)]);
  });

  it('holds 100 records after 200 requests, 50 restarts and 10 interrupted saves', async () => {
    const departed = new Set<string>();
    const endedEpochs = new Set<string>();
    const opts = { writerDeparted: (id: string) => departed.has(id), epochDeparted: (key: string) => endedEpochs.has(key) };
    let writer = await RunFileStore.open(folder, opts);
    for (let restart = 0; restart < 50; restart++) {
      const epoch = 'epoch-' + restart;
      await writer.touchHeartbeat(epoch);
      const records = Array.from({ length: 4 }, (_, i) => run(restart * 4 + i + 1));
      const interrupted = restart % 5 === 0;
      if (interrupted) {
        vi.mocked(fs.link).mockImplementationOnce(disk.link).mockRejectedValueOnce(ioError('EIO'));
        vi.mocked(fs.unlink).mockImplementation(async name => {
          if (String(name).endsWith('.tmp')) throw ioError('EPERM');
          await disk.unlink(name);
        });
        await expect(writer.save(records)).rejects.toThrow('EIO');
        vi.mocked(fs.unlink).mockImplementation(disk.unlink);
      } else {
        await writer.save(records);
      }
      departed.add(writer.writerId);
      endedEpochs.add(epoch);
      writer = await RunFileStore.open(folder, opts);
      if (interrupted) await writer.save(records);
    }
    await writer.touchHeartbeat('current');
    expect(await fs.readdir(folder)).toHaveLength(101);
    expect(await files()).toHaveLength(100);
    expect(new Set((await writer.readChanged()).map(row => row.id))).toEqual(
      new Set(Array.from({ length: 100 }, (_, i) => 'request-' + (i + 101))),
    );
    expect((await fs.readdir(folder)).filter(name => !name.endsWith('.json'))).toEqual(['heartbeat.current']);
  }, 60_000);
});
