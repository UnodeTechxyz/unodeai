import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RunFileStore } from '../RunFileStore';
import { resetRunHistory, upgradeRunHistory, type RunHistoryRoot } from '../RunHistoryUpgrade';

vi.mock('node:fs/promises', async importOriginal => {
  const disk = await importOriginal<typeof fs>();
  return { ...disk, link: vi.fn(disk.link), readFile: vi.fn(disk.readFile), rm: vi.fn(disk.rm), unlink: vi.fn(disk.unlink) };
});

let scratch: string;
let folder: string;

beforeEach(async () => {
  scratch = await fs.mkdtemp(join(tmpdir(), 'unode-run-upgrade-'));
  folder = join(scratch, 'runs');
});

afterEach(async () => {
  vi.restoreAllMocks();
  const disk = await vi.importActual<typeof fs>('node:fs/promises');
  vi.mocked(fs.link).mockReset().mockImplementation(disk.link);
  vi.mocked(fs.readFile).mockReset().mockImplementation(disk.readFile);
  vi.mocked(fs.rm).mockReset().mockImplementation(disk.rm);
  vi.mocked(fs.unlink).mockReset().mockImplementation(disk.unlink);
  await fs.rm(scratch, { recursive: true, force: true });
});

function oldRun(number: number, correlation = 'fact-' + number) {
  return {
    schemaVersion: 8, id: 'request-' + number, coordinatorId: 'pm',
    correlationIds: [correlation], status: 'closed', delegations: [],
    startedAt: new Date(Date.UTC(2026, 0, 1) + number * 1_000).toISOString(),
  };
}

const sharedKey = 'roam.runs';
const hostKey = 'roam.runs.host.window';
const mergedKey = 'roam.runs.merged.v8';
const interrupted = new Error('Synthetic interruption');

function root(id: string, initial: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(initial));
  const update = vi.fn(async (key: string, value: unknown) => {
    if (value === undefined) values.delete(key);
    else values.set(key, value);
  });
  const source: RunHistoryRoot = {
    id,
    state: { keys: () => [...values.keys()], get: <T>(key: string) => values.get(key) as T, update },
  };
  return { ...source, values, update };
}

async function copies(): Promise<string[]> {
  return (await fs.readdir(folder)).filter(name => name.endsWith('.copy') || name.endsWith('.candidate'));
}

async function durable() {
  return (await RunFileStore.open(folder)).readChanged();
}

it('imports the bound and proven earlier keys by ID and takes only verified legacy values', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)], [hostKey]: [oldRun(1, 'host fact')], 'unrelated.key': 42 });
  const earlier = root('earlier', { [mergedKey]: [oldRun(1, 'earlier fact'), oldRun(2)] });
  const unrelated = root('unproven', { [sharedKey]: [oldRun(3)] });
  const result = await upgradeRunHistory({ folder, bound, provenEarlierRoots: [earlier] });
  expect(result.error).toBeUndefined();
  expect(result.mode).toBe('files');
  expect(result.files.map(row => row.id)).toEqual(['request-2', 'request-1']);
  expect(new Set(result.files[1].correlationIds)).toEqual(new Set(['fact-1', 'host fact', 'earlier fact']));
  expect(await durable()).toEqual(result.files);
  expect(bound.values.get('unrelated.key')).toBe(42);
  expect(bound.values.has(sharedKey)).toBe(false);
  expect(bound.values.has(hostKey)).toBe(false);
  expect(earlier.values.size).toBe(0);
  expect(unrelated.values.get(sharedKey)).toEqual([oldRun(3)]);
  const [name, unexpected] = await copies();
  expect(unexpected).toBeUndefined();
  const copy = JSON.parse(await fs.readFile(join(folder, name), 'utf8'));
  expect(copy).toEqual(expect.arrayContaining([{ root: 'earlier', key: mergedKey, value: [oldRun(1, 'earlier fact'), oldRun(2)] }]));
});

