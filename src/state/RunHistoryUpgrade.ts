import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { NO_HARD_LINKS, writeDurably } from '../history/durableFiles';
import { RUN_OWNER_LEASE_MS, RunLedger, type RunRecord } from '../observability/RunLedger';
import { RunFileStore, type RunFileStoreOptions } from './RunFileStore';
import type { KeyedWorkspaceMemento } from './RootScopedWorkspaceState';

const receiptPrefix = 'unode.runHistory.fileCutover.v1.';
const shardPrefix = 'roam.runs.host.';
const retainedRequests = 100; // RunFileStore's retention policy.
const copyLifetime = 30 * 24 * 60 * 60 * 1_000;
const copyName = /^legacy-runs\.(0|\d{16}-[a-f0-9-]{36})\.[a-f0-9]{64}\.(copy|candidate|[a-f0-9-]{36}\.tmp)$/;

export interface RunHistoryRoot {
  id: string;
  state: KeyedWorkspaceMemento;
}

/** The caller supplies only proven roots and sequences upgrade and Reset within its window. */
export interface RunHistoryUpgradeOptions {
  folder: string;
  bound: RunHistoryRoot;
  provenEarlierRoots?: readonly RunHistoryRoot[];
  storeOptions?: RunFileStoreOptions;
  copying?: () => () => void;
}

export interface RunHistoryUpgradeResult {
  mode: 'legacy' | 'files';
  store?: RunFileStore;
  files: readonly RunRecord[];
  error?: unknown;
}

export function isLegacyRunKey(key: string): boolean {
  return key === 'roam.runs' || key === 'roam.runs.merged.v8' || key.startsWith(shardPrefix);
}

function sources(options: RunHistoryUpgradeOptions) {
  return [options.bound, ...options.provenEarlierRoots ?? []].flatMap(root =>
    root.state.keys().filter(isLegacyRunKey)
      .sort((a, b) => Number(b.startsWith(shardPrefix)) - Number(a.startsWith(shardPrefix)) || b.localeCompare(a))
      .map(key => ({ root, key })));
}

function receipts(root: RunHistoryRoot): readonly string[] {
  return root.state.keys().filter(key => key.startsWith(receiptPrefix));
}

export async function writeRunHistoryCutoverReceipt(root: RunHistoryRoot, generation: string): Promise<void> {
  const key = receiptPrefix + generation;
  if (root.state.get(key) !== generation) await root.state.update(key, generation);
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

async function cleanCopies(folder: string, generation: string, keepCandidate?: string): Promise<void> {
  const now = Date.now();
  // Only candidates can be displaced by a newer attempt. A promoted copy is never displaced.
  const kept = keepCandidate && await fs.stat(join(folder, keepCandidate))
    .catch(error => { if (!missing(error)) throw error; });
  for (const name of await fs.readdir(folder)) {
    const match = copyName.exec(name);
    if (!match || match[1] > generation || name === keepCandidate) continue;
    const path = join(folder, name);
    const stat = await fs.lstat(path).catch(error => { if (!missing(error)) throw error; });
    if (!stat?.isFile()) continue;
    const age = now - stat.mtimeMs;
    const displaced = kept && match[2] === 'candidate' &&
      (stat.mtimeMs < kept.mtimeMs || (stat.mtimeMs === kept.mtimeMs && name < keepCandidate!));
    if (match[1] < generation || age >= (name.endsWith('.tmp') ? RUN_OWNER_LEASE_MS : copyLifetime) || displaced) {
      await fs.rm(path, { force: true });
    }
  }
}

async function checkedCopy(path: string, text: string): Promise<boolean> {
  try {
    if (await fs.readFile(path, 'utf8') !== text) throw new Error('Run history safety copy failed verification');
    return true;
  } catch (error) {
    if (!missing(error)) throw error;
    return false;
  }
}

async function publishName(staged: string, path: string, text: string): Promise<void> {
  try {
    await fs.link(staged, path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') return;
    if (!NO_HARD_LINKS.has(code)) throw error;
    // Racing publishers of this digest have the same bytes, including on the rename fallback.
    if (!await checkedCopy(path, text)) await fs.rename(staged, path);
  }
}

async function publishCandidate(candidate: string, stage: string, text: string): Promise<void> {
  if (await checkedCopy(candidate, text)) return;
  try {
    await writeDurably(stage, text);
    await publishName(stage, candidate, text);
  } finally {
    await fs.rm(stage, { force: true });
  }
}

async function finishReset(options: RunHistoryUpgradeOptions, store: RunFileStore, generation: string,
  resumed = false): Promise<void> {
  // Legacy dates record whole milliseconds, so a start in the marker's millisecond is ambiguous.
  const cutoff = resumed ? Math.floor((await fs.stat(join(options.folder, `reset.${generation}.pending`))).mtimeMs) : undefined;
  await cleanCopies(options.folder, generation);
  const retired = receipts(options.bound).filter(key => key < receiptPrefix + generation);
  for (const { root, key } of [...sources(options), ...retired.map(key => ({ root: options.bound, key }))]) {
    const status = await store.resetStatus();
    if (status.generation !== generation) throw new Error('Run history Reset was superseded');
    if (!status.pending) return;
    let replacement: unknown[] | undefined;
    if (cutoff !== undefined && isLegacyRunKey(key)) {
      // Read immediately before writing. An older process may have saved into this key during cleanup.
      const current = root.state.get<unknown>(key);
      if (!Array.isArray(current)) continue;
      const kept = current.filter(record => typeof record?.startedAt !== 'string' || !(Date.parse(record.startedAt) < cutoff));
      if (kept.length && kept.length === current.length) continue;
      if (kept.length) replacement = kept;
    }
    await root.state.update(key, replacement);
  }
  await store.completeReset(generation);
}

export async function resetRunHistory(options: RunHistoryUpgradeOptions): Promise<void> {
  const store = await RunFileStore.open(options.folder, options.storeOptions);
  await finishReset(options, store, await store.beginReset());
}

function contains(records: readonly RunRecord[], record: RunRecord): boolean {
  return records.some(row => row.id === record.id && JSON.stringify(row) === JSON.stringify(record));
}

function startTime(startedAt: string): number {
  const time = Date.parse(startedAt);
  return Number.isNaN(time) ? -Infinity : time;
}

function retainedImport(files: readonly RunRecord[], legacy: readonly unknown[], host: RunFileStoreOptions['host']): RunRecord[] {
  const groups = new Map<string, unknown[]>();
  const fileTimes = new Map<string, number>();
  for (const record of files) fileTimes.set(record.id, Math.max(fileTimes.get(record.id) ?? -Infinity, startTime(record.startedAt)));
  for (const value of [...files, ...legacy]) {
    if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || !value.id) continue;
    // Keep a missing date unreadable instead of letting ledger normalization give it a 1970 date.
    const input = 'startedAt' in value && typeof value.startedAt === 'string' ? value : { ...value, startedAt: '' };
    const group = groups.get(value.id);
    if (group) group.push(input);
    else groups.set(value.id, [input]);
  }
  const merged: { record: RunRecord; time: number }[] = [];
  for (const [id, group] of groups) {
    // Merge one request at a time so the ledger cannot trim by its display order before file retention.
    const ledger = new RunLedger([], { host });
    ledger.mergePersistedRuns(group);
    const record = ledger.get(id);
    if (!record) continue;
    if (startTime(record.startedAt) === -Infinity) {
      const dated = new RunLedger([], { host });
      dated.mergePersistedRuns(group.filter(value => value && typeof value === 'object' && 'startedAt' in value
        && typeof value.startedAt === 'string' && startTime(value.startedAt) > -Infinity));
      record.startedAt = dated.get(id)?.startedAt ?? record.startedAt;
    }
    merged.push({ record, time: Math.max(fileTimes.get(id) ?? -Infinity, startTime(record.startedAt)) });
  }
  return merged.sort((a, b) => b.time - a.time || (a.record.id < b.record.id ? -1 : Number(a.record.id > b.record.id)))
    .slice(0, retainedRequests).map(({ record }) => record);
}

export async function upgradeRunHistory(options: RunHistoryUpgradeOptions): Promise<RunHistoryUpgradeResult> {
  const { bound, folder, storeOptions } = options;
  const report = (error: unknown) => {
    try { storeOptions?.report?.(error); } catch { /* Reporting cannot block upgrade. */ }
  };
  let mode: RunHistoryUpgradeResult['mode'] = receipts(bound).length ? 'files' : 'legacy';
  let store: RunFileStore | undefined;
  let files: readonly RunRecord[] = [];
  let observedGeneration: string | undefined;
  let doneCopying: (() => void) | undefined;
  try {
    store = await RunFileStore.open(folder, storeOptions);
    let { generation, pending } = await store.resetStatus();
    if (pending) {
      mode = 'files';
      await finishReset(options, store, generation, true);
      store = await RunFileStore.open(folder, storeOptions);
      ({ generation, pending } = await store.resetStatus());
      if (pending) throw new Error('Run history Reset is pending');
    }
    observedGeneration = generation;
    const receiptKey = receiptPrefix + generation;
    const rememberCutover = async () => {
      await writeRunHistoryCutoverReceipt(bound, generation);
      mode = 'files';
      for (const key of receipts(bound).filter(key => key < receiptKey)) {
        try { await bound.state.update(key, undefined); } catch (error) { report(error); }
      }
    };
    const writer = store;
    const isCurrent = async () => {
      const status = await writer.resetStatus();
      return status.generation === generation && !status.pending;
    };
    await cleanCopies(folder, generation).catch(report);
    files = await store.readChanged();
    if (!await isCurrent()) throw new Error('Run history Reset interrupted the upgrade');
    const current = sources(options).flatMap(source => {
      const value = source.root.state.get<unknown>(source.key);
      if (Array.isArray(value)) return [{ ...source, value: structuredClone(value) }];
      if (value !== undefined) report(new Error('Legacy run history is not an array: ' + source.key));
      return [];
    });
    if (!current.length) {
      await rememberCutover();
      if (!await isCurrent()) throw new Error('Run history Reset interrupted the upgrade');
      return { mode, store, files };
    }
    doneCopying = options.copying?.();
    const text = JSON.stringify(current.map(({ root, key, value }) => ({ root: root.id, key, value }))
      .sort((a, b) => a.root.localeCompare(b.root) || a.key.localeCompare(b.key)));
    // Allocate recovery names before publication. Retries find the same files even after a failed check read.
    const name = `legacy-runs.${generation}.${createHash('sha256').update(text).digest('hex')}`;
    const candidate = join(folder, name + '.candidate');
    const copy = join(folder, name + '.copy');
    const fence = async () => {
      if (await isCurrent()) return;
      mode = 'files';
      files = [];
      await fs.rm(candidate, { force: true });
      await fs.rm(copy, { force: true });
      throw new Error('Run history Reset interrupted the upgrade');
    };
    if (!await checkedCopy(copy, text)) {
      await publishCandidate(candidate, join(folder, `${name}.${randomUUID()}.tmp`), text);
      if (!await checkedCopy(candidate, text) && !await checkedCopy(copy, text)) throw new Error('Run history safety copy disappeared');
      await fence();
      if (!await checkedCopy(copy, text)) await cleanCopies(folder, generation, name + '.candidate').catch(report);
    }
    await fence();
    const legacy = current.flatMap(({ value }) => value);
    const expected = retainedImport(files, legacy, storeOptions?.host);
    await store.save(expected.filter(record => !contains(files, record)));
    let checkFailure: unknown;
    const checked = await (await RunFileStore.open(folder, { report: error => {
      // A per-file I/O error can return a partial view. Malformed and unknown formats are reported separately.
      if ((error as NodeJS.ErrnoException)?.code) checkFailure ??= error;
    } })).readChanged();
    await fence();
    if (checkFailure) throw checkFailure;
    if (!expected.every(record => contains(checked, record))) throw new Error('Could not verify imported run history');
    await rememberCutover();
    files = checked;
    if (!await checkedCopy(copy, text)) {
      await publishName(candidate, copy, text).catch(error => { if (!missing(error)) throw error; });
      if (!await checkedCopy(copy, text)) throw new Error('Run history safety copy disappeared');
    }
    await fs.rm(candidate, { force: true });
    for (const { root, key, value } of current) {
      await fence();
      if (isDeepStrictEqual(root.state.get(key), value)) await root.state.update(key, undefined);
    }
    return { mode, store, files };
  } catch (error) {
    const latest = await store?.resetStatus().catch(() => undefined);
    if (latest && (latest.pending || (observedGeneration !== undefined && latest.generation !== observedGeneration))) {
      return { mode: 'files', files: [], error };
    }
    if (receipts(bound).length) mode = 'files';
    return { mode, store, files, error };
  } finally {
    doneCopying?.();
  }
}