it.each(['copy', 'import', 'readback'])('can resume a crash after %s without taking any key early', async phase => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const options = { folder, bound };
  if (phase === 'readback') bound.update.mockRejectedValueOnce(interrupted);
  else {
    const save = RunFileStore.prototype.save;
    vi.spyOn(RunFileStore.prototype, 'save').mockImplementationOnce(async function (this: RunFileStore, records) {
      if (phase === 'import') await save.call(this, records);
      throw interrupted;
    });
  }
  expect(await upgradeRunHistory(options)).toMatchObject({ mode: 'legacy', error: interrupted });
  expect(bound.values.get(sharedKey)).toEqual([oldRun(1)]);
  expect(await copies()).toHaveLength(1);
  expect((await durable()).map(row => row.id)).toEqual(phase === 'copy' ? [] : ['request-1']);
  expect(await upgradeRunHistory(options)).toMatchObject({ mode: 'files', files: [{ id: 'request-1' }] });
  expect(bound.values.has(sharedKey)).toBe(false);
  expect(await copies()).toHaveLength(1);
});

it('compares retained bodies before even attempting a key removal', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const read = RunFileStore.prototype.readChanged;
  vi.spyOn(RunFileStore.prototype, 'readChanged')
    .mockImplementationOnce(function (this: RunFileStore) { return read.call(this); })
    .mockImplementationOnce(async function (this: RunFileStore) {
      return (await read.call(this)).map(row => ({ ...row, correlationIds: ['different fact'] }));
    });
  const result = await upgradeRunHistory({ folder, bound });
  expect(result).toMatchObject({ mode: 'legacy', error: new Error('Could not verify imported run history') });
  expect(bound.update).not.toHaveBeenCalled();
  expect(bound.values.get(sharedKey)).toEqual([oldRun(1)]);
});

it('checks the written safety copy before saving any run or removing a key', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const disk = await vi.importActual<typeof fs>('node:fs/promises');
  vi.mocked(fs.readFile).mockImplementation(async (path, options) => {
    const bytes = await disk.readFile(path, options);
    return String(path).endsWith('.candidate') ? 'different bytes' : bytes;
  });
  const result = await upgradeRunHistory({ folder, bound });
  expect(result).toMatchObject({ mode: 'legacy', error: new Error('Run history safety copy failed verification') });
  expect(bound.update).not.toHaveBeenCalled();
  expect(await durable()).toEqual([]);
});

it.each(['candidate', 'run', 'archive'])('retains legacy keys after an I/O error checking a published %s', async phase => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const options = { folder, bound };
  const disk = await vi.importActual<typeof fs>('node:fs/promises');
  const unreadable = Object.assign(new Error('Synthetic failed check read'), { code: 'EIO' });
  let failedRead: { path: string; bytes: Buffer } | undefined;
  vi.mocked(fs.readFile).mockImplementation(async (path, options) => {
    const bytes = await disk.readFile(path, options);
    const suffix = phase === 'candidate' ? '.candidate' : phase === 'run' ? '.json' : '.copy';
    if (!failedRead && String(path).endsWith(suffix)) {
      failedRead = { path: String(path), bytes: typeof bytes === 'string' ? Buffer.from(bytes) : bytes };
      throw unreadable;
    }
    return bytes;
  });

  const interruptedUpgrade = await upgradeRunHistory(options);
  expect(interruptedUpgrade.error).toBe(unreadable);
  expect(interruptedUpgrade.mode).toBe(phase === 'archive' ? 'files' : 'legacy');
  expect(bound.update).not.toHaveBeenCalledWith(sharedKey, undefined);
  expect(bound.values.get(sharedKey)).toEqual([oldRun(1)]);
  expect(failedRead).toBeDefined();
  await expect(disk.readFile(failedRead!.path)).resolves.toEqual(failedRead!.bytes);
  if (phase === 'run') expect(bound.update).not.toHaveBeenCalled();

  const retry = await upgradeRunHistory(options);
  expect(retry.error).toBeUndefined();
  expect(retry.files.map(row => row.id)).toEqual(['request-1']);
  expect(vi.mocked(fs.link).mock.calls.filter(([, destination]) => String(destination) === failedRead!.path)).toHaveLength(1);
  expect(bound.values.has(sharedKey)).toBe(false);
  expect(await copies()).toEqual([expect.stringMatching(/\.copy$/)]);
});

it('retries an incomplete check even if a second readable copy matches the expected request', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const options = { folder, bound };
  const initial = await upgradeRunHistory(options);
  expect(initial.error).toBeUndefined();
  const firstCopy = (await fs.readdir(folder)).find(name => name.endsWith('.json'))!;
  await (await RunFileStore.open(folder)).save(initial.files);
  bound.values.clear();
  bound.values.set(sharedKey, [oldRun(1)]);

  const save = RunFileStore.prototype.save;
  const disk = await vi.importActual<typeof fs>('node:fs/promises');
  const unreadable = Object.assign(new Error('Synthetic unreadable run copy'), { code: 'EIO' });
  vi.spyOn(RunFileStore.prototype, 'save').mockImplementationOnce(async function (this: RunFileStore, records) {
    await save.call(this, records);
    vi.mocked(fs.readFile).mockImplementation(async (path, options) => {
      if (String(path) === join(folder, firstCopy)) throw unreadable;
      return disk.readFile(path, options);
    });
  });
  expect(await upgradeRunHistory(options)).toMatchObject({ mode: 'legacy', error: unreadable });
  expect(bound.values.get(sharedKey)).toEqual([oldRun(1)]);
  vi.mocked(fs.readFile).mockImplementation(disk.readFile);
  expect((await upgradeRunHistory(options)).error).toBeUndefined();
  expect(bound.values.has(sharedKey)).toBe(false);
});

it('publishes and verifies the safety copy where hard links are unavailable', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const disk = await vi.importActual<typeof fs>('node:fs/promises');
  vi.mocked(fs.link).mockImplementation(async (from, to) => {
    if (String(to).endsWith('.candidate') || String(to).endsWith('.copy')) {
      throw Object.assign(new Error('Hard links unavailable'), { code: 'ENOTSUP' });
    }
    await disk.link(from, to);
  });
  expect((await upgradeRunHistory({ folder, bound })).error).toBeUndefined();
  expect(bound.values.has(sharedKey)).toBe(false);
  expect(await copies()).toEqual([expect.stringMatching(/\.copy$/)]);
  expect((await fs.readdir(folder)).some(name => name.endsWith('.tmp'))).toBe(false);
});

it.each([hostKey, sharedKey])('uses checked files after interruption removing %s and rereads leftovers', async interruptedKey => {
  const bound = root('bound', { [hostKey]: [oldRun(1)], [sharedKey]: [oldRun(2)] });
  const update = bound.update.getMockImplementation()!;
  bound.update.mockImplementation(async (key, value) => {
    await update(key, value);
    if (key === interruptedKey) throw interrupted;
  });
  const options = { folder, bound };
  const result = await upgradeRunHistory(options);
  expect(result).toMatchObject({ mode: 'files', error: interrupted });
  expect(result.files.map(row => row.id)).toEqual(['request-2', 'request-1']);
  expect(bound.values.has(interruptedKey)).toBe(false);
  bound.values.set(sharedKey, [oldRun(3)]);
  bound.update.mockImplementation(update);
  const retry = await upgradeRunHistory(options);
  expect(retry.error).toBeUndefined();
  expect(retry.files.map(row => row.id)).toEqual(['request-3', 'request-2', 'request-1']);
  expect(bound.values.has(sharedKey)).toBe(false);
});

it('leaves a key that changes between copy and removal, then imports the fresh value', async () => {
  const bound = root('bound', { [hostKey]: [oldRun(1)] });
  const update = bound.update.getMockImplementation()!;
  bound.update.mockImplementationOnce(async (key, value) => {
    await update(key, value);
    bound.values.set(hostKey, [oldRun(1, 'later fact')]);
  });
  const options = { folder, bound };
  expect((await upgradeRunHistory(options)).error).toBeUndefined();
  expect(bound.values.get(hostKey)).toEqual([oldRun(1, 'later fact')]);
  const retry = await upgradeRunHistory(options);
  expect(retry.error).toBeUndefined();
  expect(new Set(retry.files.find(row => row.correlationIds.includes('later fact'))?.correlationIds))
    .toEqual(new Set(['later fact', 'fact-1']));
  expect(bound.values.has(hostKey)).toBe(false);
});

it.each([0, 1])('moves the same keys concurrently with window %i completing first', async first => {
  const bound = root('bound', { [hostKey]: [oldRun(1)], [sharedKey]: [oldRun(2)] });
  const windows = Array.from({ length: 2 }, () => ({ ready: Promise.withResolvers<void>(), go: Promise.withResolvers<void>() }));
  const save = RunFileStore.prototype.save;
  let index = 0;
  vi.spyOn(RunFileStore.prototype, 'save').mockImplementation(async function (this: RunFileStore, records) {
    const window = windows[index++];
    window.ready.resolve();
    await window.go.promise;
    await save.call(this, records);
  });
  const options = { folder, bound };
  const attempts = windows.map(() => upgradeRunHistory(options));
  try {
    await Promise.race([
      Promise.all(windows.map(window => window.ready.promise)),
      Promise.race(attempts).then(result => { throw result.error ?? new Error('Upgrade skipped the save barrier'); }),
    ]);
    windows[first].go.resolve();
    expect((await Promise.race(attempts)).error).toBeUndefined();
  } finally {
    for (const window of windows) window.go.resolve();
  }
  expect((await Promise.all(attempts)).every(result => result.error === undefined)).toBe(true);
  expect(new Set((await durable()).map(row => row.id))).toEqual(new Set(['request-1', 'request-2']));
  expect(bound.values.has(hostKey)).toBe(false);
  expect(bound.values.has(sharedKey)).toBe(false);
  expect(await copies()).toHaveLength(1);
});

it('checks the generation after readback so a racing Reset cannot remove an old key or leave a copy', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const options = { folder, bound };
  const read = RunFileStore.prototype.readChanged;
  const checked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(RunFileStore.prototype, 'readChanged')
    .mockImplementationOnce(function (this: RunFileStore) { return read.call(this); })
    .mockImplementationOnce(async function (this: RunFileStore) {
      const records = await read.call(this);
      checked.resolve();
      await resume.promise;
      return records;
    });
  const moving = upgradeRunHistory(options);
  await checked.promise;
  await resetRunHistory(options);
  bound.values.set(sharedKey, [oldRun(2)]);
  resume.resolve();
  expect(await moving).toMatchObject({ mode: 'files', files: [], error: expect.any(Error) });
  expect(bound.values.get(sharedKey)).toEqual([oldRun(2)]);
  expect([...bound.values.keys()]).toEqual([sharedKey]);
  expect(await copies()).toEqual([]);
  expect(await durable()).toEqual([]);
});

it('drops a file-only read if another window completes Reset before it returns', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const options = { folder, bound };
  expect((await upgradeRunHistory(options)).error).toBeUndefined();
  const read = RunFileStore.prototype.readChanged;
  vi.spyOn(RunFileStore.prototype, 'readChanged').mockImplementationOnce(async function (this: RunFileStore) {
    const files = await read.call(this);
    await resetRunHistory(options);
    return files;
  });
  expect(await upgradeRunHistory(options)).toMatchObject({ mode: 'files', files: [], error: expect.any(Error) });
  expect(await durable()).toEqual([]);
});

it('a late old receipt cannot overwrite the receipt for a newer Reset generation', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const options = { folder, bound };
  const aboutToMark = Promise.withResolvers<void>();
  const resumeMark = Promise.withResolvers<void>();
  const update = bound.update.getMockImplementation()!;
  bound.update.mockImplementationOnce(async (key, value) => {
    aboutToMark.resolve();
    await resumeMark.promise;
    await update(key, value);
  });
  const moving = upgradeRunHistory(options);
  await aboutToMark.promise;
  try {
    await resetRunHistory(options);
    bound.values.set(sharedKey, [oldRun(2)]);
    expect((await upgradeRunHistory(options)).error).toBeUndefined();
  } finally {
    resumeMark.resolve();
  }
  expect(await moving).toMatchObject({ mode: 'files', files: [], error: expect.any(Error) });
  const retry = await upgradeRunHistory(options);
  expect(retry.error).toBeUndefined();
  expect(retry.files.map(row => row.id)).toEqual(['request-2']);
  const { generation } = await retry.store!.resetStatus();
  expect([...bound.values.values()]).toEqual([generation]);
});

it.each(['save', 'receipt'])('leaves one checked candidate across repeated %s failures and changed values', async phase => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  if (phase === 'save') vi.spyOn(RunFileStore.prototype, 'save').mockRejectedValue(interrupted);
  else bound.update.mockRejectedValue(interrupted);
  for (const [index, value] of [1, 1, 2, 3].entries()) {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1) + index * 1_000);
    bound.values.set(sharedKey, [oldRun(value)]);
    expect((await upgradeRunHistory({ folder, bound })).error).toBe(interrupted);
    const [candidate, extra] = await copies();
    expect(extra).toBeUndefined();
    expect(candidate).toMatch(/\.candidate$/);
    await fs.utimes(join(folder, candidate), new Date(), new Date(Date.now()));
  }
});

it('leaves the keys when another window displaces its candidate before promotion', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const options = { folder, bound };
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const save = RunFileStore.prototype.save;
  const saveSpy = vi.spyOn(RunFileStore.prototype, 'save').mockImplementationOnce(async function (this: RunFileStore, records) {
    ready.resolve();
    await release.promise;
    await save.call(this, records);
  }).mockRejectedValueOnce(interrupted);
  const oldAttempt = upgradeRunHistory(options);
  try {
    await ready.promise;
    const [older] = await copies();
    const earlier = new Date(Date.now() - 10_000);
    await fs.utimes(join(folder, older), earlier, earlier);
    bound.values.set(sharedKey, [oldRun(1, 'fresh fact')]);
    expect((await upgradeRunHistory(options)).error).toBe(interrupted);
    expect(await copies()).not.toContain(older);
  } finally {
    release.resolve();
  }
  expect((await oldAttempt).error).toBeInstanceOf(Error);
  expect(bound.values.get(sharedKey)).toEqual([oldRun(1, 'fresh fact')]);
  saveSpy.mockRestore();
  const retry = await upgradeRunHistory(options);
  expect(retry.error).toBeUndefined();
  expect(retry.files.some(row => row.correlationIds.includes('fresh fact'))).toBe(true);
  expect(bound.values.has(sharedKey)).toBe(false);
});

it('checks the same newest 100 requests as the store when start times tie', async () => {
  const records = Array.from({ length: 101 }, (_, index) => ({ ...oldRun(index + 1), startedAt: oldRun(1).startedAt }));
  const bound = root('bound', { [sharedKey]: records });
  const result = await upgradeRunHistory({ folder, bound });
  expect(result.error).toBeUndefined();
  expect(result.files.map(row => row.id)).toEqual(records.map(row => row.id).sort().slice(0, 100));
  expect(bound.values.has(sharedKey)).toBe(false);
});

it.each(['not a date', undefined])('keeps all 100 valid dates beside an unreadable start time (%s)', async startedAt => {
  const valid = Array.from({ length: 100 }, (_, index) => oldRun(index + 1));
  valid[0].startedAt = '1965-01-01T00:00:00.000Z';
  const unreadable = { ...oldRun(101), startedAt };
  const bound = root('bound', { [sharedKey]: [...valid, unreadable] });
  expect((await upgradeRunHistory({ folder, bound })).error).toBeUndefined();
  expect((await durable()).map(row => row.id)).toEqual(valid.reverse().map(row => row.id));
  expect(bound.values.has(sharedKey)).toBe(false);
});

it('keeps the actual newest requests before removing keys with invalid or noncanonical dates', async () => {
  const invalid = { ...oldRun(101), startedAt: 'not a date' };
  const noncanonical = { ...oldRun(102), startedAt: '2025-12-31T19:01:42-05:00' };
  const badCopy = { ...oldRun(100, 'fact with invalid time'), startedAt: 'not a date' };
  const valid = Array.from({ length: 100 }, (_, index) => oldRun(index + 1));
  const bound = root('bound', { [hostKey]: [badCopy], [sharedKey]: [...valid, invalid, noncanonical] });
  const result = await upgradeRunHistory({ folder, bound });
  expect(result.error).toBeUndefined();
  expect((await durable()).map(row => row.id)).toEqual(['request-102', ...valid.slice(1).reverse().map(row => row.id)]);
  expect(result.files.find(row => row.id === 'request-100')).toMatchObject({
    startedAt: oldRun(100).startedAt,
    correlationIds: expect.arrayContaining(['fact-100', 'fact with invalid time']),
  });
  expect(bound.values.has(sharedKey)).toBe(false);
});

it('moves a run with an unreadable start time when it fits alongside readable rows', async () => {
  const invalid = { ...oldRun(2), startedAt: 'not a date' };
  const bound = root('bound', { [sharedKey]: [oldRun(1), invalid] });
  expect((await upgradeRunHistory({ folder, bound })).error).toBeUndefined();
  expect(await durable()).toMatchObject([{ id: 'request-1' }, { id: 'request-2', startedAt: 'not a date' }]);
  expect(bound.values.has(sharedKey)).toBe(false);
});

it('merges old-format work written after downgrade and expires each checked copy at 30 days', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const options = { folder, bound };
  expect((await upgradeRunHistory(options)).error).toBeUndefined();
  const [first] = await copies();
  const firstAt = new Date('2026-01-01T00:00:00Z');
  await fs.utimes(join(folder, first), firstAt, firstAt);
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-30T23:59:59Z'));
  bound.values.set(hostKey, [oldRun(1, 'downgrade fact'), oldRun(2)]);
  const next = await upgradeRunHistory(options);
  expect(next.error).toBeUndefined();
  expect(next.files.map(row => row.id)).toEqual(['request-2', 'request-1', 'request-1']);
  expect(next.files.some(row => row.correlationIds.includes('downgrade fact') && row.correlationIds.includes('fact-1'))).toBe(true);
  expect(await copies()).toHaveLength(2);
  vi.mocked(Date.now).mockReturnValue(Date.parse('2026-01-31T00:00:00Z'));
  expect((await upgradeRunHistory(options)).error).toBeUndefined();
  expect(await copies()).toHaveLength(1);
  expect(await copies()).not.toContain(first);
});

it('falls back on an unwritable folder before cutover and uses files after receipt', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const unavailable = join(scratch, 'regular-file');
  await fs.writeFile(unavailable, 'synthetic obstruction');
  expect(await upgradeRunHistory({ folder: unavailable, bound })).toMatchObject({ mode: 'legacy', error: expect.any(Error) });
  expect(bound.values.has(sharedKey)).toBe(true);
  expect((await upgradeRunHistory({ folder, bound })).error).toBeUndefined();
  bound.values.set(sharedKey, [oldRun(2)]);
  expect(await upgradeRunHistory({ folder: unavailable, bound })).toMatchObject({ mode: 'files', error: expect.any(Error) });
  expect(bound.values.get(sharedKey)).toEqual([oldRun(2)]);
});

it('leaves pre-cutover keys alone when opening fails and resumes the pending Reset before import', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const options = { folder, bound };
  const store = await RunFileStore.open(folder);
  const generation = await store.beginReset();
  const unavailable = Object.assign(new Error('Synthetic open failure'), { code: 'EACCES' });
  vi.spyOn(RunFileStore, 'open').mockRejectedValueOnce(unavailable);
  const save = vi.spyOn(RunFileStore.prototype, 'save');
  expect(await upgradeRunHistory(options)).toMatchObject({ mode: 'legacy', error: unavailable, files: [] });
  expect(bound.values.get(sharedKey)).toEqual([oldRun(1)]);
  expect(bound.update).not.toHaveBeenCalled();
  expect(await store.resetStatus()).toEqual({ generation, pending: true });

  expect(await upgradeRunHistory(options)).toMatchObject({ mode: 'files', files: [] });
  expect(save).not.toHaveBeenCalled();
  expect(bound.update.mock.calls).toEqual([[sharedKey, undefined], ['unode.runHistory.fileCutover.v1.' + generation, generation]]);
  expect(await store.resetStatus()).toEqual({ generation, pending: false });
  expect(await copies()).toEqual([]);
  expect(await durable()).toEqual([]);
});

it.each(['locked file', 'pending mark', 'unavailable folder', 'second interruption'])(
  'preserves post-Reset work when startup resumes (%s)', async phase => {
    const bound = root('bound', { [sharedKey]: [oldRun(1)] });
    const earlier = root('earlier');
    const options = { folder, bound, provenEarlierRoots: [earlier] };
    const disk = await vi.importActual<typeof fs>('node:fs/promises');
    const locked = Object.assign(new Error('Locked run file'), { code: 'EACCES' });
    if (phase === 'locked file') {
      expect((await upgradeRunHistory(options)).error).toBeUndefined();
      vi.mocked(fs.readFile).mockImplementation(async (path, encoding) => {
        if (String(path).endsWith('.json')) throw locked;
        return disk.readFile(path, encoding);
      });
    } else {
      const begin = RunFileStore.prototype.beginReset;
      vi.spyOn(RunFileStore.prototype, 'beginReset').mockImplementationOnce(async function (this: RunFileStore) {
        await begin.call(this);
        throw interrupted;
      });
    }
    await expect(resetRunHistory(options)).rejects.toThrow();
    vi.mocked(fs.readFile).mockImplementation(disk.readFile);
    const mark = (await fs.readdir(folder)).find(name => name.endsWith('.pending'))!;
    const markedAt = (await fs.stat(join(folder, mark))).mtimeMs;
    const stale = { ...oldRun(1), startedAt: new Date(markedAt - 60_000).toISOString() };
    const startedAt = new Date(markedAt + 60_000).toISOString();
    const fresh = { ...oldRun(2), startedAt };
    const unknown = { ...oldRun(3), startedAt: 'unreadable' };
    const tied = { ...oldRun(5), startedAt: new Date(Math.floor(markedAt)).toISOString() };
    if (phase === 'unavailable folder') {
      vi.spyOn(RunFileStore, 'open').mockRejectedValueOnce(locked);
      expect(await upgradeRunHistory(options)).toMatchObject({ mode: 'legacy', error: locked });
    }
    bound.values.set(sharedKey, [stale, fresh, tied]);
    earlier.values.set(hostKey, [stale, unknown]);
    const expected = ['request-2', 'request-3', 'request-5'];
    if (phase === 'second interruption') {
      const update = bound.update.getMockImplementation()!;
      bound.update.mockImplementationOnce(async (key, value) => {
        await update(key, value);
        earlier.values.set(hostKey, [stale, unknown, { ...oldRun(4), startedAt }]);
        throw interrupted;
      });
      expect(await upgradeRunHistory(options)).toMatchObject({ mode: 'files', error: interrupted });
      expect(bound.values.get(sharedKey)).toEqual([fresh, tied]);
      expected.splice(2, 0, 'request-4');
    }
    expect((await upgradeRunHistory(options)).error).toBeUndefined();
    expect((await durable()).map(row => row.id).sort()).toEqual(expected);
    expect(bound.values.has(sharedKey)).toBe(false);
    expect(earlier.values.has(hostKey)).toBe(false);
    expect(await copies()).toEqual([expect.stringMatching(/\.copy$/)]);
  },
);

it.each(['expired copy', 'old receipt'])('still reads and imports when it cannot remove an %s', async failure => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const report = vi.fn();
  const options = { folder, bound, storeOptions: { report } };
  expect((await upgradeRunHistory(options)).error).toBeUndefined();
  if (failure === 'expired copy') {
    const [copy] = await copies();
    await fs.utimes(join(folder, copy), new Date(0), new Date(0));
    vi.mocked(fs.rm).mockRejectedValueOnce(interrupted);
  } else {
    const stale = 'unode.runHistory.fileCutover.v1.!stale';
    bound.values.set(stale, 'stale');
    const update = bound.update.getMockImplementation()!;
    bound.update.mockImplementation(async (key, value) => {
      if (key === stale) throw interrupted;
      await update(key, value);
    });
  }
  bound.values.set(sharedKey, [oldRun(2)]);
  const result = await upgradeRunHistory(options);
  expect(result.error).toBeUndefined();
  expect(result.files.map(row => row.id)).toEqual(['request-2', 'request-1']);
  expect(bound.values.has(sharedKey)).toBe(false);
  expect(report).toHaveBeenCalledWith(interrupted);
});

it('imports readable keys and leaves the damaged key intact', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)], [hostKey]: { unexpected: true } });
  const report = vi.fn();
  const result = await upgradeRunHistory({ folder, bound, storeOptions: { report } });
  expect(result.error).toBeUndefined();
  expect(result.files.map(row => row.id)).toEqual(['request-1']);
  expect(bound.values.get(hostKey)).toEqual({ unexpected: true });
  expect(bound.values.has(sharedKey)).toBe(false);
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining(hostKey) }));
});

it('stays file-backed after another window cuts over during a failed open', async () => {
  const bound = root('bound', { [sharedKey]: [oldRun(1)] });
  const options = { folder, bound };
  const opening = Promise.withResolvers<void>();
  vi.spyOn(RunFileStore, 'open').mockImplementationOnce(async () => {
    await opening.promise;
    throw interrupted;
  });
  const failed = upgradeRunHistory(options);
  try { expect((await upgradeRunHistory(options)).error).toBeUndefined(); }
  finally { opening.resolve(); }
  expect(await failed).toMatchObject({ mode: 'files', error: interrupted });
});

it('stays file-backed after a successful start with no old history', async () => {
  const bound = root('bound');
  const options = { folder, bound };
  expect(await upgradeRunHistory(options)).toMatchObject({ mode: 'files', files: [] });
  vi.spyOn(RunFileStore, 'open').mockRejectedValueOnce(interrupted);
  expect(await upgradeRunHistory(options)).toMatchObject({ mode: 'files', error: interrupted });
});

it.each(['pending', 'copy', 'bound key', 'earlier key', 'receipt', 'run file', 'complete'])(
  'resumes a Reset interrupted after clearing %s before importing again', async phase => {
    const bound = root('bound', { [sharedKey]: [oldRun(1)] });
    const earlier = root('earlier');
    const unrelated = root('unproven', { [sharedKey]: [oldRun(4)] });
    const options = { folder, bound, provenEarlierRoots: [earlier] };
    expect((await upgradeRunHistory(options)).error).toBeUndefined();
    bound.values.set(sharedKey, [oldRun(2)]);
    earlier.values.set(hostKey, [oldRun(3)]);

    if (phase === 'pending') {
      const begin = RunFileStore.prototype.beginReset;
      vi.spyOn(RunFileStore.prototype, 'beginReset').mockImplementationOnce(async function (this: RunFileStore) {
        await begin.call(this);
        throw interrupted;
      });
    } else if (phase === 'complete') {
      const complete = RunFileStore.prototype.completeReset;
      vi.spyOn(RunFileStore.prototype, 'completeReset').mockImplementationOnce(async function (this: RunFileStore, generation) {
        await complete.call(this, generation);
        throw interrupted;
      });
    } else if (phase === 'copy' || phase === 'run file') {
      const disk = await vi.importActual<typeof fs>('node:fs/promises');
      if (phase === 'copy') vi.mocked(fs.rm).mockImplementationOnce(async (path, options) => {
        await disk.rm(path, options);
        throw interrupted;
      });
      else vi.mocked(fs.unlink).mockImplementation(async path => {
        await disk.unlink(path);
        if (String(path).endsWith('.json')) throw interrupted;
      });
    } else {
      const target = phase === 'earlier key' ? earlier : bound;
      const update = target.update.getMockImplementation()!;
      target.update.mockImplementation(async (key, value) => {
        await update(key, value);
        if (phase === 'receipt' ? key !== sharedKey : true) {
          target.update.mockImplementation(update);
          throw interrupted;
        }
      });
    }

    await expect(resetRunHistory(options)).rejects.toThrow(interrupted);
    expect((await (await RunFileStore.open(folder)).resetStatus()).pending).toBe(phase !== 'complete');
    const resumed = await upgradeRunHistory(options);
    expect(resumed.error).toBeUndefined();
    expect(resumed.files).toEqual([]);
    const { generation } = await resumed.store!.resetStatus();
    expect([...bound.values]).toEqual([['unode.runHistory.fileCutover.v1.' + generation, generation]]);
    expect(earlier.values.size).toBe(0);
    expect(unrelated.values.get(sharedKey)).toEqual([oldRun(4)]);
    expect(await copies()).toEqual([]);
    expect((await resumed.store!.resetStatus()).pending).toBe(false);
  },
);
